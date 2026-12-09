// llama-server (llama.cpp), OpenAI-compatible /v1/chat/completions. One client per server URL.
import config from '../../config.js';
import { noteProps } from '../toolFormat.js';
import { recordTimings } from '../llamaDashboard.js';
import { ModelClient, promptText } from './ModelClient.js';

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

export class LlamaClient extends ModelClient {
  constructor({ url }) {
    super();
    this.url = url;
    this.vision = { at: 0, value: false };   // /props modalities.vision, read at most once a minute
  }

  get kind() { return 'llama'; }
  get label() { return 'llama.cpp'; }
  get maxCompletionTokens() { return config.llama.maxCompletionTokens; }

  fetch(path, init) {
    return fetch(`${this.url}${path}`, init)
      .catch(err => { throw describeLlamaFetchError(err, this.url); });
  }

  async request(messages, { slotId, signal } = {}) {
    const body = { messages, stream: true };
    // Pins the request to the conversation's slot. Measured 2026-11-14 (llama.cpp build 11719): with
    // the default 4 slots (one shared KV pool) a named slot re-processed the whole prompt whenever
    // another conversation had run in between; with --parallel 1 it made no difference, the server's
    // RAM prompt cache restored the conversation either way. See CLAUDE.md "Slots, window and VRAM".
    if (slotId != null) body.id_slot = slotId;
    // Bound one answer (reasoning + content). Without it a runaway generation ends only at the
    // context wall; with it, finish_reason "length" arrives after LLAMA_MAX_COMPLETION_TOKENS.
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
    return res;
  }

  async *chunks(response) {
    yield* parseLlamaSSE(response);
  }

  async complete(messages, { slotId, signal, maxTokens, temperature } = {}) {
    const body = {
      messages,
      stream: false,
      chat_template_kwargs: { enable_thinking: false },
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

  // What /props reports (a model loaded with its vision projector says `modalities.vision`);
  // asked at most once a minute, false when it cannot be asked.
  async seesImages({ now = Date.now(), fetchImpl = fetch } = {}) {
    if (now - this.vision.at < 60_000) return this.vision.value;
    let value = false;
    try {
      const res = await fetchImpl(`${this.url}/props`, { signal: AbortSignal.timeout(3000) });
      const props = await res.json();
      noteProps(props);   // same answer tells the tool-call format (services/toolFormat.js)
      value = !!props?.modalities?.vision;
    } catch { /* not reachable: treat as no */ }
    this.vision = { at: now, value };
    return value;
  }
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
