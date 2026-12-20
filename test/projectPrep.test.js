// "Prepare the project" (2026-12-19): the git provider's readiness / prepareProject, the registry's
// projectPreparer, and the agents routes that use them. Real temp folders and repos.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { execFile, execFileSync } from 'child_process';
import express from 'express';
import { createGitProvider, splitSetupFiles } from '../src/workspaces/provider-git.js';
import { projectPreparer } from '../src/workspaces/index.js';
import { createAgentRouter } from '../src/routes/agents.js';
import { SETUP_PATHS, projectAgentsRoot } from '../src/services/agents.js';

const dirs = [];
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));
const temp = () => { const d = mkdtempSync(join(tmpdir(), 'prep-')); dirs.push(d); return d; };
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
// The provider with a known identity, whatever the machine's git config.
const run = (cwd, args) => new Promise(res => execFile('git', [...ID, ...args], { cwd }, (err, stdout, stderr) => res({ ok: !err, stdout: String(stdout), stderr: String(stderr || err?.message || '') })));
const git = (cwd, ...args) => execFileSync('git', [...ID, ...args], { cwd, encoding: 'utf-8' });
const P = createGitProvider({ run });
const PATHS = [...SETUP_PATHS];
const TOOLS = ['source_read', 'source_write', 'source_edit', 'agent_source_run', 'source_git', 'source_test'].map(name => ({ name, group: 'source', available: true }));
const agentsIn = (d) => { mkdirSync(join(d, '.lumispec/agents'), { recursive: true }); writeFileSync(join(d, '.lumispec/agents/lead.md'), '---\nname: Lead\n---\n'); };

test('splitSetupFiles: setup\'s paths (an untracked folder as "dir/") apart from the user\'s files', () => {
  assert.deepEqual(splitSetupFiles(['.lumispec/', 'README.md', '.gitignore'], PATHS), { pending: ['.lumispec', '.gitignore'], others: ['README.md'] });
  assert.deepEqual(splitSetupFiles(['.lumispec/agents/a.md', '.lumispecx'], PATHS), { pending: ['.lumispec'], others: ['.lumispecx'] });
  assert.deepEqual(splitSetupFiles([], PATHS), { pending: [], others: [] });
});

test('a new empty folder: not a repository → prepare makes one and commits only the agent files', async () => {
  const d = temp(); agentsIn(d);
  const r0 = await P.readiness({ folder: d, paths: PATHS });
  assert.deepEqual([r0.repo, r0.hasCommit, r0.pending, r0.others, r0.ready], [false, false, ['.lumispec'], [], false]);
  const out = await P.prepareProject({ folder: d, paths: PATHS });
  assert.equal(out.error, undefined);
  assert.deepEqual([out.initialized, out.files, out.others], [true, ['.lumispec'], []]);
  assert.match(out.committed, /^[0-9a-f]{7,}$/);
  assert.equal(git(d, 'log', '--format=%s').trim(), 'Agents');
  const r1 = await P.readiness({ folder: d, paths: PATHS });
  assert.deepEqual([r1.repo, r1.hasCommit, r1.pending, r1.others, r1.ready], [true, true, [], [], true]);
});

test('a folder with the user\'s own files: only the agent files are committed unless includeOthers', async () => {
  const d = temp(); agentsIn(d); writeFileSync(join(d, 'main.c'), 'int main(){}\n'); writeFileSync(join(d, 'notes.txt'), 'x\n');
  const r0 = await P.readiness({ folder: d, paths: PATHS });
  assert.deepEqual([r0.pending, r0.others.sort()], [['.lumispec'], ['main.c', 'notes.txt']], 'no repository yet: its top-level entries');
  const out = await P.prepareProject({ folder: d, paths: PATHS });
  assert.deepEqual([out.files, out.others.sort()], [['.lumispec'], ['main.c', 'notes.txt']]);
  assert.equal(git(d, 'ls-files').trim(), '.lumispec/agents/lead.md', 'the user\'s files are left alone');
  const both = await P.prepareProject({ folder: d, paths: PATHS, includeOthers: true });
  assert.deepEqual([both.initialized, both.others], [false, []]);
  assert.deepEqual(git(d, 'ls-files').trim().split('\n').sort(), ['.lumispec/agents/lead.md', 'main.c', 'notes.txt']);
});

test('an existing repository: the user\'s staged and changed files stay out of the Agents commit; .gitignore counts', async () => {
  const d = temp(); git(d, 'init', '-q'); writeFileSync(join(d, 'README.md'), 'a\n'); git(d, 'add', 'README.md'); git(d, 'commit', '-qm', 'init');
  writeFileSync(join(d, 'README.md'), 'b\n'); git(d, 'add', 'README.md');   // staged, not the app's
  agentsIn(d); writeFileSync(join(d, '.gitignore'), '.lumispec/agents/\n');      // Keep them out of git
  const r0 = await P.readiness({ folder: d, paths: PATHS });
  assert.deepEqual([r0.pending, r0.others], [['.gitignore'], ['README.md']], 'the agent files are ignored; .gitignore is not');
  const out = await P.prepareProject({ folder: d, paths: PATHS });
  assert.deepEqual([out.initialized, out.files, out.others], [false, ['.gitignore'], ['README.md']]);
  assert.equal(git(d, 'show', '--name-only', '--format=', 'HEAD').trim(), '.gitignore');
  assert.match(git(d, 'status', '--porcelain'), /^M  README\.md/m, 'still staged, as the user left it');
});

test('nothing to commit → no commit; no git identity → the commands, nothing committed', async () => {
  const d = temp(); agentsIn(d);
  await P.prepareProject({ folder: d, paths: PATHS });
  const again = await P.prepareProject({ folder: d, paths: PATHS });
  assert.deepEqual([again.committed, again.files], [null, []]);
  const e = temp(); agentsIn(e);
  const noIdent = createGitProvider({ run: (cwd, args) => args[0] === 'var' ? Promise.resolve({ ok: false, stdout: '', stderr: 'Committer identity unknown' }) : run(cwd, args) });
  const out = await noIdent.prepareProject({ folder: e, paths: PATHS });
  assert.equal(out.initialized, true);
  assert.match(out.error, /git does not know who you are.*\(the repository was created\)[\s\S]*git config --global user\.name/);
  assert.equal((await P.readiness({ folder: e, paths: PATHS })).hasCommit, false);
});

test('projectPreparer: the first enabled provider that prepares; none while all are off', async () => {
  const fake = { id: 'git', readiness() {}, prepareProject() {} }, other = { id: 'x' };
  assert.equal(await projectPreparer({ providers: [other, fake], enabled: ['x', 'git'] }), fake);
  assert.equal(await projectPreparer({ providers: [other, fake], enabled: ['x'] }), null);
  assert.equal(await projectPreparer({ providers: [fake], enabled: [] }), null);
});

test('REST: /project carries prep; /setup with prepare prepares; /prepare alone; no provider → prep null', async () => {
  const d = temp();
  const calls = [];
  const prep = { readiness: async (a) => { calls.push(['readiness', a]); return P.readiness(a); }, prepare: async (a) => { calls.push(['prepare', a]); return P.prepareProject(a); } };
  const mk = (prepDep) => { const app = express(); app.use(express.json()); app.use('/a', createAgentRouter({ project: () => d, projectRoot: () => projectAgentsRoot(d), appRoot: temp(), tools: () => TOOLS, models: () => [{ id: 'main', label: 'Main', configured: true }], prep: prepDep })); return app.listen(0); };
  const server = mk(prep);
  const url = `http://127.0.0.1:${server.address().port}/a`;
  const json = { 'Content-Type': 'application/json' };
  try {
    let st = await (await fetch(`${url}/project`)).json();
    assert.deepEqual([st.prep.repo, st.prep.pending], [false, []], 'nothing set up yet');
    const r = await (await fetch(`${url}/setup`, { method: 'POST', headers: json, body: JSON.stringify({ kinds: ['coder'], prepare: true }) })).json();
    assert.deepEqual([r.prepared.initialized, r.prepared.files], [true, ['.lumispec']]);
    assert.deepEqual(calls.find(c => c[0] === 'prepare')[1], { folder: d, paths: PATHS, includeOthers: false });
    st = await (await fetch(`${url}/project`)).json();
    assert.equal(st.prep.ready, true);
    writeFileSync(join(d, '.lumispec/agents/extra.md'), '---\nname: Extra\n---\n');
    assert.deepEqual((await (await fetch(`${url}/project`)).json()).prep.pending, ['.lumispec']);
    const p = await (await fetch(`${url}/prepare`, { method: 'POST', headers: json, body: '{}' })).json();
    assert.deepEqual(p.files, ['.lumispec']);
  } finally { server.close(); }
  const off = mk({ readiness: async () => null, prepare: async () => ({ error: 'No workspace provider can prepare the project' }) });
  const url2 = `http://127.0.0.1:${off.address().port}/a`;
  try {
    assert.equal((await (await fetch(`${url2}/project`)).json()).prep, null);
    const res = await fetch(`${url2}/prepare`, { method: 'POST', headers: json, body: '{}' });
    assert.equal(res.status, 400);
  } finally { off.close(); }
});

// The PROJECT.md reminder (2026-12-20): commits since PROJECT.md last changed, through the provider.
test('fileAge: commits since a file last changed; untracked → every commit; no repository → null', async () => {
  const d = temp();
  assert.equal(await P.fileAge({ folder: d, path: 'PROJECT.md' }), null);
  git(d, 'init', '-q'); git(d, 'commit', '-q', '--allow-empty', '-m', 'a');
  assert.deepEqual(await P.fileAge({ folder: d, path: 'PROJECT.md' }), { tracked: false, since: 1 });
  writeFileSync(join(d, 'PROJECT.md'), '# p\n'); git(d, 'add', '-A'); git(d, 'commit', '-qm', 'project');
  assert.deepEqual(await P.fileAge({ folder: d, path: 'PROJECT.md' }), { tracked: true, since: 0 });
  for (const n of [1, 2, 3]) { writeFileSync(join(d, `f${n}`), 'x'); git(d, 'add', '-A'); git(d, 'commit', '-qm', `c${n}`); }
  assert.deepEqual(await P.fileAge({ folder: d, path: 'PROJECT.md' }), { tracked: true, since: 3 });
});

test('REST: /project carries projectMd only with a Project agent and a provider that can tell', async () => {
  const d = temp();
  const WT = [...TOOLS, ...['wiki_scan', 'wiki_index', 'wiki_remove'].map(name => ({ name, group: 'wiki', available: true }))];
  const prep = { readiness: (a) => P.readiness(a), prepare: (a) => P.prepareProject(a), fileAge: (a) => P.fileAge(a) };
  const mk = (prepDep) => { const app = express(); app.use(express.json()); app.use('/a', createAgentRouter({ project: () => d, projectRoot: () => projectAgentsRoot(d), appRoot: temp(), tools: () => WT, models: () => [{ id: 'main', label: 'Main', configured: true }], prep: prepDep })); return app.listen(0); };
  const server = mk(prep);
  const url = `http://127.0.0.1:${server.address().port}/a`;
  const json = { 'Content-Type': 'application/json' };
  try {
    await (await fetch(`${url}/setup`, { method: 'POST', headers: json, body: JSON.stringify({ kinds: ['coder'], prepare: true }) })).json();
    assert.equal((await (await fetch(`${url}/project`)).json()).projectMd, null, 'no Project agent: no reminder');
    await (await fetch(`${url}/setup`, { method: 'POST', headers: json, body: JSON.stringify({ kinds: ['wiki'], prepare: true }) })).json();
    const pm = (await (await fetch(`${url}/project`)).json()).projectMd;
    assert.equal(pm.tracked, false);
    assert.ok(pm.agent && pm.since >= 1);
  } finally { server.close(); }
  const off = mk({ readiness: async () => null, prepare: async () => ({ error: 'none' }), fileAge: async () => null });
  try {
    assert.equal((await (await fetch(`http://127.0.0.1:${off.address().port}/a/project`)).json()).projectMd, null, 'Workspaces off: nothing');
  } finally { off.close(); }
});
