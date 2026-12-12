// Agents step 5b: run records (services/agentRuns.js) and their routes — the live event stream and
// the run lookups (routes/agents.js), over HTTP with a temp log directory.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import express from 'express';
import {
  startRun, recordEvent, finishRun, getRun, listRuns, subscribe, outcomeOf,
  _resetRunsForTests, KEEP_FINISHED, RESULT_CHARS, findRuns, findRun, dateOfRunId, newRunId,
} from '../src/services/agentRuns.js';
import { closeEventStreams, createAgentRouter } from '../src/routes/agents.js';
import { createAgent } from '../src/services/agents.js';

const logDir = mkdtempSync(join(tmpdir(), 'agent-runs-'));
after(() => rmSync(logDir, { recursive: true, force: true }));
beforeEach(() => _resetRunsForTests());
const model = { kind: 'llama', backendLabel: 'llama.cpp', model: 'Qwen4' };

test('a run records rounds, tool calls with outcomes and timing, and ends in the day\'s log', async () => {
  const seen = [];
  const off = subscribe(m => seen.push(m));
  const t0 = 1_800_000_000_000;
  const run = startRun({ conversationId: 'c1', agent: 'Researcher', model, task: 'Find x.' }, t0);
  recordEvent(run, { type: 'round_start', round: 0, promptTokens: 900, limit: 131072, load: { busy: 1, total: 1 } }, t0 + 5);
  recordEvent(run, { type: 'first_token', round: 0, waitMs: 2400 }, t0 + 2405);
  recordEvent(run, { type: 'reasoning', text: 'hmm' }, t0 + 2500);
  recordEvent(run, { type: 'round_end', round: 0, ms: 4000, completionTokens: 80 }, t0 + 4005);
  recordEvent(run, { type: 'tool_start', call: 0, name: 'web_fetch', args: { url: 'https://a.example/' } }, t0 + 4010);
  recordEvent(run, { type: 'tool_use', call: 0, name: 'web_fetch', args: { url: 'https://a.example/' }, result: JSON.stringify({ text: 'x'.repeat(RESULT_CHARS + 100) }), ms: 1200 }, t0 + 5210);
  recordEvent(run, { type: 'tool_use', call: 1, name: 'web_search', args: { query: 'x' }, result: '{"error":"HTTP 401"}', ms: 300 }, t0 + 5300);
  await finishRun(run, { text: 'Answer.', ended: 'answer', promptTokens: 2000, contextLimit: 131072 }, { now: t0 + 9000, logDir });
  off();

  const r = getRun(run.id);
  assert.equal(r.status, 'done');
  assert.equal(r.durationMs, 9000);
  assert.equal(r.rounds, 1);
  assert.equal(r.toolCalls, 2);
  assert.equal(r.failedCalls, 1);
  assert.deepEqual(r.model, { kind: 'llama', label: 'llama.cpp', name: 'Qwen4' });
  assert.ok(!r.events.some(e => e.type === 'reasoning'), 'reasoning tokens are not recorded');
  const fetchEv = r.events.find(e => e.type === 'tool_use' && e.name === 'web_fetch');
  assert.equal(fetchEv.t, 5210);
  assert.match(fetchEv.result, /… \[\d+ chars\]$/, 'results are clipped on the run');
  assert.equal(r.events.find(e => e.name === 'web_search' && e.type === 'tool_use').detail, 'HTTP 401');

  assert.ok(seen.every(m => m.runId === run.id && m.conversationId === 'c1' && m.agent === 'Researcher'));
  assert.ok(seen.every(m => m.event.result === undefined), 'the live stream carries outcomes, not result text');
  assert.deepEqual(seen.map(m => m.event.type), ['start', 'round_start', 'first_token', 'round_end', 'tool_start', 'tool_use', 'tool_use', 'end']);

  const [file] = readdirSync(logDir);
  assert.match(file, /^agent-runs_\d{4}-\d{2}-\d{2}\.jsonl$/);
  const logged = JSON.parse(readFileSync(join(logDir, file), 'utf-8').trim());
  assert.equal(logged.id, run.id);
  assert.equal(logged.answer, 'Answer.');
  assert.equal(logged._t0, undefined);
});

test('a stopped run and a failed one are told apart; finishing twice changes nothing', async () => {
  const a = startRun({ agent: 'A' });
  await finishRun(a, { text: '', ended: 'aborted', error: 'Stopped before the agent answered.' }, { logDir });
  assert.equal(getRun(a.id).status, 'stopped');
  const b = startRun({ agent: 'B' });
  await finishRun(b, { text: '', ended: 'error', error: 'llama-server is not reachable' }, { logDir });
  assert.equal(getRun(b.id).status, 'failed');
  await finishRun(b, { text: 'late' }, { logDir });
  assert.equal(getRun(b.id).status, 'failed');
});

test('listRuns: newest first, by conversation, running only; old finished runs are pruned', async () => {
  const running = startRun({ conversationId: 'c2', agent: 'Live' });
  for (let i = 0; i < KEEP_FINISHED + 5; i++) await finishRun(startRun({ conversationId: 'c1', agent: `A${i}` }), { text: 'x', ended: 'answer' }, { logDir });
  const all = listRuns({ limit: 1000 });
  assert.equal(all.length, KEEP_FINISHED + 1, 'finished runs beyond the limit are dropped; running ones never');
  assert.equal(all[0].agent, `A${KEEP_FINISHED + 4}`);
  assert.deepEqual(listRuns({ running: true }).map(r => r.id), [running.id]);
  assert.ok(Array.isArray(listRuns({ running: true })[0].events), 'running runs carry their events for a page that connects late');
  assert.equal(listRuns({ conversationId: 'c2' }).length, 1);
});

test('outcomeOf reads ok / failed / denied / fallback', () => {
  assert.deepEqual(outcomeOf('{"a":1}'), { outcome: 'ok' });
  assert.equal(outcomeOf('{"error":"x"}').outcome, 'failed');
  assert.equal(outcomeOf('{"denied":true}').outcome, 'denied');
  assert.equal(outcomeOf('{"fallback":"no extension"}').outcome, 'fallback');
  assert.deepEqual(outcomeOf('not json'), { outcome: 'ok' });
});

test('REST: the events stream sends a snapshot, then live events; runs are listed and fetched', async () => {
  const app = express();
  app.use('/api/agents', createAgentRouter({ root: logDir, tools: () => [], models: () => [] }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/agents`;
  const ctl = new AbortController();
  try {
    const before = startRun({ conversationId: 'c9', agent: 'Early' });
    const res = await fetch(`${base}/events`, { signal: ctl.signal });
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const next = async () => {
      while (!buf.includes('\n\n')) buf += dec.decode((await reader.read()).value, { stream: true });
      const i = buf.indexOf('\n\n'); const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
      return JSON.parse(chunk.replace(/^data: /, ''));
    };
    const snap = await next();
    assert.equal(snap.type, 'snapshot');
    assert.deepEqual(snap.runs.map(r => r.agent), ['Early']);

    recordEvent(before, { type: 'tool_start', call: 0, name: 't', args: {} });
    const live = await next();
    assert.equal(live.runId, before.id);
    assert.equal(live.event.type, 'tool_start');
    ctl.abort();

    await finishRun(before, { text: 'ok', ended: 'answer' }, { logDir });
    const list = await (await fetch(`${base}/runs?conversation=c9`)).json();
    assert.equal(list[0].id, before.id);
    const one = await (await fetch(`${base}/runs/${before.id}`)).json();
    assert.equal(one.status, 'done');
    assert.equal((await fetch(`${base}/runs/run-nope`)).status, 404);
  } finally {
    ctl.abort();
    server.closeAllConnections?.();
    server.close();
  }
});

test('an agent called "Events" gets an id that is not a route', () => {
  const root = mkdtempSync(join(tmpdir(), 'agents-reserved-'));
  try {
    const out = createAgent({ name: 'Events', description: 'd', prompt: 'p' }, { tools: [], models: [{ id: 'main', label: 'Main' }] }, root);
    assert.equal(out.agent.id, 'events-agent');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a conversation\'s runs survive a restart: read back from the run log of their day', async () => {
  const t0 = Date.parse('2026-12-12T03:34:00Z');
  const lead = startRun({ id: newRunId(t0), conversationId: 'conv-x', agent: 'Lead', model }, t0);
  const coder = startRun({ id: newRunId(t0 + 5), conversationId: 'conv-x', agent: 'Coder', model, parentRunId: lead.id }, t0 + 5);
  coder.brought = { applied: true, files: 1, commits: 1, nothing: false, dropped: 0 };
  await finishRun(coder, { text: 'ok', rounds: 2, ended: 'answer' }, { now: t0 + 60_000, logDir });
  await finishRun(lead, { text: 'all done', rounds: 4, ended: 'answer' }, { now: t0 + 90_000, logDir });
  startRun({ conversationId: 'other', agent: 'Coder', model }, t0);
  assert.equal(dateOfRunId(lead.id), '2026-12-12');
  assert.equal(dateOfRunId('nonsense'), null);

  _resetRunsForTests();                          // the app restarted: nothing in memory
  assert.deepEqual(listRuns({ conversationId: 'conv-x' }), []);
  const back = await findRuns({ conversationId: 'conv-x', days: ['2026-12-12', '../etc'] }, { logDir });
  assert.deepEqual(back.map(r => r.agent), ['Coder', 'Lead'], 'newest first, that conversation only');
  assert.deepEqual(back[0].brought, coder.brought);
  assert.equal(back[0].parentRunId, lead.id);
  assert.equal(back[0].events, undefined, 'no events or answers in the list');
  assert.equal(back[1].answer, undefined);
  const one = await findRun(lead.id, { logDir });
  assert.equal(one.answer, 'all done', 'one run from the log comes whole');
  assert.equal(await findRun('run-zzzz-000000', { logDir }), null);
});

test('shutdown: closeEventStreams ends every open /events stream, so server.close() can finish at once', async () => {
  const app = express();
  app.use('/api/agents', createAgentRouter({ root: logDir, tools: () => [], models: () => [] }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/agents`;
  const res = await fetch(`${base}/events`);
  const reader = res.body.getReader();
  await reader.read();   // the snapshot: the stream is open
  const closed = new Promise(r => server.close(r));
  assert.equal(closeEventStreams(), 1);
  while (!(await reader.read()).done) {}   // the client sees the stream end
  await Promise.race([closed, new Promise((_, no) => setTimeout(() => no(new Error('server.close() still waiting')), 3000))]);
  assert.equal(closeEventStreams(), 0, 'nothing left open');
});
