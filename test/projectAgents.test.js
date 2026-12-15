// Agents per project (dev4, 2026-12-12): <project>/.lumispec/agents, built-ins as templates a project
// is set up from, the Agent designer app-wide and never the chat's.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import express from 'express';
import config from '../src/config.js';
import { projectAgentsRoot, setupProjectAgents, projectAgentsStatus, builtinKindsWith, listAgents, createAgent, AGENTS_GITIGNORE_LINE, offPluginsOf } from '../src/services/agents.js';
import { createAgentRouter } from '../src/routes/agents.js';
import pluginAgents from '../src/tools/plugin-agents.js';

const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });
const temp = (p = 'pa-') => { const d = mkdtempSync(join(tmpdir(), p)); made.push(d); return d; };
const TOOLS = ['source_read', 'source_write', 'source_edit', 'agent_source_run', 'source_git', 'source_test', 'wiki_scan', 'wiki_index', 'wiki_remove'].map(name => ({ name, group: 'source', available: true }));
const MODELS = [{ id: 'main', label: 'Main', configured: true }];
const ENV = { tools: TOOLS, models: MODELS };

test('the agents folder is <project>/.lumispec/agents; no project, no folder', () => {
  assert.equal(projectAgentsRoot('/x/proj'), '/x/proj/.lumispec/agents');
  assert.equal(projectAgentsRoot(''), null);
  assert.deepEqual(listAgents(ENV, null), []);
  assert.equal(createAgent({ name: 'A', description: 'd', prompt: 'p' }, ENV, null).status, 409);
});

test('the current project follows config.sourceDir (what source_project switches)', () => {
  const was = config.sourceDir;
  const a = temp(), b = temp();
  try {
    config.sourceDir = a;
    setupProjectAgents({ kinds: ['coder'], env: ENV });
    assert.deepEqual(listAgents(ENV).map(x => x.id), ['coder']);
    config.sourceDir = b;
    assert.deepEqual(listAgents(ENV), [], 'another project: its own agents, none yet');
  } finally { config.sourceDir = was; }
});

test('setup: a template brings the templates it names; nothing written twice; nothing committed', () => {
  assert.deepEqual(builtinKindsWith(['lead']), ['coder', 'wiki', 'closer', 'tester', 'lead'], 'Lead brings Coder and Tester, Tester brings Closer, Closer brings Wiki');
  assert.deepEqual(builtinKindsWith(['planner']), ['coder', 'wiki', 'closer', 'tester', 'lead', 'planner'], 'Planner brings Lead, which brings Coder and Tester (and Closer, and Wiki)');
  assert.deepEqual(builtinKindsWith(['coder']), ['coder']);
  const p = temp();
  const out = setupProjectAgents({ kinds: ['planner'], env: ENV, project: p });
  assert.deepEqual(out.written.map(w => w.kind), ['coder', 'wiki', 'closer', 'tester', 'lead', 'planner']);
  assert.deepEqual(out.added, ['coder', 'wiki', 'closer', 'tester', 'lead']);
  const lead = out.agents.find(a => a.id === 'lead');
  assert.deepEqual(lead.team, ['coder']);
  assert.equal(lead.before, '');
  assert.equal(lead.after, 'tester');
  assert.equal(out.agents.find(a => a.id === 'planner').after, 'lead');
  assert.deepEqual([out.agents.find(a => a.id === 'tester').after, out.agents.find(a => a.id === 'tester').afterReplaces], ['closer', true], 'Closer settles Tester\'s report');
  const again = setupProjectAgents({ kinds: ['lead', 'coder-solo'], env: ENV, project: p });
  assert.deepEqual(again.written.map(w => w.kind), ['coder-solo']);
  assert.deepEqual(again.skipped, ['coder', 'wiki', 'closer', 'tester', 'lead']);
  assert.deepEqual(readdirSync(join(p, '.lumispec', 'agents')).sort(), ['closer.md', 'coder-solo.md', 'coder.md', 'lead.md', 'planner.md', 'tester.md', 'wiki.md']);
  assert.match(setupProjectAgents({ kinds: ['wizard'], env: ENV, project: p }).error, /No template called "wizard"/);
  assert.match(setupProjectAgents({ kinds: [], env: ENV, project: p }).error, /at least one/);
});

test('setup with gitignore: one line added once, the rest of .gitignore kept', () => {
  const p = temp();
  writeFileSync(join(p, '.gitignore'), 'node_modules');
  setupProjectAgents({ kinds: ['coder'], gitignore: true, env: ENV, project: p });
  setupProjectAgents({ kinds: ['tester'], gitignore: true, env: ENV, project: p });
  assert.equal(readFileSync(join(p, '.gitignore'), 'utf-8'), `node_modules\n${AGENTS_GITIGNORE_LINE}\n`);
});

test('status: the project, its folder, whether it is a git repo, the templates', () => {
  const p = temp();
  let st = projectAgentsStatus(ENV, p);
  assert.equal(st.exists, false);
  assert.equal(st.isRepo, false);
  assert.equal(st.count, 0);
  assert.equal(st.templates.find(t => t.kind === 'lead').name, 'Lead');
  mkdirSync(join(p, '.git'));
  setupProjectAgents({ kinds: ['coder'], env: ENV, project: p });
  st = projectAgentsStatus(ENV, p);
  assert.deepEqual([st.exists, st.isRepo, st.count], [true, true, 1]);
  assert.equal(projectAgentsStatus(ENV, null).project, null);
});

test('REST: the designer lives in the app folder, project agents in the project; each is changed where it lives', async () => {
  const p = temp(), appRoot = temp('pa-app-');
  const app = express(); app.use(express.json());
  app.use('/api/agents', createAgentRouter({ project: () => p, projectRoot: () => projectAgentsRoot(p), appRoot, tools: () => TOOLS, models: () => MODELS, refresh: async () => {} }));
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}/api/agents`;
  const json = { 'Content-Type': 'application/json' };
  try {
    const list = await (await fetch(url)).json();
    assert.deepEqual(list.map(a => a.app).sort(), ['designer', 'supervisor'], 'a fresh project has no agents; the designer and the Supervisor are the app\'s');
    assert.ok(!existsSync(join(p, '.lumispec')), 'listing writes nothing into the project');
    assert.deepEqual(readdirSync(appRoot).sort(), ['agent-designer.md', 'supervisor.md']);
    const made = await (await fetch(url, { method: 'POST', headers: json, body: JSON.stringify({ name: 'Writer', description: 'Writes.', prompt: 'Write.' }) })).json();
    assert.ok(existsSync(join(p, '.lumispec', 'agents', `${made.id}.md`)), 'a new agent goes into the project');
    const designer = list.find(a => a.app === 'designer');
    const patched = await (await fetch(`${url}/${designer.id}`, { method: 'PATCH', headers: json, body: JSON.stringify({ maxRounds: 9 }) })).json();
    assert.equal(patched.maxRounds, 9);
    assert.ok(readFileSync(join(appRoot, `${designer.id}.md`), 'utf-8').includes('maxRounds: 9'), 'changed in the app folder');
    const st = await (await fetch(`${url}/project`)).json();
    assert.deepEqual([st.project, st.count], [p, 1]);
  } finally { server.close(); }
});

test('REST: no project open — the list has only the app agents, creating or setting up says why', async () => {
  const appRoot = temp('pa-app-');
  const app = express(); app.use(express.json());
  app.use('/api/agents', createAgentRouter({ project: () => '', projectRoot: () => null, appRoot, tools: () => TOOLS, models: () => MODELS, refresh: async () => {} }));
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}/api/agents`;
  const json = { 'Content-Type': 'application/json' };
  try {
    assert.deepEqual((await (await fetch(url)).json()).map(a => a.app).sort(), ['designer', 'supervisor']);
    const c = await fetch(url, { method: 'POST', headers: json, body: JSON.stringify({ name: 'W', description: 'd', prompt: 'p' }) });
    assert.equal(c.status, 409);
    assert.match((await c.json()).error, /No project is open/);
    assert.equal((await fetch(`${url}/setup`, { method: 'POST', headers: json, body: '{}' })).status, 409);
  } finally { server.close(); }
});

test('the chat sees the current project\'s agents only — never the designer, never a template', () => {
  const was = config.sourceDir;
  const p = temp();
  try {
    config.sourceDir = p;
    assert.match(pluginAgents.cardStatus().text, /^No agents yet/);
    pluginAgents.promptTail({});
    assert.ok(!existsSync(join(p, '.lumispec')), 'the chat\'s prompt writes nothing');
    setupProjectAgents({ kinds: ['coder-solo', 'tester'], env: ENV, project: p });
    assert.match(pluginAgents.cardStatus().text, /of 4 agents/, 'the project\'s four (Tester brings Closer, Closer brings Wiki), no designer');
  } finally { config.sourceDir = was; }
});

test('a project with no agents: the chat is told so, and "ask Lead" gets that, not a guess', async () => {
  const { agentsNoteFor, countProjectAgents } = await import('../src/services/projectAgents.js');
  const { runAgentTool } = await import('../src/tools/plugin-agents.js');
  const was = config.sourceDir;
  const p = temp();
  try {
    config.sourceDir = p;
    assert.equal(countProjectAgents(p), 0);
    assert.match(agentsNoteFor(p), /has no agents yet.*Set up agents for this project/);
    const tail = pluginAgents.promptTail({});
    assert.match(tail, /^## Agents\nThis project \(.+\) has no agents yet/);
    assert.match(tail, /do not do the agent's work in its name/);
    const out = await runAgentTool({ name: 'Lead', task: 'build it' }, {}, { list: () => [], find: () => null });
    assert.match(out.error, /has no agents yet/);
    setupProjectAgents({ kinds: ['coder'], env: ENV, project: p });
    assert.equal(countProjectAgents(p), 1);
    assert.equal(agentsNoteFor(p), null);
    assert.doesNotMatch(pluginAgents.promptTail({}) || '', /has no agents yet/);
    config.sourceDir = '';
    assert.equal(pluginAgents.promptTail({}), '', 'no project: nothing');
  } finally { config.sourceDir = was; }
});

test('an agent run cannot change .lumispec (the project\'s agents); the chat can', async () => {
  const { default: src, agentLumispecCommandProblem } = await import('../src/tools/plugin-source.js');
  const p = temp();
  setupProjectAgents({ kinds: ['coder'], env: ENV, project: p });
  const agent = { agent: 'Coder', projectDir: p, autorun: true, confirmFn: async () => true, allowedTools: new Set(['source_write']) };
  const file = '.lumispec/agents/coder.md';
  const before = readFileSync(join(p, file), 'utf-8');
  assert.match((await src.tools.source_write.execute({ path: file, content: 'x' }, agent)).error, /cannot change \.lumispec\/agents\/coder\.md/);
  assert.match((await src.tools.source_edit.execute({ path: file, old_string: 'name: Coder', new_string: 'name: X' }, agent)).error, /cannot change/);
  assert.match((await src.tools.source_delete.execute({ path: file }, agent)).error, /cannot change/);
  assert.match((await src.tools.source_write.execute({ path: '.lumispec/new.md', content: 'x' }, agent)).error, /cannot change/);
  assert.equal(readFileSync(join(p, file), 'utf-8'), before);
  assert.ok(!(await src.tools.source_write.execute({ path: 'src/ok.js', content: 'x' }, agent)).error, 'elsewhere is fine');
  // the chat, asked by the user
  const chat = { projectDir: p, autorun: true, confirmFn: async () => true };
  assert.ok(!(await src.tools.source_edit.execute({ path: file, old_string: 'name: Coder', new_string: 'name: Builder' }, chat)).error);
  // commands
  const ctx = { agent: 'Tester' };
  for (const c of ['rm .lumispec/agents/coder.md', 'echo x > .lumispec/agents/a.md', "sed -i 's/a/b/' .lumispec/agents/coder.md", 'git checkout -- .lumispec']) assert.ok(agentLumispecCommandProblem(c, ctx), c);
  for (const c of ['cat .lumispec/agents/coder.md', 'ls .lumispec', 'rm src/old.js']) assert.equal(agentLumispecCommandProblem(c, ctx), null, c);
  assert.equal(agentLumispecCommandProblem('rm .lumispec/agents/coder.md', {}), null, 'the chat');
});

test('the old app-wide agents move to data/agents.old once; the app agents stay; nothing is deleted', async () => {
  const { retireAppWideAgents } = await import('../src/services/agents.js');
  const root = join(temp(), 'agents');
  mkdirSync(root);
  writeFileSync(join(root, 'agent-designer.md'), '---\nname: Agent designer\napp: designer\n---\nDesign.\n');
  writeFileSync(join(root, 'lead-copy.md'), '---\nname: Lead Claude\n---\nLead.\n');
  writeFileSync(join(root, 'coder.md'), '---\nname: Coder\nbuiltin: coder\n---\nCode.\n');
  mkdirSync(`${root}.old`);
  writeFileSync(join(`${root}.old`, 'coder.md'), 'an earlier one');
  assert.deepEqual(retireAppWideAgents(root).sort(), ['coder.md', 'lead-copy.md']);
  assert.deepEqual(readdirSync(root), ['agent-designer.md']);
  assert.deepEqual(readdirSync(`${root}.old`).sort(), ['coder-2.md', 'coder.md', 'lead-copy.md']);
  assert.equal(readFileSync(join(`${root}.old`, 'coder.md'), 'utf-8'), 'an earlier one', 'never overwritten');
  assert.deepEqual(retireAppWideAgents(root), [], 'once');
});

// #17 (2026-12-14): a project's agent behind its template is shown, and updated without losing the user's changes.
test('update from template: out-of-date fields and missing templates; the user\'s own changes stay', async () => {
  const { builtinOutdated, updateFromTemplate, updateAgent } = await import('../src/services/agents.js');
  const { BUILTINS, BUILTIN_PREVIOUS } = await import('../src/services/builtinAgents.js');
  const p = temp();
  setupProjectAgents({ kinds: ['tester'], env: ENV, project: p });
  const root = projectAgentsRoot(p);
  rmSync(join(root, 'closer.md'));
  // A Tester written by the template before Closer, with one change of the user's own.
  const old = BUILTIN_PREVIOUS.tester.at(-2).prompt;   // before the port line and the branch wording
  assert.ok(updateAgent('tester', { prompt: old, after: '', afterReplaces: false, maxRounds: 55 }, ENV, root).agent);
  const all = () => listAgents(ENV, root);
  const t = () => all().find(a => a.id === 'tester');
  const o = builtinOutdated(t(), all());
  assert.deepEqual(o.fields.sort(), ['afterReplaces', 'prompt'], 'never changed by the user: behind the template');
  assert.deepEqual(o.missing, ['closer'], 'the template now names Closer');
  assert.ok(!o.fields.includes('maxRounds'), 'the user\'s change is not "out of date"');

  const r = updateFromTemplate('tester', ENV, root);
  assert.deepEqual(r.added, ['closer']);
  assert.deepEqual(r.updated.sort(), ['after', 'afterReplaces', 'prompt']);
  assert.equal(t().prompt, BUILTINS.tester.defaults.prompt);
  assert.deepEqual([t().after, t().afterReplaces], ['closer', true], 'linked to the Closer it added');
  assert.equal(t().maxRounds, 55, 'the user\'s change stays (Reset to template would undo it)');
  assert.deepEqual(builtinOutdated(t(), all()), { fields: [], missing: [] }, 'up to date now');
  assert.deepEqual(updateFromTemplate('tester', ENV, root), { agent: t(), added: [], updated: [] }, 'again: nothing to do');

  // A prompt the user rewrote is never "out of date", whatever the template does.
  updateAgent('tester', { prompt: 'My own tester prompt.' }, ENV, root);
  assert.deepEqual(builtinOutdated(t(), all()).fields, []);
  assert.match(updateFromTemplate('nobody', ENV, root).error, /was not made from a template/);
});

test('setup: a template whose plugin is off says so (it is set up anyway)', () => {
  const tools = TOOLS.map(t => (t.name.startsWith('wiki_') ? { ...t, available: false, plugin: 'Wiki' } : t));
  const p = temp();
  const st = projectAgentsStatus({ tools, models: MODELS }, p, projectAgentsRoot(p));
  assert.deepEqual(st.templates.find(t => t.kind === 'wiki').offPlugins, ['Wiki']);
  assert.deepEqual(st.templates.find(t => t.kind === 'coder').offPlugins, []);
  assert.deepEqual(offPluginsOf(['source_run', 'nope'], [{ name: 'agent_source_run', available: false, plugin: 'Source' }]), ['Source'], 'source_run is checked as agent_source_run; unknown tools left out');
});
