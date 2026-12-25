/**
 * The Tester's ledger and verdict (docs/dev/AGENTS_DESIGN.md, "Design 2026-12-18: the Tester, one
 * sealed role", phases 5–7; build step 3). Plain data, pure functions — the orchestrator adds to it,
 * the hint reads it, and it can be stored as JSON for the next check (decision 9).
 *
 *   ledger = {
 *     rows:   [{ id, title, text, check }],                 // fixed first (rows.js)
 *     rounds: [{ commit, files: { path: hash }, outcomes }],  // each "run my checks": the test files
 *                                                           // as committed, and runChecks()'s outcomes
 *     before: outcomes | null,     // the final commands run on the commit before the change (decision 2)
 *     earlier: outcomes,           // the previous check's failing commands, run again (decision 9)
 *     previousFailed: [ids] | null // set on a re-check: passes-before is reported only for these
 *   }
 *
 * The program does not change during the Tester's run, so a row that failed and later passes
 * passed because its test or its command changed — "changed-after-fail" (decision 1: NOT DONE). If
 * neither changed, the program's own behaviour varied: "flaky". Not counted as such a failure: a
 * check that ran no test, one sh rejected, and one that ran out of time (the pass then carries the
 * flag `after-timeout`).
 */

/** An empty ledger for these rows. */
export function newLedger(rows, { previousFailed = null } = {}) {
  return { rows: rows.map(r => ({ ...r })), rounds: [], before: null, earlier: [], previousFailed };
}

/** The ledger with one more round of checks. `files`: the Tester's test files at that commit, path → hash. */
export function addRound(ledger, { commit = null, files = {}, outcomes = [] }) {
  return { ...ledger, rounds: [...ledger.rounds, { commit, files: { ...files }, outcomes }] };
}

/** The test files that differ between two snapshots (added, removed or changed). Pure. */
export function changedFiles(a = {}, b = {}) {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(p => a[p] !== b[p]).sort();
}

/**
 * True when a diff of test files changes nothing but shell option lines (`set -e`, `set -eu`,
 * `set -o pipefail`, `set +e`): how a script stops, not what it expects. Pure.
 */
export function optionChangeOnly(diff) {
  const changed = String(diff ?? '').split('\n')
    .filter(l => /^[+-]/.test(l) && !/^(\+\+\+|---)( |$)/.test(l))
    .map(l => l.slice(1).trim()).filter(Boolean);
  return changed.length > 0 && changed.every(l => /^set(\s+[-+][a-zA-Z]*o\s+[a-z]+|\s+[-+][a-zA-Z]+)+\s*;?$/.test(l));
}

const NOT_RUN = new Set(['blocked', 'denied']);

/** One row's final state from the rounds. Pure. */
function finalRow(row, ledger) {
  const seen = [];   // [{ round index, outcome }] in order
  ledger.rounds.forEach((r, i) => { for (const o of r.outcomes) if (o.row === row.id) seen.push({ i, o }); });
  const base = { id: row.id, title: row.title, text: row.text, flags: [] };
  if (!seen.length) return { ...base, status: 'untested', why: 'No check command was given for it.' };
  const { i: lastI, o: last } = seen.at(-1);
  const detail = { command: last.command, exitCode: last.exitCode, output: last.output, round: lastI + 1, ...(last.timedOut ? { timedOut: true } : {}) };
  if (NOT_RUN.has(last.status)) return { ...base, ...detail, status: 'untested', why: last.why || 'Its check was not run.' };
  if (last.status === 'fail') return { ...base, ...detail, status: 'fail', ...(last.why ? { why: last.why } : {}), ...(last.broken ? { broken: true } : {}) };
  if (last.status === 'flaky') return { ...base, ...detail, status: 'flaky', why: 'It failed, then passed when run again at once.' };
  // A pass: did it fail before, in an earlier round? A check that ran no test (`noTest`) never
  // failed against the program: fixing it is fixing a broken check, not changing a failing test.
  // The same for a check whose command sh rejected (`broken`, runChecks.js shellFault()).
  // And for one that ran out of time: the limit stopped it, no expectation failed, and what the
  // Tester changed after it is usually the test's own length. 2026-12-25, tmp1: R4's test ran
  // `make test` twice, passed the 60 s limit, was changed to run it once and passed — reported as
  // "passed only after its test changed", NOT DONE, the user asked which test is right. But a
  // time-out can also be the program hanging, and a changed test can step around that: the pass
  // stands with the flag `after-timeout`, which the caller is told of (hint.js) — a caution, not a
  // blocker. A real failure in any earlier round still makes the row changed-after-fail.
  const fails = seen.filter(s => s.i < lastI && s.o.status === 'fail' && !s.o.noTest && !s.o.broken && !s.o.timedOut);
  const slow = seen.some(s => s.i < lastI && s.o.status === 'fail' && s.o.timedOut);
  if (!fails.length) return { ...base, ...detail, status: 'pass', flags: slow ? ['after-timeout'] : [] };
  const { i: failI, o: failed } = fails.at(-1);
  const files = changedFiles(ledger.rounds[failI].files, ledger.rounds[lastI].files);
  const commandChanged = failed.command !== last.command;
  if (!files.length && !commandChanged) {
    return { ...base, ...detail, status: 'flaky', why: `It failed in round ${failI + 1} and passed in round ${lastI + 1} with nothing changed in its test or command.` };
  }
  // The change was to shell option lines only (ledger.optionsOnly, from the diff — index.js):
  // 2026-12-25, test35: R3 and R5 ran the program where it must exit 2 and 1, under `set -e`, which
  // stopped each script right there; the Tester dropped `set -e`, both passed, and the verdict was
  // NOT DONE with two questions for the user about a change that touched no expectation. But a
  // script of bare assertions leans on `set -e`, and without it passes whatever the program does:
  // so the pass stands only when the changed test still fails on the project as it was before the
  // work (ledger.before) — it can fail — and with the flag `after-options`, a caution (hint.js).
  if (files.length && !commandChanged && ledger.optionsOnly?.includes(row.id)) {
    const b = (ledger.before || []).find(o => o.row === row.id && o.command === last.command);
    if (b?.status === 'fail' && !b.broken && !b.noTest) return { ...base, ...detail, status: 'pass', flags: ['after-options'] };
  }
  return {
    ...base, ...detail, status: 'changed-after-fail',
    why: `It failed in round ${failI + 1} and passed in round ${lastI + 1} only after ${[files.length ? `its test files changed (${files.join(', ')})` : '', commandChanged ? 'its command changed' : ''].filter(Boolean).join(' and ')}.`,
    changed: {
      files, commandChanged,
      fromCommit: ledger.rounds[failI].commit, toCommit: ledger.rounds[lastI].commit,
      failed: { command: failed.command, exitCode: failed.exitCode, output: failed.output, ...(failed.why ? { why: failed.why } : {}) },
    },
  };
}

/** passes-before / regression from the run on the commit before the change (decision 2). Pure. */
function beforeFlags(state, ledger) {
  const b = (ledger.before || []).find(o => o.row === state.id && o.command === state.command);
  if (!b || NOT_RUN.has(b.status)) return state;
  const beforePass = b.status === 'pass' || b.status === 'flaky';
  const flags = [...state.flags];
  // On a re-check (decision 9) "before" already holds the feature: only the rows that failed last time say anything.
  const relevant = !ledger.previousFailed || ledger.previousFailed.includes(state.id);
  if (beforePass && state.status === 'pass' && relevant) flags.push('passes-before');
  if (beforePass && (state.status === 'fail' || state.status === 'flaky')) flags.push('regression');
  return flags.length === state.flags.length ? state : { ...state, flags };
}

/** Every row's final state, then the previous check's failures run again ("earlier" rows). Pure. */
export function finalRows(ledger) {
  const rows = ledger.rows.map(r => beforeFlags(finalRow(r, ledger), ledger));
  const earlier = (ledger.earlier || []).map(o => ({
    id: o.row, earlier: true, title: `${o.row}, earlier check`, text: '', flags: [],
    command: o.command, exitCode: o.exitCode, output: o.output,
    status: NOT_RUN.has(o.status) ? 'untested' : o.status === 'pass' ? 'pass' : o.status === 'flaky' ? 'flaky' : 'fail',
    ...(o.why ? { why: o.why } : {}), ...(o.broken ? { broken: true } : {}),
  }));
  return [...rows, ...earlier];
}

/** The commands that ran at all (any round, before or earlier) — none means nothing was checked. Pure. */
function anyRan(ledger) {
  const ran = (os) => (os || []).some(o => !NOT_RUN.has(o.status));
  return ledger.rounds.some(r => ran(r.outcomes)) || ran(ledger.earlier);
}

/**
 * The verdict: DONE only when every row (earlier rows included) passed with no blocking flag; NOT
 * DONE otherwise; "no-verdict" only when there was nothing to check or nothing could run.
 * → { verdict: 'done' | 'not-done' | 'no-verdict', why?, rows }. Pure.
 */
export function verdictOf(ledger) {
  const rows = finalRows(ledger);
  if (!ledger.rows.length) return { verdict: 'no-verdict', why: 'No requirements were declared, so there was nothing to check.', rows };
  if (!anyRan(ledger)) {
    const reasons = [...new Set(rows.map(r => r.why).filter(Boolean))];
    return { verdict: 'no-verdict', why: `No check could run${reasons.length ? `: ${reasons.join(' ')}` : '.'}`, rows };
  }
  const done = rows.every(r => r.status === 'pass');
  return { verdict: done ? 'done' : 'not-done', rows };
}
