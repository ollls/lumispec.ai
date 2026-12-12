// Agents step 5b: the page's live block (src/public/js/agent-runs.js), its pure part run in a vm
// context — how events fold into a view and what the block says.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SRC = readFileSync(new URL('../src/public/js/agent-runs.js', import.meta.url), 'utf8');
function load() {
  const sandbox = { window: { __agentRunsNoConnect: true }, console };
  vm.runInNewContext(SRC, sandbox);
  return sandbox.window.AgentRuns;
}
const msg = (event) => ({ runId: 'run-1', conversationId: 'c1', agent: 'Researcher', event });

test('a running agent: model, round, waiting for a slot, steps with outcomes', () => {
  const { reduce, lines } = load();
  const map = new Map();
  const t0 = 1_000_000;
  reduce(map, msg({ type: 'start', t: 0, model: { label: 'llama.cpp' } }), t0);
  reduce(map, msg({ type: 'round_start', round: 0, load: { busy: 1, total: 1 } }), t0 + 100);
  let v = map.get('run-1');
  let text = lines(v, t0 + 12_100).map(l => l.text);
  assert.equal(text[0], '⏳ Agent Researcher · llama.cpp · round 1 · 12s');
  assert.equal(text[1], 'waiting for the first token — 12s · server slots in use: 1 of 1');

  reduce(map, msg({ type: 'first_token', round: 0, waitMs: 12000 }), t0 + 12_100);
  reduce(map, msg({ type: 'round_end', round: 0 }), t0 + 15_000);
  reduce(map, msg({ type: 'tool_start', call: 0, name: 'web_search', args: { query: 'node lts' } }), t0 + 15_000);
  reduce(map, msg({ type: 'tool_start', call: 1, name: 'web_fetch', args: { url: 'https://a.example/' } }), t0 + 15_000);
  reduce(map, msg({ type: 'tool_use', call: 0, name: 'web_search', args: { query: 'node lts' }, outcome: 'failed', detail: 'HTTP 401', ms: 300 }), t0 + 15_300);
  text = lines(map.get('run-1'), t0 + 17_000).map(l => l.text);
  assert.equal(text[0], '⏳ Agent Researcher · llama.cpp · round 1 · 17s');
  assert.ok(text.includes('⚠ web_search — query: node lts · failed: HTTP 401'));
  assert.ok(text.includes('… web_fetch — url: https://a.example/ · 2s'));
});

test('the end: finished, stopped and failed read differently', () => {
  const { reduce, lines } = load();
  const map = new Map();
  reduce(map, msg({ type: 'start', t: 0 }), 0);
  reduce(map, msg({ type: 'tool_use', call: 0, name: 't', args: {}, outcome: 'ok', ms: 1500 }), 10);
  reduce(map, msg({ type: 'end', t: 72_000, status: 'done', rounds: 6, toolCalls: 9, failedCalls: 2 }), 72_000);
  const done = lines(map.get('run-1')).map(l => l.text);
  assert.equal(done[0], '✓ Agent Researcher finished · 6 rounds · 9 tool calls (2 failed) · 1m 12s');
  assert.equal(done[1], '✓ t · 2s');

  const m2 = new Map();
  reduce(m2, msg({ type: 'end', t: 20_000, status: 'stopped', rounds: 1, toolCalls: 0, error: 'Stopped before the agent answered.' }), 0);
  const stopped = lines(m2.get('run-1'));
  assert.equal(stopped[0].text, '■ Agent Researcher stopped · 1 round · 0 tool calls · 20s');
  assert.equal(stopped[1].text, 'Stopped before the agent answered.');
  assert.equal(stopped[1].tone, 'warn');
});

test('a wind-down note is shown', () => {
  const { reduce, lines } = load();
  const map = new Map();
  reduce(map, msg({ type: 'status', text: '⚠ Agent "Researcher": context nearly full' }), 0);
  assert.ok(lines(map.get('run-1')).some(l => l.tone === 'note' && /context nearly full/.test(l.text)));
});

test('a team member\'s run is headed with its coordinator: "Agent Lead › Coder"', () => {
  const { reduce, lines } = load();
  const map = new Map();
  reduce(map, { runId: 'run-lead', conversationId: 'c1', agent: 'Lead', event: { type: 'start', t: 0 } }, 1000);
  const v = reduce(map, { runId: 'run-c', conversationId: 'c1', agent: 'Coder', parentRunId: 'run-lead', event: { type: 'start', t: 0, model: { label: 'Claude' } } }, 2000);
  assert.equal(v.parentRunId, 'run-lead');
  assert.equal(lines(v, 5000)[0].text, '⏳ Agent Lead › Coder · Claude · round 1 · 3s');
  assert.match(lines(map.get('run-lead'), 5000)[0].text, /^⏳ Agent Lead ·/);
});

test('a Before or After run is headed "Lead → Tester (after)", a Before even before its agent\'s run exists', () => {
  const { reduce, lines } = load();
  const map = new Map();
  const b = reduce(map, { runId: 'run-p', conversationId: 'c1', agent: 'Planner', parentRunId: 'run-lead', stage: 'before', stageOf: 'Lead', event: { type: 'start', t: 0 } }, 500);
  assert.match(lines(b, 1500)[0].text, /^⏳ Agent Lead → Planner \(before\) ·/);
  reduce(map, { runId: 'run-lead', conversationId: 'c1', agent: 'Lead', event: { type: 'start', t: 0 } }, 1000);
  const v = reduce(map, { runId: 'run-t', conversationId: 'c1', agent: 'Tester', parentRunId: 'run-lead', stage: 'after', stageOf: 'Lead', event: { type: 'start', t: 0, model: { label: 'Claude' } } }, 2000);
  assert.equal(lines(v, 5000)[0].text, '⏳ Agent Lead → Tester (after) · Claude · round 1 · 3s');
});
