// Built-in agents (dev3): the reference Lead and Coder — always in the registry, ordinary agents
// otherwise, reset from their default; the panel is told what differs from it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import express from 'express';
import { ensureBuiltinAgents, changesFromBuiltin, createAgent, updateAgent, listAgents, unavailableReason, parseAgentFile, resetBuiltinAgent } from '../src/services/agents.js';
import { BUILTINS, BUILTIN_ORDER, builtinChanges } from '../src/services/builtinAgents.js';
import { createAgentRouter } from '../src/routes/agents.js';
import { agentsSection } from '../src/tools/plugin-agents.js';

const dirs = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), 'builtin-')); dirs.push(d); return d; };
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));
const TOOLS = ['source_read', 'source_write', 'source_edit', 'source_run', 'agent_source_run', 'source_git', 'source_test', 'workspace', 'wiki_scan', 'wiki_index', 'wiki_remove'].map(name => ({ name, available: true, plugin: 'P' }));
const ENV = { tools: TOOLS, models: [{ id: 'main', label: 'Main', configured: true }] };

test('ensureBuiltinAgents writes Coder, then Lead with Coder as its team; valid, offered, written once', () => {
  const root = temp();
  const all = ensureBuiltinAgents(ENV, root);
  const coder = all.find(a => a.builtin === 'coder');
  const lead = all.find(a => a.builtin === 'lead');
  assert.equal(coder.id, 'coder');
  assert.equal(coder.workspace, 'auto');
  assert.deepEqual(lead.team, ['coder']);
  assert.deepEqual(lead.members, ['coder']);
  for (const a of all.filter(x => x.builtin)) {
    assert.deepEqual(a.errors, [], a.name);
    assert.deepEqual(a.warnings, [], a.name);
  }
  assert.equal(unavailableReason(lead), null, 'Lead is offered to the chat');
  assert.equal(unavailableReason(all.find(a => a.builtin === 'planner')), null, 'Planner is offered to the chat');
  assert.match(unavailableReason(coder), /offered only to its coordinator \(Lead\)/, 'Coder is for coordinators');
  assert.match(agentsSection(all, ENV.models), /- Lead — .*team: Coder.*checked by the Tester/);
  assert.match(agentsSection(all, ENV.models), /- Planner — .*Lead runs after it/);
  assert.match(agentsSection(all, ENV.models), /- Coder Solo — .*several calls can run at once.*checked by the Tester/);
  assert.doesNotMatch(agentsSection(all, ENV.models), /- (Coder|Tester|Closer) —/);
  assert.doesNotMatch(agentsSection(all, ENV.models), /workspace/i, 'the chat is not told about workspaces');
  assert.match(readFileSync(join(root, 'lead.md'), 'utf-8'), /^builtin: lead$/m);
  ensureBuiltinAgents(ENV, root);
  assert.equal(listAgents(ENV, root).length, 7, 'not written twice');
  assert.deepEqual(changesFromBuiltin(lead, all), []);
  assert.deepEqual(changesFromBuiltin(coder, all), []);
});

test('a name or id already taken by the user\'s own agent: the built-in gets a number, Lead\'s team follows it', () => {
  const root = temp();
  createAgent({ name: 'Coder', description: 'Mine.', prompt: 'p' }, ENV, root);
  const all = ensureBuiltinAgents(ENV, root);
  const coder = all.find(a => a.builtin === 'coder');
  assert.equal(coder.name, 'Coder 2');
  assert.equal(coder.id, 'coder-2');
  assert.deepEqual(all.find(a => a.builtin === 'lead').team, ['coder-2']);
  assert.deepEqual(changesFromBuiltin(coder, all), [], '"Coder 2" is still its default name');
});

test('a built-in agent stays one through edits; a create cannot make one; changes are listed', () => {
  const root = temp();
  ensureBuiltinAgents(ENV, root);
  const out = updateAgent('lead', { maxRounds: 15, project: root, prompt: 'Lead differently.' }, ENV, root);
  assert.equal(out.agent.builtin, 'lead');
  const all = listAgents(ENV, root);
  assert.deepEqual(changesFromBuiltin(all.find(a => a.id === 'lead'), all), ['maxRounds', 'prompt'], 'project is the user\'s to set');
  const made = createAgent({ name: 'Fake', description: 'd', prompt: 'p', builtin: 'coder' }, ENV, root);
  assert.equal(made.agent.builtin, undefined);
  assert.deepEqual(builtinChanges({ ...BUILTINS.coder.defaults, tools: [...BUILTINS.coder.defaults.tools].reverse() }, BUILTINS.coder.defaults), [], 'tool order does not count');
});

test('the defaults are the panel\'s section form (Role / How to work / What to return) and never name a workspace', () => {
  for (const s of Object.values(BUILTINS)) {
    assert.match(s.defaults.prompt, /^## Role\n[\s\S]*\n## How to work\n[\s\S]*\n## What to return\n/);
    assert.doesNotMatch(s.defaults.prompt + s.defaults.description, /workspace|integrat|release/i);
    assert.ok(!s.defaults.tools.includes('workspace'));
  }
  assert.match(BUILTINS.lead.defaults.prompt, /its work is already in the project/);
});

test('REST: listing writes nothing; setup writes the templates, they carry builtinChanges, options carry the defaults, reset is its own route, DELETE deletes', async () => {
  const root = temp();
  const app = express(); app.use(express.json());
  app.use('/api/agents', createAgentRouter({ root, project: () => dirname(dirname(root)), tools: () => TOOLS, models: () => ENV.models, refresh: async () => {} }));
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}/api/agents`;
  try {
    assert.deepEqual((await (await fetch(url)).json()).filter(a => a.builtin), [], 'templates are never written by a listing');
    const status = await (await fetch(`${url}/project`)).json();
    assert.equal(status.count, 0);
    assert.deepEqual(status.templates.map(t => t.kind), ['coder', 'wiki', 'closer', 'lead', 'planner', 'coder-solo', 'explainer'], 'no Tester template: the Tester is sealed (2026-12-18)');
    const setup = await fetch(`${url}/setup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
    assert.equal(setup.status, 201);
    const list = await (await fetch(url)).json();
    assert.deepEqual(list.filter(a => a.builtin).map(a => [a.id, a.builtinChanges]).sort(), [['closer', []], ['coder', []], ['coder-solo', []], ['explainer', []], ['lead', []], ['planner', []], ['wiki', []]]);
    const opts = await (await fetch(`${url}/options`)).json();
    assert.equal(opts.builtins.lead.defaults.name, 'Lead');
    assert.equal(opts.builtins.coder.hint, undefined, 'no hand-written hint: the panel says nothing about a template that its fields do not');

    await fetch(`${url}/coder`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ maxRounds: 3 }) });
    assert.deepEqual((await (await fetch(`${url}/coder`)).json()).builtinChanges, ['maxRounds']);
    await fetch(`${url}/coder`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: false }) });
    const reset = await (await fetch(`${url}/coder/reset`, { method: 'POST' })).json();
    assert.equal(reset.reset, true);
    assert.equal(reset.agent.id, 'coder');
    assert.deepEqual(reset.agent.builtinChanges, []);
    const kept = await (await fetch(`${url}/coder`)).json();
    assert.equal(kept.enabled, false, 'a reset keeps the user\'s On switch');
    assert.equal(parseAgentFile(readFileSync(join(root, 'coder.md'), 'utf-8'), 'coder').maxRounds, String(BUILTINS.coder.defaults.maxRounds));
    assert.deepEqual((await (await fetch(`${url}/lead`)).json()).team, ['coder'], 'Lead still leads it');
    // the project's own now: Delete deletes it
    assert.equal((await fetch(`${url}/explainer`, { method: 'DELETE' })).status, 200);
    assert.ok(!existsSync(join(root, 'explainer.md')));
    assert.equal((await fetch(`${url}/planner/reset`, { method: 'POST' })).status, 200);
  } finally { server.close(); }
});

test('a file written while the marker was called "starter" is still a built-in agent', () => {
  assert.equal(parseAgentFile('---\nname: Lead\nstarter: lead\n---\np', 'lead').builtin, 'lead');
});

test('Duplicate: every setting and the prompt, "<name> copy", off, never a built-in; a twin left on is flagged', async () => {
  const { duplicateAgent } = await import('../src/services/agents.js');
  const root = temp();
  ensureBuiltinAgents(ENV, root);
  updateAgent('lead', { maxRounds: 7 }, ENV, root);
  const out = duplicateAgent('lead', ENV, root);
  const copy = out.agent;
  assert.equal(copy.name, 'Lead copy');
  assert.equal(copy.enabled, false, 'off until it has a line of its own');
  assert.equal(copy.builtin, undefined, 'the copy is the user\'s own');
  assert.deepEqual(copy.team, ['coder']);
  assert.equal(copy.maxRounds, 7);
  assert.equal(copy.prompt, BUILTINS.lead.defaults.prompt);
  assert.equal(duplicateAgent('lead', ENV, root).agent.name, 'Lead copy 2');
  assert.equal(duplicateAgent('ghost', ENV, root).status, 404);

  let all = listAgents(ENV, root);
  assert.ok(all.every(a => !a.warnings.some(w => w.lookalike)), 'copies that are off are no twins');
  updateAgent(copy.id, { enabled: true }, ENV, root);
  all = listAgents(ENV, root);
  const twin = all.find(a => a.id === copy.id).warnings.find(w => w.lookalike);
  assert.deepEqual(twin.lookalike, ['Lead']);
  assert.match(twin.message, /cannot tell them apart/);
  assert.ok(all.find(a => a.id === 'lead').warnings.some(w => w.lookalike?.includes('Lead copy')));
  assert.equal(unavailableReason(all.find(a => a.id === copy.id)), null, 'still offered: a warning, not a block');
  updateAgent(copy.id, { description: 'Builds things my way.', useWhen: 'I say "my way"' }, ENV, root);
  assert.ok(listAgents(ENV, root).every(a => !a.warnings.some(w => w.lookalike)), 'its own line: no longer a twin');
});

test('the presets: Planner for the chat with Lead after it (Replace); Lead and Coder Solo checked by the Tester, Closer closing, Project after; Coder and Closer for other agents only; the coders Unattended', () => {
  const root = temp();
  const all = ensureBuiltinAgents(ENV, root);
  const by = (k) => all.find(a => a.builtin === k);
  assert.deepEqual(all.filter(a => a.builtin).map(a => a.id).sort(), ['closer', 'coder', 'coder-solo', 'explainer', 'lead', 'planner', 'wiki']);
  assert.ok(!BUILTINS.tester, 'the Tester is sealed, not a template (2026-12-18)');
  assert.deepEqual([by('closer').closer, by('closer').offeredTo, by('closer').unattended, by('closer').after, by('closer').workspace], [true, 'team', true, '', 'auto'], 'Closer: ☐ Closer, not for the chat, never stops to ask, no After of its own, its own workspace');
  for (const k of ['lead', 'coder-solo']) {
    assert.deepEqual([by(k).checked, by(k).closing, by(k).before, by(k).after, by(k).afterReplaces], [true, 'closer', '', 'wiki', false], `${k}: checked; on DONE Closer, then Project`);
  }
  assert.deepEqual(by('lead').team, ['coder']);
  assert.deepEqual([by('planner').before, by('planner').after, by('planner').afterReplaces, by('planner').checked], ['', 'lead', true, false], 'Lead builds from the request and the spec; its answer comes back');
  assert.deepEqual([by('coder').before, by('coder').after, by('coder').checked], ['', '', false], 'no Tester per briefed part');
  for (const k of ['closer', 'coder']) assert.equal(by(k).offeredTo, 'team', k);
  for (const k of ['planner', 'lead', 'coder-solo']) assert.equal(by(k).offeredTo, 'chat', k);
  assert.deepEqual(['coder', 'coder-solo', 'planner', 'lead'].map(k => by(k).unattended), [true, true, false, false], 'the coders never stop to ask');
  assert.equal(by('lead').teamCalls, 30, 'room for parts built again and two rounds of fixes (abc 2026-12-13, abc1 2026-12-14)');
  const lp = by('lead').prompt;
  assert.match(lp, /keep at least two of them for fixes/, 'Lead keeps calls for fixes');
  assert.match(lp, /A shared source file has one owner/, 'one part owns a shared header (abc1 run, 2026-12-14: three parts changed the Makefile and conflicted)');
  assert.match(lp, /every later part adds its own lines to it \(its sources, its test program\), changing no other part's/, 'the build file is shared (#45, runb02: tests #included .c files to keep off the Makefile)');
  assert.match(lp, /call one Coder to merge that branch \(git merge <branch>\)/, 'a conflict is merged from its kept branch, not built again');
  assert.doesNotMatch(lp, /send that part again/, 'a conflicting part is not redone');
  assert.match(lp, /your next call is the fix — before any new part/, 'a broken build is fixed first');
  assert.match(lp, /a stub with its own main\(\), or one that includes the code.s source files instead of building against them is not a test/, 'placeholder tests are sent back');
  assert.match(lp, /First line: whether the project builds and its tests pass now/);
  const leadLinks = { team: ['coder'], after: 'wiki', closing: 'closer' };
  assert.deepEqual(builtinChanges(by('lead'), BUILTINS.lead.defaults, leadLinks), [], 'as shipped: no ↺');
  assert.deepEqual(builtinChanges({ ...by('lead'), teamCalls: 6 }, BUILTINS.lead.defaults, leadLinks), ['teamCalls']);
  assert.deepEqual(builtinChanges({ ...by('lead'), checked: false, closing: '' }, BUILTINS.lead.defaults, leadLinks).sort(), ['checked', 'closing'], 'Checked by Tester and Closing count as changes');
  assert.deepEqual(builtinChanges(by('coder'), BUILTINS.coder.defaults, {}), [], 'no teamCalls in a member\'s template: 6 = not changed');
  assert.deepEqual(by('planner').tools, ['source_read', 'source_write', 'source_git'], 'Planner reads, writes and commits its spec file');
  assert.equal(by('planner').maxRounds, 80, 'every template: 80 (copies may lower it)');
  assert.match(by('planner').prompt, /Commit it as soon as it is written/);
  assert.match(by('planner').prompt, /Where it touches the code \(not requirements\)/);
  assert.doesNotMatch(by('planner').prompt, /8,000/, 'the file is not cut, and neither is it capped');
  assert.match(by('lead').prompt, /Never point it at the spec file/);
  assert.match(by('lead').prompt, /a "Read:" line and a "Facts:" list/);
  // run tools (2026-12-12): Lead has none; Coder Solo runs commands with agent_source_run, never source_run.
  // Coder too since 2026-12-14 (abc1: Lead's "run make CC=gcc test" briefs failed, Coders edited the Makefile instead)
  assert.deepEqual(by('lead').tools, ['source_read', 'source_test']);
  assert.deepEqual(by('coder').tools, ['source_read', 'source_write', 'source_edit', 'agent_source_run', 'source_git', 'source_test']);
  assert.match(by('coder').prompt, /Do not try the program by hand.*agent_source_run is for what tests cannot do.*a command your task names/);
  assert.ok(all.filter(a => a.builtin).every(a => !a.reportOnly), 'no Report only template: the Tester\'s files are settled by the closer');
  // step 2 (abc1 #1, #2, #14, #5)
  const lead2 = by('lead').prompt;
  assert.match(lead2, /go through the spec's acceptance criteria one by one .* A criterion with no test, or a failing one, is not done/, '#1');
  assert.match(lead2, /Per acceptance criterion: the test that covers it, or "not covered"/, '#1 in the answer');
  assert.ok(lead2.includes('grep the files the parts changed for TODO|FIXME|stub|not implemented|\\(void\\)'), '#2: Lead searches, Tester never reads the source');
  assert.match(lead2, /under "Rules from the request:"\. Never reword one, and never overrule one with your own judgment/, '#14');
  assert.match(lead2, /and a \.gitignore for its build output \(compiled programs, object files\)/, '#5');
  for (const k of ['coder', 'coder-solo']) assert.match(by(k).prompt, /No stubs: every function does what its task says/, k);
  for (const k of ['lead', 'coder', 'coder-solo']) assert.match(by(k).prompt, /One passing run after your last change is enough/, `${k}: no reruns to be sure (abc1 #13)`);
  for (const k of ['coder-solo', 'coder']) assert.ok(by(k).tools.includes('agent_source_run') && !by(k).tools.includes('source_run'), k);
  assert.match(by('lead').prompt, /You change nothing yourself/);
  assert.match(by('lead').prompt, /find it in the code with source_read grep/);
  assert.match(by('planner').prompt, /only as copied from code you read/);
  for (const k of ['coder', 'coder-solo']) {
    assert.match(by(k).prompt, /source_test \{"path": "test\/x\.test\.js"\}/, k);
    assert.match(by(k).prompt, /Do not try the program by hand/, k);
  }
  assert.doesNotMatch(Object.values(BUILTINS).map(b => b.defaults.prompt).join('\n'), /\bsource_run\b(?<!agent_source_run)/, 'no shipped prompt names the chat\'s source_run');
  assert.match(by('lead').prompt, /code and a new test file of more than a few tests are two parts/);
  assert.match(by('coder').prompt, /read another file only when a fact you need is missing/);
  assert.equal(by('planner').workspace, 'auto', 'its spec is committed into the project, so every Coder copy and the Tester have it');
  assert.match(by('planner').prompt, /plans\/<name>\.md/);
  assert.match(by('planner').prompt, /decisions, never how you reached them/);
  assert.match(by('planner').description, /plans\/<name>\.md/, 'Lead is told of the file in its Before section');
  assert.match(by('lead').prompt, /names a spec file/);
  for (const k of ['coder', 'coder-solo']) {
    assert.match(by(k).prompt, /run your own test file only/, k);
    assert.match(by(k).prompt, /use source_edit with only the lines that change/, k);
    assert.match(by(k).prompt, /Commit whenever it builds and its tests pass/, k);
  }
  // 2026-12-18: what they are told of the Tester is generated from Checked by Tester, never written in a template
  for (const k of ['lead', 'coder', 'coder-solo', 'closer']) assert.doesNotMatch(by(k).prompt, /the Tester tries it|A Tester checks|report\/…|DONE or NOT DONE|Decide first/, k);
  assert.ok(all.filter(a => a.builtin).every(a => a.model === 'main'));
  for (const a of all.filter(x => x.builtin)) assert.deepEqual(changesFromBuiltin(a, all), [], a.name);
  assert.ok(listAgents(ENV, root).every(a => !a.warnings.some(w => w.lookalike)), 'Coder and Coder Solo never sit side by side in the chat');
});

test('the user\'s own "Closer": the built-in is numbered and Lead and Coder Solo close with the built-in\'s id; Reset puts the links back', () => {
  const root = temp();
  createAgent({ name: 'Closer', description: 'Mine.', prompt: 'p' }, ENV, root);
  const all = ensureBuiltinAgents(ENV, root);
  const c = all.find(a => a.builtin === 'closer');
  assert.deepEqual([c.id, c.name], ['closer-2', 'Closer 2']);
  assert.equal(all.find(a => a.builtin === 'lead').closing, 'closer-2');
  assert.equal(all.find(a => a.builtin === 'coder-solo').closing, 'closer-2');
  for (const a of all.filter(x => x.builtin)) assert.deepEqual(a.errors, [], a.name);
  assert.match(updateAgent('lead', { before: 'planner' }, ENV, root).errors[0].message, /loop/i, 'Planner already runs Lead after it');
  updateAgent('lead', { after: '', closing: 'none' }, ENV, root);
  let now = listAgents(ENV, root);
  assert.deepEqual(changesFromBuiltin(now.find(a => a.id === 'lead'), now).sort(), ['after', 'closing']);
  const { agent } = resetBuiltinAgent('lead', ENV, root);
  assert.deepEqual([agent.after, agent.closing], ['wiki', 'closer-2']);
});

test('an installed Planner as shipped before spec files moves on: tools, workspace, description and prompt; one the user changed stays', async () => {
  const { BUILTIN_PREVIOUS } = await import('../src/services/builtinAgents.js');
  const old = BUILTIN_PREVIOUS.planner[0];
  const root = temp();
  ensureBuiltinAgents(ENV, root);
  updateAgent('planner', { tools: old.tools, workspace: old.workspace, description: old.description, prompt: old.prompt }, ENV, root);
  ensureBuiltinAgents(ENV, root);
  let p = listAgents(ENV, root).find(a => a.id === 'planner');
  assert.deepEqual([p.tools, p.workspace, p.description, p.prompt], [BUILTINS.planner.defaults.tools, 'auto', BUILTINS.planner.defaults.description, BUILTINS.planner.defaults.prompt]);
  updateAgent('planner', { tools: old.tools, workspace: old.workspace, prompt: 'My own Planner.' }, ENV, root);
  ensureBuiltinAgents(ENV, root);
  p = listAgents(ENV, root).find(a => a.id === 'planner');
  assert.equal(p.prompt, 'My own Planner.');
  updateAgent('planner', { prompt: BUILTIN_PREVIOUS.planner[1].prompt }, ENV, root);
  ensureBuiltinAgents(ENV, root);
  assert.equal(listAgents(ENV, root).find(a => a.id === 'planner').prompt, BUILTINS.planner.defaults.prompt, 'the spec-file prompt without the length rule moves on too');
  const p3 = BUILTIN_PREVIOUS.planner.at(-1);
  updateAgent('planner', { tools: p3.tools, maxRounds: p3.maxRounds, prompt: p3.prompt, think: true }, ENV, root);
  ensureBuiltinAgents(ENV, root);
  const now = listAgents(ENV, root).find(a => a.id === 'planner');
  assert.deepEqual([now.tools, now.maxRounds, now.prompt, now.think], [BUILTINS.planner.defaults.tools, 80, BUILTINS.planner.defaults.prompt, true], 'the 8-round, no-commit Planner moves on; Think stays the user\'s');
  assert.deepEqual(p.tools, BUILTINS.planner.defaults.tools, 'each field on its own');
});

// #31 + #18 (2026-12-14, runb01): tests with the code, a test target that works early, real paths, ports per run.
test('templates: tests go out with the code, the test target runs what exists, tests use real paths and the run\'s ports', () => {
  const lead = BUILTINS.lead.defaults.prompt;
  assert.match(lead, /send both in the same round, so they run at once — never the tests after all the code/);
  assert.match(lead, /a test target that runs the test files that exist \(a Makefile: \$\(wildcard tests\/test_\*\.c\)/);
  assert.doesNotMatch(lead, /a target or entry for every part's tests already in it/, 'no target for files not written yet');
  for (const k of ['coder', 'coder-solo']) {
    const p = BUILTINS[k].defaults.prompt;
    assert.match(p, /Test through the functions the program itself calls/, k);
    assert.match(p, /\$LUMISPEC_PORT_BASE \(up to \$LUMISPEC_PORT_COUNT ports from it\) when it is set, else a default/, k);
  }
  assert.match(BUILTINS.planner.defaults.prompt, /serves on a port: one requirement says the port is set at start/);
});

// #9 (abc1: PUT /a/x and /a/y both wrote key "a"): Planner states every input's limits.
test('Planner states each input\'s limits and what happens outside them; the port line is under How to work', () => {
  const p = BUILTINS.planner.defaults.prompt;
  const how = p.split('## Where the spec goes')[0];
  assert.match(how, /For every input the program takes — a key, a name, a path, a value, an option — one requirement states its limits/);
  assert.match(how, /the separators it may contain \(\/, spaces, newlines, tabs\); and what the program does with an input outside them/);
  assert.match(how, /A program that serves on a port/, 'a "how to work" rule, not where the file goes');
});

// The Wiki agent (2026-12-14): runs after Closer and for the chat; works in the project folder.
test('Wiki: wiki tools, offered to the chat, no workspace (a copy makes every entry stale), the checked agents run it after', () => {
  const w = BUILTINS.wiki.defaults;
  assert.deepEqual(w.tools, ['wiki_scan', 'wiki_index', 'wiki_remove', 'source_read', 'source_write', 'source_git'], 'source_write for PROJECT.md, wiki_remove for orphans (2026-12-15)');
  assert.equal(w.offeredTo, 'chat');
  assert.equal(w.workspace, 'off');
  assert.equal(w.unattended, true);
  assert.match(w.prompt, /Call wiki_scan first/);
  assert.match(w.prompt, /then each stale file with wiki_index \{"path": "<file>", "force": true\}/);
  assert.match(w.prompt, /Remove each orphan's entry: wiki_remove \{"path": "<its wikiPath>"\}/);
  assert.match(w.prompt, /When nothing changed, commit nothing/);
  assert.match(w.prompt, /"Wiki up to date" when nothing changed/);
  assert.equal(BUILTINS.closer.links, undefined, 'since 2026-12-18 Project runs after the checked agent, on DONE, after its Closing');
  for (const k of ['lead', 'coder-solo']) {
    assert.deepEqual(BUILTINS[k].links.after, 'wiki', k);
    assert.ok(BUILTIN_ORDER.indexOf('wiki') < BUILTIN_ORDER.indexOf(k) && BUILTIN_ORDER.indexOf('closer') < BUILTIN_ORDER.indexOf(k), `${k}: written after the agents it names`);
  }
});

// #38 (2026-12-14): Closer documents what was built and marks the spec.
test('Closer: documents what was built from the code, with the differences from the spec; marks the spec built; the verdict is not its to give', () => {
  const p = BUILTINS.closer.defaults.prompt;
  assert.equal(BUILTINS.closer.defaults.closer, true, 'the generated contract brings the branch-settling steps (texts.js closerContract)');
  assert.match(p, /Document what was built: write docs\/<name>\.md, with <name> as in the spec's file \(plans\/<name>\.md, named in your task\)/);
  assert.match(p, /Write it from the code and from the program itself \(its --help, run with agent_source_run\), never from the spec/);
  assert.match(p, /a section "Differences from the spec": each requirement built otherwise or not at all, and each whose tests check only part of it, or "None"/);
  assert.match(p, /The README stays short .* links to docs\/<name>\.md/);
  assert.match(p, /"Status: built — documented in docs\/<name>\.md"/);
  assert.doesNotMatch(p, /NOT DONE|Decide first|merge <branch>|reset --hard/, 'the verdict is the Tester\'s; settling the branch is in the contract');
  assert.match(p, /The document you wrote \(docs\/<name>\.md\) and the commit hash\.$/m);
  assert.equal(BUILTINS.closer.defaults.maxRounds, 50);
});

// runb02 lessons (2026-12-15, docs/dev/AGENTS_IMPROVING.md #54 #55 #43 #44 #45 #42 #46 #56 #33):
// the process, not the code — nobody owned the result against the request.
test('runb02: requirement coverage, evidence, honest tests, commit points, a shared build file, a repeated request continues', () => {
  const p = (k) => BUILTINS[k].defaults.prompt;
  // #54: every requirement has a check (Planner); the sealed Tester holds a row for each (2026-12-18)
  assert.match(p('planner'), /Under each requirement, a line "Check:"/);
  // #55: evidence, no silent skips
  for (const k of ['lead', 'closer']) assert.match(p(k), /names its evidence .* or says "not checked"/, k);
  for (const k of ['coder', 'coder-solo']) assert.match(p(k), /each step of your task you could not do as written, with why — never dropped/, k);
  // #43: a test that cannot reach what it checks fails
  for (const k of ['coder', 'coder-solo']) assert.match(p(k), /A test that cannot reach what it checks .* fails, naming why\. Never return early/, k);
  // #44 and #32: commit points; no debug output
  for (const k of ['coder', 'coder-solo']) {
    assert.match(p(k), /Commit whenever it builds and its tests pass, a fix to a test included, and before you rewrite a file or a function/, k);
    assert.match(p(k), /Take out debug output you added/, k);
    assert.match(p(k), /Never change a test's expected value to match what the code gives/, `${k}: #4, #11`);
    assert.match(p(k), /A timing change .* only for a failing run it fixes/, `${k}: #3, #26`);
  }
  // #45: the build file is shared; sources are not
  assert.match(p('coder'), /The build file \(Makefile, package file\) is the exception: add your part's own lines to it/);
  assert.match(p('lead'), /never by including or copying a source file into the test/);
  // #42 (as "repeat the call"): a repeated request continues from what is in the project
  assert.match(p('lead'), /a request repeated after a stop, or a follow-up, continues — it never starts over/);
  // #56, #33: debug briefs have a stop; briefs carry decisions only
  assert.match(p('lead'), /with 15 rounds left, stop and report what you found and what you ruled out/);
  assert.match(p('lead'), /A brief states decisions only/);
});

test('Explainer (#57): a read-only question agent for the chat; Wiki routes questions to it', () => {
  const e = BUILTINS.explainer.defaults;
  assert.deepEqual(e.tools, ['source_read'], 'reads only');
  assert.deepEqual([e.offeredTo, e.workspace, e.unattended], ['chat', 'off', true]);
  assert.match(e.prompt, /You read; you change nothing/);
  assert.match(e.prompt, /each with where it is \(file:line\)/);
  assert.match(BUILTINS.wiki.defaults.notFor, /questions about the project, its code or its docs \(ask Explainer\)/);
  const root = temp();
  const all = ensureBuiltinAgents(ENV, root);
  const ex = all.find(a => a.builtin === 'explainer');
  assert.equal(unavailableReason(ex), null, 'offered to the chat');
  assert.match(agentsSection(all, ENV.models), /- Explainer — /);
});

// PROJECT.md (2026-12-15): the project's briefing, built by Wiki, delivered in full to every agent.
test('PROJECT.md: Wiki builds it after the wiki and indexes it last, keeps the hand notes; Closer records pitfalls', () => {
  const w = BUILTINS.wiki.defaults.prompt;
  assert.match(w, /First the wiki, then PROJECT\.md, then PROJECT\.md's own entry/);
  for (const h of ['## Commands', '## Where things are', '## Rules', '## Conventions', '## Docs by topic', '## Open discrepancies', '## Notes (by hand)']) assert.ok(w.includes(`"${h}`), h);
  assert.match(w, /copied exactly from the build file and the README\. A command you did not find there is not listed/);
  assert.match(w, /Copy it exactly as it is, every character/);
  assert.match(w, /wiki_index \{"path": "PROJECT\.md", "force": true\}\. Otherwise leave its entry as it is/);
  assert.doesNotMatch(w, /under 4,000 characters/);
  assert.match(w, /It is as long as the project needs: never drop a correct line to make it shorter/);
  assert.match(w, /only when you wrote PROJECT\.md in this run or wiki_scan listed it as new or stale/);
  assert.match(w, /Fixing them is not your work: list them\. Drop a line once the files agree/);
  assert.match(w, /when it lacks a section of the list below/);
  assert.match(w, /change only the lines that are wrong and add what is missing: copy every other line exactly as it is/);
  assert.match(w, /a line number only as source_read showed it to you in this run, else the file alone/);
  assert.match(w, /A fact is what you read in a file or a command's output in this run/);
  assert.match(w, /source_git "ls-files <path>" for committed or ignored\. What you did not check stays out/);
  assert.match(BUILTINS.closer.defaults.prompt, /a section "Pitfalls found": what this build ran into that the next one must avoid/);
});

test('Wiki as first shipped with PROJECT.md (ae2bca4) moves to the one that checks a fact before stating it', async () => {
  const { BUILTIN_PREVIOUS } = await import('../src/services/builtinAgents.js');
  const { builtinOutdated } = await import('../src/services/agents.js');
  const root = temp();
  ensureBuiltinAgents(ENV, root);
  updateAgent('wiki', { prompt: BUILTIN_PREVIOUS.wiki.at(-6).prompt, tools: BUILTIN_PREVIOUS.wiki.at(-5).tools }, ENV, root);
  let all = listAgents(ENV, root);
  assert.deepEqual(builtinOutdated(all.find(a => a.id === 'wiki'), all).fields.sort(), ['prompt', 'tools']);
  // and the one before wiki_remove (git rm) moves to wiki_remove
  updateAgent('wiki', { prompt: BUILTIN_PREVIOUS.wiki.at(-5).prompt }, ENV, root);
  all = listAgents(ENV, root);
  assert.deepEqual(builtinOutdated(all.find(a => a.id === 'wiki'), all).fields.sort(), ['prompt', 'tools']);
});

test('Wiki before Open discrepancies moves on to it', async () => {
  const { BUILTIN_PREVIOUS } = await import('../src/services/builtinAgents.js');
  const { builtinOutdated } = await import('../src/services/agents.js');
  const root = temp();
  ensureBuiltinAgents(ENV, root);
  updateAgent('wiki', { prompt: BUILTIN_PREVIOUS.wiki.at(-4).prompt }, ENV, root);
  const all = listAgents(ENV, root);
  assert.deepEqual(builtinOutdated(all.find(a => a.id === 'wiki'), all).fields, ['prompt']);
  assert.doesNotMatch(BUILTIN_PREVIOUS.wiki.at(-4).prompt, /Open discrepancies/);
});

test('Wiki before the missing-section and line-number rules moves on to them', async () => {
  const { BUILTIN_PREVIOUS } = await import('../src/services/builtinAgents.js');
  const { builtinOutdated } = await import('../src/services/agents.js');
  const root = temp();
  ensureBuiltinAgents(ENV, root);
  updateAgent('wiki', { prompt: BUILTIN_PREVIOUS.wiki.at(-3).prompt }, ENV, root);
  const all = listAgents(ENV, root);
  assert.deepEqual(builtinOutdated(all.find(a => a.id === 'wiki'), all).fields, ['prompt']);
});

test('Wiki that rewrote the whole page moves on to changing only what is wrong or missing', async () => {
  const { BUILTIN_PREVIOUS } = await import('../src/services/builtinAgents.js');
  const { builtinOutdated } = await import('../src/services/agents.js');
  const root = temp();
  ensureBuiltinAgents(ENV, root);
  updateAgent('wiki', { prompt: BUILTIN_PREVIOUS.wiki.at(-2).prompt }, ENV, root);
  const all = listAgents(ENV, root);
  assert.deepEqual(builtinOutdated(all.find(a => a.id === 'wiki'), all).fields, ['prompt']);
});

// 2026-12-16: PROJECT.md grows as the project needs (agents get its entry and headings once long),
// and its entry is rebuilt only when the page changed — not on every run.
test('Wiki with the 4,000-character cap and the every-run re-index moves on', async () => {
  const { BUILTIN_PREVIOUS } = await import('../src/services/builtinAgents.js');
  const { builtinOutdated } = await import('../src/services/agents.js');
  const root = temp();
  ensureBuiltinAgents(ENV, root);
  const prev = BUILTIN_PREVIOUS.wiki.at(-1).prompt;
  assert.match(prev, /under 4,000 characters in all/);
  assert.match(prev, /- Then index PROJECT\.md: wiki_index/);
  updateAgent('wiki', { prompt: prev }, ENV, root);
  const all = listAgents(ENV, root);
  assert.deepEqual(builtinOutdated(all.find(a => a.id === 'wiki'), all).fields, ['prompt']);
});

test('Wiki is named Project (2026-12-17): a project\'s "Wiki" is behind the template and updates; the id and the After links to it stay', async () => {
  const { BUILTIN_PREVIOUS } = await import('../src/services/builtinAgents.js');
  const { builtinOutdated, updateFromTemplate } = await import('../src/services/agents.js');
  assert.equal(BUILTINS.wiki.defaults.name, 'Project');
  assert.match(BUILTINS.wiki.defaults.description, /^Keeps PROJECT\.md up to date/);
  const root = temp();
  ensureBuiltinAgents(ENV, root);
  const { name, description, useWhen } = BUILTIN_PREVIOUS.wiki[0];
  updateAgent('wiki', { name, description, useWhen }, ENV, root);
  let all = listAgents(ENV, root);
  assert.equal(all.find(a => a.id === 'wiki').name, 'Wiki');
  assert.deepEqual(builtinOutdated(all.find(a => a.id === 'wiki'), all).fields.sort(), ['description', 'name', 'useWhen']);
  updateFromTemplate('wiki', ENV, root);
  all = listAgents(ENV, root);
  const p = all.find(a => a.id === 'wiki');
  assert.equal(p.name, 'Project');
  assert.equal(all.find(a => a.id === 'lead').after, 'wiki');
  assert.deepEqual(changesFromBuiltin(p, all), []);
  // A Wiki the user renamed keeps its own name.
  updateAgent('wiki', { name: 'Docs keeper' }, ENV, root);
  all = listAgents(ENV, root);
  assert.ok(!builtinOutdated(all.find(a => a.id === 'wiki'), all).fields.includes('name'));
});

// 2026-12-25, tmp33: the Planner quoted "one line per level present", then wrote under Assumed that all
// four levels are always printed; builders and Tester worked from the spec, and DONE was false.
test('Planner: Assumed is only for where the request is silent; the 2.0.3 prompt is a known earlier one', async () => {
  const { BUILTINS, BUILTIN_PREVIOUS } = await import('../src/services/builtinAgents.js');
  const now = BUILTINS.planner.defaults.prompt;
  assert.match(now, /say so under "Assumed"\. Only there: what the request states is the requirement, as stated — a line under Assumed never changes, widens or reverses it/);
  assert.match(now, /keep the request's words and put the doubt under Open questions\./);
  const before = BUILTIN_PREVIOUS.planner.at(-3).prompt;   // the last two: this prompt without the re-check step, and with its first wording
  assert.notEqual(before, now);
  assert.match(before, /say so under "Assumed"\.\n/, 'as shipped in 2.0.3: an unchanged copy in a project is brought up to date');
  assert.equal(before.length, now.length - (now.match(/ Only there: [^\n]*/)[0].length) - (now.match(/- Before you commit, check the file for a correction left standing[^\n]*\n/)[0].length));
  for (const p of BUILTIN_PREVIOUS.planner.slice(0, -3)) assert.doesNotMatch(p.prompt || '', /Only there: what the request states/, 'earlier shipped prompts are as they were');
});

// 2026-12-25, tmp33: a Coder that owned only the test file trimmed its fixtures around a program bug.
test('Coder and Lead: a fault in a file the Coder does not own is reported, not stepped around; 2.0.3 copies move on', async () => {
  const { BUILTINS, BUILTIN_PREVIOUS } = await import('../src/services/builtinAgents.js');
  const coder = BUILTINS.coder.defaults.prompt, lead = BUILTINS.lead.defaults.prompt;
  assert.match(coder, /\n- Nor a test's input: when a test of yours fails because a file you do not own does something your task does not say [^\n]* Keep the test as the task states it, commit it failing, and report it as left open: the file, what it does, what the task says, the test that shows it\. A fault a test steps around is a fault nobody fixes\.\n/);
  assert.match(lead, /\n- A Coder that reports a fault in a file it does not own [^\n]* has given you your next call: send that file's fault to one Coder with the test, what the code does and what the requirement says\. Read "what was done" in every answer for it, not only "left open"\.\n- A retry after a Coder ran out of rounds:/);
  assert.doesNotMatch(BUILTINS['coder-solo'].defaults.prompt, /Nor a test's input/, 'Coder Solo owns every file: nothing of another part to report');
  for (const [kind, now, re] of [['coder', coder, /Nor a test's input/], ['lead', lead, /A Coder that reports a fault/]]) {
    const before = BUILTIN_PREVIOUS[kind][0].prompt;
    assert.doesNotMatch(before, re);
    assert.equal(before.split('\n').length, now.split('\n').length - (kind === 'lead' ? 2 : 1), 'the 2.0.3 prompt: without the lines added since');
  }
  // an unchanged 2.0.3 Coder in a project is brought up to date; one the user changed is not
  const root = mkdtempSync(join(tmpdir(), 'ba-coder-'));
  ensureBuiltinAgents(ENV, root);
  updateAgent('coder', { prompt: BUILTIN_PREVIOUS.coder.at(-1).prompt }, ENV, root);
  ensureBuiltinAgents(ENV, root);
  assert.equal(listAgents(ENV, root).find(a => a.id === 'coder').prompt, coder);
  updateAgent('coder', { prompt: 'My own Coder.' }, ENV, root);
  ensureBuiltinAgents(ENV, root);
  assert.equal(listAgents(ENV, root).find(a => a.id === 'coder').prompt, 'My own Coder.');
});

// 2026-12-25, test35: Lead, after Planner, took "write a spec, commit it" as its own job and built nothing.
test('Lead: after Planner, the spec part of the task is done — it builds', async () => {
  const { BUILTINS, BUILTIN_PREVIOUS } = await import('../src/services/builtinAgents.js');
  const lead = BUILTINS.lead.defaults.prompt;
  assert.match(lead, /\n- When Planner ran before you, your task opens with the words it was given \("write a spec", "commit your spec"\)\. That part is done: [^\n]* Yours is to build what the spec requires — never to check the spec, commit it again or report on it\.\n- Work already in the project counts/);
  const prev = BUILTIN_PREVIOUS.lead.map(p => p.prompt);
  assert.equal(prev.length, 2);
  assert.ok(prev.every(p => p !== lead && !/When Planner ran before you/.test(p)), 'both earlier values lack the line');
  assert.match(prev[1], /A Coder that reports a fault/, 'the value of this morning');
  assert.doesNotMatch(prev[0], /A Coder that reports a fault/);
});

// 2026-12-25, test38: a check's expected output, then "actually … Let me re-check" and a second output, both in the spec.
test('Planner: a step that looks for a correction left standing; earlier copies move on', async () => {
  const { BUILTINS, BUILTIN_PREVIOUS } = await import('../src/services/builtinAgents.js');
  const p = BUILTINS.planner.defaults.prompt;
  assert.match(p, /second thoughts \("actually", "wait", "final assumption"\) into the file: [^\n]*\n- Before you commit, check the file for a correction left standing: source_read \{"action": "grep", "pattern": "actually\|let me\|re-check\|wait,\|second thought\|correction", "path": "plans\/<name>\.md"\} \(grep is an action of source_read: there is no other tool for it\)\. [^\n]* Rewrite the passage so that only the final version stands: one example, one expected output, one rule\.\n/);
  assert.ok(BUILTINS.planner.defaults.tools.includes('source_read'), 'it has the tool the step names');
  const prev = BUILTIN_PREVIOUS.planner.map(x => x.prompt).filter(Boolean);
  assert.ok(prev.every(x => x !== p));
  assert.match(prev.at(-1), /source_read grep it for "actually/, 'the first wording, pushed the same day: read as a tool source_grep (test39)');
  const last = prev.at(-2);
  assert.doesNotMatch(last, /a correction left standing/);
  assert.equal(last.split('\n').length, p.split('\n').length - 1, 'this morning\'s prompt: this one line less');
  assert.match(last, /Only there: what the request states is the requirement/);
});
