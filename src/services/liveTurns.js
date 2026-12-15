/**
 * Chat turns in flight, kept apart from the page's connection (#41 in
 * Improving_the_agents_Lumispec.md, 2026-12-15).
 *
 * Before, the page's connection WAS the turn: routes/conversations.js aborted it on
 * res.on('close'), so a reload, a closed tab, a sleeping laptop or a browser crash ended the chat
 * and every agent it had called — builds that run an hour or more stopped halfway. Now:
 * - A turn lives here, from the request that starts it to its last event. A page that goes away
 *   only stops watching; the turn goes on.
 * - Stop is its own request (stopTurn): it aborts the turn and runs its onStop (the chat's
 *   cancelConfirmation, which also ends the agent runs it started).
 * - A page that comes back (or a second tab) attaches: it gets the turn's events so far, the
 *   approvals still waiting, then the live events — the same stream the page that started it reads.
 * - The events are kept compact: consecutive text deltas of one kind are merged (reasoning,
 *   tool_content), a newer tool_status replaces the one before, and past MAX_BUFFER_CHARS the
 *   progress text (reasoning, tool_content, tool_status) is no longer kept — results, the answer,
 *   usage and errors always are.
 * - What waits for the user — an approval, the pipeline's review between tasks — is not kept as an
 *   event (once answered it is stale); attach() sends the ones still waiting (waitFor).
 * - The chat (`kind: 'chat'`) and the task pipeline (`kind: 'tasks'`, routes/taskProcessor.js, since
 *   2026-12-15) both run here; a page reattaching picks its stream reader by the kind.
 * A server restart still ends turns: out of scope. Pure apart from the writes to `res` objects.
 */

export const MAX_BUFFER_CHARS = 4_000_000;
const PROGRESS = ['reasoning', 'tool_content', 'tool_status'];
const MERGED = ['reasoning', 'tool_content'];

const turns = new Map();   // conversationId → turn

const line = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
const kindOf = (obj) => { const keys = Object.keys(obj); return keys.length === 1 ? keys[0] : null; };

function write(res, text) {
  try { if (!res.writableEnded && !res.destroyed) res.write(text); } catch {}
}

/** Start a turn for a conversation. `onStop` runs when it is stopped on purpose. → the turn. */
export function beginTurn(conversationId, { kind = 'chat', onStop = () => {}, now = Date.now() } = {}) {
  const turn = {
    conversationId, kind, startedAt: now, events: [], chars: 0, full: false,
    clients: new Set(), confirms: new Set(), abort: new AbortController(), onStop, done: false,
  };
  turns.set(conversationId, turn);
  return turn;
}

/** The conversation's turn in flight, or null. */
export function turnOf(conversationId) {
  return turns.get(conversationId) || null;
}

/** Is a turn running in this conversation? */
export function isRunning(conversationId) {
  return turns.has(conversationId);
}

/** One event of the turn: kept (compactly) and sent to every page watching it. */
export function sendEvent(turn, obj) {
  if (turn.done) return;
  const kind = kindOf(obj);
  const last = turn.events[turn.events.length - 1];
  const progress = PROGRESS.includes(kind);
  if (!(progress && turn.full)) {
    if (MERGED.includes(kind) && last && kindOf(last) === kind) {
      last[kind] += obj[kind];
      turn.chars += String(obj[kind]).length;
    } else if (kind === 'tool_status' && last && kindOf(last) === kind) {
      turn.chars += String(obj[kind]).length - String(last[kind]).length;
      last[kind] = obj[kind];
    } else {
      const copy = { ...obj };
      turn.events.push(copy);
      turn.chars += JSON.stringify(copy).length;
    }
    if (turn.chars > MAX_BUFFER_CHARS) turn.full = true;
  }
  const text = line(obj);
  for (const res of turn.clients) write(res, text);
}

/**
 * Something the turn waits for the user on — an event such as { confirm_command } or { task_review }:
 * sent live, and to any page that attaches, until `done()` (call it once answered). → done
 */
export function waitFor(turn, event) {
  const entry = { ...event };
  turn.confirms.add(entry);
  const text = line(entry);
  for (const res of turn.clients) write(res, text);
  return () => turn.confirms.delete(entry);
}

/** An approval the turn waits for (waitFor with { confirm_command }). → done */
export function askApproval(turn, payload) {
  return waitFor(turn, { confirm_command: payload });
}

/**
 * A page watches the turn. `replay`: send what happened so far and the approvals waiting first
 * (a page coming back); the page that started the turn has seen nothing yet and needs neither.
 * The page going away only stops it watching.
 */
export function attach(turn, res, { replay = true } = {}) {
  if (replay) {
    for (const e of turn.events) write(res, line(e));
    for (const c of turn.confirms) write(res, line(c));
  }
  turn.clients.add(res);
  res.on?.('close', () => turn.clients.delete(res));
}

/** Stop a conversation's turn on purpose (the Stop button, deleting the conversation). → was one running? */
export function stopTurn(conversationId) {
  const turn = turns.get(conversationId);
  if (!turn || turn.done) return false;
  turn.abort.abort();
  try { turn.onStop(); } catch {}
  return true;
}

/** The turn is over: every page watching gets [DONE] and its stream ends. */
export function endTurn(turn) {
  if (turn.done) return;
  turn.done = true;
  if (turns.get(turn.conversationId) === turn) turns.delete(turn.conversationId);
  for (const res of turn.clients) {
    write(res, 'data: [DONE]\n\n');
    try { res.end(); } catch {}
  }
  turn.clients.clear();
  turn.confirms.clear();
}
