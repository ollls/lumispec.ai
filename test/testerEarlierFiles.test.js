import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { earlierTesterFiles } from '../src/services/tester/index.js';
import { closerTask } from '../src/services/tester/hint.js';

const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf-8' }).trim();
const put = (root, rel, text) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); };
const gitRun = (cwd, args) => { try { return { ok: true, stdout: execFileSync('git', args, { cwd, encoding: 'utf-8' }) }; } catch (e) { return { ok: false, stdout: '' }; } };

// nc003, 2026-12-20: the fixer merged an earlier Tester branch to run its tests; on DONE the closer
// was told only of the newest branch, and test/verify/ stayed in master unseen.
test('earlierTesterFiles: the agent\'s report branches and the files of theirs now in the project', async () => {
  const root = mkdtempSync(join(tmpdir(), 'earlier-'));
  g(root, 'init', '-q', '-b', 'main'); g(root, 'config', 'user.email', 't@t'); g(root, 'config', 'user.name', 't');
  put(root, 'a.c', 'x'); g(root, 'add', '-A'); g(root, 'commit', '-qm', 'base');
  // an earlier check's branch: two files, one probe
  g(root, 'checkout', '-qb', 'report/tester-coder-solo-20261220-051449');
  put(root, 'test/verify/checks.py', '1'); put(root, 'test/verify/explore.py', '2'); g(root, 'add', '-A'); g(root, 'commit', '-qm', 'Tester: checks, round 1');
  // another agent's branch, and an unmerged file of a third branch
  g(root, 'checkout', '-q', 'main'); g(root, 'checkout', '-qb', 'report/tester-lead-20261220-053251');
  put(root, 'test/lead.py', '3'); g(root, 'add', '-A'); g(root, 'commit', '-qm', 'Tester: checks, round 1');
  g(root, 'checkout', '-q', 'main'); g(root, 'checkout', '-qb', 'report/tester-coder-solo-20261220-044055');
  put(root, 'test/old.py', '4'); g(root, 'add', '-A'); g(root, 'commit', '-qm', 'Tester: checks, round 1');
  // the fixer merged the 051449 branch only
  g(root, 'checkout', '-q', 'main'); g(root, 'merge', '-q', '--no-edit', 'report/tester-coder-solo-20261220-051449');
  const r = await earlierTesterFiles(gitRun, root, { owner: 'Coder Solo' });
  assert.deepEqual(r.branches.sort(), ['report/tester-coder-solo-20261220-044055', 'report/tester-coder-solo-20261220-051449']);
  assert.deepEqual(r.files, ['test/verify/checks.py', 'test/verify/explore.py'], 'only files in the project; another agent\'s not');
  const withLead = await earlierTesterFiles(gitRun, root, { owner: 'Coder Solo', extra: 'report/tester-lead-20261220-053251' });
  assert.ok(withLead.branches.includes('report/tester-lead-20261220-053251'));
  assert.deepEqual((await earlierTesterFiles(gitRun, root, { owner: 'Planner' })).files, []);
});

test('closerTask: earlier tests already in the project are named for a decision', () => {
  const v = { rows: [{ id: 'R1' }, { id: 'R2' }] };
  const t = closerTask(v, { branch: 'report/tester-x-2', files: ['t/new.py'], earlier: { branches: ['report/tester-x-1'], files: ['t/verify.py'] } });
  assert.match(t, /already in the project \(merged by the fixer to run them\): t\/verify\.py — from report\/tester-x-1\. Decide on them like the new ones/);
  assert.doesNotMatch(closerTask(v, { branch: 'b', files: [] }), /Earlier checks/);
  assert.doesNotMatch(closerTask(v, { branch: 'b', earlier: { branches: ['x'], files: [] } }), /Earlier checks/);
});
