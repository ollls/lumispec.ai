/**
 * The sealed Tester (docs/dev/AGENTS_DESIGN.md, "Design 2026-12-18: the Tester, one sealed role";
 * build step 6): one call, `check()`, from the checked agent's finished work to a verdict.
 *
 *   rows (rows.js) → a report-only workspace from the project → the model, blind to the change
 *   (blind.js), with the Tester's two tools (prompt.js): each `tester_checks` undoes what was changed
 *   in the project's own files, commits the test files and runs the checks (runChecks.js) into the
 *   ledger (ledger.js) → a last round if the tests changed after the last call → the same checks on
 *   the commit before the change (passes-before) → the previous check's failures again (decision 9)
 *   → the workspace closed, its branch kept → the verdict, the hint, the report (hint.js) → stored
 *   for the next check (store.js).
 *
 * Everything outside the model is code. The model decides only what to test and how. The runner
 * (plugin-agents.js) calls this after a checked agent, with its own run record and approvals.
 */
import { execFile } from 'child_process';
import { readFileSync, mkdtempSync, mkdirSync, copyFileSync, rmSync, writeFileSync, existsSync, lstatSync, symlinkSync } from 'fs';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { runAgent } from '../agentLoop.js';
import { describeTools, executeTool } from '../../tools/index.js';
import { resolveProvider, enabledProviderIds, closeWorkspace } from '../../workspaces/index.js';
import { loadRows, declaredRows, specReadings, readingQuestion } from './rows.js';
import { newLedger, addRound, finalRows, verdictOf, optionChangeOnly } from './ledger.js';
import { runChecks as runChecksDefault, DEFAULT_TIME_LIMIT_SEC, shProblem, checkFault } from './runChecks.js';
import { blindPolicy, blindExecute, readChangeSets, preexistingChanges, ownFolderProblem } from './blind.js';
import { checkResult, reportMarkdown, closerTask, originalRequest, hintWithoutRequest, userWords } from './hint.js';
import { hasUserMessage } from '../userMessage.js';
import { testerPrompt, testerTask, testerToolDefs, DECLARE_TOOL, CHECKS_TOOL } from './prompt.js';
import { createStore } from './store.js';
import { projectIdOf, openCheck, testerWorkspaceId, withBranch } from './open.js';

export const TESTER_NAME = 'Tester';
export const TESTER_TOOLS = ['source_read', 'source_write', 'source_edit', 'agent_source_run', 'source_test'];
export const DEFAULT_ROUNDS = 60;
const RESULT_OUTPUT_CHARS = 600;   // of each check's output shown back to the model

const gitRun = (cwd, args) => new Promise((res) => execFile('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => res({ ok: !err, stdout: stdout || '', stderr: stderr || '' })));

/**
 * The workspace's agent id: one per checked agent, so its report branches are its own
 * (report/tester-lead-<time>) — a DONE for Lead deletes Lead's, never a branch Coder Solo's hint
 * still names. Pure.
 */
export { testerWorkspaceId };

/**
 * The Tester's earlier branches for this agent (report/tester-<slug>-<time>, plus `extra`: the open
 * check's branch when it was another agent's) and the files their Tester commits wrote that are in
 * the project now. → { branches, files }. 2026-12-20, nc003: the NOT DONE hint has the fixer merge
 * the Tester's branch to run its tests; on DONE the closer was told only of the newest branch, so
 * test/verify/ (6 files, two of them probes) stayed in master with nothing running it, and the
 * branch it came from was deleted unseen.
 */
export async function earlierTesterFiles(git, folder, { owner, extra = null } = {}) {
  const prefix = `report/${testerWorkspaceId(owner)}-`;
  const refs = await git(folder, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/report/']);
  const branches = (refs.ok ? refs.stdout.split('\n').map(s => s.trim()) : [])
    .filter(b => b === extra || (b.startsWith(prefix) && /^\d{8}-\d{6}(-\d+)?$/.test(b.slice(prefix.length))));
  if (!branches.length) return { branches: [], files: [] };
  const wrote = new Set();
  for (const b of branches) {
    const log = await git(folder, ['log', '--format=', '--name-only', '--grep=^Tester: checks', b]);
    if (log.ok) for (const f of log.stdout.split('\n').map(s => s.trim()).filter(Boolean)) wrote.add(f);
  }
  const tracked = await git(folder, ['ls-files']);
  const inProject = new Set(tracked.ok ? tracked.stdout.split('\n').map(s => s.trim()).filter(Boolean) : []);
  return { branches, files: [...wrote].filter(f => inProject.has(f)).sort() };
}

/** A workspace of the Tester's own from the project (the auto choice, as an agent's "auto"). */
async function prepareWorkspace(folder, owner) {
  const { provider, reason } = await resolveProvider('auto', folder, { enabled: await enabledProviderIds() });
  if (!provider) return { reason };
  const w = await provider.prepare({ folder, agentId: testerWorkspaceId(owner) });
  return w.error ? { reason: w.error } : { workspace: w };
}

const clip = (s, n) => { const t = String(s ?? ''); return t.length > n ? `…${t.slice(-(n - 1))}` : t; };

/**
 * The previous check's failing rows: their ids (passes-before), their commands (run again) and the
 * Tester's files they ran with (path → git blob id, its last round). Pure.
 */
/**
 * The rows of the previous check of the same request, kept (2026-12-20): a re-check after NOT DONE
 * judges the requirements the first check declared, instead of declaring them anew. Only when the
 * stored check was of this very request (`record.request`, saved since this change) and declared
 * rows; a spec's rows are read from the spec as before. → { source: 'previous', rows } | null. Pure.
 * Why: in nc003 each re-check declared its own rows from the request — 11, then 14, then 13 — and
 * wrote a new suite each time; every fix was followed by failures in rows nobody had checked before,
 * and the chat's three rounds ran out with the work still NOT DONE.
 */
export function keptRows(record, request) {
  if (!record?.ledger?.rows?.length || !request || record.request !== request) return null;
  if (record.verdict !== 'not-done' && record.verdict !== 'done') return null;
  return { source: 'previous', rows: record.ledger.rows.map(r => ({ ...r })) };
}

export function previousFailures(record) {
  if (!record?.ledger || record.verdict !== 'not-done') return { ids: null, checks: [], files: {} };
  // Not the rows whose check was broken by itself (sh rejected a bash-only command, or its runner is not installed — runChecks.js):
  // run again as it was it fails the same way, for ever. Read from the stored output too, for a
  // check stored before `broken` was kept. Its requirement is judged anew by the kept rows.
  const bad = finalRows(record.ledger).filter(r => !r.earlier && r.status !== 'pass' && r.command && !r.broken && !checkFault(r));
  // Earlier failures that still failed in that check are carried on with their own files (open.js:
  // a project's open failures are run again until they pass, through every later check).
  // A row whose newer check failed too needs only that one.
  const carried = (record.carried?.checks || []).filter(c => !bad.some(b => b.id === c.row));
  return {
    ids: bad.map(r => r.id),
    checks: [...bad.map(r => ({ row: r.id, command: r.command })), ...carried],
    files: { ...(record.carried?.files || {}), ...(record.ledger.rounds?.at(-1)?.files || {}) },
  };
}

/**
 * Run the previous check's failures again *as they were* (decision 9): the commands, and the Tester's
 * files they ran with — put back from git over whatever the project now has at those paths, in a
 * temporary checkout of the Tester's workspace. Live check 2026-12-18: the fixer did not merge the
 * Tester's branch but wrote its own test file under the Tester's name, and the earlier row ran the
 * fixer's test and passed. A file that cannot be put back leaves its checks not run (untested).
 *
 * The checkout also gets what the Tester's folder (`from`) holds that git ignores — what was built
 * there this run (bringBuilt()). 2026-12-25, tmp1: the earlier R2 check ran `./nc --help`; the fresh
 * checkout had no `nc` (ignored, built by the Tester by hand, no setup command given), the test died
 * with FileNotFoundError and a finished fix was NOT DONE, while the same requirement's new check
 * passed in the Tester's folder.
 */
async function runEarlier(previous, git, runChecks, { from = null, ...opts }) {
  const notRun = (why) => previous.checks.map(c => ({ row: c.row, command: c.command, status: 'blocked', output: '', why, ms: 0 }));
  const tmp = mkdtempSync(join(tmpdir(), 'tester-earlier-'));
  const wt = join(tmp, 'w');
  try {
    const add = await git('worktree', 'add', '--detach', wt, 'HEAD');
    if (!add.ok) return notRun(`The earlier checks could not be set up: ${add.stderr.trim().split('\n').pop() || 'git worktree add failed'}.`);
    try {
      const gone = [];
      for (const [f, blob] of Object.entries(previous.files || {})) {
        const got = await git('cat-file', 'blob', blob);
        if (!got.ok) { gone.push(f); continue; }
        mkdirSync(dirname(join(wt, f)), { recursive: true });
        writeFileSync(join(wt, f), got.stdout);
      }
      if (gone.length) return notRun(`The Tester's earlier test files could not be put back (${gone.join(', ')}), so its earlier checks were not run.`);
      if (from) await bringBuilt(git, from, wt);
      return await runChecks(previous.checks, { ...opts, folder: wt });
    } finally {
      await git('worktree', 'remove', '--force', wt);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * What git ignores in the Tester's folder `from` (build output: the program was built there, from
 * the same commit, for this run's checks), brought into the checkout `to` of that commit — a file
 * copied, a folder linked (it can be large: node_modules, target/). Never over something the checkout
 * has. Best effort: an entry that cannot be brought is left out, and its check fails as it would have.
 * `git`: the runner bound to `from`. → the entries brought.
 */
export async function bringBuilt(git, from, to) {
  const ls = await git('ls-files', '--others', '--ignored', '--exclude-standard', '--directory');
  const brought = [];
  for (const entry of (ls.ok ? ls.stdout.split('\n') : []).map(s => s.trim()).filter(Boolean)) {
    const rel = entry.replace(/\/$/, '');
    const src = join(from, rel), dst = join(to, rel);
    try {
      if (existsSync(dst)) continue;
      mkdirSync(dirname(dst), { recursive: true });
      if (lstatSync(src).isDirectory()) symlinkSync(src, dst, 'dir'); else copyFileSync(src, dst);
      brought.push(rel);
    } catch { /* left out */ }
  }
  return brought;
}

const FINDING_SUBJECT = /\b(implementation|program|code|tool|cli|binary|app|output|behaviou?r)\b/i;
const FINDING_CONTRAST = /\b(but|whereas|instead|however|does not|doesn't|did not|didn't|ignores?|silently|fails? to|never|rather than|not counted)\b/i;

/**
 * The "unclear" items that read as a finding — the program does something else than a requirement
 * says — not as a question about what was asked. 2026-12-25, test36: "the spec assumes empty lines
 * are malformed/skipped, but the implementation silently ignores them" went to "unclear", and R4,
 * whose check had no empty line, passed: DONE with the Tester's own words against it. A wording
 * heuristic: the caller asks once, and a real question is sent again as it is. Pure.
 */
export function findingsIn(unclear = []) {
  return (unclear || []).filter(q => FINDING_SUBJECT.test(q) && FINDING_CONTRAST.test(q));
}

export const findingsError = (items) => `"unclear" is for questions about what was asked. ${items.length === 1 ? 'This one says' : 'These say'} the program does something else than a requirement states:\n${items.map(q => `- ${q}`).join('\n')}\nThat is a failing check, not a question: add a case for it to that requirement's test, so that its row fails, and send the checks again. A line under "Assumed" in the spec is a requirement where the request is silent. If it is a question after all — neither the request nor the spec says which is right — send the same call again as it is.`;

/** The checks a tester_checks call gives, validated against the rows. → { checks, setup, unclear } | { error }. Pure. */
export function parseChecks(args = {}, rows, { needUnclear = false } = {}) {
  const ids = new Set(rows.map(r => r.id));
  // The shapes models send (live check 2026-12-18): the list, a map {"R1": "cmd"}, either as a JSON string.
  let given = args.checks;
  if (typeof given === 'string') { try { given = JSON.parse(given); } catch { given = null; } }
  const list = Array.isArray(given) ? given
    : given && typeof given === 'object' ? Object.entries(given).map(([req, c]) => (c && typeof c === 'object' ? { req, ...c } : { req, command: c }))
    : [];
  if (!list.length) return { error: `Give "checks": one {"req": "R1", "command": "…"} per requirement (${rows.map(r => r.id).join(', ')}).` };
  const byRow = new Map();
  for (const c of list) {
    const req = String(c?.req ?? c?.row ?? c?.id ?? c?.requirement ?? '').trim().toUpperCase();
    const command = String(c?.command ?? '').trim();
    if (!ids.has(req)) return { error: `"${req || '(none)'}" is not one of the requirements: ${[...ids].join(', ')}.` };
    if (!command) return { error: `${req} has no command: give the command that exits 0 only when ${req} holds.` };
    byRow.set(req, command);   // a row named twice: the last one counts
  }
  const checks = rows.filter(r => byRow.has(r.id)).map(r => ({ row: r.id, command: byRow.get(r.id) }));
  // With the user's own message beside the request, "unclear" is asked for by name — an empty list
  // when there is nothing: left optional it was never given (2026-12-25, test35: 9 checks, no "unclear").
  if (needUnclear && !Array.isArray(args.unclear)) return { error: 'Give "unclear" as well: each place where the request, or the spec, says something else than the user wrote, or takes one reading of words of theirs that can be read two ways — one string each, for the user. Give [] when there is none. Then send the same checks again.' };
  const setup = String(args.setup ?? '').trim() || null;
  const unclear = Array.isArray(args.unclear) ? args.unclear.map(q => String(q).trim()).filter(Boolean) : null;
  return { checks, setup, unclear };
}

/**
 * Check the work. `task`: what the checked agent was asked; `folder`: the project with its work in;
 * `base`: the commit it started on; `owner`: its name (the hint's next call); `model`: the client;
 * `settings`: { rounds, timeLimitSec }; `context`: the caller's tool context (confirmFn, autorun,
 * conversationId, runId); `deps` (tests): runModel, describe, execTool, prepare, close, git, store,
 * runChecks.
 * → { check, markdown, closerTask, branch, files, answer, run, ledger }.
 */
export async function check({ task, folder, base, owner = null, testCommand = '', userMessage = null, model, settings = {}, context = {}, signal, onEvent, deps = {} }) {
  const d = { runModel: runAgent, describe: describeTools, execTool: executeTool, prepare: prepareWorkspace, close: closeWorkspace, git: gitRun, store: createStore(), runChecks: runChecksDefault, ...deps };
  const timeLimitSec = settings.timeLimitSec ?? DEFAULT_TIME_LIMIT_SEC;
  const runId = context.runId ?? null;
  // A repeat call after NOT DONE gets the hint as its task: the rows, the Tester's task and the next
  // hint go by the request inside it (hint.js originalRequest), not by the failures. A hint passed
  // on without its request section (hintWithoutRequest()): the request is the one stored with the
  // check the hint came from — this agent's last check, else the project's open one (below) — never
  // the failures themselves. What the caller wrote around the hint is the fixer's, not the
  // Tester's: it checks what was first asked.
  const stored = d.store.load(folder, owner);
  const lost = hintWithoutRequest(task);
  const requestOf = (r) => (r?.request && !hintWithoutRequest(r.request) ? originalRequest(r.request) : null);
  let request = (lost && requestOf(stored)) || originalRequest(task);
  // With a hint (hint.js noVerdictHint): the reason, the next call and the request — but none for
  // a check the user stopped.
  const noVerdict = (why, extra = {}, { hint = true } = {}) => {
    const v = { verdict: 'no-verdict', why, rows: [] };
    return { check: checkResult(v, hint ? { owner, request } : {}), markdown: reportMarkdown(v), closerTask: null, branch: null, files: [], answer: '', run: null, ledger: null, ...extra };
  };
  if (!base) return noVerdict('The commit the work started from is not known, so the change cannot be told apart (is the project a git repository?).');

  // The Tester's workspace is made from the project's last commit: work not committed would be
  // missing from it and judged absent. Files git ignores do not count.
  const st = await d.git(folder, ['status', '--porcelain']);
  if (!st.ok) return noVerdict(`The project is not a git repository (${st.stderr.trim().split('\n').pop()}), so the change cannot be told apart.`);
  const dirty = st.stdout.split('\n').filter(Boolean).map(l => l.slice(3));
  // The folder is named, and that it is the project's own: an agent in its own copy of the project
  // sees a clean tree there (2026-12-24, tmp1: Coder Solo, in its worktree, called this report
  // "stale" — the two binaries were in the project folder, left by an earlier run without a workspace).
  if (dirty.length) return noVerdict(`The project folder ${folder} has changes that are not committed (${dirty.slice(0, 5).join(', ')}${dirty.length > 5 ? ', …' : ''}). They are in that folder itself: an agent that works in its own copy of the project does not see them and cannot commit them. The Tester checks the committed work: commit them in that folder${owner ? ` (${owner} can only when it works there)` : ''}, or add build output to the project's .gitignore.`);

  // The project's open check, whichever agent it was of (open.js): its failures run again below.
  const project = await projectIdOf(d.git, folder);
  const open = typeof d.store.list === 'function' ? openCheck(d.store.list(), { folder, project }) : (stored?.verdict === 'not-done' ? stored : null);
  if (lost && !requestOf(stored) && requestOf(open)) request = requestOf(open);
  let loaded = loadRows({ task: request, folder });
  if (loaded.source !== 'spec') loaded = keptRows(stored, request) || loaded;
  const fixedRows = loaded.source === 'spec' || loaded.source === 'previous';
  const got = await d.prepare(folder, owner);
  if (!got.workspace) return noVerdict(`No workspace could be made for the Tester: ${got.reason || 'unknown reason'}.`);
  const ws = got.workspace;
  const wsPath = ws.path;
  const git = (...args) => d.git(wsPath, args);
  let closed = false;
  const discard = async () => { if (!closed) { closed = true; await d.close({ folder, workspace: ws, ok: false, agentName: TESTER_NAME, reportOnly: true }).catch(() => {}); } };

  try {
    const sets = await readChangeSets(wsPath, base, { run: d.git });
    if (sets.error) { await discard(); return noVerdict(`The Tester could not read the change: ${sets.error}.`); }
    const policy = blindPolicy(sets);
    const found = previousFailures(open);
    // passes-before is limited to the previous failures only when they are this agent's own rows
    const previous = { ...found, ids: open && open.owner === owner ? found.ids : null };
    let ledger = newLedger(loaded.rows || [], { previousFailed: previous.ids });
    let rowsFixed = fixedRows;
    let last = null;              // { checks, setup }: the latest call's
    let unclear = [];
    let askedUnclear = false;
    let askedFindings = false;
    // The user's own message beside the chat's wording of it (hint.js userWords()). A repeat call
    // — Continue, the hint as the task — has no such message: the one stored with this request is used.
    const said = userWords(userMessage, request) || (stored?.userMessage && requestOf(stored) === request ? stored.userMessage : null);
    const approved = new Set();   // commands the user approved this run (runChecks preApproved)
    let round = 0;

    /** Undo changes to the project's own files, commit the Tester's, snapshot them. */
    const commitRound = async () => {
      const st = await git('status', '--porcelain');
      const undo = preexistingChanges(st.stdout, policy.existing);
      if (undo.length) await git('checkout', 'HEAD', '--', ...undo);
      await git('add', '-A');
      const staged = await git('diff', '--cached', '--quiet');
      if (!staged.ok) await git('commit', '-q', '-m', `Tester: checks, round ${round + 1}`);
      const head = (await git('rev-parse', 'HEAD')).stdout.trim();
      // The Tester's own text files: binaries are left out — a build in a check rebuilds them, and a
      // rebuilt binary is not a changed test (it would mark rows changed-after-fail).
      const binary = new Set((await git('ls-files', '--eol')).stdout.split('\n').filter(l => l.startsWith('i/-text')).map(l => l.split('\t').pop()));
      const files = {};
      for (const line of (await git('ls-files', '-s')).stdout.split('\n')) {
        const m = /^\d+ ([0-9a-f]+) \d+\t(.+)$/.exec(line);
        if (m && !policy.existing.has(m[2]) && !binary.has(m[2])) files[m[2]] = m[1];
      }
      return { commit: head, files, undone: undo };
    };

    /** One round: setup, then the checks; into the ledger. */
    const runRound = async ({ checks, setup }, ctx, { preApproved = null } = {}) => {
      const snap = await commitRound();
      let outcomes;
      const opts = { folder: wsPath, context: ctx, timeLimitSec, runId, preApproved };
      const setupOut = setup ? (await d.runChecks([{ row: 'setup', command: setup }], opts))[0] : null;
      if (setupOut && setupOut.status !== 'pass' && setupOut.status !== 'flaky') {
        outcomes = checks.map(c => ({ row: c.row, command: c.command, status: setupOut.status === 'fail' ? 'fail' : setupOut.status, exitCode: setupOut.exitCode, output: setupOut.output, why: setupOut.status === 'fail' ? `the setup command failed: ${setup}` : setupOut.why }));
      } else {
        outcomes = await d.runChecks(checks, opts);
      }
      for (const o of [setupOut, ...outcomes]) if (o && o.status !== 'denied' && o.status !== 'blocked') approved.add(o.command);
      round++;
      ledger = addRound(ledger, { commit: snap.commit, files: snap.files, outcomes });
      return { outcomes, snap };
    };

    // The Tester's two tools, run by code.
    const virtual = async (name, args, ctx) => {
      if (name === DECLARE_TOOL) {
        if (rowsFixed) return JSON.stringify({ error: loaded.source === 'spec' ? `The requirements come from ${loaded.spec}: ${ledger.rows.map(r => r.id).join(', ')}.` : loaded.source === 'previous' ? `The requirements are kept from the previous check of this request: ${ledger.rows.map(r => r.id).join(', ')}. Write checks for them.` : 'The requirements are already declared and cannot change now.' });
        const dr = declaredRows(args.requirements);
        if (dr.error) return JSON.stringify({ error: dr.error });
        ledger = newLedger(dr.rows, { previousFailed: previous.ids });
        return JSON.stringify({ declared: dr.rows.map(r => `${r.id} — ${r.title}`) });
      }
      if (!ledger.rows.length) return JSON.stringify({ error: `Declare the requirements first with ${DECLARE_TOOL}.` });
      // Asked once: a model that still leaves "unclear" out is not held up for it.
      const needUnclear = (!!said || hasUserMessage(request)) && !askedUnclear && !Array.isArray(args?.unclear);
      if (needUnclear) askedUnclear = true;
      const p = parseChecks(args, ledger.rows, { needUnclear });
      if (p.error) return JSON.stringify({ error: p.error });
      // A finding filed as a question (findingsIn()): asked once to make it a check that fails.
      const findings = askedFindings ? [] : findingsIn(p.unclear);
      if (findings.length) { askedFindings = true; return JSON.stringify({ error: findingsError(findings) }); }
      // Its own folder's path in its files or commands: refused before anything runs or counts.
      const named = (await git('grep', '-l', '--untracked', '-F', '-e', wsPath)).stdout.split('\n').map(s => s.trim()).filter(f => f && !policy.existing.has(f));
      const own = ownFolderProblem(wsPath, { files: named, commands: [p.setup, ...p.checks.map(c => c.command)] });
      if (own) return JSON.stringify({ error: own });
      // Bash-only syntax in a command sh is to run: refused the same way (runChecks.js shProblem()).
      const sh = shProblem([...(p.setup ? [{ row: 'setup', command: p.setup }] : []), ...p.checks]);
      if (sh) return JSON.stringify({ error: sh });
      rowsFixed = true;
      if (p.unclear) unclear = p.unclear;
      last = { checks: p.checks, setup: p.setup };
      const { outcomes, snap } = await runRound(last, ctx);
      const missing = ledger.rows.filter(r => !p.checks.some(c => c.row === r.id)).map(r => r.id);
      return JSON.stringify({
        results: outcomes.map(o => ({ req: o.row, result: o.status, ...(o.exitCode != null ? { exit: o.exitCode } : {}), ...(o.why ? { why: o.why } : {}), ...(o.output ? { output: clip(o.output, RESULT_OUTPUT_CHARS) } : {}) })),
        ...(missing.length ? { untested: `No check for ${missing.join(', ')}: they are reported untested.` } : {}),
        ...(snap.undone.length ? { undone: `You changed files the project already had (${snap.undone.join(', ')}): undone. Add files of your own instead.` } : {}),
        note: 'A failing check is a finding: leave its expectations as they are. Fix a test only when it is broken by itself, then call tester_checks again.',
      });
    };

    const declare = !fixedRows;
    const defs = testerToolDefs({ declare });
    const describe = (names) => {
      const r = d.describe(names);
      return { lines: [r.lines, ...defs.map(x => x.line)].filter(Boolean).join('\n'), missing: r.missing || [], tools: [...(r.tools || []), ...defs.map(({ name, parameters }) => ({ name, parameters }))] };
    };
    const execute = blindExecute((name, args, ctx) => (name === DECLARE_TOOL || name === CHECKS_TOOL ? virtual(name, args, ctx) : d.execTool(name, args, ctx)),
      policy, wsPath, [...TESTER_TOOLS, ...defs.map(x => x.name)]);
    const def = {
      name: TESTER_NAME, prompt: testerPrompt({ testCommand, timeLimitSec }), tools: TESTER_TOOLS,
      maxRounds: settings.rounds ?? DEFAULT_ROUNDS, resultChars: 4000, tellLimits: true, think: false,
      project: wsPath, testCommand, stopMode: 'unattended',
    };
    const taskText = testerTask({ task: request, owner, said, inRequest: hasUserMessage(request), rows: fixedRows ? loaded.rows : null, spec: loaded.spec || null, kept: loaded.source === 'previous', declareWhy: declare ? loaded.why : null });
    const out = await d.runModel(def, taskText, { context: { ...context, projectDir: wsPath, testCommand }, model, signal, onEvent, describe, execute });
    if (signal?.aborted) { await discard(); return noVerdict('The check was stopped.', { answer: out?.text || '' }, { hint: false }); }
    // The Tester's model refused (its safety filter) before every requirement had a check: the
    // rows without one would read as untested, a NOT DONE the work did not earn, and its hint would
    // send the agent to "fix" them. 2026-12-20, nc002: Claude refused while the Tester probed an
    // F8 recursive delete in a temp folder; 0 of 12 rows had a check and the hint said "13 of 16
    // did not pass". No verdict instead: the caller can run the check again.
    const unchecked = ledger.rows.filter(r => !last?.checks.some(c => c.row === r.id));
    if (out?.finish === 'content_filter' && (!last || unchecked.length)) {
      await discard();
      return noVerdict(`The Tester's model refused to go on (its safety filter stopped the answer) before ${last ? `${unchecked.map(r => r.id).join(', ')} had a check` : 'any check was run'}. Nothing was judged: run the check again.`, { answer: out?.text || '', run: { rounds: out.rounds, ended: out.ended, toolCalls: out.toolUses?.length || 0, finish: out.finish } });
    }

    // The tests changed after the last call (or the run was cut short mid-edit): one more round.
    const toolCtx = { ...context, agent: TESTER_NAME };
    if (last && (await git('status', '--porcelain')).stdout.trim()) await runRound(last, toolCtx, { preApproved: approved });

    // passes-before (decision 2): the last checks on the commit before the change, with the Tester's files.
    if (last) {
      const tmp = mkdtempSync(join(tmpdir(), 'tester-before-'));
      const wt = join(tmp, 'w');
      const add = await git('worktree', 'add', '--detach', wt, base);
      if (add.ok) {
        try {
          const files = Object.keys(ledger.rounds.at(-1)?.files || {});
          for (const f of files) { mkdirSync(dirname(join(wt, f)), { recursive: true }); copyFileSync(join(wsPath, f), join(wt, f)); }
          const opts = { folder: wt, context: toolCtx, timeLimitSec, runId, preApproved: approved };
          const setupOut = last.setup ? (await d.runChecks([{ row: 'setup', command: last.setup }], opts))[0] : null;
          ledger = { ...ledger, before: setupOut && setupOut.status !== 'pass' && setupOut.status !== 'flaky' ? [] : await d.runChecks(last.checks, opts) };
        } finally {
          await git('worktree', 'remove', '--force', wt);
        }
      }
      rmSync(tmp, { recursive: true, force: true });
    }

    // The previous check's failures, run again as they were (decision 9): their commands with the Tester's files.
    if (previous.checks.length) ledger = { ...ledger, earlier: await runEarlier(previous, git, d.runChecks, { from: wsPath, context: toolCtx, timeLimitSec, runId, preApproved: approved }) };

    let v = verdictOf(ledger);
    const diffs = {};
    for (const r of v.rows) {
      if (r.status !== 'changed-after-fail' || !r.changed?.fromCommit || !r.changed.files?.length) continue;
      const df = await git('diff', r.changed.fromCommit, r.changed.toCommit, '--', ...r.changed.files);
      if (df.ok) diffs[r.id] = df.stdout;
    }
    // A change to shell option lines only (`set -e`) is not a changed expectation: the rows are
    // judged again with that known (ledger.js finalRow: the pass stands when the test can still fail).
    const optionsOnly = Object.keys(diffs).filter(id => optionChangeOnly(diffs[id]));
    if (optionsOnly.length) {
      ledger = { ...ledger, optionsOnly };
      v = verdictOf(ledger);
      for (const id of optionsOnly) if (v.rows.find(r => r.id === id)?.status === 'pass') delete diffs[id];
    }

    // On DONE: the files earlier checks of this work left in the project (a fixer merged their
    // branches, as the hint says) — the closer decides on them with the new ones.
    const earlierFiles = v.verdict === 'done' ? await earlierTesterFiles(d.git, folder, { owner, extra: open && open.owner !== owner ? withBranch(open, folder)?.branch : null }) : null;

    closed = true;
    const brought = await d.close({ folder, workspace: ws, ok: true, leftovers: true, agentName: TESTER_NAME, reportOnly: true }).catch(err => ({ error: err?.message || String(err) }));
    const branch = brought?.keptBranch || null;
    const files = brought?.files || [];
    // The readings the spec took of the user's own words (rows.js specReadings()): questions for the
    // user whatever the model said — read from the spec by code.
    if (loaded.spec) {
      let specText = '';
      try { specText = readFileSync(join(folder, loaded.spec), 'utf-8'); } catch { /* no spec text: no readings */ }
      const asked = unclear.join('\n').toLowerCase();
      for (const r of specReadings(specText, `${said || ''}\n${request}`)) if (!asked.includes(r.quote.toLowerCase())) unclear.push(readingQuestion(r, loaded.spec));
    }
    const result = checkResult(v, { owner, branch, unclear, diffs, spec: loaded.spec || null, rowsWhy: declare ? loaded.why : null, request });
    // Still failing earlier checks are carried on, so the project's next check runs them again too.
    const stillFailing = (ledger.earlier || []).filter(o => o.status !== 'pass' && o.status !== 'flaky' && !o.broken).map(o => ({ row: o.row, command: o.command }));
    d.store.save(folder, owner, {
      at: new Date().toISOString(), verdict: v.verdict, ledger, request, project, branch, hint: result.hint || null,
      ...(said ? { userMessage: said } : {}),
      ...(stillFailing.length ? { carried: { checks: stillFailing, files: previous.files } } : {}),
    });
    return {
      check: result,
      markdown: reportMarkdown(v),
      closerTask: v.verdict === 'done' ? closerTask(v, { branch, files, spec: loaded.spec || null, earlier: earlierFiles && { branches: earlierFiles.branches, files: earlierFiles.files.filter(f => !files.includes(f)) } }) : null,
      branch, files, answer: out?.text || '',
      run: out ? { rounds: out.rounds, ended: out.ended, toolCalls: out.toolUses?.length || 0, ...(out.error ? { error: out.error } : {}) } : null,
      ledger,
    };
  } catch (err) {
    await discard();
    return noVerdict(`The check failed: ${err?.message || err}.`);
  }
}
