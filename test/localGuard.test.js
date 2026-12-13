// Who may talk to the app (services/localGuard.js), and keys kept out of the console (logScrub.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createServer } from 'node:http';
import WebSocket from 'ws';
import { isLoopbackName, requestProblem, localGuard, webSocketOriginAllowed } from '../src/services/localGuard.js';
import { installLogScrub } from '../src/services/logScrub.js';
import { scrubSecrets } from '../src/services/models/secretStore.js';
import config from '../src/config.js';
import bridge from '../src/services/browserBridge.js';

test('loopback names', () => {
  for (const h of ['localhost', 'localhost:3000', 'app.localhost:3000', '127.0.0.1', '127.0.0.1:3000', '127.1.2.3', '[::1]:3000', '::1', 'LOCALHOST']) assert.equal(isLoopbackName(h), true, h);
  for (const h of ['', 'evil.test', 'evil.test:3000', '127.0.0.1.evil.test', 'localhost.evil.test', '0.0.0.0', '192.168.1.5:3000', '[::]:3000']) assert.equal(isLoopbackName(h), false, h);
  assert.equal(config.host, process.env.HOST?.trim() || '127.0.0.1', 'loopback unless HOST says otherwise');
});

test('requests: a rebound name and another site\'s changes are refused; the app, applets and local scripts pass', () => {
  const req = (method, headers) => ({ method, headers: { host: 'localhost:3000', ...headers } });
  assert.equal(requestProblem(req('GET', {})), null);
  assert.equal(requestProblem(req('POST', { origin: 'http://localhost:3000' })), null, 'the page / an applet');
  assert.equal(requestProblem(req('POST', {})), null, 'a local script sends no Origin');
  assert.equal(requestProblem(req('GET', { origin: 'https://evil.test' })), null, 'a read: CORS keeps the answer from the other site');
  // DNS rebinding: evil.test now resolves to 127.0.0.1; the browser sends its name as Host.
  assert.match(requestProblem({ method: 'GET', headers: { host: 'evil.test:3000' } }), /only on localhost.*HOST=0\.0\.0\.0/);
  // Cross-site form post / fetch.
  assert.match(requestProblem(req('POST', { origin: 'https://evil.test' })), /another site \(https:\/\/evil\.test\)/);
  assert.match(requestProblem(req('POST', { origin: 'null' })), /another site/, 'a sandboxed frame without the app\'s origin');
  assert.match(requestProblem(req('DELETE', { origin: 'http://localhost:4000' })), /another site/, 'another local port is another site');
  assert.match(requestProblem(req('POST', { 'sec-fetch-site': 'cross-site' })), /another site/);
  // Opened to the network (HOST=0.0.0.0): any name, still no cross-site change.
  assert.equal(requestProblem({ method: 'GET', headers: { host: 'box.lan:3000' } }, { bindHost: '0.0.0.0' }), null);
  assert.equal(requestProblem({ method: 'POST', headers: { host: 'box.lan:3000', origin: 'http://box.lan:3000' } }, { bindHost: '0.0.0.0' }), null);
  assert.match(requestProblem({ method: 'POST', headers: { host: 'box.lan:3000', origin: 'https://evil.test' } }, { bindHost: '0.0.0.0' }), /another site/);
});

test('over HTTP: the middleware answers 403 before any route or body parser', async () => {
  const app = express();
  app.use(localGuard({ bindHost: '127.0.0.1' }));
  app.use(express.urlencoded({ extended: true }));
  let reached = 0;
  app.post('/api/config/source-dir', (_req, res) => { reached++; res.json({ ok: true }); });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const url = `http://127.0.0.1:${server.address().port}/api/config/source-dir`;
  try {
    const form = await fetch(url, { method: 'POST', headers: { origin: 'https://evil.test', 'content-type': 'application/x-www-form-urlencoded' }, body: 'path=/' });
    assert.equal(form.status, 403);
    assert.equal(reached, 0);
    const local = await fetch(url, { method: 'POST' });
    assert.equal(local.status, 200);
    assert.equal(reached, 1);
  } finally { server.close(); }
});

test('browser bridge: a web page cannot pose as the extension', async () => {
  assert.equal(webSocketOriginAllowed(undefined), true);
  assert.equal(webSocketOriginAllowed('chrome-extension://abcdefghijklmnop'), true);
  assert.equal(webSocketOriginAllowed('https://evil.test'), false);
  assert.equal(webSocketOriginAllowed('http://localhost:3000'), false);
  const server = createServer();
  bridge.attach(server);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const token = config.browserSearch.token ? `?token=${encodeURIComponent(config.browserSearch.token)}` : '';
  const url = `ws://127.0.0.1:${server.address().port}/ws/browser${token}`;
  const outcome = (origin) => new Promise((resolve) => {
    const ws = new WebSocket(url, origin ? { origin } : {});
    ws.on('open', () => { ws.close(); resolve('open'); });
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
    ws.on('error', () => resolve('error'));
  });
  try {
    assert.equal(await outcome('https://evil.test'), 403);
    assert.equal(await outcome('chrome-extension://abcdefghijklmnop'), 'open');
  } finally {
    bridge.close();
    server.close();
  }
});

test('logs: stored keys and Anthropic-shaped keys are masked, whatever prints them', () => {
  const stored = 'llama-server-key-0123456789';
  assert.equal(scrubSecrets(`auth ${stored} and sk-ant-api03-ABCDEFGHIJKLMNOP1234`, [stored, 'short']),
    'auth llama-…6789 and sk-ant-…1234');
  assert.equal(scrubSecrets('a short word stays', ['short']), 'a short word stays');
  const lines = [];
  const fake = { log: (l) => lines.push(l), info: (l) => lines.push(l), warn: (l) => lines.push(l), error: (l) => lines.push(l), debug: (l) => lines.push(l) };
  const restore = installLogScrub((t) => scrubSecrets(t, [stored]), fake);
  fake.error('[claude] request failed: %s', `x-api-key ${stored}`);
  fake.log({ headers: { authorization: `Bearer ${stored}` } });
  fake.warn(new Error('bad key sk-ant-api03-ZYXWVUTSRQPONM9876'));
  restore();
  assert.equal(lines.length, 3);
  for (const l of lines) assert.ok(!l.includes(stored) && !l.includes('ZYXWVUTSRQPONM'), l);
  assert.match(lines[0], /x-api-key llama-…6789/);
});
