// The Supervisor window (services/supervisor.js, routes/supervisor.js): the period one click covers,
// the request it sends, the commands shown, the history kept per conversation, the Supervisor app
// agent that starts with no model, and the route end to end with a fake run.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import express from 'express';
import {
  SUPERVISOR_DEFAULTS, MAX_ENTRIES, periodFor, daysOf, messagesIn, runsIn, supervisorTask, outputOf, commandOf,
  loadHistory, addEntry, clearHistory, validConversationId,
} from '../src/services/supervisor.js';
import { ensureAppAgent, updateAgent, listAgents, cannotRunReason } from '../src/services/agents.js';
import { callerTag } from '../src/tools/index.js';
import { createSupervisorRouter } from '../src/routes/supervisor.js';

const TOOLS = [{ name: 'agent_source_run', description: 'Run.', available: true, plugin: 'Source' }];
const MODELS = [{ id: 'main', label: 'Main', configured: true }, { id: 'claude', label: 'Claude', configured: true }];
const ENV = { tools: TOOLS, models: MODELS };
const dirs = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), 'supervisor-')); dirs.push(d); return d; };
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));

const CONV = {
  id: 'c-1', title: 'Key-value store', createdAt: '2026-12-14T17:20:00.000Z',
  messages: [
    { role: 'user', content: 'Build a key-value store\nwith tests', sentAt: '2026-12-14T17:24:03.000Z' },
    { role: 'assistant', content: 'Planner, then Lead.', sentAt: '2026-12-14T17:30:00.000Z' },
    { role: 'user', content: 'what now?', sentAt: '2026-12-14T19:00:00.000Z' },
  ],
};

test('periodFor: the first look starts at the first message; later ones where the last answer ended', () => {
  const now = new Date('2026-12-14T18:00:00Z');
  assert.deepEqual(periodFor({ entries: [] }, CONV, now), { from: '2026-12-14T17:24:03.000Z', to: '2026-12-14T18:00:00.000Z', first: true });
  assert.deepEqual(periodFor({ entries: [] }, { ...CONV, messages: [] }, now).from, '2026-12-14T17:20:00.000Z', 'no message: when it was created');
  assert.deepEqual(periodFor({ entries: [{ to: '2026-12-14T17:50:00.000Z' }] }, CONV, now), { from: '2026-12-14T17:50:00.000Z', to: '2026-12-14T18:00:00.000Z', first: false });
});

test('daysOf: every UTC day the period touches (the log files to read)', () => {
  assert.deepEqual(daysOf('2026-12-14T17:00:00Z', '2026-12-14T19:00:00Z'), ['2026-12-14']);
  assert.deepEqual(daysOf('2026-12-14T23:50:00Z', '2026-12-16T00:10:00Z'), ['2026-12-14', '2026-12-15', '2026-12-16']);
});

test('messagesIn / runsIn: only the period; a run still running, or ended in the period, is in', () => {
  assert.deepEqual(messagesIn(CONV, '2026-12-14T17:25:00.000Z', '2026-12-14T18:00:00.000Z').map(m => m.content), ['Planner, then Lead.']);
  const runs = [
    { id: 'r-old', agent: 'Planner', status: 'done', startedAt: '2026-12-14T17:00:00.000Z', durationMs: 60000 },
    { id: 'r-lead', agent: 'Lead', status: 'running', startedAt: '2026-12-14T17:25:00.000Z', rounds: 25 },
    { id: 'r-coder', agent: 'Coder', status: 'done', startedAt: '2026-12-14T17:30:00.000Z', durationMs: 20 * 60000, parentRunId: 'r-lead', rounds: 80, ended: 'rounds' },
    { id: 'r-later', agent: 'Tester', status: 'done', startedAt: '2026-12-14T19:00:00.000Z', durationMs: 1000 },
  ];
  const got = runsIn(runs, '2026-12-14T17:45:00.000Z', '2026-12-14T18:00:00.000Z');
  assert.deepEqual(got.map(r => r.id), ['r-lead', 'r-coder']);
  assert.equal(got[1].endedAt, '2026-12-14T17:50:00.000Z');
});

test('supervisorTask: the question with its period, where to look, the messages and the runs (UTC)', () => {
  const runs = [
    { id: 'r-lead', agent: 'Lead', status: 'running', startedAt: '2026-12-14T17:25:00.000Z', rounds: 25, toolCalls: 30 },
    { id: 'r-coder', agent: 'Coder', status: 'done', startedAt: '2026-12-14T17:30:00.000Z', durationMs: 20 * 60000, parentRunId: 'r-lead', rounds: 80, toolCalls: 120, failedCalls: 3, ended: 'rounds', workspace: { name: 'agent/coder-1' } },
  ];
  const t = supervisorTask({ conversation: CONV, from: '2026-12-14T17:24:03.000Z', to: '2026-12-14T18:00:00.000Z', first: true, runs, apiBase: 'http://127.0.0.1:3000/api', logDir: '/app/logs', dataDir: '/app/data', project: '/home/u/kv' });
  assert.match(t, /^What's new in this conversation between 2026-12-14T17:24:03\.000Z and 2026-12-14T18:00:00\.000Z \(UTC\)\?/);
  assert.match(t, /Id: c-1 — "Key-value store"/);
  assert.match(t, /This is the first look at it/);
  assert.match(t, /The app's API: http:\/\/127\.0\.0\.1:3000\/api \(GET only/);
  assert.match(t, /Start here — the conversation's agent runs as one timeline .*: curl -s 'http:\/\/127\.0\.0\.1:3000\/api\/agents\/timeline\?conversation=c-1' \| jq -r \.text/);
  assert.match(t, /Logs: \/app\/logs — for this period: tools_2026-12-14\.log, routes_2026-12-14\.jsonl, agent-runs_2026-12-14\.jsonl/);
  assert.match(t, /Project: \/home\/u\/kv \(its agents: \/home\/u\/kv\/\.lumispec\/agents\)/);
  assert.match(t, /- 17:24:03 user: "Build a key-value store with tests"/);
  assert.match(t, /- 17:30:00 chat: "Planner, then Lead\."/);
  assert.match(t, /- r-lead Lead — started 17:25:00, running since 17:25:00, at round 25, 30 tool calls/);
  assert.match(t, /- r-coder Coder \(for Lead, r-lead\) — started 17:30:00, done at 17:50:00 after 80 rounds, 120 tool calls \(3 failed\); ended: rounds; workspace agent\/coder-1/);
  const none = supervisorTask({ conversation: CONV, from: '2026-12-14T19:30:00.000Z', to: '2026-12-14T19:40:00.000Z', runs: [], apiBase: 'a', logDir: 'l', dataDir: 'd', project: '' });
  assert.match(none, /The last look ended where this period starts/);
  assert.match(none, /## The chat's messages in the period\n- none/);
  assert.match(none, /- none: no agent ran in this period/);
  assert.match(none, /Project: no project folder is set/);
});

test('outputOf / commandOf: a command and what it printed, an error, a refusal, a time-out', () => {
  assert.equal(commandOf({ args: { command: 'git log --oneline -5' } }), 'git log --oneline -5');
  assert.deepEqual(outputOf(JSON.stringify({ command: 'x', exitCode: 1, stdout: 'a\n', stderr: 'b' })), { exitCode: 1, output: 'a\n\n[stderr]\nb' });
  assert.deepEqual(outputOf(JSON.stringify({ error: 'Blocked: agent "Supervisor" cannot cd …' })), { error: 'Blocked: agent "Supervisor" cannot cd …' });
  assert.deepEqual(outputOf(JSON.stringify({ denied: true, message: 'This stops llama-server.' })), { denied: true, output: 'This stops llama-server.' });
  assert.equal(outputOf(JSON.stringify({ exitCode: 124, stdout: '', timedOut: true })).timedOut, true);
  assert.match(outputOf(JSON.stringify({ exitCode: 0, stdout: 'x'.repeat(5000) })).output, /… \[5000 chars\]$/);
});

test('the history: kept per conversation, the oldest dropped past the limit, no path outside the folder', () => {
  const dir = temp();
  assert.deepEqual(loadHistory('c-1', dir), { conversationId: 'c-1', title: '', entries: [] });
  addEntry('c-1', { from: 'a', to: 'b', answer: 'one' }, { title: 'KV', dir });
  const h = loadHistory('c-1', dir);
  assert.equal(h.title, 'KV');
  assert.deepEqual(h.entries.map(e => e.answer), ['one']);
  for (let i = 0; i < MAX_ENTRIES + 5; i++) addEntry('c-1', { answer: `n${i}` }, { dir });
  assert.equal(loadHistory('c-1', dir).entries.length, MAX_ENTRIES);
  assert.equal(loadHistory('c-1', dir).entries.at(-1).answer, `n${MAX_ENTRIES + 4}`);
  assert.equal(validConversationId('../../.env'), false);
  assert.throws(() => loadHistory('../x', dir), /Not a conversation id/);
});

test('the Supervisor app agent: no model until the user picks one, 20 rounds, source_run → agent_source_run', () => {
  const root = temp();
  const a = ensureAppAgent('supervisor', SUPERVISOR_DEFAULTS, ENV, root);
  assert.equal(a.id, 'supervisor');
  assert.equal(a.app, 'supervisor');
  assert.equal(a.model, '', 'never Main by default');
  assert.deepEqual(a.errors, []);
  assert.match(a.warnings.find(w => w.field === 'model').message, /^Pick a model for Supervisor: it has none yet/);
  assert.match(readFileSync(join(root, 'supervisor.md'), 'utf-8'), /^model: $/m);
  assert.equal(a.maxRounds, 20);
  assert.deepEqual(a.tools, ['agent_source_run']);
  assert.equal(a.workspace, 'off');
  assert.match(cannotRunReason(a), /app agent \(run by the Supervisor window\)/);
  updateAgent('supervisor', { model: 'claude' }, ENV, root);
  const b = listAgents(ENV, root).find(x => x.id === 'supervisor');
  assert.equal(b.model, 'claude', 'the choice is kept in its file (restarts)');
  assert.equal(b.warnings.some(w => w.field === 'model'), false);
  // Another app agent still gets Main for an empty model.
  assert.match(SUPERVISOR_DEFAULTS.prompt, /## What to return\nMarkdown, in this order, starting with the first heading — no preamble:/);
});

test('callerTag: the tool log names the conversation, the agent and its run', () => {
  assert.equal(callerTag(null), '');
  assert.equal(callerTag({ conversationId: 'c-1' }), ' · conversation=c-1');
  assert.equal(callerTag({ conversationId: 'c-1', agent: 'Coder', runId: 'run-1' }), ' · conversation=c-1 agent="Coder" run=run-1');
  assert.equal(callerTag({ agent: 'Supervisor', runId: 'run-2' }), ' · agent="Supervisor" run=run-2');
  assert.equal(callerTag({ runId: 'run-3' }), '', 'a run id only with an agent');
});

// ── The route ──────────────────────────────────────

function serve(opts) {
  const app = express();
  app.use('/api/supervisor', createSupervisorRouter(opts));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/supervisor`;
  return { server, base };
}
const events = (text) => text.split('\n\n').filter(Boolean).map(c => JSON.parse(c.replace(/^data: /, '')));

test('route: off with the Agents plugin; 404 for an unknown conversation; a problem until a model is picked', async () => {
  const root = temp(), dir = temp();
  let on = false;
  const { server, base } = serve({ agentsOn: () => on, conversation: (id) => (id === 'c-1' ? CONV : null), appRoot: root, dir, tools: () => TOOLS, models: () => MODELS, now: () => new Date('2026-12-14T18:00:00Z') });
  try {
    let r = await fetch(`${base}/c-1`);
    assert.equal(r.status, 409);
    assert.match((await r.json()).error, /part of the Agents plugin, which is off/);
    on = true;
    assert.equal((await fetch(`${base}/nope`)).status, 404);
    r = await fetch(`${base}/c-1`);
    const s = await r.json();
    assert.equal(s.conversation.title, 'Key-value store');
    assert.match(s.supervisor.problem, /Pick a model for Supervisor/);
    assert.deepEqual(s.next, { from: '2026-12-14T17:24:03.000Z', to: '2026-12-14T18:00:00.000Z', first: true });
    r = await fetch(`${base}/c-1/whats-new`, { method: 'POST' });
    assert.equal(r.status, 409);
    assert.match((await r.json()).error, /^Supervisor cannot run: Pick a model/);
  } finally { server.close(); }
});

test('route: one click streams its commands and the answer, saves it, and the next click starts where it ended', async () => {
  const root = temp(), dir = temp();
  ensureAppAgent('supervisor', SUPERVISOR_DEFAULTS, ENV, root);
  updateAgent('supervisor', { model: 'claude' }, ENV, root);
  let clock = new Date('2026-12-14T18:00:00Z');
  const seen = [];
  const run = async (def, task, o) => {
    seen.push({ def, task, ctx: o.context });
    o.onEvent({ type: 'round_start', round: 0 });
    o.onEvent({ type: 'tool_start', call: 1, name: 'agent_source_run', args: { command: 'git log --oneline -3' } });
    o.onEvent({ type: 'tool_use', call: 1, name: 'agent_source_run', args: { command: 'git log --oneline -3' }, result: JSON.stringify({ exitCode: 0, stdout: 'abc fix\n', stderr: '' }) });
    return { text: '**Now** — Lead at round 25.', rounds: 2, ended: 'answer', toolUses: [] };
  };
  const stopped = [];
  const { server, base } = serve({
    agentsOn: () => true, conversation: () => CONV, appRoot: root, dir, tools: () => TOOLS, models: () => MODELS,
    now: () => clock, run, client: () => ({ kind: 'fake' }), runs: async () => [],
    track: { startRun: () => ({ id: 'run-s1' }), recordEvent: () => {}, finishRun: async () => {} },
    stopLeftovers: async (id) => { stopped.push(id); return []; }, project: () => '/home/u/kv',
    apiBase: () => 'http://127.0.0.1:3000/api', logDir: '/app/logs', dataDir: '/app/data',
  });
  try {
    const r = await fetch(`${base}/c-1/whats-new`, { method: 'POST' });
    assert.equal(r.status, 200);
    const ev = events(await r.text());
    assert.deepEqual(ev.map(e => e.type), ['start', 'round', 'command', 'output', 'entry']);
    assert.deepEqual(ev[0], { type: 'start', from: '2026-12-14T17:24:03.000Z', to: '2026-12-14T18:00:00.000Z', runId: 'run-s1', model: 'Claude' });
    assert.equal(ev[2].command, 'git log --oneline -3');
    assert.deepEqual({ exitCode: ev[3].exitCode, output: ev[3].output }, { exitCode: 0, output: 'abc fix\n' });
    assert.equal(ev[4].entry.answer, '**Now** — Lead at round 25.');
    // The run: autorun, no confirmation (refused), the project folder, never the watched conversation.
    const { ctx, def, task } = seen[0];
    assert.equal(ctx.autorun, true);
    assert.equal(await ctx.confirmFn('stop llama-server?'), false);
    assert.equal(ctx.conversationId, null);
    assert.equal(ctx.projectDir, '/home/u/kv');
    assert.deepEqual(def.tools, ['agent_source_run']);
    assert.equal(def.maxRounds, 20);
    assert.match(task, /^What's new in this conversation between 2026-12-14T17:24:03\.000Z and 2026-12-14T18:00:00\.000Z/);
    assert.deepEqual(stopped, ['run-s1'], 'whatever its commands left running is stopped');
    // Saved, and the next look starts where this one ended.
    const h = JSON.parse(readFileSync(join(dir, 'c-1.json'), 'utf-8'));
    assert.equal(h.entries.length, 1);
    assert.equal(h.entries[0].commands[0].command, 'git log --oneline -3');
    clock = new Date('2026-12-14T18:10:00Z');
    const s = await (await fetch(`${base}/c-1`)).json();
    assert.deepEqual(s.next, { from: '2026-12-14T18:00:00.000Z', to: '2026-12-14T18:10:00.000Z', first: false });
    assert.equal(s.entries.length, 1);
  } finally { server.close(); }
});

test('route: a run with no answer is shown but not saved (the period stays open); one click at a time', async () => {
  const root = temp(), dir = temp();
  ensureAppAgent('supervisor', SUPERVISOR_DEFAULTS, ENV, root);
  updateAgent('supervisor', { model: 'claude' }, ENV, root);
  let release;
  const gate = new Promise(r => { release = r; });
  const run = async () => { await gate; return { text: '', rounds: 0, ended: 'error', error: 'llama-server is not reachable', toolUses: [] }; };
  const { server, base } = serve({
    agentsOn: () => true, conversation: () => CONV, appRoot: root, dir, tools: () => TOOLS, models: () => MODELS,
    run, client: () => ({}), runs: async () => [], stopLeftovers: async () => [],
    track: { startRun: () => ({ id: 'run-x' }), recordEvent: () => {}, finishRun: async () => {} },
  });
  try {
    const first = fetch(`${base}/c-1/whats-new`, { method: 'POST' });
    await new Promise(r => setTimeout(r, 50));
    const second = await fetch(`${base}/c-1/whats-new`, { method: 'POST' });
    assert.equal(second.status, 409);
    assert.match((await second.json()).error, /already looking at this conversation/);
    assert.equal((await (await fetch(`${base}/c-1`)).json()).busy, true);
    release();
    const ev = events(await (await first).text());
    assert.equal(ev.at(-1).type, 'error');
    assert.equal(ev.at(-1).error, 'Supervisor gave no answer: llama-server is not reachable.');
    assert.equal(existsSync(join(dir, 'c-1.json')), false, 'nothing saved');
  } finally { server.close(); }
});

test('Clear: the answers go, where the last one ended stays — the next look starts there, not at the beginning', () => {
  const dir = temp();
  assert.deepEqual(clearHistory('c-1', dir).entries, [], 'nothing saved: nothing to clear');
  assert.equal(existsSync(join(dir, 'c-1.json')), false);
  addEntry('c-1', { from: 'a', to: '2026-12-14T17:50:00.000Z', answer: 'one' }, { title: 'KV', dir });
  const h = clearHistory('c-1', dir);
  assert.deepEqual(h.entries, []);
  assert.equal(h.title, 'KV');
  const back = loadHistory('c-1', dir);
  assert.equal(back.lastTo, '2026-12-14T17:50:00.000Z');
  assert.deepEqual(periodFor(back, CONV, new Date('2026-12-14T18:00:00Z')), { from: '2026-12-14T17:50:00.000Z', to: '2026-12-14T18:00:00.000Z', first: false });
  addEntry('c-1', { from: '2026-12-14T17:50:00.000Z', to: '2026-12-14T18:00:00.000Z', answer: 'two' }, { dir });
  assert.equal(periodFor(loadHistory('c-1', dir), CONV, new Date('2026-12-14T18:30:00Z')).from, '2026-12-14T18:00:00.000Z', 'a newer answer wins over lastTo');
});
