// The abstract model client (docs/dev/MODEL_CLIENT.md). One subclass per model type knows everything
// specific to that type; the rest of the app calls these methods and never asks which kind of
// model it is talking to. `kind` and `label` are for display and logging only — never compared
// outside services/models/.
//
// Phase 1: sending (stream / complete), reading the stream, counting tokens, vision, and the
// per-answer cap. The window, tool format, prompt rules, data note, health and server info move
// in during phases 2–4.

export class ModelClient {
  /** 'llama' | 'claude' | 'openai'. Display and logging only. */
  get kind() { throw new Error('ModelClient.kind not implemented'); }
  /** Human-readable name, e.g. "llama.cpp" or "Claude · claude-sonnet-5-5". Display only. */
  get label() { return this.kind; }
  /** The model type's short name for the backend switch ("llama.cpp", "Claude"). Display only. */
  get backendLabel() { return this.kind; }
  /** True when prompts leave the machine. */
  get remote() { return false; }
  /**
   * Who receives the prompts when they leave the machine ('Anthropic'), null when they do not.
   * Cards and notes say it in their own words ("sent to Anthropic with each request").
   */
  get dataRecipient() { return null; }
  /** The llama-server this client talks to, null for a hosted API (the Llama Dashboard compares it). */
  get serverUrl() { return null; }
  /** Generated tokens one answer may use (reasoning + content); 0 = no cap. */
  get maxCompletionTokens() { return 0; }
  /** Where maxCompletionTokens is set (the Models entry's field), named in the "cut off" notice. */
  get maxCompletionTokensSetting() { return ''; }

  /**
   * Send a streaming request. Resolves to the raw HTTP Response once the server accepted it;
   * throws with the server's words when it did not. Pair with chunks(); most callers want stream().
   */
  async request(_messages, _opts) { throw new Error(`${this.kind}: request() not implemented`); }

  /**
   * The normalized chunks of a streaming Response: OpenAI chat-completions deltas
   * (`choices[0].delta.content / reasoning_content`, `finish_reason`, and `timings` or `usage`).
   */
  // eslint-disable-next-line require-yield
  async *chunks(_response) { throw new Error(`${this.kind}: chunks() not implemented`); }

  /**
   * Can a request switch this model's thinking on and off (the `thinking` option of request() /
   * stream())? False here: a client that cannot leaves the option unread. Synchronous, from the
   * last reading of the model; the Agents editor enables its Think checkbox on it.
   */
  canThink() { return false; }

  /**
   * Does this model think whatever a request says (no way to switch it off)? The editor then shows
   * Think as on and fixed. False here.
   */
  alwaysThinks() { return false; }

  /**
   * Send a prompt and iterate its normalized chunks. opts: { slotId, signal, thinking? } —
   * `thinking` true/false asks for the model's reasoning on or off (only where canThink());
   * left out, the model's own default, as every chat and pipeline request does.
   */
  async *stream(messages, opts = {}) {
    yield* this.chunks(await this.request(messages, opts));
  }

  /** One non-streaming answer → { content, usage }. opts: { slotId, signal, maxTokens, temperature }. */
  async complete(_messages, _opts) { throw new Error(`${this.kind}: complete() not implemented`); }

  /** Size of a prompt in tokens. Default: the character estimate; a type that can count exactly overrides it. */
  async countTokens(messages) { return estimateTokens(messages); }

  /**
   * The models this server or account offers, by id — for the Models dialog's Test and its model
   * list. Throws with the reason in words (a refused key, an unreachable server). opts: { fetchImpl }.
   */
  async availableModels(_opts) { return []; }

  /** Whether the model reads images. opts (tests): { now, fetchImpl }. */
  async seesImages(_opts) { return false; }

  /** The window in tokens the prompt must fit (the context budget winds down at 80% of it). */
  contextLimit(_opts) { throw new Error(`${this.kind}: contextLimit() not implemented`); }

  /**
   * The tool-call syntax the prompt asks this model for: 'json' | 'xml' (services/toolFormat.js
   * builds the text). Synchronous, from the last reading; refreshToolFormat() reads again where a
   * type can. Default: json, the prompt-based protocol hosted models follow.
   */
  toolFormat() { return 'json'; }
  async refreshToolFormat(_opts) { return this.toolFormat(); }
  /** { format, source } for llm_status and the dashboard. */
  toolFormatInfo() { return { format: this.toolFormat(), source: `${this.label} (fixed)` }; }
  /** A /props-style server description seen elsewhere (llama-server only); others ignore it. */
  noteProps(_props, _now) {}

  /**
   * Extra lines for the system prompt's Tool rules, for this model type (each rendered as
   * "\n- <line>"). Empty for most: the llama prompt, and its KV prefix, must not change.
   */
  promptRules() { return []; }

  /** How busy the server is now, when it can tell: { busy, total } slots, else null (an API). */
  serverLoad() { return null; }

  /** Whether this client has what it needs to be selected (a URL, an API key). */
  configured() { return false; }

  /** Whether the model answers now (short timeouts). Never throws: false when it cannot tell. */
  async ping() { return false; }

  /** The model's name for notes and exports (Obsidian frontmatter): a model id, or what the server reports. */
  async modelName() { return this.model || this.label; }

  /** Whether a round that used `usage.completion_tokens` stopped at this client's per-answer cap. */
  hitCompletionCap(usage) {
    const cap = this.maxCompletionTokens;
    return cap > 0 && (usage?.completion_tokens || 0) >= cap;
  }
}

/**
 * The text a prompt holds and the overhead the chat template and images add, for counting.
 * Retained reasoning is rendered into the prompt by the chat template, so it is counted too —
 * otherwise the measured size drifts below the real one and the wind-down fires late. Pure.
 */
export function promptText(messages) {
  let text = '';
  let images = 0;
  for (const m of messages) {
    if (m.reasoning_content) text += m.reasoning_content + '\n';
    if (typeof m.content === 'string') { text += m.content + '\n'; continue; }
    for (const part of m.content || []) {
      if (part.type === 'text') text += part.text + '\n';
      else if (part.type === 'image_url' || part.type === 'image') images++;
    }
  }
  const overhead = messages.length * 4 + images * 800;  // chat template + rough per-image cost
  return { text, overhead };
}

/** chars ÷ 3.5 plus overhead: the estimate when a model type cannot count exactly. Pure. */
export function estimateTokens(messages) {
  const { text, overhead } = promptText(messages);
  return Math.ceil(text.length / 3.5) + overhead;
}

// Why a request never reached the server, in words, by Node's error code. A model type may
// override entries where it can say more (llama-server: "the server is not running").
const NETWORK_REASONS = {
  ECONNREFUSED: 'the connection was refused',
  ECONNRESET: 'the connection was cut',
  UND_ERR_SOCKET: 'the connection was cut',
  ENOTFOUND: 'the host name does not resolve',
  EAI_AGAIN: 'the host name does not resolve',
  ETIMEDOUT: 'the connection timed out',
  UND_ERR_CONNECT_TIMEOUT: 'the connection timed out',
  EHOSTUNREACH: 'the host is unreachable',
  ENETUNREACH: 'the network is unreachable',
};

/**
 * Node's fetch reports every network failure as "fetch failed" with the reason on `cause`.
 * Returns { code, why } for such an error, null for anything else (aborts, HTTP errors). Pure.
 */
export function networkFailure(err, reasons = {}) {
  if (!err || err.name === 'AbortError' || err.message !== 'fetch failed') return null;
  const code = err.cause?.code || err.cause?.errors?.[0]?.code || '';
  const why = reasons[code] || NETWORK_REASONS[code] || err.cause?.message || 'network error';
  return { code, why };
}
