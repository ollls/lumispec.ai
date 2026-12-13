// /api/models over HTTP: what the Models menu can do, and that no answer ever carries a key's value
// and no request sends a key where it was not given for. Upstream (Anthropic, llama-servers) is
// stubbed and recorded; requests to this test's own server pass through.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModelsRouter } from '../src/routes/models.js';
import { useModelStore, modelStore } from '../src/services/models/index.js';
import { ModelStore } from '../src/services/models/store.js';
import { resetModels } from './helpers/models.js';

const KEY = 'sk-ant-api03-SECRETSECRETSECRETSECRETSECRETzz99';
const KEY2 = 'sk-ant-api03-OTHEROTHEROTHEROTHEROTHEROTHEyy88';
const realFetch = globalThis.fetch;
const upstream = [];        // { url, headers } of every request that left for a model server
let server, base;

before(async () => {
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.hostname === '127.0.0.1') return realFetch(url, init);
    upstream.push({ url: u.href, headers: { ...(init.headers || {}) } });
    if (u.hostname === 'api.anthropic.com' && u.pathname === '/v1/models') {
      const ok = init.headers?.['x-api-key'] === KEY;
      return new Response(JSON.stringify(ok ? { data: [{ id: 'claude-opus-5-5' }, { id: 'claude-sonnet-5-5' }], has_more: false, last_id: 'claude-sonnet-5-5' } : { error: {} }), { status: ok ? 200 : 401 });
    }
    if (u.hostname === 'api.anthropic.com') return new Response('{}', { status: init.headers?.['x-api-key'] === KEY ? 400 : 401 });
    if (u.pathname === '/v1/models') return new Response(JSON.stringify({ data: [{ id: 'qwen-local' }] }), { status: 200 });
    if (u.pathname === '/props') return new Response(JSON.stringify({ model_alias: 'qwen-local' }), { status: 200 });
    return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
  };
  const app = express();
  app.use(express.json());
  app.use('/api/models', createModelsRouter());
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api/models`;
});
after(() => { server.close(); globalThis.fetch = realFetch; resetModels(); });

async function call(method, path = '', body) {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const text = await r.text();
  for (const k of [KEY, KEY2]) assert.ok(!text.includes(k), `${method} ${path} answered a key's value`);
  return { status: r.status, body: JSON.parse(text) };
}
const fresh = (data) => useModelStore(new ModelStore({ file: null, data }));

test('GET: entries with their known fields only, masked keys, the types and their defaults', async () => {
  fresh({ active: 'llama', models: [{ id: 'llama', kind: 'llama', apiKey: KEY, note: 'pasted by hand' }], secrets: {} });
  const { status, body } = await call('GET');
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(body.models[0]).sort(),
    ['active', 'configured', 'destination', 'id', 'keyHint', 'keyUsable', 'kind', 'maxCompletionTokens', 'maxContext', 'name', 'secret', 'url']);
  assert.equal(body.models[0].active, true);
  assert.equal(body.models[0].destination, 'http://localhost:8080');
  assert.deepEqual(body.kinds.map(k => k.kind), ['llama', 'claude']);
  assert.equal(body.kinds[1].defaults.model, 'claude-sonnet-5-5');
  assert.deepEqual(body.kinds.map(k => [k.label, k.destination]), [['llama.cpp', 'http://localhost:8080'], ['Claude', 'https://api.anthropic.com']]);
  assert.equal(body.status.saved, false);
});

test('add, edit (sonnet → opus), switch, remove — the Models menu\'s cycle', async () => {
  fresh();
  const add = await call('POST', '', { model: { kind: 'claude', name: 'Claude' }, apiKey: KEY });
  assert.equal(add.status, 201);
  assert.deepEqual([add.body.model.id, add.body.model.secret, add.body.model.keyHint, add.body.model.configured], ['claude', 'anthropic', 'sk-ant-…zz99', true]);
  const keys = (await call('GET')).body.keys;
  assert.deepEqual(keys.map(k => [k.name, k.hint, k.sentTo]), [['anthropic', 'sk-ant-…zz99', ['https://api.anthropic.com']]]);

  // The form sends everything back, key name included: a rename and sonnet → opus.
  const edit = await call('PATCH', '/claude', { model: { ...add.body.model, name: 'Claude Opus', model: 'claude-opus-5-5' } });
  assert.equal(edit.status, 200);
  assert.deepEqual([edit.body.model.name, edit.body.model.model, edit.body.model.secret, edit.body.keyDetached], ['Claude Opus', 'claude-opus-5-5', 'anthropic', false]);

  assert.deepEqual((await call('POST', '/claude/activate')).body, { backend: 'claude', label: 'Claude Opus' });
  assert.equal((await call('DELETE', '/claude')).status, 409, 'the model in use');
  await call('POST', '/llama/activate');
  assert.deepEqual((await call('DELETE', '/claude')).body, { orphanedKey: 'anthropic' });
  assert.equal((await call('DELETE', '/keys/anthropic')).status, 200);
  assert.deepEqual((await call('GET')).body.keys, []);
});

test('a key is never sent where it was not given for — over the routes an applet could call', async () => {
  fresh();
  await call('POST', '', { model: { kind: 'claude', name: 'Claude' }, apiKey: KEY });
  // A new llama-server at another address naming the stored key: refused, nothing stored.
  const evil = await call('POST', '', { model: { kind: 'llama', name: 'x', url: 'http://evil.test:9000', secret: 'anthropic' } });
  assert.equal(evil.status, 400);
  assert.match(evil.body.error, /type the key again/);
  // Test on such settings: runs, but without the key.
  upstream.length = 0;
  const probe = await call('POST', '/test', { model: { kind: 'llama', url: 'http://evil.test:9000', secret: 'anthropic' } });
  assert.equal(probe.status, 200);
  assert.ok(upstream.length > 0 && upstream.every(r => !JSON.stringify(r.headers).includes(KEY)), 'no request carried the key');
  // A saved entry tested with another address: the same.
  upstream.length = 0;
  await call('POST', '/test', { id: 'claude', model: { kind: 'claude' } });
  assert.ok(upstream.some(r => r.headers['x-api-key'] === KEY), 'its own destination: the key goes');
  modelStore().update('llama', {}, { apiKey: KEY2 });
  upstream.length = 0;
  await call('POST', '/test', { id: 'llama', model: { url: 'http://evil.test:9000' } });
  assert.ok(upstream.every(r => !JSON.stringify(r.headers).includes(KEY2)), 'a saved llama key does not follow a changed address');
  // Moving the saved entry: the key is dropped (the dialog says so), unless typed again.
  const moved = await call('PATCH', '/llama', { model: { url: 'http://evil.test:9000', secret: 'llama' } });
  assert.deepEqual([moved.body.keyDetached, moved.body.model.secret], [true, null]);
});

test('Test: an unsaved Claude entry with a typed key lists the models; a refused key says so', async () => {
  fresh();
  const good = await call('POST', '/test', { model: { kind: 'claude' }, apiKey: KEY });
  assert.deepEqual(good.body, { ok: true, model: 'claude-sonnet-5-5', models: ['claude-opus-5-5', 'claude-sonnet-5-5'], error: null });
  const bad = await call('POST', '/test', { model: { kind: 'claude' }, apiKey: KEY2 });
  assert.equal(bad.body.ok, false);
  assert.match(bad.body.error, /refused the API key \(401\)/);
  const none = await call('POST', '/test', { model: { kind: 'claude' } });
  assert.match(none.body.error, /No API key/);
  const local = await call('POST', '/test', { model: { kind: 'llama', url: 'http://gpu.test:8080' } });
  assert.deepEqual(local.body, { ok: true, model: 'qwen-local', models: ['qwen-local'], error: null });
  assert.equal((await call('POST', '/test', { model: { kind: 'gpt' } })).status, 400);
  assert.equal((await call('POST', '/test', { id: 'nope' })).status, 404);
});

test('keys: a new value keeps where the key may go; unknown, in use and bad values are refused', async () => {
  fresh();
  await call('POST', '', { model: { kind: 'claude' }, apiKey: KEY2 });
  const put = await call('PUT', '/keys/anthropic', { value: KEY });
  assert.deepEqual([put.body.key.hint, put.body.key.sentTo], ['sk-ant-…zz99', ['https://api.anthropic.com']]);
  assert.equal(modelStore().credentialsFor('claude').apiKey, KEY);
  assert.equal((await call('PUT', '/keys/nope', { value: KEY })).status, 404);
  assert.equal((await call('PUT', '/keys/anthropic', { value: 'two words' })).status, 400);
  assert.equal((await call('DELETE', '/keys/anthropic')).status, 409);
});

test('a .models the app cannot read in full: reads answer, writes are refused with 409', async () => {
  const d = mkdtempSync(join(tmpdir(), 'models-routes-'));
  writeFileSync(join(d, '.models'), '{ "version": 1, "models": [ { "id": "x", "kind": "gpt" } ] }');
  useModelStore(new ModelStore({ file: join(d, '.models'), envFile: join(d, '.env'), env: {} }));
  const get = await call('GET');
  assert.match(get.body.status.problems[0], /Unknown model type "gpt"/);
  const add = await call('POST', '', { model: { kind: 'llama' } });
  assert.equal(add.status, 409);
  assert.match(add.body.error, /fix the file by hand first/);
});
