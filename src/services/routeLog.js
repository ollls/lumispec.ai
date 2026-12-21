// Router decision logger — pure observation, no behavior change.
//
// Both tool loops (chat: src/routes/conversations.js, pipeline: src/routes/taskProcessor.js)
// decide the next edge with a short-circuiting if-chain, so only the winning predicate is
// ever observable. This module evaluates ALL predicates and records the full vector next to
// the edge the live code actually took, so we can measure predicate overlap and chat-vs-pipeline
// drift before extracting route(). See GRAPH_EXPLORATION.md.
//
// Gated behind ROUTE_LOG=1. Failures are swallowed — a logger must never break a chat round.

import { appendFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import config from '../config.js';
import { clientFor } from './models/index.js';
import { looksLikeChainQuote } from './chainQuote.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const LOG_DIR = resolve(__dirname, '../../logs');

// Predicates that route somewhere other than the fallthrough. `applet` is excluded — it is a
// modifier on bareJson/malformedTag, not an edge of its own.
const FIRED_KEYS = ['repeatLimit', 'missingChains', 'fabricatedGreeks', 'bareJson', 'malformedTag'];

/**
 * Evaluate every routing predicate against the current round.
 *
 * Mirrors the live conditions verbatim:
 *   toolCalls        conversations.js:408 / taskProcessor.js:466
 *   repeatLimit      conversations.js:363 / taskProcessor.js:437
 *   missingChains    conversations.js:511  (chat only)
 *   fabricatedGreeks conversations.js:525  (chat only, via services/chainQuote.js)
 *   bareJson         conversations.js:541 / taskProcessor.js:494
 *   malformedTag     conversations.js:548 / taskProcessor.js:500
 *
 * The two finance predicates are evaluated in BOTH loops even though only chat acts on them.
 * Records with `loop:"pipeline"`, `missingChains:true`, `edge:"end"` are the drift.
 */
export function evalPredicates({
  content = '',
  toolCallCount = 0,
  callSigs = [],
  sigCounts = {},
  maxRepeats = 3,
  hadChainData = false,
  hadExpiryCall = false,
  toolUseCount = 0,
  financeEnabled = false,
  round = 0,
  maxRounds = 20,
}) {
  const applet = /<applet[\s>]/i.test(content);
  const hasToolCallTag = /<tool_call/i.test(content);

  // Both finance guards share this precondition (conversations.js:509, :521)
  const financeGuardable = financeEnabled && !hadChainData && round < maxRounds - 1;

  // fabricatedGreeks additionally requires that nothing was fetched this turn — an answer grounded
  // in any tool result is not fabrication. See services/chainQuote.js for the detector itself.
  const looksLikeOptionData = !!looksLikeChainQuote(content);

  return {
    toolCalls: toolCallCount,
    repeatLimit: callSigs.some(sig => (sigCounts[sig] || 0) > maxRepeats),
    missingChains: financeGuardable && hadExpiryCall,
    fabricatedGreeks: financeGuardable && toolUseCount === 0 && looksLikeOptionData,
    // Disjoint by construction: a JSON tool call either carries a <tool_call> tag or it does not.
    // Before this split, bareJson matched first and claimed every wrapped-but-unparseable call, so
    // the repair node told the model "not wrapped" about calls that were wrapped (9 of 9 in the
    // Aug 16-23 corpus). The tag test now gates both.
    bareJson: !applet && !hasToolCallTag && /\{"name"\s*:\s*"/.test(content),
    malformedTag: !applet && hasToolCallTag,
    applet,
  };
}

// Every value a record's `fixes` array can hold.
export const OUTPUT_FIXES = {
  // parseToolCalls — the call was not valid as written
  'equals-syntax': '"name"= or "key"= written instead of a colon',
  'python-literals': 'True / False / None in the call JSON',
  'key-normalized': 'tool named under "function"/"tool", or a key missing its opening quote',
  'no-name': 'block parsed as JSON but names no tool (dropped)',
  'repair-quotes': 'value missing its opening quote',
  'repair-newlines': 'raw newline or control character inside a JSON string',
  'repair-extracted': 'JSON unrecoverable; code/content argument cut out by hand',
  'unparseable-block': 'tagged block that no repair could read (dropped)',
  'empty-block': 'empty <tool_call></tool_call>',
  'invoke-syntax': '<invoke>/<parameter> syntax instead of <tool_call> JSON',
  'function-syntax': 'Qwen <function=…>/<parameter=…> syntax when JSON was asked for',
  'json-syntax': '<tool_call> JSON when the <function=…> syntax was asked for',
  'bare-json': 'call written with no <tool_call> tag',
  'bare-json-unclosed': 'untagged call cut off before its closing braces',
  'wrapped-call': 'real call wrapped in a "tool_call"/"function" call (unwrapped)',
  'nested-arguments': 'arguments nested one level too deep, {"arguments":{…}} (unwrapped)',
  'salvaged-call': 'unreadable wrapped call: tool name and its JSON arguments taken out of it',
  // run_python arguments, fixed at execution
  'python-booleans': 'true / false / null in Python code',
  'escaped-newlines': 'backslash + real newline inside a Python string literal',
};

function firedCount(pred) {
  let n = pred.toolCalls > 0 ? 1 : 0;
  for (const key of FIRED_KEYS) if (pred[key]) n++;
  return n;
}

// Predicates a loop evaluates but has no branch for. A record where one of these fired IS the
// drift this logger exists to measure, so it must stay replayable no matter how few predicates
// fired or which edge won. The first corpus lost its only pipeline drift record to that gap:
// firedCount was 1 and the edge was `end`, so the content policy kept a sha and dropped the text.
const UNACTED_PREDICATES = {
  chat: [],
  pipeline: ['missingChains', 'fabricatedGreeks'],
};

function hasUnactedPredicate(loop, pred) {
  return (UNACTED_PREDICATES[loop] || []).some(key => pred[key]);
}

/**
 * Append one routing decision as a JSONL record.
 *
 * Content policy: full content is kept only for records worth replaying — any edge other than
 * the two common ones, any round where 2+ predicates fired, or any round where a predicate this
 * loop cannot act on fired. Otherwise a length + sha stands in. Content is never truncated: every
 * predicate regex can match anywhere in the string, so a truncated record would not replay
 * faithfully.
 *
 * Output monitoring (2026-11-15): `ctx` is the measured prompt of the round ({ prompt, limit,
 * completion, finish }) and `fixes` lists every patch needed to read or run the round's tool calls
 * — see OUTPUT_FIXES. Together they answer "do output errors climb as the window fills", which the
 * repair edges alone cannot: a call the parser patches silently never reaches a repair edge.
 * A round with fixes always keeps its content. `scripts/output-fixes.mjs` reports on them.
 *
 * `backend` (the client's kind) and `model` (its model name or id, added 2026-12-09) name the client
 * that answered the round: the selected one unless the caller passes `model`.
 */
export async function logRouteDecision({
  run, loop, step = null, round, edge, reason = null, pred, state = {}, content = '',
  fixes = [], ctx = null, format = null, model = clientFor(), flags = null,
}) {
  if (!config.routeLog) return;
  try {
    const ts = new Date().toISOString();
    const rec = {
      ts,
      run,
      loop,
      step,
      round,
      pred,
      edge,
      reason,
      state: { ...state, contentLen: content.length },
      // The client that answered the round (default: the selected one; an agent passes its own).
      backend: model.kind,
    };
    if (model.model) rec.model = model.model;
    if (format) rec.format = format;
    if (ctx) rec.ctx = ctx;
    // The chat's prompt toggles for the turn (Cite, PROJECT.md): what the model was told is not
    // logged, so a test of a toggle can be read from here (2026-12-21).
    if (flags) rec.flags = flags;
    if (fixes.length) rec.fixes = fixes;
    if (fixes.length || (edge !== 'tools' && edge !== 'end') || firedCount(pred) >= 2 || hasUnactedPredicate(loop, pred)) {
      rec.content = content;
    } else {
      rec.contentSha = createHash('sha256').update(content).digest('hex').slice(0, 16);
    }
    await mkdir(LOG_DIR, { recursive: true });
    await appendFile(join(LOG_DIR, `routes_${ts.split('T')[0]}.jsonl`), JSON.stringify(rec) + '\n', 'utf-8');
  } catch (err) {
    console.warn(`[routeLog] failed: ${err.message}`);
  }
}
