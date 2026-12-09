// Phase 0 of the ModelClient migration (modelclient.md): today's behaviour of services/llm.js,
// pinned before it moves into services/models/. Every later phase must keep this file passing
// unchanged — request bodies, URLs, headers, chunk sequences, token counts, caches and error
// wording. fetch is stubbed: nothing leaves the machine.
//
// Some pins record quirks, not intentions (marked "quirk"): they are kept so a phase that changes
// one does it on purpose, with this file edited in the same commit.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import config from '../src/config.js';
import {
  streamChatCompletion, collectChatCompletion, parseSSEChunks, countPromptTokens,
  modelSeesImages, describeLlamaFetchError, hitCompletionCap,
} from '../src/services/llm.js';
import { toolFormat, _resetToolFormatForTests } from '../src/services/toolFormat.js';

const saved = {
  fetch: globalThis.fetch,
  backend: config.llm.backend,
  llamaCap: config.llama.maxCompletionTokens,
  claudeMax: config.claude.maxTokens,
  claudeKey: config.claude.apiKey,
  claudeModel: config.claude.model,
  toolCallFormat: config.toolCallFormat,
};
afterEach(() => {
  globalThis.fetch = saved.fetch;
  config.llm.backend = saved.backend;
  config.llama.maxCompletionTokens = saved.llamaCap;
  config.claude.maxTokens = saved.claudeMax;
  config.claude.apiKey = saved.claudeKey;
  config.claude.model = saved.claudeModel;
  config.toolCallFormat = saved.toolCallFormat;
});

/** Records every request (url, method, headers, parsed body, signal) and answers `reply()`. */
function stubFetch(reply = () => json({})) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({
      url: String(url),
      method: init.method,
      headers: init.headers,
      body: init.body ? JSON.parse(init.body) : null,
      signal: init.signal,
    });
    return reply(calls.length);
  };
  return calls;
}
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

/** A Response whose body arrives in the given pieces (to cross event boundaries mid-line). */
function streamed(pieces) {
  const enc = new TextEncoder();
  return new Response(new ReadableStream({
    start(c) { for (const p of pieces) c.enqueue(enc.encode(p)); c.close(); },
  }), { status: 200 });
}
async function collect(iter) { const out = []; for await (const c of iter) out.push(c); return out; }

const CLAUDE_URL = 'https://api.anthropic.com/v1/messages';
const llamaUrl = (p) => `${config.llama.baseUrl}${p}`;

// A conversation with everything the Claude path rewrites: a system message, two user messages
// in a row (merged), retained reasoning (dropped), a data-URL image (converted) and a non-data
// image (left alone).
const RICH = [
  { role: 'system', content: 'SYS' },
  { role: 'user', content: 'one' },
  { role: 'user', content: [{ type: 'text', text: 'two' }] },
  { role: 'assistant', content: 'answer', reasoning_content: 'thinking' },
  { role: 'user', content: [
    { type: 'text', text: 'look' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
    { type: 'image_url', image_url: { url: 'https://example.com/x.png' } },
  ] },
];

// ── llama-server: streaming ──────────────────────────────

test('llama stream: URL, method, headers and body; slot and cap included', async () => {
  config.llm.backend = 'llama';
  config.llama.maxCompletionTokens = 24576;
  const calls = stubFetch();
  const signal = new AbortController().signal;
  const r = await streamChatCompletion(RICH, { slotId: 2, signal });
  assert.equal(r.backend, 'llama');
  assert.ok(r.response instanceof Response);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, llamaUrl('/v1/chat/completions'));
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].headers, { 'Content-Type': 'application/json' });
  assert.equal(calls[0].signal, signal);
  // Messages go as given: reasoning_content kept, nothing merged or converted.
  assert.deepEqual(calls[0].body, { messages: RICH, stream: true, id_slot: 2, max_tokens: 24576 });
  assert.deepEqual(Object.keys(calls[0].body), ['messages', 'stream', 'id_slot', 'max_tokens']);
});

test('llama stream: slot 0 is sent; no slot and a 0 cap leave both out', async () => {
  config.llm.backend = 'llama';
  config.llama.maxCompletionTokens = 0;
  const calls = stubFetch();
  await streamChatCompletion(RICH, { slotId: 0 });
  await streamChatCompletion(RICH);
  await streamChatCompletion(RICH, { slotId: null });
  assert.deepEqual(calls[0].body, { messages: RICH, stream: true, id_slot: 0 });
  assert.deepEqual(calls[1].body, { messages: RICH, stream: true });
  assert.deepEqual(calls[2].body, { messages: RICH, stream: true });
});

test('llama stream: an HTTP error throws with status and body text', async () => {
  config.llm.backend = 'llama';
  stubFetch(() => new Response('{"error":"exceed_context_size_error"}', { status: 400 }));
  await assert.rejects(streamChatCompletion(RICH), { message: 'llama-server 400: {"error":"exceed_context_size_error"}' });
});

test('llama stream and collect: a refused connection is described in words', async () => {
  config.llm.backend = 'llama';
  globalThis.fetch = async () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; throw e; };
  const expected = `llama-server is not reachable at ${config.llama.baseUrl} (nothing is listening there: the server is not running, or was stopped during this turn, ECONNREFUSED). Start it again and resend.`;
  await assert.rejects(streamChatCompletion(RICH), { message: expected });
  await assert.rejects(collectChatCompletion(RICH), { message: expected });
});

// ── llama-server: non-streaming ──────────────────────────

test('llama collect: body has thinking off; maxTokens, slot and temperature only when given', async () => {
  config.llm.backend = 'llama';
  config.llama.maxCompletionTokens = 24576;   // not applied to collect
  const calls = stubFetch(() => json({ choices: [{ message: { content: 'hi' } }] }));
  await collectChatCompletion(RICH, { slotId: 1, maxTokens: 300, temperature: 0.1 });
  await collectChatCompletion(RICH);
  await collectChatCompletion(RICH, { temperature: 0 });
  assert.equal(calls[0].url, llamaUrl('/v1/chat/completions'));
  assert.deepEqual(calls[0].headers, { 'Content-Type': 'application/json' });
  assert.deepEqual(calls[0].body, {
    messages: RICH, stream: false, chat_template_kwargs: { enable_thinking: false },
    max_tokens: 300, id_slot: 1, temperature: 0.1,
  });
  assert.deepEqual(Object.keys(calls[0].body), ['messages', 'stream', 'chat_template_kwargs', 'max_tokens', 'id_slot', 'temperature']);
  assert.deepEqual(calls[1].body, { messages: RICH, stream: false, chat_template_kwargs: { enable_thinking: false } });
  assert.equal(calls[2].body.temperature, 0, 'temperature 0 is sent');
});

test('llama collect: content and usage from timings, from usage, or none', async () => {
  config.llm.backend = 'llama';
  const replies = [
    json({ choices: [{ message: { content: 'A' } }], timings: { prompt_n: 10, predicted_n: 5, predicted_per_second: 50 } }),
    json({ choices: [{ message: { content: 'B' } }], usage: { prompt_tokens: 7, completion_tokens: 3 } }),
    json({ choices: [{ message: {} }] }),
    json({}),
  ];
  stubFetch((n) => replies[n - 1]);
  assert.deepEqual(await collectChatCompletion(RICH), { content: 'A', usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
  assert.deepEqual(await collectChatCompletion(RICH), { content: 'B', usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } });
  assert.deepEqual(await collectChatCompletion(RICH), { content: '', usage: null });
  assert.deepEqual(await collectChatCompletion(RICH), { content: '', usage: null });
});

test('llama collect: an HTTP error throws with status and body text', async () => {
  config.llm.backend = 'llama';
  stubFetch(() => new Response('busy', { status: 503 }));
  await assert.rejects(collectChatCompletion(RICH), { message: 'llama-server 503: busy' });
});

// ── Claude: streaming ────────────────────────────────────

const CLAUDE_PREPARED = [
  { role: 'user', content: 'one\n\ntwo' },
  { role: 'assistant', content: 'answer' },
  { role: 'user', content: [
    { type: 'text', text: 'look' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
    { type: 'image_url', image_url: { url: 'https://example.com/x.png' } },
  ] },
];
const claudeHeaders = () => ({ 'Content-Type': 'application/json', 'x-api-key': config.claude.apiKey, 'anthropic-version': '2023-06-01' });

test('Claude stream: system split, roles merged, reasoning dropped, data images converted', async () => {
  config.llm.backend = 'claude';
  config.claude.apiKey = 'sk-test';
  config.claude.model = 'claude-sonnet-5-5';
  config.claude.maxTokens = 8192;
  const calls = stubFetch();
  const signal = new AbortController().signal;
  const r = await streamChatCompletion(RICH, { slotId: 3, signal });
  assert.equal(r.backend, 'claude');
  assert.equal(calls[0].url, CLAUDE_URL);
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].headers, claudeHeaders());
  assert.equal(calls[0].signal, signal);
  // No slot, no llama cap; system last.
  assert.deepEqual(calls[0].body, { model: 'claude-sonnet-5-5', max_tokens: 8192, stream: true, messages: CLAUDE_PREPARED, system: 'SYS' });
  assert.deepEqual(Object.keys(calls[0].body), ['model', 'max_tokens', 'stream', 'messages', 'system']);
  // The caller's messages are not mutated.
  assert.equal(RICH[3].reasoning_content, 'thinking');
  assert.equal(RICH[1].content, 'one');
});

test('Claude stream: no system message → no system field; an HTTP error throws', async () => {
  config.llm.backend = 'claude';
  const calls = stubFetch();
  await streamChatCompletion([{ role: 'user', content: 'x' }]);
  assert.equal('system' in calls[0].body, false);
  stubFetch(() => new Response('overloaded', { status: 529 }));
  await assert.rejects(streamChatCompletion([{ role: 'user', content: 'x' }]), { message: 'Claude API 529: overloaded' });
});

test('Claude stream and collect: a network failure is described in words', async () => {
  config.llm.backend = 'claude';
  globalThis.fetch = async () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ENOTFOUND' }; throw e; };
  const expected = 'Claude API is not reachable at api.anthropic.com (the host name does not resolve, ENOTFOUND). Check the internet connection and resend.';
  await assert.rejects(streamChatCompletion(RICH), { message: expected });
  await assert.rejects(collectChatCompletion(RICH), { message: expected });
  // An abort passes through untouched.
  globalThis.fetch = async () => { throw Object.assign(new Error('fetch failed'), { name: 'AbortError' }); };
  await assert.rejects(streamChatCompletion(RICH), { name: 'AbortError' });
});

// ── Claude: non-streaming ────────────────────────────────

test('Claude collect: maxTokens overrides CLAUDE_MAX_TOKENS; slot and temperature are never sent (current models reject temperature)', async () => {
  config.llm.backend = 'claude';
  config.claude.apiKey = 'sk-test';
  config.claude.model = 'claude-sonnet-5-5';
  config.claude.maxTokens = 8192;
  const calls = stubFetch(() => json({ content: [{ type: 'text', text: 'ok' }] }));
  await collectChatCompletion(RICH, { slotId: 1, maxTokens: 300, temperature: 0.1 });
  await collectChatCompletion(RICH);
  assert.equal(calls[0].url, CLAUDE_URL);
  assert.deepEqual(calls[0].headers, claudeHeaders());
  assert.deepEqual(calls[0].body, { model: 'claude-sonnet-5-5', max_tokens: 300, stream: false, messages: CLAUDE_PREPARED, system: 'SYS' });
  assert.equal(calls[1].body.max_tokens, 8192);
});

test('Claude collect: first text block and normalized usage', async () => {
  config.llm.backend = 'claude';
  const replies = [
    json({ content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'T1' }, { type: 'text', text: 'T2' }], usage: { input_tokens: 12, output_tokens: 4 } }),
    json({ content: [] }),
    json({ usage: { output_tokens: 2 } }),
  ];
  stubFetch((n) => replies[n - 1]);
  assert.deepEqual(await collectChatCompletion(RICH), { content: 'T1', usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } });
  assert.deepEqual(await collectChatCompletion(RICH), { content: '', usage: null });
  assert.deepEqual(await collectChatCompletion(RICH), { content: '', usage: { prompt_tokens: 0, completion_tokens: 2, total_tokens: 2 } });
});

test('Claude collect: an HTTP error throws with status and body text', async () => {
  config.llm.backend = 'claude';
  stubFetch(() => new Response('bad key', { status: 401 }));
  await assert.rejects(collectChatCompletion(RICH), { message: 'Claude API 401: bad key' });
});

// ── Stream parsing ───────────────────────────────────────

test('parseSSEChunks llama: data lines across split reads, malformed skipped, [DONE] ends', async () => {
  const c1 = { choices: [{ delta: { reasoning_content: 'th' } }] };
  const c2 = { choices: [{ delta: { content: 'Hel' } }] };
  const c3 = { choices: [{ delta: { content: 'lo' }, finish_reason: 'stop' }], timings: { prompt_n: 9, predicted_n: 2 } };
  const text = `data: ${JSON.stringify(c1)}\n\n: keep-alive comment\n\ndata: {broken\n\ndata: ${JSON.stringify(c2)}\n\ndata: ${JSON.stringify(c3)}\n\ndata: [DONE]\n\ndata: ${JSON.stringify({ after: 'done' })}\n\n`;
  // Cut into 7-byte pieces: events and JSON straddle reads.
  const pieces = text.match(/[\s\S]{1,7}/g);
  assert.deepEqual(await collect(parseSSEChunks(streamed(pieces), 'llama')), [c1, c2, c3]);
});

test('parseSSEChunks llama: a last event without a blank line is still read; any other backend name is llama', async () => {
  const c = { choices: [{ delta: { content: 'x' } }] };
  assert.deepEqual(await collect(parseSSEChunks(streamed([`data: ${JSON.stringify(c)}`]), 'llama')), [c]);
  assert.deepEqual(await collect(parseSSEChunks(streamed([`data: ${JSON.stringify(c)}\n\n`]), undefined)), [c]);
});

const claudeEvent = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

test('parseSSEChunks Claude: text deltas become OpenAI deltas; finish reason and usage in one chunk; stop ends', async () => {
  const text = [
    claudeEvent('message_start', { message: { usage: { input_tokens: 120, output_tokens: 1 } } }),
    claudeEvent('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } }),
    claudeEvent('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } }),
    claudeEvent('ping', {}),
    claudeEvent('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'Hi ' } }),
    claudeEvent('content_block_delta', { index: 1, delta: { type: 'text_delta', text: '' } }),
    'event: content_block_delta\ndata: {broken\n\n',
    claudeEvent('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'there' } }),
    claudeEvent('content_block_stop', { index: 1 }),
    claudeEvent('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } }),
    claudeEvent('message_stop', {}),
    claudeEvent('content_block_delta', { index: 2, delta: { type: 'text_delta', text: 'after stop' } }),
  ].join('');
  const pieces = text.match(/[\s\S]{1,11}/g);
  assert.deepEqual(await collect(parseSSEChunks(streamed(pieces), 'claude')), [
    { choices: [{ delta: { content: 'Hi ' } }] },
    { choices: [{ delta: { content: 'there' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 7, total_tokens: 127 } },
  ]);
});

test('parseSSEChunks Claude: each stop reason as the finish_reason the loops read', async () => {
  const finishOf = async (stop_reason) => {
    const text = claudeEvent('message_delta', { delta: { stop_reason }, usage: { output_tokens: 1 } });
    const [chunk] = await collect(parseSSEChunks(streamed([text]), 'claude'));
    return chunk.choices[0].finish_reason;
  };
  assert.equal(await finishOf('end_turn'), 'stop');
  assert.equal(await finishOf('stop_sequence'), 'stop');
  assert.equal(await finishOf('max_tokens'), 'length', 'the cut-off notice fires on Claude too');
  assert.equal(await finishOf('refusal'), 'content_filter');
  assert.equal(await finishOf('pause_turn'), 'pause_turn');
  assert.equal(await finishOf(undefined), null);
});

test('parseSSEChunks Claude: a last event without a blank line is still read', async () => {
  const text = claudeEvent('content_block_delta', { delta: { type: 'text_delta', text: 'a' } })
    + `event: content_block_delta\ndata: ${JSON.stringify({ delta: { type: 'text_delta', text: 'b' } })}`;
  assert.deepEqual(await collect(parseSSEChunks(streamed([text]), 'claude')), [
    { choices: [{ delta: { content: 'a' } }] },
    { choices: [{ delta: { content: 'b' } }] },
  ]);
});

// ── Prompt size ──────────────────────────────────────────

// Text the counter builds: reasoning then content per message, one '\n' after each piece.
const COUNT_MSGS = [
  { role: 'system', content: 'abc' },
  { role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: 'data:x' } }, { type: 'image', source: {} }] },
  { role: 'assistant', content: 'ok', reasoning_content: 'r' },
  { role: 'user', content: null },
];
const COUNT_TEXT = 'abc\nhi\nr\nok\n';
const OVERHEAD = 4 * 4 + 2 * 800;
const FALLBACK = Math.ceil(COUNT_TEXT.length / 3.5) + OVERHEAD;

test('countPromptTokens llama: /tokenize over the joined text, plus template and image overhead', async () => {
  config.llm.backend = 'llama';
  const calls = stubFetch(() => json({ tokens: new Array(10).fill(1) }));
  assert.equal(await countPromptTokens(COUNT_MSGS), 10 + OVERHEAD);
  assert.equal(calls[0].url, llamaUrl('/tokenize'));
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].headers, { 'Content-Type': 'application/json' });
  assert.deepEqual(calls[0].body, { content: COUNT_TEXT });
});

test('countPromptTokens llama: HTTP error, network error, no tokens and empty tokens → estimate', async () => {
  config.llm.backend = 'llama';
  stubFetch(() => new Response('x', { status: 500 }));
  assert.equal(await countPromptTokens(COUNT_MSGS), FALLBACK);
  globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
  assert.equal(await countPromptTokens(COUNT_MSGS), FALLBACK);
  stubFetch(() => json({}));
  assert.equal(await countPromptTokens(COUNT_MSGS), FALLBACK);
  stubFetch(() => json({ tokens: [] }));
  assert.equal(await countPromptTokens(COUNT_MSGS), FALLBACK);
});

test('countPromptTokens Claude: the estimate, with no request', async () => {
  config.llm.backend = 'claude';
  const calls = stubFetch(() => json({ tokens: [1] }));
  assert.equal(await countPromptTokens(COUNT_MSGS), FALLBACK);
  assert.equal(calls.length, 0);
});

// ── Vision and the shared /props reading ─────────────────

test('modelSeesImages llama: /props once a minute; unreachable is no; the reading also sets the tool format', async () => {
  config.llm.backend = 'llama';
  config.toolCallFormat = 'auto';
  _resetToolFormatForTests();
  const T = 5e12;   // far from any other test's clock
  const asked = [];
  const props = (body) => async (url, init) => { asked.push({ url: String(url), timeout: !!init?.signal }); return json(body); };
  const xmlTemplate = '{{ "<function=" }}{{ name }}{{ "<parameter=" }}';
  assert.equal(await modelSeesImages({ now: T, fetchImpl: props({ modalities: { vision: true }, chat_template: xmlTemplate }) }), true);
  assert.deepEqual(asked, [{ url: llamaUrl('/props'), timeout: true }]);
  assert.equal(toolFormat(), 'xml', 'the same /props answer set the tool format');
  // Within the minute: cached, no request.
  assert.equal(await modelSeesImages({ now: T + 59_999, fetchImpl: props({ modalities: { vision: false } }) }), true);
  assert.equal(asked.length, 1);
  // After it: asked again; a failure reads as no and is itself cached for a minute.
  assert.equal(await modelSeesImages({ now: T + 60_000, fetchImpl: async () => { throw new Error('down'); } }), false);
  assert.equal(await modelSeesImages({ now: T + 61_000, fetchImpl: props({ modalities: { vision: true } }) }), false);
  assert.equal(asked.length, 1);
  assert.equal(toolFormat(), 'xml', 'an unreachable server keeps the last format');
  // No modalities → no.
  assert.equal(await modelSeesImages({ now: T + 200_000, fetchImpl: props({}) }), false);
  _resetToolFormatForTests();
});

test('modelSeesImages Claude: yes, with no request and the cache untouched', async () => {
  config.llm.backend = 'claude';
  let asked = 0;
  assert.equal(await modelSeesImages({ now: 9e12, fetchImpl: async () => { asked++; return json({}); } }), true);
  assert.equal(asked, 0);
});

// ── Errors in words ──────────────────────────────────────

test('describeLlamaFetchError: each code in words; aborts and other errors pass through', () => {
  const failed = (cause) => Object.assign(new TypeError('fetch failed'), { cause });
  const base = 'http://h:1';
  const cases = {
    ECONNREFUSED: 'nothing is listening there: the server is not running, or was stopped during this turn',
    ECONNRESET: 'the connection was cut: the server stopped or crashed while answering',
    UND_ERR_SOCKET: 'the connection was cut: the server stopped or crashed while answering',
    ENOTFOUND: 'the host name does not resolve',
    EAI_AGAIN: 'the host name does not resolve',
    ETIMEDOUT: 'the connection timed out',
    UND_ERR_CONNECT_TIMEOUT: 'the connection timed out',
    EHOSTUNREACH: 'the host is unreachable',
  };
  for (const [code, why] of Object.entries(cases)) {
    const err = failed({ code });
    const out = describeLlamaFetchError(err, base);
    assert.equal(out.message, `llama-server is not reachable at ${base} (${why}, ${code}). Start it again and resend.`);
    assert.equal(out.cause, err);
  }
  // Code inside an AggregateError's first error.
  assert.match(describeLlamaFetchError(failed({ errors: [{ code: 'ECONNREFUSED' }] }), base).message, /nothing is listening there.*ECONNREFUSED/);
  // Unknown code → the cause's message; nothing → "network error", no code.
  assert.equal(describeLlamaFetchError(failed({ code: 'EWEIRD', message: 'odd' }), base).message,
    `llama-server is not reachable at ${base} (odd, EWEIRD). Start it again and resend.`);
  assert.equal(describeLlamaFetchError(failed(undefined), base).message,
    `llama-server is not reachable at ${base} (network error). Start it again and resend.`);
  const abort = Object.assign(new Error('fetch failed'), { name: 'AbortError' });
  assert.equal(describeLlamaFetchError(abort, base), abort);
  const other = new Error('boom');
  assert.equal(describeLlamaFetchError(other, base), other);
  assert.equal(describeLlamaFetchError(null, base), null);
});

// The loops use client.hitCompletionCap() (test/modelClient.test.js); the free function keeps its
// llama default until phase 6 retires it.
test('hitCompletionCap (free function): default cap is LLAMA_MAX_COMPLETION_TOKENS, for every backend', () => {
  config.llama.maxCompletionTokens = 100;
  config.llm.backend = 'claude';
  assert.equal(hitCompletionCap({ completion_tokens: 100 }), true);
  assert.equal(hitCompletionCap({ completion_tokens: 99 }), false);
});
