// Calls with a `target` (AGENTS.MD) — now clientFor(target), spelled through test/helpers/selectedModel.js: no target =
// the app's selected model (config.llm.backend), a target = that model for this call only.
// fetch is stubbed: nothing leaves the machine.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import config from '../src/config.js';
import { resolveTarget } from '../src/services/models/index.js';
import { streamChatCompletion, collectChatCompletion, countPromptTokens, modelSeesImages } from './helpers/selectedModel.js';
import { toolFormat } from './helpers/selectedModel.js';

const realFetch = globalThis.fetch;
const realBackend = config.llm.backend;
afterEach(() => { globalThis.fetch = realFetch; config.llm.backend = realBackend; });

/** Records each request and answers with an empty OK body. */
function stubFetch(json = {}) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null });
    return new Response(JSON.stringify(json), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  return calls;
}

const msgs = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }];

test('resolveTarget: none = the selected backend; a target wins', () => {
  config.llm.backend = 'llama';
  assert.deepEqual(resolveTarget(), { kind: 'llama' });
  assert.deepEqual(resolveTarget({ kind: 'claude' }), { kind: 'claude', model: config.claude.model });
  assert.deepEqual(resolveTarget({ kind: 'claude', model: 'claude-haiku-5-5' }), { kind: 'claude', model: 'claude-haiku-5-5' });
  config.llm.backend = 'claude';
  assert.deepEqual(resolveTarget(), { kind: 'claude', model: config.claude.model });
  assert.deepEqual(resolveTarget({ kind: 'llama' }), { kind: 'llama' });
});

test('stream: no target goes to llama-server, as before', async () => {
  config.llm.backend = 'llama';
  const calls = stubFetch();
  const r = await streamChatCompletion(msgs);
  assert.equal(r.backend, 'llama');
  assert.equal(calls[0].url, `${config.llama.baseUrl}/v1/chat/completions`);
});

test('stream: a Claude target goes to Anthropic with its model while the chat is local', async () => {
  config.llm.backend = 'llama';
  const calls = stubFetch();
  const r = await streamChatCompletion(msgs, { target: { kind: 'claude', model: 'claude-haiku-5-5' } });
  assert.equal(r.backend, 'claude');
  assert.equal(calls[0].url, 'https://api.anthropic.com/v1/messages');
  assert.equal(calls[0].body.model, 'claude-haiku-5-5');
  assert.deepEqual(calls[0].body.system, [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }]);
});

test('stream: a llama target goes local while the chat is on Claude', async () => {
  config.llm.backend = 'claude';
  const calls = stubFetch();
  const r = await streamChatCompletion(msgs, { target: { kind: 'llama' } });
  assert.equal(r.backend, 'llama');
  assert.equal(calls[0].url, `${config.llama.baseUrl}/v1/chat/completions`);
});

test('collect: no target on the Claude backend uses CLAUDE_MODEL, as before', async () => {
  config.llm.backend = 'claude';
  const calls = stubFetch({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 3, output_tokens: 1 } });
  const r = await collectChatCompletion(msgs);
  assert.equal(r.content, 'ok');
  assert.equal(calls[0].body.model, config.claude.model);
});

test('collect: a Claude target with its own model', async () => {
  config.llm.backend = 'llama';
  const calls = stubFetch({ content: [{ type: 'text', text: 'ok' }] });
  await collectChatCompletion(msgs, { target: { kind: 'claude', model: 'claude-opus-5-5' } });
  assert.equal(calls[0].url, 'https://api.anthropic.com/v1/messages');
  assert.equal(calls[0].body.model, 'claude-opus-5-5');
});

test('countPromptTokens: a Claude target estimates without asking llama-server', async () => {
  config.llm.backend = 'llama';
  const calls = stubFetch({ tokens: [1, 2, 3] });
  const n = await countPromptTokens(msgs, { target: { kind: 'claude' } });
  assert.equal(calls.length, 0);
  assert.ok(n > 0);
  // No target on the llama backend still asks /tokenize.
  await countPromptTokens(msgs);
  assert.equal(calls[0].url, `${config.llama.baseUrl}/tokenize`);
});

test('modelSeesImages: a Claude target sees images without a request', async () => {
  config.llm.backend = 'llama';
  let asked = 0;
  assert.equal(await modelSeesImages({ target: { kind: 'claude' }, fetchImpl: async () => { asked++; } }), true);
  assert.equal(asked, 0);
});

test('toolFormat: a Claude target is json whatever the local model writes', () => {
  config.llm.backend = 'llama';
  assert.equal(toolFormat({ kind: 'claude' }), 'json');
  config.llm.backend = 'claude';
  assert.equal(toolFormat(), 'json');
});
