// The free functions every caller uses today. Since the ModelClient migration's phase 1 they are
// one-line delegates to the client of the call's model (services/models/, modelclient.md); each
// keeps its name, signature and behaviour until its callers hold a client themselves (phase 6).
import config from '../config.js';
import { clientFor } from './models/index.js';

export { resolveTarget, describeLlamaFetchError } from './models/index.js';

// ── Prompt size ──────────────────────────────────────────

/** Prompt size in tokens: exact where the model type can count (llama /tokenize), else an estimate. */
export const countPromptTokens = (messages, { target } = {}) => clientFor(target).countTokens(messages);

// Shrink the oldest tool-result messages in place so a context-starved final round has room
// to actually write an answer. The most recent `keep` results are left intact — those are what
// the answer is usually built from. Returns the number of characters freed.
//
// Tool-result messages are recognised two ways because both loops build them two ways: most
// carry a `Tool "x" result:` / `⚠ TOOL ERROR` / `⚠ DENIED` prefix, but a result rendered as a
// markdown table is pushed bare. What every one of them does carry is the round reminder the
// loop appends after the results, so that suffix is the reliable marker.
export function trimOldToolResults(messages, keep = 3, cap = 400) {
  const isToolResult = (m) => m.role === 'user' && typeof m.content === 'string'
    && (/^(Tool "|⚠ TOOL ERROR|⚠ DENIED)/.test(m.content) || /REMINDER: tool calls MUST use/.test(m.content));
  const idxs = messages.map((m, i) => (isToolResult(m) ? i : -1)).filter(i => i >= 0);
  let freed = 0;
  for (const i of idxs.slice(0, Math.max(0, idxs.length - keep))) {
    const c = messages[i].content;
    if (c.length <= cap) continue;
    messages[i] = { ...messages[i], content: `${c.slice(0, cap)}\n… [${c.length - cap} chars trimmed to free context]` };
    freed += c.length - cap;
  }
  return freed;
}

// ── Streaming ────────────────────────────────────────────

/**
 * Whether a "length" finish came from the per-answer cap (LLAMA_MAX_COMPLETION_TOKENS) rather
 * than the context wall: the round generated at least the cap. Pure; `usage` is the normalized
 * { completion_tokens } of that round. The default cap is llama's for every backend (quirk kept
 * for existing callers); a client's own is `client.hitCompletionCap(usage)`.
 */
export function hitCompletionCap(usage, cap = config.llama.maxCompletionTokens) {
  return cap > 0 && (usage?.completion_tokens || 0) >= cap;
}

/** Start a streaming answer → { response, backend }; read it with parseSSEChunks(response, backend). */
export async function streamChatCompletion(messages, { target, ...opts } = {}) {
  const client = clientFor(target);
  return { response: await client.request(messages, opts), backend: client.kind };
}

/** The normalized chunks of a response from streamChatCompletion(). Any backend but 'claude' reads as llama. */
export const parseSSEChunks = (response, backend) => clientFor({ kind: backend || 'llama' }).chunks(response);

// ── Non-streaming ────────────────────────────────────────

export const collectChatCompletion = (messages, { target, ...opts } = {}) => clientFor(target).complete(messages, opts);

// ── Does the model in use read images? ──

export const modelSeesImages = ({ target, ...opts } = {}) => clientFor(target).seesImages(opts);
