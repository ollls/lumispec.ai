// services/models/ (docs/dev/MODEL_CLIENT.md, phase 1): clientFor() and what each client knows about its
// own model type. The request/response details are pinned in test/llmCharacterization.test.js
// through the free functions, which delegate here. fetch is stubbed.
import { test, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import config from '../src/config.js';
import { useTestModels, selectModel, editModel, resetModels, LLAMA_URL } from './helpers/models.js';
import { toolFormat, toolFormatInfo, noteProps } from './helpers/selectedModel.js';
import {
  clientFor, backendOptions, selectBackend, modelStore, ModelClient, LlamaClient, ClaudeClient, estimateTokens, promptText, networkFailure,
} from '../src/services/models/index.js';
import { thinkingParam } from '../src/services/models/claude.js';

const saved = { fetch: globalThis.fetch, toolCallFormat: config.toolCallFormat };
beforeEach(() => { useTestModels(); });
afterEach(() => {
  globalThis.fetch = saved.fetch;
  config.toolCallFormat = saved.toolCallFormat;
});
after(resetModels);

const sse = (text) => new Response(new ReadableStream({
  start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); },
}), { status: 200 });
async function collect(iter) { const out = []; for await (const c of iter) out.push(c); return out; }

test('clientFor: no target follows the model switch at call time', () => {
  selectModel('llama');
  assert.ok(clientFor() instanceof LlamaClient);
  selectModel('claude');
  assert.ok(clientFor() instanceof ClaudeClient);
  assert.equal(clientFor().model, 'claude-sonnet-5-5');
  editModel('claude', { model: 'claude-haiku-5-5' });
  assert.equal(clientFor().model, 'claude-haiku-5-5', 'an edit in Models (sonnet → haiku) is followed too');
});

test('clientFor: the entry\'s settings, name and key reach its client', () => {
  modelStore().add({ kind: 'claude', name: 'Claude Opus', model: 'claude-opus-5-5', maxTokens: 16000, maxContext: 500000, promptCache: false, secret: 'anthropic' });
  const opus = clientFor('claude-opus');
  assert.deepEqual([opus.model, opus.backendLabel, opus.maxCompletionTokens, opus.contextLimit(), opus.configured()],
    ['claude-opus-5-5', 'Claude Opus', 16000, 500000, true]);
  assert.equal('cache_control' in opus.body([{ role: 'user', content: 'x' }], { maxTokens: 1, stream: false }), false, 'promptCache: false');
  const second = modelStore().add({ kind: 'llama', name: 'GPU box', url: 'http://gpu2:8080', maxCompletionTokens: 0 }).model;
  const box = clientFor(second.id);
  assert.deepEqual([box.url, box.backendLabel, box.maxCompletionTokens], ['http://gpu2:8080', 'GPU box', 0]);
  assert.notEqual(box, clientFor('llama'), 'two llama-servers, two clients');
});

test('clientFor: one cached instance per entry as it is; an edit gives a new one', () => {
  selectModel('llama');
  assert.equal(clientFor(), clientFor());
  assert.equal(clientFor(), clientFor({ kind: 'llama' }));
  assert.equal(clientFor(), clientFor('llama'));
  assert.equal(clientFor().url, LLAMA_URL);
  const before = clientFor();
  editModel('llama', { maxContext: 4096 });
  assert.notEqual(clientFor(), before);
  assert.equal(clientFor().contextLimit({ slotId: 0 }) > 0, true);
  const other = clientFor({ kind: 'llama', url: 'http://gpu2:8080' });
  assert.notEqual(other, clientFor());
  assert.equal(other.url, 'http://gpu2:8080');
  assert.equal(other, clientFor({ kind: 'llama', url: 'http://gpu2:8080' }));
  const opus = clientFor({ kind: 'claude', model: 'claude-opus-5-5' });
  assert.equal(opus, clientFor({ kind: 'claude', model: 'claude-opus-5-5' }));
  assert.notEqual(opus, clientFor({ kind: 'claude', model: 'claude-haiku-5-5' }));
});

test('clientFor: an agent\'s model value is an entry id or a type; anything else is an error, never another model', () => {
  modelStore().add({ kind: 'claude', name: 'Opus', model: 'claude-opus-5-5', secret: 'anthropic' });
  assert.equal(clientFor({ kind: 'opus' }).model, 'claude-opus-5-5', 'an entry id (what the agent editor now offers)');
  assert.ok(clientFor({ kind: 'claude' }) instanceof ClaudeClient, 'a type (what agents saved before Models)');
  // Before Models an unknown value meant llama-server; now it would be the wrong model, maybe local for hosted or the reverse.
  assert.throws(() => clientFor({ kind: 'something' }), /no model "something" in Models/);
});

test('kind, label, remote and per-answer cap belong to each client', () => {
  const llama = clientFor({ kind: 'llama' });
  const claude = clientFor({ kind: 'claude', model: 'claude-sonnet-5-5' });
  assert.deepEqual([llama.kind, llama.label, llama.remote, llama.maxCompletionTokens, llama.maxCompletionTokensSetting],
    ['llama', 'llama.cpp', false, 24576, 'llama.cpp → Max answer tokens']);
  assert.deepEqual([claude.kind, claude.label, claude.remote, claude.maxCompletionTokens, claude.maxCompletionTokensSetting],
    ['claude', 'Claude · claude-sonnet-5-5', true, 8192, 'Claude → Max answer tokens']);
  assert.equal(llama.hitCompletionCap({ completion_tokens: 24576 }), true);
  assert.equal(claude.hitCompletionCap({ completion_tokens: 8192 }), true);
  assert.equal(claude.hitCompletionCap({ completion_tokens: 8191 }), false);
  editModel('llama', { maxCompletionTokens: 0 });
  assert.equal(clientFor({ kind: 'llama' }).hitCompletionCap({ completion_tokens: 1e6 }), false, '0 disables the cap');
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

const XML_TEMPLATE = '{{ "<function=" }}{{ name }}{{ "<parameter=" }}';
const propsFetch = (body, asked = []) => async (url) => { asked.push(String(url)); return new Response(JSON.stringify(body)); };

test('one /props answer gives format, vision and model name', async () => {
  config.toolCallFormat = 'auto';
  const c = clientFor({ kind: 'llama', url: 'http://p:1' });
  assert.equal(c.label, 'llama.cpp');
  const asked = [];
  const body = { chat_template: XML_TEMPLATE, modalities: { vision: true }, model_path: '/m/Qwen4-35B-A3B-UD-IQ2_XXS-00001-of-00002.gguf' };
  assert.equal(await c.seesImages({ now: 1e12, fetchImpl: propsFetch(body, asked) }), true);
  assert.equal(c.toolFormat(), 'xml');
  assert.equal(c.label, 'llama.cpp · Qwen4-35B-A3B-UD-IQ2_XXS-00001-of-00002');
  // The format reading is fresh, so a refresh within the minute asks nothing.
  assert.equal(await c.refreshToolFormat({ now: 1e12 + 1000, fetchImpl: propsFetch({}, asked) }), 'xml');
  assert.deepEqual(asked, ['http://p:1/props']);
  // An alias wins over the file name.
  c.noteProps({ model_alias: 'qwen4' });
  assert.equal(c.label, 'llama.cpp · qwen4');
  c.noteProps({ model_alias: '/models/qwen4/Qwen4-35B.gguf' });
  assert.equal(c.label, 'llama.cpp · Qwen4-35B', 'an alias that is a path shows the file name');
});

test('format readings are kept per llama server', async () => {
  config.toolCallFormat = 'auto';
  const a = clientFor({ kind: 'llama', url: 'http://a:1' });
  const b = clientFor({ kind: 'llama', url: 'http://b:1' });
  await a.refreshToolFormat({ now: 1, fetchImpl: propsFetch({ chat_template: XML_TEMPLATE }) });
  await b.refreshToolFormat({ now: 1, fetchImpl: propsFetch({ chat_template: '{{ tool_call_json }}' }) });
  assert.equal(a.toolFormat(), 'xml');
  assert.equal(b.toolFormat(), 'json');
});

test('a /props body that is not an object reads as no vision and changes no format', async () => {
  config.toolCallFormat = 'auto';
  const c = clientFor({ kind: 'llama', url: 'http://n:1' });
  await c.seesImages({ now: 1e12, fetchImpl: propsFetch({ chat_template: XML_TEMPLATE, modalities: { vision: true } }) });
  assert.equal(await c.seesImages({ now: 2e12, fetchImpl: propsFetch(null) }), false);
  assert.equal(c.toolFormat(), 'xml');
});

test('toolFormat.js delegates: target, selected backend, dashboard readings go to the configured server', () => {
  config.toolCallFormat = 'auto';
  selectModel('llama');
  noteProps({ chat_template: XML_TEMPLATE }, 5);
  assert.equal(clientFor().toolFormat(), 'xml');
  assert.equal(toolFormat(), 'xml');
  assert.equal(toolFormat({ kind: 'claude' }), 'json');
  assert.deepEqual(toolFormatInfo(), { format: 'xml', source: 'chat template' });
  selectModel('claude');
  assert.deepEqual(toolFormatInfo(), { format: 'json', source: 'Claude backend' });
  assert.equal(clientFor({ kind: 'llama', url: 'http://elsewhere:1' }).toolFormat(), 'json', 'another server has its own reading');
});

test('contextLimit: Claude = its maxContext; llama = slot window, else its maxContext', () => {
  editModel('claude', { maxContext: 123_000 });
  assert.equal(clientFor({ kind: 'claude', model: 'm' }).contextLimit({ slotId: 0 }), 123_000);
  // No slots polled in tests: the slot monitor's own fallback, the watched server's maxContext.
  editModel('llama', { maxContext: 65_000 });
  assert.equal(clientFor({ kind: 'llama' }).contextLimit({ slotId: 0 }), 65_000);
  assert.equal(clientFor({ kind: 'llama', url: 'http://gpu2:8080' }).contextLimit({ slotId: 0 }), 65_000, 'an unwatched server: its own maxContext');
});

test('backend switch: the list, configured, and selection with the route\'s errors', () => {
  useTestModels({ key: '' });
  const opts = backendOptions();
  assert.deepEqual(opts.map(o => [o.id, o.client.backendLabel, o.client.configured()]),
    [['llama', 'llama.cpp', true], ['claude', 'Claude', false]]);
  assert.equal(opts[0].client, clientFor(), 'the selected client is the listed one (the route marks it active)');
  assert.deepEqual(selectBackend('gpt'), { error: 'Unknown backend: gpt', status: 400 });
  assert.deepEqual(selectBackend(undefined), { error: 'Unknown backend: undefined', status: 400 });
  assert.deepEqual(selectBackend('claude'), { error: 'Claude requires configuration', status: 400 });
  assert.equal(modelStore().active().id, 'llama', 'a refused switch changes nothing');
  modelStore().update('claude', {}, { apiKey: 'sk-test' });
  assert.deepEqual(selectBackend('claude'), { backend: 'claude', label: 'Claude' });
  assert.equal(modelStore().active().id, 'claude', 'saved in Models');
  assert.equal(clientFor(), backendOptions()[1].client);
  assert.deepEqual(selectBackend('llama'), { backend: 'llama', label: 'llama.cpp' });
});

test('ping: llama /health; Claude an empty request where only 401/403 mean no; never throws', async () => {
  const seen = [];
  const answer = (status) => async (url, init = {}) => { seen.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null, timeout: !!init.signal }); return new Response('{}', { status }); };
  const llama = clientFor({ kind: 'llama', url: 'http://h:1' });
  assert.equal(await llama.ping({ fetchImpl: answer(200) }), true);
  assert.equal(await llama.ping({ fetchImpl: answer(503) }), false, 'loading the model');
  assert.equal(await llama.ping({ fetchImpl: async () => { throw new TypeError('fetch failed'); } }), false);
  assert.deepEqual(seen[0], { url: 'http://h:1/health', body: null, timeout: true });
  const claude = clientFor({ kind: 'claude', model: 'claude-haiku-5-5' });
  seen.length = 0;
  assert.equal(await claude.ping({ fetchImpl: answer(400) }), true, 'the empty request is refused, the key is accepted');
  assert.equal(await claude.ping({ fetchImpl: answer(401) }), false);
  assert.equal(await claude.ping({ fetchImpl: answer(403) }), false);
  assert.equal(await claude.ping({ fetchImpl: async () => { throw new TypeError('fetch failed'); } }), false);
  assert.deepEqual(seen[0], { url: 'https://api.anthropic.com/v1/messages', body: { model: 'claude-haiku-5-5', max_tokens: 1, messages: [] }, timeout: true });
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
  assert.throws(() => h.contextLimit(), /half: contextLimit\(\) not implemented/);
  assert.equal(h.toolFormat(), 'json');
  assert.equal(await h.refreshToolFormat(), 'json');
  assert.deepEqual(h.toolFormatInfo(), { format: 'json', source: 'half (fixed)' });
  assert.equal(h.backendLabel, 'half');
  assert.equal(h.configured(), false);
  assert.equal(await h.ping(), false);
  assert.throws(() => new ModelClient().kind, /not implemented/);
});

test('canThink(): a llama template that reads enable_thinking can switch it; the request carries the option only then', async () => {
  const c = new LlamaClient({ url: 'http://think.test' });
  assert.equal(c.canThink(), false, 'nothing read yet');
  const bodies = [];
  globalThis.fetch = async (_url, init) => { bodies.push(JSON.parse(init.body)); return new Response('data: [DONE]\n\n', { status: 200 }); };
  await c.request([{ role: 'user', content: 'x' }], { thinking: false });
  assert.equal(bodies.at(-1).chat_template_kwargs, undefined, 'not sent while the template is unknown');

  c.noteProps({ chat_template: '{%- set enable_thinking = enable_thinking | default(none) -%}' });
  assert.equal(c.canThink(), true);
  await c.request([{ role: 'user', content: 'x' }], { thinking: false });
  assert.deepEqual(bodies.at(-1).chat_template_kwargs, { enable_thinking: false });
  await c.request([{ role: 'user', content: 'x' }], { thinking: true });
  assert.deepEqual(bodies.at(-1).chat_template_kwargs, { enable_thinking: true });
  await c.request([{ role: 'user', content: 'x' }], {});
  assert.equal(bodies.at(-1).chat_template_kwargs, undefined, 'left out = the model default (chat, pipeline)');

  c.noteProps({ chat_template: '{{ messages }}' });
  assert.equal(c.canThink(), false, 'a template that ignores it');
  assert.equal(new ModelClient().canThink(), false);
  assert.equal(new ModelClient().alwaysThinks(), false);
  assert.equal(new ClaudeClient({ model: 'm' }).canThink(), false, 'a Claude model missing from the table');
});

test('Claude thinking: switched per model; the setting each model accepts; nothing sent unless asked', async () => {
  const want = {
    'claude-sonnet-5-5': { can: true, always: false, off: { type: 'between_tools' } },
    'claude-haiku-5-5': { can: true, always: false, off: { type: 'disabled' } },
    'claude-opus-5-5': { can: false, always: true, off: undefined },
    'claude-fable-5-2': { can: false, always: true, off: undefined },
    'claude-sonnet-4-6': { can: false, always: false, off: undefined },
  };
  for (const [model, w] of Object.entries(want)) {
    const c = new ClaudeClient({ model });
    assert.equal(c.canThink(), w.can, model);
    assert.equal(c.alwaysThinks(), w.always, model);
    assert.deepEqual(thinkingParam(model, false), w.off, model);
    assert.deepEqual(thinkingParam(model, true), w.can || w.always ? { type: 'adaptive', display: 'summarized' } : undefined, model);
    assert.equal(thinkingParam(model, undefined), undefined, `${model}: chat and pipeline send nothing`);
  }
  const bodies = [];
  globalThis.fetch = async (_url, init) => { bodies.push(JSON.parse(init.body)); return new Response('', { status: 200 }); };
  const c = new ClaudeClient({ model: 'claude-sonnet-5-5' });
  await c.request([{ role: 'user', content: 'x' }], { thinking: false });
  assert.deepEqual(bodies.at(-1).thinking, { type: 'between_tools' });
  await c.request([{ role: 'user', content: 'x' }], {});
  assert.equal('thinking' in bodies.at(-1), false);
  await c.complete([{ role: 'user', content: 'x' }]).catch(() => {});
  assert.equal('thinking' in bodies.at(-1), false, 'complete() never sends it');
});

test('Claude stream: summarized thinking arrives as reasoning_content, text as content', async () => {
  const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  const sse = ev('message_start', { message: { usage: { input_tokens: 9 } } })
    + ev('content_block_delta', { delta: { type: 'thinking_delta', thinking: 'Plan: fetch.' } })
    + ev('content_block_delta', { delta: { type: 'thinking_delta', thinking: '' } })
    + ev('content_block_delta', { delta: { type: 'text_delta', text: 'Done.' } })
    + ev('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } })
    + ev('message_stop', {});
  const out = await collect(new ClaudeClient({ model: 'claude-sonnet-5-5' }).chunks(new Response(sse)));
  assert.deepEqual(out.map(c => c.choices[0].delta), [{ reasoning_content: 'Plan: fetch.' }, { content: 'Done.' }, {}]);
});
