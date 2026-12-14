// #28 (abc1, 2026-12-14): the chat ran "final verification", "final adjudication", "final cleanup"
// by itself until the user pressed Stop. Rounds of agent calls per user message are now limited.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFollowUpCounter, turnKeyOf, followUpsOf, limitMessage, DEFAULT_FOLLOW_UPS } from '../src/services/followUpLimit.js';
import { runAgentTool } from '../src/tools/plugin-agents.js';

test('turnKeyOf: the last user message (index and time); none → null', () => {
  const conv = { id: 'c', messages: [{ role: 'user', sentAt: 't1' }, { role: 'assistant' }, { role: 'user', sentAt: 't2' }, { role: 'assistant' }] };
  assert.equal(turnKeyOf(conv), 'c:2:t2');
  assert.equal(turnKeyOf({ id: 'c', messages: [] }), null);
  assert.equal(turnKeyOf(null), null);
});

test('followUpsOf: a whole number in 0–10, else the default', () => {
  assert.deepEqual([followUpsOf(3), followUpsOf('1'), followUpsOf(2.7), followUpsOf(-1), followUpsOf(99), followUpsOf(undefined), followUpsOf('x')], [3, 1, 2, 0, 10, DEFAULT_FOLLOW_UPS, DEFAULT_FOLLOW_UPS]);
});

test('the counter: the first round and N follow-ups; calls of one round count once; a new message starts over', () => {
  const c = createFollowUpCounter();
  const r1 = {}, r2 = {}, r3 = {}, r4 = {};
  assert.equal(c.admit('m1', r1, 2).ok, true);
  assert.equal(c.admit('m1', r1, 2).ok, true, 'a second agent in the same round');
  assert.equal(c.admit('m1', r2, 2).ok, true);
  assert.equal(c.admit('m1', r3, 2).ok, true);
  const over = c.admit('m1', r4, 2);
  assert.equal(over.ok, false);
  assert.equal(over.error, limitMessage(2));
  assert.match(over.error, /Do not call an agent again\. Answer the user now/);
  assert.equal(c.admit('m1', r3, 2).ok, true, 'the last admitted round still finishes its calls');
  assert.equal(c.admit('m2', r4, 2).ok, true, 'the next user message starts over');
  assert.equal(c.admit('z', {}, 0).ok, true);
  assert.equal(c.admit('z', {}, 0).ok, false, '0 follow-ups: one round only');
  assert.equal(c.admit(null, {}, 0).ok, true, 'no turn known: not limited');
});

const agent = { id: 'lead', name: 'Lead', description: 'Builds.', model: 'main', tools: [], maxRounds: 3, resultChars: 8000, enabled: true, prompt: 'p', errors: [], warnings: [] };
const deps = (conv, counter = createFollowUpCounter(), limit = 1) => {
  const calls = [];
  return {
    calls,
    find: () => agent, list: () => [agent],
    run: async () => { calls.push(1); return { text: 'Done.', truncated: false, toolUses: [], rounds: 1, ended: 'answer', missing: [] }; },
    watch: () => ({ signal: new AbortController().signal, done() {} }),
    track: { startRun: () => ({ id: 'run-test' }), recordEvent() {}, async finishRun() {} },
    resolveModel: (def, ctx) => ctx.model,
    conversation: () => conv,
    followUps: counter,
    followUpLimit: () => limit,
  };
};

test('the agent tool: the chat gets 1 + N rounds per message, then an error telling it to answer; agents\' own calls are not counted', async () => {
  const conv = { id: 'c1', messages: [{ role: 'user', sentAt: 'a' }] };
  const d = deps(conv);
  const call = (ctx) => runAgentTool({ name: 'Lead', task: 't' }, { conversationId: 'c1', ...ctx }, d);
  assert.ok(!(await call({})).error, 'the work');
  assert.ok(!(await call({})).error, 'one follow-up');
  const third = await call({});
  assert.match(third.error, /^Limit reached: this message already had 2 rounds of agent runs/);
  assert.equal(d.calls.length, 2, 'the third did not run');
  conv.messages.push({ role: 'assistant' }, { role: 'user', sentAt: 'b' });
  assert.ok(!(await call({})).error, 'the user\'s next message starts over');
  // a coordinator's team call is the agent's, not the chat's
  const team = { names: ['Lead'], ids: new Set(['lead']), used: 0, maxCalls: 30 };
  for (let i = 0; i < 4; i++) assert.ok(!(await call({ team, runId: 'r' })).error);
});
