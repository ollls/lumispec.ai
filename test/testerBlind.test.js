import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { readableChange, blindPolicy, readProblem, writeProblem, commandProblem, filterGrep, blindExecute, resolveName, preexistingChanges, readChangeSets, relPath } from '../src/services/tester/blind.js';

const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf-8' }).trim();
const put = (root, rel, text) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); };

/** A project: a base commit, then a builder's change. → { root, base }. */
function project() {
  const root = mkdtempSync(join(tmpdir(), 'tester-blind-'));
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 't@t'); git(root, 'config', 'user.name', 't');
  put(root, 'src/cli.js', 'old cli\n'); put(root, 'src/util.js', 'util\n'); put(root, 'README.md', '# tool\n');
  put(root, 'test/old.test.js', 'old test\n'); put(root, 'package.json', '{}\n');
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'base');
  const base = git(root, 'rev-parse', 'HEAD');
  put(root, 'src/cli.js', 'new cli with --max-report\n'); put(root, 'src/report.js', 'report code\n');
  put(root, 'test/report.test.js', 'builder test\n'); put(root, 'README.md', '# tool\n--max-report\n');
  put(root, 'docs/report.md', 'doc\n'); put(root, 'package.json', '{"x":1}\n'); put(root, 'plans/max-report.md', 'spec\n');
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'the change');
  return { root, base };
}

test('readChangeSets + blindPolicy: the change\'s source and the builder\'s tests are refused; docs, spec and build files are not', async () => {
  const { root, base } = project();
  const sets = await readChangeSets(root, base);
  assert.deepEqual(sets.changed, ['README.md', 'docs/report.md', 'package.json', 'plans/max-report.md', 'src/cli.js', 'src/report.js', 'test/report.test.js']);
  assert.ok(sets.existing.includes('src/util.js') && sets.existing.includes('test/old.test.js'));
  const p = blindPolicy(sets);
  assert.deepEqual([...p.refused].sort(), ['src/cli.js', 'src/report.js', 'test/report.test.js']);
  assert.match((await readChangeSets(root, 'nope')).error, /^the change could not be read/);
});

test('readableChange', () => {
  for (const f of ['README.md', 'docs/x.js', 'plans/a.md', 'Makefile', 'CMakeLists.txt', 'src/x.mk', 'notes.txt', 'LICENSE', 'Cargo.toml', 'requirements-dev.txt', '.gitignore']) assert.ok(readableChange(f), f);
  for (const f of ['src/report.js', 'test/report.test.js', 'src/help.js', 'tests/test_store.c', 'setup.py']) assert.ok(!readableChange(f), f);
});

const POLICY = blindPolicy({ changed: ['src/cli.js', 'src/report.js', 'test/report.test.js', 'README.md'], existing: ['src/cli.js', 'src/util.js', 'README.md', 'test/old.test.js', 'package.json'] });

test('readProblem: a refused file is not read; unchanged files and its own are', () => {
  assert.match(readProblem(POLICY, { action: 'read', path: 'src/report.js' }), /^src\/report\.js is part of the change being checked, so you do not read it\. You test what was asked/);
  assert.match(readProblem(POLICY, { path: './test/report.test.js' }), /part of the change/);
  assert.match(readProblem(POLICY, { path: '/p/src/cli.js' }, '/p'), /part of the change/, 'an absolute path inside the folder');
  assert.equal(readProblem(POLICY, { path: 'src/util.js' }), null);
  assert.equal(readProblem(POLICY, { path: 'README.md' }), null, 'the README is what a user reads');
  assert.equal(readProblem(POLICY, { path: 'test/acceptance.test.js' }), null, 'its own file');
  assert.equal(readProblem(POLICY, { action: 'tree' }), null);
  assert.match(readProblem(POLICY, { action: 'grep', pattern: 'x', path: 'src/report.js' }), /part of the change/, 'a grep inside a refused file');
});

test('writeProblem: no file that existed when the run began', () => {
  assert.match(writeProblem(POLICY, 'src/cli.js'), /^src\/cli\.js was in the project before your run: you change no file of the project/);
  assert.match(writeProblem(POLICY, 'package.json'), /before your run/, 'not the build file either');
  assert.match(writeProblem(POLICY, 'test/old.test.js'), /before your run/);
  assert.equal(writeProblem(POLICY, 'test/acceptance-max-report.test.js'), null);
});

test('commandProblem: reading the change through the shell is refused; running the program is not', () => {
  const refused = ['cat src/report.js', 'head -n 50 ./src/cli.js', 'sed -n 1,40p src/report.js', 'grep -n max src/report.js', 'grep -rn max src',
    'rg max', 'git show HEAD', 'git diff HEAD~1', 'git log -p', 'cp test/report.test.js /tmp/x', 'node -e "console.log(require(\'fs\').readFileSync(\'src/report.js\',\'utf8\'))"',
    'python3 -c "print(open(\'src/cli.js\').read())"', 'cd src && cat report.js', 'echo $(cat src/report.js)', 'ls; less test/report.test.js'];
  for (const c of refused) assert.ok(commandProblem(POLICY, c), c);
  const allowed = ['node src/cli.js --help', 'node src/cli.js --max-report 2 /tmp/t/doc.md', 'npm test', 'cat README.md', 'cat src/util.js', 'grep -n x README.md',
    'git status', 'python3 tests/run.py', 'mkdir -p /tmp/t && printf "x" > /tmp/t/a.md', 'wc -l test/old.test.js', 'cat src/report.json'];
  for (const c of allowed) assert.equal(commandProblem(POLICY, c), null, c);
  assert.match(commandProblem(POLICY, 'cat src/report.js'), /^"cat" here reads src\/report\.js, which is part of the change being checked\./);
  assert.match(commandProblem(POLICY, 'git log -p'), /^"git log" shows the change/);
  assert.match(commandProblem(POLICY, 'grep -R x .'), /source_read's grep instead/);
});

test('filterGrep: the refused files\' lines are taken out, and it says so', () => {
  const r = { pattern: 'max', matchCount: 3, matches: ['src/report.js:3:const max = 1', 'README.md:2:--max-report', 'test/report.test.js:9:max'] };
  assert.deepEqual(filterGrep(r, POLICY), { pattern: 'max', matchCount: 1, matches: ['README.md:2:--max-report'], hiddenNote: '2 matches in files of the change being checked were left out: you do not read them.' });
  const clean = { matches: ['README.md:2:x'], matchCount: 1 };
  assert.equal(filterGrep(clean, POLICY), clean);
  assert.deepEqual(filterGrep({ error: 'x' }, POLICY), { error: 'x' });
});

test('blindExecute: refusals never reach the tool; the rest pass through, grep filtered', async () => {
  const calls = [];
  const inner = async (name, args) => { calls.push(name); return JSON.stringify(name === 'source_read' && (args.action === 'grep' || args.pattern) ? { matches: ['src/cli.js:1:x', 'README.md:1:x'], matchCount: 2 } : { ok: true }); };
  const ex = blindExecute(inner, POLICY, '/p');
  assert.match(JSON.parse(await ex('source_read', { action: 'read', path: 'src/report.js' })).error, /part of the change/);
  assert.match(JSON.parse(await ex('source_write', { path: 'src/cli.js', content: 'x' })).error, /before your run/);
  assert.match(JSON.parse(await ex('source_edit', { path: 'README.md', old_string: 'a', new_string: 'b' })).error, /before your run/);
  assert.match(JSON.parse(await ex('agent_source_run', { command: 'cat src/report.js' })).error, /part of the change/);
  assert.deepEqual(calls, [], 'none reached the tool');
  assert.deepEqual(JSON.parse(await ex('source_read', { pattern: 'x' })).matches, ['README.md:1:x'], 'a grep named by its pattern alone is filtered too');
  assert.deepEqual(JSON.parse(await ex('source_write', { path: 'test/acceptance.test.js', content: 'x' })), { ok: true });
  assert.deepEqual(JSON.parse(await ex('source_test', {})), { ok: true });
  assert.deepEqual(JSON.parse(await ex('source_read', { action: 'read', path: 'src/util.js' })), { ok: true });
});

test('preexistingChanges: what a shell command changed in the project\'s own files, to undo', () => {
  const porcelain = [' M src/cli.js', 'M  package.json', ' D src/util.js', '?? test/acceptance.test.js', 'R  test/old.test.js -> test/moved.test.js', ' M test/acceptance-own.js'].join('\n');
  const existing = new Set(['src/cli.js', 'package.json', 'src/util.js', 'test/old.test.js']);
  assert.deepEqual(preexistingChanges(porcelain, existing), ['src/cli.js', 'package.json', 'src/util.js', 'test/old.test.js']);
  assert.deepEqual(preexistingChanges('', existing), []);
});

test('relPath', () => {
  assert.equal(relPath('./src/a.js'), 'src/a.js');
  assert.equal(relPath('/p/src/a.js', '/p'), 'src/a.js');
  assert.equal(relPath('/other/a.js', '/p'), '/other/a.js');
  assert.equal(relPath('src/'), 'src');
  assert.equal(relPath(undefined), '');
});

test('blindExecute: a near name is checked as the tool it resolves to', async () => {
  const names = ['source_read', 'source_write', 'agent_source_run', 'tester_checks'];
  assert.equal(resolveName('read', names), 'source_read');
  assert.equal(resolveName('source_run', names), 'agent_source_run');
  assert.equal(resolveName('nothing_like_it', names), 'nothing_like_it');
  const calls = [];
  const ex = blindExecute(async (n) => { calls.push(n); return '{}'; }, POLICY, '/p', names);
  assert.match(JSON.parse(await ex('read', { path: 'src/report.js' })).error, /part of the change/);
  assert.match(JSON.parse(await ex('source_run', { command: 'cat src/report.js' })).error, /part of the change/);
  assert.match(JSON.parse(await ex('write', { path: 'src/cli.js', content: 'x' })).error, /before your run/);
  await ex('tester_check', { checks: [] });
  assert.deepEqual(calls, ['tester_checks'], 'the resolved name is what runs');
});
