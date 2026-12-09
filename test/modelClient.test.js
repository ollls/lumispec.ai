// services/models/ (modelclient.md, phase 1): clientFor() and what each client knows about its
// own model type. The request/response details are pinned in test/llmCharacterization.test.js
// through the free functions, which delegate here. fetch is stubbed.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import config from '../src/config.js';
import {
  clientFor, _resetClientsForTests, ModelClient, LlamaClient, ClaudeClient, estimateTokens, promptText, networkFailure,
} from '../src/services/models/index.js';

const saved = {
  fetch: globalThis.fetch, backend: config.llm.backend, model: config.claude.model,
  llamaCap: config.llama.maxCompletionTokens, claudeMax: config.claude.maxTokens,
};
afterEach(() => {
  globalThis.fetch = saved.fetch;
  config.llm.backend = saved.backend;
  config.claude.model = saved.model;
  config.llama.maxCompletionTokens = saved.llamaCap;
  config.claude.maxTokens = saved.claudeMax;
  _resetClientsForTests();
});

const sse = (text) => new Response(new ReadableStream({
  start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); },
}), { status: 200 });
async function collect(iter) { const out = []; for await (const c of iter) out.push(c); return out; }

test('clientFor: no target follows the backend switch at call time', () => {
  config.llm.backend = 'llama';
  assert.ok(clientFor() instanceof LlamaClient);
  config.llm.backend = 'claude';
  assert.ok(clientFor() instanceof ClaudeClient);
  assert.equal(clientFor().model, config.claude.model);
  config.claude.model = 'claude-haiku-5-5';
  assert.equal(clientFor().model, 'claude-haiku-5-5', 'a changed CLAUDE_MODEL is followed too');
});

test('clientFor: one cached instance per llama URL and per Claude model', () => {
  config.llm.backend = 'llama';
  assert.equal(clientFor(), clientFor());
  assert.equal(clientFor(), clientFor({ kind: 'llama' }));
  assert.equal(clientFor().url, config.llama.baseUrl);
  const other = clientFor({ kind: 'llama', url: 'http://gpu2:8080' });
  assert.notEqual(other, clientFor());
  assert.equal(other.url, 'http://gpu2:8080');
  assert.equal(other, clientFor({ kind: 'llama', url: 'http://gpu2:8080' }));
  const opus = clientFor({ kind: 'claude', model: 'claude-opus-5-5' });
  assert.equal(opus, clientFor({ kind: 'claude', model: 'claude-opus-5-5' }));
  assert.notEqual(opus, clientFor({ kind: 'claude', model: 'claude-haiku-5-5' }));
});

test('clientFor: an unknown kind is llama-server, as before', () => {
  assert.ok(clientFor({ kind: 'something' }) instanceof LlamaClient);
});

test('kind, label, remote and per-answer cap belong to each client', () => {
  config.llama.maxCompletionTokens = 24576;
  config.claude.maxTokens = 8192;
  const llama = clientFor({ kind: 'llama' });
  const claude = clientFor({ kind: 'claude', model: 'claude-sonnet-5-5' });
  assert.deepEqual([llama.kind, llama.label, llama.remote, llama.maxCompletionTokens, llama.maxCompletionTokensSetting],
    ['llama', 'llama.cpp', false, 24576, 'LLAMA_MAX_COMPLETION_TOKENS']);
  assert.deepEqual([claude.kind, claude.label, claude.remote, claude.maxCompletionTokens, claude.maxCompletionTokensSetting],
    ['claude', 'Claude · claude-sonnet-5-5', true, 8192, 'CLAUDE_MAX_TOKENS']);
  assert.equal(llama.hitCompletionCap({ completion_tokens: 24576 }), true);
  assert.equal(claude.hitCompletionCap({ completion_tokens: 8192 }), true);
  assert.equal(claude.hitCompletionCap({ completion_tokens: 8191 }), false);
  config.llama.maxCompletionTokens = 0;
  assert.equal(llama.hitCompletionCap({ completion_tokens: 1e6 }), false, '0 disables the cap');
});

test('stream(): request and parse in one, llama', async () => {
  globalThis.fetch = async () => sse('data: {"choices":[{"delta":{"content":"a"}}]}\n\ndata: [DONE]\n\n');
  assert.deepEqual(await collect(clientFor({ kind: 'llama' }).stream([{ role: 'user', content: 'x' }])),
    [{ choices: [{ delta: { content: 'a' } }] }]);
});

test('stream(): request and parse in one, Claude', async () => {
  globalThis.fetch = async () => sse('event: content_block_delta\ndata: {"delta":{"type":"text_delta","text":"b"}}\n\nevent: message_stop\ndata: {}\n\n');
  assert.deepEqual(await collect(clientFor({ kind: 'claude', model: 'm' }).stream([{ role: 'user', content: 'x' }])),
    [{ choices: [{ delta: { content: 'b' } }] }]);
});

test('vision readings are kept per llama server', async () => {
  const a = clientFor({ kind: 'llama', url: 'http://a:1' });
  const b = clientFor({ kind: 'llama', url: 'http://b:1' });
  const props = (vision) => async (url) => new Response(JSON.stringify({ modalities: { vision }, url: String(url) }));
  assert.equal(await a.seesImages({ now: 1e12, fetchImpl: props(true) }), true);
  assert.equal(await b.seesImages({ now: 1e12, fetchImpl: props(false) }), false);
  assert.equal(await a.seesImages({ now: 1e12 + 1000, fetchImpl: props(false) }), true, 'a: still cached');
});

test('countTokens: the base estimate; llama asks its own server', async () => {
  const msgs = [{ role: 'user', content: 'x'.repeat(35) }];
  assert.equal(estimateTokens(msgs), 11 + 4);
  assert.deepEqual(promptText(msgs), { text: 'x'.repeat(35) + '\n', overhead: 4 });
  assert.equal(await clientFor({ kind: 'claude', model: 'm' }).countTokens(msgs), 15);
  const urls = [];
  globalThis.fetch = async (url) => { urls.push(String(url)); return new Response('{"tokens":[1,2]}'); };
  assert.equal(await clientFor({ kind: 'llama', url: 'http://gpu2:8080' }).countTokens(msgs), 2 + 4);
  assert.deepEqual(urls, ['http://gpu2:8080/tokenize']);
});

test('networkFailure: shared reasons, a type\'s own words win, non-network errors are null', () => {
  const failed = (code) => Object.assign(new TypeError('fetch failed'), { cause: { code } });
  assert.deepEqual(networkFailure(failed('ENETUNREACH')), { code: 'ENETUNREACH', why: 'the network is unreachable' });
  assert.deepEqual(networkFailure(failed('ECONNREFUSED'), { ECONNREFUSED: 'nobody home' }), { code: 'ECONNREFUSED', why: 'nobody home' });
  assert.equal(networkFailure(new Error('boom')), null);
  assert.equal(networkFailure(Object.assign(new Error('fetch failed'), { name: 'AbortError' })), null);
});

test('ModelClient is abstract: an unimplemented type says which method is missing', async () => {
  class Half extends ModelClient { get kind() { return 'half'; } }
  const h = new Half();
  await assert.rejects(h.request([]), /half: request\(\) not implemented/);
  await assert.rejects(h.complete([]), /half: complete\(\) not implemented/);
  await assert.rejects(collect(h.chunks(null)), /half: chunks\(\) not implemented/);
  assert.equal(await h.seesImages(), false);
  assert.equal(h.label, 'half');
  assert.equal(h.remote, false);
  assert.equal(h.hitCompletionCap({ completion_tokens: 1e6 }), false);
  assert.throws(() => new ModelClient().kind, /not implemented/);
});
