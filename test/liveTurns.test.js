// #41 (2026-12-15): a chat turn outlives the page's connection. services/liveTurns.js keeps the turn,
// its events and its waiting approvals; routes/conversations.js stops it only on POST /:id/stop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import express from 'express';
import {
  beginTurn, turnOf, isRunning, sendEvent, askApproval, attach, stopTurn, endTurn, MAX_BUFFER_CHARS,
} from '../src/services/liveTurns.js';
import router from '../src/routes/conversations.js';

/** A response stand-in: collects what is written, emits 'close' on demand. */
function fakeRes() {
  const r = new EventEmitter();
  r.out = '';
  r.writableEnded = false;
  r.write = (t) => { r.out += t; return true; };
  r.end = () => { r.writableEnded = true; };
  r.events = () => r.out.split('\n\n').filter(Boolean).map(l => l.slice(6)).map(p => (p === '[DONE]' ? p : JSON.parse(p)));
  return r;
}

test('a page going away only stops watching; the turn goes on and a page that comes back gets it all', () => {
  const turn = beginTurn('c1');
  const first = fakeRes();
  attach(turn, first, { replay: false });
  sendEvent(turn, { reasoning: 'Let me ' });
  first.emit('close');                                   // the reload
  assert.equal(turn.abort.signal.aborted, false, 'not aborted by the page leaving');
  assert.ok(isRunning('c1'));
  sendEvent(turn, { reasoning: 'think.' });
  sendEvent(turn, { tool_use: { name: 'agent', result: '{"answer":"built"}' } });
  const back = fakeRes();
  attach(turn, back);                                     // the page again
  assert.deepEqual(back.events(), [{ reasoning: 'Let me think.' }, { tool_use: { name: 'agent', result: '{"answer":"built"}' } }], 'events so far, text deltas merged');
  sendEvent(turn, { content: 'Done.' });
  endTurn(turn);
  assert.deepEqual(back.events().slice(-2), [{ content: 'Done.' }, '[DONE]']);
  assert.equal(back.writableEnded, true);
  assert.equal(first.out.includes('Done.'), false, 'nothing is written to a page that left');
  assert.equal(isRunning('c1'), false);
  assert.equal(turnOf('c1'), null);
});

test('Stop is on purpose: it aborts the turn and runs its onStop (approvals and agent runs end)', () => {
  let stopped = 0;
  const turn = beginTurn('c2', { onStop: () => { stopped++; } });
  assert.equal(stopTurn('c2'), true);
  assert.equal(turn.abort.signal.aborted, true);
  assert.equal(stopped, 1);
  endTurn(turn);
  assert.equal(stopTurn('c2'), false, 'nothing runs any more');
  assert.equal(stopTurn('nope'), false);
});

test('an approval waiting is sent to a page that attaches; once answered it is not', () => {
  const turn = beginTurn('c3');
  const live = fakeRes();
  attach(turn, live, { replay: false });
  const done = askApproval(turn, { command: 'rm x' });
  assert.deepEqual(live.events(), [{ confirm_command: { command: 'rm x' } }], 'sent live');
  const back = fakeRes();
  attach(turn, back);
  assert.deepEqual(back.events(), [{ confirm_command: { command: 'rm x' } }], 'still waiting: shown again');
  done();
  const later = fakeRes();
  attach(turn, later);
  assert.deepEqual(later.events(), [], 'answered: never replayed');
  endTurn(turn);
});

test('the kept events stay small: tool_status replaced, progress text dropped past the cap, results always kept', () => {
  const turn = beginTurn('c4');
  sendEvent(turn, { tool_status: 'a' });
  sendEvent(turn, { tool_status: 'b' });
  assert.deepEqual(turn.events, [{ tool_status: 'b' }]);
  sendEvent(turn, { tool_content: 'x'.repeat(MAX_BUFFER_CHARS) });
  assert.equal(turn.full, true);
  sendEvent(turn, { reasoning: 'dropped' });
  sendEvent(turn, { tool_use: { name: 't', result: 'kept' } });
  sendEvent(turn, { content: 'answer' });
  assert.deepEqual(turn.events.slice(-2), [{ tool_use: { name: 't', result: 'kept' } }, { content: 'answer' }]);
  assert.ok(!turn.events.some(e => e.reasoning));
  endTurn(turn);
});

test('routes: GET /:id/stream attaches (204 with no turn), POST /:id/stop stops, GET / and /:id say running', async () => {
  const app = express(); app.use(express.json());
  app.use('/api/conversations', router);
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}/api/conversations`;
  try {
    assert.equal((await fetch(`${url}/none/stream`)).status, 204);
    const turn = beginTurn('c5');
    sendEvent(turn, { content: 'so far' });
    const res = await fetch(`${url}/c5/stream`);
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    const reader = res.body.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    assert.equal(first, 'data: {"content":"so far"}\n\n');
    assert.deepEqual(await (await fetch(`${url}/c5/stop`, { method: 'POST' })).json(), { ok: true, stopped: true });
    assert.equal(turn.abort.signal.aborted, true);
    endTurn(turn);
    let rest = '';
    for (;;) { const { done, value } = await reader.read(); if (done) break; rest += new TextDecoder().decode(value); }
    assert.equal(rest, 'data: [DONE]\n\n');
    assert.deepEqual(await (await fetch(`${url}/c5/stop`, { method: 'POST' })).json(), { ok: true, stopped: false });
    const list = await (await fetch(url)).json();
    assert.ok(list.every(c => c.running === false));
  } finally {
    server.close();
  }
});

// The real chat route, end to end: the model is a fake llama-server (fetch stubbed — nothing leaves
// the machine) whose answer waits on a gate, so the page can go away in the middle of the turn.
test('POST /messages: the page closes mid-turn, the turn finishes and is stored; a page that comes back gets the answer', async () => {
  const { useTestModels, resetModels, LLAMA_URL } = await import('./helpers/models.js');
  const conversations = (await import('../src/services/conversations.js')).default;
  useTestModels();
  const realFetch = globalThis.fetch;
  let open; const gate = new Promise(r => { open = r; });
  const enc = new TextEncoder();
  const json = (o) => new Response(JSON.stringify(o), { headers: { 'Content-Type': 'application/json' } });
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (!u.startsWith(LLAMA_URL)) return realFetch(url, init);
    if (u.endsWith('/tokenize')) return json({ tokens: [1, 2, 3] });
    if (u.endsWith('/slots')) return json([{ id: 0, n_ctx: 32768 }]);
    if (u.endsWith('/v1/chat/completions')) {
      return new Response(new ReadableStream({
        async start(c) {
          const chunk = (o) => c.enqueue(enc.encode(`data: ${JSON.stringify(o)}\n\n`));
          chunk({ choices: [{ delta: { reasoning_content: 'thinking' } }] });
          await gate;
          chunk({ choices: [{ delta: { content: 'The answer.' }, finish_reason: 'stop' }] });
          c.enqueue(enc.encode('data: [DONE]\n\n'));
          c.close();
        },
      }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return json({});
  };
  const app = express(); app.use(express.json());
  app.use('/api/conversations', router);
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}/api/conversations`;
  const conv = conversations.create('reload test');
  try {
    const page = new AbortController();
    const res = await realFetch(`${url}/${conv.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'hello' }), signal: page.signal });
    const reader = res.body.getReader();
    await reader.read();                                       // the turn has started streaming
    page.abort();                                              // the reload
    await new Promise(r => setTimeout(r, 50));
    assert.equal(isRunning(conv.id), true, 'the turn goes on without the page');
    assert.equal((await (await realFetch(`${url}/${conv.id}`)).json()).running, true);
    assert.equal((await realFetch(`${url}/${conv.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'again' }) })).status, 409, 'one turn at a time');
    const back = await realFetch(`${url}/${conv.id}/stream`);  // the page comes back
    open();
    const text = await back.text();
    assert.match(text, /"reasoning":"thinking"/, 'what happened before it came back');
    assert.match(text, /"content":"The answer\."/);
    assert.ok(text.endsWith('data: [DONE]\n\n'));
    assert.equal(isRunning(conv.id), false);
    const stored = conversations.get(conv.id).messages.at(-1);
    assert.equal(stored.content.text, 'The answer.');
  } finally {
    open();
    globalThis.fetch = realFetch;
    server.close();
    conversations.remove(conv.id);
    resetModels();
  }
});

test('POST /messages then POST /stop: the turn stops on purpose and is stored as stopped', async () => {
  const { useTestModels, resetModels, LLAMA_URL } = await import('./helpers/models.js');
  const conversations = (await import('../src/services/conversations.js')).default;
  useTestModels();
  const realFetch = globalThis.fetch;
  const enc = new TextEncoder();
  const json = (o) => new Response(JSON.stringify(o), { headers: { 'Content-Type': 'application/json' } });
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (!u.startsWith(LLAMA_URL)) return realFetch(url, init);
    if (u.endsWith('/tokenize')) return json({ tokens: [1, 2, 3] });
    if (u.endsWith('/v1/chat/completions')) {
      const signal = init?.signal;
      return new Response(new ReadableStream({
        start(c) {
          c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'thinking' } }] })}\n\n`));
          signal?.addEventListener('abort', () => c.error(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        },
      }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return json({});
  };
  const app = express(); app.use(express.json());
  app.use('/api/conversations', router);
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}/api/conversations`;
  const conv = conversations.create('stop test');
  try {
    const res = await realFetch(`${url}/${conv.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'hello' }) });
    const reader = res.body.getReader();
    await reader.read();
    assert.deepEqual(await (await realFetch(`${url}/${conv.id}/stop`, { method: 'POST' })).json(), { ok: true, stopped: true });
    let rest = '';
    for (;;) { const { done, value } = await reader.read(); if (done) break; rest += new TextDecoder().decode(value); }
    assert.ok(rest.endsWith('data: [DONE]\n\n'), 'the page that started it is told the turn ended');
    assert.equal(isRunning(conv.id), false);
    assert.match(conversations.get(conv.id).messages.at(-1).content.text, /^\[Stopped before an answer was written\./);
  } finally {
    globalThis.fetch = realFetch;
    server.close();
    conversations.remove(conv.id);
    resetModels();
  }
});
