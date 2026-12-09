// Claude through the Anthropic Messages API. One client per model.
import config from '../../config.js';
import { ModelClient } from './ModelClient.js';

const API_URL = 'https://api.anthropic.com/v1/messages';

export class ClaudeClient extends ModelClient {
  constructor({ model }) {
    super();
    this.model = model;
  }

  get kind() { return 'claude'; }
  get label() { return `Claude · ${this.model}`; }
  get remote() { return true; }
  get maxCompletionTokens() { return config.claude.maxTokens; }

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
    });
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

  // temperature is not sent (pinned as a quirk in test/llmCharacterization.test.js).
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

/** Anthropic's event stream, converted to OpenAI-style chunks (text deltas and a final usage). */
async function* parseClaudeSSE(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let inputTokens = 0;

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
          inputTokens = parsed.message?.usage?.input_tokens || 0;
        } else if (eventType === 'content_block_delta') {
          const delta = parsed.delta;
          if (delta?.type === 'text_delta' && delta.text) {
            yield { choices: [{ delta: { content: delta.text } }] };
          }
        } else if (eventType === 'message_delta') {
          const outputTokens = parsed.usage?.output_tokens || 0;
          yield {
            usage: {
              prompt_tokens: inputTokens,
              completion_tokens: outputTokens,
              total_tokens: inputTokens + outputTokens,
            },
          };
        } else if (eventType === 'message_stop') {
          return;
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}
