// Calls with a `target` (docs/dev/AGENTS_DESIGN.md) — now clientFor(target), spelled through test/helpers/selectedModel.js: no target =
// the model in use (Models), a target = that model for this call only.
// fetch is stubbed: nothing leaves the machine.
import { test, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { resolveTarget, clientFor, modelStore } from '../src/services/models/index.js';
import { useTestModels, selectModel, resetModels, LLAMA_URL, TEST_KEY } from './helpers/models.js';
import { streamChatCompletion, collectChatCompletion, countPromptTokens, modelSeesImages } from './helpers/selectedModel.js';
import { toolFormat } from './helpers/selectedModel.js';

const realFetch = globalThis.fetch;
beforeEach(() => { useTestModels(); });
afterEach(() => { globalThis.fetch = realFetch; });
after(resetModels);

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

test('resolveTarget: none = the model in use; an id, a kind or an override wins', () => {
  selectModel('llama');
  assert.equal(resolveTarget().id, 'llama');
  assert.equal(resolveTarget({ kind: 'claude' }).model, 'claude-sonnet-5-5');
  assert.equal(resolveTarget({ kind: 'claude', model: 'claude-haiku-5-5' }).model, 'claude-haiku-5-5');
  selectModel('claude');
  assert.equal(resolveTarget().id, 'claude');
  assert.equal(resolveTarget({ kind: 'llama' }).id, 'llama');
  // By id, as the switch and (next) agents name them; a name Models lacks is an error, not a fallback.
  const { model: opus } = modelStore().add({ kind: 'claude', name: 'Opus', model: 'claude-opus-5-5', secret: 'anthropic' });
  assert.equal(resolveTarget('opus').model, 'claude-opus-5-5');
  assert.equal(resolveTarget({ id: opus.id }).name, 'Opus');
  assert.throws(() => resolveTarget({ id: 'gone' }), /no model "gone" in Models/);
  // A kind: the entry with that id first, else the first of the type, else the type's defaults.
  modelStore().setActive('opus');
  modelStore().remove('claude');
  assert.equal(resolveTarget({ kind: 'claude' }).id, 'opus');
  modelStore().remove('llama');
  assert.deepEqual([resolveTarget({ kind: 'llama' }).url, resolveTarget({ kind: 'llama' }).secret], [LLAMA_URL, null]);
});

test('resolveTarget: another address for this call drops the key — it is never sent to a server it was not given for', () => {
  modelStore().update('llama', {}, { apiKey: 'llama-key' });
  assert.equal(resolveTarget({ kind: 'llama' }).secret, 'llama');
  const elsewhere = resolveTarget({ kind: 'llama', url: 'http://gpu2:8080' });
  assert.deepEqual([elsewhere.url, elsewhere.secret], ['http://gpu2:8080', null]);
  assert.equal(resolveTarget({ kind: 'llama', url: LLAMA_URL }).secret, 'llama', 'the same address keeps it');
});

test('clients read the key from the store on each request: a replaced key is used at once', async () => {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => { calls.push(init.headers); return new Response('{}', { status: 200 }); };
  const claude = clientFor({ kind: 'claude' });
  await claude.complete(msgs).catch(() => {});
  modelStore().secrets.set('anthropic', 'sk-new-key');
  await clientFor({ kind: 'claude' }).complete(msgs).catch(() => {});
  assert.deepEqual(calls.map(h => h['x-api-key']), [TEST_KEY, 'sk-new-key']);
  assert.equal(clientFor({ kind: 'claude' }), claude, 'the same client: the entry did not change');
  // llama-server with --api-key: the key goes as a Bearer token; without one, no header.
  calls.length = 0;
  await clientFor({ kind: 'llama' }).complete(msgs).catch(() => {});
  modelStore().update('llama', {}, { apiKey: 'llama-key' });
  await clientFor({ kind: 'llama' }).complete(msgs).catch(() => {});
  assert.deepEqual(calls.map(h => h.Authorization), [undefined, 'Bearer llama-key']);
});

test('stream: no target goes to llama-server, as before', async () => {
  selectModel('llama');
  const calls = stubFetch();
  const r = await streamChatCompletion(msgs);
  assert.equal(r.backend, 'llama');
  assert.equal(calls[0].url, `${LLAMA_URL}/v1/chat/completions`);
});

test('stream: a Claude target goes to Anthropic with its model while the chat is local', async () => {
  selectModel('llama');
  const calls = stubFetch();
  const r = await streamChatCompletion(msgs, { target: { kind: 'claude', model: 'claude-haiku-5-5' } });
  assert.equal(r.backend, 'claude');
  assert.equal(calls[0].url, 'https://api.anthropic.com/v1/messages');
  assert.equal(calls[0].body.model, 'claude-haiku-5-5');
  assert.deepEqual(calls[0].body.system, [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }]);
});

test('stream: a llama target goes local while the chat is on Claude', async () => {
  selectModel('claude');
  const calls = stubFetch();
  const r = await streamChatCompletion(msgs, { target: { kind: 'llama' } });
  assert.equal(r.backend, 'llama');
  assert.equal(calls[0].url, `${LLAMA_URL}/v1/chat/completions`);
});

test('collect: no target on the Claude backend uses the entry\'s model, as before', async () => {
  selectModel('claude');
  const calls = stubFetch({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 3, output_tokens: 1 } });
  const r = await collectChatCompletion(msgs);
  assert.equal(r.content, 'ok');
  assert.equal(calls[0].body.model, 'claude-sonnet-5-5');
});

test('collect: a Claude target with its own model', async () => {
  selectModel('llama');
  const calls = stubFetch({ content: [{ type: 'text', text: 'ok' }] });
  await collectChatCompletion(msgs, { target: { kind: 'claude', model: 'claude-opus-5-5' } });
  assert.equal(calls[0].url, 'https://api.anthropic.com/v1/messages');
  assert.equal(calls[0].body.model, 'claude-opus-5-5');
});

test('countPromptTokens: a Claude target estimates without asking llama-server', async () => {
  selectModel('llama');
  const calls = stubFetch({ tokens: [1, 2, 3] });
  const n = await countPromptTokens(msgs, { target: { kind: 'claude' } });
  assert.equal(calls.length, 0);
  assert.ok(n > 0);
  // No target on the llama backend still asks /tokenize.
  await countPromptTokens(msgs);
  assert.equal(calls[0].url, `${LLAMA_URL}/tokenize`);
});

test('modelSeesImages: a Claude target sees images without a request', async () => {
  selectModel('llama');
  let asked = 0;
  assert.equal(await modelSeesImages({ target: { kind: 'claude' }, fetchImpl: async () => { asked++; } }), true);
  assert.equal(asked, 0);
});

test('toolFormat: a Claude target is json whatever the local model writes', () => {
  selectModel('llama');
  assert.equal(toolFormat({ kind: 'claude' }), 'json');
  selectModel('claude');
  assert.equal(toolFormat(), 'json');
});
