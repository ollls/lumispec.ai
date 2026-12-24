// Agents step 4: the store (services/agents.js) and its REST routes (routes/agents.js), on a temp
// directory with a fake tool catalog and fake model choices.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import express from 'express';
import {
  validateAgent, renderAgentFile, parseAgentFile, runnableAgent, parseToolList, slugify,
  listAgents, createAgent, updateAgent, deleteAgent, findAgent, NEW_AGENT_DEFAULTS, unavailableReason, needsToolsHint, cannotRunReason,
  closingOf, envAt, duplicateAgent, hasCommitSync,
} from '../src/services/agents.js';
import { createAgentRouter, modelOptions } from '../src/routes/agents.js';

const TOOLS = [
  { name: 'web_search', available: true, plugin: 'Browser Search', group: 'browser' },
  { name: 'web_fetch', available: true, plugin: 'Browser Search', group: 'browser' },
  { name: 'mail', available: false, plugin: 'Mail', group: 'mail' },
];
const MODELS = [
  { id: 'main', label: 'Main', configured: true },
  { id: 'llama', label: 'llama.cpp', configured: true },
  { id: 'claude', label: 'Claude', configured: false, dataRecipient: 'Anthropic' },
];
const ENV = { tools: TOOLS, models: MODELS };
const dirs = [];
const tempRoot = () => { const d = mkdtempSync(join(tmpdir(), 'agents-')); dirs.push(d); return d; };
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));

const RESEARCHER = {
  name: 'Researcher',
  description: 'Finds and reads web pages on a question and reports what they say, with sources.',
  tools: ['web_search', 'web_fetch'],
  prompt: 'You are a careful web researcher.\n\nCite every source.',
};

test('validateAgent: defaults, clean values, and every field checked', () => {
  const ok = validateAgent({ ...NEW_AGENT_DEFAULTS, ...RESEARCHER }, ENV);
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.agent.tools, ['web_search', 'web_fetch']);
  assert.equal(ok.agent.model, 'main');
  assert.equal(ok.agent.maxRounds, 8);

  const bad = validateAgent({ name: '', description: '', prompt: '', model: 'gpt', tools: 'nope, agent', maxRounds: 150, resultChars: 'x' }, ENV);
  const fields = bad.errors.map(e => e.field).sort();
  assert.deepEqual(fields, ['description', 'model', 'name', 'prompt', 'resultChars', 'maxRounds', 'tools', 'tools'].sort());
  assert.ok(bad.errors.some(e => /cannot call other agents/.test(e.message)));
  assert.ok(bad.errors.some(e => /no tool called "nope"/.test(e.message)));
});

test('validateAgent: a tool whose plugin is off and an unconfigured backend are warnings, not errors', () => {
  const v = validateAgent({ ...RESEARCHER, tools: ['mail'], model: 'claude' }, ENV);
  assert.deepEqual(v.errors, []);
  assert.deepEqual(v.warnings.map(w => w.field).sort(), ['model', 'tools']);
});

test('validateAgent: names are unique regardless of case', () => {
  const v = validateAgent(RESEARCHER, { ...ENV, others: [{ id: 'r', name: 'researcher' }] });
  assert.match(v.errors[0].message, /already called/);
});

test('file round-trip keeps every field; a file without frontmatter is all prompt', () => {
  const a = { ...NEW_AGENT_DEFAULTS, ...RESEARCHER, created: '2026-12-09T00:00:00.000Z', updated: '2026-12-09T00:00:00.000Z' };
  const back = parseAgentFile(renderAgentFile(a), 'researcher');
  const v = validateAgent(back, ENV);
  assert.deepEqual(v.errors, []);
  assert.deepEqual(v.agent, validateAgent(a, ENV).agent);
  const bare = parseAgentFile('Just do the job.', 'bare');
  assert.equal(bare.prompt, 'Just do the job.');
  assert.equal(bare.name, 'bare');
});

test('"Tell the agent its limits": on by default (also for files written before it), off kept, passed to the run', () => {
  const old = parseAgentFile('---\nname: Old\ndescription: d\nmodel: main\ntools:\n---\nP', 'old');
  assert.equal(validateAgent(old, ENV).agent.tellLimits, true);
  const off = { ...NEW_AGENT_DEFAULTS, ...RESEARCHER, tellLimits: false, created: 'c', updated: 'u' };
  const text = renderAgentFile(off);
  assert.match(text, /^tellLimits: false$/m);
  assert.equal(validateAgent(parseAgentFile(text, 'r'), ENV).agent.tellLimits, false);
  assert.equal(runnableAgent({ ...RESEARCHER, tellLimits: false }).tellLimits, false);
  assert.equal(runnableAgent({ ...RESEARCHER }).tellLimits, true);
});

test('Think: off by default, stored, passed to the run; the editor learns which models can think', () => {
  const old = parseAgentFile('---\nname: Old\ndescription: d\nmodel: main\ntools:\n---\nP', 'old');
  assert.equal(validateAgent(old, ENV).agent.think, false);
  const on = { ...NEW_AGENT_DEFAULTS, ...RESEARCHER, think: true, created: 'c', updated: 'u' };
  assert.match(renderAgentFile(on), /^think: true$/m);
  assert.equal(validateAgent(parseAgentFile(renderAgentFile(on), 'r'), ENV).agent.think, true);
  assert.equal(runnableAgent({ ...RESEARCHER, think: true }).think, true);
  assert.equal(runnableAgent({ ...RESEARCHER }).think, false);
  const client = (can) => ({ backendLabel: 'x', model: 'm', configured: () => true, canThink: () => can });
  const opts = modelOptions({ main: client(true), backends: [{ id: 'llama', client: client(true) }, { id: 'claude', client: client(false) }] });
  assert.deepEqual(opts.map(o => o.canThink), [true, true, false]);
});

test('runnableAgent: main has no target (the chat model at run time), a Models id becomes the target', () => {
  assert.equal(runnableAgent({ ...RESEARCHER, model: 'main' }).target, undefined);
  assert.deepEqual(runnableAgent({ ...RESEARCHER, model: 'claude-opus' }).target, { id: 'claude-opus' });
  assert.deepEqual(parseToolList(' a, b ,a\nc'), ['a', 'b', 'c']);
  assert.equal(slugify('Web Researcher #2'), 'web-researcher-2');
});

test('store: create, list, find, update (rename keeps the file), delete', () => {
  const root = tempRoot();
  const t0 = new Date('2026-12-09T10:00:00Z');
  const c = createAgent(RESEARCHER, ENV, root, t0);
  assert.equal(c.agent.id, 'researcher');
  assert.equal(c.agent.created, t0.toISOString());
  assert.equal(createAgent({ ...RESEARCHER, name: 'Researcher' }, ENV, root).status, 400, 'duplicate name');
  const twin = createAgent({ ...RESEARCHER, name: 'Researcher!' }, ENV, root);
  assert.equal(twin.errors?.[0]?.field, 'name', 'punctuation outside the name rule');

  const u = updateAgent('researcher', { name: 'Web researcher', maxRounds: 12 }, ENV, root, new Date('2026-12-09T11:00:00Z'));
  assert.equal(u.agent.id, 'researcher');
  assert.equal(u.agent.maxRounds, 12);
  assert.equal(u.agent.created, t0.toISOString());
  assert.equal(u.agent.prompt, RESEARCHER.prompt, 'untouched fields kept');
  assert.equal(findAgent('web researcher', ENV, root)?.id, 'researcher');
  assert.equal(findAgent('researcher', ENV, root)?.id, 'researcher', 'by id too');
  assert.equal(updateAgent('researcher', { maxRounds: 0 }, ENV, root).status, 400);
  assert.equal(updateAgent('nobody', {}, ENV, root).status, 404);

  assert.deepEqual(deleteAgent('researcher', root), { deleted: 'researcher' });
  assert.equal(deleteAgent('researcher', root).status, 404);
  assert.deepEqual(readdirSync(root), []);
});

test('store: a hand-edited file with problems is listed with its errors, not dropped', () => {
  const root = tempRoot();
  writeFileSync(join(root, 'broken.md'), '---\nname: Broken\nmodel: gpt-9\ntools: web_search, teleport\nmaxRounds: 150\n---\n\nDo it.\n');
  writeFileSync(join(root, 'Not An Id.md'), 'ignored');
  const [a] = listAgents(ENV, root);
  assert.equal(listAgents(ENV, root).length, 1);
  assert.equal(a.id, 'broken');
  assert.deepEqual(a.errors.map(e => e.field).sort(), ['description', 'maxRounds', 'model', 'tools']);
});

test('modelOptions: main first, then every backend with its label, configured state and data recipient', () => {
  const fake = (label, extra = {}) => ({ backendLabel: label, model: null, configured: () => true, dataRecipient: null, ...extra });
  const opts = modelOptions({
    main: fake('llama.cpp'),
    backends: [{ id: 'llama', client: fake('llama.cpp') }, { id: 'claude', client: fake('Claude', { model: 'claude-x', configured: () => false, dataRecipient: 'Anthropic' }) }],
  });
  assert.deepEqual(opts.map(o => o.id), ['main', 'llama', 'claude']);
  assert.match(opts[0].label, /now llama\.cpp/);
  assert.deepEqual(opts[2], { id: 'claude', label: 'Claude', model: 'claude-x', configured: false, dataRecipient: 'Anthropic', canThink: false, alwaysThinks: false });
});

test('REST: the whole cycle over HTTP', async () => {
  const root = tempRoot();
  const app = express();
  app.use(express.json());
  app.use('/api/agents', createAgentRouter({ root, tools: () => TOOLS, models: () => MODELS }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/agents`;
  const call = async (method, path = '', body) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  try {
    const opts = await call('GET', '/options');
    assert.equal(opts.status, 200);
    assert.deepEqual(opts.body.models.map(m => m.id), ['main', 'llama', 'claude']);
    assert.equal(opts.body.defaults.maxRounds, 8);
    assert.deepEqual(opts.body.limits.maxRounds, { min: 1, max: 140 });
    assert.equal(opts.body.tools.find(t => t.name === 'mail').available, false);

    const bad = await call('POST', '', { name: 'X' });
    assert.equal(bad.status, 400);
    assert.ok(bad.body.errors.some(e => e.field === 'description'));

    const made = await call('POST', '', { ...RESEARCHER, tools: ['web_search', 'mail'] });
    assert.equal(made.status, 201);
    assert.equal(made.body.id, 'researcher');
    assert.equal(made.body.warnings[0].field, 'tools');

    const list = await call('GET');
    assert.deepEqual(list.body.map(a => a.id).sort(), ['agent-designer', 'researcher'], 'the app agent is always listed');
    const r = list.body.find(a => a.id === 'researcher');
    assert.equal(r.prompt, undefined, 'the list leaves the prompt out');
    assert.equal(r.promptChars, RESEARCHER.prompt.length);

    const one = await call('GET', '/researcher');
    assert.equal(one.body.prompt, RESEARCHER.prompt);

    const patched = await call('PATCH', '/researcher', { enabled: false, model: 'llama' });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.enabled, false);
    assert.match(readFileSync(join(root, 'researcher.md'), 'utf-8'), /^model: llama$/m);
    assert.equal((await call('PATCH', '/researcher', { model: 'gpt' })).status, 400);
    assert.equal((await call('GET', '/nobody')).status, 404);
    assert.equal((await call('GET', '/..%2Fsecrets')).status, 404, 'ids are checked before any path is built');

    assert.equal((await call('DELETE', '/researcher')).status, 200);
    assert.equal((await call('DELETE', '/researcher')).status, 404);
  } finally {
    server.close();
  }
});

test('routing lines: "Use it when" / "Not for" are one short line each, stored and read back', () => {
  const a = { ...NEW_AGENT_DEFAULTS, ...RESEARCHER, useWhen: '  headlines,\n top news.  ', notFor: 'whole articles;', created: 'c', updated: 'u' };
  const v = validateAgent(a, ENV);
  assert.deepEqual(v.errors, []);
  assert.equal(v.agent.useWhen, 'headlines, top news', 'one line, trailing punctuation dropped');
  assert.equal(v.agent.notFor, 'whole articles');
  assert.equal(validateAgent(parseAgentFile(renderAgentFile({ ...a, ...v.agent }), 'r'), ENV).agent.useWhen, 'headlines, top news');
  const long = validateAgent({ ...RESEARCHER, useWhen: 'x'.repeat(151) }, ENV);
  assert.match(long.errors.find(e => e.field === 'useWhen').message, /at most 150 characters: it is in every chat prompt/);
});

test('REST preview: the prompt a run would build from unsaved fields, and the chat\'s line; nothing stored', async () => {
  const root = tempRoot();
  const app = express();
  app.use(express.json());
  const fake = { refreshToolFormat: async () => 'json', promptRules: () => [] };
  app.use('/api/agents', createAgentRouter({ root, tools: () => TOOLS, models: () => MODELS, client: () => fake,
    describe: (names) => ({ lines: names.map(n => `- ${n}: does ${n}`).join('\n'), missing: [] }) }));
  const server = app.listen(0);
  try {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/agents/preview`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...RESEARCHER, useWhen: 'research questions', notFor: 'one named page', prompt: '## Role\nYou research.', tellLimits: true, maxRounds: 5 }),
    });
    const body = await r.json();
    assert.equal(r.status, 200);
    assert.match(body.prompt, /^## Role\nYou research\.\n\n## Where your answer goes/);
    assert.match(body.prompt, /## Your limits[\s\S]*up to 5 tool-call rounds[\s\S]*- web_search: does web_search/);
    assert.equal(body.chars, body.prompt.length);
    assert.match(body.chatLine, /^- Researcher — .*\. Use when: research questions\. Not for: one named page\. \(tools: web_search/);
    assert.deepEqual(readdirSync(root), [], 'nothing written');
  } finally { server.close(); }
});

test('a no-tools agent whose prompt asks it to fetch or search is warned about — and still offered', () => {
  const asked = validateAgent({ ...RESEARCHER, tools: [], prompt: '## Role\nFetch headlines from news site: cnn.com' }, ENV);
  assert.deepEqual(asked.errors, []);
  const w = asked.warnings.find(x => x.field === 'prompt');
  assert.match(w.message, /no tools, but its prompt asks it to reach outside the task \("web pages"\)/, "the first match, here in the description");
  assert.equal(unavailableReason({ ...asked.agent, errors: asked.errors, warnings: asked.warnings }), null, 'a warning, not a block');
  const translator = validateAgent({ ...RESEARCHER, description: 'Translates text given in the task.', tools: [], prompt: 'Translate the text into Spanish; keep names and formatting.' }, ENV);
  assert.equal(translator.warnings.some(x => x.field === 'prompt'), false);
  const withTool = validateAgent({ ...RESEARCHER, tools: ['web_search'], prompt: 'fetch cnn.com' }, ENV);
  assert.equal(withTool.warnings.some(x => x.field === 'prompt'), false);
  for (const t of ['look up the price', 'read https://x.org/a', 'open cnn.com', 'browse the web']) assert.ok(needsToolsHint(t), t);
});

test('validateAgent: a model saved before Models (`claude`) is stored as the entry id that answers to it', () => {
  const models = [
    { id: 'main', label: 'Main', configured: true },
    { id: 'local', label: 'llama.cpp', configured: true, aliases: ['llama'] },
    { id: 'claude-opus', label: 'Claude Opus', configured: true, aliases: ['claude'] },
  ];
  const v = validateAgent({ ...RESEARCHER, model: 'claude' }, { ...ENV, models });
  assert.deepEqual(v.errors, []);
  assert.equal(v.agent.model, 'claude-opus');
  assert.equal(validateAgent({ ...RESEARCHER, model: 'llama' }, { ...ENV, models }).agent.model, 'local');
  assert.equal(validateAgent({ ...RESEARCHER, model: 'claude-opus' }, { ...ENV, models }).agent.model, 'claude-opus');
});

test('validateAgent: a model this machine lacks keeps its value, is an error (cannot run), and says what to do', () => {
  const v = validateAgent({ ...RESEARCHER, model: 'opus' }, ENV);
  assert.equal(v.agent.model, 'opus', 'nothing is lost');
  assert.match(v.errors[0].message, /"opus" is not in Models on this machine: pick another model, or add one with the id "opus"/);
  assert.equal(cannotRunReason({ ...v.agent, enabled: true, errors: v.errors, warnings: v.warnings }), v.errors[0].message);
});

test('the real switch list: aliases come from Models, the first entry of each type answers to its name', async () => {
  const { useTestModels, resetModels } = await import('./helpers/models.js');
  const { modelStore, backendOptions, modelIdFor } = await import('../src/services/models/index.js');
  try {
    useTestModels();
    modelStore().add({ kind: 'claude', name: 'Claude Opus', model: 'claude-opus-5-5', secret: 'anthropic' });
    const opts = modelOptions();
    assert.deepEqual(opts.map(o => [o.id, o.aliases]), [['main', undefined], ['llama', undefined], ['claude', undefined], ['claude-opus', undefined]],
      'an entry with the type\'s own id needs no alias');
    modelStore().setActive('claude-opus');
    modelStore().remove('claude');
    assert.deepEqual(backendOptions().map(o => [o.id, o.aliases]), [['llama', []], ['claude-opus', ['claude']]]);
    assert.equal(modelIdFor('claude'), 'claude-opus');
    assert.equal(modelIdFor('gpt'), null);
    assert.equal(validateAgent({ ...RESEARCHER, model: 'claude' }, { ...ENV, models: modelOptions() }).agent.model, 'claude-opus');
  } finally { resetModels(); }
});

// ── Checked by Tester, Closing, Closer (docs/dev/AGENTS_DESIGN.md, Design 2026-12-18, build step 7) ──

const BUILDER = { name: 'Lead', description: 'Builds a feature with its team and reports what changed.', prompt: 'Build it.' };
const CLOSER = { name: 'Closer', description: 'Settles the Tester\'s branch and documents the change.', prompt: 'Close it.' };
const msgs = (list, field) => list.filter(x => x.field === field).map(x => x.message).join(' | ');

test('checked / closing / closer: saved only when set, read back, handed to the runner', () => {
  const v = validateAgent({ ...NEW_AGENT_DEFAULTS, ...BUILDER, checked: 'true', closing: 'Closer' }, ENV);
  assert.deepEqual(v.errors, []);
  assert.equal(v.agent.checked, true);
  assert.equal(v.agent.closing, 'closer');
  assert.equal(v.agent.closer, false);
  const text = renderAgentFile({ ...v.agent, created: 'c', updated: 'u' });
  assert.match(text, /\nchecked: true\nclosing: closer\n/);
  assert.doesNotMatch(text, /closer: /);
  const back = validateAgent(parseAgentFile(text, 'lead'), ENV).agent;
  assert.equal(back.checked, true); assert.equal(back.closing, 'closer');
  assert.deepEqual([runnableAgent(back).checked, runnableAgent(back).closing, runnableAgent(back).closer], [true, 'closer', false]);
  const plain = renderAgentFile({ ...validateAgent({ ...NEW_AGENT_DEFAULTS, ...BUILDER }, ENV).agent, created: 'c', updated: 'u' });
  assert.doesNotMatch(plain, /checked|closing|closer/, 'an ordinary agent\'s file is as before');
});

test('closer: always a workspace and other agents only; never checked, never an app agent', () => {
  const v = validateAgent({ ...NEW_AGENT_DEFAULTS, ...CLOSER, closer: true }, ENV);
  assert.deepEqual(v.errors, []);
  assert.equal(v.agent.workspace, 'auto');
  assert.equal(v.agent.offeredTo, 'team');
  assert.match(renderAgentFile({ ...v.agent, created: 'c', updated: 'u' }), /\ncloser: true\n/);
  assert.equal(validateAgent({ ...NEW_AGENT_DEFAULTS, ...CLOSER, closer: true, workspace: 'git' }, { ...ENV, workspaceIds: ['git'] }).agent.workspace, 'git', 'a chosen provider stays');
  assert.match(msgs(validateAgent({ ...NEW_AGENT_DEFAULTS, ...CLOSER, closer: true, checked: true }, ENV).errors, 'checked'), /A Closer is not checked by the Tester/);
  assert.match(msgs(validateAgent({ ...NEW_AGENT_DEFAULTS, ...CLOSER, closer: true, app: 'designer' }, ENV).errors, 'closer'), /app agent cannot be a Closer/);
  assert.match(msgs(validateAgent({ ...NEW_AGENT_DEFAULTS, ...BUILDER, checked: true, app: 'designer' }, ENV).errors, 'checked'), /app agent is not checked/);
});

test('checked: Report only is refused with it; a team member and a project without git are warned', () => {
  assert.match(msgs(validateAgent({ ...NEW_AGENT_DEFAULTS, ...BUILDER, checked: true, reportOnly: true, workspace: 'auto' }, ENV).errors, 'checked'), /Report only keeps its work out of the project/);
  const coder = validateAgent({ ...NEW_AGENT_DEFAULTS, ...BUILDER, name: 'Coder', id: 'coder', checked: true }, { ...ENV, others: [{ id: 'lead', name: 'Lead', team: ['coder'] }] });
  assert.match(msgs(coder.warnings, 'checked'), /in the team of "Lead": inside a team it is checked on every part/);
  assert.match(msgs(validateAgent({ ...NEW_AGENT_DEFAULTS, ...BUILDER, checked: true }, { ...ENV, gitRepo: false }).warnings, 'checked'), /not a git repository.*does not run until the project is one, with a first commit/);
  assert.equal(msgs(validateAgent({ ...NEW_AGENT_DEFAULTS, ...BUILDER, checked: true }, { ...ENV, gitRepo: true }).warnings, 'checked'), '');
  // 2026-12-24, tmp1: a repository with no commit gave no verdict after the whole run.
  assert.match(msgs(validateAgent({ ...NEW_AGENT_DEFAULTS, ...BUILDER, checked: true }, { ...ENV, gitRepo: true, gitCommit: false }).warnings, 'checked'), /has no commit yet.*does not run until the first commit/);
  assert.equal(msgs(validateAgent({ ...NEW_AGENT_DEFAULTS, ...BUILDER, checked: true }, { ...ENV, gitRepo: true, gitCommit: true }).warnings, 'checked'), '');
  assert.equal(msgs(validateAgent({ ...NEW_AGENT_DEFAULTS, ...BUILDER, checked: true }, { ...ENV, gitRepo: true, gitCommit: undefined }).warnings, 'checked'), '', 'not known: no warning');
  assert.equal(msgs(validateAgent({ ...NEW_AGENT_DEFAULTS, ...BUILDER, checked: false }, { ...ENV, gitRepo: true, gitCommit: false }).warnings, 'checked'), '', 'unchecked: no warning');
  assert.equal(msgs(validateAgent({ ...NEW_AGENT_DEFAULTS, ...BUILDER, checked: false }, { ...ENV, gitRepo: false }).warnings, 'checked'), '', 'unchecked: no warning');
});

test('closing: a name that is gone or not a Closer, several Closers and no choice, itself, a loop', () => {
  const closer = { id: 'closer', name: 'Closer', closer: true };
  const docs = { id: 'docs', name: 'Docs', closer: 'true' };   // raw, as listAgents passes it
  const plain = { id: 'wiki', name: 'Wiki' };
  const v = (fields, others) => validateAgent({ ...NEW_AGENT_DEFAULTS, ...BUILDER, id: 'lead', checked: true, ...fields }, { ...ENV, others });
  assert.match(msgs(v({ closing: 'gone' }, [closer]).warnings, 'closing'), /no agent "gone": after a DONE nothing closes/);
  assert.match(msgs(v({ closing: 'wiki' }, [closer, plain]).warnings, 'closing'), /"Wiki" is not marked Closer/);
  assert.match(msgs(v({}, [closer, docs]).warnings, 'closing'), /Several agents are Closers \(Closer, Docs\): pick one in Closing, or None/);
  assert.equal(msgs(v({}, [closer]).warnings, 'closing'), '', 'one Closer: the default');
  assert.equal(msgs(v({ closing: 'none' }, [closer, docs]).warnings, 'closing'), '', 'None is a choice');
  assert.equal(msgs(v({ closing: 'docs' }, [closer, docs]).warnings, 'closing'), '');
  assert.match(msgs(v({ closing: 'lead' }, [closer]).errors, 'closing'), /its own Closing/);
  const looping = { id: 'closer', name: 'Closer', closer: true, after: 'lead' };
  assert.match(msgs(v({ closing: 'closer' }, [looping]).errors, 'closing'), /This makes a loop: Lead → \(Closing\) Closer → \(After\) Lead/);
  assert.match(msgs(v({}, [looping]).errors, 'closing'), /loop/, 'the default closer counts too');
  assert.deepEqual(v({ checked: false, closing: 'closer' }, [looping]).errors, [], 'unchecked: Closing means nothing, no loop');
});

test('after: a Closer named in an ordinary After is warned', () => {
  const v = validateAgent({ ...NEW_AGENT_DEFAULTS, ...BUILDER, after: 'closer' }, { ...ENV, others: [{ id: 'closer', name: 'Closer', closer: true }] });
  assert.match(msgs(v.warnings, 'after'), /"Closer" is a Closer: a closer runs from Checked by Tester/);
});

test('closingOf: the named Closer, else the only one; none, several, gone or unmarked → null', () => {
  const c1 = { id: 'closer', name: 'Closer', closer: true }, c2 = { id: 'docs', name: 'Docs', closer: true }, w = { id: 'wiki', name: 'Wiki' };
  const lead = (closing, checked = true) => ({ id: 'lead', name: 'Lead', checked, closing });
  assert.equal(closingOf(lead(''), [c1, w]), c1);
  assert.equal(closingOf(lead(''), [c1, c2]), null);
  assert.equal(closingOf(lead('Docs'), [c1, c2]), c2);
  assert.equal(closingOf(lead('none'), [c1]), null);
  assert.equal(closingOf(lead('wiki'), [c1, w]), null);
  assert.equal(closingOf(lead('closer', false), [c1]), null);
});

test('listAgents: a Closer is reachable through Closing, and the project\'s git is found', () => {
  const project = tempRoot();
  const root = join(project, '.lumispec', 'agents');
  const env = { ...ENV, gitRepo: undefined };
  assert.ok(createAgent({ ...CLOSER, closer: true }, env, root).agent);
  let closer = listAgents(env, root).find(a => a.id === 'closer');
  assert.match(msgs(closer.warnings, 'offeredTo'), /No checked agent closes with it/);
  assert.ok(createAgent({ ...BUILDER, checked: true }, env, root).agent);
  const all = listAgents(env, root);
  closer = all.find(a => a.id === 'closer');
  assert.equal(msgs(closer.warnings, 'offeredTo'), '');
  assert.deepEqual(closer.closingFor, ['Lead']);
  assert.match(unavailableReason(closer), /closing after the Tester's DONE on Lead/);
  assert.match(msgs(all.find(a => a.id === 'lead').warnings, 'checked'), /not a git repository/);
  writeFileSync(join(project, '.git'), 'gitdir: elsewhere\n');   // a worktree's .git is a file
  assert.equal(envAt({}, root).gitRepo, true);
  assert.equal(envAt({}, tempRoot()).gitRepo, undefined, 'not a project\'s agents folder');
  const copy = duplicateAgent('closer', env, root);
  assert.equal(copy.agent.closer, true, 'a duplicate keeps the box');
  assert.equal(updateAgent('lead', { closing: 'none' }, env, root).agent.closing, 'none');
});

// 2026-12-24, tmp1: `git init` and nothing more — a checked agent's whole run ended in no verdict.
test('hasCommitSync / envAt: a repository with no commit is told from one with a commit, from its files', async () => {
  const { execFileSync } = await import('child_process');
  const project = tempRoot();
  const root = join(project, '.lumispec', 'agents');
  const git = (...a) => execFileSync('git', a, { cwd: project, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } }).toString();
  assert.equal(hasCommitSync(project), undefined, 'no repository: not known');
  assert.deepEqual(envAt({}, root), { gitRepo: false });
  git('init', '-q');
  assert.equal(hasCommitSync(project), false);
  assert.deepEqual(envAt({}, root), { gitRepo: true, gitCommit: false });
  const env = { ...ENV, gitRepo: undefined };
  assert.ok(createAgent({ ...BUILDER, checked: true }, env, root).agent);
  assert.match(msgs(listAgents(env, root).find(a => a.id === 'lead').warnings, 'checked'), /has no commit yet/);
  git('add', '-A'); git('commit', '-q', '-m', 'Start');
  assert.equal(hasCommitSync(project), true);
  assert.equal(msgs(listAgents(env, root).find(a => a.id === 'lead').warnings, 'checked'), '');
  git('pack-refs', '--all');
  assert.equal(hasCommitSync(project), true, 'packed refs');
  git('checkout', '-q', '--detach');
  assert.equal(hasCommitSync(project), true, 'a detached HEAD');
  git('checkout', '-q', '--orphan', 'empty');
  assert.equal(hasCommitSync(project), false, 'an unborn branch');
  assert.deepEqual(envAt({ gitRepo: true }, root), { gitRepo: true }, 'left as given when set');
});
