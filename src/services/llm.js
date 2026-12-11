import config from '../config.js';
import { noteProps } from './toolFormat.js';
import { recordTimings } from './llamaDashboard.js';

/**
 * A failed connection to llama-server in words. Node's fetch reports every network failure as
 * "fetch failed" with the reason on `cause`; on 2026-11-28 a turn whose own tool had stopped the
 * server ended with just that. Aborts and everything else pass through untouched.
 */
export function describeLlamaFetchError(err, baseUrl) {
  if (!err || err.name === 'AbortError' || err.message !== 'fetch failed') return err;
  const code = err.cause?.code || err.cause?.errors?.[0]?.code || '';
  const why = {
    ECONNREFUSED: 'nothing is listening there: the server is not running, or was stopped during this turn',
    ECONNRESET: 'the connection was cut: the server stopped or crashed while answering',
    UND_ERR_SOCKET: 'the connection was cut: the server stopped or crashed while answering',
    ENOTFOUND: 'the host name does not resolve',
    EAI_AGAIN: 'the host name does not resolve',
    ETIMEDOUT: 'the connection timed out',
    UND_ERR_CONNECT_TIMEOUT: 'the connection timed out',
    EHOSTUNREACH: 'the host is unreachable',
  }[code] || err.cause?.message || 'network error';
  const out = new Error(`llama-server is not reachable at ${baseUrl} (${why}${code ? `, ${code}` : ''}). Start it again and resend.`);
  out.cause = err;
  return out;
}

const llamaFetch = (path, init) => fetch(`${config.llama.baseUrl}${path}`, init)
  .catch(err => { throw describeLlamaFetchError(err, config.llama.baseUrl); });

// ── Helpers ──────────────────────────────────────────────

function extractSystemMessage(messages) {
  if (messages.length && messages[0].role === 'system') {
    return { system: messages[0].content, messages: messages.slice(1) };
  }
  return { system: '', messages };
}

// Claude-only path (both callers are the Claude backend). reasoning_content is a llama-server
// field the Anthropic API rejects as unknown, so it is dropped here before the request is built.
function mergeConsecutiveRoles(messages) {
  const merged = [];
  for (const { reasoning_content: _reasoning, ...msg } of messages) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === msg.role) {
      // Merge content — handle both string and array content
      const prevText = typeof prev.content === 'string' ? prev.content : prev.content.map(c => c.text || '').join('');
      const curText = typeof msg.content === 'string' ? msg.content : msg.content.map(c => c.text || '').join('');
      prev.content = prevText + '\n\n' + curText;
    } else {
      merged.push({ ...msg });
    }
  }
  return merged;
}

// ── Claude prompt caching ──
// Anthropic keeps the processed start of a prompt for 5 minutes (renewed on each use) when the
// request carries a top-level cache_control: the next request that begins with the same bytes reads
// that part at a tenth of the input price, and only the new tail is processed. A tool loop re-sends
// its whole history every round, so nearly all of each round's prompt is a cache read. Writing the
// cache costs 1.25x on the new part. The prefix rules are the ones llama's KV cache already needs
// here (stable system prompt, date on the user message, history that only grows at the end).
//
// Two breakpoints. The top-level one caches the whole prompt, which the next round of a tool loop
// begins with. An entry is found again only at a block boundary the next request shares exactly, and
// a new chat turn never shares the last one (tool rounds are not replayed in history), so the system
// prompt — the same for every turn of a chat and every run of an agent — gets a breakpoint of its own.
// Measured 2026-12-11, Sonnet 5.5: with the top-level one only, three questions over the same 6.8K
// system prompt each wrote the cache and none read it.
export function withPromptCache(body, enabled = config.claude.promptCache) {
  if (!enabled) return body;
  const out = { ...body, cache_control: { type: 'ephemeral' } };
  if (typeof body.system === 'string' && body.system) {
    out.system = [{ type: 'text', text: body.system, cache_control: { type: 'ephemeral' } }];
  }
  return out;
}

// With caching, input_tokens counts only the uncached part; the cached part is reported in
// cache_read_input_tokens / cache_creation_input_tokens. prompt_tokens stays the whole prompt (what
// the route log, the usage figures and the context bar mean by it); the split travels alongside.
export function claudeUsage(u, outputTokens = u?.output_tokens || 0) {
  if (!u) return null;
  const read = u.cache_read_input_tokens || 0;
  const written = u.cache_creation_input_tokens || 0;
  const prompt = (u.input_tokens || 0) + read + written;
  const usage = { prompt_tokens: prompt, completion_tokens: outputTokens, total_tokens: prompt + outputTokens };
  if (read || written) usage.cache = { read, written };
  return usage;
}

function convertVisionForClaude(messages) {
  return messages.map(msg => {
    if (!Array.isArray(msg.content)) return msg;
    const converted = msg.content.map(part => {
      if (part.type === 'image_url' && part.image_url?.url?.startsWith('data:')) {
        const match = part.image_url.url.match(/^data:(image\/[^;]+);base64,(.+)$/);
        if (match) {
          return { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } };
        }
      }
      return part;
    });
    return { ...msg, content: converted };
  });
}

// ── Prompt size ──────────────────────────────────────────

// True size of the prompt about to be sent, in tokens.
//
// The obvious source — `timings.prompt_n` from the completion response — is the number of
// tokens the server actually *processed*, so with KV cache reuse it reports 37 for a 64K
// prompt. Anything budgeting context off that number never sees the wall coming. llama-server
// exposes /tokenize, which is authoritative and costs ~50ms; the char estimate is the fallback
// when it is unreachable or the backend is Claude.
export async function countPromptTokens(messages) {
  let text = '';
  let images = 0;
  for (const m of messages) {
    // Retained reasoning is rendered into the prompt by the chat template, so it must be counted
    // here too — otherwise the measured size drifts below the real one and the wind-down fires late.
    if (m.reasoning_content) text += m.reasoning_content + '\n';
    if (typeof m.content === 'string') { text += m.content + '\n'; continue; }
    for (const part of m.content || []) {
      if (part.type === 'text') text += part.text + '\n';
      else if (part.type === 'image_url' || part.type === 'image') images++;
    }
  }
  const overhead = messages.length * 4 + images * 800;  // chat template + rough per-image cost
  const fallback = Math.ceil(text.length / 3.5) + overhead;
  if (config.llm.backend !== 'llama') return fallback;
  try {
    const res = await fetch(`${config.llama.baseUrl}/tokenize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: text }),
    });
    if (!res.ok) return fallback;
    const json = await res.json();
    // Guard the shape, not the sum: `n + overhead || fallback` can never reach the fallback,
    // because overhead is always non-zero — a response without `tokens` would quietly report
    // ~80 tokens and switch the whole budget off.
    const n = json.tokens?.length;
    return n ? n + overhead : fallback;
  } catch {
    return fallback;
  }
}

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
 * { completion_tokens } of that round.
 */
export function hitCompletionCap(usage, cap = config.llama.maxCompletionTokens) {
  return cap > 0 && (usage?.completion_tokens || 0) >= cap;
}

export async function streamChatCompletion(messages, { slotId, signal } = {}) {
  if (config.llm.backend === 'claude') {
    return streamClaudeCompletion(messages, { signal });
  }
  return streamLlamaCompletion(messages, { slotId, signal });
}

async function streamLlamaCompletion(messages, { slotId, signal } = {}) {
  const body = { messages, stream: true };
  // Pins the request to the conversation's slot. Measured 2026-11-14 (llama.cpp build 11719): with
  // the default 4 slots (one shared KV pool) a named slot re-processed the whole prompt whenever
  // another conversation had run in between; with --parallel 1 it made no difference, the server's
  // RAM prompt cache restored the conversation either way. See CLAUDE.md "Slots, window and VRAM".
  if (slotId != null) body.id_slot = slotId;
  // Bound one answer (reasoning + content). Without it a runaway generation ends only at the
  // context wall; with it, finish_reason "length" arrives after LLAMA_MAX_COMPLETION_TOKENS.
  if (config.llama.maxCompletionTokens > 0) body.max_tokens = config.llama.maxCompletionTokens;

  const res = await llamaFetch('/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`llama-server ${res.status}: ${text}`);
  }

  return { response: res, backend: 'llama' };
}

async function streamClaudeCompletion(messages, { signal } = {}) {
  const { system, messages: msgs } = extractSystemMessage(messages);
  const prepared = convertVisionForClaude(mergeConsecutiveRoles(msgs));

  const body = {
    model: config.claude.model,
    max_tokens: config.claude.maxTokens,
    stream: true,
    messages: prepared,
  };
  if (system) body.system = system;

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': config.claude.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(withPromptCache(body)),
    signal,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Claude API ${res.status}: ${text}`);
  }

  return { response: res, backend: 'claude' };
}

// ── Non-streaming ────────────────────────────────────────

export async function collectChatCompletion(messages, { slotId, signal, maxTokens, temperature } = {}) {
  if (config.llm.backend === 'claude') {
    return collectClaudeCompletion(messages, { signal, maxTokens });
  }
  return collectLlamaCompletion(messages, { slotId, signal, maxTokens, temperature });
}

async function collectLlamaCompletion(messages, { slotId, signal, maxTokens, temperature } = {}) {
  const body = {
    messages,
    stream: false,
    chat_template_kwargs: { enable_thinking: false },
  };
  if (maxTokens) body.max_tokens = maxTokens;
  if (slotId != null) body.id_slot = slotId;
  if (temperature != null) body.temperature = temperature;

  const res = await llamaFetch('/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`llama-server ${res.status}: ${text}`);
  }

  const json = await res.json();
  const choice = json.choices?.[0];
  const content = choice?.message?.content || '';
  const timings = json.timings || json.usage;
  let usage = null;
  if (timings) {
    const prompt = timings.prompt_n ?? timings.prompt_tokens ?? 0;
    const predicted = timings.predicted_n ?? timings.completion_tokens ?? 0;
    usage = { prompt_tokens: prompt, completion_tokens: predicted, total_tokens: prompt + predicted };
    recordTimings(json.timings);   // Llama Dashboard speed samples
  }
  return { content, usage };
}

async function collectClaudeCompletion(messages, { signal, maxTokens } = {}) {
  const { system, messages: msgs } = extractSystemMessage(messages);
  const prepared = convertVisionForClaude(mergeConsecutiveRoles(msgs));

  const body = {
    model: config.claude.model,
    max_tokens: maxTokens || config.claude.maxTokens,
    stream: false,
    messages: prepared,
  };
  if (system) body.system = system;

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': config.claude.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(withPromptCache(body)),
    signal,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Claude API ${res.status}: ${text}`);
  }

  const json = await res.json();
  const textBlock = json.content?.find(b => b.type === 'text');
  const content = textBlock?.text || '';
  const usage = claudeUsage(json.usage);
  return { content, usage };
}

// ── SSE Parsing ──────────────────────────────────────────

export async function* parseSSEChunks(response, backend) {
  if (backend === 'claude') {
    yield* parseClaudeSSEChunks(response);
  } else {
    yield* parseLlamaSSEChunks(response);
  }
}

async function* parseLlamaSSEChunks(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop();

      for (const part of parts) {
        for (const line of part.split('\n')) {
          if (!line.startsWith('data: ')) continue;
          const payload = line.slice(6).trim();
          if (payload === '[DONE]') return;
          try {
            yield JSON.parse(payload);
          } catch { /* skip malformed */ }
        }
      }
    }

    // flush remaining buffer
    if (buffer.trim()) {
      for (const line of buffer.split('\n')) {
        if (!line.startsWith('data: ')) continue;
        const payload = line.slice(6).trim();
        if (payload === '[DONE]') return;
        try {
          yield JSON.parse(payload);
        } catch { /* skip malformed */ }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

async function* parseClaudeSSEChunks(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let startUsage = null;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop();

      for (const part of parts) {
        let eventType = '';
        let data = '';
        for (const line of part.split('\n')) {
          if (line.startsWith('event: ')) eventType = line.slice(7).trim();
          else if (line.startsWith('data: ')) data = line.slice(6).trim();
        }
        if (!data) continue;

        let parsed;
        try { parsed = JSON.parse(data); } catch { continue; }

        if (eventType === 'message_start') {
          startUsage = parsed.message?.usage || null;
        } else if (eventType === 'content_block_delta') {
          const delta = parsed.delta;
          if (delta?.type === 'text_delta' && delta.text) {
            yield { choices: [{ delta: { content: delta.text } }] };
          }
        } else if (eventType === 'message_delta') {
          const outputTokens = parsed.usage?.output_tokens || 0;
          yield { usage: claudeUsage(startUsage || {}, outputTokens) };
        } else if (eventType === 'message_stop') {
          return;
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}


// ── Does the model in use read images? ──
// Claude does. For llama-server it is what /props reports (a model loaded with its vision
// projector says `modalities.vision`); asked at most once a minute, false when it cannot be asked.
let visionCache = { at: 0, value: false };
export async function modelSeesImages({ now = Date.now(), fetchImpl = fetch } = {}) {
  if (config.llm?.backend === 'claude') return true;
  if (now - visionCache.at < 60_000) return visionCache.value;
  let value = false;
  try {
    const res = await fetchImpl(`${config.llama.baseUrl}/props`, { signal: AbortSignal.timeout(3000) });
    const props = await res.json();
    noteProps(props);   // same answer tells the tool-call format (services/toolFormat.js)
    value = !!props?.modalities?.vision;
  } catch { /* not reachable: treat as no */ }
  visionCache = { at: now, value };
  return value;
}
