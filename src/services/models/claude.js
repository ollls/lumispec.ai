// Claude through the Anthropic Messages API. One client per Models entry.
import { ModelClient, networkFailure } from './ModelClient.js';
import { kindDefaults } from './store.js';

const API_URL = 'https://api.anthropic.com/v1/messages';
const MODELS_URL = 'https://api.anthropic.com/v1/models';   // the same origin as store.js ANTHROPIC_ORIGIN

/** A request that never reached Anthropic, in words; anything else passes through. */
export function describeClaudeFetchError(err) {
  const failed = networkFailure(err);
  if (!failed) return err;
  const { code, why } = failed;
  const out = new Error(`Claude API is not reachable at api.anthropic.com (${why}${code ? `, ${code}` : ''}). Check the internet connection and resend.`);
  out.cause = err;
  return out;
}

// Anthropic's stop_reason as the OpenAI-style finish_reason the loops read. 'length' is what
// they act on (the "cut off" notice); a refusal reads as OpenAI's 'content_filter'. Anything
// else (tool_use, pause_turn: native tools are not used here) passes through as it is.
const FINISH_REASONS = { end_turn: 'stop', stop_sequence: 'stop', max_tokens: 'length', refusal: 'content_filter' };
export const finishReasonOf = (stopReason) => FINISH_REASONS[stopReason] ?? stopReason ?? null;

/**
 * How each current model's thinking is switched (Anthropic API reference, 2026-12). The wrong
 * setting is a 400, not a fallback, so a model missing here gets no setting at all — its default,
 * as before — and the editor says it cannot be switched.
 * - Sonnet 5.5: off is {type: "between_tools"} ("disabled" is refused; no other field allowed with it).
 * - Haiku 5.5: off is {type: "disabled"} (accepted at effort high or below; the default is medium).
 * - Opus 5.5, Fable 5.x, Mythos 5.x: cannot be switched off ("disabled" is refused); `always`.
 * On is {type: "adaptive", display: "summarized"} everywhere here: adaptive is these models'
 * default, and "summarized" returns the thinking's text (the default "omitted" returns none).
 */
const THINKING = [
  { re: /^claude-sonnet-5-5\b/, off: { type: 'between_tools' } },
  { re: /^claude-haiku-5-5\b/, off: { type: 'disabled' } },
  { re: /^claude-(?:opus-5-5|fable-5|mythos-5)\b/, always: true },
];
const THINKING_ON = { type: 'adaptive', display: 'summarized' };
export const thinkingRule = (model) => THINKING.find(r => r.re.test(String(model || ''))) || null;

/** The request's `thinking` field for an agent's Think choice, or undefined (send nothing). Pure. */
export function thinkingParam(model, thinking) {
  if (thinking == null) return undefined;            // chat, pipeline: the model's own default
  const rule = thinkingRule(model);
  if (!rule) return undefined;
  if (thinking) return { ...THINKING_ON };
  return rule.off ? { ...rule.off } : undefined;     // `always`: off cannot be asked for
}

// ── Prompt caching ──
// Anthropic keeps the processed start of a prompt for 5 minutes (renewed on each use) when the
// request carries cache_control: a later request that begins with the same bytes reads that part at a
// tenth of the input price, and only the new tail is processed. A tool loop re-sends its whole
// history every round, so nearly all of each round's prompt becomes a cache read. Writing costs 1.25x
// on the new part. The prefix rules are the ones llama's KV cache already needs here (stable system
// prompt, date on the user message, history that only grows at the end).
//
// Two breakpoints. The top-level one caches the whole prompt, which the next round of a tool loop
// begins with. An entry is found again only at a block boundary the next request shares exactly, and
// a new chat turn never shares the last one (tool rounds are not replayed in history), so the system
// prompt — the same for every turn of a chat and every run of an agent — gets a breakpoint of its own.
// Measured 2026-12-11, Sonnet 5.5: with the top-level one only, three questions over the same 6.8K
// system prompt each wrote the cache and none read it.
export function withPromptCache(body, enabled = true) {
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

const DEFAULTS = kindDefaults('claude');

export class ClaudeClient extends ModelClient {
  /**
   * The settings of one Models entry (services/models/store.js). apiKey: a string, or a function
   * read on each request (the store's key, so a replaced key is used at once). name: the entry's.
   */
  constructor({ model = DEFAULTS.model, apiKey = '', maxTokens = DEFAULTS.maxTokens, maxContext = DEFAULTS.maxContext, promptCache = DEFAULTS.promptCache, name = 'Claude' } = {}) {
    super();
    this.model = model;
    this.key = typeof apiKey === 'function' ? apiKey : () => apiKey;
    this.settings = { maxTokens, maxContext, promptCache };
    this.name = name;
  }

  headers() {
    return { 'Content-Type': 'application/json', 'x-api-key': this.key() || '', 'anthropic-version': '2023-06-01' };
  }

  get kind() { return 'claude'; }
  get label() { return `Claude · ${this.model}`; }
  get remote() { return true; }
  get dataRecipient() { return 'Anthropic'; }
  get backendLabel() { return this.name; }
  get maxCompletionTokens() { return this.settings.maxTokens; }
  get maxCompletionTokensSetting() { return `${this.name} → Max answer tokens`; }

  /** The request body shared by stream and complete: system split out, roles merged, images converted. */
  body(messages, { maxTokens, stream, thinking }) {
    const { system, messages: msgs } = extractSystemMessage(messages);
    const body = {
      model: this.model,
      max_tokens: maxTokens,
      stream,
      messages: convertVision(mergeConsecutiveRoles(msgs)),
    };
    if (system) body.system = system;
    const t = thinkingParam(this.model, thinking);
    if (t) body.thinking = t;
    return withPromptCache(body, this.settings.promptCache);
  }

  async post(body, signal) {
    const res = await fetch(API_URL, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
      signal,
    }).catch(err => { throw describeClaudeFetchError(err); });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Claude API ${res.status}: ${text}`);
    }
    return res;
  }

  // slotId is llama's; Claude has no slots.
  async request(messages, { signal, thinking } = {}) {
    return this.post(this.body(messages, { maxTokens: this.settings.maxTokens, stream: true, thinking }), signal);
  }

  /** Switchable both ways on the models THINKING gives an "off" for. */
  canThink() { return !!thinkingRule(this.model)?.off; }
  alwaysThinks() { return !!thinkingRule(this.model)?.always; }

  async *chunks(response) {
    yield* parseClaudeSSE(response);
  }

  // temperature is never sent: current Claude models reject it (Opus 5.5 always, Sonnet 5.5 and
  // Haiku 5.5 for any non-default value), so the low temperatures that Books, the wiki and
  // decompose ask of llama-server would turn into 400s here.
  async complete(messages, { signal, maxTokens } = {}) {
    const res = await this.post(this.body(messages, { maxTokens: maxTokens || this.settings.maxTokens, stream: false }), signal);
    const json = await res.json();
    const textBlock = json.content?.find(b => b.type === 'text');
    const content = textBlock?.text || '';
    const usage = claudeUsage(json.usage);
    return { content, usage };
  }

  // countTokens: the base class estimate (no tokenizer request).

  async seesImages() { return true; }

  /** The entry's maxContext (default 200,000): a budget the app chooses, below the model's own window. */
  contextLimit() { return this.settings.maxContext; }

  // Tool calls: the prompt-based JSON protocol (base class toolFormat()).
  toolFormatInfo() { return { format: 'json', source: 'Claude backend' }; }

  // Claude writes its trained <invoke>/<parameter> syntax when not told otherwise (the parser reads
  // it, but the round still streams as raw XML). 2026-11-04.
  promptRules() {
    return ['Do NOT use <invoke>, <parameter>, <function_calls> or any native function-calling syntax. Only <tool_call> JSON blocks execute here.'];
  }

  async modelName() { return this.model; }

  /**
   * The Claude models this key may use (GET /v1/models, newest first; pages of 100, at most 5).
   * Nothing is generated or billed. Throws in words: no key, a refused key, no connection.
   */
  async availableModels({ fetchImpl = fetch } = {}) {
    if (!this.key()) throw new Error('No API key: type one to list the models it can use.');
    const ids = [];
    let after = null;
    for (let page = 0; page < 5; page++) {
      const url = `${MODELS_URL}?limit=100${after ? `&after_id=${encodeURIComponent(after)}` : ''}`;
      let res;
      try {
        res = await fetchImpl(url, { headers: this.headers(), signal: AbortSignal.timeout(8000) });
      } catch (err) {
        throw describeClaudeFetchError(err);
      }
      if (res.status === 401 || res.status === 403) throw new Error(`Anthropic refused the API key (${res.status}): check it, or create a new one in the Claude Console.`);
      if (!res.ok) throw new Error(`Anthropic answered ${res.status} when asked for the models.`);
      const json = await res.json();
      ids.push(...(json.data || []).map(m => m.id).filter(Boolean));
      if (!json.has_more || !json.last_id) break;
      after = json.last_id;
    }
    return ids;
  }

  configured() { return !!this.key(); }

  /**
   * An empty request (no messages, 1 token, 5 s): the API answers 400 for the empty request when
   * the key is good, 401/403 when it is not. Nothing is generated or billed.
   */
  async ping({ fetchImpl = fetch } = {}) {
    try {
      const res = await fetchImpl(API_URL, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ model: this.model, max_tokens: 1, messages: [] }),
        signal: AbortSignal.timeout(5000),
      });
      return res.status !== 401 && res.status !== 403;
    } catch {
      return false;
    }
  }
}

// ── Request shaping ──────────────────────────────────────

function extractSystemMessage(messages) {
  if (messages.length && messages[0].role === 'system') {
    return { system: messages[0].content, messages: messages.slice(1) };
  }
  return { system: '', messages };
}

// reasoning_content is a llama-server field the Anthropic API rejects as unknown, so it is
// dropped here before the request is built.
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

function convertVision(messages) {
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

// ── Stream ───────────────────────────────────────────────

/**
 * Anthropic's event stream, converted to OpenAI-style chunks: text deltas, then one chunk with
 * the finish_reason and usage (from message_start's input and message_delta's output tokens).
 */
async function* parseClaudeSSE(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const state = { startUsage: null, stopped: false };

  try {
    while (!state.stopped) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop();

      for (const part of parts) {
        yield* claudeEvent(part, state);
        if (state.stopped) return;
      }
    }
    // A last event the stream ended without a blank line after.
    if (!state.stopped && buffer.trim()) yield* claudeEvent(buffer, state);
  } finally {
    reader.releaseLock();
  }
}

function* claudeEvent(part, state) {
  let eventType = '';
  let data = '';
  for (const line of part.split('\n')) {
    if (line.startsWith('event: ')) eventType = line.slice(7).trim();
    else if (line.startsWith('data: ')) data = line.slice(6).trim();
  }
  if (!data) return;

  let parsed;
  try { parsed = JSON.parse(data); } catch { return; }

  if (eventType === 'message_start') {
    state.startUsage = parsed.message?.usage || null;
  } else if (eventType === 'content_block_delta') {
    const delta = parsed.delta;
    if (delta?.type === 'text_delta' && delta.text) {
      yield { choices: [{ delta: { content: delta.text } }] };
    } else if (delta?.type === 'thinking_delta' && delta.thinking) {
      // Text only with display "summarized" (asked by an agent with Think on) and Sonnet 5.5's
      // between-tools notes; the default "omitted" sends none, so chat turns are unchanged.
      yield { choices: [{ delta: { reasoning_content: delta.thinking } }] };
    }
  } else if (eventType === 'message_delta') {
    const outputTokens = parsed.usage?.output_tokens || 0;
    yield {
      choices: [{ delta: {}, finish_reason: finishReasonOf(parsed.delta?.stop_reason) }],
      usage: claudeUsage(state.startUsage || {}, outputTokens),
    };
  } else if (eventType === 'message_stop') {
    state.stopped = true;
  }
}
