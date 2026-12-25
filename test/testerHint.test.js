import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newLedger, addRound, verdictOf } from '../src/services/tester/ledger.js';
import { hintText, reportMarkdown, closerTask, checkResult, resultWords, FULL_ROWS, originalRequest, REQUEST_HEADING } from '../src/services/tester/hint.js';
import { checkSummary, hintWithoutRequest } from '../src/services/tester/hint.js';

const ROWS = [
  { id: 'R1', title: 'Text report: printed cap', text: 'Text report: printed cap\nAt most n lines, then "… and K more".' },
  { id: 'R2', title: 'Summary counts all', text: 'Summary counts all' },
  { id: 'R3', title: 'JSON problems capped', text: 'JSON problems capped' },
];
const ok = (row, command = `check ${row}`) => ({ row, command, status: 'pass', exitCode: 0, output: 'ok' });
const bad = (row, command = `check ${row}`, output = 'expected 2, got 8') => ({ row, command, status: 'fail', exitCode: 1, output });
const T1 = { 't.js': 'h1' }, T2 = { 't.js': 'h2' };
const BRANCH = 'report/tester-20261218-120000';

const notDone = () => verdictOf(addRound(newLedger(ROWS), { commit: 'c1', files: T1, outcomes: [ok('R1'), ok('R2'), bad('R3', 'node --test t.js --test-name-pattern R3', 'problems: expected 1 entries, got 3')] }));

test('hint: a failing row with its requirement, command, output; then the fix instructions and the next call', () => {
  const h = hintText(notDone(), { owner: 'Lead', branch: BRANCH });
  assert.equal(h, [
    'NOT DONE — 1 of 3 checks did not pass.',
    '### R3 — JSON problems capped\nCheck: `node --test t.js --test-name-pattern R3` → exit 1\n```\nproblems: expected 1 entries, got 3\n```',
    `## To fix\nMerge branch ${BRANCH} first (source_git merge ${BRANCH}): it holds the Tester's tests.\nThen each of these commands must exit 0:\n- \`node --test t.js --test-name-pattern R3\`\nFix the program, never these tests.\nNext: call Lead again with this hint as it is.`,
  ].join('\n\n'));
});

test('hint: the requirement\'s text when it says more than its title', () => {
  const v = verdictOf(addRound(newLedger(ROWS), { commit: 'c1', files: T1, outcomes: [bad('R1'), ok('R2'), ok('R3')] }));
  assert.match(hintText(v), /### R1 — Text report: printed cap\nRequirement: Text report: printed cap\nAt most n lines, then "… and K more"\.\nCheck:/);
});

test('hint: changed-after-fail — first failure, the diff, the pass, and the different instruction; not in the must-pass list', () => {
  let l = newLedger(ROWS.slice(2));
  l = addRound(l, { commit: 'c1', files: T1, outcomes: [bad('R3', 'node --test t.js', 'problems.length: expected 2, got 8')] });
  l = addRound(l, { commit: 'c2', files: T2, outcomes: [ok('R3', 'node --test t.js')] });
  const h = hintText(verdictOf(l), { owner: 'Lead', branch: BRANCH, diffs: { R3: "-  assert.equal(p.length, 2)\n+  assert.equal(p.length, 8)" } });
  assert.match(h, /Passed only after the Tester changed its test\. Which one is right — the original test or the changed one — is the user's call: the change is below\./);
  assert.match(h, /First it failed: `node --test t\.js` → exit 1\n```\nproblems\.length: expected 2, got 8\n```/);
  assert.match(h, /The change to the test:\n```diff\n-  assert\.equal\(p\.length, 2\)\n\+  assert\.equal\(p\.length, 8\)\n```/);
  assert.match(h, /Then it passed: `node --test t\.js`/);
  assert.doesNotMatch(h, /must exit 0/, 'nothing to make pass: it passes; the question is which side is right');
});

test('hint: without a diff, the changed files are named', () => {
  let l = newLedger(ROWS.slice(2));
  l = addRound(l, { commit: 'c1', files: T1, outcomes: [bad('R3', 'x')] });
  l = addRound(l, { commit: 'c2', files: T2, outcomes: [ok('R3', 'x')] });
  assert.match(hintText(verdictOf(l)), /What changed: t\.js\./);
});

test('hint: flaky, untested, regression, passes-before, the user\'s questions', () => {
  let l = addRound(newLedger(ROWS), { commit: 'c1', files: T1, outcomes: [{ ...ok('R1'), status: 'flaky' }, bad('R2')] });
  l = { ...l, before: [ok('R2'), ok('R1')] };
  const ROWS4 = [...ROWS, { id: 'R4', title: 'Help text', text: 'Help text' }];
  l = { ...addRound(newLedger(ROWS4), { commit: 'c1', files: T1, outcomes: [{ ...ok('R1'), status: 'flaky' }, bad('R2'), ok('R4')] }), before: [ok('R2'), ok('R4')] };
  const h = hintText(verdictOf(l), { unclear: ['Should --max-report 0 mean "no limit"?'], owner: 'Coder Solo' });
  assert.match(h, /### R1 — [\s\S]*Flaky: It failed, then passed when run again at once\. A result that varies by itself usually means a race, shared state or an unset value\./);
  assert.match(h, /### R2 — [\s\S]*Regression: this check passed on the project as it was before the change\./);
  assert.match(h, /### R3 — JSON problems capped\nNot checked: No check command was given for it\./);
  assert.match(h, /Passed, but also on the project as it was before the change \(they may check nothing new\): R4\./);
  assert.match(h, /## Questions for the user\n- Should --max-report 0 mean "no limit"\?/);
  assert.match(h, /Untested requirements need nothing from the fixer but what their reason says; the next check tests them\./);
  assert.match(h, /Next: call Coder Solo again with this hint as it is, unless the questions above must be answered first — then ask the user\.$/);
  assert.doesNotMatch(h, /Merge branch/, 'no branch, no merge line');
});

test('hint: past the first rows, command and exit code only', () => {
  const rows = Array.from({ length: FULL_ROWS + 2 }, (_, i) => ({ id: `R${i + 1}`, title: `r${i + 1}`, text: `r${i + 1}` }));
  const v = verdictOf(addRound(newLedger(rows), { commit: 'c1', files: T1, outcomes: rows.map(r => bad(r.id, `c ${r.id}`, `OUT-${r.id}`)) }));
  const h = hintText(v);
  assert.match(h, new RegExp(`OUT-R${FULL_ROWS}\\b`));
  assert.doesNotMatch(h, new RegExp(`OUT-R${FULL_ROWS + 1}\\b`));
  assert.match(h, new RegExp(`Check: \`c R${FULL_ROWS + 1}\` → exit 1`));
});

test('hint: earlier-check rows', () => {
  let l = addRound(newLedger(ROWS.slice(0, 1)), { commit: 'c1', files: T1, outcomes: [ok('R1')] });
  l = { ...l, earlier: [bad('R3', 'old check R3', 'still 3')] };
  assert.match(hintText(verdictOf(l)), /### R3, from the earlier check\nCheck: `old check R3` → exit 1\n```\nstill 3\n```/);
});

test('hint: none on DONE, nor on no verdict with no agent to call or no request to carry', () => {
  const done = verdictOf(addRound(newLedger(ROWS), { commit: 'c1', files: T1, outcomes: ROWS.map(r => ok(r.id)) }));
  assert.equal(hintText(done), null);
  assert.equal(hintText(verdictOf(newLedger([]))), null);
  assert.equal(hintText(verdictOf(newLedger([])), { owner: 'Coder Solo' }), null);
  assert.equal(hintText(verdictOf(newLedger([])), { request: 'Build nc.' }), null);
});

// 2026-12-24, tmp1: after a no verdict the chat wrote its own tasks ("commit the work"), the Tester
// checked those, and the request was never checked.
test('hint on no verdict: the reason, the next call, the request — and it survives being passed on', () => {
  const nv = { verdict: 'no-verdict', why: 'The project folder /p has changes that are not committed (nc).', rows: [] };
  const h = hintText(nv, { owner: 'Coder Solo', request: 'Build nc.\nWith F3 and F5.' });
  assert.equal(h, [
    'NO VERDICT — nothing was checked: Coder Solo\'s work is neither accepted nor rejected.',
    '',
    'Why: The project folder /p has changes that are not committed (nc).',
    '',
    '## Next',
    'Tell the user the reason. Clearing it is the user\'s, unless an agent can do what it says: then say so in one line at the top of the next call, never as a task of its own — the Tester checks whatever the task asks, and a task about the reason is checked instead of the request.',
    'Next: when the reason is cleared, call Coder Solo again with this hint as it is. Its work so far is in the project: it goes on from there, and the Tester then checks it against the request below.',
    '',
    '## The original request (what was asked — the checks are against it)',
    'Build nc.\nWith F3 and F5.',
  ].join('\n'));
  assert.equal(originalRequest(h), 'Build nc.\nWith F3 and F5.', 'the next check takes its rows from the request');
  assert.equal(originalRequest(`Add nc to .gitignore first.\n\n${h}`), 'Build nc.\nWith F3 and F5.', 'a line put before it changes nothing');
  assert.equal(checkResult(nv, { owner: 'Coder Solo', request: 'Build nc.' }).hint, hintText(nv, { owner: 'Coder Solo', request: 'Build nc.' }));
});

test('report: totals, then one row per requirement', () => {
  const md = reportMarkdown(notDone());
  assert.equal(md, [
    '**Tester** · NOT DONE · 2 of 3 requirements pass',
    '',
    '| Req | Requirement | Check | Result |',
    '|---|---|---|---|',
    '| R1 | Text report: printed cap | `check R1` | pass |',
    '| R2 | Summary counts all | `check R2` | pass |',
    '| R3 | JSON problems capped | `node --test t.js --test-name-pattern R3` | **fail** — exit 1 |',
  ].join('\n'));
  assert.equal(reportMarkdown(verdictOf(newLedger([]))), '**Tester** · NO VERDICT · No requirements were declared, so there was nothing to check.');
  assert.match(reportMarkdown({ verdict: 'not-done', rows: [{ id: 'R1', title: 'a | b', command: 'grep "x|y" f', status: 'fail', exitCode: 1, flags: [] }] }), /\| R1 \| a \\\| b \| `grep "x\\\|y" f` \|/, 'pipes escaped');
});

test('resultWords', () => {
  assert.equal(resultWords({ status: 'fail', why: 'timed out after 60 s' }), '**fail** — timed out after 60 s');
  assert.equal(resultWords({ status: 'pass', flags: ['passes-before'] }), 'pass (passes-before)');
  assert.equal(resultWords({ status: 'untested', why: 'No check command was given for it.' }), '**untested** — No check command was given for it.');
  assert.equal(resultWords({ status: 'changed-after-fail' }), '**passed only after its test changed**');
});

test('closerTask', () => {
  const done = verdictOf(addRound(newLedger(ROWS), { commit: 'c1', files: T1, outcomes: ROWS.map(r => ok(r.id)) }));
  assert.equal(closerTask(done, { branch: BRANCH, files: ['test/acceptance-max-report.test.js'], spec: 'plans/max-report-option.md' }),
    `The Tester's verdict: DONE — every requirement passed (R1, R2, R3).\nSpec: plans/max-report-option.md\nIts tests are on branch ${BRANCH} (test/acceptance-max-report.test.js), not in the project.`);
  const many = verdictOf(addRound(newLedger([...ROWS, { id: 'R4', title: 'x', text: 'x' }]), { commit: 'c1', files: T1, outcomes: ['R1', 'R2', 'R3', 'R4'].map(id => ok(id)) }));
  assert.match(closerTask(many), /\(R1–R4\)\.\nIt left no tests to bring in\.$/);
});

test('checkResult: the object on the caller\'s result', () => {
  const c = checkResult(notDone(), { owner: 'Lead', branch: BRANCH, spec: 'plans/x.md' });
  assert.equal(c.verdict, 'not-done');
  assert.equal(c.spec, 'plans/x.md');
  assert.equal(c.branch, BRANCH);
  assert.deepEqual(c.rows[2], { req: 'R3', text: 'JSON problems capped', result: 'fail', command: 'node --test t.js --test-name-pattern R3', exit: 1 });
  assert.match(c.hint, /^NOT DONE/);
  const nv = checkResult(verdictOf(newLedger([])), { rowsWhy: 'The task names no spec (plans/….md).' });
  assert.deepEqual(nv, { verdict: 'no-verdict', why: 'No requirements were declared, so there was nothing to check.', rowsWhy: 'The task names no spec (plans/….md).', rows: [], unclear: [], hint: null });
});

test('checkSummary: the verdict in one line, earlier failures counted apart', () => {
  assert.deepEqual(checkSummary({ verdict: 'done', rows: [{ req: 'R1', result: 'pass' }, { req: 'R2', result: 'pass' }] }), { verdict: 'done', passed: 2, total: 2, text: 'DONE · 2 of 2 requirements pass' });
  assert.equal(checkSummary({ verdict: 'not-done', rows: [{ req: 'R1', result: 'pass' }, { req: 'R2', earlier: true, result: 'fail' }] }).text, 'NOT DONE · 1 of 1 requirement pass · 1 earlier failure still failing');
  assert.equal(checkSummary({ verdict: 'no-verdict', why: 'The project is not a git repository.', rows: [] }).text, 'no verdict · The project is not a git repository.');
});

// Live check 2026-12-18 (local model): R2, R6, R15 passed with no program; DONE told the chat only
// "16 of 16" and its reply said nothing. On DONE the rows that passed before are named in a sentence.
test('DONE with rows that also passed before the change: a caution for the caller, named in the summary', () => {
  let l = addRound(newLedger(ROWS), { commit: 'c1', files: T1, outcomes: [ok('R1'), ok('R2'), ok('R3')] });
  l = { ...l, before: [ok('R1'), bad('R2'), ok('R3')] };
  const c = checkResult(verdictOf(l), { owner: 'Lead', branch: BRANCH });
  assert.equal(c.verdict, 'done');
  assert.equal(c.caution, 'Passed, but also on the project as it was before the change (they may check nothing new): R1, R3. Say so to the user.');
  assert.equal(c.hint, null);
  assert.equal(checkSummary(c).text, 'DONE · 3 of 3 requirements pass · 2 also passed before the change (R1, R3)');
  const clean = checkResult(verdictOf(addRound(newLedger(ROWS), { commit: 'c1', files: T1, outcomes: [ok('R1'), ok('R2'), ok('R3')] })));
  assert.equal('caution' in clean, false);
  assert.equal(checkSummary(clean).text, 'DONE · 3 of 3 requirements pass');
  // NOT DONE keeps them in the hint only.
  const nd = checkResult(verdictOf({ ...addRound(newLedger(ROWS), { commit: 'c1', files: T1, outcomes: [ok('R1'), ok('R2'), bad('R3')] }), before: [ok('R1')] }), { owner: 'Lead' });
  assert.equal('caution' in nd, false);
  assert.match(nd.hint, /also on the project as it was before the change[^\n]*: R1\./);
  assert.doesNotMatch(checkSummary(nd).text, /before/);
});

// Live check 2026-12-18: the last NOT DONE was two rows the Tester rightly repaired (its own broken
// tests); the chat sent builders after them. Such rows stay not passed (decision 1), but they are the
// user's question: the hint says to ask, not to call the agent again.
test('hint: only changed-after-fail rows left — ask the user, no fix instructions, no next call', () => {
  let l = newLedger(ROWS);
  l = addRound(l, { commit: 'c1', files: T1, outcomes: [ok('R1'), ok('R2'), bad('R3', 'node --test t.js')] });
  l = addRound(l, { commit: 'c2', files: T2, outcomes: [ok('R1'), ok('R2'), ok('R3', 'node --test t.js')] });
  const v = verdictOf(l);
  assert.equal(v.verdict, 'not-done', 'the rule stands: the row does not count as passed');
  const h = hintText(v, { owner: 'Lead', branch: BRANCH });
  assert.match(h, /## For the user\nEvery other check passed\. R3 passed only after the Tester changed its test\. Do not send an agent to fix it: show the user each change above and ask which is right — the original test \(then the program must change\) or the changed one \(then that requirement is met\)\.$/);
  assert.doesNotMatch(h, /## To fix|Next: call|Merge branch/);
});

test('hint: real failures and changed-after-fail rows — the fixer gets the failures, the user the changed rows', () => {
  let l = newLedger(ROWS);
  l = addRound(l, { commit: 'c1', files: T1, outcomes: [bad('R1'), ok('R2'), bad('R3', 'node --test t.js')] });
  l = addRound(l, { commit: 'c2', files: T2, outcomes: [bad('R1'), ok('R2'), ok('R3', 'node --test t.js')] });
  const h = hintText(verdictOf(l), { owner: 'Lead', branch: BRANCH });
  assert.match(h, /## To fix\n[\s\S]*- `check R1`\n[\s\S]*Next: call Lead again with this hint as it is\.\n\n## For the user\nR3 passed only after the Tester changed its test\. Do not send an agent to fix it:/);
  assert.doesNotMatch(h, /- `node --test t\.js`/, 'the changed row is not in the must-pass list');
});


// 2026-12-20, nc002: the hint was the next task "as it is", and the request was lost along the chain.
test('hint: carries the original request at the end; a hint made from a hint carries the first request only', () => {
  const v = verdictOf(addRound(newLedger([{ id: 'R1', title: 'Shout' }]), { commit: 'c1', files: {}, outcomes: [{ row: 'R1', command: 'sh t.sh', status: 'fail', exitCode: 1, output: 'no' }] }));
  const request = 'Add --shout to greet.\nKeep the usage line.';
  const one = hintText(v, { owner: 'Coder Solo', request });
  assert.ok(one.endsWith(`${REQUEST_HEADING} (what was asked — the checks are against it)\n${request}`));
  assert.ok(one.indexOf('call Coder Solo again') < one.indexOf(REQUEST_HEADING), 'after the next-call line: passed on with the hint');
  assert.equal(originalRequest(one), request);
  const two = hintText(v, { owner: 'Coder Solo', request: originalRequest(one) });
  assert.equal(two.split(REQUEST_HEADING).length, 2, 'one request section, not nested');
  assert.equal(originalRequest(two), request);
  assert.equal(originalRequest('Build it.'), 'Build it.', 'a plain task is the request');
  assert.equal(hintText(v, { owner: 'X' }).includes(REQUEST_HEADING), false, 'no request, no section');
  assert.equal(checkResult(v, { owner: 'X', request }).hint, hintText(v, { owner: 'X', request }));
});

// 2026-12-24, tmp1: the one failing row was the Tester's bash-only command under sh; the hint sent a fixer after it.
const brokenOut = (row) => ({ row, command: 'make test 2>&1 | tail -5; exit ${PIPESTATUS[0]}', status: 'fail', exitCode: 2, output: 't_R21 PASS\n/bin/sh: 1: Bad substitution', why: "the check's own command failed in sh: it uses bash-only syntax (${PIPESTATUS[…]}) — this says nothing about the program", broken: true });

test('hint: a row whose check is broken by itself is the user\'s, not a fixer\'s — no "To fix", no next call', () => {
  const v = verdictOf(addRound(newLedger(ROWS), { commit: 'c1', files: T1, outcomes: [ok('R1'), ok('R2'), brokenOut('R3')] }));
  assert.equal(v.verdict, 'not-done', 'not checked is not passed');
  const h = hintText(v, { owner: 'Coder Solo', branch: BRANCH, request: 'Close two gaps.' });
  assert.match(h, /### R3 — JSON problems capped\nCheck: `make test 2>&1 \| tail -5; exit \$\{PIPESTATUS\[0\]\}` → exit 2 \(the check's own command failed in sh[^\n]*\)\n```\nt_R21 PASS\n\/bin\/sh: 1: Bad substitution\n```\nThe check is broken by itself: the requirement was not checked, and nothing here shows the program wrong\./);
  assert.match(h, /## For the user\nEvery other check passed\. R3 was not checked: its check command is broken by itself \(bash-only syntax, run with sh\)\. Do not send an agent to fix it, and change nothing in the project for it: tell the user\./);
  assert.doesNotMatch(h, /## To fix|must exit 0|Next: call|Merge branch/);
  assert.match(h, /## The original request[^\n]*\nClose two gaps\.$/);
  assert.equal(checkResult(v, { owner: 'Coder Solo' }).rows[2].broken, true);
});

test('hint: a broken check beside a real failure — the fixer gets only the real one', () => {
  const v = verdictOf(addRound(newLedger(ROWS), { commit: 'c1', files: T1, outcomes: [ok('R1'), bad('R2'), brokenOut('R3')] }));
  const h = hintText(v, { owner: 'Lead', branch: BRANCH });
  assert.match(h, /Then each of these commands must exit 0:\n- `check R2`\nFix the program, never these tests\.\nNext: call Lead again with this hint as it is\./);
  assert.match(h, /## For the user\nR3 was not checked: /);
  assert.doesNotMatch(h.split('## To fix')[1], /PIPESTATUS/);
});

test('ledger: a broken check corrected in a later round is a pass, not changed-after-fail', () => {
  let l = newLedger(ROWS.slice(2));
  l = addRound(l, { commit: 'c1', files: T1, outcomes: [brokenOut('R3')] });
  l = addRound(l, { commit: 'c1', files: T1, outcomes: [ok('R3', 'make test')] });
  assert.equal(verdictOf(l).rows[0].status, 'pass');
  assert.equal(verdictOf(l).verdict, 'done');
});

// 2026-12-25, tmp1: the chat cut "## The original request" from the hint and wrote sections of its own.
test('hintWithoutRequest: a hint whose request section is gone — not a plain task, not a whole hint', () => {
  const v = notDone();
  const whole = hintText(v, { owner: 'Coder Solo', branch: BRANCH, request: 'Close two gaps.' });
  assert.equal(hintWithoutRequest(whole), false);
  const cut = `${whole.slice(0, whole.indexOf(REQUEST_HEADING))}## IMPORTANT CONTEXT FROM THE PROJECT OWNER\n1. master is clean.\n\n## WHAT YOU MUST DO\nMake it pass.`;
  assert.equal(hintWithoutRequest(cut), true);
  assert.equal(hintWithoutRequest(`Here is the Tester's hint, verbatim: ${cut}`), true, 'with words put before it');
  assert.equal(hintWithoutRequest('NOT DONE — 1 check did not pass.\n- R8: `sh t8` must exit 0'), true, 'the short form (open.js hintOf)');
  assert.equal(hintWithoutRequest("NO VERDICT — nothing was checked: Coder Solo's work is neither accepted nor rejected.\nWhy: x"), true);
  assert.equal(hintWithoutRequest('Build nc. It is not done until F5 copies.'), false);
  assert.equal(hintWithoutRequest(''), false);
});

// 2026-12-25, tmp1: a timed-out check, changed and passing, is a pass the caller is told about.
test('after-timeout: a caution on DONE, a line in the hint on NOT DONE, a word in the report and the summary', () => {
  const slow = (row) => ({ row, command: `check ${row}`, status: 'fail', exitCode: 124, timedOut: true, why: 'timed out after 60 s', output: '' });
  let l = newLedger(ROWS);
  l = addRound(l, { commit: 'c1', files: T1, outcomes: [ok('R1'), slow('R2'), ok('R3')] });
  l = addRound(l, { commit: 'c2', files: T2, outcomes: [ok('R1'), ok('R2'), ok('R3')] });
  const v = verdictOf(l);
  assert.equal(v.verdict, 'done');
  const c = checkResult(v, { owner: 'Coder Solo' });
  assert.equal(c.hint, null);
  assert.equal(c.caution, 'Passed after a check that ran out of time was changed (the time limit stopped it, no expectation failed): R2. If the program can hang or be slow there, the changed check may no longer show it. Say so to the user.');
  assert.deepEqual(c.rows[1].flags, ['after-timeout']);
  assert.match(reportMarkdown(v), /\| R2 \|[^\n]*\| pass \(after-timeout\) \|/);
  assert.match(checkSummary(c).text, /^DONE · 3 of 3 requirements pass · 1 passed after a timed-out check was changed \(R2\)$/);
  // NOT DONE for another reason: the fixer is not sent after R2, and the line is there
  const w = verdictOf(addRound(l, { commit: 'c2', files: T2, outcomes: [ok('R1'), ok('R2'), bad('R3')] }));
  const h = hintText(w, { owner: 'Coder Solo' });
  assert.match(h, /^NOT DONE — 1 of 3 checks did not pass\./);
  assert.match(h, /\n\nPassed after a check that ran out of time was changed \(the time limit stopped it, no expectation failed\): R2\. If the program can hang/);
  assert.match(h, /must exit 0:\n- `check R3`\nFix the program/);
  assert.doesNotMatch(h, /For the user|check R2/);
});

// 2026-12-25, tmp1: `python3 -m pytest …` with no pytest, then the same tests run with python3 — R1 and R3
// passed and were reported as "passed only after the Tester changed its test" (NOT DONE, 0 of 4).
test('a check whose runner was missing, then run another way: a pass — and the hint names the reason when it stays broken', () => {
  const why = 'the check\'s own runner is not installed here: python has no module "pytest" — this says nothing about the program';
  const noRunner = (row) => ({ row, command: `python3 -m pytest t.py::test_${row} -xvs`, status: 'fail', exitCode: 1, output: '/usr/bin/python3: No module named pytest', why, broken: true });
  let l = newLedger(ROWS);
  l = addRound(l, { commit: 'c1', files: T1, outcomes: [noRunner('R1'), noRunner('R2'), noRunner('R3')] });
  const stuck = hintText(verdictOf(l), { owner: 'Coder Solo', branch: BRANCH, request: 'x' });
  assert.match(stuck, /R1, R2, R3 were not checked: their check commands are broken by themselves \(the reason is with each above\)\./);
  assert.match(stuck, /not installed here/);
  l = addRound(l, { commit: 'c2', files: { 't.py': 'changed' }, outcomes: [ok('R1', 'python3 t.py R1'), ok('R2', 'python3 t.py R2'), ok('R3', 'python3 t.py R3')] });
  const v = verdictOf(l);
  assert.deepEqual(v.rows.map(r => r.status), ['pass', 'pass', 'pass']);
  assert.equal(v.verdict, 'done');
});

test('userWords: the user\'s message when it says more than the task — not a Continue text, a few words, or the task itself', async () => {
  const { userWords } = await import('../src/services/tester/hint.js');
  const U = 'Build logsum. 2. --json prints the same counts as one JSON object, levels with no lines left out.';
  assert.equal(userWords(U, 'Build logsum. 2. Levels with no matching lines are NOT left out.'), U);
  assert.equal(userWords(`  ${U}\n`, ''), U);
  assert.equal(userWords('continue', 'x'), null);
  assert.equal(userWords('do Tier 1', 'x'), null);
  assert.equal(userWords(U, `Build it as asked:\n\n${U.replace(/ /g, '\n')}`), null, 'the task holds the message word for word');
  assert.equal(userWords(`Continue the open check in this project: call Coder Solo again with this hint as it is.\n\nNOT DONE — 2 of 6 checks did not pass.\n- R2 …`, 'x'), null);
  assert.equal(userWords(`Please go on. ${REQUEST_HEADING} (what was asked — the checks are against it)\nBuild nc with frames and a status line.`, 'x'), null);
  assert.equal(userWords(null, 'x'), null);
  const long = userWords('y'.repeat(7000), '');
  assert.match(long, /^y{6000}\n\[… cut here: 1000 more characters\]$/);
});

test('after-options: a caution on DONE and a line in the hint on NOT DONE', () => {
  const rows = [{ id: 'R1', title: 'a', text: 'a', status: 'pass', flags: ['after-options'], command: 'sh t.sh', exitCode: 0, output: '' }];
  const c = checkResult({ verdict: 'done', rows }, { owner: 'Lead', request: 'x' });
  assert.match(c.caution, /Passed after the Tester changed only a shell option line of its test \(such as `set -e`[^)]*\): R1\. No expectation was changed, and the changed test still fails on the project as it was before the work\. Say so to the user\./);
  const nd = checkResult({ verdict: 'not-done', rows: [...rows, { id: 'R2', title: 'b', text: 'b', status: 'fail', flags: [], command: 'sh u.sh', exitCode: 1, output: 'no' }] }, { owner: 'Lead', request: 'x' });
  assert.match(nd.hint, /Passed after the Tester changed only a shell option line of its test[^\n]*: R1\./);
});

// 2026-12-25, test36: DONE with a question for the user and a caution; the chat's answer had neither.
test('notes for the user: on the page under the report, and an objection to an answer that leaves them out', async () => {
  const { notesForUser, notesMarkdown, droppedNotes, checksIn, notesObjection } = await import('../src/services/tester/hint.js');
  const Q = 'Empty lines: the spec assumes empty lines are malformed and skipped, but the implementation silently ignores them. Should blank lines appear in the skipped count?';
  const rows = [{ id: 'R6', title: 'stdin', text: 'stdin', status: 'pass', flags: ['passes-before'], command: 'sh r6.sh', exitCode: 0, output: '' }];
  const done = checkResult({ verdict: 'done', rows }, { owner: 'Lead', request: 'x', unclear: [Q] });
  assert.deepEqual(notesForUser(done), ['Passed, but also on the project as it was before the change (they may check nothing new): R6.', Q], 'the caution without its instruction to the chat, the question once');
  assert.equal(notesMarkdown(done), `**Tester — for you**\n- Passed, but also on the project as it was before the change (they may check nothing new): R6.\n- ${Q}`);
  assert.equal(notesMarkdown(checkResult({ verdict: 'done', rows: [{ ...rows[0], flags: [] }] }, { owner: 'Lead', request: 'x' })), '');
  assert.deepEqual(notesForUser(checkResult({ verdict: 'not-done', rows: [{ ...rows[0], status: 'fail', flags: [] }] }, { owner: 'Lead', request: 'x', unclear: [Q] })), [Q], 'on NOT DONE: the questions');

  const silent = 'DONE — 8 of 8 requirements pass. npm test: 20 pass. Everything is committed.';
  assert.deepEqual(droppedNotes(silent, [Q]), [Q]);
  assert.deepEqual(droppedNotes(silent + ' One question from the Tester: the spec treats empty lines as skipped but the implementation ignores them — should blank lines count as skipped?', [Q]), [], 'a paraphrase passes');
  // the check sits on the agent result, also under a later stage
  const results = [JSON.stringify({ agent: 'Planner', answer: 'a', check: done, after: { agent: 'Project' } }), 'not json', JSON.stringify({ agent: 'Coder Solo', answer: 'b' })];
  assert.equal(checksIn(results).length, 1);
  assert.equal(checksIn([{ agent: 'A', after: { agent: 'B', check: done } }]).length, 1);
  const o = notesObjection(silent, results);
  assert.equal(o.reason, 'tester-notes-dropped');
  assert.match(o.message, /^Your answer leaves out what the Tester left for the user\. Give your answer again, as it is, and add a section "From the Tester" with each of these — a question word for word, as a question to the user:\n- Empty lines: /);
  assert.equal(notesObjection(silent + ' ' + Q, results), null);
  assert.equal(notesObjection(silent, [JSON.stringify({ agent: 'A', answer: 'b' })]), null, 'no check, no notes');
});
