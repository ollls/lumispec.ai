// Starter agents (dev3): the reference Lead and Coder — always in the registry, ordinary agents
// otherwise, reset from their default; the panel is told what differs from it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import express from 'express';
import { ensureStarterAgents, changesFromStarter, createAgent, updateAgent, listAgents, unavailableReason, parseAgentFile } from '../src/services/agents.js';
import { STARTERS, starterChanges } from '../src/services/starterAgents.js';
import { createAgentRouter } from '../src/routes/agents.js';
import { agentsSection } from '../src/tools/plugin-agents.js';

const dirs = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), 'starter-')); dirs.push(d); return d; };
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));
const TOOLS = ['source_read', 'source_write', 'source_edit', 'source_run', 'source_git', 'source_test', 'workspace'].map(name => ({ name, available: true, plugin: 'P' }));
const ENV = { tools: TOOLS, models: [{ id: 'main', label: 'Main', configured: true }] };

test('ensureStarterAgents writes Coder, then Lead with Coder as its team; valid, offered, written once', () => {
  const root = temp();
  const all = ensureStarterAgents(ENV, root);
  const coder = all.find(a => a.starter === 'coder');
  const lead = all.find(a => a.starter === 'lead');
  assert.equal(coder.id, 'coder');
  assert.equal(coder.workspace, 'auto');
  assert.deepEqual(lead.team, ['coder']);
  assert.deepEqual(lead.members, ['coder']);
  for (const a of [coder, lead]) {
    assert.deepEqual(a.errors, [], a.name);
    assert.deepEqual(a.warnings, [], a.name);
    assert.equal(unavailableReason(a), null, `${a.name} is offered`);
  }
  assert.match(agentsSection(all, ENV.models), /- Lead — .*team: Coder/);
  assert.match(agentsSection(all, ENV.models), /- Coder — .*each run in a workspace of its own/);
  assert.match(readFileSync(join(root, 'lead.md'), 'utf-8'), /^starter: lead$/m);
  ensureStarterAgents(ENV, root);
  assert.equal(listAgents(ENV, root).length, 2, 'not written twice');
  assert.deepEqual(changesFromStarter(lead, all), []);
  assert.deepEqual(changesFromStarter(coder, all), []);
});

test('a name or id already taken by the user\'s own agent: the starter gets a number, Lead\'s team follows it', () => {
  const root = temp();
  createAgent({ name: 'Coder', description: 'Mine.', prompt: 'p' }, ENV, root);
  const all = ensureStarterAgents(ENV, root);
  const coder = all.find(a => a.starter === 'coder');
  assert.equal(coder.name, 'Coder 2');
  assert.equal(coder.id, 'coder-2');
  assert.deepEqual(all.find(a => a.starter === 'lead').team, ['coder-2']);
  assert.deepEqual(changesFromStarter(coder, all), [], '"Coder 2" is still its default name');
});

test('a starter stays one through edits; a create cannot make one; changes are listed', () => {
  const root = temp();
  ensureStarterAgents(ENV, root);
  const out = updateAgent('lead', { maxRounds: 20, project: root, prompt: 'Lead differently.' }, ENV, root);
  assert.equal(out.agent.starter, 'lead');
  const all = listAgents(ENV, root);
  assert.deepEqual(changesFromStarter(all.find(a => a.id === 'lead'), all), ['maxRounds', 'prompt'], 'project is the user\'s to set');
  const made = createAgent({ name: 'Fake', description: 'd', prompt: 'p', starter: 'coder' }, ENV, root);
  assert.equal(made.agent.starter, undefined);
  assert.deepEqual(starterChanges({ ...STARTERS.coder.defaults, tools: [...STARTERS.coder.defaults.tools].reverse() }, STARTERS.coder.defaults), [], 'tool order does not count');
});

test('the defaults are the panel\'s section form (Role / How to work / What to return) and name the workspace call', () => {
  for (const s of Object.values(STARTERS)) assert.match(s.defaults.prompt, /^## Role\n[\s\S]*\n## How to work\n[\s\S]*\n## What to return\n/);
  assert.match(STARTERS.lead.defaults.prompt, /"workspace": "coder-1"/);
  assert.ok(STARTERS.lead.defaults.tools.includes('workspace'));
});

test('REST: listing writes them, they carry starterChanges, options carry the defaults, DELETE resets', async () => {
  const root = temp();
  const app = express(); app.use(express.json());
  app.use('/api/agents', createAgentRouter({ root, tools: () => TOOLS, models: () => ENV.models, refresh: async () => {} }));
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}/api/agents`;
  try {
    const list = await (await fetch(url)).json();
    assert.deepEqual(list.filter(a => a.starter).map(a => [a.id, a.starterChanges]), [['coder', []], ['lead', []]]);
    const opts = await (await fetch(`${url}/options`)).json();
    assert.equal(opts.starters.lead.defaults.name, 'Lead');
    assert.match(opts.starters.coder.hint, /workspace/);

    await fetch(`${url}/coder`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ maxRounds: 3 }) });
    assert.deepEqual((await (await fetch(`${url}/coder`)).json()).starterChanges, ['maxRounds']);
    const del = await (await fetch(`${url}/coder`, { method: 'DELETE' })).json();
    assert.equal(del.reset, true);
    assert.equal(del.agent.id, 'coder');
    assert.equal(parseAgentFile(readFileSync(join(root, 'coder.md'), 'utf-8'), 'coder').maxRounds, String(STARTERS.coder.defaults.maxRounds));
    assert.deepEqual((await (await fetch(`${url}/lead`)).json()).team, ['coder'], 'Lead still leads it');
  } finally { server.close(); }
});
