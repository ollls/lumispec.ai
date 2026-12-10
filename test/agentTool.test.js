// Agents step 5: the `agent` tool (tools/plugin-agents.js) with a fake store and a fake runAgent,
// and the turn-cancel hook in tools/index.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runAgentTool, agentsSection, stepLines } from '../src/tools/plugin-agents.js';
import { watchTurnCancel, cancelConfirmation } from '../src/tools/index.js';

const agent = (over = {}) => ({
  id: 'researcher', name: 'Researcher', description: 'Reads the web.', model: 'main',
  tools: ['web_search'], maxRounds: 8, resultChars: 8000, enabled: true, prompt: 'Research.',
  errors: [], warnings: [], ...over,
});
const fakeRun = (out = {}) => {
  const calls = [];
  const run = async (def, task, opts) => {
    calls.push({ def, task, opts });
    return { text: 'The answer.', truncated: false, toolUses: [], rounds: 1, ended: 'answer', missing: [], ...out };
  };
  return { run, calls };
};
const deps = (agents, run) => ({
  find: (n) => agents.find(a => a.name.toLowerCase() === n.toLowerCase() || a.id === n) || null,
  list: () => agents,
  run,
  watch: () => ({ signal: new AbortController().signal, done() {} }),
  track: { startRun: () => ({ id: 'run-test' }), recordEvent() {}, async finishRun() {} },
  resolveModel: (def, ctx) => (def.target ? { kind: def.target.kind } : ctx.model),
});

test('agentsSection lists only agents that can run, with their tools and a non-main model', () => {
  const s = agentsSection([
    agent(),
    agent({ id: 'tr', name: 'Translator', description: 'Translates.', tools: [], model: 'claude' }),
    agent({ id: 'off', name: 'Off', enabled: false }),
    agent({ id: 'broken', name: 'Broken', errors: [{ field: 'tools', message: 'x' }] }),
    agent({ id: 'nomail', name: 'Mailer', warnings: [{ field: 'tools', message: '"mail" is not available now' }] }),
  ], [{ id: 'claude', label: 'Claude' }]);
  assert.match(s, /^## Agents\n/);
  assert.match(s, /- Researcher — Reads the web\. \(tools: web_search\)/);
  assert.match(s, /- Translator — Translates\. \(no tools; runs on Claude\)/);
  assert.doesNotMatch(s, /Off|Broken|Mailer/);
  assert.match(s, /sees ONLY the task you write/);
  assert.equal(agentsSection([agent({ enabled: false })]), '', 'nothing to offer → no block at all');
});

test('agentsSection: the routing lines follow the description', () => {
  const s = agentsSection([agent({ description: 'Lists headlines', useWhen: 'headlines, top news', notFor: 'whole articles' })]);
  assert.match(s, /- Researcher — Lists headlines\. Use when: headlines, top news\. Not for: whole articles\. \(tools: web_search\)/);
});

test('the tool runs the named agent with the turn\'s model for "main" and its own target otherwise', async () => {
  const { run, calls } = fakeRun();
  const model = { kind: 'turn-model' };
  const r = await runAgentTool({ name: 'researcher', task: 'Find x.' }, { conversationId: 'c1', model, autorun: true }, deps([agent()], run));
  assert.equal(r.answer, 'The answer.');
  assert.equal(r.agent, 'Researcher');
  assert.equal(calls[0].task, 'Find x.');
  assert.equal(calls[0].opts.model, model);
  assert.equal(calls[0].opts.context.autorun, true);
  assert.deepEqual(calls[0].def.tools, ['web_search']);

  const second = fakeRun();
  await runAgentTool({ name: 'Researcher', task: 't' }, { model }, deps([agent({ model: 'claude' })], second.run));
  assert.deepEqual(second.calls[0].opts.model, { kind: 'claude' }, 'a backend id picks its own client');
  assert.deepEqual(second.calls[0].def.target, { kind: 'claude' });
});

test('approvals reach the user through the caller, naming the agent', async () => {
  const asked = [];
  const confirmFn = async (text, opts) => { asked.push({ text, opts }); return true; };
  const run = async (_def, _task, opts) => {
    await opts.context.confirmFn('Run python3 x.py?');
    await opts.context.confirmFn('Save draft', { edit: { intro: 'Check the letter' } });
    return { text: 'ok', toolUses: [], rounds: 1, ended: 'answer', missing: [] };
  };
  await runAgentTool({ name: 'researcher', task: 't' }, { confirmFn }, deps([agent()], run));
  assert.equal(asked[0].text, 'Agent "Researcher" asks: Run python3 x.py?');
  assert.equal(asked[1].opts.edit.intro, 'Agent "Researcher": Check the letter');
});

test('refusals: nesting, no name, no task, unknown, not runnable', async () => {
  const { run, calls } = fakeRun();
  const d = deps([agent(), agent({ id: 'off', name: 'Off', enabled: false })], run);
  assert.match((await runAgentTool({ name: 'researcher', task: 't' }, { agent: 'Other', allowedTools: new Set() }, d)).error, /cannot call another agent/);
  assert.match((await runAgentTool({ task: 't' }, {}, d)).error, /Available: Researcher\./);
  assert.match((await runAgentTool({ name: 'researcher' }, {}, d)).error, /Write the task/);
  assert.match((await runAgentTool({ name: 'nobody', task: 't' }, {}, d)).error, /no agent called "nobody"/);
  assert.match((await runAgentTool({ name: 'off', task: 't' }, {}, d)).error, /cannot run now: switched off/);
  assert.equal(calls.length, 0);
});

test('the result: answer, a step list, failed calls counted; no answer → an error', async () => {
  const toolUses = [
    { name: 'web_search', args: { query: 'x' }, result: '{"results":[]}' },
    { name: 'web_fetch', args: { url: 'https://a.example/' }, result: '{"error":"timeout"}' },
  ];
  const { run } = fakeRun({ toolUses, rounds: 3 });
  const r = await runAgentTool({ name: 'researcher', task: 't' }, {}, deps([agent()], run));
  assert.equal(r.failedCalls, 1);
  assert.match(r._markdown, /\*\*Agent "Researcher"\*\* \(run `run-test`\) · 3 rounds · 2 tool calls \(1 failed\)/);
  assert.equal(r.runId, 'run-test');
  assert.match(r._markdown, /1\. web_search — query: x → ok/);
  assert.match(r._markdown, /2\. web_fetch — url: https:\/\/a\.example\/ → ⚠ failed: timeout/);

  const empty = fakeRun({ text: '', error: 'The agent returned no answer.' });
  const e = await runAgentTool({ name: 'researcher', task: 't' }, {}, deps([agent()], empty.run));
  assert.match(e.error, /Agent "Researcher": The agent returned no answer\./);
});

test('stepLines caps the list', () => {
  const many = Array.from({ length: 20 }, (_, i) => ({ name: 't', args: { i }, result: '{}' }));
  const lines = stepLines(many);
  assert.equal(lines.length, 16);
  assert.equal(lines.at(-1), '… and 5 more');
});

test('watchTurnCancel: the turn\'s cancel aborts its watchers and only that conversation\'s', () => {
  const a = watchTurnCancel('conv-a');
  const b = watchTurnCancel('conv-b');
  cancelConfirmation('conv-a');
  assert.equal(a.signal.aborted, true);
  assert.equal(b.signal.aborted, false);
  b.done();
  cancelConfirmation('conv-b');
  assert.equal(b.signal.aborted, false, 'a finished watcher is not aborted later');
  assert.equal(watchTurnCancel(null).signal.aborted, false);
});
