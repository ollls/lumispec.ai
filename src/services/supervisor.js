/**
 * The Supervisor window (agreed 2026-12-14; docs/dev/AGENTS_IMPROVING.md, "The Supervisor
 * window"): what the user did all through the runb01 run — ask "what's new?" and get the chat's and
 * its agents' actions read from the logs and commented on — as a feature of the app.
 *
 * - One click, one fixed request: "what's new between <from> and <to>?". <from> is where the last
 *   click ended (with none: when the conversation began), <to> is now. The model sees no earlier
 *   answer: no context, no chat. The window keeps every answer for the user to scroll.
 * - The Supervisor is an app agent (APP_AGENT_KINDS.supervisor): its prompt — how to look and how
 *   to answer — is the user's to change in the Agents panel; it starts with NO model (a cloud model
 *   receives what it reads, so that choice is the user's). It investigates with source_run (for an
 *   agent: agent_source_run, with the agent guards), run without asking; every command it runs is
 *   shown in the window. Not a sandbox: a read-only run tool is a TODO.
 * - The TASK (code) carries the facts: the period, where the logs, the API and the project are, the
 *   messages and the agent runs of the period. An edited prompt cannot lose them.
 * - History: data/supervisor/<conversation>.json — never part of the conversation, its prompts or
 *   the KV cache.
 * Everything here is pure but the store (loadHistory / addEntry).
 */
import { readFileSync, existsSync, mkdirSync, writeFileSync, renameSync } from 'fs';
import { join, resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const APP_DIR = resolve(__dirname, '../..');
export const SUPERVISOR_DIR = join(APP_DIR, 'data', 'supervisor');

export const MAX_ENTRIES = 200;          // answers kept per conversation (oldest dropped)
export const OUTPUT_CHARS = 3000;        // of each command's output kept with an answer
export const MESSAGE_CHARS = 300;        // of each chat message quoted in the task
export const MAX_MESSAGES = 30;          // chat messages listed in the task (the latest)
export const MAX_RUNS = 40;              // agent runs listed in the task (the latest)

export const SUPERVISOR_DEFAULTS = Object.freeze({
  name: 'Supervisor',
  description: 'Reports what the chat and its agents did since the last look, for the Supervisor window\'s "What\'s new".',
  useWhen: '',
  notFor: '',
  model: '',                 // none until the user picks one (APP_AGENT_KINDS.supervisor.pickModel)
  tools: ['source_run'],
  maxRounds: 20,
  resultChars: 16000,
  tellLimits: true,
  think: false,
  enabled: false,
  prompt: `## Role
You watch a Lumispec conversation for its user: the chat and the agents it called. Each time the user clicks "What's new" you get a period of time. You find out what happened in it — from the run records, the logs and the project — and report what was done, what went well and what looks wrong.

## How to work
- Start from the facts in the task: the messages and agent runs of the period. Then look closer with source_run.
- Read only: grep, tail, head, sed -n, awk, jq, cat, ls, wc, git log / show / diff / status / branch / worktree list, and curl -s to the app's API (GET only). Never change a file, a branch or a process: you report, the user decides.
- Where things are (every time in the logs is UTC):
  - An agent run's record: curl -s <API>/agents/runs/<runId> — its task exactly as it was sent (the brief), each round, each tool call with its arguments and the start of its result, and how it ended. The runs of the conversation: <API>/agents/runs?conversation=<id>.
  - A brief comes from the run record, never from the tool log: the tool log writes an "agent" call when it ENDS, so its order misleads.
  - <logs>/tools_<day>.log — every tool call, its arguments and its result. The header line of an entry is "[time] tool:action · conversation=… agent="…" run=…". Find entries with grep -n on the header, then read around them with sed -n.
  - <logs>/routes_<day>.jsonl — one line per model round: "run" is the conversation id, "loop" chat or agent, "step" the agent, "round", "edge" (end = it answered), ctx.prompt (tokens).
  - <logs>/agent-runs_<day>.jsonl — every finished run, one line each.
  - git in the project: commits, branches (agent/<name>-N = an agent's workspace; report/<name>-<time> = files kept out of the project), git worktree list.
  - The chat's messages: curl -s <API>/conversations/<id>.
  - When no agent ran: <data>/plugins.json ("agents": agentsOnly — must the chat hand work to agents?), the project's .lumispec/agents (its agents).
- Stay in the period, but read a run's task even when the run began before it.
- Ask for several things in one round when they do not depend on each other.
- Every claim names its evidence: the time, the agent, the run id, the commit, the test line. Mark a guess as a guess. What the logs do not show is "not in this period" — never fill it in from memory or from what usually happens.
- Worth flagging: an agent near its round limit, or repeating itself; a retry brief that repeats the failed one, or states a guess as a fact; tests weakened (sleeps added, lines deleted, checks loosened); a hang or a time-out; a refused command, and what the agent did next; debug output or binaries committed; work left on a branch; a chat that stopped without calling the agents it planned.

## What to return
Markdown, in this order, starting with the first heading — no preamble:
1. **Now** — one or two lines: what runs and how far it is (agent, round), or that nothing runs.
2. **What happened** — in time order, one line each: time (HH:MM UTC), who, what, the outcome.
3. **Going well** — short.
4. **Worth a look** — each problem with its evidence and what it may lead to; "Nothing" when there is nothing.
5. **Evidence** — the run ids, commits and log lines you relied on.`,
});

/** A conversation id that may name a file: letters, digits, - and _. */
export const validConversationId = (id) => /^[A-Za-z0-9_-]{1,100}$/.test(String(id ?? ''));

const fileOf = (id, dir) => join(dir, `${id}.json`);
const iso = (t) => new Date(t).toISOString();
const hm = (t) => iso(t).slice(11, 19);
const clip = (s, n) => {
  const str = String(s ?? '');
  return str.length > n ? `${str.slice(0, n)}… [${str.length} chars]` : str;
};
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** The days (YYYY-MM-DD, UTC) a period covers — the log files to read. Pure. */
export function daysOf(from, to) {
  const days = [];
  const end = iso(to).slice(0, 10);
  for (let d = new Date(`${iso(from).slice(0, 10)}T00:00:00Z`); days.length < 31; d = new Date(d.getTime() + 86400000)) {
    const day = d.toISOString().slice(0, 10);
    days.push(day);
    if (day >= end) break;
  }
  return days;
}

/**
 * The period one click covers: from where the last answer ended, else from when the conversation
 * began (its first message, else its createdAt), to now. Pure.
 * → { from, to, first }
 */
export function periodFor(history, conversation, now = new Date()) {
  const to = iso(now);
  // After Clear the answers are gone but where the last one ended is kept (lastTo).
  const lastTo = history?.entries?.at(-1)?.to || history?.lastTo;
  if (lastTo) return { from: lastTo, to, first: false };
  const firstMsg = (conversation?.messages || []).map(m => m.sentAt).filter(Boolean).sort()[0];
  const from = firstMsg || conversation?.createdAt || to;
  return { from: iso(from) <= to ? iso(from) : to, to, first: true };
}

/** The chat's messages sent in [from, to], the latest MAX_MESSAGES. Pure. */
export function messagesIn(conversation, from, to) {
  return (conversation?.messages || [])
    .filter(m => m.sentAt && m.sentAt >= from && m.sentAt <= to && (m.role === 'user' || m.role === 'assistant'))
    .slice(-MAX_MESSAGES);
}

/**
 * The agent runs that touch [from, to]: started in it, finished in it, or still running. `runs`:
 * run summaries (agentRuns findRuns/listRuns). The latest MAX_RUNS, oldest first. Pure.
 */
export function runsIn(runs, from, to) {
  const endOf = (r) => (r.status === 'running' ? null : r.durationMs != null ? iso(Date.parse(r.startedAt) + r.durationMs) : r.startedAt);
  return (runs || [])
    .filter(r => r.startedAt && r.startedAt <= to && (r.status === 'running' || (endOf(r) || '') >= from))
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
    .slice(-MAX_RUNS)
    .map(r => ({ ...r, endedAt: endOf(r) }));
}

function runLine(r, byId) {
  const parent = r.parentRunId ? byId.get(r.parentRunId) : null;
  const role = r.stage ? ` (${r.stage} ${r.stageOf || 'an agent'})` : parent ? ` (for ${parent.agent}, ${parent.id})` : r.parentRunId ? ` (for run ${r.parentRunId})` : '';
  const state = r.status === 'running'
    ? `running since ${hm(r.startedAt)}, at round ${r.rounds ?? 0}, ${r.toolCalls ?? 0} tool calls`
    : `${r.status} at ${hm(r.endedAt)} after ${r.rounds ?? 0} rounds, ${r.toolCalls ?? 0} tool calls${r.failedCalls ? ` (${r.failedCalls} failed)` : ''}; ended: ${r.ended || 'unknown'}${r.error ? ` — ${clip(oneLine(r.error), 200)}` : ''}`;
  const ws = r.workspace?.name ? `; workspace ${r.workspace.name}` : '';
  const brought = r.brought ? `; ${r.brought.reportOnly ? `report only${r.brought.keptBranch ? `, kept on ${r.brought.keptBranch}` : ''}` : r.brought.applied ? `${r.brought.files} file(s) came into the project` : 'nothing came into the project'}` : '';
  return `- ${r.id} ${r.agent}${role} — started ${hm(r.startedAt)}, ${state}${ws}${brought}`;
}

/**
 * The request one click sends: the question, the period, where to look, and the period's facts.
 * Times are UTC, as in the logs. Pure.
 */
export function supervisorTask({ conversation, from, to, first = false, runs = [], apiBase, logDir, dataDir, project }) {
  const id = conversation?.id || '';
  const msgs = messagesIn(conversation, from, to);
  const inPeriod = runsIn(runs, from, to);
  const byId = new Map(runs.map(r => [r.id, r]));
  const days = daysOf(from, to);
  const msgLines = msgs.length
    ? msgs.map(m => `- ${hm(m.sentAt)} ${m.role === 'user' ? 'user' : 'chat'}: ${JSON.stringify(clip(oneLine(m.content), MESSAGE_CHARS))}`).join('\n')
    : '- none';
  const runLines = inPeriod.length ? inPeriod.map(r => runLine(r, byId)).join('\n') : '- none: no agent ran in this period';
  return `What's new in this conversation between ${from} and ${to} (UTC)? Look in the run records, the logs and the project, and report.

## The conversation
- Id: ${id}${conversation?.title ? ` — "${oneLine(conversation.title)}"` : ''}
- ${first ? 'This is the first look at it: the period starts when the conversation began.' : 'The last look ended where this period starts.'}

## Where to look
- The app's API: ${apiBase} (GET only; replace <API> in your instructions with it)
- Start here — the conversation's agent runs as one timeline (each brief, test, commit, refusal and ending, in order; times UTC, each marked Z, with a "── date (UTC) ──" line where a day starts): curl -s '${apiBase}/agents/timeline?conversation=${id}' | jq -r .text — then pick the lines of this period
- Logs: ${logDir} — for this period: ${days.map(d => `tools_${d}.log, routes_${d}.jsonl, agent-runs_${d}.jsonl`).join('; ')}
- App data: ${dataDir}
- Project: ${project ? `${project} (its agents: ${join(project, '.lumispec', 'agents')})` : 'no project folder is set'}

## The chat's messages in the period
${msgLines}

## Agent runs in the period (from the run records, times UTC)
${runLines}`;
}

/**
 * The commands of one run and their outputs, from runAgent's events (tool_start / tool_use), for
 * the window and the history. → [{ call, command, exitCode, timedOut, denied, error, output }]. Pure.
 */
export function commandOf(event) {
  return String(event?.args?.command ?? (event?.args ? JSON.stringify(event.args) : ''));
}
export function outputOf(result) {
  let r;
  try { r = JSON.parse(result); } catch { return { output: clip(result, OUTPUT_CHARS) }; }
  if (r?.error) return { error: clip(String(r.error), OUTPUT_CHARS) };
  if (r?.denied) return { denied: true, output: clip(String(r.message || 'Refused.'), OUTPUT_CHARS) };
  const out = [r?.stdout, r?.stderr ? `[stderr]\n${r.stderr}` : ''].filter(Boolean).join('\n');
  return {
    exitCode: typeof r?.exitCode === 'number' ? r.exitCode : null,
    ...(r?.timedOut ? { timedOut: true } : {}),
    output: clip(out, OUTPUT_CHARS),
  };
}

// ── Store ───────────────────────────────────────────

/** A conversation's history → { conversationId, title, entries: [] }. */
export function loadHistory(id, dir = SUPERVISOR_DIR) {
  if (!validConversationId(id)) throw new Error(`Not a conversation id: "${id}".`);
  const file = fileOf(id, dir);
  if (!existsSync(file)) return { conversationId: id, title: '', entries: [] };
  try {
    const h = JSON.parse(readFileSync(file, 'utf-8'));
    return { conversationId: id, title: h.title || '', entries: Array.isArray(h.entries) ? h.entries : [], ...(h.lastTo ? { lastTo: h.lastTo } : {}) };
  } catch {
    return { conversationId: id, title: '', entries: [] };
  }
}

function saveHistory(id, h, dir) {
  mkdirSync(dir, { recursive: true });
  const file = fileOf(id, dir);
  writeFileSync(`${file}.tmp`, JSON.stringify(h, null, 1), 'utf-8');
  renameSync(`${file}.tmp`, file);
  return h;
}

/**
 * Clear: the answers removed, where the last one ended kept (lastTo), so the next look starts there
 * and not again at the conversation's start. → the history. Nothing saved yet: nothing to clear.
 */
export function clearHistory(id, dir = SUPERVISOR_DIR) {
  const h = loadHistory(id, dir);
  if (!h.entries.length) return h;
  return saveHistory(id, { conversationId: id, title: h.title, entries: [], lastTo: h.entries.at(-1).to || h.lastTo }, dir);
}

/** Add one answer to a conversation's history (the oldest dropped past MAX_ENTRIES). → the history. */
export function addEntry(id, entry, { title = '', dir = SUPERVISOR_DIR } = {}) {
  const h = loadHistory(id, dir);
  h.entries.push(entry);
  if (h.entries.length > MAX_ENTRIES) h.entries = h.entries.slice(-MAX_ENTRIES);
  if (title) h.title = title;
  return saveHistory(id, h, dir);
}
