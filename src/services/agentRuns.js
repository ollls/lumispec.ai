/**
 * Agents, step 5b (docs/dev/AGENTS_DESIGN.md): every agent run is observable while it runs and traceable after.
 *
 * - A run record per `agent` call: id, conversation, agent, model, task, start, status, and the
 *   events runAgent() emits — round_start (prompt tokens, server load), first_token (the wait:
 *   queued for a slot or reading the prompt), round_end (ms, tokens, tok/s, cache), tool_start,
 *   tool_use (ms, outcome, the result clipped), status (wind-down), end.
 * - Live: subscribe() — GET /api/agents/events streams it to the page (public/js/agent-runs.js),
 *   which draws the run in the chat bubble while it works. This is the agents' own channel: the
 *   chat loop and the pipeline are not changed, and agents inside pipeline steps show the same way.
 * - Kept: in memory the running runs and the last KEEP_FINISHED finished ones (GET /api/agents/runs,
 *   /runs/:id); every finished run is also one line in logs/agent-runs_YYYY-MM-DD.jsonl, so it
 *   survives a restart. The `agent` tool's result carries the runId, tying the answer to its run.
 */
import { parse } from './runTimeline.js';
import { EventEmitter } from 'events';
import { appendFile, mkdir, readFile, stat } from 'fs/promises';
import { randomBytes } from 'crypto';
import { resolve, dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const RUN_LOG_DIR = resolve(__dirname, '../../logs');

export const KEEP_FINISHED = 50;
/** What stays of a dropped tool result: its leading fields and the output's first line, ~300 chars. Pure. */
export function briefOf(result) {
  const r = parse(result);
  if (!r) return undefined;
  const firstLine = String(r.stdout ?? '').split('\n').find(l => l.trim()) || '';
  const out = {};
  for (const k of ['command', 'exitCode', 'passed', 'timedOut']) if (r[k] !== undefined) out[k] = typeof r[k] === 'string' ? r[k].slice(0, 200) : r[k];
  if (r.error) out.error = String(r.error).slice(0, 200);
  if (firstLine) out.head = firstLine.slice(0, 160);
  return Object.keys(out).length ? out : undefined;
}

export const MAX_EVENTS = 300;          // per run; past it the oldest tool results are dropped first
export const RESULT_CHARS = 4000;       // of each tool result kept on the run
export const ARG_CHARS = 500;           // of each argument value
export const TASK_CHARS = 4000;

const runs = new Map();                 // runId → run (insertion order = start order)
const bus = new EventEmitter();
bus.setMaxListeners(200);

const clip = (s, n) => {
  const str = typeof s === 'string' ? s : JSON.stringify(s ?? null);
  return str.length > n ? `${str.slice(0, n)}… [${str.length} chars]` : str;
};
const clipArgs = (args) => Object.fromEntries(Object.entries(args || {}).map(([k, v]) => [k, typeof v === 'string' ? clip(v, ARG_CHARS) : v]));

/** ok / failed / denied / fallback from a tool result string. Pure. */
export function outcomeOf(result) {
  try {
    const r = JSON.parse(result);
    if (r?.error) return { outcome: 'failed', detail: clip(String(r.error), 300) };
    if (r?.denied) return { outcome: 'denied' };
    if (r?.fallback) return { outcome: 'fallback', detail: clip(String(r.fallback), 200) };
  } catch {}
  return { outcome: 'ok' };
}

/** A run as the page and the log see it (the events included). */
export function publicRun(run) {
  const { _t0, ...rest } = run;
  return { ...rest, elapsedMs: run.status === 'running' ? Date.now() - _t0 : run.durationMs };
}

function publish(run, event) {
  bus.emit('event', { runId: run.id, conversationId: run.conversationId, agent: run.agent, parentRunId: run.parentRunId ?? null, stage: run.stage ?? null, stageOf: run.stageOf ?? null, event });
}

/** Start a run. `model`: the client that will answer ({ kind, backendLabel, model }). */
/** A run id, for a run whose Before must point at it before it starts. */
export function newRunId(now = Date.now()) {
  return `run-${now.toString(36)}-${randomBytes(3).toString('hex')}`;
}

/** Start a run. `id`: one reserved with newRunId(), else a new one. */
export function startRun({ id = null, conversationId = null, agent, model = null, task = '', parentRunId = null, workspace = null, stage = null, stageOf = null }, now = Date.now()) {
  const run = {
    id: id || newRunId(now),
    conversationId,
    agent,
    parentRunId,          // a team member's run: the run of the coordinator that called it; a Before / After: the main agent's run
    stage,                // 'before' | 'after' when it ran as another agent's Before or After, else null
    stageOf,              // that agent's name (a Before starts before that agent's own run exists)
    workspace,            // { provider, name, path, label } when the run had a workspace of its own
    model: model ? { kind: model.kind ?? null, label: model.backendLabel ?? model.kind ?? null, name: model.model ?? null } : null,
    task: clip(String(task), TASK_CHARS),
    startedAt: new Date(now).toISOString(),
    status: 'running',
    rounds: 0,
    toolCalls: 0,
    failedCalls: 0,
    events: [],
    _t0: now,
  };
  runs.set(run.id, run);
  const event = { type: 'start', t: 0, task: run.task, model: run.model, ...(workspace ? { workspace } : {}) };
  run.events.push(event);
  publish(run, event);
  return run;
}

/** Add one of runAgent()'s events (reasoning tokens are not recorded: round_end counts them). */
export function recordEvent(run, e, now = Date.now()) {
  if (!run || !e || e.type === 'reasoning') return;
  const event = { ...e, t: now - run._t0 };
  if (event.args) event.args = clipArgs(event.args);
  if (e.type === 'tool_use') {
    Object.assign(event, outcomeOf(e.result));
    event.resultChars = typeof e.result === 'string' ? e.result.length : 0;
    event.result = clip(e.result, RESULT_CHARS);
    run.toolCalls++;
    if (event.outcome === 'failed') run.failedCalls++;
    // source_test found nothing to run in its folder: the turn's summary tells the user where to set one.
    if (e.name === 'source_test' && typeof e.result === 'string' && e.result.includes('"noTestCommand":true')) {
      try { run.noTestCommand = JSON.parse(e.result).folder || true; } catch { run.noTestCommand = true; }
    }
  }
  if (e.type === 'round_end') run.rounds = Math.max(run.rounds, (e.round ?? 0) + 1);
  run.events.push(event);
  if (run.events.length > MAX_EVENTS) {
    const i = run.events.findIndex(x => x.type === 'tool_use' && x.result);
    // The facts stay (2026-12-15): command, exit code, passed, timed out, error, the output's first
    // line — a test's verdict and a commit's "[branch sha] message". A long run passes 300 events and
    // then drops one result per event, so an 80-round run ended with every result gone and the run
    // timeline could not tell a passing test from a failing one.
    if (i >= 0) run.events[i] = { ...run.events[i], result: undefined, dropped: true, brief: briefOf(run.events[i].result) };
    else {
      // No result left to drop: remove the oldest timing event (round start/end, first token…),
      // keeping tool calls and status lines — the run's milestones — as long as there are others.
      const k = run.events.findIndex((x, n) => n > 0 && x.type !== 'tool_use' && x.type !== 'status');
      run.events.splice(k > 0 ? k : 1, 1);
    }
  }
  // The page gets a light copy: no result text, it shows outcomes.
  const { result, ...light } = event;
  publish(run, light);
}

/** Finish a run with runAgent()'s result; write it to the day's log. */
export async function finishRun(run, out = {}, { now = Date.now(), logDir = RUN_LOG_DIR } = {}) {
  if (!run || run.status !== 'running') return run;
  run.status = out.ended === 'aborted' ? 'stopped' : (out.text || !out.error ? 'done' : 'failed');   // an After may finish with nothing to add
  if (!out.text && !out.error && out.ended !== 'aborted') run.noAnswer = true;
  run.ended = out.ended ?? null;
  run.durationMs = now - run._t0;
  run.answerChars = (out.text || '').length;
  run.answer = clip(out.text || '', RESULT_CHARS);
  if (out.truncated) run.truncated = true;
  if (out.error) run.error = out.error;
  if (out.missing?.length) run.toolsUnavailable = out.missing;
  if (out.promptTokens) run.promptTokens = out.promptTokens;
  if (out.contextLimit) run.contextLimit = out.contextLimit;
  const event = { type: 'end', t: run.durationMs, status: run.status, ended: run.ended, error: run.error ?? null, rounds: run.rounds, toolCalls: run.toolCalls, failedCalls: run.failedCalls };
  run.events.push(event);
  publish(run, event);
  prune();
  try {
    await mkdir(logDir, { recursive: true });
    await appendFile(join(logDir, `agent-runs_${run.startedAt.slice(0, 10)}.jsonl`), JSON.stringify(publicRun(run)) + '\n', 'utf-8');
  } catch (err) {
    console.warn(`[agentRuns] log write failed: ${err.message}`);
  }
  return run;
}

function prune() {
  const finished = [...runs.values()].filter(r => r.status !== 'running');
  for (const r of finished.slice(0, Math.max(0, finished.length - KEEP_FINISHED))) runs.delete(r.id);
}

export function getRun(id) {
  const r = runs.get(id);
  return r ? publicRun(r) : null;
}

/** Newest first, without events. `running: true` → only those still running. */
export function listRuns({ conversationId, running = false, limit = KEEP_FINISHED } = {}) {
  return [...runs.values()].reverse()
    .filter(r => (!conversationId || r.conversationId === conversationId) && (!running || r.status === 'running'))
    .slice(0, limit)
    .map(r => { const { events, answer, ...rest } = publicRun(r); return { ...rest, events: running ? events.map(({ result, ...e }) => e) : undefined }; });
}

/** The UTC day a run started, read from its id (newRunId: base-36 milliseconds); null if not one. */
export function dateOfRunId(id) {
  const m = /^run-([0-9a-z]+)-/.exec(String(id || ''));
  const ms = m ? parseInt(m[1], 36) : NaN;
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString().slice(0, 10) : null;
}

// One day's run log, parsed, kept while the file is unchanged (the chat reads it on each redraw).
const logCache = new Map();
async function loggedRuns(day, logDir) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return [];
  const file = join(logDir, `agent-runs_${day}.jsonl`);
  let mtimeMs;
  try { ({ mtimeMs } = await stat(file)); } catch { return []; }
  const hit = logCache.get(file);
  if (hit && hit.mtimeMs === mtimeMs) return hit.runs;
  const out = [];
  for (const line of (await readFile(file, 'utf-8')).split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch {}
  }
  logCache.set(file, { mtimeMs, runs: out });
  return out;
}

/**
 * A conversation's runs: those still in memory plus those in the run logs of the given UTC days, so
 * the chat's summary of a turn's agents survives a restart and the memory's 50-run limit. Newest
 * first, without events or answers (memory wins over the log for the same id).
 */
export async function findRuns({ conversationId, days = [] }, { logDir = RUN_LOG_DIR } = {}) {
  const seen = new Map(listRuns({ conversationId, limit: Infinity }).map(r => [r.id, r]));
  for (const day of [...new Set(days)].slice(0, 31)) {
    for (const r of await loggedRuns(day, logDir)) {
      if (r.conversationId !== conversationId || seen.has(r.id)) continue;
      const { events, answer, ...rest } = r;
      seen.set(r.id, rest);
    }
  }
  return [...seen.values()].sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
}

/**
 * A conversation's runs in full — events, task and answer — from memory and the run logs of the
 * given UTC days, oldest first (the run timeline, #20). Memory wins over the log for the same id.
 */
export async function findFullRuns({ conversationId, days = [] }, { logDir = RUN_LOG_DIR } = {}) {
  const seen = new Map([...runs.values()].filter(r => r.conversationId === conversationId).map(r => [r.id, publicRun(r)]));
  for (const day of [...new Set(days)].slice(0, 31)) {
    for (const r of await loggedRuns(day, logDir)) {
      if (r.conversationId === conversationId && !seen.has(r.id)) seen.set(r.id, r);
    }
  }
  return [...seen.values()].sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
}

/** One run with its events: from memory, else from the log of the day its id names. */
export async function findRun(id, { logDir = RUN_LOG_DIR } = {}) {
  const live = getRun(id);
  if (live) return live;
  const day = dateOfRunId(id);
  if (!day) return null;
  return (await loggedRuns(day, logDir)).find(r => r.id === id) || null;
}

/** fn({ runId, conversationId, agent, event }) for every event of every run → unsubscribe(). */
export function subscribe(fn) {
  bus.on('event', fn);
  return () => bus.off('event', fn);
}

/** Tests only. */
export function _resetRunsForTests() { runs.clear(); }
