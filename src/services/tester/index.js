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
import { mkdtempSync, mkdirSync, copyFileSync, rmSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { runAgent } from '../agentLoop.js';
import { describeTools, executeTool } from '../../tools/index.js';
import { resolveProvider, enabledProviderIds, closeWorkspace } from '../../workspaces/index.js';
import { loadRows, declaredRows } from './rows.js';
import { newLedger, addRound, finalRows, verdictOf } from './ledger.js';
import { runChecks as runChecksDefault, DEFAULT_TIME_LIMIT_SEC } from './runChecks.js';
import { blindPolicy, blindExecute, readChangeSets, preexistingChanges } from './blind.js';
import { checkResult, reportMarkdown, closerTask } from './hint.js';
import { testerPrompt, testerTask, testerToolDefs, DECLARE_TOOL, CHECKS_TOOL } from './prompt.js';
import { createStore } from './store.js';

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
export function testerWorkspaceId(owner) {
  const slug = String(owner || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  return slug ? `tester-${slug}` : 'tester';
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
export function previousFailures(record) {
  if (!record?.ledger || record.verdict !== 'not-done') return { ids: null, checks: [], files: {} };
  const bad = finalRows(record.ledger).filter(r => !r.earlier && r.status !== 'pass' && r.command);
  return { ids: bad.map(r => r.id), checks: bad.map(r => ({ row: r.id, command: r.command })), files: record.ledger.rounds?.at(-1)?.files || {} };
}

/**
 * Run the previous check's failures again *as they were* (decision 9): the commands, and the Tester's
 * files they ran with — put back from git over whatever the project now has at those paths, in a
 * temporary checkout of the Tester's workspace. Live check 2026-12-18: the fixer did not merge the
 * Tester's branch but wrote its own test file under the Tester's name, and the earlier row ran the
 * fixer's test and passed. A file that cannot be put back leaves its checks not run (untested).
 */
async function runEarlier(previous, git, runChecks, opts) {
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
      return await runChecks(previous.checks, { ...opts, folder: wt });
    } finally {
      await git('worktree', 'remove', '--force', wt);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** The checks a tester_checks call gives, validated against the rows. → { checks, setup, unclear } | { error }. Pure. */
export function parseChecks(args = {}, rows) {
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
export async function check({ task, folder, base, owner = null, testCommand = '', model, settings = {}, context = {}, signal, onEvent, deps = {} }) {
  const d = { runModel: runAgent, describe: describeTools, execTool: executeTool, prepare: prepareWorkspace, close: closeWorkspace, git: gitRun, store: createStore(), runChecks: runChecksDefault, ...deps };
  const timeLimitSec = settings.timeLimitSec ?? DEFAULT_TIME_LIMIT_SEC;
  const runId = context.runId ?? null;
  const noVerdict = (why, extra = {}) => {
    const v = { verdict: 'no-verdict', why, rows: [] };
    return { check: checkResult(v), markdown: reportMarkdown(v), closerTask: null, branch: null, files: [], answer: '', run: null, ledger: null, ...extra };
  };
  if (!base) return noVerdict('The commit the work started from is not known, so the change cannot be told apart (is the project a git repository?).');

  // The Tester's workspace is made from the project's last commit: work not committed would be
  // missing from it and judged absent. Files git ignores do not count.
  const st = await d.git(folder, ['status', '--porcelain']);
  if (!st.ok) return noVerdict(`The project is not a git repository (${st.stderr.trim().split('\n').pop()}), so the change cannot be told apart.`);
  const dirty = st.stdout.split('\n').filter(Boolean).map(l => l.slice(3));
  if (dirty.length) return noVerdict(`The project has changes that are not committed (${dirty.slice(0, 5).join(', ')}${dirty.length > 5 ? ', …' : ''}). The Tester checks the committed work: commit them${owner ? ` (or let ${owner} commit its work)` : ''}, or add build output to .gitignore.`);

  const loaded = loadRows({ task, folder });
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
    const previous = previousFailures(d.store.load(folder, owner));
    let ledger = newLedger(loaded.rows || [], { previousFailed: previous.ids });
    let rowsFixed = loaded.source === 'spec';
    let last = null;              // { checks, setup }: the latest call's
    let unclear = [];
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
        if (rowsFixed) return JSON.stringify({ error: loaded.source === 'spec' ? `The requirements come from ${loaded.spec}: ${ledger.rows.map(r => r.id).join(', ')}.` : 'The requirements are already declared and cannot change now.' });
        const dr = declaredRows(args.requirements);
        if (dr.error) return JSON.stringify({ error: dr.error });
        ledger = newLedger(dr.rows, { previousFailed: previous.ids });
        return JSON.stringify({ declared: dr.rows.map(r => `${r.id} — ${r.title}`) });
      }
      if (!ledger.rows.length) return JSON.stringify({ error: `Declare the requirements first with ${DECLARE_TOOL}.` });
      const p = parseChecks(args, ledger.rows);
      if (p.error) return JSON.stringify({ error: p.error });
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

    const declare = loaded.source !== 'spec';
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
    const taskText = testerTask({ task, owner, rows: loaded.source === 'spec' ? loaded.rows : null, spec: loaded.spec || null, declareWhy: declare ? loaded.why : null });
    const out = await d.runModel(def, taskText, { context: { ...context, projectDir: wsPath, testCommand }, model, signal, onEvent, describe, execute });
    if (signal?.aborted) { await discard(); return noVerdict('The check was stopped.', { answer: out?.text || '' }); }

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
    if (previous.checks.length) ledger = { ...ledger, earlier: await runEarlier(previous, git, d.runChecks, { context: toolCtx, timeLimitSec, runId, preApproved: approved }) };

    const v = verdictOf(ledger);
    const diffs = {};
    for (const r of v.rows) {
      if (r.status !== 'changed-after-fail' || !r.changed?.fromCommit || !r.changed.files?.length) continue;
      const df = await git('diff', r.changed.fromCommit, r.changed.toCommit, '--', ...r.changed.files);
      if (df.ok) diffs[r.id] = df.stdout;
    }

    closed = true;
    const brought = await d.close({ folder, workspace: ws, ok: true, leftovers: true, agentName: TESTER_NAME, reportOnly: true }).catch(err => ({ error: err?.message || String(err) }));
    const branch = brought?.keptBranch || null;
    const files = brought?.files || [];
    const result = checkResult(v, { owner, branch, unclear, diffs, spec: loaded.spec || null, rowsWhy: declare ? loaded.why : null });
    d.store.save(folder, owner, { at: new Date().toISOString(), verdict: v.verdict, ledger });
    return {
      check: result,
      markdown: reportMarkdown(v),
      closerTask: v.verdict === 'done' ? closerTask(v, { branch, files, spec: loaded.spec || null }) : null,
      branch, files, answer: out?.text || '',
      run: out ? { rounds: out.rounds, ended: out.ended, toolCalls: out.toolUses?.length || 0, ...(out.error ? { error: out.error } : {}) } : null,
      ledger,
    };
  } catch (err) {
    await discard();
    return noVerdict(`The check failed: ${err?.message || err}.`);
  }
}
