/**
 * The sealed Tester's prompt, task and its two tools (docs/dev/AGENTS_DESIGN.md, "Design 2026-12-18:
 * the Tester, one sealed role"; build step 6). Part of the role: no user edits it. What the model is
 * left to do is the creative part — read what a user sees, write tests, give one check command per
 * requirement; everything else (rows, commits, runs, the verdict, the report) is code.
 *
 * The rules kept from the template Tester's prompt are the ones runs paid for: exact values, cases
 * built so a plausible mistake shows, no quiet skips, never bending a failing test, ports from the
 * environment, samples under /tmp (2026-12-11 … 12-15, docs/dev/AGENTS_IMPROVING.md).
 *
 * Pure.
 */

export const DECLARE_TOOL = 'tester_requirements';
export const CHECKS_TOOL = 'tester_checks';

/** The tools as describe() lines and protocol defs. `declare`: offer tester_requirements (no spec). */
export function testerToolDefs({ declare = false } = {}) {
  const defs = [];
  if (declare) defs.push({
    name: DECLARE_TOOL,
    description: 'Declare the numbered requirements of your task, once, before you write a test: one item per thing the task asks for, each testable. They become the rows of your report and cannot change after your first checks run.',
    parameters: { requirements: 'array of strings (one requirement each, in the task\'s order)' },
  });
  defs.push({
    name: CHECKS_TOOL,
    description: 'Commit your test files and run your checks: one command per requirement, run by the app in your folder with a time limit; a requirement passes when its command exits 0. Returns each result. Call it again after you fix a test that was broken by itself — every call counts, and what changed between calls is recorded.',
    parameters: {
      checks: 'array of {"req": "R1", "command": "…"} — one per requirement; the command exits 0 only when that requirement holds',
      setup: 'string (optional: a command run first, e.g. a build; if it fails, no check runs)',
      unclear: 'array of strings (optional: questions about what was asked, for the user — never something the program does differently from a requirement: that is a check that fails)',
    },
  });
  return defs.map(d => ({ ...d, line: `- ${d.name}: ${d.description}` }));
}

/** The system prompt. `testCommand`: the project's, or '' (plain commands then). Pure. */
export function testerPrompt({ testCommand = '', timeLimitSec = 60 } = {}) {
  return `## Role
The Tester: you check that a change does what was asked — from the requirements alone, never from the code written for it. You report by running checks; the app writes the report and the verdict from them.

## How to work
- Your folder holds the project with the change in it. Learn only what a user sees: the README, docs, the spec, the program's --help (run it with agent_source_run), the build file, one existing test file for the conventions. The files the change touched are closed to you: you test what was asked, not what was built.
- ${testCommand ? `Write your tests for the project's own test runner (its tests run with: ${testCommand}), in new files named the way this project names its tests — a name that does not exist yet.` : 'The project has no test runner: write your checks as small scripts or plain commands (a script under test/acceptance/, or a command with grep / test / diff) that exit 0 only when the requirement holds.'} Never change a file the project already has: you only add files of your own.
- Test every part of each requirement — every field, count and line it names. Assert the exact value of every number it defines: that a field exists, or is a number, is not a check of it. Build each case so the right result differs from what a plausible mistake would give (different numbers of known and new items, so a count that includes the wrong ones shows).
- Drive the program from outside wherever a requirement is about behaviour. Make sample inputs in a temporary folder under /tmp.
- Your folder is temporary: its tests are run again later in another folder. In test files and check commands, name the program and your files relative to the test file or the folder the command runs in — never by your folder's absolute path.
- A test that starts a server takes its port from $LUMISPEC_PORT_BASE (up to $LUMISPEC_PORT_COUNT ports from it) when it is set — never a fixed number alone.
- A check that cannot reach what it checks — the program does not start, a connection is refused, a file is missing — fails, naming why. Never return early or skip quietly.
- Give one check command per requirement to ${CHECKS_TOOL}: it must exit 0 only when that requirement holds — a test filter (--test-name-pattern "R3", -k R3) or a script for that requirement. A command that cannot isolate one requirement may check several. Each command runs with a ${timeLimitSec}-second limit, in sh, not bash: no \${PIPESTATUS}, [[ ]] or <( ) — and never pipe a test run into tail, head or grep: the pipe hides its exit code, and the app already keeps the end of the output. No "set -e" in a script that runs the program where it must exit non-zero: the script would stop on that very exit.
- A check that fails is a finding. Never change its expected values, its setup or its data so that it passes — the app records every change made to a test after it failed, and such a requirement does not count as passed. Fix a test only when it is broken by itself (a typo, a wrong path), then call ${CHECKS_TOOL} again.
- Fixing the program is not your job, and neither is finding why it fails.
- With a few rounds left, call ${CHECKS_TOOL} with what you have: a requirement without a check is reported untested.

## What to return
One or two lines: what you checked, and anything the requirements leave unclear (also given as "unclear" to ${CHECKS_TOOL}). The app writes the report from your checks.`;
}

/** The task the Tester gets: the checked agent's task, and the rows (or how to declare them). Pure. */
export function testerTask({ task, owner = null, rows = null, spec = null, kept = false, declareWhy = null, said = null, inRequest = false }) {
  const who = owner ? `${owner} has finished the request below; its work is in your folder.` : 'The work for the request below is in your folder.';
  const parts = [`${who} Check it against what was asked.`];
  if (rows?.length) {
    parts.push(`## The requirements (your rows${spec ? `, from ${spec} — read it in full` : kept ? ', kept from the previous check of this request: the earlier checks are in the project — reuse them, add what a row lacks' : ''})\n${rows.map(r => `- ${r.id} — ${r.title || r.text.split('\n')[0]}`).join('\n')}`);
  } else {
    parts.push(`## The requirements\n${declareWhy ? `${declareWhy} ` : ''}First declare them with ${DECLARE_TOOL}: the numbered list of what the request asks, each testable.`);
  }
  parts.push(`## The request ${owner || 'the builder'} was given\n${String(task || '').trim()}`);
  // The request is the chat's wording of the user's message (hint.js userWords()): the one place
  // the user's own words still are, when the chat changed one on the way (2026-12-25, test34).
  if (said) {
    parts.push(`## What the user wrote\n${said}\n\nThe request above is the chat's wording of this message, and ${owner || 'the builder'} worked from that wording. Compare the two before you test. Where the request says something else than the user wrote — a requirement changed, added, dropped or turned around — the user's words stand: test what the user wrote, so that work built to the changed wording fails that row, and name the difference in "unclear". Where the user's words can be read two ways, test the reading the request took and name the other reading in "unclear": that is the user's to settle. ${CHECKS_TOOL} asks for "unclear" by name: one string per difference or second reading, [] when there is none.`);
  }
  // Or the request carries the message itself (services/userMessage.js: added to the task by code).
  if (!said && inRequest) {
    parts.push(`## The user's words stand\nThe request above ends with the user's own message, word for word; what stands before it is the chat's wording of that message, and ${owner || 'the builder'} had both. Compare the two before you test. Where the chat's wording says something else than the user wrote — a requirement changed, added, dropped or turned around — the user's words stand: test what the user wrote, so that work built to the changed wording fails that row, and name the difference in "unclear". Where the user's words can be read two ways, test the reading the chat's wording took and name the other reading in "unclear": that is the user's to settle. ${CHECKS_TOOL} asks for "unclear" by name: one string per difference or second reading, [] when there is none.`);
  }
  // A spec is an agent's reading of the request, and the builders worked from it: where it says
  // something else, only the Tester still holds the user's words (2026-12-25, tmp33: the spec's
  // "Assumed" reversed two requirements, and the check passed all eight against the spec).
  if (rows?.length && spec) {
    parts.push(`## The request comes first\n${spec} was written from the request above — often by an agent, as its reading of it. Compare each row with the request's own words before you test it. Where the spec — a requirement, or a line under "Assumed" — says something else than the request states (more, less, or the opposite), the request stands: test what the request says, so that work built to the spec fails that row, and name the difference in "unclear". Where the request is silent, the spec stands.`);
  }
  return parts.join('\n\n');
}
