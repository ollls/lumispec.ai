/**
 * The Tester's checks, run by code (docs/dev/AGENTS_DESIGN.md, "Design 2026-12-18: the Tester, one
 * sealed role", build step 1). Each requirement row has one command; the row passes when the command
 * exits 0 — no test runner's output is parsed, so any language works (decision 4: plain commands
 * when the project has no test runner).
 *
 * - Every command first meets the shared guard (services/agentCommandGuard.js): an agent's refusals
 *   and the cases that always ask (stopping llama-server, reaching the mailbox — Autorun never
 *   bypasses them, CLAUDE.md).
 * - The ordinary ones are approved together, once per batch, when Autorun is off (decision 10).
 * - Each runs with the time limit (decision 11, 60 s by default) through runShell(), so its
 *   processes belong to the Tester's run (stopped with it) and it gets the run's ports.
 * - A failure is run once more: a pass the second time is "flaky", not a pass. A timeout is not run
 *   again (it would only double the wait). Exit 126 / 127 is a failure with its reason.
 * - Exit 0 with no test run is a failure, "no test ran" (`noTest: true`): the one place the output
 *   is read, and it can only turn a pass into a fail (noTestRan()). Found in the live check
 *   (2026-12-18): `node --test --test-name-pattern "R99" file.js` matches nothing and still exits 0,
 *   the file itself reported as one passing test — a requirement whose test was misnamed passed.
 *
 * → one outcome per check, in order: { row, command, status, exitCode?, timedOut?, output, why?, ms }
 *   status: pass | fail | flaky | blocked (the guard refused it) | denied (the user said no).
 */
import { runShell } from '../shellRun.js';
import { agentCommandCheck } from '../agentCommandGuard.js';
import { clipOutput } from '../toolResultLimits.js';

export const DEFAULT_TIME_LIMIT_SEC = 60;
export const OUTPUT_CHARS = 2000;   // of each check's output kept for the hint (its end matters most)

/** Why a failed run failed, in words, when the exit code says more than the output. Pure. */
export function exitReason({ exitCode, timedOut }, limitSec) {
  if (timedOut) return `timed out after ${limitSec} s`;
  if (exitCode === 127) return 'command not found (exit 127)';
  if (exitCode === 126) return 'not executable (exit 126)';
  if (exitCode === 5) return 'exit 5 (pytest: no tests collected)';
  return null;
}

const TEST_FILE_RE = /(^|[\/])[^\s\/]+\.(c|m)?[jt]sx?$/;   // a name that is a test file's path, not a test's

/**
 * Why a command that exited 0 ran no test, from its output — else null. Only the runners that exit 0
 * having run nothing: Node's test runner (TAP and spec reporters: a file with no matching test is
 * listed as one passing "test" named after the file; "tests 0"), `go test` ("no tests to run"),
 * `cargo test` (only "running 0 tests"). pytest (exit 5) and jest (exit 1) fail by themselves; any
 * other output says nothing either way and the pass stands. Pure.
 */
export function noTestRan(output) {
  const text = String(output || '');
  if (/^(# |ℹ )tests 0\s*$/m.test(text)) return 'no test ran: the test runner counted 0 tests';
  if (/^(# |ℹ )tests \d+\s*$/m.test(text)) {
    // Node: the top-level entries — TAP "ok N - name" / "not ok N - name", spec "✔ name (…ms)".
    const names = [...text.matchAll(/^(?:(?:not )?ok \d+ - (.+?)|[✔✖] (.+?) \([\d.]+m?s\))\s*$/gmu)].map(m => (m[1] || m[2]).trim());
    if (names.length && names.every(n => TEST_FILE_RE.test(n))) {
      return `no test ran: no test matched — ${names.join(', ')} ${names.length === 1 ? 'was' : 'were'} reported as passing with no test inside (check the --test-name-pattern and the test names)`;
    }
    return null;
  }
  if (/no tests to run/.test(text)) return 'no test ran: go test found no test matching -run';
  if (/^running 0 tests$/m.test(text) && !/^running [1-9]\d* tests?$/m.test(text)) return 'no test ran: cargo test ran 0 tests';
  return null;
}

/** The output kept for a check: stdout then stderr, the end kept when long. Pure. */
export function checkOutput(stdout, stderr, max = OUTPUT_CHARS) {
  const both = [String(stdout || '').trimEnd(), String(stderr || '').trimEnd()].filter(Boolean).join('\n');
  return clipOutput(both, max);
}

/** The one approval for a batch of ordinary checks. Pure. */
export function batchQuestion(checks, folder) {
  const n = checks.length;
  return `Tester will run ${n === 1 ? 'this command' : `these ${n} commands`} in ${folder}, each with a time limit, to check the work:\n`
    + checks.map((c, i) => `${i + 1}. ${c.command}`).join('\n');
}

/**
 * Run the checks. `checks`: [{ row, command }]. `context`: the Tester's tool context (agent name,
 * autorun, confirmFn). `preApproved`: a Set of commands already approved this run (never the
 * always-ask ones: those ask every time). `deps` (tests): exec, guard, now.
 */
export async function runChecks(checks, { folder, context = {}, timeLimitSec = DEFAULT_TIME_LIMIT_SEC, runId = null, env, pyEnv, preApproved = null, exec = runShell, guard = agentCommandCheck, now = () => Date.now() } = {}) {
  const outcomes = new Array(checks.length);
  const verdicts = [];
  for (const c of checks) verdicts.push(await guard(c.command, { folder, context, pyEnv }));

  // The guard's refusals: never run.
  checks.forEach((c, i) => {
    if (verdicts[i].blocked) outcomes[i] = { row: c.row, command: c.command, status: 'blocked', output: '', why: verdicts[i].blocked, ms: 0 };
  });

  // The ones that always ask: one question each, Autorun or not.
  for (let i = 0; i < checks.length; i++) {
    if (!verdicts[i].ask) continue;
    const yes = typeof context.confirmFn === 'function' ? await context.confirmFn(verdicts[i].ask) : false;
    if (!yes) outcomes[i] = { row: checks[i].row, command: checks[i].command, status: 'denied', output: '', why: verdicts[i].denied, ms: 0 };
  }

  // The ordinary ones: one approval for all of them, unless Autorun — or the user already approved
  // these very commands this run (`preApproved`: the passes-before run repeats them on the old commit).
  const ordinary = checks.map((c, i) => i).filter(i => verdicts[i].ok && !preApproved?.has(checks[i].command));
  if (ordinary.length && !context.autorun) {
    const yes = typeof context.confirmFn === 'function' ? await context.confirmFn(batchQuestion(ordinary.map(i => checks[i]), folder)) : false;
    if (!yes) for (const i of ordinary) outcomes[i] = { row: checks[i].row, command: checks[i].command, status: 'denied', output: '', why: 'The user did not approve running the checks.', ms: 0 };
  }

  // Run what is left, one at a time (servers in two checks would meet on the run's ports).
  const timeoutMs = Math.max(1, timeLimitSec) * 1000;
  for (let i = 0; i < checks.length; i++) {
    if (outcomes[i]) continue;
    const c = checks[i];
    const t0 = now();
    let r = await exec(c.command, { cwd: folder, env, timeoutMs, runId });
    let status = r.exitCode === 0 && !r.timedOut ? 'pass' : 'fail';
    const none = status === 'pass' ? noTestRan(`${r.stdout || ''}\n${r.stderr || ''}`) : null;
    if (none) status = 'fail';   // not run again: running nothing twice says nothing new
    else if (status === 'fail' && !r.timedOut) {
      const again = await exec(c.command, { cwd: folder, env, timeoutMs, runId });
      if (again.exitCode === 0 && !again.timedOut) status = 'flaky';
      else r = again;   // keep the second failure's output: the one that stands
    }
    const out = { row: c.row, command: c.command, status, exitCode: r.exitCode, output: checkOutput(r.stdout, r.stderr), ms: now() - t0 };
    if (r.timedOut) out.timedOut = true;
    const why = none || (status === 'fail' ? exitReason(r, timeLimitSec) : null);
    if (why) out.why = why;
    if (none) out.noTest = true;
    outcomes[i] = out;
  }
  return outcomes;
}
