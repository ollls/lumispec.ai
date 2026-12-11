// Per-agent project folders (dev3): an agent's `project` makes its source tools and run_python work
// in that folder for its calls only, and POST /api/agents/:id/worktree makes that folder a git
// worktree of the project on its own branch (services/worktrees.js).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync, lstatSync } from 'fs';
import { tmpdir, homedir } from 'os';
import { join } from 'path';
import { execFileSync } from 'child_process';
import { validateAgent, createAgent, listAgents, cannotRunReason, expandHome, renderAgentFile, parseAgentFile } from '../src/services/agents.js';
import { normalizeAgent, buildAgentPrompt, runAgent } from '../src/services/agentLoop.js';
import { worktreePlan, parseWorktreeList, ensureWorktree } from '../src/services/worktrees.js';
import source, { worktreeCommand, escapesFolder, agentGitProblem } from '../src/tools/plugin-source.js';
import express from 'express';
import { createAgentRouter } from '../src/routes/agents.js';

const dirs = [];
const temp = (p = 'agent-proj-') => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));
const ENV = { tools: [{ name: 'source_read', available: true, plugin: 'Source' }], models: [{ id: 'main', label: 'Main', configured: true }] };
const base = { name: 'Coder', description: 'Codes.', prompt: 'p', tools: ['source_read'] };

test('project folder: full path only, ~ expanded, a missing folder stops it from running, stored only when set', () => {
  assert.equal(expandHome('~/x'), join(homedir(), 'x'));
  assert.match(validateAgent({ ...base, project: 'rel/dir' }, ENV).errors[0].message, /full path/);
  const missing = validateAgent({ ...base, project: '/no/such/folder' }, { ...ENV, dirExists: () => false });
  assert.equal(missing.errors.length, 0);
  assert.deepEqual(missing.warnings.map(w => [w.field, !!w.blocks]), [['project', true]]);
  assert.match(cannotRunReason({ ...missing.agent, enabled: true, errors: [], warnings: missing.warnings }), /does not exist/);

  const dir = temp();
  const root = temp();
  createAgent({ ...base, project: dir, testCommand: 'node --test' }, ENV, root);
  const a = listAgents(ENV, root)[0];
  assert.equal(a.project, dir);
  assert.equal(cannotRunReason(a), null);
  assert.match(renderAgentFile(a), new RegExp(`^project: ${dir}$`, 'm'));
  assert.equal(parseAgentFile(renderAgentFile(a), 'coder').testCommand, 'node --test');
  assert.doesNotMatch(renderAgentFile({ ...a, project: '', testCommand: '' }), /^project:|^testCommand:/m);
});

test('the prompt names its folder and test command; no folder, no section', () => {
  const describe = () => ({ lines: '- source_read: Read.', missing: [], tools: [{ name: 'source_read', parameters: { path: 'string' } }] });
  const withDir = buildAgentPrompt(normalizeAgent({ name: 'C', prompt: 'p', tools: ['source_read'], project: '/w/lumi-coder', testCommand: 'npm test' }), { describe }).prompt;
  assert.match(withDir, /## Your project folder\nYour source tools and run_python work in \/w\/lumi-coder; source_test runs `npm test` there\./);
  const plain = buildAgentPrompt(normalizeAgent({ name: 'C', prompt: 'p', tools: ['source_read'] }), { describe }).prompt;
  assert.doesNotMatch(plain, /Your project folder/);
});

async function ctxOf(agentDef, context = {}) {
  let seen;
  const model = {
    refreshToolFormat: async () => 'json', contextLimit: () => 64000, countTokens: async () => 10, hitCompletionCap: () => false, promptRules: () => [],
    async *stream() { yield { choices: [{ delta: { content: seen ? 'done' : '<tool_call>{"name": "source_read", "arguments": {"action": "tree"}}</tool_call>' }, finish_reason: 'stop' }] }; },
  };
  await runAgent(agentDef, 't', { model, log: () => {}, context, describe: () => ({ lines: '- source_read: r', missing: [], tools: [] }), execute: async (n, a, c) => { seen = c; return '{}'; } });
  return seen;
}

test('tool context: its own folder and test command; a member without one works where its caller does', async () => {
  const own = await ctxOf({ name: 'C', tools: ['source_read'], project: '/w/a', testCommand: 'make test' }, { projectDir: '/w/lead', testCommand: 'x' });
  assert.equal(own.projectDir, '/w/a');
  assert.equal(own.testCommand, 'make test');
  const ownNoTest = await ctxOf({ name: 'C', tools: ['source_read'], project: '/w/a' }, { projectDir: '/w/lead', testCommand: 'x' });
  assert.equal(ownNoTest.testCommand, undefined, 'a folder of its own does not take the caller\'s test command');
  const inherits = await ctxOf({ name: 'C', tools: ['source_read'] }, { projectDir: '/w/lead', testCommand: 'x' });
  assert.deepEqual([inherits.projectDir, inherits.testCommand], ['/w/lead', 'x']);
  const chat = await ctxOf({ name: 'C', tools: ['source_read'] }, {});
  assert.equal(chat.projectDir, undefined, 'nothing set: the app\'s SOURCE_DIR');
});

test('the source tools act in context.projectDir; an agent cannot switch projects', async () => {
  const dir = temp();
  writeFileSync(join(dir, 'only-here.txt'), 'hello from the agent folder\n');
  const read = JSON.parse(JSON.stringify(await source.tools.source_read.execute({ action: 'read', path: 'only-here.txt' }, { projectDir: dir })));
  assert.match(JSON.stringify(read), /hello from the agent folder/);
  const write = await source.tools.source_write.execute({ path: 'new.txt', content: 'x' }, { projectDir: dir, autorun: true, confirmFn: async () => true });
  assert.ok(!write.error, JSON.stringify(write));
  assert.ok(existsSync(join(dir, 'new.txt')));
  const escape = await source.tools.source_read.execute({ action: 'read', path: '../outside.txt' }, { projectDir: dir });
  assert.match(escape.error, /escapes/);
  const sw = await source.tools.source_project.execute({ action: 'switch', path: '/tmp' }, { agent: 'Coder', projectDir: dir });
  assert.match(sw.error, /cannot switch projects/);
});

test('worktrees: the plan, the porcelain list, and a real one made, found again, with node_modules linked', async () => {
  assert.deepEqual(worktreePlan('/home/u/lumi', 'coder'), { path: '/home/u/lumi-coder', branch: 'agent/coder' });
  assert.deepEqual(parseWorktreeList('worktree /a\nHEAD 1\nbranch refs/heads/dev3\n\nworktree /a-c\nHEAD 2\nbranch refs/heads/agent/c\n'), [{ path: '/a', branch: 'dev3' }, { path: '/a-c', branch: 'agent/c' }]);

  const parent = temp('agent-wt-');
  const repo = join(parent, 'proj');
  mkdirSync(join(repo, 'node_modules'), { recursive: true });
  const g = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'pipe' });
  g('init', '-q'); writeFileSync(join(repo, '.gitignore'), 'node_modules\n'); writeFileSync(join(repo, 'a.js'), '1\n');
  g('add', '-A'); g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base');
  writeFileSync(join(repo, 'a.js'), '2\n');   // uncommitted

  const first = await ensureWorktree(repo, 'coder');
  assert.ok(!first.error, first.error);
  assert.equal(first.path, join(parent, 'proj-coder'));
  assert.equal(first.branch, 'agent/coder');
  assert.equal(first.created, true);
  assert.equal(readFileSync(join(first.path, 'a.js'), 'utf8'), '1\n', 'from the last commit');
  assert.ok(lstatSync(join(first.path, 'node_modules')).isSymbolicLink());
  assert.match(first.note, /not yet committed/);
  const again = await ensureWorktree(repo, 'coder');
  assert.deepEqual([again.created, again.path], [false, first.path]);

  mkdirSync(join(parent, 'proj-other'));
  assert.match((await ensureWorktree(repo, 'other')).error, /already exists and is not a worktree/);
  assert.match((await ensureWorktree(temp(), 'x')).error, /not a git repository/);
});

test('POST /api/agents/:id/worktree makes it and saves the folder on the agent; errors come back as 400', async () => {
  const root = temp(), wtDir = temp();
  createAgent({ ...base }, ENV, root);
  const asked = [];
  const worktree = async (repo, id) => { asked.push([repo, id]); return id === 'coder' ? { path: wtDir, branch: 'agent/coder', created: true, note: 'Made it.' } : { error: 'nope' }; };
  const app = express(); app.use(express.json());
  app.use('/api/agents', createAgentRouter({ root, tools: () => ENV.tools, models: () => ENV.models, repo: () => '/the/repo', worktree }));
  const server = app.listen(0);
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/agents`;
    const r = await fetch(`${url}/coder/worktree`, { method: 'POST' });
    const body = await r.json();
    assert.equal(r.status, 200);
    assert.deepEqual(asked[0], ['/the/repo', 'coder']);
    assert.equal(body.agent.project, wtDir);
    assert.equal(listAgents(ENV, root)[0].project, wtDir);
    assert.equal((await fetch(`${url}/ghost/worktree`, { method: 'POST' })).status, 404);
  } finally { server.close(); }
});

test('source_git and worktrees: an agent cannot change them or leave its folder; in the chat a change always asks', async () => {
  assert.equal(worktreeCommand('worktree add ../x -b y'), 'add');
  assert.equal(worktreeCommand('-C . -c a=b worktree remove --force ../x'), 'remove');
  assert.equal(worktreeCommand('worktree'), 'list');
  assert.equal(worktreeCommand('log -- worktree'), null);
  assert.ok(escapesFolder('-C /home/u/proj commit -m x'));
  assert.ok(escapesFolder('--git-dir=/x/.git status'));
  assert.ok(!escapesFolder('commit -m "use -Clever names"'), '-C must stand alone');

  const parent = temp('agent-git-');
  const repo = join(parent, 'proj');
  mkdirSync(repo);
  const g = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'pipe' }).toString();
  g('init', '-q'); writeFileSync(join(repo, 'a.txt'), '1\n'); g('add', '-A'); g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base');
  const git = source.tools.source_git.execute;
  const asked = [];
  const agentCtx = { agent: 'Coder', projectDir: repo, autorun: true, confirmFn: async (t) => { asked.push(t); return true; } };

  assert.match((await git({ command: 'worktree add ../sneaky' }, agentCtx)).error, /cannot add worktrees/);
  assert.match((await git({ command: '-C . worktree remove ../x' }, agentCtx)).error, /cannot remove worktrees/);
  assert.match((await git({ command: '-C /tmp status' }, agentCtx)).error, /only in its own folder/);
  const list = await git({ command: 'worktree list' }, agentCtx);
  assert.ok(!list.error, JSON.stringify(list));
  assert.equal(asked.length, 0);
  assert.ok(!existsSync(join(parent, 'sneaky')));

  const chatAsked = [];
  const chat = { projectDir: repo, autorun: true, confirmFn: async (t) => { chatAsked.push(t); return false; } };
  const denied = await git({ command: 'worktree add ../wt2' }, chat);
  assert.deepEqual(chatAsked, ['git worktree add ../wt2'], 'Autorun does not skip a worktree change');
  assert.equal(denied.denied, true);
  assert.ok(!existsSync(join(parent, 'wt2')));
  await git({ command: 'add a.txt' }, chat);
  assert.equal(chatAsked.length, 1, 'other local writes still run under Autorun');
});

test('git through the shell: the same rules for an agent in source_run (the 2026-12-10 bypass)', async () => {
  assert.match(agentGitProblem('git checkout -b wordcount 2>/dev/null || git checkout wordcount'), /create or switch branches/);
  assert.match(agentGitProblem('git rev-parse --is-inside-work-tree || (git init && echo x)'), /cannot make a repository/);
  assert.match(agentGitProblem('cd .. && git -C lumi worktree add ../x'), /own folder/);
  assert.match(agentGitProblem('git switch main'), /switch branches/);
  assert.match(agentGitProblem('git worktree remove ../x'), /cannot remove worktrees/);
  for (const ok of ['git add a.js && git commit -m "x"', 'git log --oneline -1 && git branch --show-current', 'git checkout -- a.js', 'node --test x.test.js', 'echo digit init']) {
    assert.equal(agentGitProblem(ok), null, ok);
  }
  const dir = temp();
  const run = source.tools.source_run.execute;
  const blocked = await run({ command: 'git checkout -b mine' }, { agent: 'Coder', projectDir: dir, autorun: true, confirmFn: async () => true });
  assert.match(blocked.error, /^Blocked: agent "Coder" cannot create or switch branches/);
  const chat = await run({ command: 'echo hi' }, { projectDir: dir, autorun: true, confirmFn: async () => true });
  assert.ok(!chat.error, 'the chat is unaffected');
});
