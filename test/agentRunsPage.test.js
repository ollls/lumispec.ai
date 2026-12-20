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

// After the turn: the summary kept under the answer (drawSummaries draws these rows).
const R = (o) => ({ status: 'done', ended: 'answer', rounds: 3, durationMs: 40_000, model: { kind: 'llama', label: 'llama.cpp' }, ...o });

test('the turn summary: Before, the coordinator\'s members in start order, After, each with its outcome', () => {
  const { summaryRows, summaryHead, runsOfTurn } = load();
  const lead = R({ id: 'L', agent: 'Lead Claude', startedAt: '2026-12-12T03:33:48Z', rounds: 13, durationMs: 330_000, model: { kind: 'claude', label: 'Claude' } });
  const list = [
    R({ id: 'T', agent: 'Tester', parentRunId: 'L', stage: 'after', startedAt: '2026-12-12T03:39:19Z', rounds: 23, durationMs: 169_000 }),
    R({ id: 'C2', agent: 'Coder', parentRunId: 'L', startedAt: '2026-12-12T03:34:25.500Z', workspace: { name: 'coder-2' }, brought: { applied: true, files: 2, commits: 1 } }),
    R({ id: 'C1', agent: 'Coder', parentRunId: 'L', startedAt: '2026-12-12T03:34:25.000Z', workspace: { name: 'coder-1' }, status: 'done', ended: 'rounds', brought: { applied: false, nothing: true, dropped: 1 } }),
    lead,
    R({ id: 'P', agent: 'Planner', parentRunId: 'L', stage: 'before', startedAt: '2026-12-12T03:33:10Z', failedCalls: 1 }),
    R({ id: 'old', agent: 'Coder', startedAt: '2026-12-12T03:00:00Z' }),
  ];
  const mine = runsOfTurn(list, '2026-12-12T03:32:41Z', '2026-12-12T03:50:00Z');
  assert.equal(mine.length, 5, 'a run of an earlier turn is left out');
  const rows = summaryRows(mine);
  assert.deepEqual(JSON.parse(JSON.stringify(rows.map(r => [r.depth, r.text]))), [
    [0, '✓ Lead Claude · Claude · 13 rounds · 5m 30s'],
    [1, '✓ before: Planner · 3 rounds · 40s · 1 failed call'],
    [1, '⚠ Coder (coder-1) · 3 rounds · 40s · ran out of rounds · nothing applied'],
    [1, '✓ Coder (coder-2) · 3 rounds · 40s · 2 files into the project'],
    [1, '✓ after: Tester · 23 rounds · 2m 49s'],
  ]);
  assert.equal(rows[0].runId, 'L');
  assert.equal(summaryHead(mine), 'Agents — 5 runs · 8m 58s');   // 03:33:10 → Tester's end 03:42:08
});

test('the turn summary: failed, stopped and conflicting runs say so', () => {
  const { summaryText } = load();
  assert.equal(summaryText(R({ agent: 'Coder', status: 'failed', ended: 'error' }), { usualModel: 'llama.cpp' }), '✗ Coder · 3 rounds · 40s');
  assert.equal(summaryText(R({ agent: 'Coder', status: 'stopped', ended: 'aborted' }), { usualModel: 'llama.cpp' }), '■ Coder · 3 rounds · 40s');
  assert.equal(summaryText(R({ agent: 'Coder', brought: { applied: false, error: true } }), { usualModel: 'llama.cpp' }), '✓ Coder · 3 rounds · 40s · not applied (conflict)');
  assert.equal(summaryText(R({ agent: 'Coder', brought: { applied: false, nothing: true, dropped: 0 } }), { usualModel: 'llama.cpp' }), '✓ Coder · 3 rounds · 40s · no changes');
  assert.equal(summaryText(R({ agent: 'Coder' }), { usualModel: 'Claude' }), '✓ Coder · llama.cpp · 3 rounds · 40s', 'a model unlike most of the turn\'s is named');
});

// Step 12 (the sealed Tester): the check and the closing in the live block and the turn summary.
test('the live block shows the Tester\'s verdict when it comes', () => {
  const { reduce, lines } = load();
  const map = new Map();
  const m = (event) => ({ runId: 'chk', conversationId: 'c1', agent: 'Tester', parentRunId: 'L', stage: 'check', stageOf: 'Lead', event });
  reduce(map, m({ type: 'start', t: 0, model: { label: 'llama.cpp' } }), 1000);
  reduce(map, m({ type: 'verdict', verdict: 'not-done', text: 'NOT DONE · 2 of 3 requirements pass' }), 2000);
  reduce(map, m({ type: 'end', t: 5000, status: 'done', rounds: 4, toolCalls: 9 }), 6000);
  const text = lines(map.get('chk'), 6000).map(l => [l.tone, l.text]);
  assert.deepEqual(JSON.parse(JSON.stringify(text.slice(0, 2))), [['head', '✓ Agent Lead → Tester (check) finished · 4 rounds · 9 tool calls · 5s'], ['warn', '✗ NOT DONE · 2 of 3 requirements pass']]);
  reduce(map, { ...m({ type: 'verdict', verdict: 'done', text: 'DONE · 3 of 3 requirements pass' }), runId: 'chk2' }, 7000);
  assert.deepEqual(JSON.parse(JSON.stringify(lines(map.get('chk2'), 7000).find(l => /DONE/.test(l.text)))), { tone: 'ok', text: '✓ DONE · 3 of 3 requirements pass' });
});

test('the turn summary: the check and the closing under the agent, after its members and before its After, the verdict named', () => {
  const { summaryRows } = load();
  const list = [
    R({ id: 'W', agent: 'Wiki', parentRunId: 'L', stage: 'after', startedAt: '2026-12-18T10:20:00Z' }),
    R({ id: 'K', agent: 'Closer', parentRunId: 'L', stage: 'closing', startedAt: '2026-12-18T10:15:00Z' }),
    R({ id: 'T', agent: 'Tester', parentRunId: 'L', stage: 'check', startedAt: '2026-12-18T10:10:00Z', check: { verdict: 'done', text: 'DONE · 3 of 3 requirements pass' } }),
    R({ id: 'C', agent: 'Coder', parentRunId: 'L', startedAt: '2026-12-18T10:01:00Z' }),
    R({ id: 'L', agent: 'Lead', startedAt: '2026-12-18T10:00:00Z' }),
  ];
  assert.deepEqual(JSON.parse(JSON.stringify(summaryRows(list).map(r => [r.depth, r.text]))), [
    [0, '✓ Lead · 3 rounds · 40s'],
    [1, '✓ Coder · 3 rounds · 40s'],
    [1, '✓ check: Tester · 3 rounds · 40s · DONE · 3 of 3 requirements pass'],
    [1, '✓ closing: Closer · 3 rounds · 40s'],
    [1, '✓ after: Wiki · 3 rounds · 40s'],
  ]);
  const nd = summaryRows([R({ id: 'L', agent: 'Lead', startedAt: 'a' }), R({ id: 'T', agent: 'Tester', parentRunId: 'L', stage: 'check', startedAt: 'b', check: { verdict: 'not-done', text: 'NOT DONE · 1 of 2 requirements pass' } })]);
  assert.equal(nd[1].tone, 'warn', 'a NOT DONE stands out');
});

test('continueTurn: the last turn with a NOT DONE check of the open check\'s agent', () => {
  const A = load();
  const nd = (owner) => ({ stage: 'check', stageOf: owner, check: { verdict: 'not-done' } });
  const turns = [[nd('Coder Solo')], [{ agent: 'Lead' }], [nd('Coder Solo'), { stage: 'closing' }], [{ stage: 'check', stageOf: 'Coder Solo', check: { verdict: 'done' } }]];
  assert.equal(A.continueTurn(turns, { owner: 'Coder Solo' }), 2);
  assert.equal(A.continueTurn(turns, { owner: 'Lead' }), -1);
  assert.equal(A.continueTurn(turns, null), -1);
});
