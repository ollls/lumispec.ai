// App agents (APP_AGENT_KINDS in services/agents.js) and Draft from description
// (services/agentDesigner.js, POST /api/agents/draft): an app agent is stored like any agent, is
// never offered to the chat, keeps its kind on every save, and is written again from its default
// when it is missing. The designer's task, answer parsing and checks are pure.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import vm from 'node:vm';
import express from 'express';
import {
  listAgents, createAgent, updateAgent, ensureAppAgent, unavailableReason, findAgent, parseAgentFile, renderAgentFile, validateAgent, LIMITS,
} from '../src/services/agents.js';
import {
  DESIGNER_DEFAULTS, OPEN_ACCESS_TOOLS, designerTask, parseDesignerAnswer, draftFromAnswer, composeSections,
} from '../src/services/agentDesigner.js';
import { agentsSection, runAgentTool } from '../src/tools/plugin-agents.js';
import { createAgentRouter } from '../src/routes/agents.js';

const TOOLS = [
  { name: 'web_search', description: 'Search the web. More text.', available: true, plugin: 'Browser Search' },
  { name: 'web_fetch', description: 'Fetch a page.', available: true, plugin: 'Browser Search' },
  { name: 'run_python', description: 'Run Python.', available: true, plugin: 'Code Execution' },
  { name: 'mail', description: 'Mail.', available: false, plugin: 'Mail' },
  { name: 'agent', description: 'Agents.', available: true, plugin: 'Agents' },
];
const MODELS = [{ id: 'main', label: 'Main', configured: true }, { id: 'llama', label: 'llama.cpp', configured: true }];
const ENV = { tools: TOOLS, models: MODELS };
const dirs = [];
const tempRoot = () => { const d = mkdtempSync(join(tmpdir(), 'app-agents-')); dirs.push(d); return d; };
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));

test('ensureAppAgent: written on Main from its default, found again afterwards, recreated when deleted', () => {
  const root = tempRoot();
  const a = ensureAppAgent('designer', DESIGNER_DEFAULTS, ENV, root);
  assert.equal(a.id, 'agent-designer');
  assert.equal(a.app, 'designer');
  assert.equal(a.feature, 'Draft from description');
  assert.equal(a.model, 'main');
  assert.deepEqual(a.errors, []);
  assert.match(readFileSync(join(root, 'agent-designer.md'), 'utf-8'), /^app: designer$/m);
  assert.equal(ensureAppAgent('designer', DESIGNER_DEFAULTS, ENV, root).id, 'agent-designer', 'not written twice');
  assert.equal(readdirSync(root).length, 1);

  updateAgent('agent-designer', { model: 'llama', name: 'My designer' }, ENV, root);
  assert.equal(ensureAppAgent('designer', DESIGNER_DEFAULTS, ENV, root).model, 'llama', 'the user\'s choice is kept');
  rmSync(join(root, 'agent-designer.md'));
  const back = ensureAppAgent('designer', DESIGNER_DEFAULTS, ENV, root);
  assert.equal(back.model, 'main', 'recreated on Main');
  assert.equal(back.name, 'Agent designer');
});

test('ensureAppAgent: a user agent holding the id or the name is left alone', () => {
  const root = tempRoot();
  writeFileSync(join(root, 'agent-designer.md'), renderAgentFile({ ...DESIGNER_DEFAULTS, app: '', created: 'c', updated: 'u' }));
  const a = ensureAppAgent('designer', DESIGNER_DEFAULTS, ENV, root);
  assert.equal(a.id, 'agent-designer-2');
  assert.equal(a.name, 'Agent designer 2');
  assert.equal(listAgents(ENV, root).find(x => x.id === 'agent-designer').app, undefined);
});

test('an app agent stays one: saves keep the kind, REST create cannot make one, an unknown kind is ignored', () => {
  const root = tempRoot();
  ensureAppAgent('designer', DESIGNER_DEFAULTS, ENV, root);
  const u = updateAgent('agent-designer', { app: '', think: false }, ENV, root);
  assert.equal(u.agent.app, 'designer');
  const c = createAgent({ name: 'Sneaky', description: 'd', prompt: 'p', app: 'designer' }, ENV, root);
  assert.equal(c.agent.app, undefined);
  assert.equal(validateAgent({ ...DESIGNER_DEFAULTS, app: 'nope' }, ENV).agent.app, undefined);
  assert.equal(parseAgentFile(renderAgentFile({ ...DESIGNER_DEFAULTS, created: 'c', updated: 'u' }), 'x').app, '', 'no app line for an ordinary agent');
});

test('an app agent is never offered to the chat, even when switched on, and the agent tool refuses it', async () => {
  const root = tempRoot();
  ensureAppAgent('designer', DESIGNER_DEFAULTS, ENV, root);
  updateAgent('agent-designer', { enabled: true }, ENV, root);
  const [a] = listAgents(ENV, root);
  assert.match(unavailableReason(a), /app agent \(run by Draft from description\)/);
  assert.equal(agentsSection([a], MODELS), '');
  const out = await runAgentTool({ name: 'Agent designer', task: 't' }, {}, { find: (n) => findAgent(n, ENV, root), list: () => listAgents(ENV, root) });
  assert.match(out.error, /cannot run now: an app agent/);
});

test('designerTask: the description, the live catalog with marks, names in use and the JSON shape', () => {
  const t = designerTask('Read my bank\'s rates page.', { catalog: TOOLS, names: ['Researcher'] });
  assert.match(t, /^Design one agent/);
  assert.match(t, /Read my bank's rates page\./);
  assert.match(t, /- web_search \(Browser Search\) — Search the web\.$/m);
  assert.match(t, /- run_python \(Code Execution\) \[open access\]/);
  assert.doesNotMatch(t, /\bmail\b/, 'a tool that is off does not exist for the designer');
  assert.doesNotMatch(t, /- agent \(/, 'agents cannot be given the agent tool');
  assert.match(t, /Not one of: Researcher\./);
  assert.match(t, /"resultChars": 8000/);
});

test('parseDesignerAnswer: plain, fenced, after a think block or prose, trailing commas; else null', () => {
  assert.deepEqual(parseDesignerAnswer('{"name":"A"}'), { name: 'A' });
  assert.deepEqual(parseDesignerAnswer('<think>{"no":1}</think>Here:\n```json\n{"name":"B",}\n```'), { name: 'B' });
  assert.deepEqual(parseDesignerAnswer('Sure! {"name":"C","tools":["x",]} Done.'), { name: 'C', tools: ['x'] });
  assert.equal(parseDesignerAnswer('no json here'), null);
  assert.equal(parseDesignerAnswer('[1,2]'), null);
});

test('draftFromAnswer: known tools only, open access suggested not ticked, clamps, sections, free name', () => {
  const { draft, dropped, suggested } = draftFromAnswer({
    name: 'Researcher', description: 'Reads.\nPages.', useWhen: 'x'.repeat(300), notFor: 'n',
    tools: ['web_fetch', 'teleport', 'run_python', 'agent', 'mail', 'web_fetch'], maxRounds: 120, resultChars: 7777, think: 'true',
    role: 'R', how: ['fetch', '- check'], ret: '- list',
  }, { catalog: TOOLS, names: ['Researcher'] });
  assert.deepEqual(draft.tools, ['web_fetch']);
  assert.deepEqual(dropped, ['teleport', 'agent', 'mail'], 'off = does not exist');
  assert.deepEqual(suggested, ['run_python']);
  assert.equal(draft.name, 'Researcher 2');
  assert.equal(draft.description, 'Reads. Pages.');
  assert.equal(draft.useWhen.length, LIMITS.useWhen);
  assert.equal(draft.maxRounds, 100, 'clamped to the ceiling');
  assert.equal(draft.resultChars, 8000, 'rounded to the editor\'s step');
  assert.equal(draft.think, true);
  assert.equal(draft.model, 'main');
  assert.equal(draft.prompt, '## Role\nR\n\n## How to work\n- fetch\n- check\n\n## What to return\n- list');
  assert.deepEqual(validateAgent(draft, { ...ENV, others: [{ name: 'Researcher' }] }).errors, []);
  assert.equal(draftFromAnswer({ prompt: 'Free text.' }, { catalog: TOOLS }).draft.prompt, 'Free text.');
});

test('the panel and the server agree: open-access tools and the prompt sections', () => {
  const sandbox = { window: { __agentsPanelNoUI: true }, console };
  vm.runInNewContext(readFileSync(new URL('../src/public/js/agents-panel.js', import.meta.url), 'utf8'), sandbox);
  const P = sandbox.window.AgentsPanel;
  assert.deepEqual(Object.keys(P.OPEN_ACCESS).sort(), [...OPEN_ACCESS_TOOLS].sort());
  const parts = { role: 'R', how: '- a', ret: '' };
  assert.equal(composeSections(parts), P.composePrompt(parts));
});

async function withServer(opts, fn) {
  const app = express();
  app.use(express.json());
  app.use('/api/agents', createAgentRouter({ tools: () => TOOLS, models: () => MODELS, ...opts }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/agents`;
  const call = async (method, path = '', body) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  try { await fn(call); } finally { server.close(); }
}

const fakeTrack = () => {
  const runs = [];
  return { runs, startRun: (r) => { const x = { id: 'run-1', ...r }; runs.push(x); return x; }, recordEvent: () => {}, finishRun: async (r, out) => { r.out = out; } };
};

test('REST draft: runs the designer on its own model, returns a checked draft, stores nothing', async () => {
  const root = tempRoot();
  const track = fakeTrack();
  let seen = null;
  const run = async (def, task, opts) => {
    seen = { def, task, model: opts.model };
    return { text: '```json\n{"name":"Rates reader","description":"Reads a rates page.","tools":["web_fetch","run_python"],"maxRounds":3,"resultChars":6000,"role":"R","how":"- a","ret":"- b"}\n```', toolUses: [], rounds: 1, ended: 'answer' };
  };
  await withServer({ root, run, track, client: (t) => ({ kind: t?.kind || 'main' }) }, async (call) => {
    assert.equal((await call('POST', '/draft', {})).status, 400);
    const r = await call('POST', '/draft', { description: 'Read my bank\'s rates page and list today\'s rates.' });
    assert.equal(r.status, 200);
    assert.equal(r.body.draft.name, 'Rates reader');
    assert.deepEqual(r.body.draft.tools, ['web_fetch']);
    assert.deepEqual(r.body.suggested, ['run_python']);
    assert.equal(r.body.runId, 'run-1');
    assert.equal(r.body.by.name, 'Agent designer');
    assert.equal(seen.def.name, 'Agent designer');
    assert.equal(seen.def.think, true);
    assert.equal(seen.model.kind, 'main', 'Main = the client of the moment');
    assert.match(seen.task, /Read my bank's rates page/);
    assert.equal(track.runs[0].conversationId, null);
    assert.deepEqual(readdirSync(root), ['agent-designer.md'], 'the draft is not stored');

    await call('PATCH', '/agent-designer', { model: 'llama' });
    await call('POST', '/draft', { description: 'x' });
    assert.deepEqual(seen.def.target, { kind: 'llama' }, 'the model picked for the designer');
  });
});

test('REST draft: an answer with no JSON is a 502 naming the run; Delete of an app agent resets it', async () => {
  const root = tempRoot();
  await withServer({ root, run: async () => ({ text: 'I would make a reader agent.', toolUses: [], rounds: 1, ended: 'answer' }), track: fakeTrack(), client: () => ({}) }, async (call) => {
    const r = await call('POST', '/draft', { description: 'x' });
    assert.equal(r.status, 502);
    assert.match(r.body.error, /not a JSON agent configuration/);
    assert.equal(r.body.runId, 'run-1');

    await call('PATCH', '/agent-designer', { model: 'llama', prompt: 'Mine.' });
    const del = await call('DELETE', '/agent-designer');
    assert.equal(del.status, 200);
    assert.equal(del.body.reset, true);
    assert.equal(del.body.agent.model, 'main');
    const back = await call('GET', '/agent-designer');
    assert.equal(back.body.prompt, DESIGNER_DEFAULTS.prompt);
  });
});

test('REST draft: a model that cannot be reached is named as such, not blamed on the answer', async () => {
  const run = async () => ({ text: '', toolUses: [], rounds: 0, ended: 'error', error: 'llama-server is not reachable at http://x. Start it again and resend.' });
  await withServer({ root: tempRoot(), run, track: fakeTrack(), client: () => ({}) }, async (call) => {
    const r = await call('POST', '/draft', { description: 'x' });
    assert.equal(r.status, 502);
    assert.equal(r.body.error, 'Agent designer could not run: llama-server is not reachable at http://x. Start it again and resend.');
  });
});
