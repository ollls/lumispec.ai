// #20 (2026-12-14): a conversation's agent runs as one timeline (services/runTimeline.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { runTimeline, timelineText, testLine, parse } from '../src/services/runTimeline.js';
import { createAgentRouter } from '../src/routes/agents.js';

const T0 = '2026-12-14T17:00:00.000Z';
const at = (s) => new Date(Date.parse(T0) + s * 1000).toISOString();
const use = (t, name, args, result) => ({ type: 'tool_use', t: t * 1000, name, args, result: typeof result === 'string' ? result : JSON.stringify(result) });
const RUNS = [
  { id: 'r-coder', agent: 'Coder', parentRunId: 'r-lead', startedAt: at(10), status: 'done', ended: 'rounds', rounds: 80, toolCalls: 90, failedCalls: 2, durationMs: 50000, task: 'Build the transport.', answer: 'Partly done.', events: [
    use(5, 'source_test', { }, { command: 'make test', exitCode: 2, passed: false, stdout: 'ok 1\nFAIL test_accept: timeout\n', stderr: '' }),
    use(6, 'source_git', { command: "commit -m 'transport'" }, { exitCode: 0, stdout: '[agent/coder-1 6a5be92] transport\n 2 files changed' }),
    use(7, 'agent_source_run', { command: 'kill %1' }, { error: 'Blocked: agent "Coder" cannot stop a job by its number …' }),
    use(8, 'agent_source_run', { command: './server & sleep 5' }, { exitCode: 124, timedOut: true, stdout: '' }),
    use(9, 'source_read', { path: 'a.c' }, { content: 'x' }),
    { type: 'status', t: 49000, text: 'Its work came into the project: 2 file(s), 1 commit(s) on master.' },
  ] },
  { id: 'r-lead', agent: 'Lead', startedAt: at(0), status: 'running', rounds: 25, toolCalls: 30, elapsedMs: 120000, task: 'Build a KV store.', events: [] },
  { id: 'r-tester', agent: 'Tester', parentRunId: 'r-lead', stage: 'after', stageOf: 'Lead', startedAt: at(70), status: 'done', ended: 'answer', rounds: 5, toolCalls: 6, durationMs: 5000, task: 'Check it.', answer: 'R1 passes', events: [
    use(2, 'source_test', {}, { command: 'make test', exitCode: 0, passed: true, stdout: 'all ok' }),
  ] },
];

test('runTimeline: time order, who called whom, briefs, tests, commits, refusals, time-outs, what came in, endings', () => {
  const e = runTimeline(RUNS);
  assert.deepEqual(e.map(x => [x.agent, x.kind]), [
    ['Lead', 'start'], ['Coder', 'start'], ['Coder', 'test'], ['Coder', 'commit'], ['Coder', 'refused'], ['Coder', 'timeout'],
    ['Coder', 'brought'], ['Coder', 'end'], ['Tester', 'start'], ['Tester', 'test'], ['Tester', 'end'], ['Lead', 'running'],
  ]);
  const by = (agent, kind) => e.find(x => x.agent === agent && x.kind === kind);
  assert.equal(by('Lead', 'start').depth, 0);
  assert.equal(by('Coder', 'start').depth, 1);
  assert.equal(by('Lead', 'start').text, 'Lead started (called by the chat): Build a KV store.');
  assert.equal(by('Coder', 'start').text, 'Coder started (called by Lead): Build the transport.');
  assert.equal(by('Coder', 'start').detail, 'Build the transport.', 'the whole brief');
  assert.equal(by('Tester', 'start').text, 'Tester started (after Lead): Check it.');
  assert.equal(by('Coder', 'test').text, 'test make test → failed (exit 2): FAIL test_accept: timeout');
  assert.equal(by('Tester', 'test').text, 'test make test → passed');
  assert.equal(by('Coder', 'commit').text, 'commit 6a5be92 "transport"');
  assert.match(by('Coder', 'refused').text, /^refused: kill %1 — cannot stop a job by its number/);
  assert.equal(by('Coder', 'timeout').text, 'timed out: ./server & sleep 5');
  assert.equal(by('Coder', 'end').text, 'Coder ended: rounds after 80 rounds, 90 tool calls (2 failed): Partly done.');
  assert.equal(by('Coder', 'end').at, at(60));
  assert.equal(by('Lead', 'running').text, 'Lead still running: round 25, 30 tool calls');
  const text = timelineText(e).split('\n');
  assert.equal(text[0], '17:00:00 ▶ Lead started (called by the chat): Build a KV store.');
  assert.equal(text[2], '17:00:15   · Coder · test make test → failed (exit 2): FAIL test_accept: timeout');
});

test('a result the run record cut at 4,000 characters is still read: a long passing test is not "failed"', () => {
  const full = JSON.stringify({ command: 'make test', exitCode: 0, passed: true, stdout: 'ok\n'.repeat(3000), stderr: '' });
  const cut = `${full.slice(0, 4000)}… [${full.length} chars]`;
  assert.deepEqual([parse(cut).exitCode, parse(cut).passed, parse(cut).command], [0, true, 'make test']);
  const e = runTimeline([{ id: 'r', agent: 'Coder', startedAt: T0, status: 'done', ended: 'answer', durationMs: 1, events: [use(1, 'source_test', {}, cut)] }]);
  assert.equal(e.find(x => x.kind === 'test').text, 'test make test → passed');
  assert.equal(testLine('building\n3 tests, 1 failure\n'), '3 tests, 1 failure');
});

test('GET /api/agents/timeline: the conversation\'s runs over the days since it began', async () => {
  let asked = null;
  const app = express();
  app.use('/api/agents', createAgentRouter({
    root: '/nonexistent-lumispec-test', tools: () => [], models: () => [{ id: 'main', label: 'Main', configured: true }], refresh: async () => {},
    conversation: (id) => (id === 'c-1' ? { id, title: 'KV', createdAt: '2026-12-13T22:00:00.000Z' } : null),
    runs: { findFullRuns: async (q) => { asked = q; return RUNS; } },
  }));
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}/api/agents`;
    const r = await (await fetch(`${base}/timeline?conversation=c-1`)).json();
    assert.equal(asked.conversationId, 'c-1');
    assert.equal(asked.days[0], '2026-12-13', 'from the day it began');
    assert.equal(r.conversation.title, 'KV');
    assert.equal(r.runs, 3);
    assert.equal(r.entries.length, 12);
    assert.match(r.text, /^17:00:00 ▶ Lead started/);
    assert.equal((await fetch(`${base}/timeline`)).status, 400);
  } finally { server.close(); }
});
