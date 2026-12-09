// The abstract model client (modelclient.md). One subclass per model type knows everything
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
  /** True when prompts leave the machine. */
  get remote() { return false; }
  /** Generated tokens one answer may use (reasoning + content); 0 = no cap. */
  get maxCompletionTokens() { return 0; }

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

  /** Send a prompt and iterate its normalized chunks. opts: { slotId, signal }. */
  async *stream(messages, opts = {}) {
    yield* this.chunks(await this.request(messages, opts));
  }

  /** One non-streaming answer → { content, usage }. opts: { slotId, signal, maxTokens, temperature }. */
  async complete(_messages, _opts) { throw new Error(`${this.kind}: complete() not implemented`); }

  /** Size of a prompt in tokens. Default: the character estimate; a type that can count exactly overrides it. */
  async countTokens(messages) { return estimateTokens(messages); }

  /** Whether the model reads images. opts (tests): { now, fetchImpl }. */
  async seesImages(_opts) { return false; }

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
