// Workspace providers (dev3): src/workspaces/ (registry + git provider against a real temp repo),
// the `workspace` tool (plugin-workspaces.js), and the agent tool preparing a workspace per run.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join, basename, dirname } from 'path';
import { execFileSync } from 'child_process';
import { PROVIDERS, resolveProvider, listWorkspaces, findWorkspace, workspaceChoices } from '../src/workspaces/index.js';
import gitProvider, { workspacePlan } from '../src/workspaces/provider-git.js';
import { runWorkspaceTool, toolFolders } from '../src/tools/plugin-workspaces.js';
import { runAgentTool, prepareWorkspace, continueWorkspace } from '../src/tools/plugin-agents.js';
import { validateAgent, renderAgentFile, parseAgentFile } from '../src/services/agents.js';
import { normalizeAgent, projectSection } from '../src/services/agentLoop.js';

const dirs = [];
const temp = (p = 'ws-') => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf-8' });

/** A repo in its own temp parent, so the workspaces made next to it are cleaned up with it. */
function repo({ commit = true } = {}) {
  const parent = temp();
  const r = join(parent, 'proj');
  mkdirSync(r);
  git(r, 'init', '-q', '-b', 'main');
  writeFileSync(join(r, 'a.txt'), 'one\n');
  if (commit) { git(r, 'add', '-A'); git(r, 'commit', '-qm', 'base'); }
  return r;
}
const commitIn = (dir, file, text, msg = 'work') => { writeFileSync(join(dir, file), text); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', msg); };

test('registry: git is found as a provider file; choices are off, auto and every provider', () => {
  assert.deepEqual(PROVIDERS.map(p => p.id), ['git']);
  assert.deepEqual(workspaceChoices(), ['off', 'auto', 'git']);
  assert.deepEqual(workspacePlan('/x/proj', 'coder-2'), { path: '/x/proj-coder-2', branch: 'agent/coder-2' });
});

test('resolveProvider: off, auto, a provider switched off, a folder that is not a repo or has no commit', async () => {
  const r = repo();
  assert.equal((await resolveProvider('off', r)).provider, null);
  assert.equal((await resolveProvider('auto', r)).provider.id, 'git');
  assert.equal((await resolveProvider('git', r)).provider.id, 'git');
  assert.match((await resolveProvider('auto', r, { enabled: [] })).reason, /no workspace provider is switched on/);
  assert.match((await resolveProvider('git', r, { enabled: [] })).reason, /switched off/);
  assert.match((await resolveProvider('hg', r)).reason, /no workspace provider "hg"/);
  assert.match((await resolveProvider('auto', temp())).reason, /not a git repository/);
  assert.match((await resolveProvider('auto', repo({ commit: false }))).reason, /no commit yet/);
});

test('git provider: two runs of one agent at once get -1 and -2, each its own folder and branch', async () => {
  const r = repo();
  mkdirSync(join(r, 'node_modules'));
  const [a, b] = await Promise.all([gitProvider.prepare({ folder: r, agentId: 'coder' }), gitProvider.prepare({ folder: r, agentId: 'coder' })]);
  assert.deepEqual([a.name, b.name].sort(), ['coder-1', 'coder-2']);
  assert.equal(a.path, join(dirname(r), `${basename(r)}-${a.name}`));
  assert.equal(a.label, `agent/${a.name}`);
  assert.equal(readFileSync(join(a.path, 'a.txt'), 'utf-8'), 'one\n');
  assert.ok(existsSync(join(a.path, 'node_modules')), 'node_modules linked');
  assert.equal(git(a.path, 'branch', '--show-current').trim(), a.label);

  const list = await gitProvider.list({ folder: r });
  assert.deepEqual(list.map(w => [w.name, w.unmerged, w.uncommitted]).sort(), [['coder-1', 0, 0], ['coder-2', 0, 0]], 'the node_modules link is not counted as work');
});

test('git provider: diff, integrate, release — and nothing is removed while it holds work', async () => {
  const r = repo();
  const w = await gitProvider.prepare({ folder: r, agentId: 'coder' });
  commitIn(w.path, 'b.txt', 'two\n', 'add b');
  let [ws] = await gitProvider.list({ folder: r });
  assert.equal(ws.unmerged, 1);
  const d = await gitProvider.diff({ folder: r, workspace: ws });
  assert.match(d.commits[0], /add b/);
  assert.match(d.files, /b\.txt/);
  assert.match(d.diff, /\+two/);

  assert.match((await gitProvider.release({ folder: r, workspace: ws })).error, /not merged/);
  const m = await gitProvider.integrate({ folder: r, workspace: ws });
  assert.equal(m.merged, true);
  assert.equal(m.into, 'main');
  assert.equal(readFileSync(join(r, 'b.txt'), 'utf-8'), 'two\n');

  [ws] = await gitProvider.list({ folder: r });
  writeFileSync(join(ws.path, 'scratch.txt'), 'x');
  [ws] = await gitProvider.list({ folder: r });
  assert.match((await gitProvider.release({ folder: r, workspace: ws })).error, /uncommitted/);
  rmSync(join(ws.path, 'scratch.txt'));
  [ws] = await gitProvider.list({ folder: r });
  const rel = await gitProvider.release({ folder: r, workspace: ws });
  assert.equal(rel.released, true);
  assert.equal(rel.branchDeleted, true);
  assert.ok(!existsSync(w.path));
  assert.deepEqual(await gitProvider.list({ folder: r }), []);
  // The number is free again.
  assert.equal((await gitProvider.prepare({ folder: r, agentId: 'coder' })).name, 'coder-1');
});

test('git provider: a conflicting merge is undone and reported; a dirty project is refused', async () => {
  const r = repo();
  const w = await gitProvider.prepare({ folder: r, agentId: 'coder' });
  commitIn(w.path, 'a.txt', 'theirs\n');
  commitIn(r, 'a.txt', 'ours\n');
  let [ws] = await gitProvider.list({ folder: r });
  const m = await gitProvider.integrate({ folder: r, workspace: ws });
  assert.equal(m.merged, false);
  assert.deepEqual(m.conflicts, ['a.txt']);
  assert.match(m.error, /merge was undone/);
  assert.equal(readFileSync(join(r, 'a.txt'), 'utf-8'), 'ours\n');
  assert.equal(git(r, 'status', '--porcelain').trim(), '', 'the project is as it was');

  writeFileSync(join(r, 'a.txt'), 'edited\n');
  [ws] = await gitProvider.list({ folder: r });
  assert.match((await gitProvider.integrate({ folder: r, workspace: ws })).error, /not committed/);
});

test('findWorkspace: name, branch, path, a fragment fitting one; several or none → candidates', () => {
  const list = [{ name: 'coder-1', label: 'agent/coder-1', path: '/p-coder-1' }, { name: 'coder-2', label: 'agent/coder-2', path: '/p-coder-2' }];
  assert.equal(findWorkspace(list, 'agent/coder-2').workspace.name, 'coder-2');
  assert.equal(findWorkspace(list, '/p-coder-1').workspace.name, 'coder-1');
  assert.equal(findWorkspace(list, 'r-2').workspace.name, 'coder-2');
  assert.deepEqual(findWorkspace(list, 'coder').candidates, ['coder-1', 'coder-2']);
  assert.match(findWorkspace(list, '').error, /Say which/);
});

test('workspace tool: list, diff, integrate and release with approval; Autorun skips it; work is never released', async () => {
  const r = repo();
  const w = await gitProvider.prepare({ folder: r, agentId: 'coder' });
  commitIn(w.path, 'c.txt', 'c\n');
  const on = { enabled: async () => ['git'] };
  const asked = [];
  const ctx = { projectDir: r, confirmFn: async (t) => { asked.push(t); return true; } };

  const l = await runWorkspaceTool({}, ctx, on);
  assert.deepEqual(l.workspaces.map(x => [x.name, x.unmergedCommits]), [['coder-1', 1]]);
  assert.match(l._markdown, /coder-1/);
  assert.match((await runWorkspaceTool({ action: 'diff', name: 'coder-1' }, ctx, on)).files, /c\.txt/);
  assert.match((await runWorkspaceTool({ action: 'release', name: 'coder-1' }, ctx, on)).error, /still holds work/);
  assert.equal(asked.length, 0, 'refused before asking');

  const denied = await runWorkspaceTool({ action: 'integrate', name: 'coder-1' }, { ...ctx, confirmFn: async () => false }, on);
  assert.match(denied.error, /did not approve/);
  const m = await runWorkspaceTool({ action: 'integrate', name: 'coder-1' }, ctx, on);
  assert.equal(m.merged, true);
  assert.match(asked[0], /Integrate workspace "coder-1"/);
  const rel = await runWorkspaceTool({ action: 'release', name: 'coder-1' }, { projectDir: r, autorun: true }, on);
  assert.equal(rel.released, true);

  assert.match((await runWorkspaceTool({}, ctx, { enabled: async () => [] })).error, /No workspace provider is switched on/);
  assert.match((await runWorkspaceTool({ action: 'push' }, ctx, on)).error, /Unknown action/);
});

test('agent setting: off by default, stored only when on, unknown provider warns, app agents have none', () => {
  const base = { name: 'Coder', description: 'Codes.', prompt: 'p' };
  const ENV = { models: [{ id: 'main', label: 'Main', configured: true }] };
  const v = validateAgent({ ...base, workspace: 'auto' }, ENV);
  assert.deepEqual(v.errors, []);
  assert.equal(v.agent.workspace, 'auto');
  assert.equal(validateAgent(base, ENV).agent.workspace, 'off');
  assert.match(validateAgent({ ...base, workspace: 'hg' }, ENV).warnings[0].message, /no workspace provider "hg"/);
  assert.match(validateAgent({ ...base, workspace: 'a b' }, ENV).errors[0].message, /off, auto or a provider/);
  const a = { ...v.agent, id: 'coder', created: 'x', updated: 'x' };
  assert.match(renderAgentFile(a), /^workspace: auto$/m);
  assert.equal(parseAgentFile(renderAgentFile(a), 'coder').workspace, 'auto');
  assert.doesNotMatch(renderAgentFile({ ...a, workspace: 'off' }), /^workspace:/m);
});

test('a run gets its workspace before it starts: project = the workspace, prompt says so, result names it', async () => {
  const r = repo();
  const coder = { id: 'coder', name: 'Coder', description: 'd', model: 'main', tools: ['source_write'], maxRounds: 4, resultChars: 4000, enabled: true, prompt: 'Code.', errors: [], warnings: [], workspace: 'auto', project: '' };
  const seen = [];
  const started = [];
  const deps = {
    find: () => coder, list: () => [coder],
    run: async (def) => { seen.push(def); return { text: 'done', toolUses: [], rounds: 1, ended: 'answer', missing: [] }; },
    watch: () => ({ signal: new AbortController().signal, done() {} }),
    track: { startRun: (x) => { started.push(x); return { id: 'run-1' }; }, recordEvent() {}, async finishRun() {} },
    resolveModel: () => ({ kind: 'llama' }),
    workspaces: { prepare: (agent, folder) => prepareWorkspace(agent, folder, { enabled: async () => ['git'] }) },
  };
  const [x, y] = await Promise.all([
    runAgentTool({ name: 'Coder', task: 'a' }, { projectDir: r, testCommand: 'npm test' }, deps),
    runAgentTool({ name: 'Coder', task: 'b' }, { projectDir: r }, deps),
  ]);
  assert.deepEqual([x.workspace.name, y.workspace.name].sort(), ['coder-1', 'coder-2']);
  assert.ok(seen.every(d => d.project.includes('proj-coder-')), 'each run works in its workspace');
  assert.equal(seen.find(d => d.testCommand)?.testCommand, 'npm test', 'the caller\'s test command comes along');
  assert.equal(started[0].workspace.provider, 'git');
  assert.match(x._markdown, /workspace `coder-\d` \(agent\/coder-\d\)/);
  assert.match(x.workspace.note, /integrate/);
  const section = projectSection(normalizeAgent({ name: 'Coder', prompt: 'p', tools: [], project: seen[0].project, workspace: seen[0].workspace }));
  assert.match(section, /workspace of its own/);
  assert.match(section, /Commit your work here/);
});

test('no workspace possible: the runs take turns in the folder, and the result says why', async () => {
  const folder = temp();   // not a repository
  const coder = { id: 'coder', name: 'Coder', description: 'd', model: 'main', tools: [], maxRounds: 4, resultChars: 4000, enabled: true, prompt: 'Code.', errors: [], warnings: [], workspace: 'auto', project: '' };
  let running = 0, most = 0;
  const deps = {
    find: () => coder, list: () => [coder],
    run: async (def) => { running++; most = Math.max(most, running); await new Promise(r => setTimeout(r, 30)); running--; return { text: def.project || 'none', toolUses: [], rounds: 1, ended: 'answer', missing: [] }; },
    watch: () => ({ signal: new AbortController().signal, done() {} }),
    track: { startRun: () => ({ id: 'r' }), recordEvent() {}, async finishRun() {} },
    resolveModel: () => ({ kind: 'llama' }),
    workspaces: { prepare: (agent, f) => prepareWorkspace(agent, f, { enabled: async () => ['git'] }) },
  };
  const out = await Promise.all([1, 2].map(() => runAgentTool({ name: 'Coder', task: 't' }, { projectDir: folder }, deps)));
  assert.equal(most, 1, 'one at a time');
  assert.match(out[0].workspaceNote, /not a git repository.*one run at a time/);
  assert.equal(out[0].workspace, undefined);
});

test('continue in a workspace: the same folder with the earlier work; only its own, not busy, not with the setting off', async () => {
  const r = repo();
  const coder = { id: 'coder', name: 'Coder', description: 'd', model: 'main', tools: ['source_write'], maxRounds: 4, resultChars: 4000, enabled: true, prompt: 'Code.', errors: [], warnings: [], workspace: 'auto', project: '' };
  const on = { enabled: async () => ['git'] };
  const seen = [];
  let release = null;
  const deps = {
    find: (n) => (n.toLowerCase() === 'coder' ? coder : null), list: () => [coder],
    run: async (def, task) => {
      seen.push(def);
      if (task === 'hold') await new Promise(r => { release = r; });
      if (task === 'write') writeFileSync(join(def.project, 'draft.txt'), 'not committed yet\n');
      return { text: 'ok', toolUses: [], rounds: 1, ended: 'answer', missing: [] };
    },
    watch: () => ({ signal: new AbortController().signal, done() {} }),
    track: { startRun: () => ({ id: 'r' }), recordEvent() {}, async finishRun() {} },
    resolveModel: () => ({ kind: 'llama' }),
    workspaces: { prepare: (a, f) => prepareWorkspace(a, f, on), resume: (a, f, s) => continueWorkspace(a, f, s, on) },
  };
  const first = await runAgentTool({ name: 'Coder', task: 'write' }, { projectDir: r }, deps);
  assert.equal(first.workspace.name, 'coder-1');
  assert.match(first.workspace.note, /"workspace": "coder-1"/);

  const again = await runAgentTool({ name: 'Coder', task: 'fix it', workspace: 'coder-1' }, { projectDir: r }, deps);
  assert.equal(again.workspace.path, first.workspace.path, 'the same folder');
  assert.ok(existsSync(join(seen[1].project, 'draft.txt')), 'the earlier, uncommitted work is there');
  assert.equal(seen[1].workspace.continued, true);
  assert.match(again._markdown, /continued in workspace `coder-1`/);
  assert.match(projectSection(normalizeAgent({ name: 'C', prompt: 'p', tools: [], project: seen[1].project, workspace: seen[1].workspace })), /continues in a workspace an earlier run worked in/);

  assert.match((await runAgentTool({ name: 'Coder', task: 't', workspace: 'coder-9' }, { projectDir: r }, deps)).error, /no workspace "coder-9".*Coder's workspaces: coder-1/);
  const other = await gitProvider.prepare({ folder: r, agentId: 'tester' });
  assert.match((await runAgentTool({ name: 'Coder', task: 't', workspace: other.name }, { projectDir: r }, deps)).error, /no workspace "tester-1"/, 'another agent\'s workspace is not its own');

  const holding = runAgentTool({ name: 'Coder', task: 'hold', workspace: 'coder-1' }, { projectDir: r }, deps);
  await new Promise(r => setTimeout(r, 50));
  assert.match((await runAgentTool({ name: 'Coder', task: 't', workspace: 'coder-1' }, { projectDir: r }, deps)).error, /being worked in by another run/);
  release();
  await holding;

  const plain = { ...coder, workspace: 'off' };
  const off = await runAgentTool({ name: 'Coder', task: 't', workspace: 'coder-1' }, { projectDir: r }, { ...deps, find: () => plain });
  assert.match(off.error, /does not work in workspaces/);
});

test('a team with a workspace member is told how to send it back to its workspace', async () => {
  const { teamSection } = await import('../src/services/agentLoop.js');
  assert.match(teamSection({ lines: '- Coder — x.', maxCalls: 6, workspaces: true }), /"workspace": "coder-1"/);
  assert.doesNotMatch(teamSection({ lines: '- Coder — x.', maxCalls: 6 }), /workspace/);
});

test('workspace tool in the chat finds an agent project\'s workspaces; inside an agent only its own project', async () => {
  const chat = repo();           // stands in for the chat's SOURCE_DIR
  const proj = repo();           // an agent's project folder
  const other = repo();
  const w = await gitProvider.prepare({ folder: proj, agentId: 'coder' });
  commitIn(w.path, 'd.txt', 'd\n');
  const o = await gitProvider.prepare({ folder: other, agentId: 'coder' });
  commitIn(o.path, 'e.txt', 'e\n');
  const on = { enabled: async () => ['git'] };

  assert.deepEqual(toolFolders({ projectDir: proj }, () => [other]), [proj], 'an agent run sees its own project only');

  // Two projects with a coder-1: the chat must say which.
  const two = { ...on, folders: () => [proj, other] };
  const amb = await runWorkspaceTool({ action: 'diff', name: 'coder-1' }, { autorun: true }, two);
  assert.match(amb.error, /Several projects have a workspace "coder-1"/);
  const picked = await runWorkspaceTool({ action: 'diff', name: 'coder-1', project: basename(dirname(other)) }, { autorun: true }, two);
  assert.match(picked.files, /e\.txt/);

  // The chat's own project has none; the agent's project has coder-1 → found, merged there, released.
  const one = { ...on, folders: () => [chat, proj] };
  const l = await runWorkspaceTool({}, { autorun: true }, one);
  assert.ok(l.workspaces.some(x => x.name === 'coder-1' && x.project === proj));
  const m = await runWorkspaceTool({ action: 'integrate', name: 'coder-1' }, { autorun: true }, one);
  assert.equal(m.merged, true);
  assert.equal(m.project, proj);
  assert.equal(readFileSync(join(proj, 'd.txt'), 'utf-8'), 'd\n', 'merged into the agent\'s project');
  assert.equal((await runWorkspaceTool({ action: 'release', name: 'coder-1' }, { autorun: true }, one)).released, true);
});

test('workspace tool in the chat: a project folder named by its full path is searched even when no agent lists it', async () => {
  const proj = repo();
  const w = await gitProvider.prepare({ folder: proj, agentId: 'coder' });
  commitIn(w.path, 'f.txt', 'f\n');
  const opts = { enabled: async () => ['git'], folders: () => [] };
  const named = await runWorkspaceTool({ action: 'integrate', name: 'coder-1', project: proj }, { autorun: true }, opts);
  assert.equal(named.merged, true);
  assert.equal(named.project, proj);
  assert.match((await runWorkspaceTool({ action: 'list', project: 'nowhere-xyz' }, { autorun: true }, opts)).error, /No project "nowhere-xyz"/);
  // inside an agent run, no: its own project only
  assert.match((await runWorkspaceTool({ action: 'list', project: proj }, { projectDir: repo(), autorun: true }, opts)).error, /No project/);
});
