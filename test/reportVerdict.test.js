import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reportVerdict, reportNote } from '../src/services/reportVerdict.js';

test('reportVerdict reads DONE / NOT DONE from the first line', () => {
  assert.equal(reportVerdict('DONE\nBrought in: tests/a.c'), 'done');
  assert.equal(reportVerdict('\n\n**DONE** — nothing to bring in'), 'done');
  assert.equal(reportVerdict('# NOT DONE\nR5 fails'), 'not-done');
  assert.equal(reportVerdict('not done: R5'), 'not-done');
  assert.equal(reportVerdict('`DONE:` all pass'), 'done');
});

test('reportVerdict: anything else is no verdict', () => {
  assert.equal(reportVerdict(''), null);
  assert.equal(reportVerdict(null), null);
  assert.equal(reportVerdict('All tests pass.\nDONE'), null, 'only the first line counts');
  assert.equal(reportVerdict('DONEISH'), null);
  assert.equal(reportVerdict('NOTHING DONE'), null);
});

test('reportNote: NOT DONE brings the tests in only with their fix; no verdict leaves it to the user', () => {
  const n = reportNote('not-done', 'Tester', 'report/tester-20261214-185909');
  assert.match(n, /^NOT in the project: Tester's failing tests are on branch report\/tester-20261214-185909 only/);
  assert.match(n, /come in only with their fix: the Coder that fixes them merges that branch first \(source_git merge report\/tester-20261214-185909\)/);
  const u = reportNote(null, 'Tester', 'report/tester-1');
  assert.match(u, /Bringing them in is the user's decision/);
  assert.equal(reportNote('done', 'Tester', 'report/tester-1'), u, 'DONE has no branch to tell about: the plain note is the fallback');
});
