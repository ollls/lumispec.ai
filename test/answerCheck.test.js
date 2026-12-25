// The plugins' objection to the chat's final answer (tools/index.js checkAnswer()), through the real
// route with llama-server stubbed, and the agents plugin's objection (services/answerClaims.js).
// 2026-12-25, tmp1: "do Tier 1" was answered with a made-up agent report and no tool call.
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import config from '../src/config.js';
import { useTestModels, resetModels, LLAMA_URL } from './helpers/models.js';
import router from '../src/routes/conversations.js';
import { checkAnswer, _answerChecksForTests } from '../src/tools/index.js';
import { answerObjection } from '../src/services/answerClaims.js';

const realFetch = globalThis.fetch;
const savedFormat = config.toolCallFormat;
let server, base;
let replies = [], requests = [];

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
    return new Response('not here', { status: 404 });
  };
  const app = express();
  app.use(express.json());
  app.use('/api/conversations', router);
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}/api/conversations`;
});
after(() => { globalThis.fetch = realFetch; config.toolCallFormat = savedFormat; server?.close(); resetModels(); _answerChecksForTests(null); });
afterEach(() => { replies = []; requests = []; _answerChecksForTests(null); });

const textOf = (msg) => (typeof msg.content === 'string' ? msg.content : msg.content.map(p => p.text || '').join(''));
const group = (answerCheck, over = {}) => ({ tools: ['x'], answerCheck, ...over });

async function turn(content) {
  const conv = await (await realFetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
  const res = await realFetch(`${base}/${conv.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content }) });
  await res.text();
  return (await (await realFetch(`${base}/${conv.id}`)).json()).messages;
}

test('checkAnswer: the first enabled plugin with an objection; a check that throws, or is off, objects to nothing', async () => {
  const seen = [];
  const groups = {
    off: group(() => ({ reason: 'never', message: 'no' }), { condition: () => false }),
    broken: group(() => { throw new Error('boom'); }),
    quiet: group((c, ctx) => { seen.push([c, ctx.toolUses.length]); return null; }),
    empty: group(() => ({ reason: 'x', message: '  ' })),
    one: group(async (c) => (c.includes('made up') ? { reason: 'made-up', message: 'STOP.' } : null)),
    two: group(() => ({ reason: 'late', message: 'second' })),
    none: { tools: ['y'] },
  };
  assert.deepEqual(await checkAnswer('a made up report', { toolUses: [] }, groups), { group: 'one', reason: 'made-up', message: 'STOP.' });
  assert.deepEqual(seen, [['a made up report', 0]]);
  assert.deepEqual(await checkAnswer('fine', { toolUses: [] }, { quiet: groups.quiet, none: groups.none }), null);
});

test('the chat loop: an objection goes back to the model once; the next answer is the final one', async () => {
  const asked = [];
  _answerChecksForTests({ guard: group((content, ctx) => { asked.push(ctx.toolUses.length); return /did the work/.test(content) ? { reason: 'agent-not-called', message: 'STOP — no agent was called in this turn.' } : null; }) });
  replies = ['Tier 1 is done. Coder Solo did the work.', 'I have not done Tier 1 yet: no agent was called.'];
  const messages = await turn('do Tier 1');
  assert.equal(requests.length, 2, 'the answer was not accepted: one more round');
  assert.equal(textOf(requests[1].at(-1)), 'STOP — no agent was called in this turn.');
  assert.match(textOf(requests[1].at(-2)), /Coder Solo did the work/, 'the model sees what it wrote');
  const final = messages.at(-1);
  assert.equal(typeof final.content === 'string' ? final.content : final.content.text, 'I have not done Tier 1 yet: no agent was called.');
  assert.deepEqual(asked, [0], 'asked once a turn: the answer after an objection is taken as it is');
});

test('the chat loop: at most one objection a turn — a model that insists is not asked for ever', async () => {
  _answerChecksForTests({ guard: group(() => ({ reason: 'always', message: 'STOP.' })) });
  replies = ['First.', 'Second.', 'Third.'];
  const messages = await turn('go');
  assert.equal(requests.length, 2);
  const final = messages.at(-1);
  assert.equal(typeof final.content === 'string' ? final.content : final.content.text, 'Second.');
});

test('the chat loop: no objection, no extra round', async () => {
  _answerChecksForTests({ guard: group(() => null) });
  replies = ['Plain answer.'];
  await turn('hello');
  assert.equal(requests.length, 1);
});

test('answerObjection: agent work reported in a turn that called no agent', async () => {
  const names = ['Coder Solo', 'Lead', 'Tester'];
  const has = async (_f, id) => id === '7c5d50d';
  const FAKE = 'Tier 1 is done, tested, and committed. **Coder Solo** did the work; a separate Tester verified it.\nCommits: `a1b2c3d`.';
  const o = await answerObjection(FAKE, { names, folder: '/p', has });
  assert.equal(o.reason, 'agent-not-called');
  assert.match(o.message, /^STOP — you wrote that Coder Solo did the work, but no agent was called in this turn; and `a1b2c3d` is not a commit in the project\. Nothing in your answer that an agent is said to have done has happened/);
  assert.match(o.message, /call the agent tool now with the whole task\. If you do not call it, answer again and say plainly that the work has NOT been done\./);
  assert.equal(await answerObjection(FAKE, { names, agentCalled: true, folder: '/p', has }), null, 'the agent was called: its result is in the turn');
  assert.equal(await answerObjection(FAKE, { names: [], folder: '/p', has }), null, 'no agents offered');
  // a recap of earlier turns, with a real commit: nothing
  assert.equal(await answerObjection('Earlier the Tester flagged a gap; Coder Solo merged the refactor at `7c5d50d`. Want me to hand Tier 1 to Coder Solo?', { names, folder: '/p', has }), null);
  // a made-up commit beside an agent's name, without the phrase
  assert.equal((await answerObjection('Coder Solo fixed all six; see `a1b2c3d`.', { names, folder: '/p', has })).reason, 'unknown-commit');
  // a hex id in an answer that speaks of no agent is not this check's business
  assert.equal(await answerObjection('The blob `a1b2c3d` is in the cache.', { names, folder: '/p', has }), null);
});
