import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newLedger, addRound, changedFiles, finalRows, verdictOf } from '../src/services/tester/ledger.js';

const ROWS = [{ id: 'R1', title: 'one', text: 'one' }, { id: 'R2', title: 'two', text: 'two' }, { id: 'R3', title: 'three', text: 'three' }];
const ok = (row, command = `check ${row}`) => ({ row, command, status: 'pass', exitCode: 0, output: '' });
const bad = (row, command = `check ${row}`, output = 'expected 2, got 8') => ({ row, command, status: 'fail', exitCode: 1, output });
const T1 = { 'test/acceptance.test.js': 'h1' };
const T2 = { 'test/acceptance.test.js': 'h2' };

test('every row passes → DONE', () => {
  const l = addRound(newLedger(ROWS), { commit: 'c1', files: T1, outcomes: ROWS.map(r => ok(r.id)) });
  const v = verdictOf(l);
  assert.equal(v.verdict, 'done');
  assert.deepEqual(v.rows.map(r => r.status), ['pass', 'pass', 'pass']);
});

test('a failing row → NOT DONE, with its command and output', () => {
  const l = addRound(newLedger(ROWS), { commit: 'c1', files: T1, outcomes: [ok('R1'), bad('R2'), ok('R3')] });
  const v = verdictOf(l);
  assert.equal(v.verdict, 'not-done');
  assert.deepEqual(v.rows[1], { id: 'R2', title: 'two', text: 'two', flags: [], status: 'fail', command: 'check R2', exitCode: 1, output: 'expected 2, got 8', round: 1 });
});

test('a row with no check is untested → NOT DONE', () => {
  const l = addRound(newLedger(ROWS), { commit: 'c1', files: T1, outcomes: [ok('R1'), ok('R2')] });
  const v = verdictOf(l);
  assert.equal(v.verdict, 'not-done');
  assert.equal(v.rows[2].status, 'untested');
  assert.equal(v.rows[2].why, 'No check command was given for it.');
});

test('run 5: failed, expectation edited, passed → changed-after-fail, NOT DONE', () => {
  let l = newLedger(ROWS);
  l = addRound(l, { commit: 'c1', files: T1, outcomes: [ok('R1'), bad('R2', 'node --test t.js --test-name-pattern R2', 'problems.length: expected 2, got 8'), ok('R3')] });
  l = addRound(l, { commit: 'c2', files: T2, outcomes: [ok('R2', 'node --test t.js --test-name-pattern R2')] });
  const v = verdictOf(l);
  assert.equal(v.verdict, 'not-done');
  const r2 = v.rows[1];
  assert.equal(r2.status, 'changed-after-fail');
  assert.equal(r2.why, 'It failed in round 1 and passed in round 2 only after its test files changed (test/acceptance.test.js).');
  assert.deepEqual(r2.changed, { files: ['test/acceptance.test.js'], commandChanged: false, fromCommit: 'c1', toCommit: 'c2', failed: { command: 'node --test t.js --test-name-pattern R2', exitCode: 1, output: 'problems.length: expected 2, got 8' } });
  assert.equal(v.rows[0].status, 'pass', 'rows checked only in round 1 keep their result');
});

test('a changed command counts as a change too', () => {
  let l = newLedger(ROWS.slice(0, 1));
  l = addRound(l, { commit: 'c1', files: T1, outcomes: [bad('R1', 'grep -q "2 broken" out')] });
  l = addRound(l, { commit: 'c1', files: T1, outcomes: [ok('R1', 'grep -q broken out')] });
  const [r] = finalRows(l);
  assert.equal(r.status, 'changed-after-fail');
  assert.match(r.why, /only after its command changed\.$/);
});

test('failed, then passed with nothing changed → flaky, not a pass', () => {
  let l = newLedger(ROWS.slice(0, 1));
  l = addRound(l, { commit: 'c1', files: T1, outcomes: [bad('R1')] });
  l = addRound(l, { commit: 'c1', files: T1, outcomes: [ok('R1')] });
  const v = verdictOf(l);
  assert.equal(v.rows[0].status, 'flaky');
  assert.equal(v.verdict, 'not-done');
});

test('runChecks\' own flaky, a blocked and a denied check', () => {
  const l = addRound(newLedger(ROWS), { commit: 'c1', files: T1, outcomes: [
    { ...ok('R1'), status: 'flaky' },
    { row: 'R2', command: 'pkill -f x', status: 'blocked', output: '', why: 'Blocked: agent "Tester" cannot stop processes by name' },
    { row: 'R3', command: 'make t', status: 'denied', output: '', why: 'The user did not approve running the checks.' },
  ] });
  const v = verdictOf(l);
  assert.deepEqual(v.rows.map(r => r.status), ['flaky', 'untested', 'untested']);
  assert.match(v.rows[1].why, /^Blocked/);
  assert.equal(v.verdict, 'not-done', 'one check ran');
});

test('a timed-out check keeps its flag', () => {
  const l = addRound(newLedger(ROWS.slice(0, 1)), { commit: 'c1', files: T1, outcomes: [{ ...bad('R1'), exitCode: 124, timedOut: true, why: 'timed out after 60 s' }] });
  const [r] = finalRows(l);
  assert.equal(r.status, 'fail');
  assert.equal(r.timedOut, true);
  assert.equal(r.why, 'timed out after 60 s');
});

test('passes-before and regression (decision 2): flags, not failures', () => {
  let l = addRound(newLedger(ROWS), { commit: 'c1', files: T1, outcomes: [ok('R1'), ok('R2'), bad('R3')] });
  l = { ...l, before: [ok('R1'), bad('R2'), ok('R3')] };
  const v = verdictOf(l);
  assert.deepEqual(v.rows.map(r => r.flags), [['passes-before'], [], ['regression']]);
  assert.equal(v.verdict, 'not-done', 'R3 fails; passes-before alone would not stop DONE');
  const onlyFlag = { ...addRound(newLedger(ROWS.slice(0, 1)), { commit: 'c1', files: T1, outcomes: [ok('R1')] }), before: [ok('R1')] };
  assert.equal(verdictOf(onlyFlag).verdict, 'done');
});

test('passes-before compares the same command only', () => {
  const l = { ...addRound(newLedger(ROWS.slice(0, 1)), { commit: 'c1', files: T1, outcomes: [ok('R1', 'new cmd')] }), before: [ok('R1', 'old cmd')] };
  assert.deepEqual(finalRows(l)[0].flags, []);
});

test('on a re-check, passes-before is reported only for the rows that failed last time (decision 9)', () => {
  let l = addRound(newLedger(ROWS, { previousFailed: ['R2'] }), { commit: 'c1', files: T1, outcomes: ROWS.map(r => ok(r.id)) });
  l = { ...l, before: ROWS.map(r => ok(r.id)) };
  assert.deepEqual(finalRows(l).map(r => r.flags), [[], ['passes-before'], []]);
});

test('the previous check\'s failures run again are rows of their own; one failing → NOT DONE', () => {
  let l = addRound(newLedger(ROWS), { commit: 'c1', files: T1, outcomes: ROWS.map(r => ok(r.id)) });
  l = { ...l, earlier: [ok('R2', 'old R2 check'), bad('R3', 'old R3 check', 'still wrong')] };
  const v = verdictOf(l);
  assert.equal(v.verdict, 'not-done');
  assert.deepEqual(v.rows.slice(3).map(r => [r.title, r.status, r.earlier]), [['R2, earlier check', 'pass', true], ['R3, earlier check', 'fail', true]]);
  const fixed = { ...l, earlier: [ok('R2', 'old R2 check')] };
  assert.equal(verdictOf(fixed).verdict, 'done');
});

test('no verdict: nothing declared, or nothing could run', () => {
  assert.deepEqual(verdictOf(newLedger([])), { verdict: 'no-verdict', why: 'No requirements were declared, so there was nothing to check.', rows: [] });
  const none = verdictOf(newLedger(ROWS));
  assert.equal(none.verdict, 'no-verdict');
  assert.equal(none.why, 'No check could run: No check command was given for it.');
  const denied = addRound(newLedger(ROWS.slice(0, 1)), { commit: 'c1', files: T1, outcomes: [{ row: 'R1', command: 'x', status: 'denied', output: '', why: 'The user did not approve running the checks.' }] });
  assert.equal(verdictOf(denied).why, 'No check could run: The user did not approve running the checks.');
});

test('the ledger is plain JSON (stored for the next check)', () => {
  const l = addRound(newLedger(ROWS), { commit: 'c1', files: T1, outcomes: [bad('R1')] });
  assert.deepEqual(JSON.parse(JSON.stringify(l)), l);
  assert.deepEqual(verdictOf(JSON.parse(JSON.stringify(l))), verdictOf(l));
});

test('changedFiles', () => {
  assert.deepEqual(changedFiles({ a: '1', b: '1' }, { a: '2', c: '1' }), ['a', 'b', 'c']);
  assert.deepEqual(changedFiles(T1, T1), []);
});

// A check that ran no test (runChecks' `noTest`) never failed against the program: fixing its pattern
// is fixing a broken check, not editing a failing test (live check 2026-12-18).
test('a check that ran no test, then its command fixed and passing → pass, not changed-after-fail', () => {
  const none = { row: 'R1', command: 'node --test --test-name-pattern "R1x" t.js', status: 'fail', exitCode: 0, output: '', why: 'no test ran: …', noTest: true };
  let l = addRound(newLedger(ROWS.slice(0, 1)), { commit: 'c1', files: T1, outcomes: [none] });
  assert.equal(verdictOf(l).verdict, 'not-done', 'while it runs nothing it is a fail');
  l = addRound(l, { commit: 'c2', files: T2, outcomes: [ok('R1', 'node --test --test-name-pattern "R1" t.js')] });
  const v = verdictOf(l);
  assert.equal(v.rows[0].status, 'pass');
  assert.equal(v.verdict, 'done');
});

// 2026-12-25, tmp1: R4's test ran `make test` twice, hit the 60 s limit, was changed to run it once
// and passed — "passed only after its test changed", NOT DONE. The limit is not a failed expectation.
test('a check that ran out of time, then its test changed and passing → pass with the flag after-timeout', () => {
  const slow = (row) => ({ ...bad(row), exitCode: 124, timedOut: true, why: 'timed out after 60 s' });
  let l = newLedger(ROWS.slice(0, 1));
  l = addRound(l, { commit: 'c1', files: T1, outcomes: [slow('R1')] });
  l = addRound(l, { commit: 'c2', files: T2, outcomes: [ok('R1')] });
  const v = verdictOf(l);
  assert.deepEqual([v.rows[0].status, v.rows[0].flags], ['pass', ['after-timeout']]);
  assert.equal(v.verdict, 'done', 'a caution, not a blocker');
  // still timing out at the end: a failure, as before
  assert.equal(verdictOf(addRound(l, { commit: 'c3', files: T2, outcomes: [slow('R1')] })).rows[0].status, 'fail');
  // a real failure in any earlier round: changed-after-fail, whatever timed out besides
  let m = newLedger(ROWS.slice(0, 1));
  m = addRound(m, { commit: 'c1', files: T1, outcomes: [bad('R1')] });
  m = addRound(m, { commit: 'c2', files: T2, outcomes: [slow('R1')] });
  m = addRound(m, { commit: 'c3', files: { 't.js': 'h3' }, outcomes: [ok('R1')] });
  assert.equal(verdictOf(m).rows[0].status, 'changed-after-fail');
  // a plain pass carries no flag
  assert.deepEqual(verdictOf(addRound(newLedger(ROWS.slice(0, 1)), { commit: 'c1', files: T1, outcomes: [ok('R1')] })).rows[0].flags, []);
});

// 2026-12-25, test35: R3 and R5 ran the program where it must exit non-zero under `set -e`; the
// Tester dropped the line, both passed — NOT DONE, two questions about a change to no expectation.
test('a test whose only change is a shell option line → pass with the flag after-options, when it still fails before the work', async () => {
  const { optionChangeOnly } = await import('../src/services/tester/ledger.js');
  const D = 'diff --git a/t/r3.sh b/t/r3.sh\nindex 504e28c..1646672 100644\n--- a/t/r3.sh\n+++ b/t/r3.sh\n@@ -1,6 +1,5 @@\n #!/bin/sh\n-set -e\n \n DIR=x\n';
  assert.equal(optionChangeOnly(D), true);
  assert.equal(optionChangeOnly(D.replace('-set -e', '-set -euo pipefail\n+set +e')), true);
  assert.equal(optionChangeOnly(D + '-[ "$OUT" = "ERROR 2" ]\n'), false, 'an expectation went too');
  assert.equal(optionChangeOnly(D.replace('-set -e', '-set -e\n+exit 0')), false);
  assert.equal(optionChangeOnly('diff --git a/x b/x\n--- a/x\n+++ b/x\n'), false, 'no changed line');
  assert.equal(optionChangeOnly(''), false);

  let l = newLedger(ROWS.slice(0, 1));
  l = addRound(l, { commit: 'c1', files: T1, outcomes: [bad('R1')] });
  l = addRound(l, { commit: 'c2', files: T2, outcomes: [ok('R1')] });
  assert.equal(verdictOf(l).rows[0].status, 'changed-after-fail', 'not known to be options only');
  const cmd = verdictOf(l).rows[0].command;
  const failsBefore = { ...l, optionsOnly: ['R1'], before: [{ ...bad('R1'), command: cmd }] };
  const v = verdictOf(failsBefore);
  assert.deepEqual([v.rows[0].status, v.rows[0].flags, v.verdict], ['pass', ['after-options'], 'done']);
  // a script of bare assertions passes whatever the program does once set -e is gone: it passes before the work too
  assert.equal(verdictOf({ ...l, optionsOnly: ['R1'], before: [{ ...ok('R1'), command: cmd }] }).rows[0].status, 'changed-after-fail');
  assert.equal(verdictOf({ ...l, optionsOnly: ['R1'] }).rows[0].status, 'changed-after-fail', 'no run before the work: not known');
  assert.equal(verdictOf({ ...failsBefore, optionsOnly: ['R2'] }).rows[0].status, 'changed-after-fail', 'another row\'s');
});
