// Workspace providers (dev3): src/workspaces/ (registry + git provider against a real temp repo),
// and the agent tool making a workspace per run and closing it when the run ends (invisible
// workspaces, docs/dev/AGENTS_DESIGN.md "Decision 2026-12-11").
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync, lstatSync } from 'fs';
import { tmpdir } from 'os';
import { join, basename, dirname } from 'path';
import { execFileSync } from 'child_process';
import { PROVIDERS, resolveProvider, listWorkspaces, findWorkspace, workspaceChoices, closeWorkspace, registerWorkspacePlugin, registeredProviders, enabledProviderIds, keptCommitsText, dropReports } from '../src/workspaces/index.js';
import gitProvider, { workspacePlan, dirtyFiles } from '../src/workspaces/provider-git.js';
import plugin from '../src/tools/plugin-workspaces.js';
import { runAgentTool, prepareWorkspace } from '../src/tools/plugin-agents.js';
import { validateAgent, renderAgentFile, parseAgentFile } from '../src/services/agents.js';
import { normalizeAgent, projectSection } from '../src/services/agentLoop.js';
import { runShell } from '../src/services/shellRun.js';
import { spawn } from 'child_process';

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
  assert.equal((await resolveProvider('auto', r, { enabled: ['git'] })).provider.id, 'git');
  assert.equal((await resolveProvider('git', r, { enabled: ['git'] })).provider.id, 'git');
  assert.match((await resolveProvider('auto', r, { enabled: [] })).reason, /no workspace provider is switched on/);
  assert.match((await resolveProvider('git', r, { enabled: [] })).reason, /switched off/);
  assert.match((await resolveProvider('hg', r, { enabled: ['git'] })).reason, /no workspace provider "hg"/);
  assert.match((await resolveProvider('auto', temp(), { enabled: ['git'] })).reason, /not a git repository/);
  assert.match((await resolveProvider('auto', repo({ commit: false }), { enabled: ['git'] })).reason, /no commit yet/);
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


const CODER = { id: 'coder', name: 'Coder', description: 'd', model: 'main', tools: ['source_write'], maxRounds: 4, resultChars: 4000, enabled: true, prompt: 'Code.', errors: [], warnings: [], workspace: 'auto', project: '' };
/** Deps for runAgentTool with the real git provider; `work(def, task)` is what the "agent" does in its folder. */
function realDeps(work, { agent = CODER, events = [], started = [] } = {}) {
  const on = { enabled: async () => ['git'] };
  return {
    find: () => agent, list: () => [agent],
    // The folder its tools work in: its own project, else the caller's (projectRoot()).
    run: async (def, task, o) => { const r = await work({ ...def, project: def.project || o.context.projectDir || '' }, task, o); return { text: 'done', toolUses: [], rounds: 1, ended: 'answer', missing: [], ...r }; },
    watch: () => ({ signal: new AbortController().signal, done() {} }),
    track: { startRun: (x) => { started.push(x); return (x.record = { id: `run-${started.length}` }); }, recordEvent: (rec, e) => events.push(e), async finishRun() {} },
    resolveModel: () => ({ kind: 'llama' }),
    workspaces: { prepare: (a, f) => prepareWorkspace(a, f, on), close: closeWorkspace },
  };
}
const branches = (r) => git(r, 'branch', '--format=%(refname:short)').trim().split('\n').filter(Boolean);
const worktrees = (r) => git(r, 'worktree', 'list', '--porcelain').split('\n').filter(l => l.startsWith('worktree ')).length;

test('a run works in a workspace of its own and, when it ends, its work is in the project and the workspace gone', async () => {
  const r = repo();
  const seen = [], events = [], started = [];
  const deps = realDeps(async (def) => {
    seen.push(def);
    commitIn(def.project, 'b.txt', 'b\n', 'b by the agent');
    writeFileSync(join(def.project, 'c.txt'), 'left uncommitted\n');   // the machine commits it
  }, { events, started });
  const out = await runAgentTool({ name: 'Coder', task: 't' }, { projectDir: r, testCommand: 'npm test' }, deps);
  assert.ok(seen[0].project.includes('proj-coder-1'), 'it worked in a workspace');
  assert.equal(seen[0].testCommand, 'npm test', 'the caller\'s test command comes along');
  assert.equal(readFileSync(join(r, 'b.txt'), 'utf-8'), 'b\n');
  assert.equal(readFileSync(join(r, 'c.txt'), 'utf-8'), 'left uncommitted\n');
  assert.match(git(r, 'log', '--format=%s'), /Work of Coder/);
  assert.deepEqual(out.project.changed.sort(), ['b.txt', 'c.txt']);
  assert.equal(out.project.commits, 2);
  assert.equal(worktrees(r), 1, 'the workspace is removed');
  assert.deepEqual(branches(r), ['main'], 'and its branch');
  assert.doesNotMatch(JSON.stringify(out), /workspace|coder-1|agent\//, 'the caller hears project terms only');
  assert.match(out._markdown, /2 files changed in the project/);
  assert.match(events.at(-1).text, /came into the project: 2 file/);
  assert.equal(started[0].workspace.provider, 'git', 'the run record keeps where it worked');
  assert.deepEqual(started[0].record.brought, { applied: true, files: 2, commits: 2, nothing: false, dropped: 0, error: undefined }, 'and what it brought in (the chat\'s agent summary)');
  assert.equal(projectSection(normalizeAgent({ name: 'Coder', prompt: 'p', tools: [], project: seen[0].project })).includes('workspace'), false);
});

test('two runs at once: each in its own workspace, both brought in one after the other', async () => {
  const r = repo();
  const deps = realDeps(async (def, task) => { await new Promise(res => setTimeout(res, 20)); writeFileSync(join(def.project, `${task}.txt`), `${task}\n`); });
  const [x, y] = await Promise.all(['x', 'y'].map(t => runAgentTool({ name: 'Coder', task: t }, { projectDir: r }, deps)));
  assert.deepEqual([x.error, y.error], [undefined, undefined]);
  assert.ok(existsSync(join(r, 'x.txt')) && existsSync(join(r, 'y.txt')));
  assert.equal(worktrees(r), 1);
  assert.deepEqual(branches(r), ['main']);
});

test('a run that fails: nothing applied, the workspace discarded, the caller told', async () => {
  const r = repo();
  const deps = realDeps(async (def) => { commitIn(def.project, 'bad.txt', 'half done\n'); return { text: '', ended: 'error', error: 'model went away' }; });
  const out = await runAgentTool({ name: 'Coder', task: 't' }, { projectDir: r }, deps);
  assert.match(out.error, /model went away\. Nothing it changed was applied to the project\./);
  assert.ok(!existsSync(join(r, 'bad.txt')));
  assert.equal(worktrees(r), 1);
  assert.deepEqual(branches(r), ['main']);
  // Out of rounds without an answer: the same.
  const out2 = await runAgentTool({ name: 'Coder', task: 't' }, { projectDir: r }, realDeps(async (def) => { writeFileSync(join(def.project, 'x.txt'), 'x'); return { text: '', ended: 'rounds' }; }));
  assert.ok(!existsSync(join(r, 'x.txt')), 'out of rounds with no answer: nothing applied');
  assert.match(out2._markdown, /nothing applied/);
});

test('a run cut short (out of rounds) with a closing answer: what it committed comes in, its uncommitted leftovers are dropped, the caller told', async () => {
  const r = repo();
  const out = await runAgentTool({ name: 'Coder', task: 't' }, { projectDir: r }, realDeps(async (def) => {
    commitIn(def.project, 'done.txt', 'tested\n', 'done part');
    writeFileSync(join(def.project, 'half.txt'), 'half done\n');
    return { text: 'I ran out of rounds; here is where I got to.', ended: 'rounds' };
  }));
  assert.equal(out.error, undefined);
  assert.ok(existsSync(join(r, 'done.txt')), 'its commit is in the project');
  assert.ok(!existsSync(join(r, 'half.txt')), 'its leftovers are not');
  assert.doesNotMatch(git(r, 'log', '--format=%s'), /Work of Coder/, 'nothing committed for it');
  assert.deepEqual(out.project.changed, ['done.txt']);
  assert.match(out.unfinished, /^Coder ran out of rounds before finishing: only what it had committed was brought into the project \(1 file\); 1 file it had not committed was dropped\. Send what is left/);
  assert.equal(worktrees(r), 1);
  assert.deepEqual(branches(r), ['main']);
  // Committed nothing: nothing applied, and said so.
  const out2 = await runAgentTool({ name: 'Coder', task: 't' }, { projectDir: r }, realDeps(async (def) => {
    writeFileSync(join(def.project, 'half2.txt'), 'x');
    return { text: 'Out of rounds.', ended: 'rounds' };
  }));
  assert.ok(!existsSync(join(r, 'half2.txt')));
  assert.match(out2.unfinished, /it had committed nothing, so nothing was brought into the project; 1 file it had not committed was dropped/);
  assert.match(out2._markdown, /nothing applied/);
});

test('a run that changed nothing: no merge, nothing to report but that', async () => {
  const r = repo();
  const head = git(r, 'rev-parse', 'HEAD');
  const out = await runAgentTool({ name: 'Coder', task: 't' }, { projectDir: r }, realDeps(async () => {}));
  assert.equal(out.error, undefined);
  assert.equal(out.project, undefined);
  assert.equal(git(r, 'rev-parse', 'HEAD'), head);
  assert.match(out._markdown, /no changes to the project/);
  assert.equal(worktrees(r), 1);
});

test('a conflict: the merge undone, the project as it was, the caller gets an error in project terms with the answer kept and the work kept on its branch', async () => {
  const r = repo();
  const deps = realDeps(async (def) => {
    commitIn(r, 'a.txt', 'changed in the project meanwhile\n', 'other');
    commitIn(def.project, 'a.txt', 'changed by the agent\n');
    return { text: 'I changed a.txt' };
  });
  const out = await runAgentTool({ name: 'Coder', task: 't' }, { projectDir: r }, deps);
  assert.match(out.error, /Coder's changes to a\.txt conflict with changes already in the project; nothing was applied\./);
  assert.equal(out.answer, 'I changed a.txt');
  assert.deepEqual(out.conflicts, ['a.txt']);
  assert.equal(readFileSync(join(r, 'a.txt'), 'utf-8'), 'changed in the project meanwhile\n');
  assert.equal(git(r, 'status', '--porcelain'), '', 'no merge left half done');
  assert.equal(worktrees(r), 1);
  // 2026-12-14 (abc1 run): the branch is kept, so the work can be merged instead of done again.
  assert.deepEqual(branches(r), ['agent/coder-1', 'main']);
  assert.equal(out.keptBranch, 'agent/coder-1');
  assert.match(out.error, /Its work is kept on branch agent\/coder-1 \(1 commit\)\. To bring it in, merge that branch \(git merge agent\/coder-1\) and settle the conflicts in a\.txt; do not do the work again\./);
  assert.equal(git(r, 'show', 'agent/coder-1:a.txt'), 'changed by the agent\n');
});

test('keptCommitsText: the branch, and its commits when known', () => {
  assert.equal(keptCommitsText(3, 'agent/coder-4'), ' Its work is kept on branch agent/coder-4 (3 commits).');
  assert.equal(keptCommitsText(1, 'agent/coder-1'), ' Its work is kept on branch agent/coder-1 (1 commit).');
  assert.equal(keptCommitsText(0, 'agent/x-1'), ' Its work is kept on branch agent/x-1.');
});

test('the project has uncommitted changes in a file the agent changed too: nothing merged into them, the work kept on its branch and the caller told how to bring it in', async () => {
  const r = repo();
  writeFileSync(join(r, 'a.txt'), 'the user is editing this\n');
  const out = await runAgentTool({ name: 'Coder', task: 't' }, { projectDir: r }, realDeps(async (def) => { writeFileSync(join(def.project, 'n.txt'), 'n\n'); writeFileSync(join(def.project, 'a.txt'), 'the agent changed it\n'); }));
  assert.match(out.error, /The project has changes not committed \(a\.txt\), so Coder's work was not brought in\. It is kept on branch agent\/coder-1/);
  assert.equal(readFileSync(join(r, 'a.txt'), 'utf-8'), 'the user is editing this\n', 'the user\'s edit untouched');
  assert.ok(!existsSync(join(r, 'n.txt')));
  assert.equal(worktrees(r), 1, 'the folder is removed');
  assert.ok(branches(r).includes('agent/coder-1'), 'the work is not lost');
  assert.match(git(r, 'show', 'agent/coder-1:n.txt'), /^n$/m);
});

test('the project has uncommitted changes in other files: the work is merged, the user\'s edits stay as they were, uncommitted', async () => {
  const r = repo();
  commitIn(r, 'b.txt', 'b\n', 'b');
  writeFileSync(join(r, 'a.txt'), 'the user is editing this\n');
  const out = await runAgentTool({ name: 'Coder', task: 't' }, { projectDir: r }, realDeps(async (def) => { writeFileSync(join(def.project, 'n.txt'), 'n\n'); writeFileSync(join(def.project, 'b.txt'), 'b by the agent\n'); }));
  assert.ok(!out.error, out.error);
  assert.deepEqual(out.project.changed.sort(), ['b.txt', 'n.txt']);
  assert.equal(readFileSync(join(r, 'n.txt'), 'utf-8'), 'n\n');
  assert.equal(readFileSync(join(r, 'b.txt'), 'utf-8'), 'b by the agent\n');
  assert.equal(readFileSync(join(r, 'a.txt'), 'utf-8'), 'the user is editing this\n');
  assert.equal(git(r, 'status', '--porcelain').trim(), 'M a.txt', 'still the user\'s, still uncommitted');
  assert.equal(worktrees(r), 1);
  assert.ok(!branches(r).includes('agent/coder-1'));
});

test('git provider: uncommitted changes elsewhere and a merge that would conflict: refused before anything is touched', async () => {
  const r = repo();
  const w = await gitProvider.prepare({ folder: r, agentId: 'coder' });
  commitIn(w.path, 'a.txt', 'theirs\n');
  commitIn(r, 'a.txt', 'ours\n');
  writeFileSync(join(r, 'z.txt'), 'z\n'); git(r, 'add', 'z.txt'); git(r, 'commit', '-qm', 'z');
  writeFileSync(join(r, 'z.txt'), 'z edited\n');
  const [ws] = await gitProvider.list({ folder: r });
  const m = await gitProvider.integrate({ folder: r, workspace: ws });
  assert.equal(m.dirty, true);
  assert.deepEqual(m.files, ['z.txt']);
  assert.equal(readFileSync(join(r, 'z.txt'), 'utf-8'), 'z edited\n');
  assert.equal(readFileSync(join(r, 'a.txt'), 'utf-8'), 'ours\n');
});

test('a branch kept for a dirty project and merged by hand later is deleted when the next workspace is made; one not merged stays', async () => {
  const r = repo();
  // kept: the agent and the user both changed a.txt
  writeFileSync(join(r, 'a.txt'), 'user\n');
  await runAgentTool({ name: 'Coder', task: 't' }, { projectDir: r }, realDeps(async (def) => { writeFileSync(join(def.project, 'a.txt'), 'agent\n'); }));
  assert.ok(branches(r).includes('agent/coder-1'));
  // the user puts their edit away and merges the kept branch by hand (run 26)
  git(r, 'checkout', '--', 'a.txt');
  git(r, 'merge', '-q', '--no-edit', 'agent/coder-1');
  // the next run's workspace: the merged leftover is swept first, so it is coder-1 again — and this
  // one is kept too (the user and the agent both changed a.txt again), never merged
  writeFileSync(join(r, 'a.txt'), 'user again\n');
  const kept = await runAgentTool({ name: 'Coder', task: 't' }, { projectDir: r }, realDeps(async (def) => { writeFileSync(join(def.project, 'a.txt'), 'agent again\n'); }));
  assert.match(kept.error, /kept on branch agent\/coder-1/);
  git(r, 'checkout', '--', 'a.txt');
  const w = await gitProvider.prepare({ folder: r, agentId: 'coder' });
  assert.equal(w.name, 'coder-2', 'unmerged work is never deleted, so its number stays taken');
  assert.ok(branches(r).includes('agent/coder-1'));
  // a branch of another kind under agent/ is left alone
  git(r, 'branch', 'agent/notes');
  await gitProvider.discard({ folder: r, workspace: w });
  await gitProvider.prepare({ folder: r, agentId: 'coder' });
  assert.ok(branches(r).includes('agent/notes'));
});

test('dirtyFiles: porcelain lines → file names, renames by their new name', () => {
  assert.deepEqual(dirtyFiles(' M a.txt\nM  src/b.js\nR  old.js -> new.js\n'), ['a.txt', 'src/b.js', 'new.js']);
  assert.deepEqual(dirtyFiles(''), []);
});

test('After runs on the project with the agent\'s work already in it', async () => {
  const r = repo();
  const tester = { ...CODER, id: 'tester', name: 'Tester', workspace: 'off' };
  const writer = { ...CODER, after: 'tester' };
  const seen = {};
  const deps = { ...realDeps(async (def) => {
    seen[def.name] = { project: def.project, has: existsSync(join(def.project, 'w.txt')) };
    if (def.name === 'Coder') writeFileSync(join(def.project, 'w.txt'), 'w\n');
  }), find: () => writer, list: () => [writer, tester] };
  const out = await runAgentTool({ name: 'Coder', task: 't' }, { projectDir: r }, deps);
  assert.equal(out.error, undefined);
  assert.equal(seen.Tester.project, r, 'After works in the project, not the removed workspace');
  assert.equal(seen.Tester.has, true);
});

test('no workspace possible: the runs take turns in the folder, and nobody is told about workspaces', async () => {
  const folder = temp();   // not a repository
  let running = 0, most = 0;
  const deps = realDeps(async (def) => { running++; most = Math.max(most, running); await new Promise(r => setTimeout(r, 30)); running--; return { text: def.project || 'none' }; });
  const out = await Promise.all([1, 2].map(() => runAgentTool({ name: 'Coder', task: 't' }, { projectDir: folder }, deps)));
  assert.equal(most, 1, 'one at a time');
  assert.equal(out[0].answer, folder);
  assert.doesNotMatch(JSON.stringify(out), /workspace/i);
});

test('the agent tool takes no "workspace" any more; a team member that runs side by side is described without one', async () => {
  const { teamSection } = await import('../src/services/agentLoop.js');
  const t = teamSection({ lines: '- Coder — x.', maxCalls: 6, workspaces: true });
  assert.match(t, /put all those calls in the SAME answer — they run side by side/);
  assert.doesNotMatch(t, /never in the same round/, 'no rule that forbids the parallel calls');
  assert.doesNotMatch(t, /workspace/);
  const r = repo();
  const out = await runAgentTool({ name: 'Coder', task: 't', workspace: 'coder-1' }, { projectDir: r }, realDeps(async () => {}));
  assert.equal(out.error, undefined, 'an old-style call still runs, in a fresh workspace');
});

test('the Workspaces card stays: providers, the workspaces in use; no tool for the model', () => {
  assert.deepEqual(Object.keys(plugin.tools), []);
  assert.equal(plugin.routing, undefined);
  const ui = plugin.configUi();
  assert.ok(ui.fields.some(f => f.key === 'git'));
  assert.equal(ui.list.deletable, true);
});

test('registry: a workspace plugin registers its providers; the agents code finds them by the agent\'s setting, never by import', async () => {
  const { readFileSync: read } = await import('fs');
  for (const f of ['src/tools/plugin-agents.js', 'src/routes/agents.js', 'src/services/agents.js']) {
    assert.doesNotMatch(read(f, 'utf-8'), /plugin-workspaces/, `${f} does not import a workspace plugin`);
  }
  assert.deepEqual(registeredProviders().filter(r => r.provider.id === 'git').map(r => r.plugin), ['Workspaces'], 'the Workspaces plugin registered git when it loaded');

  // A second workspace plugin, as one may be added later: one provider, switched on by its own card.
  let on = true;
  const made = [];
  const copy = {
    id: 'copy', label: 'Plain copies', description: 'd',
    status: async () => ({ ok: true, text: 'ok' }),
    detect: async () => ({ ok: true }),
    prepare: async ({ folder, agentId }) => { const path = join(temp(), `${agentId}-copy`); mkdirSync(path); made.push(path); return { provider: 'copy', name: `${agentId}-1`, path, label: path, note: 'a copy' }; },
  };
  registerWorkspacePlugin({ group: 'copies', label: 'Copies', providers: () => [copy], enabled: async () => (on ? ['copy'] : []) });
  assert.ok(registeredProviders().some(r => r.provider.id === 'copy' && r.plugin === 'Copies'));
  assert.ok(workspaceChoices().includes('copy'), 'the editor offers it');
  assert.ok((await enabledProviderIds()).includes('copy'));

  const ENV = { models: [{ id: 'main', label: 'Main', configured: true }] };
  assert.deepEqual(validateAgent({ name: 'C', description: 'd', prompt: 'p', workspace: 'copy' }, ENV).warnings, [], 'a known provider id');

  const folder = temp();
  const got = await prepareWorkspace({ id: 'coder', workspace: 'copy' }, folder);
  assert.equal(got.workspace.provider, 'copy', 'found at run time through the registry');
  assert.equal(made.length, 1);
  on = false;
  assert.match((await prepareWorkspace({ id: 'coder', workspace: 'copy' }, folder)).reason, /Plain copies provider is switched off \(Plugins → Copies\)/);
});

// #6 (abc1, 2026-12-14): Tester's files merged into the project and fed round after round of cleanup.
const TESTER = { ...CODER, id: 'tester', name: 'Tester', reportOnly: true };

test('report only: the work is not brought in; it is kept on a report/ branch, named to the caller', async () => {
  const r = repo();
  const events = [], started = [];
  const deps = realDeps(async (def) => {
    commitIn(def.project, 'test_acceptance.c', 'int main(){}\n', 'acceptance tests');
    writeFileSync(join(def.project, 'Makefile'), 'test: x\n');   // left uncommitted: committed as "Work of Tester", kept too
  }, { agent: TESTER, events, started });
  const out = await runAgentTool({ name: 'Tester', task: 't' }, { projectDir: r }, deps);
  assert.equal(out.error, undefined);
  assert.ok(!existsSync(join(r, 'test_acceptance.c')) && !existsSync(join(r, 'Makefile')), 'nothing in the project');
  assert.equal(git(r, 'log', '--format=%s').trim(), 'base', 'main untouched');
  assert.equal(out.project, undefined);
  assert.match(out.kept.branch, /^report\/tester-\d{8}-\d{6}$/);
  assert.deepEqual(out.kept.files.sort(), ['Makefile', 'test_acceptance.c']);
  assert.match(out.kept.note, /^NOT in the project: Tester's files were not brought into it \(report only\)\. They are on branch report\/tester-\d{8}-\d{6} only/);
  assert.match(out.kept.note, /not part of the project or its test count/, 'the chat does not count its tests');
  assert.match(out.kept.note, /the user's decision: name the branch in your reply and ask\. Do not send an agent to merge, copy or wire them in\./);
  assert.equal(git(r, 'show', `${out.kept.branch}:test_acceptance.c`), 'int main(){}\n', 'the files are on the branch');
  assert.deepEqual(branches(r).sort(), ['main', out.kept.branch]);
  assert.equal(worktrees(r), 1, 'the workspace is removed');
  assert.match(out._markdown, /report only, kept on report\/tester-/);
  assert.match(events.at(-1).text, /^Report only: its 2 file\(s\) were not brought into the project/);
  assert.equal(started[0].record.brought.reportOnly, true);
});

test('report only: a run that changed nothing leaves no branch; only the newest 3 report branches of an agent are kept', async () => {
  const r = repo();
  const none = await runAgentTool({ name: 'Tester', task: 't' }, { projectDir: r }, realDeps(async () => {}, { agent: TESTER }));
  assert.equal(none.kept, undefined);
  assert.deepEqual(branches(r), ['main']);
  const kept = [];
  for (let i = 1; i <= 5; i++) {
    const out = await runAgentTool({ name: 'Tester', task: 't' }, { projectDir: r }, realDeps(async (def) => commitIn(def.project, `t${i}.c`, `${i}\n`), { agent: TESTER }));
    kept.push(out.kept.branch);
  }
  assert.equal(new Set(kept).size, 5, 'each run its own branch, even within one second');
  assert.deepEqual(branches(r).filter(b => b.startsWith('report/')).sort(), kept.slice(-3).sort(), 'the newest three');
  assert.ok(branches(r).includes('main'));
});

test('report only: a Coder\'s conflict branch (agent/…) is never touched by the report clean-up', async () => {
  const r = repo();
  git(r, 'checkout', '-qb', 'agent/coder-7'); commitIn(r, 'kept.txt', 'k\n'); git(r, 'checkout', '-q', 'main');   // unmerged, as a conflict leaves it
  for (let i = 1; i <= 4; i++) await runAgentTool({ name: 'Tester', task: 't' }, { projectDir: r }, realDeps(async (def) => commitIn(def.project, `t${i}.c`, `${i}\n`), { agent: TESTER }));
  assert.ok(branches(r).includes('agent/coder-7'));
});

test('reportOnly: stored only when on, read back, carried to the run; off by default', () => {
  const on = validateAgent({ name: 'T', description: 'd', prompt: 'p', reportOnly: true, workspace: 'auto' }, {}).agent;
  assert.equal(on.reportOnly, true);
  const file = renderAgentFile({ ...on, id: 't', created: '2026-12-14' });
  assert.match(file, /^reportOnly: true$/m);
  const off = validateAgent({ name: 'T', description: 'd', prompt: 'p' }, {}).agent;
  assert.equal(off.reportOnly, false);
  assert.doesNotMatch(renderAgentFile({ ...off, id: 't', created: '2026-12-14' }), /reportOnly/);
  assert.equal(validateAgent(parseAgentFile(file, 't.md'), {}).agent.reportOnly, true);
});

// #19 (abc1, 2026-12-14): servers agents started kept running after their runs, one all evening.
test('a run\'s leftovers are stopped when it ends: what its commands left running, and what runs from its workspace', { skip: process.platform !== 'linux' }, async () => {
  const r = repo();
  const events = [];
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  let escaped = null, wsPath = null;
  const deps = realDeps(async (def, task, o) => {
    wsPath = def.project;
    // a server started in the background by its command (as agent_source_run runs it), and one that left its group
    await runShell('sleep 311 >/dev/null 2>&1 &', { cwd: def.project, runId: o.context.runId, timeoutMs: 10000 });
    escaped = spawn('setsid', ['sleep', '312'], { cwd: def.project, detached: true, stdio: 'ignore' }); escaped.unref();
    await new Promise(res => setTimeout(res, 200));
    commitIn(def.project, 'b.txt', 'b\n');
  }, { events });
  const out = await runAgentTool({ name: 'Coder', task: 't' }, { projectDir: r }, deps);
  assert.equal(out.error, undefined);
  assert.match(out.stoppedLeftovers, /^Stopped 2 processes Coder left running: sleep \(pid \d+\), sleep \(pid \d+\)\. A run's servers end with the run/);
  assert.ok(!alive(escaped.pid), 'the one that left its group too');
  assert.ok(events.some(e => /^Stopped 2 processes it left running/.test(e.text)), 'on the run record');
  assert.equal(readFileSync(join(r, 'b.txt'), 'utf-8'), 'b\n', 'its work still came in');
  assert.ok(wsPath && !existsSync(wsPath), 'and the workspace is removed');
});

// #5 (abc1, 2026-12-14): compiled test programs went into master through the agents' `git add -A`.
const ELF = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]), Buffer.alloc(64)]);
test('compiled files the agent added are left out before the merge, however they were committed; its other files come in', async () => {
  const r = repo();
  commitIn(r, 'vendored.bin', ELF.toString('latin1'), 'a binary the project already tracks');
  const events = [];
  const deps = realDeps(async (def) => {
    writeFileSync(join(def.project, 'test_acc'), ELF);                       // committed by the agent itself
    writeFileSync(join(def.project, 'test.c'), 'int main(){return 0;}\n');
    git(def.project, 'add', '-A'); git(def.project, 'commit', '-qm', 'tests');
    writeFileSync(join(def.project, 'main.o'), ELF);                         // left over: "Work of Coder"
    writeFileSync(join(def.project, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    writeFileSync(join(def.project, 'vendored.bin'), Buffer.concat([ELF, Buffer.from('v2')]));   // a tracked binary changed: kept
  }, { events });
  const out = await runAgentTool({ name: 'Coder', task: 't' }, { projectDir: r }, deps);
  assert.equal(out.error, undefined);
  assert.ok(!existsSync(join(r, 'test_acc')) && !existsSync(join(r, 'main.o')), 'no compiled file in the project');
  assert.ok(existsSync(join(r, 'test.c')) && existsSync(join(r, 'logo.png')), 'its other files came in');
  assert.ok(readFileSync(join(r, 'vendored.bin')).includes('v2'), 'a binary the project tracks is the project\'s to change');
  assert.deepEqual(git(r, 'ls-files').trim().split('\n').sort(), ['a.txt', 'logo.png', 'test.c', 'vendored.bin']);
  assert.match(git(r, 'log', '--format=%s').trim(), /^Leave out compiled files: (main\.o, test_acc|test_acc, main\.o)/);
  assert.match(out.compiledLeftOut, /^Left out 2 compiled files it had added: .*\. Build output does not go into the project: add a \.gitignore/);
  assert.deepEqual(out.project.changed.sort(), ['logo.png', 'test.c', 'vendored.bin']);
  assert.match(events.at(-1).text, /Compiled files left out: /);
});

// 2026-12-26 (cli): a Coder's `git add -A` committed its workspace's node_modules link; merged, git
// put the link where the project's ignored node_modules directory was — a link to itself (ELOOP).
test('the node_modules link an agent committed is left out before the merge; the project keeps its node_modules', async () => {
  const r = repo();
  commitIn(r, '.gitignore', 'node_modules/\n', 'ignore');
  mkdirSync(join(r, 'node_modules', 'dep'), { recursive: true });
  writeFileSync(join(r, 'node_modules', 'dep', 'index.js'), 'x\n');
  const out = await runAgentTool({ name: 'Coder', task: 't' }, { projectDir: r }, realDeps(async (def) => {
    assert.ok(lstatSync(join(def.project, 'node_modules')).isSymbolicLink(), 'the workspace has the link');
    writeFileSync(join(def.project, 'b.txt'), 'b\n');
    git(def.project, 'add', '-A'); git(def.project, 'commit', '-qm', 'work');
    assert.match(git(def.project, 'ls-files'), /^node_modules$/m, 'the agent did commit the link');
  }));
  assert.equal(out.error, undefined);
  assert.ok(lstatSync(join(r, 'node_modules')).isDirectory(), 'still the directory');
  assert.equal(readFileSync(join(r, 'node_modules', 'dep', 'index.js'), 'utf-8'), 'x\n');
  assert.deepEqual(git(r, 'ls-files').trim().split('\n').sort(), ['.gitignore', 'a.txt', 'b.txt']);
  assert.deepEqual(out.project.changed, ['b.txt']);
  assert.equal(worktrees(r), 1);
});

test('a run that committed only the node_modules link brings nothing in', async () => {
  const r = repo();
  commitIn(r, '.gitignore', 'node_modules/\n', 'ignore');
  mkdirSync(join(r, 'node_modules'));
  const out = await runAgentTool({ name: 'Coder', task: 't' }, { projectDir: r }, realDeps(async (def) => { git(def.project, 'add', '-A'); }));
  assert.equal(out.error, undefined);
  assert.equal(out.project, undefined);
  assert.ok(lstatSync(join(r, 'node_modules')).isDirectory());
  assert.equal(git(r, 'log', '--format=%s').trim().split('\n')[0], 'ignore', 'nothing merged');
  assert.deepEqual(branches(r), ['main']);
});

test('a run that added only compiled files brings nothing in', async () => {
  const r = repo();
  const out = await runAgentTool({ name: 'Coder', task: 't' }, { projectDir: r }, realDeps(async (def) => writeFileSync(join(def.project, 'a.out'), ELF)));
  assert.equal(out.project, undefined);
  assert.match(out.compiledLeftOut, /Left out 1 compiled file it had added: a\.out/);
  assert.equal(git(r, 'log', '--format=%s').trim(), 'base', 'nothing merged');
  assert.deepEqual(branches(r), ['main']);
  assert.equal(worktrees(r), 1);
});

// A Report only agent with a Replace After (until 2026-12-18 Closer after a Tester template, which
// answered DONE / NOT DONE and the runner settled the branch from it). The sealed Tester replaced
// that protocol: an After's answer is never read as a verdict, and its branch stays for the user.
const T2 = { ...TESTER, after: 'closer', afterReplaces: true };
const CLOSER = { ...CODER, id: 'closer', name: 'Closer' };
function stagedDeps(agents, work) {
  const on = { enabled: async () => ['git'] };
  const started = [];
  return {
    find: (name) => agents.find(a => a.name === name), list: () => agents,
    run: async (def, task, o) => ({ text: 'done', toolUses: [], rounds: 1, ended: 'answer', missing: [], ...(await work(def.name.toLowerCase(), { ...def, project: def.project || o.context.projectDir || '' }, task)) }),
    watch: () => ({ signal: new AbortController().signal, done() {} }),
    track: { startRun: (x) => { started.push(x); return (x.record = { id: `run-${started.length}` }); }, recordEvent() {}, async finishRun() {} },
    resolveModel: () => ({ kind: 'llama' }),
    workspaces: { prepare: (a, f) => prepareWorkspace(a, f, on), close: closeWorkspace, dropReports },
  };
}
const testerWork = (def) => {
  commitIn(def.project, 't_new.c', 'new\n', 'a test the project lacks');
  commitIn(def.project, 't_dup.c', 'dup\n', 'a test the project has');
  return { text: 'All pass.' };
};

test('a Replace After of a Report only agent: its answer replaces, but "DONE" settles nothing — the branch stays, named to the caller only', async () => {
  const r = repo();
  const tasks = {};
  const deps = stagedDeps([T2, CLOSER], async (id, def, task) => {
    tasks[id] = task;
    if (id !== 'tester') return { text: 'DONE\nAll good.' };
    commitIn(def.project, 't_new', '\x7fELF\x02\x01\x01\0', 'its compiled test program');
    return testerWork(def);
  });
  const out = await runAgentTool({ name: 'Tester', task: 'check it' }, { projectDir: r }, deps);
  assert.equal(out.error, undefined);
  assert.match(tasks.closer, /Tester's answer:\nAll pass\.$/, 'the After is not told of a branch');
  assert.doesNotMatch(tasks.closer, /report\//);
  assert.match(out.answer, /^DONE/, 'its answer replaces the Tester\'s');
  assert.ok(!existsSync(join(r, 't_new.c')), 'nothing comes in');
  assert.equal(git(r, 'log', '--format=%s').trim(), 'base', 'main untouched');
  assert.match(out.kept.branch, /^report\/tester-/);
  assert.ok(branches(r).includes(out.kept.branch), 'the branch stays: "DONE" is not read as a verdict');
  assert.deepEqual(git(r, 'ls-tree', '--name-only', out.kept.branch).trim().split('\n').sort(), ['a.txt', 't_dup.c', 't_new.c'], 'its compiled program left out of the branch');
  assert.match(out.kept.note, /Bringing them in is the user's decision/);
  assert.equal(out.settled, undefined);
});

test('a Report only After: its branch left for the user — and the note reaches the caller of a chain', async () => {
  const r = repo();
  const LEAD = { ...CODER, id: 'lead', name: 'Lead', workspace: 'off', after: 'tester' };
  const deps = stagedDeps([LEAD, T2], async (id, def) => (id === 'tester' ? testerWork(def) : { text: 'built' }));
  const out = await runAgentTool({ name: 'Lead', task: 'build it' }, { projectDir: r }, deps);
  assert.equal(out.answer, 'built');
  assert.equal(out.after.agent, 'Tester');
  assert.equal(out.after.answer, 'All pass.', 'Tester\'s own answer: nothing replaced it');
  assert.match(out.after.kept.note, /Bringing them in is the user's decision/, 'the chat sees where Tester\'s files are');
  assert.ok(branches(r).includes(out.after.kept.branch));
});
