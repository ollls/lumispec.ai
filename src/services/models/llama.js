// llama-server (llama.cpp), OpenAI-compatible /v1/chat/completions. One client per Models entry.
import config from '../../config.js';
import slots from '../slots.js';
import { llamaServer } from './current.js';
import { kindDefaults } from './store.js';
import { recordTimings } from '../llamaDashboard.js';
import { ModelClient, promptText, networkFailure } from './ModelClient.js';
import { templateUsesChannels, ChannelSplitter, splitChannels } from './channels.js';
import { mkdir, appendFile } from 'fs/promises';
import { fileURLToPath } from 'url';

/**
 * A failed connection to llama-server in words. Node's fetch reports every network failure as
 * "fetch failed" with the reason on `cause`; on 2026-11-28 a turn whose own tool had stopped the
 * server ended with just that. Aborts and everything else pass through untouched.
 */
export function describeLlamaFetchError(err, baseUrl) {
  const failed = networkFailure(err, LLAMA_REASONS);
  if (!failed) return err;
  const { code, why } = failed;
  const out = new Error(`llama-server is not reachable at ${baseUrl} (${why}${code ? `, ${code}` : ''}). Start it again and resend.`);
  out.cause = err;
  return out;
}

const LLAMA_REASONS = {
  ECONNREFUSED: 'nothing is listening there: the server is not running, or was stopped during this turn',
  ECONNRESET: 'the connection was cut: the server stopped or crashed while answering',
  UND_ERR_SOCKET: 'the connection was cut: the server stopped or crashed while answering',
};

// ── Tool-call format: read from the loaded model's chat template ──

export const TOOL_FORMATS = ['json', 'xml'];
const PROPS_REFRESH_MS = 60_000;

/** Does a chat template let the request switch thinking (`chat_template_kwargs.enable_thinking`)? Pure. */
export function templateSwitchesThinking(chatTemplate) {
  return typeof chatTemplate === 'string' && /\benable_thinking\b/.test(chatTemplate);
}

/** 'xml' when a chat template teaches <function=…>/<parameter=…> calls, else 'json'. Pure. */
export function formatFromTemplate(chatTemplate) {
  const t = typeof chatTemplate === 'string' ? chatTemplate : '';
  return /<function=/.test(t) && /<parameter=/.test(t) ? 'xml' : 'json';
}

/**
 * TOOL_CALL_FORMAT from .env, or null for auto. A last resort: used only while no chat template has
 * been read (a server without /props, a GGUF without a template) — a template, once read, always
 * wins (2026-12-19; until then the setting overrode the template). Pure over its argument.
 */
export function forcedFormat(value = config.toolCallFormat) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'channels') return 'json';   // channel framing asks for JSON calls (below)
  return TOOL_FORMATS.includes(v) ? v : null;
}

/**
 * Channel framing (services/models/channels.js): the model addresses each message (`to=self`,
 * `to=commentary`, `to=<tool>`). Read from the chat template; TOOL_CALL_FORMAT=channels only while
 * none has been read.
 * It changes the request and how the answer is read, not the prompt: the prompt asks for the `json`
 * format, its texts byte for byte, and a message to a tool comes out of chunks() as a <tool_call>
 * block — so the loops and the parser see what any JSON model writes. Pure over its argument.
 */
export function forcedChannels(value = config.toolCallFormat) {
  return String(value || '').trim().toLowerCase() === 'channels';
}

/**
 * The chat_template_kwargs and request fields a channel-framed model needs. `reasoning_format:
 * "none"` keeps llama-server's parser from reading a message to a tool as a native call (a 500 when
 * the request declares no tools). `current_date: ""` drops the "Current date:" line the template
 * would put in its system header, so the KV prefix survives midnight (the app stamps user messages
 * with [Now: …]). Thinking off = the template's lowest `reasoning_effort`: the model always reasons.
 * Pure.
 */
export function channelRequestFields(thinking) {
  const kwargs = { current_date: '' };
  if (thinking === false) kwargs.reasoning_effort = 'low';
  return { reasoning_format: 'none', chat_template_kwargs: kwargs };
}

const DEFAULTS = kindDefaults('llama');

export class LlamaClient extends ModelClient {
  /**
   * The settings of one Models entry (services/models/store.js). apiKey: a string, or a function
   * read on each request (the store's key, so a replaced key is used at once); sent as
   * `Authorization: Bearer` when the server was started with --api-key. name: the entry's name.
   */
  constructor({ url = DEFAULTS.url, maxCompletionTokens = DEFAULTS.maxCompletionTokens, maxContext = DEFAULTS.maxContext, apiKey = '', name = 'llama.cpp' } = {}) {
    super();
    this.url = url;
    this.settings = { maxCompletionTokens, maxContext };
    this.key = typeof apiKey === 'function' ? apiKey : () => apiKey;
    this.name = name;
    this.channelResponses = new WeakSet();   // responses whose stream chunks() splits (channels.js)
    this.resetProps();
  }

  /** Headers every request to the server carries: the key, when there is one. */
  headers(extra = {}) {
    const key = this.key();
    return key ? { ...extra, Authorization: `Bearer ${key}` } : extra;
  }

  /** Is this the server the slot monitor polls (the slots and their windows are its)? */
  get watched() { return this.url === llamaServer()?.url; }

  /**
   * What this server's /props said, kept per client (one per URL). One request answers the
   * tool-call format, vision and the model name; whoever asks /props anyway (vision, the Llama
   * Dashboard) hands the answer to noteProps(). Format: an answer without a chat template, or an
   * unreachable server, keeps the last reading, so a llama-server restart does not flip the
   * prompt (and its KV prefix). Vision: read at most once a minute, a failed read is "no".
   */
  resetProps() {
    this.format = { at: 0, format: null, source: 'not read yet' };
    this.vision = { at: 0, value: false };
    this.thinkSwitch = false;   // the chat template reads `enable_thinking`
    this.channelsRead = false;  // the chat template is channel-framed (channels.js)
    this.model = null;
    this.propsAt = 0;   // last /props answer of any kind
  }

  get kind() { return 'llama'; }
  get serverUrl() { return this.url; }
  get backendLabel() { return this.name; }
  get label() { return this.model ? `llama.cpp · ${this.model}` : 'llama.cpp'; }
  get maxCompletionTokens() { return this.settings.maxCompletionTokens; }
  get maxCompletionTokensSetting() { return `${this.name} → Max answer tokens`; }

  fetch(path, init = {}) {
    return fetch(`${this.url}${path}`, { ...init, headers: this.headers(init.headers) })
      .catch(err => { throw describeLlamaFetchError(err, this.url); });
  }

  /** Channel-framed answers: read from the template; TOOL_CALL_FORMAT=channels only while none was read. */
  usesChannels() { return this.format.format ? this.channelsRead : forcedChannels(); }

  async request(messages, { slotId, signal, thinking } = {}) {
    const channels = this.usesChannels();
    const body = { messages, stream: true, ...(channels ? channelRequestFields(thinking) : {}) };
    if (!channels && thinking != null && this.canThink()) body.chat_template_kwargs = { enable_thinking: !!thinking };
    // Pins the request to the conversation's slot. Measured 2026-11-14 (llama.cpp build 11719): with
    // the default 4 slots (one shared KV pool) a named slot re-processed the whole prompt whenever
    // another conversation had run in between; with --parallel 1 it made no difference, the server's
    // RAM prompt cache restored the conversation either way. See CLAUDE.md "Slots, window and VRAM".
    if (slotId != null) body.id_slot = slotId;
    // Bound one answer (reasoning + content). Without it a runaway generation ends only at the
    // context wall; with it, finish_reason "length" arrives after the entry's maxCompletionTokens.
    if (this.maxCompletionTokens > 0) body.max_tokens = this.maxCompletionTokens;

    const res = await this.fetch('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`llama-server ${res.status}: ${text}`);
    }
    if (channels) this.channelResponses.add(res);
    return res;
  }

  async *chunks(response) {
    if (this.channelResponses.has(response)) yield* splitChannelChunks(parseLlamaSSE(response), { onEnd: logChannelRound });
    else yield* parseLlamaSSE(response);
  }

  async complete(messages, { slotId, signal, maxTokens, temperature } = {}) {
    const channels = this.usesChannels();
    const body = {
      messages,
      stream: false,
      ...(channels ? channelRequestFields(false) : { chat_template_kwargs: { enable_thinking: false } }),
    };
    if (maxTokens) body.max_tokens = maxTokens;
    if (slotId != null) body.id_slot = slotId;
    if (temperature != null) body.temperature = temperature;

    const res = await this.fetch('/v1/chat/completions', {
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
    const raw = choice?.message?.content || '';
    const content = channels ? splitChannels(raw).content : raw;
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

  // True size of the prompt about to be sent, in tokens.
  //
  // The obvious source — `timings.prompt_n` from the completion response — is the number of
  // tokens the server actually *processed*, so with KV cache reuse it reports 37 for a 64K
  // prompt. Anything budgeting context off that number never sees the wall coming. llama-server
  // exposes /tokenize, which is authoritative and costs ~50ms; the char estimate is the fallback
  // when it is unreachable.
  async countTokens(messages) {
    const { text, overhead } = promptText(messages);
    const fallback = Math.ceil(text.length / 3.5) + overhead;
    try {
      const res = await fetch(`${this.url}/tokenize`, {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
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

  // ── /props: tool-call format, vision, model name ──

  /** Record one /props answer (also called by the Llama Dashboard, which asks /props anyway). */
  noteProps(props, now = Date.now()) {
    if (!props || typeof props !== 'object') return;
    this.propsAt = now;
    this.vision.value = !!props.modalities?.vision;
    // The alias is often the model's path when none was given (`-m /models/x.gguf`): show the file name.
    const name = (v) => (typeof v === 'string' && v ? v.split('/').pop().replace(/\.gguf$/i, '') : null);
    this.model = name(props.model_alias) || name(props.model_path) || this.model;
    const template = props.chat_template;
    if (typeof template !== 'string' || !template) return;   // keep the last good format reading
    this.format = { at: now, format: formatFromTemplate(template), source: 'chat template' };
    this.thinkSwitch = templateSwitchesThinking(template);
    this.channelsRead = templateUsesChannels(template);
  }

  /**
   * Qwen-style templates read `enable_thinking`; others (some Gemma builds) ignore it. A
   * channel-framed model always reasons; Think off turns its reasoning effort down to the lowest.
   */
  canThink() { return this.thinkSwitch || this.usesChannels(); }

  /** Ask /props once (3 s). True when it answered. */
  async readProps({ now = Date.now(), fetchImpl = fetch } = {}) {
    try {
      const res = await fetchImpl(`${this.url}/props`, { headers: this.headers(), signal: AbortSignal.timeout(3000) });
      const props = await res.json();
      if (!props || typeof props !== 'object') return false;
      this.noteProps(props, now);
      return true;
    } catch {
      return false;
    }
  }

  /** The format to ask for now. Synchronous: getSystemPrompt() is. */
  toolFormat() {
    return this.format.format || forcedFormat() || 'json';
  }

  /** Re-read /props when the format reading is older than a minute (or `force`). Never throws. */
  async refreshToolFormat({ now = Date.now(), fetchImpl = fetch, force = false } = {}) {
    if (!force && this.format.at && now - this.format.at < PROPS_REFRESH_MS) return this.toolFormat();
    await this.readProps({ now, fetchImpl });
    return this.toolFormat();
  }

  /** For llm_status and the dashboard: the format and why. */
  toolFormatInfo() {
    const forced = forcedFormat();
    const info = this.format.format ? { format: this.format.format, source: this.format.source }
      : forced ? { format: forced, source: 'TOOL_CALL_FORMAT in .env (chat template not read)' }
      : { format: 'json', source: 'default (chat template not read)' };
    if (this.usesChannels()) info.framing = 'channels';
    return info;
  }

  // A model loaded with its vision projector says `modalities.vision`; asked at most once a
  // minute, false when it cannot be asked.
  async seesImages({ now = Date.now(), fetchImpl = fetch } = {}) {
    if (now - this.vision.at < PROPS_REFRESH_MS) return this.vision.value;
    if (!(await this.readProps({ now, fetchImpl }))) this.vision.value = false;
    this.vision.at = now;
    return this.vision.value;
  }

  /** The loaded model's file name (or alias), read from /props when the last answer is over a minute old. '' when unknown. */
  async modelName({ now = Date.now(), fetchImpl = fetch } = {}) {
    if (now - this.propsAt >= PROPS_REFRESH_MS) await this.readProps({ now, fetchImpl });
    return this.model || '';
  }

  /** What the server has loaded (/v1/models: one model, or several behind a router). */
  async availableModels({ fetchImpl = fetch } = {}) {
    let res;
    try {
      res = await fetchImpl(`${this.url}/v1/models`, { headers: this.headers(), signal: AbortSignal.timeout(5000) });
    } catch (err) {
      throw describeLlamaFetchError(err, this.url);
    }
    if (res.status === 401 || res.status === 403) throw new Error(`llama-server at ${this.url} refused the key (${res.status}): it was started with --api-key; give that key.`);
    if (!res.ok) throw new Error(`llama-server at ${this.url} answered ${res.status}.`);
    const json = await res.json().catch(() => null);
    return (json?.data || []).map(m => m.id).filter(Boolean);
  }

  // ── Health ──

  configured() { return !!this.url; }

  /** llama-server's own /health (3 s): ok once the model is loaded. */
  async ping({ fetchImpl = fetch } = {}) {
    try {
      const res = await fetchImpl(`${this.url}/health`, { headers: this.headers(), signal: AbortSignal.timeout(3000) });
      return res.ok;
    } catch {
      return false;
    }
  }

  // ── Window ──

  /** Slots busy / total from the slot poll (the watched server only), for "waiting for a free slot". */
  serverLoad() {
    if (!this.watched) return null;
    const list = slots.getCachedSlots() || [];
    if (!list.length) return null;
    return { busy: list.filter(s => s.is_processing).length, total: list.length };
  }

  /**
   * The slot's window (`n_ctx`, from the slot monitor), else the smallest slot on offer, else the
   * entry's maxContext. The slot monitor polls the watched server only (current.js llamaServer());
   * a client for another server gets its maxContext until slots are tracked per server.
   */
  contextLimit({ slotId } = {}) {
    if (!this.watched) return this.settings.maxContext;
    return slots.getSlotContextSize(slotId);
  }
}

/**
 * A channel-framed stream as normalized chunks: each content delta goes through the splitter, its
 * reasoning out as `reasoning_content`, the rest as `content`; what the splitter still holds is
 * flushed before the chunk that ends the answer (finish_reason) or at the end of the stream.
 */
export async function* splitChannelChunks(chunks, { onEnd } = {}) {
  const splitter = new ChannelSplitter();
  let flushed = false;
  // What came in and what went out, for onEnd (the raw-round log, logChannelRound).
  const seen = { raw: '', reasoning: '', content: '', finish: null, tokens: null };
  const note = (out) => { seen.reasoning += out.reasoning || ''; seen.content += out.content || ''; };
  const withDelta = (chunk, { reasoning, content }, passReasoning = '') => {
    const choice = chunk.choices?.[0] || {};
    const delta = { ...(choice.delta || {}) };
    delete delta.content;
    delete delta.reasoning_content;
    const r = passReasoning + reasoning;
    if (r) delta.reasoning_content = r;
    if (content) delta.content = content;
    return { ...chunk, choices: [{ ...choice, delta }, ...(chunk.choices || []).slice(1)] };
  };
  try {
  for await (const chunk of chunks) {
    const choice = chunk.choices?.[0];
    if (!choice) { yield chunk; continue; }
    const delta = choice.delta || {};
    if (typeof delta.content === 'string') seen.raw += delta.content;
    const out = typeof delta.content === 'string' ? splitter.feed(delta.content) : { reasoning: '', content: '' };
    if (choice.finish_reason && !flushed) {
      const rest = splitter.end();
      flushed = true;
      out.reasoning += rest.reasoning;
      out.content += rest.content;
    }
    if (choice.finish_reason) seen.finish = choice.finish_reason;
    const n = chunk.timings?.predicted_n ?? chunk.usage?.completion_tokens;
    if (n != null) seen.tokens = n;
    note(out);
    const passed = delta.reasoning_content || '';
    if (!out.reasoning && !out.content && !passed && !choice.finish_reason && !chunk.timings && !chunk.usage
      && Object.keys(delta).every(k => k === 'content' || k === 'reasoning_content')) continue;
    yield withDelta(chunk, out, passed);
  }
  if (!flushed) {
    const rest = splitter.end();
    note(rest);
    if (rest.reasoning || rest.content) yield { choices: [{ index: 0, delta: { ...(rest.reasoning ? { reasoning_content: rest.reasoning } : {}), ...(rest.content ? { content: rest.content } : {}) } }] };
  }
  } finally {
    // Also when the reader stops early (its loop breaks at the answer's end): a log never breaks a turn.
    if (onEnd) { try { onEnd(seen); } catch { /* ignored */ } }
  }
}

/**
 * Diagnostic log (runb04, 2026-12-19): a channel-framed round that ended with no tool call, raw and
 * as split, one JSON line in logs/channels-raw_<date>.jsonl (gitignored). Why: Coder Solo and Lead
 * answered "starting with…" after 89 tokens with ~50 tokens unaccounted for — either the model ended
 * its turn after a commentary line, or the splitter dropped a call; only the raw text tells.
 */
const CHANNEL_LOG_DIR = fileURLToPath(new URL('../../../logs/', import.meta.url));
export function channelRoundHasCall(content) { return /<tool_call>|<invoke\b|<function\s*=/i.test(String(content || '')); }
function logChannelRound(seen) {
  if (channelRoundHasCall(seen.content)) return;
  const line = JSON.stringify({ at: new Date().toISOString(), finish: seen.finish, tokens: seen.tokens, raw: seen.raw, reasoning: seen.reasoning, content: seen.content }) + '\n';
  const file = `${CHANNEL_LOG_DIR}channels-raw_${new Date().toISOString().slice(0, 10)}.jsonl`;
  mkdir(CHANNEL_LOG_DIR, { recursive: true }).then(() => appendFile(file, line)).catch(() => {});
}

/** llama-server's stream: `data: {json}` events, `data: [DONE]` at the end. */
async function* parseLlamaSSE(response) {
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
