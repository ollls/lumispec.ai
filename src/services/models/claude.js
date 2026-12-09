// Claude through the Anthropic Messages API. One client per model.
import config from '../../config.js';
import { ModelClient, networkFailure } from './ModelClient.js';

const API_URL = 'https://api.anthropic.com/v1/messages';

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

export class ClaudeClient extends ModelClient {
  constructor({ model }) {
    super();
    this.model = model;
  }

  get kind() { return 'claude'; }
  get label() { return `Claude · ${this.model}`; }
  get remote() { return true; }
  get dataRecipient() { return 'Anthropic'; }
  get backendLabel() { return 'Claude'; }
  get maxCompletionTokens() { return config.claude.maxTokens; }
  get maxCompletionTokensSetting() { return 'CLAUDE_MAX_TOKENS'; }

  /** The request body shared by stream and complete: system split out, roles merged, images converted. */
  body(messages, { maxTokens, stream }) {
    const { system, messages: msgs } = extractSystemMessage(messages);
    const body = {
      model: this.model,
      max_tokens: maxTokens,
      stream,
      messages: convertVision(mergeConsecutiveRoles(msgs)),
    };
    if (system) body.system = system;
    return body;
  }

  async post(body, signal) {
    const res = await fetch(API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': config.claude.apiKey,
        'anthropic-version': '2023-06-01',
      },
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
  async request(messages, { signal } = {}) {
    return this.post(this.body(messages, { maxTokens: config.claude.maxTokens, stream: true }), signal);
  }

  async *chunks(response) {
    yield* parseClaudeSSE(response);
  }

  // temperature is never sent: current Claude models reject it (Opus 5.5 always, Sonnet 5.5 and
  // Haiku 5.5 for any non-default value), so the low temperatures that Books, the wiki and
  // decompose ask of llama-server would turn into 400s here.
  async complete(messages, { signal, maxTokens } = {}) {
    const res = await this.post(this.body(messages, { maxTokens: maxTokens || config.claude.maxTokens, stream: false }), signal);
    const json = await res.json();
    const textBlock = json.content?.find(b => b.type === 'text');
    const content = textBlock?.text || '';
    const u = json.usage;
    const usage = u ? {
      prompt_tokens: u.input_tokens || 0,
      completion_tokens: u.output_tokens || 0,
      total_tokens: (u.input_tokens || 0) + (u.output_tokens || 0),
    } : null;
    return { content, usage };
  }

  // countTokens: the base class estimate (no tokenizer request).

  async seesImages() { return true; }

  /** CLAUDE_MAX_CONTEXT (default 200,000): a budget the app chooses, below the model's own window. */
  contextLimit() { return config.claude.maxContext; }

  // Tool calls: the prompt-based JSON protocol (base class toolFormat()).
  toolFormatInfo() { return { format: 'json', source: 'Claude backend' }; }

  // Claude writes its trained <invoke>/<parameter> syntax when not told otherwise (the parser reads
  // it, but the round still streams as raw XML). 2026-11-04.
  promptRules() {
    return ['Do NOT use <invoke>, <parameter>, <function_calls> or any native function-calling syntax. Only <tool_call> JSON blocks execute here.'];
  }

  async modelName() { return this.model; }

  configured() { return !!config.claude.apiKey; }

  /**
   * An empty request (no messages, 1 token, 5 s): the API answers 400 for the empty request when
   * the key is good, 401/403 when it is not. Nothing is generated or billed.
   */
  async ping({ fetchImpl = fetch } = {}) {
    try {
      const res = await fetchImpl(API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': config.claude.apiKey,
          'anthropic-version': '2023-06-01',
        },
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
  const state = { inputTokens: 0, stopped: false };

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
    state.inputTokens = parsed.message?.usage?.input_tokens || 0;
  } else if (eventType === 'content_block_delta') {
    const delta = parsed.delta;
    if (delta?.type === 'text_delta' && delta.text) {
      yield { choices: [{ delta: { content: delta.text } }] };
    }
  } else if (eventType === 'message_delta') {
    const outputTokens = parsed.usage?.output_tokens || 0;
    yield {
      choices: [{ delta: {}, finish_reason: finishReasonOf(parsed.delta?.stop_reason) }],
      usage: {
        prompt_tokens: state.inputTokens,
        completion_tokens: outputTokens,
        total_tokens: state.inputTokens + outputTokens,
      },
    };
  } else if (eventType === 'message_stop') {
    state.stopped = true;
  }
}
