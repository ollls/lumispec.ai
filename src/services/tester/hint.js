/**
 * What the Tester gives back (docs/dev/AGENTS_DESIGN.md, "Design 2026-12-18: the Tester, one sealed
 * role", phase 9 and "What other agents are told"; build step 4) — all assembled in code from the
 * ledger, never written by the model except the *Unclear* questions:
 *
 * - the `check` object on the result (verdict, rows, unclear, branch, hint);
 * - the hint, on NOT DONE: each failing, flaky, flagged or untested row with its evidence, the
 *   questions for the user, then the fix instructions — self-contained, so any agent can be the
 *   fixer and none needs a prompt line about report branches;
 * - the hint, on no verdict: the reason, the next call, and the request (noVerdictHint());
 * - the report: a markdown table for the run record and the caller;
 * - the closer's task, on DONE.
 *
 * Pure.
 */

export const TEXT_CHARS = 300;        // of a requirement's text in the hint
export const DIFF_CHARS = 2000;       // of a changed test's diff
export const FULL_ROWS = 8;           // rows shown with their output; past it, command and exit code only

const clip = (s, n) => { const t = String(s ?? '').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const oneLine = (s, n = 120) => clip(String(s ?? '').replace(/\s+/g, ' '), n);

/** The row's result in a few words, for the table. Pure. */
export function resultWords(r) {
  const flags = r.flags?.length ? ` (${r.flags.join(', ')})` : '';
  switch (r.status) {
    case 'pass': return `pass${flags}`;
    case 'fail': return `**fail**${r.why ? ` — ${r.why}` : r.exitCode != null ? ` — exit ${r.exitCode}` : ''}${flags}`;
    case 'flaky': return `**flaky**${flags}`;
    case 'changed-after-fail': return `**passed only after its test changed**${flags}`;
    default: return `**untested** — ${r.why || 'not checked'}${flags}`;
  }
}

/** The markdown report: one line of totals, then a row per requirement. Pure. */
export function reportMarkdown(v, { label = 'Tester' } = {}) {
  const rows = v.rows || [];
  const own = rows.filter(r => !r.earlier);
  const passed = own.filter(r => r.status === 'pass').length;
  const word = v.verdict === 'done' ? 'DONE' : v.verdict === 'not-done' ? 'NOT DONE' : 'NO VERDICT';
  const head = `**${label}** · ${word}${own.length ? ` · ${passed} of ${own.length} requirement${own.length === 1 ? '' : 's'} pass` : ''}${v.why ? ` · ${v.why}` : ''}`;
  if (!rows.length) return head;
  const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n+/g, ' ');
  const lines = rows.map(r => `| ${r.id}${r.earlier ? ' (earlier)' : ''} | ${cell(oneLine(r.title || r.text, 80))} | ${r.command ? `\`${cell(oneLine(r.command, 80))}\`` : '—'} | ${cell(resultWords(r))} |`);
  return `${head}\n\n| Req | Requirement | Check | Result |\n|---|---|---|---|\n${lines.join('\n')}`;
}

/**
 * What a check leaves for the user, apart from its verdict: its questions (`unclear`) and, on DONE,
 * its cautions — as the items the user must get. From the caller's `check` object. → [string]. Pure.
 */
export function notesForUser(check = {}) {
  const questions = (check.unclear || []).map(q => String(q).trim()).filter(Boolean);
  const caution = String(check.caution || '').split('Questions for the user —')[0];
  const cautions = caution.split(/\s*Say so to the user\.\s*/).map(s => s.trim()).filter(Boolean);
  return [...cautions, ...questions];
}

/**
 * The same, for the page, under the Tester's report: the chat's answer is asked to pass these on,
 * and does not always. 2026-12-25, test36: DONE with a question for the user (empty lines: the spec
 * says skipped, the program ignores them) and "R6 also passed before the change" — the chat's answer
 * had neither, and nothing else on the page did. '' when there is nothing. Pure.
 */
export function notesMarkdown(check = {}, { label = 'Tester' } = {}) {
  const notes = notesForUser(check);
  return notes.length ? `**${label} — for you**\n${notes.map(n => `- ${n.replace(/\n+/g, ' ')}`).join('\n')}` : '';
}

const NOTE_STOP = new Set(['that', 'this', 'with', 'were', 'when', 'what', 'which', 'user', 'them', 'they', 'their', 'there', 'also', 'from', 'have', 'does', 'only', 'after', 'before', 'tester', 'passed', 'check', 'checks', 'project', 'work', 'change', 'changed']);
const noteWords = (s) => [...new Set((String(s).toLowerCase().match(/[a-z][a-z0-9-]{3,}|\br\d+\b/g) || []).filter(w => !NOTE_STOP.has(w)))];

/**
 * The notes an answer leaves out: one counts as passed on when the answer has at least 4 in 10 of
 * its words (four letters or more, and requirement ids) — a paraphrase passes, silence does not. Pure.
 */
export function droppedNotes(answer, notes = []) {
  const has = new Set(noteWords(answer));
  return notes.filter(n => { const w = noteWords(n); return w.length >= 3 && w.filter(x => has.has(x)).length / w.length < 0.4; });
}

/** The `check` objects inside the agent results of a turn (JSON strings or objects, nested stages too). Pure. */
export function checksIn(results = []) {
  const out = [];
  const walk = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 4) return;
    if (o.check && typeof o.check === 'object' && o.check.verdict) out.push(o.check);
    for (const k of ['after', 'before', 'replaced', 'closing']) walk(o[k], depth + 1);
  };
  for (const r of results) {
    let o = r;
    if (typeof r === 'string') { try { o = JSON.parse(r); } catch { o = null; } }
    walk(o, 0);
  }
  return out;
}

/**
 * The objection to an answer that leaves out what a check of this turn left for the user, or null.
 * → { reason, message } (tools/index.js checkAnswer(): sent back to the model once). Pure.
 */
export function notesObjection(answer, results = []) {
  const notes = [...new Set(checksIn(results).flatMap(c => notesForUser(c)))];
  const dropped = droppedNotes(answer, notes);
  if (!dropped.length) return null;
  return {
    reason: 'tester-notes-dropped',
    message: `Your answer leaves out what the Tester left for the user. Give your answer again, as it is, and add a section "From the Tester" with each of these — a question word for word, as a question to the user:\n${dropped.map(n => `- ${n}`).join('\n')}`,
  };
}

/**
 * The verdict in one line, from the caller's `check` object (checkResult()): for the run record and
 * the page — the live block, the turn summary, the Runs tab. → { verdict, passed, total, text }. Pure.
 */
export function checkSummary(check = {}) {
  const own = (check.rows || []).filter(r => !r.earlier);
  const before = check.verdict === 'done' ? passedBeforeIds(own) : [];
  const earlierFailed = (check.rows || []).filter(r => r.earlier && r.result !== 'pass').length;
  const passed = own.filter(r => r.result === 'pass').length;
  const word = check.verdict === 'done' ? 'DONE' : check.verdict === 'not-done' ? 'NOT DONE' : 'no verdict';
  const slow = check.verdict === 'done' ? afterTimeoutIds(own) : [];
  const text = `${word}${own.length ? ` · ${passed} of ${own.length} requirement${own.length === 1 ? '' : 's'} pass` : ''}${earlierFailed ? ` · ${earlierFailed} earlier failure${earlierFailed === 1 ? '' : 's'} still failing` : ''}${before.length ? ` · ${before.length} also passed before the change (${before.join(', ')})` : ''}${slow.length ? ` · ${slow.length} passed after a timed-out check was changed (${slow.join(', ')})` : ''}${check.why ? ` · ${check.why}` : ''}`;
  return { verdict: check.verdict || 'no-verdict', passed, total: own.length, text };
}

/**
 * The own rows that passed and also passed on the project as it was before the change (decision 2's
 * flag). Takes report rows ({ req, flags }) or ledger rows ({ id, flags }). Pure.
 */
function passedBeforeIds(rows) {
  return rows.filter(r => !r.earlier && (r.result ?? r.status) === 'pass' && r.flags?.includes('passes-before')).map(r => r.req ?? r.id);
}

/** The own rows that passed after an earlier round's check ran out of time (ledger.js: `after-timeout`). Pure. */
function afterTimeoutIds(rows) {
  return rows.filter(r => !r.earlier && (r.result ?? r.status) === 'pass' && r.flags?.includes('after-timeout')).map(r => r.req ?? r.id);
}
/** The own rows that passed after only shell option lines of their test changed (ledger.js: `after-options`). Pure. */
function afterOptionsIds(rows) {
  return rows.filter(r => !r.earlier && (r.result ?? r.status) === 'pass' && r.flags?.includes('after-options')).map(r => r.req ?? r.id);
}
const afterOptionsText = (ids) => `Passed after the Tester changed only a shell option line of its test (such as \`set -e\`, which stops a script at the first non-zero exit — also one the requirement asks for): ${ids.join(', ')}. No expectation was changed, and the changed test still fails on the project as it was before the work.`;
const afterTimeoutText = (ids) => `Passed after a check that ran out of time was changed (the time limit stopped it, no expectation failed): ${ids.join(', ')}. If the program can hang or be slow there, the changed check may no longer show it.`;

/** On DONE: what the caller must pass on about rows that passed with a flag, or ''. Pure. */
function doneCautions(rows) {
  const before = passedBeforeIds(rows), slow = afterTimeoutIds(rows), opts = afterOptionsIds(rows);
  return [
    before.length ? `Passed, but also on the project as it was before the change (they may check nothing new): ${before.join(', ')}. Say so to the user.` : '',
    slow.length ? `${afterTimeoutText(slow)} Say so to the user.` : '',
    opts.length ? `${afterOptionsText(opts)} Say so to the user.` : '',
  ].filter(Boolean).join(' ');
}

/** The evidence block for one row in the hint. Pure. */
function rowBlock(r, { full, diffs }) {
  const out = [];
  const title = r.earlier ? `${r.id}, from the earlier check` : `${r.id} — ${oneLine(r.title || r.text)}`;
  out.push(`### ${title}`);
  if (!r.earlier && r.text && r.text.trim() !== (r.title || '').trim()) out.push(`Requirement: ${clip(r.text, TEXT_CHARS)}`);
  if (r.status === 'untested') {
    out.push(`Not checked: ${r.why || 'no check ran'}${r.command ? ` (\`${r.command}\`)` : ''}`);
    return out.join('\n');
  }
  if (r.status === 'changed-after-fail') {
    const c = r.changed || {};
    out.push('Passed only after the Tester changed its test. Which one is right — the original test or the changed one — is the user\'s call: the change is below.');
    if (c.failed) out.push(`First it failed: \`${c.failed.command}\` → exit ${c.failed.exitCode ?? '?'}${c.failed.why ? ` (${c.failed.why})` : ''}${full && c.failed.output ? `\n\`\`\`\n${c.failed.output}\n\`\`\`` : ''}`);
    const diff = diffs?.[r.id];
    if (full && diff) out.push(`The change to the test:\n\`\`\`diff\n${clip(diff, DIFF_CHARS)}\n\`\`\``);
    else if (c.files?.length || c.commandChanged) out.push(`What changed: ${[c.files?.length ? c.files.join(', ') : '', c.commandChanged ? 'the command' : ''].filter(Boolean).join(' and ')}.`);
    out.push(`Then it passed: \`${r.command}\`${full && r.output ? `\n\`\`\`\n${r.output}\n\`\`\`` : ''}`);
    return out.join('\n');
  }
  out.push(`Check: \`${r.command}\` → exit ${r.exitCode ?? '?'}${r.why ? ` (${r.why})` : ''}`);
  if (full && r.output) out.push(`\`\`\`\n${r.output}\n\`\`\``);
  if (r.broken) out.push('The check is broken by itself: the requirement was not checked, and nothing here shows the program wrong.');
  if (r.status === 'flaky') out.push(r.why ? `Flaky: ${r.why} A result that varies by itself usually means a race, shared state or an unset value.` : 'Flaky: a result that varies by itself usually means a race, shared state or an unset value.');
  if (r.flags?.includes('regression')) out.push('Regression: this check passed on the project as it was before the change.');
  return out.join('\n');
}

// The request the checked agent was first given, carried at the end of every hint. The chat passes
// a hint on "as it is" as the next task, so without it the fixer, the next Tester and the stages after
// see only the failures (2026-12-20, nc002: the third Coder Solo, the third Tester and Project were
// all given the previous hint as their whole task, and the request was lost along the chain).
export const REQUEST_HEADING = '## The original request';

/**
 * The request inside a task: the text under REQUEST_HEADING when the task is a hint (so a hint made
 * from a hint carries the first request, not the whole earlier hint), else the task. Pure.
 */
export function originalRequest(task) {
  const text = String(task ?? '');
  const at = text.startsWith(REQUEST_HEADING) ? 0 : text.lastIndexOf('\n' + REQUEST_HEADING);
  if (at === -1) return text.trim();
  const lineEnd = text.indexOf('\n', at === 0 ? 0 : at + 1);
  return lineEnd === -1 ? '' : text.slice(lineEnd + 1).trim();
}

/**
 * Is this task a Tester's hint whose request section is gone? The hint's first line is in it (as
 * hintText(), noVerdictHint() or open.js hintOf() write it) and REQUEST_HEADING is not. The check
 * then takes the request from the stored check instead (index.js). 2026-12-25, tmp1: the chat passed
 * the hint on with "## The original request" cut and two sections of its own in its place; the whole
 * hint became the request, the 8 kept rows were dropped for 2 declared from the failure text, both
 * passed on the project as it was, and that DONE closed the open check. Pure.
 */
export function hintWithoutRequest(task) {
  const text = String(task ?? '');
  if (text.startsWith(REQUEST_HEADING) || text.includes('\n' + REQUEST_HEADING)) return false;
  return /NOT DONE — \d+ (?:of \d+ )?checks? did not pass\.|NO VERDICT — nothing was checked: /.test(text);
}

/**
 * The user's own message, when it is worth showing the Tester beside the request — else null.
 * The request the Tester checks is the task the chat wrote for the agent: its wording of what the
 * user asked. 2026-12-25, test34: the user wrote "--json … levels with no lines left out"; the chat's
 * task said "Levels with no matching lines are NOT left out — every one of the four keys is always
 * present"; the builder built that, the Tester passed it, and nobody had the user's words.
 * Not a Continue message or a hint (the chat's own text, sent for the user), not a few words
 * ("continue", "do Tier 1": they point at something else), not when the task already is the message.
 * Cut at 6,000 characters. Pure.
 */
export function userWords(message, request = '') {
  const text = String(message ?? '').trim();
  if (text.length < 60) return null;
  if (/NOT DONE — \d+ |NO VERDICT — nothing was checked: /.test(text) || text.includes(REQUEST_HEADING)) return null;
  const flat = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  if (flat(request).includes(flat(text))) return null;
  return text.length > 6000 ? `${text.slice(0, 6000)}\n[… cut here: ${text.length - 6000} more characters]` : text;
}

const requestPart = (request) => (request && String(request).trim() ? `${REQUEST_HEADING} (what was asked — the checks are against it)\n${String(request).trim()}` : null);

/**
 * The hint, on no verdict: why nothing was checked, the next call, and the request — so the request
 * outlives the detour. Null without an owner and a request (nothing to call again, or nothing to
 * carry). 2026-12-24, tmp1: a no verdict had no hint, so the chat wrote its own next tasks ("commit
 * the work", "resolve a contradiction"); the Tester then checked those chores, gave DONE on five
 * git rows, and the program first asked for was never checked. Pure.
 */
export function noVerdictHint(v, { owner = null, request = null } = {}) {
  const req = requestPart(request);
  if (v.verdict !== 'no-verdict' || !owner || !req) return null;
  return [
    `NO VERDICT — nothing was checked: ${owner}'s work is neither accepted nor rejected.`,
    `Why: ${v.why || 'no reason was given.'}`,
    ['## Next',
      'Tell the user the reason. Clearing it is the user\'s, unless an agent can do what it says: then say so in one line at the top of the next call, never as a task of its own — the Tester checks whatever the task asks, and a task about the reason is checked instead of the request.',
      `Next: when the reason is cleared, call ${owner} again with this hint as it is. Its work so far is in the project: it goes on from there, and the Tester then checks it against the request below.`].join('\n'),
    req,
  ].join('\n\n');
}

/**
 * The hint, on NOT DONE (on no verdict: noVerdictHint(); null on DONE). `owner`: the checked agent
 * (the next call); `branch`: the report branch with the Tester's tests; `diffs`: row id → the diff
 * of a changed test (the orchestrator reads it from git). Pure.
 */
export function hintText(v, { owner = null, branch = null, unclear = [], diffs = {}, request = null } = {}) {
  if (v.verdict === 'no-verdict') return noVerdictHint(v, { owner, request });
  if (v.verdict !== 'not-done') return null;
  const req = requestPart(request);
  const problems = v.rows.filter(r => r.status !== 'pass');
  const flagged = v.rows.filter(r => r.status === 'pass' && r.flags?.length);
  const parts = [`NOT DONE — ${problems.length} of ${v.rows.length} check${v.rows.length === 1 ? '' : 's'} did not pass.`];
  parts.push(problems.map((r, i) => rowBlock(r, { full: i < FULL_ROWS, diffs })).join('\n\n'));
  if (flagged.some(r => r.flags.includes('passes-before'))) {
    const ids = flagged.filter(r => r.flags.includes('passes-before')).map(r => r.id);
    parts.push(`Passed, but also on the project as it was before the change (they may check nothing new): ${ids.join(', ')}.`);
  }
  if (afterTimeoutIds(v.rows).length) parts.push(afterTimeoutText(afterTimeoutIds(v.rows)));
  if (afterOptionsIds(v.rows).length) parts.push(afterOptionsText(afterOptionsIds(v.rows)));
  if (unclear.length) parts.push(`## Questions for the user\n${unclear.map(q => `- ${q}`).join('\n')}`);
  // A row that passed only after the Tester changed its test is the user's question, not a fixer's
  // task (live check 2026-12-18: both such rows were the Tester's own broken tests, rightly repaired —
  // the chat sent builders after them twice). Decision 1 stands: the row does not count as passed.
  const changed = problems.filter(r => r.status === 'changed-after-fail');
  const forChanged = changed.length ? `${changed.map(r => r.id).join(', ')} passed only after the Tester changed ${changed.length === 1 ? 'its test' : 'their tests'}. Do not send an agent to fix ${changed.length === 1 ? 'it' : 'them'}: show the user each change above and ask which is right — the original test (then the program must change) or the changed one (then that requirement is met).` : null;
  // A row whose check command sh rejected (runChecks.js shellFault()) is no fixer's task either:
  // there is nothing in the program to fix, and "must exit 0" can only be met by bending the
  // project to the command (2026-12-24, tmp1: R6, `…; exit ${PIPESTATUS[0]}` under sh — the only
  // failing row, and Continue sent Coder Solo after it). It stays not passed: it was not checked.
  const broken = problems.filter(r => r.broken);
  const forBroken = broken.length ? `${broken.map(r => r.id).join(', ')} ${broken.length === 1 ? 'was' : 'were'} not checked: ${broken.length === 1 ? 'its check command is' : 'their check commands are'} broken by ${broken.length === 1 ? 'itself' : 'themselves'} (${broken.every(r => !r.why || /bash-only/.test(r.why)) ? 'bash-only syntax, run with sh' : 'the reason is with each above'}). Do not send an agent to fix ${broken.length === 1 ? 'it' : 'them'}, and change nothing in the project for ${broken.length === 1 ? 'it' : 'them'}: tell the user. The user can dismiss this check, or have the work checked again — the next check does not repeat a broken command.` : null;
  const forUser = [forChanged, forBroken].filter(Boolean).join('\n') || null;
  if (changed.length + broken.length === problems.length) {
    parts.push(`## For the user\nEvery other check passed. ${forUser}`);
    if (req) parts.push(req);
    return parts.join('\n\n');
  }
  // The fix instructions: self-contained, for whichever agent gets this hint.
  const mustPass = problems.filter(r => r.command && r.status !== 'untested' && r.status !== 'changed-after-fail' && !r.broken).map(r => `- \`${r.command}\``);
  const fix = ['## To fix'];
  if (branch) fix.push(`Merge branch ${branch} first (source_git merge ${branch}): it holds the Tester's tests.`);
  if (mustPass.length) fix.push(`Then each of these commands must exit 0:\n${mustPass.join('\n')}`);
  if (problems.some(r => r.status === 'untested')) fix.push('Untested requirements need nothing from the fixer but what their reason says; the next check tests them.');
  fix.push('Fix the program, never these tests.');
  if (owner) fix.push(`Next: call ${owner} again with this hint as it is${unclear.length ? ', unless the questions above must be answered first — then ask the user' : ''}.`);
  parts.push(fix.join('\n'));
  if (forUser) parts.push(`## For the user\n${forUser}`);
  if (req) parts.push(req);
  return parts.join('\n\n');
}

/** The closer's task, on DONE. `files`: the Tester's test files on the branch. Pure. */
export function closerTask(v, { branch = null, files = [], spec = null, earlier = null } = {}) {
  const own = v.rows.filter(r => !r.earlier).map(r => r.id);
  const range = own.length > 3 ? `${own[0]}–${own.at(-1)}` : own.join(', ');
  const lines = [`The Tester's verdict: DONE — every requirement passed (${range}).`];
  if (spec) lines.push(`Spec: ${spec}`);
  lines.push(branch ? `Its tests are on branch ${branch}${files.length ? ` (${files.join(', ')})` : ''}, not in the project.` : 'It left no tests to bring in.');
  // 2026-12-20: tests of earlier checks a fixer merged to run them — decided on like the new ones.
  if (earlier?.files?.length) {
    lines.push(`Earlier checks of this work left tests that are already in the project (merged by the fixer to run them): ${earlier.files.join(', ')}${earlier.branches?.length ? ` — from ${earlier.branches.join(', ')}` : ''}. Decide on them like the new ones: keep what adds to the project's own tests and wire it into the test command; remove the rest (probes, duplicates of tests the project has) with source_git "rm <file>", and commit.`);
  }
  return lines.join('\n');
}

/**
 * The `check` object on the caller's result. `v`: verdictOf(); the rest as hintText(), plus `spec`
 * and `rowsWhy` (why the rows were declared, not read from a spec). Pure.
 */
export function checkResult(v, { owner = null, branch = null, unclear = [], diffs = {}, spec = null, rowsWhy = null, request = null } = {}) {
  return {
    verdict: v.verdict,
    ...(v.why ? { why: v.why } : {}),
    ...(spec ? { spec } : {}),
    ...(rowsWhy ? { rowsWhy } : {}),
    rows: v.rows.map(r => ({
      req: r.id, ...(r.earlier ? { earlier: true } : {}), text: oneLine(r.title || r.text, 200),
      result: r.status, ...(r.command ? { command: r.command } : {}), ...(r.exitCode != null ? { exit: r.exitCode } : {}),
      ...(r.why ? { why: r.why } : {}), ...(r.broken ? { broken: true } : {}), ...(r.flags?.length ? { flags: r.flags } : {}),
    })),
    unclear,
    ...(branch ? { branch } : {}),
    // On DONE the flag is otherwise only a word in the rows: the caller is told in a sentence
    // (live check 2026-12-18: three loose rows passed with no program, and the chat's reply said nothing).
    // On DONE there is no hint to carry the questions: the caller is told to ask them.
    ...(v.verdict === 'done' && (doneCautions(v.rows) || unclear.length) ? { caution: [doneCautions(v.rows), unclear.length ? `Questions for the user — ask them with your answer, as they are: ${unclear.map(q => `• ${q}`).join(' ')}` : ''].filter(Boolean).join(' ') } : {}),
    hint: hintText(v, { owner, branch, unclear, diffs, request }),
  };
}
