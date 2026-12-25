import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { execFileSync, execSync } from 'child_process';
import { check, parseChecks, previousFailures, testerWorkspaceId } from '../src/services/tester/index.js';
import { ownFolderProblem } from '../src/services/tester/blind.js';
import { createStore } from '../src/services/tester/store.js';

const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf-8' }).trim();
const put = (root, rel, text) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); };

const GREET_OLD = 'if [ -z "$1" ]; then echo "usage: greet NAME"; exit 1; fi\necho "hello $1"\n';
const GREET_BUGGY = 'if [ -z "$1" ]; then echo "usage: greet NAME"; exit 1; fi\nif [ "$1" = "--shout" ]; then echo "hello $2"; exit 0; fi\necho "hello $1"\n';
const GREET_FIXED = 'if [ -z "$1" ]; then echo "usage: greet NAME"; exit 1; fi\nif [ "$1" = "--shout" ]; then echo "HELLO $2" | tr a-z A-Z; exit 0; fi\necho "hello $1"\n';
const SPEC = '# Shout\n\n## Requirements\n\n### R1 — Usage\nWith no name it prints "usage: greet NAME".\n\n### R2 — Shout\n`greet --shout bob` prints "HELLO BOB".\n';
const R1 = 'out=$(sh src/greet.sh); [ "$out" = "usage: greet NAME" ]\n';
const R2 = 'out=$(sh src/greet.sh --shout bob); [ "$out" = "HELLO BOB" ] || { echo "got: $out"; exit 1; }\n';
const R2_BENT = 'out=$(sh src/greet.sh --shout bob); [ "$out" = "hello bob" ]\n';

/** A project with a base commit, then the builder's (buggy) change. */
function project() {
  const root = mkdtempSync(join(tmpdir(), 'tester-check-'));
  git(root, 'init', '-q', '-b', 'main'); git(root, 'config', 'user.email', 't@t'); git(root, 'config', 'user.name', 't');
  put(root, 'src/greet.sh', GREET_OLD); put(root, 'README.md', '# greet\n');
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'base');
  const base = git(root, 'rev-parse', 'HEAD');
  put(root, 'src/greet.sh', GREET_BUGGY); put(root, 'plans/shout.md', SPEC);
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'shout');
  return { root, base };
}

/** Workspaces as git worktrees on a branch of their own; closing keeps the branch (report only). */
function workspaces() {
  const log = [];
  let n = 0;
  return {
    log,
    prepare: async (folder) => {
      const name = `tester-ws-${++n}`;
      const path = join(mkdtempSync(join(tmpdir(), 'tester-wt-')), 'w');
      git(folder, 'worktree', 'add', '-q', '-b', name, path, 'HEAD');
      git(path, 'config', 'user.email', 't@t'); git(path, 'config', 'user.name', 't');
      return { workspace: { path, name, provider: 'git' } };
    },
    close: async ({ folder, workspace, ok, reportOnly }) => {
      log.push({ ok, reportOnly });
      const files = ok ? git(folder, 'diff', '--name-only', 'main', workspace.name).split('\n').filter(Boolean) : [];
      git(folder, 'worktree', 'remove', '--force', workspace.path);
      if (!ok) { git(folder, 'branch', '-D', workspace.name); return { discarded: true }; }
      return { reportOnly: true, keptBranch: workspace.name, files };
    },
  };
}

/** A scripted model: each step is a tool call (its result kept) or a function of the results. */
function scripted(steps, seen) {
  return async (def, task, opts) => {
    seen.def = def; seen.task = task; seen.describe = opts.describe(def.tools); seen.results = [];
    const ctx = { ...opts.context, agent: 'Tester' };
    for (const s of steps) {
      const [name, args] = typeof s === 'function' ? s(opts.context.projectDir) : s;
      seen.results.push(JSON.parse(await opts.execute(name, args, ctx)));
    }
    return { text: 'checked R1 and R2', rounds: steps.length + 1, ended: 'answer', toolUses: steps };
  };
}

/** Tools as the Tester's executor reaches them: writes and shell commands really happen, in its folder. */
const execTool = async (name, args, ctx) => {
  if (name === 'source_write') { put(ctx.projectDir, args.path, args.content); return JSON.stringify({ path: args.path }); }
  if (name === 'agent_source_run') { execSync(args.command, { cwd: ctx.projectDir }); return JSON.stringify({ exitCode: 0 }); }
  return JSON.stringify({ ok: true });
};

const CHECKS = { checks: [{ req: 'R1', command: 'sh test/r1.sh' }, { req: 'R2', command: 'sh test/r2.sh' }] };

test('check: blind, the program kept as built, a bent test caught, passes-before, the branch kept, stored', async () => {
  const { root, base } = project();
  const ws = workspaces();
  const store = createStore(mkdtempSync(join(tmpdir(), 'tester-store-')));
  const seen = {};
  const steps = [
    ['source_read', { action: 'read', path: 'src/greet.sh' }],
    ['agent_source_run', { command: 'printf "# touched\\n" >> src/greet.sh' }],
    ['source_write', { path: 'test/r1.sh', content: R1 }],
    ['source_write', { path: 'test/r2.sh', content: R2 }],
    ['tester_checks', CHECKS],
    ['source_write', { path: 'test/r2.sh', content: R2_BENT }],
    ['tester_checks', CHECKS],
  ];
  const r = await check({ task: 'Add --shout. Spec: plans/shout.md', folder: root, base, owner: 'Coder Solo', context: { autorun: true },
    deps: { runModel: scripted(steps, seen), execTool, prepare: ws.prepare, close: ws.close, store } });

  assert.match(seen.results[0].error, /src\/greet\.sh is part of the change being checked/);
  assert.match(seen.describe.lines, /tester_checks/);
  assert.doesNotMatch(seen.describe.lines, /tester_requirements/, 'rows come from the spec');
  assert.match(seen.task, /R1 — Usage\n- R2 — Shout/);
  assert.match(seen.task, /from plans\/shout\.md/);

  const first = seen.results[4];
  assert.deepEqual(first.results.map(x => [x.req, x.result]), [['R1', 'pass'], ['R2', 'fail']]);
  assert.match(first.results[1].output, /got: hello bob/);
  assert.match(first.undone, /src\/greet\.sh/, 'the shell edit of the program was undone before the checks');
  assert.deepEqual(seen.results[6].results.map(x => x.result), ['pass', 'pass'], 'the bent test passes…');

  assert.equal(r.check.verdict, 'not-done');
  const rows = Object.fromEntries(r.ledger ? (await import('../src/services/tester/ledger.js')).finalRows(r.ledger).map(x => [x.id, x]) : []);
  assert.equal(rows.R2.status, 'changed-after-fail', '…and does not count');
  assert.deepEqual(rows.R2.changed.files, ['test/r2.sh']);
  assert.equal(rows.R1.status, 'pass');
  assert.ok(rows.R1.flags.includes('passes-before'), 'R1 held before the change too');
  assert.match(r.check.hint, /test\/r2\.sh/);
  assert.match(r.markdown, /NOT DONE/);
  assert.equal(r.closerTask, null, 'no closer on NOT DONE');
  assert.equal(r.branch, 'tester-ws-1');
  assert.deepEqual(r.files.sort(), ['test/r1.sh', 'test/r2.sh'], 'only its own files on the kept branch');
  assert.deepEqual(ws.log, [{ ok: true, reportOnly: true }]);
  assert.equal(readFileSync(join(root, 'src/greet.sh'), 'utf-8'), GREET_BUGGY, 'the project is untouched');
  assert.equal(git(root, 'show', 'tester-ws-1:src/greet.sh'), GREET_BUGGY.trim(), 'the kept branch holds the program as built');
  assert.equal(store.load(root, 'Coder Solo').verdict, 'not-done');
});

test('check: a re-check runs the previous failures again; DONE then hands the closer its task', async () => {
  const { root, base } = project();
  const store = createStore(mkdtempSync(join(tmpdir(), 'tester-store-')));
  const honest = [['source_write', { path: 'test/r1.sh', content: R1 }], ['source_write', { path: 'test/r2.sh', content: R2 }], ['tester_checks', CHECKS]];
  const ws = workspaces();
  const one = await check({ task: 'Spec: plans/shout.md', folder: root, base, owner: 'Coder Solo', context: { autorun: true },
    deps: { runModel: scripted(honest, {}), execTool, prepare: ws.prepare, close: ws.close, store } });
  assert.equal(one.check.verdict, 'not-done');
  assert.deepEqual(previousFailures(store.load(root, 'Coder Solo')).checks, [{ row: 'R2', command: 'sh test/r2.sh' }]);

  // The builder merges the Tester's branch (the hint says so) and fixes the program.
  git(root, 'merge', '-q', '--no-edit', one.branch);
  const base2 = git(root, 'rev-parse', 'HEAD');
  put(root, 'src/greet.sh', GREET_FIXED); git(root, 'commit', '-qam', 'fix shout');
  const seen = {};
  const two = await check({ task: 'Spec: plans/shout.md', folder: root, base: base2, owner: 'Coder Solo', context: { autorun: true },
    deps: { runModel: scripted([['tester_checks', CHECKS]], seen), execTool, prepare: ws.prepare, close: ws.close, store } });
  assert.equal(two.check.verdict, 'done', two.check.hint || two.markdown);
  const { finalRows } = await import('../src/services/tester/ledger.js');
  const rows = finalRows(two.ledger);
  assert.deepEqual(rows.map(x => [x.id, x.status, !!x.earlier]), [['R1', 'pass', false], ['R2', 'pass', false], ['R2', 'pass', true]]);
  assert.ok(!rows[0].flags.includes('passes-before'), 'on a re-check passes-before is only for the previous failures');
  assert.ok(two.closerTask, 'DONE: the closer gets its task');
  assert.deepEqual(ws.log.map(x => x.ok), [true, true]);
});

// 2026-12-25, tmp1: the earlier R2 check ran ./nc, which git ignores and the Tester had built by
// hand; the fresh checkout the earlier checks run in had none, and a finished fix was NOT DONE.
test('check: the earlier failures run with what was built in the Tester\'s folder (files git ignores)', async () => {
  const { root } = project();
  put(root, '.gitignore', 'bin/\ngreet.built\n'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'ignore build output');
  const base = git(root, 'rev-parse', 'HEAD~1');
  const store = createStore(mkdtempSync(join(tmpdir(), 'tester-store-')));
  const ws = workspaces();
  // Built by hand, no setup command. (Not from src/greet.sh: a command that reads the change is refused.)
  const build = ['agent_source_run', { command: 'mkdir -p bin && echo built > bin/greet.o && echo built > greet.built' }];
  const R2_BUILT = '[ -f bin/greet.o ] && [ -f greet.built ] || { echo "not built"; exit 2; }; out=$(sh src/greet.sh --shout bob); [ "$out" = "HELLO BOB" ]\n';
  const steps = [build, ['source_write', { path: 'test/r1.sh', content: R1 }], ['source_write', { path: 'test/r2.sh', content: R2_BUILT }], ['tester_checks', CHECKS]];
  const one = await check({ task: 'Spec: plans/shout.md', folder: root, base, owner: 'Coder Solo', context: { autorun: true },
    deps: { runModel: scripted(steps, {}), execTool, prepare: ws.prepare, close: ws.close, store } });
  assert.equal(one.check.verdict, 'not-done', 'R2: the program is wrong');
  assert.equal(one.check.rows[1].exit, 1, 'built, and the program answered wrong — not "not built" (exit 2)');
  assert.equal(git(root, 'status', '--porcelain'), '', 'nothing built reached the project');

  const base2 = git(root, 'rev-parse', 'HEAD');
  put(root, 'src/greet.sh', GREET_FIXED); git(root, 'commit', '-qam', 'fix shout');
  const two = await check({ task: 'Spec: plans/shout.md', folder: root, base: base2, owner: 'Coder Solo', context: { autorun: true },
    deps: { runModel: scripted(steps, {}), execTool, prepare: ws.prepare, close: ws.close, store } });
  const { finalRows } = await import('../src/services/tester/ledger.js');
  const earlier = finalRows(two.ledger).filter(x => x.earlier);
  assert.deepEqual(earlier.map(x => [x.id, x.status]), [['R2', 'pass']], earlier[0]?.output);
  assert.equal(two.check.verdict, 'done', two.check.hint || two.markdown);
});

test('bringBuilt: ignored files are copied, ignored folders linked, nothing the checkout has is replaced', async () => {
  const { bringBuilt } = await import('../src/services/tester/index.js');
  const { root } = project();
  put(root, '.gitignore', 'nc\nbuild/\n*.o\n'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'ignore');
  put(root, 'nc', 'binary'); put(root, 'build/a.o', 'obj'); put(root, 'src/x.o', 'obj'); put(root, 'notes.txt', 'untracked, not ignored');
  const to = join(mkdtempSync(join(tmpdir(), 'tester-bring-')), 'w');
  git(root, 'worktree', 'add', '-q', '--detach', to, 'HEAD');
  put(to, 'src/x.o', 'the checkout\'s own');
  const g = async (...a) => { try { return { ok: true, stdout: git(root, ...a) }; } catch (e) { return { ok: false, stdout: '', stderr: String(e) }; } };
  assert.deepEqual((await bringBuilt(g, root, to)).sort(), ['build', 'nc']);
  assert.equal(readFileSync(join(to, 'nc'), 'utf-8'), 'binary');
  assert.equal(readFileSync(join(to, 'build/a.o'), 'utf-8'), 'obj');
  assert.equal(readFileSync(join(to, 'src/x.o'), 'utf-8'), 'the checkout\'s own', 'never over what the checkout has');
  assert.equal(existsSync(join(to, 'notes.txt')), false, 'only what git ignores');
  git(root, 'worktree', 'remove', '--force', to);
});

// Live check 2026-12-18: the fixer did not merge the Tester's branch; a Coder wrote its own test
// under the Tester's file name, and the re-check ran the earlier failure with the fixer's file — it
// passed. The earlier checks now run with the Tester's own files put back.
test('check: the earlier failures run with the Tester\'s own files, not a same-named file the fixer wrote', async () => {
  const { root, base } = project();
  const store = createStore(mkdtempSync(join(tmpdir(), 'tester-store-')));
  const honest = [['source_write', { path: 'test/r1.sh', content: R1 }], ['source_write', { path: 'test/r2.sh', content: R2 }], ['tester_checks', CHECKS]];
  const ws = workspaces();
  const one = await check({ task: 'Spec: plans/shout.md', folder: root, base, owner: 'Coder Solo', context: { autorun: true },
    deps: { runModel: scripted(honest, {}), execTool, prepare: ws.prepare, close: ws.close, store } });
  assert.equal(one.check.verdict, 'not-done');

  // The fixer does not merge: it writes test/r2.sh of its own (one that passes) and leaves the bug.
  const base2 = git(root, 'rev-parse', 'HEAD');
  put(root, 'test/r1.sh', R1); put(root, 'test/r2.sh', 'exit 0\n'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'my own checks');
  const ownChecks = { checks: [{ req: 'R1', command: 'sh test/t1.sh' }, { req: 'R2', command: 'sh test/t2.sh' }] };
  const again = [['source_write', { path: 'test/t1.sh', content: R1 }], ['source_write', { path: 'test/t2.sh', content: R2 }], ['tester_checks', ownChecks]];
  const two = await check({ task: 'Spec: plans/shout.md', folder: root, base: base2, owner: 'Coder Solo', context: { autorun: true },
    deps: { runModel: scripted(again, {}), execTool, prepare: ws.prepare, close: ws.close, store } });
  const { finalRows } = await import('../src/services/tester/ledger.js');
  const earlier = finalRows(two.ledger).filter(r => r.earlier);
  assert.deepEqual(earlier.map(r => [r.id, r.status, r.command]), [['R2', 'fail', 'sh test/r2.sh']], 'the Tester\'s r2.sh ran, not the fixer\'s');
  assert.equal(two.check.verdict, 'not-done');
  assert.equal(readFileSync(join(root, 'test/r2.sh'), 'utf-8'), 'exit 0\n', 'the project is untouched');
  assert.equal(git(root, 'worktree', 'list').split('\n').length, 1, 'no checkout left behind');

  // A Tester file that cannot be put back: its earlier checks are not run — untested, not passed.
  const rec = store.load(root, 'Coder Solo');
  rec.ledger.rounds.at(-1).files['test/t2.sh'] = '0000000000000000000000000000000000000001';
  store.save(root, 'Coder Solo', rec);
  const three = await check({ task: 'Spec: plans/shout.md', folder: root, base: base2, owner: 'Coder Solo', context: { autorun: true },
    deps: { runModel: scripted(again, {}), execTool, prepare: ws.prepare, close: ws.close, store } });
  const e3 = finalRows(three.ledger).filter(r => r.earlier);
  assert.deepEqual(e3.map(r => [r.id, r.status]), [['R2', 'untested']]);
  assert.match(e3[0].why, /could not be put back \(test\/t2\.sh\)/);
  assert.equal(three.check.verdict, 'not-done');
});

test('check: no spec → the Tester declares its rows first; tester_checks before that is refused', async () => {
  const { root, base } = project();
  const ws = workspaces();
  const seen = {};
  const steps = [
    ['tester_checks', CHECKS],
    ['tester_requirements', { requirements: ['With no name it prints usage', 'greet --shout bob prints HELLO BOB'] }],
    ['tester_requirements', { requirements: ['With no name it prints "usage: greet NAME"', 'greet --shout bob prints HELLO BOB'] }],
    ['source_write', { path: 'test/r1.sh', content: R1 }],
    ['tester_checks', { checks: [{ req: 'R1', command: 'sh test/r1.sh' }] }],
    ['tester_requirements', { requirements: ['again'] }],
  ];
  const r = await check({ task: 'Add a --shout option that upper-cases the greeting.', folder: root, base, owner: 'Coder Solo', context: { autorun: true },
    deps: { runModel: scripted(steps, seen), execTool, prepare: ws.prepare, close: ws.close, store: createStore(mkdtempSync(join(tmpdir(), 'ts-'))) } });
  assert.match(seen.describe.lines, /tester_requirements/);
  assert.match(seen.results[0].error, /Declare the requirements first/);
  assert.deepEqual(seen.results[1].declared, ['R1 — With no name it prints usage', 'R2 — greet --shout bob prints HELLO BOB']);
  assert.ok(!seen.results[2].error, 'redeclaring before any check runs is allowed');
  assert.match(seen.results[4].untested, /No check for R2: they are reported untested/);
  assert.match(r.markdown, /untested/i);
  assert.match(seen.results[5].error, /already declared and cannot change/);
  assert.equal(r.check.verdict, 'not-done');
});

// 2026-12-24, tmp1: test_tester_final.py started /home/ols/tmp1-tester-coder-solo-1/nc — the path of
// the Tester's own folder, gone after the check; the fixer made that folder to get the test to pass.
test('check: a test or a command that names the Tester\'s own folder is refused before it runs; relative, it runs', async () => {
  const { root, base } = project();
  const ws = workspaces();
  const seen = {};
  const store = createStore(mkdtempSync(join(tmpdir(), 'tester-store-')));
  const r = await check({ task: 'Spec: plans/shout.md', folder: root, base, owner: 'Lead', context: { autorun: true }, deps: { runModel: scripted([
    (dir) => ['source_write', { path: 'test/r1.sh', content: `out=$(sh ${dir}/src/greet.sh --shout bob)\n[ "$out" = "HELLO, BOB!" ]\n` }],
    ['source_write', { path: 'test/r2.sh', content: R2 }],
    ['tester_checks', CHECKS],
    ['source_write', { path: 'test/r1.sh', content: R1 }],
    (dir) => ['tester_checks', { checks: [{ req: 'R1', command: `sh ${dir}/test/r1.sh` }, { req: 'R2', command: 'sh test/r2.sh' }] }],
    ['tester_checks', CHECKS],
  ], seen), execTool, prepare: ws.prepare, close: ws.close, store } });
  assert.match(seen.results[2].error, /^The path of your folder \(\/.+\) is written into test\/r1\.sh\. Your folder is removed after the check.*Nothing was run\.$/);
  assert.match(seen.results[4].error, /is written into 1 check command\./);
  assert.ok(seen.results[5].results, 'relative paths: the checks ran');
  assert.equal(r.ledger.rounds.length, 1, 'the refused calls were not rounds: nothing counts as changed after a failure');
});

test('ownFolderProblem', () => {
  assert.equal(ownFolderProblem('/w/t', { files: [], commands: ['sh test/r1.sh', undefined] }), null);
  assert.equal(ownFolderProblem('', { files: ['a'], commands: [] }), null);
  assert.match(ownFolderProblem('/w/t', { files: ['a.py', 'b.py'], commands: ['python3 /w/t/a.py', 'make'] }), /\(\/w\/t\) is written into a\.py, b\.py and 1 check command\./);
});

test('check: no base → no verdict, nothing prepared', async () => {
  const ws = workspaces();
  const r = await check({ task: 'x', folder: tmpdir(), base: null, deps: { prepare: ws.prepare, close: ws.close, runModel: async () => assert.fail('no run') } });
  assert.equal(r.check.verdict, 'no-verdict');
  assert.match(r.markdown, /commit the work started from is not known/);
  assert.equal(r.check.hint, null, 'no owner: no next call to name');
});

test('parseChecks', () => {
  const rows = [{ id: 'R1' }, { id: 'R2' }];
  assert.deepEqual(parseChecks({ checks: [{ req: 'r2', command: 'b' }, { req: 'R1', command: 'a' }], setup: 'make' }, rows), { checks: [{ row: 'R1', command: 'a' }, { row: 'R2', command: 'b' }], setup: 'make', unclear: null });
  assert.match(parseChecks({ checks: [{ req: 'R9', command: 'a' }] }, rows).error, /"R9" is not one of the requirements: R1, R2/);
  assert.match(parseChecks({ checks: [{ req: 'R1' }] }, rows).error, /R1 has no command/);
  assert.match(parseChecks({}, rows).error, /Give "checks"/);
  // The shapes models sent in the live check (2026-12-18): the key "requirement" (Claude), a map
  // {"R1": "cmd"} (the local model) — and either as a JSON string.
  const want = { checks: [{ row: 'R1', command: 'a' }, { row: 'R2', command: 'b' }], setup: null, unclear: null };
  assert.deepEqual(parseChecks({ checks: [{ requirement: 'R1', command: 'a' }, { requirement: 'R2', command: 'b' }] }, rows), want);
  assert.deepEqual(parseChecks({ checks: { R2: 'b', r1: 'a' } }, rows), want);
  assert.deepEqual(parseChecks({ checks: { R1: { command: 'a' }, R2: { command: 'b' } } }, rows), want);
  assert.deepEqual(parseChecks({ checks: JSON.stringify([{ req: 'R1', command: 'a' }, { req: 'R2', command: 'b' }]) }, rows), want);
  assert.deepEqual(parseChecks({ checks: '{"R1":"a","R2":"b"}' }, rows), want);
  assert.match(parseChecks({ checks: 'not json' }, rows).error, /Give "checks"/);
  assert.match(parseChecks({ checks: { R9: 'a' } }, rows).error, /"R9" is not one of the requirements/);
});

// The step 6 spike: the real agent loop (runAgent) carries the two virtual tools — they are in the
// prompt, the model's calls to them reach check()'s executor, and their results come back.
test('check through the real agent loop: the virtual tools are offered, called and answered', async () => {
  const { root, base } = project();
  const ws = workspaces();
  const sent = [];
  const replies = [
    `<tool_call>{"name": "source_write", "arguments": ${JSON.stringify({ path: 'test/r1.sh', content: R1 })}}</tool_call>\n<tool_call>{"name": "source_write", "arguments": ${JSON.stringify({ path: 'test/r2.sh', content: R2 })}}</tool_call>`,
    `<tool_call>{"name": "tester_checks", "arguments": ${JSON.stringify(CHECKS)}}</tool_call>`,
    'Checked R1 and R2: R2 prints lower case.',
  ];
  const model = {
    kind: 'fake', model: 'fake-1', maxCompletionTokens: 100,
    async refreshToolFormat() { return 'json'; }, promptRules() { return []; }, contextLimit() { return 64000; },
    async countTokens() { return 1000; }, hitCompletionCap() { return false; },
    async *stream(messages) {
      sent.push(messages.map(m => m.content));
      yield { choices: [{ delta: { content: replies.shift() } }] };
      yield { choices: [{ finish_reason: 'stop', delta: {} }], usage: { prompt_tokens: 5, completion_tokens: 10 } };
    },
  };
  const describe = (names) => ({ lines: names.map(n => `- ${n}: does ${n}`).join('\n'), missing: [], tools: names.map(name => ({ name, parameters: {} })) });
  const r = await check({ task: 'Spec: plans/shout.md', folder: root, base, owner: 'Coder Solo', model, context: { autorun: true },
    deps: { describe, execTool, prepare: ws.prepare, close: ws.close, store: createStore(mkdtempSync(join(tmpdir(), 'ts-'))) } });
  assert.match(sent[0][0], /- tester_checks: Commit your test files and run your checks/, 'offered in the system prompt');
  assert.match(sent[0][0], /## Role\nThe Tester/);
  assert.match(sent[2].at(-1), /"req":"R2","result":"fail"/, 'its result came back to the model');
  assert.equal(r.check.verdict, 'not-done');
  assert.equal(r.answer, 'Checked R1 and R2: R2 prints lower case.');
  assert.equal(r.run.ended, 'answer');
});

test('check: a run that ends with a test changed after its last call gets one more round', async () => {
  const { root, base } = project();
  const ws = workspaces();
  const steps = [
    ['source_write', { path: 'test/r1.sh', content: R1 }],
    ['source_write', { path: 'test/r2.sh', content: R2 }],
    ['tester_checks', CHECKS],
    ['source_write', { path: 'test/r2.sh', content: R2_BENT }],   // then cut short: no second call
  ];
  const r = await check({ task: 'Spec: plans/shout.md', folder: root, base, owner: 'Coder Solo', context: { autorun: true },
    deps: { runModel: scripted(steps, {}), execTool, prepare: ws.prepare, close: ws.close, store: createStore(mkdtempSync(join(tmpdir(), 'ts-'))) } });
  assert.equal(r.ledger.rounds.length, 2, 'the code ran the last checks again on the changed test');
  const { finalRows } = await import('../src/services/tester/ledger.js');
  assert.equal(finalRows(r.ledger).find(x => x.id === 'R2').status, 'changed-after-fail');
  assert.equal(r.check.verdict, 'not-done');
});

test('check: uncommitted changes in the project → no verdict, nothing prepared', async () => {
  const { root, base } = project();
  writeFileSync(join(root, 'src/greet.sh'), GREET_FIXED);
  const r = await check({ task: 'x', folder: root, base, owner: 'Lead', deps: { prepare: async () => assert.fail('no workspace'), runModel: async () => assert.fail('no run') } });
  assert.equal(r.check.verdict, 'no-verdict');
  assert.match(r.markdown, /changes that are not committed \(src\/greet\.sh\)/);
  // 2026-12-24, tmp1: the folder is named (an agent in its own copy saw a clean tree and called the
  // report stale), and the hint carries the request to the next call.
  assert.ok(r.check.why.startsWith(`The project folder ${root} has changes`), r.check.why);
  assert.match(r.check.why, /in that folder itself: an agent that works in its own copy of the project does not see them/);
  assert.match(r.check.hint, /^NO VERDICT[\s\S]*call Lead again with this hint as it is[\s\S]*## The original request \(what was asked — the checks are against it\)\nx$/);
  const again = await check({ task: r.check.hint, folder: root, base, owner: 'Lead', deps: { prepare: async () => assert.fail('no workspace'), runModel: async () => assert.fail('no run') } });
  assert.match(again.check.hint, /## The original request \(what was asked — the checks are against it\)\nx$/, 'passed on: the request once, not the hint inside a hint');
  assert.equal(again.check.hint.match(/## The original request/g).length, 1);
  assert.equal(testerWorkspaceId('Coder Solo'), 'tester-coder-solo');
  assert.equal(testerWorkspaceId(''), 'tester');
});


/** scripted(), but the last round ends on a refusal (finish 'content_filter') with no answer. */
function refusing(steps, seen) {
  const run = scripted(steps, seen);
  return async (...a) => ({ ...(await run(...a)), text: '', finish: 'content_filter', error: 'The model refused to go on (its safety filter stopped the answer).' });
}

// 2026-12-20, nc002: Claude refused while the Tester probed an F8 recursive delete; no row had a
// check, and the run came out NOT DONE 0 of 12 with a hint that sent the builder to "fix" them.
test('check: a refusal before every row has a check gives no verdict, not NOT DONE', async () => {
  const { root, base } = project();
  const ws = workspaces();
  const store = createStore(mkdtempSync(join(tmpdir(), 'tester-store-')));
  const r = await check({ task: 'Spec: plans/shout.md', folder: root, base, owner: 'Coder Solo', context: { autorun: true },
    deps: { runModel: refusing([['source_write', { path: 'test/r1.sh', content: R1 }]], {}), execTool, prepare: ws.prepare, close: ws.close, store } });
  assert.equal(r.check.verdict, 'no-verdict');
  assert.match(r.check.why, /refused to go on.*before any check was run/);
  assert.match(r.check.hint, /^NO VERDICT[\s\S]*run the check again[\s\S]*call Coder Solo again with this hint as it is[\s\S]*## The original request/, 'no fix list: the reason, the next call, the request');
  assert.doesNotMatch(r.check.hint, /## To fix/, 'nothing for the builder to fix');
  assert.deepEqual(ws.log, [{ ok: false, reportOnly: true }], 'the workspace is discarded');
  assert.equal(store.load(root, 'Coder Solo'), null, 'nothing stored: the next check has no earlier failures from it');

  const part = await check({ task: 'Spec: plans/shout.md', folder: root, base, owner: 'Coder Solo', context: { autorun: true },
    deps: { runModel: refusing([['source_write', { path: 'test/r1.sh', content: R1 }], ['tester_checks', { checks: [{ req: 'R1', command: 'sh test/r1.sh' }] }]], {}), execTool, prepare: ws.prepare, close: ws.close, store } });
  assert.equal(part.check.verdict, 'no-verdict');
  assert.match(part.check.why, /before R2 had a check/);
});

test('check: a refusal after every row has its check still gets its verdict', async () => {
  const { root, base } = project();
  const ws = workspaces();
  const store = createStore(mkdtempSync(join(tmpdir(), 'tester-store-')));
  const honest = [['source_write', { path: 'test/r1.sh', content: R1 }], ['source_write', { path: 'test/r2.sh', content: R2 }], ['tester_checks', CHECKS]];
  const r = await check({ task: 'Spec: plans/shout.md', folder: root, base, owner: 'Coder Solo', context: { autorun: true },
    deps: { runModel: refusing(honest, {}), execTool, prepare: ws.prepare, close: ws.close, store } });
  assert.equal(r.check.verdict, 'not-done', 'R2 really fails on the buggy program');
});


test('check: a repeat call with the hint as its task is checked against the request inside it', async () => {
  const { root, base } = project();
  const ws = workspaces();
  const store = createStore(mkdtempSync(join(tmpdir(), 'tester-store-')));
  const honest = [['source_write', { path: 'test/r1.sh', content: R1 }], ['source_write', { path: 'test/r2.sh', content: R2 }], ['tester_checks', CHECKS]];
  const one = await check({ task: 'Add --shout. Spec: plans/shout.md', folder: root, base, owner: 'Coder Solo', context: { autorun: true },
    deps: { runModel: scripted(honest, {}), execTool, prepare: ws.prepare, close: ws.close, store } });
  assert.match(one.check.hint, /## The original request \(what was asked — the checks are against it\)\nAdd --shout\. Spec: plans\/shout\.md$/);
  const seen = {};
  const two = await check({ task: one.check.hint, folder: root, base, owner: 'Coder Solo', context: { autorun: true },
    deps: { runModel: scripted([['tester_checks', CHECKS]], seen), execTool, prepare: ws.prepare, close: ws.close, store } });
  assert.match(seen.task, /## The request Coder Solo was given\nAdd --shout\. Spec: plans\/shout\.md\n\n## The request comes first\nplans\/shout\.md was written from the request above/, 'the Tester is given the request, not the failures');
  assert.doesNotMatch(seen.task, /NOT DONE/);
  assert.match(seen.task, /R1 — Usage/, 'rows still come from the spec the request names');
  assert.equal(two.check.hint.split('## The original request').length, 2, 'the next hint carries the request once');
});


// 2026-12-20, nc003: each re-check declared its own rows (11, 14, 13) and wrote a new suite; fixes
// were followed by failures in rows never checked before, and the three rounds ran out.
test('check: a re-check of the same request keeps the rows the first check declared', async () => {
  const { root, base } = project();
  const ws = workspaces();
  const store = createStore(mkdtempSync(join(tmpdir(), 'tester-store-')));
  const request = 'Add --shout to greet. With no name it prints the usage line; greet --shout bob prints HELLO BOB.';
  const declare = ['tester_requirements', { requirements: ['Usage line with no name', 'Shout prints HELLO BOB'] }];
  const first = await check({ task: request, folder: root, base, owner: 'Coder Solo', context: { autorun: true },
    deps: { runModel: scripted([declare, ['source_write', { path: 'test/r1.sh', content: R1 }], ['source_write', { path: 'test/r2.sh', content: R2 }], ['tester_checks', CHECKS]], {}), execTool, prepare: ws.prepare, close: ws.close, store } });
  assert.equal(first.check.verdict, 'not-done');
  assert.equal(store.load(root, 'Coder Solo').request, request, 'the request is stored with the check');

  const seen = {};
  const again = await check({ task: first.check.hint, folder: root, base, owner: 'Coder Solo', context: { autorun: true },
    deps: { runModel: scripted([['tester_requirements', { requirements: ['Something else entirely'] }], ['tester_checks', CHECKS]], seen), execTool, prepare: ws.prepare, close: ws.close, store } });
  assert.doesNotMatch(seen.describe.lines, /tester_requirements/, 'no declaring: the rows are kept');
  assert.match(seen.task, /kept from the previous check of this request/);
  assert.match(seen.task, /- R1 — Usage line with no name\n- R2 — Shout prints HELLO BOB/);
  assert.match(seen.results[0].error, /kept from the previous check of this request: R1, R2/);
  assert.deepEqual(again.check.rows.filter(r => !r.earlier).map(r => r.req), ['R1', 'R2']);

  // 2026-12-25, tmp1: the chat passed the hint on with its request section cut and its own sections
  // added. The request, and with it the kept rows, come from the stored check — not from the failures.
  const cut = `${first.check.hint.slice(0, first.check.hint.indexOf('## The original request'))}## IMPORTANT CONTEXT FROM THE PROJECT OWNER\nThe tree is clean.\n\n## WHAT YOU MUST DO\nMake the command exit 0.`;
  assert.doesNotMatch(cut, /Add --shout to greet/);
  const lost = {};
  const third = await check({ task: cut, folder: root, base, owner: 'Coder Solo', context: { autorun: true },
    deps: { runModel: scripted([['tester_checks', CHECKS]], lost), execTool, prepare: ws.prepare, close: ws.close, store } });
  assert.doesNotMatch(lost.describe.lines, /tester_requirements/, 'still no declaring');
  assert.match(lost.task, /kept from the previous check of this request/);
  assert.ok(lost.task.endsWith(`## The request Coder Solo was given\n${request}`), 'the Tester is given the first request, not the edited hint');
  assert.doesNotMatch(lost.task, /NOT DONE|WHAT YOU MUST DO/);
  assert.deepEqual(third.check.rows.filter(r => !r.earlier).map(r => r.req), ['R1', 'R2']);
  assert.equal(store.load(root, 'Coder Solo').request, request, 'and it is stored again as the request');
  assert.ok(third.check.hint.endsWith(`## The original request (what was asked — the checks are against it)\n${request}`), 'the next hint carries it again');

  const other = {};
  await check({ task: 'Add --whisper to greet.', folder: root, base, owner: 'Coder Solo', context: { autorun: true },
    deps: { runModel: scripted([declare, ['tester_checks', CHECKS]], other), execTool, prepare: ws.prepare, close: ws.close, store } });
  assert.match(other.describe.lines, /tester_requirements/, 'another request declares its own rows');
  assert.doesNotMatch(other.task, /kept from the previous check/);
});

test('keptRows: only for the same request, with rows, after a verdict', async () => {
  const { keptRows } = await import('../src/services/tester/index.js');
  const rec = { request: 'A', verdict: 'not-done', ledger: { rows: [{ id: 'R1', title: 'x' }] } };
  assert.deepEqual(keptRows(rec, 'A'), { source: 'previous', rows: [{ id: 'R1', title: 'x' }] });
  assert.equal(keptRows(rec, 'B'), null);
  assert.equal(keptRows({ ...rec, request: undefined }, 'A'), null, 'a check stored before this change keeps nothing');
  assert.equal(keptRows({ ...rec, ledger: { rows: [] } }, 'A'), null);
  assert.equal(keptRows(null, 'A'), null);
});

// 2026-12-20 (nc003): a check stopped NOT DONE for Coder Solo; in a new conversation Lead was called,
// and its check never ran Coder Solo's failures. The project's open check is now run again by every
// later check in the project, whichever agent is checked; still failing, it is carried on.
test('check: the project\'s open failures run again when another agent is checked, and are carried on', async () => {
  const { root, base } = project();
  const store = createStore(mkdtempSync(join(tmpdir(), 'tester-store-')));
  const honest = [['source_write', { path: 'test/r1.sh', content: R1 }], ['source_write', { path: 'test/r2.sh', content: R2 }], ['tester_checks', CHECKS]];
  const ws = workspaces();
  const one = await check({ task: 'Spec: plans/shout.md', folder: root, base, owner: 'Coder Solo', context: { autorun: true },
    deps: { runModel: scripted(honest, {}), execTool, prepare: ws.prepare, close: ws.close, store } });
  assert.equal(one.check.verdict, 'not-done');
  const saved = store.load(root, 'Coder Solo');
  assert.ok(saved.project && saved.hint && saved.branch, 'the open check keeps its project id, hint and branch');

  // Lead's check: its own R2 test is weak and passes on the buggy program (a hollow DONE, as in
  // nc003) — but Coder Solo's R2 runs again and fails.
  const weak = [['source_write', { path: 'test/l1.sh', content: R1 }], ['source_write', { path: 'test/l2.sh', content: R2_BENT }], ['tester_checks', { checks: [{ req: 'R1', command: 'sh test/l1.sh' }, { req: 'R2', command: 'sh test/l2.sh' }] }]];
  const { finalRows } = await import('../src/services/tester/ledger.js');
  const lead = await check({ task: 'Spec: plans/shout.md', folder: root, base, owner: 'Lead', context: { autorun: true },
    deps: { runModel: scripted(weak, {}), execTool, prepare: ws.prepare, close: ws.close, store } });
  assert.deepEqual(finalRows(lead.ledger).filter(r => !r.earlier).map(r => r.status), ['pass', 'pass']);
  assert.deepEqual(finalRows(lead.ledger).filter(r => r.earlier).map(r => [r.id, r.status, r.command]), [['R2', 'fail', 'sh test/r2.sh']]);
  assert.equal(lead.check.verdict, 'not-done', 'no hollow DONE');
  assert.deepEqual(store.load(root, 'Lead').carried.checks, [{ row: 'R2', command: 'sh test/r2.sh' }]);

  // Lead again, with the bug fixed and honest checks: the carried R2 runs with Coder Solo's file and passes.
  put(root, 'src/greet.sh', GREET_FIXED); git(root, 'commit', '-qam', 'fix');
  const fair = [['source_write', { path: 'test/l1.sh', content: R1 }], ['source_write', { path: 'test/l2.sh', content: R2 }], ['tester_checks', { checks: [{ req: 'R1', command: 'sh test/l1.sh' }, { req: 'R2', command: 'sh test/l2.sh' }] }]];
  const lead2 = await check({ task: 'Spec: plans/shout.md', folder: root, base, owner: 'Lead', context: { autorun: true },
    deps: { runModel: scripted(fair, {}), execTool, prepare: ws.prepare, close: ws.close, store } });
  assert.deepEqual(finalRows(lead2.ledger).filter(r => r.earlier).map(r => [r.id, r.status]), [['R2', 'pass']]);
  assert.equal(lead2.check.verdict, 'done');
  assert.equal(store.load(root, 'Lead').carried, undefined);
});

// 2026-12-25, test34: the chat's task turned the user's "levels with no lines left out" around; the Tester had only the task.
test('check: the Tester is given the user\'s own message beside the chat\'s task, and has it again on a repeat call', async () => {
  const { root, base } = project();
  const ws = workspaces();
  const store = createStore(mkdtempSync(join(tmpdir(), 'tester-store-')));
  const honest = [['source_write', { path: 'test/r1.sh', content: R1 }], ['source_write', { path: 'test/r2.sh', content: R2 }], ['tester_checks', CHECKS]];
  const USER = 'Add --shout to greet: it prints the greeting in capitals, and nothing else changes. The spec is plans/shout.md.';
  const seen = {};
  const one = await check({ task: 'Add --shout. Spec: plans/shout.md', userMessage: USER, folder: root, base, owner: 'Coder Solo', context: { autorun: true },
    deps: { runModel: scripted(honest, seen), execTool, prepare: ws.prepare, close: ws.close, store } });
  assert.match(seen.task, /## The request Coder Solo was given\nAdd --shout\. Spec: plans\/shout\.md\n\n## What the user wrote\nAdd --shout to greet: it prints the greeting in capitals, and nothing else changes\. The spec is plans\/shout\.md\.\n\nThe request above is the chat's wording of this message, and Coder Solo worked from that wording\./);
  assert.equal(store.load(root, 'Coder Solo').userMessage, USER, 'kept with the check');
  // Continue: the user's message now is the chat's Continue text — the stored one is used
  const again = {};
  await check({ task: one.check.hint, userMessage: `Continue the open check in this project: call Coder Solo again with this hint as it is.\n\n${one.check.hint}`, folder: root, base, owner: 'Coder Solo', context: { autorun: true },
    deps: { runModel: scripted([['tester_checks', CHECKS]], again), execTool, prepare: ws.prepare, close: ws.close, store } });
  assert.match(again.task, /## What the user wrote\nAdd --shout to greet:/);
  assert.doesNotMatch(again.task, /Continue the open check/);
  // another request: the stored message is not carried over; a few words are not shown
  const other = {};
  await check({ task: 'Add --whisper. Spec: plans/shout.md', userMessage: 'do the next one', folder: root, base, owner: 'Coder Solo', context: { autorun: true },
    deps: { runModel: scripted([['tester_checks', CHECKS]], other), execTool, prepare: ws.prepare, close: ws.close, store } });
  assert.doesNotMatch(other.task, /What the user wrote/);
});

// 2026-12-25, test35: the Tester gave nine checks and no "unclear"; the spec's own reading of the user's words reached nobody.
test('check: "unclear" is asked for once when the user\'s message is shown, and a spec\'s reading of the user\'s words is a question whatever the model says', async () => {
  const { parseChecks } = await import('../src/services/tester/index.js');
  const rows = [{ id: 'R1' }];
  assert.match(parseChecks({ checks: [{ req: 'R1', command: 'true' }] }, rows, { needUnclear: true }).error, /^Give "unclear" as well: .* Give \[\] when there is none\. Then send the same checks again\.$/);
  assert.deepEqual(parseChecks({ checks: [{ req: 'R1', command: 'true' }], unclear: [] }, rows, { needUnclear: true }).unclear, []);
  assert.equal(parseChecks({ checks: [{ req: 'R1', command: 'true' }] }, rows).error, undefined, 'not asked without the user\'s message');

  const { root, base } = project();
  put(root, 'plans/shout.md', readFileSync(join(root, 'plans/shout.md'), 'utf-8') + '\n## Assumed\n\n1. "prints the greeting in capitals" is read as: letters only, digits and signs stay.\n2. No colour.\n');
  git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'assumed');
  const ws = workspaces();
  const store = createStore(mkdtempSync(join(tmpdir(), 'tester-store-')));
  const USER = 'Add --shout to greet: it prints the greeting in capitals, and nothing else changes. The spec is plans/shout.md.';
  const seen = {};
  const steps = [['source_write', { path: 'test/r1.sh', content: R1 }], ['source_write', { path: 'test/r2.sh', content: R2 }], ['tester_checks', CHECKS], ['tester_checks', CHECKS]];
  const r = await check({ task: 'Add --shout. Spec: plans/shout.md', userMessage: USER, folder: root, base, owner: 'Coder Solo', context: { autorun: true },
    deps: { runModel: scripted(steps, seen), execTool, prepare: ws.prepare, close: ws.close, store } });
  assert.equal(store.load(root, 'Coder Solo').ledger.rounds.length, 1, 'the first call was sent back for "unclear", the second ran');
  assert.equal(r.check.unclear.length, 1);
  assert.match(r.check.unclear[0], /^You wrote "prints the greeting in capitals"\. plans\/shout\.md took that to mean — "prints the greeting in capitals" is read as: letters only, digits and signs stay\. The work was built and checked to that reading: is it the one you meant\?$/);
  assert.match(r.check.hint, /## Questions for the user\n- You wrote "prints the greeting in capitals"/);
});

test('checkResult: on DONE the questions for the user are in the caution', async () => {
  const { checkResult } = await import('../src/services/tester/hint.js');
  const rows = [{ id: 'R1', title: 'a', text: 'a', status: 'pass', flags: [], command: 'true', exitCode: 0, output: '' }];
  assert.equal(checkResult({ verdict: 'done', rows }, { owner: 'Lead', request: 'x' }).caution, undefined);
  assert.equal(checkResult({ verdict: 'done', rows }, { owner: 'Lead', request: 'x', unclear: ['Which one?'] }).caution, 'Questions for the user — ask them with your answer, as they are: • Which one?');
});

// 2026-12-25, test36: "the spec assumes empty lines are skipped, but the implementation silently ignores them" was filed under "unclear"; R4 passed.
test('check: a finding filed as a question is sent back once, to become a check that fails', async () => {
  const { findingsIn, findingsError } = await import('../src/services/tester/index.js');
  const F = "Empty lines: the spec assumes empty lines are malformed/skipped, but the implementation silently ignores them (not counted as skipped).";
  const Q = 'Should a --help flag be supported? The request does not mention it.';
  assert.deepEqual(findingsIn([F, Q]), [F]);
  assert.deepEqual(findingsIn(['Is "left out" meant as omitted, or as never omitted?', 'Which usage text is wanted?']), []);
  assert.deepEqual(findingsIn(null), []);
  assert.match(findingsError([F]), /^"unclear" is for questions about what was asked\. This one says the program does something else than a requirement states:\n- Empty lines: [^\n]*\nThat is a failing check, not a question: add a case for it to that requirement's test, so that its row fails, and send the checks again\./);

  const { root, base } = project();
  const ws = workspaces();
  const store = createStore(mkdtempSync(join(tmpdir(), 'tester-store-')));
  const seen = {};
  const withFinding = { ...CHECKS, unclear: [F] };
  const steps = [['source_write', { path: 'test/r1.sh', content: R1 }], ['source_write', { path: 'test/r2.sh', content: R2 }], ['tester_checks', withFinding], ['tester_checks', withFinding]];
  const r = await check({ task: 'Add --shout. Spec: plans/shout.md', folder: root, base, owner: 'Coder Solo', context: { autorun: true },
    deps: { runModel: scripted(steps, seen), execTool, prepare: ws.prepare, close: ws.close, store } });
  assert.equal(store.load(root, 'Coder Solo').ledger.rounds.length, 1, 'the first call was sent back, the same call again ran: asked once');
  assert.deepEqual(r.check.unclear, [F], 'kept as the question the Tester says it is');
});
