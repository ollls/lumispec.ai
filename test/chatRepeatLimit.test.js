// The chat loop's repeat limit (routes/conversations.js), driven through the real route with
// llama-server stubbed. 2026-12-15: Claude wrote one source_run 7 times and one conversation_read
// 6 times in a single reply. (1) Copies inside one reply were counted as repeats, which tripped the
// limit before anything ran. (2) The repeat-limit round ran the calls still allowed but never gave
// their results to the model, which then told the user it had no output while the output was on
// screen. Nothing leaves the machine: fetch to llama-server is stubbed, the app is on 127.0.0.1.
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import config from '../src/config.js';
import { useTestModels, resetModels, LLAMA_URL } from './helpers/models.js';
import router from '../src/routes/conversations.js';

const realFetch = globalThis.fetch;
const savedFormat = config.toolCallFormat;
let server, base;
let replies = [];      // what the stubbed model answers, one entry per /v1/chat/completions call
let requests = [];     // the messages each of those calls carried

before(async () => {
  useTestModels();
  config.toolCallFormat = 'json';
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (!u.startsWith(LLAMA_URL)) return realFetch(url, init);
    if (u.endsWith('/v1/chat/completions')) {
      requests.push(JSON.parse(init.body).messages);
      const text = replies.shift() ?? 'Done.';
      const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`
        + `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;
      return new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } });
    }
    return new Response('not here', { status: 404 });   // /props, /tokenize, /slots: the client falls back
  };
  const app = express();
  app.use(express.json());
  app.use('/api/conversations', router);
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}/api/conversations`;
});
after(() => {
  globalThis.fetch = realFetch;
  config.toolCallFormat = savedFormat;
  server?.close();
  resetModels();
});
afterEach(() => { replies = []; requests = []; });

const call = (name, args) => `<tool_call>\n${JSON.stringify({ name, arguments: args })}\n</tool_call>`;
const textOf = (msg) => (typeof msg.content === 'string' ? msg.content : msg.content.map(p => p.text || '').join(''));

/** One chat turn; returns the SSE events. */
async function turn(content) {
  const conv = await (await realFetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
  const res = await realFetch(`${base}/${conv.id}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content }),
  });
  const raw = await res.text();
  return raw.split('\n\n').filter(l => l.startsWith('data: ')).map(l => l.slice(6)).filter(p => p !== '[DONE]').map(p => JSON.parse(p));
}

test('a call written several times in one reply runs once and is not a repeat', async () => {
  const A = call('no_such_tool_a', { x: 1 });
  replies = [`${A}\n${A}\n${A}\n${A}\n${A}`, 'All done.'];
  const events = await turn('go');
  const uses = events.filter(e => e.tool_use).map(e => e.tool_use.name);
  assert.equal(uses.length, 1, `ran once: ${JSON.stringify(uses)}`);
  assert.equal(requests.length, 2, 'a normal second round, not a forced answer');
  assert.ok(!textOf(requests[1].at(-1)).includes('DISABLED'), 'no repeat-limit message');
});

test('the repeat-limit round gives the model the results of the calls it still ran', async () => {
  const A = call('no_such_tool_a', { x: 1 });
  const B = call('no_such_tool_b', { y: 2 });
  replies = [A, A, A, `${A}\n${B}`, 'Final answer.'];   // A's 4th time is over the limit of 3; B is new
  const events = await turn('go');
  assert.equal(requests.length, 5, 'four rounds, then the forced answer');
  const forced = textOf(requests[4].at(-1));
  assert.match(forced, /DISABLED/);
  assert.match(forced, /no_such_tool_b/, `B's result reaches the model:\n${forced}`);
  assert.ok(forced.indexOf('no_such_tool_b') < forced.indexOf('DISABLED'), 'results first, then the instruction');
  assert.ok(events.some(e => e.tool_use?.name === 'no_such_tool_b' || /no_such_tool_b/.test(e.tool_use?.result || '')), 'and the page still gets it');
});
