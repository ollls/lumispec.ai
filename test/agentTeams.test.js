// Coordinators (dev3): an agent with a `team` hands tasks to the agents in it through the same
// `agent` tool, one level deep. Store rules (services/agents.js), the engine's prompt and tool list
// (services/agentLoop.js) and the tool's nesting, budget, approvals and run parents
// (tools/plugin-agents.js).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  listAgents, createAgent, updateAgent, validateAgent, unavailableReason, cannotRunReason, parseAgentFile, renderAgentFile, inTeam,
} from '../src/services/agents.js';
import { runAgent, buildAgentPrompt, normalizeAgent, teamSection, MAX_TEAM_CALLS } from '../src/services/agentLoop.js';
import { agentsSection, runAgentTool } from '../src/tools/plugin-agents.js';

const TOOLS = [
  { name: 'source_read', description: 'Read source.', available: true, plugin: 'Source' },
  { name: 'source_edit', description: 'Edit source.', available: true, plugin: 'Source' },
  { name: 'mail', description: 'Mail.', available: false, plugin: 'Mail' },
];
const MODELS = [{ id: 'main', label: 'Main', configured: true }, { id: 'claude', label: 'Claude', configured: true }];
const ENV = { tools: TOOLS, models: MODELS };
const dirs = [];
const tempRoot = () => { const d = mkdtempSync(join(tmpdir(), 'agent-teams-')); dirs.push(d); return d; };
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));

const base = (name, over = {}) => ({ name, description: `${name} does things.`, prompt: `You are ${name}.`, ...over });
/** A store with Coder, Tester and a Lead whose team is both. */
function teamStore(leadOver = {}, coderOver = {}) {
  const root = tempRoot();
  createAgent(base('Coder', { tools: ['source_read', 'source_edit'], model: 'claude', offeredTo: 'team', ...coderOver }), ENV, root);
  createAgent(base('Tester', { tools: ['source_read'] }), ENV, root);
  const lead = createAgent(base('Lead', { team: ['coder', 'tester'], ...leadOver }), ENV, root);
  assert.ok(lead.agent, JSON.stringify(lead.errors));
  return root;
}
const byName = (list, n) => list.find(a => a.name === n);

test('a team is stored by id, read back, and gives the coordinator its members', () => {
  const root = teamStore();
  const all = listAgents(ENV, root);
  const lead = byName(all, 'Lead');
  assert.deepEqual(lead.team, ['coder', 'tester']);
  assert.deepEqual(lead.members, ['coder', 'tester']);
  assert.deepEqual(byName(all, 'Coder').leaders, ['Lead']);
  const text = renderAgentFile(lead);
  assert.match(text, /^team: coder, tester$/m);
  assert.doesNotMatch(renderAgentFile(byName(all, 'Tester')), /^team:|^offeredTo:/m, 'nothing written for agents without them');
  assert.deepEqual(parseAgentFile(text, 'lead').team, ['coder', 'tester']);
  assert.ok(inTeam(['Coder'], { id: 'coder', name: 'Coder' }), 'a name typed by hand matches too');
});

test('offeredTo "team": the chat is not offered it, its coordinator may still run it', () => {
  const all = listAgents(ENV, teamStore());
  const coder = byName(all, 'Coder');
  assert.equal(coder.offeredTo, 'team');
  assert.match(unavailableReason(coder), /offered only to its coordinator \(Lead\)/);
  assert.equal(cannotRunReason(coder), null);
  const s = agentsSection(all, MODELS);
  assert.doesNotMatch(s, /- Coder/);
  assert.match(s, /- Lead — Lead does things\. \(team: Coder, Tester; no tools of its own\)/);
  assert.match(s, /- Tester/, 'a member offered to the chat stays offered');
});

test('the chat is not told who merges: a run\'s work comes into the project by itself', () => {
  const all = listAgents(ENV, teamStore());
  assert.doesNotMatch(agentsSection(all, MODELS), /integrat|merg|releas|workspace/i);
});

test('one level only: no self, no app agents, no member that leads, no leader that is a member', () => {
  const root = teamStore();
  const others = listAgents(ENV, root);
  const self = validateAgent(base('Solo', { team: ['solo'] }), { ...ENV, others });
  assert.ok(self.errors.some(e => /its own team/.test(e.message)));
  const chain = validateAgent(base('Boss', { team: ['lead'] }), { ...ENV, others });
  assert.ok(chain.errors.some(e => /leads a team of its own/.test(e.message)));
  const memberLeads = updateAgent('coder', { team: ['tester'] }, ENV, root);
  assert.equal(memberLeads.status, 400);
  assert.match(memberLeads.errors[0].message, /in the team of "Lead"/);
  const app = validateAgent(base('X', { team: ['agent-designer'] }), { ...ENV, others: [...others, { id: 'agent-designer', name: 'Agent designer', app: 'designer' }] });
  assert.ok(app.errors.some(e => /app agent/.test(e.message)));
  const missing = validateAgent(base('Y', { team: ['ghost'] }), { ...ENV, others });
  assert.equal(missing.errors.length, 0);
  assert.match(missing.warnings[0].message, /no agent "ghost"/);
});

test('a member that cannot run is left out; with none left the coordinator is not offered', () => {
  const root = teamStore({}, { tools: ['mail'] });   // Coder needs mail, which is off
  let lead = byName(listAgents(ENV, root), 'Lead');
  assert.deepEqual(lead.members, ['tester']);
  assert.ok(lead.warnings.some(w => w.field === 'team' && /"Coder" cannot run now/.test(w.message)));
  assert.equal(unavailableReason(lead), null);
  updateAgent('tester', { enabled: false }, ENV, root);
  lead = byName(listAgents(ENV, root), 'Lead');
  assert.match(unavailableReason(lead), /No one in its team can run now/);
});

test('offeredTo "team" with no coordinator says nothing can call it', () => {
  const root = tempRoot();
  createAgent(base('Orphan', { offeredTo: 'team' }), ENV, root);
  const o = listAgents(ENV, root)[0];
  assert.ok(o.warnings.some(w => w.field === 'offeredTo'));
  assert.match(unavailableReason(o), /no coordinator has it in its team/);
});

test('the coordinator prompt: its team section, the team tool, call examples, even with no tools of its own', () => {
  const agent = normalizeAgent({ name: 'Lead', prompt: 'Lead the work.', tools: [], team: { lines: '- Coder — writes code. (tools: source_edit)', maxCalls: 4 } });
  const { prompt } = buildAgentPrompt(agent, { describe: () => ({ lines: '', missing: [], tools: [] }) });
  assert.match(prompt, /## Your team\nYou lead a team of agents/);
  assert.match(prompt, /- Coder — writes code\./);
  assert.match(prompt, /You have 4 team calls in this run/);
  assert.match(prompt, /- agent: Hand one task to a member of your team/);
  assert.match(prompt, /"name": "agent"/, 'the call examples are built from the team tool');
  assert.doesNotMatch(prompt, /You have no tools/);
  assert.equal(teamSection(null), '');
  assert.equal(normalizeAgent({ name: 'x', team: [] }).team, null, 'a plain team list (ids) is not a resolved team');
});

test('runAgent: a coordinator\'s tool context allows "agent" and carries its team; a plain agent\'s does not', async () => {
  const seen = [];
  const model = {
    refreshToolFormat: async () => 'json', toolFormat: () => 'json', contextLimit: () => 64000, countTokens: async () => 100,
    hitCompletionCap: () => false, promptRules: () => [],
    async *stream() {
      const first = !seen.length;
      yield { choices: [{ delta: { content: first ? '<tool_call>{"name": "agent", "arguments": {"name": "Coder", "task": "t"}}</tool_call>' : 'Done.' }, finish_reason: 'stop' }] };
    },
  };
  const team = { ids: new Set(['coder']), names: ['Coder'], maxCalls: 6, used: 0 };
  const execute = async (name, args, ctx) => { seen.push({ name, ctx }); return JSON.stringify({ answer: 'ok' }); };
  const out = await runAgent({ name: 'Lead', prompt: 'p', tools: [], team: { lines: '- Coder — x.' } }, 'Build it.', {
    model, execute, describe: () => ({ lines: '', missing: [], tools: [] }), log: () => {},
    context: { runId: 'run-lead', agentPath: ['Lead'], team },
  });
  assert.equal(out.text, 'Done.');
  assert.equal(seen[0].name, 'agent');
  assert.ok(seen[0].ctx.allowedTools.has('agent'));
  assert.equal(seen[0].ctx.team, team);
  assert.equal(seen[0].ctx.runId, 'run-lead');

  const plain = normalizeAgent({ name: 'P', tools: ['source_read', 'agent'] });
  assert.deepEqual(plain.tools, ['source_read'], '"agent" never comes from a tool list');
});

// ── The tool ──────────────────────────────────────────

const coordAgents = () => {
  const mk = (id, name, over = {}) => ({ id, name, description: `${name}.`, model: 'main', tools: [], maxRounds: 8, resultChars: 8000, enabled: true, prompt: '.', errors: [], warnings: [], offeredTo: 'chat', ...over });
  return [
    mk('lead', 'Lead', { team: ['coder', 'tester'], members: ['coder', 'tester'] }),
    mk('coder', 'Coder', { tools: ['source_edit'], offeredTo: 'team', leaders: ['Lead'] }),
    mk('tester', 'Tester', { tools: ['source_read'], leaders: ['Lead'] }),
    mk('other', 'Other'),
  ];
};
function toolDeps(agents, run) {
  const started = [];
  return {
    started,
    deps: {
      find: (n) => agents.find(a => a.name.toLowerCase() === n.toLowerCase() || a.id === n) || null,
      list: () => agents,
      run,
      watch: () => ({ signal: new AbortController().signal, done() {} }),
      track: { startRun: (r) => { started.push(r); return { id: `run-${started.length}` }; }, recordEvent() {}, async finishRun() {} },
      resolveModel: (def, ctx) => (def.target ? { kind: def.target.kind } : ctx.chatModel || ctx.model),
      models: () => MODELS,
    },
  };
}

test('the chat calls a coordinator: it runs with its team resolved, a budget, and its own path', async () => {
  const agents = coordAgents();
  const calls = [];
  const { deps, started } = toolDeps(agents, async (def, task, opts) => { calls.push({ def, opts }); return { text: 'ok', toolUses: [], rounds: 1, ended: 'answer', missing: [] }; });
  const r = await runAgentTool({ name: 'Lead', task: 'Build a tool.' }, { conversationId: 'c1' }, deps);
  assert.equal(r.answer, 'ok');
  const { def, opts } = calls[0];
  assert.match(def.team.lines, /- Coder — Coder\. \(tools: source_edit\)\n- Tester/);
  assert.equal(def.team.maxCalls, MAX_TEAM_CALLS);
  assert.deepEqual([...opts.context.team.ids], ['coder', 'tester']);
  assert.deepEqual(opts.context.agentPath, ['Lead']);
  assert.equal(opts.context.runId, 'run-1');
  assert.equal(started[0].parentRunId, null);
});

test('the chat cannot call a team-only member', async () => {
  const { deps } = toolDeps(coordAgents(), async () => ({ text: 'x', toolUses: [], rounds: 1, ended: 'answer' }));
  const r = await runAgentTool({ name: 'Coder', task: 't' }, {}, deps);
  assert.match(r.error, /offered only to its coordinator/);
});

test('a coordinator calls its team member: parent run, path in approvals, no team passed on, budget counted', async () => {
  const agents = coordAgents();
  const asked = [];
  const root = async (text) => { asked.push(text); return true; };
  const calls = [];
  const { deps, started } = toolDeps(agents, async (def, task, opts) => {
    calls.push({ def, opts });
    await opts.context.confirmFn('Edit x.js?');
    return { text: 'done', toolUses: [], rounds: 1, ended: 'answer', missing: [] };
  });
  const team = { ids: new Set(['coder', 'tester']), names: ['Coder', 'Tester'], maxCalls: 2, used: 0 };
  const leadCtx = { agent: 'Lead', allowedTools: new Set(['agent']), team, runId: 'run-lead', agentPath: ['Lead'], rootConfirmFn: root, confirmFn: async () => { throw new Error('the coordinator\'s own wrapper must not be used'); } };
  const r = await runAgentTool({ name: 'coder', task: 'Write it.' }, leadCtx, deps);
  assert.equal(r.answer, 'done');
  assert.deepEqual(asked, ['Agent "Lead › Coder" asks: Edit x.js?']);
  assert.equal(started[0].parentRunId, 'run-lead');
  const ctx = calls[0].opts.context;
  assert.equal(ctx.team, undefined, 'a member leads no team');
  assert.equal(ctx.agent, undefined);
  assert.equal(ctx.allowedTools, undefined);
  assert.equal(calls[0].def.team, null);
  assert.equal(team.used, 1);

  await runAgentTool({ name: 'Tester', task: 't' }, leadCtx, deps);
  const over = await runAgentTool({ name: 'Coder', task: 't' }, leadCtx, deps);
  assert.match(over.error, /used all 2 team calls/);
});

test('a coordinator cannot call outside its team; a member (no team) cannot call anyone', async () => {
  const { deps } = toolDeps(coordAgents(), async () => ({ text: 'x', toolUses: [], rounds: 1, ended: 'answer' }));
  const team = { ids: new Set(['coder']), names: ['Coder'], maxCalls: 6, used: 0 };
  const out = await runAgentTool({ name: 'Other', task: 't' }, { agent: 'Lead', allowedTools: new Set(['agent']), team }, deps);
  assert.match(out.error, /"Other" is not in your team\. Your team: Coder/);
  assert.equal(team.used, 0);
  const member = await runAgentTool({ name: 'Tester', task: 't' }, { agent: 'Coder', allowedTools: new Set(['source_edit']) }, deps);
  assert.match(member.error, /cannot call another agent/);
});

test('"main" for a team member is the chat\'s model, not its coordinator\'s', async () => {
  const calls = [];
  const { deps } = toolDeps(coordAgents(), async (def, task, opts) => { calls.push(opts); return { text: 'ok', toolUses: [], rounds: 1, ended: 'answer', missing: [] }; });
  const chat = { kind: 'chat-model' }, claude = { kind: 'claude' };
  await runAgentTool({ name: 'Lead', task: 't' }, { model: chat }, deps);
  assert.equal(calls[0].context.chatModel, chat);
  const team = { ids: new Set(['tester']), names: ['Tester'], maxCalls: 6, used: 0 };
  await runAgentTool({ name: 'Tester', task: 't' }, { agent: 'Lead', allowedTools: new Set(['agent']), team, model: claude, chatModel: chat }, deps);
  assert.equal(calls[1].model, chat);
});

test('a call that drops "name": another key for it is accepted, otherwise the error shows a correct call', async () => {
  const calls = [];
  const { deps } = toolDeps(coordAgents(), async (def) => { calls.push(def.name); return { text: 'ok', toolUses: [], rounds: 1, ended: 'answer', missing: [] }; });
  const team = () => ({ ids: new Set(['coder', 'tester']), names: ['Coder', 'Tester'], maxCalls: 6, used: 0 });
  const ctx = (model) => ({ agent: 'Lead', allowedTools: new Set(['agent']), team: team(), model });
  await runAgentTool({ agent: 'Coder', task: 't' }, ctx(), deps);
  await runAgentTool({ member: 'tester', task: 't' }, ctx(), deps);
  assert.deepEqual(calls, ['Coder', 'Tester']);
  const json = await runAgentTool({ task: 't' }, ctx({ toolFormat: () => 'json' }), deps);
  assert.match(json.error, /has no "name".*Your team: Coder, Tester\. Write it like this: <tool_call>\{"name": "agent", "arguments": \{"name": "Coder", "task"/);
  const xml = await runAgentTool({ task: 't' }, ctx({ toolFormat: () => 'xml' }), deps);
  assert.match(xml.error, /<function=agent><parameter=name>Coder<\/parameter>/);
});

// 2026-12-13 (abc run): Lead's 6 team calls built six parts and left none to fix the build.
test('teamCalls: per coordinator, 1–100, written only when not 6, and the run\'s budget', async () => {
  const root = teamStore({ teamCalls: 12 });
  let all = listAgents(ENV, root);
  const lead = byName(all, 'Lead');
  assert.equal(lead.teamCalls, 12);
  assert.match(renderAgentFile(lead), /^teamCalls: 12$/m);
  assert.equal(parseAgentFile(renderAgentFile(lead), 'lead').teamCalls, '12');
  assert.doesNotMatch(renderAgentFile(byName(all, 'Tester')), /^teamCalls:/m, 'no team: not written');
  assert.doesNotMatch(renderAgentFile({ ...lead, teamCalls: MAX_TEAM_CALLS }), /^teamCalls:/m, 'the default: not written');
  assert.equal(updateAgent('lead', { teamCalls: 100 }, ENV, root).errors, undefined, '100 is allowed');
  for (const bad of [0, 101, 2.5, 'many']) assert.ok(updateAgent('lead', { teamCalls: bad }, ENV, root).errors?.some(e => e.field === 'teamCalls'), String(bad));

  const calls = [];
  const { deps } = toolDeps(all, async (def) => { calls.push(def); return { text: 'ok', toolUses: [], rounds: 1, ended: 'answer', missing: [] }; });
  await runAgentTool({ name: 'Lead', task: 'Build it.' }, {}, deps);
  assert.equal(calls[0].team.maxCalls, 12);
  assert.match(teamSection(normalizeAgent(calls[0]).team), /You have 12 team calls in this run/);

  updateAgent('lead', { teamCalls: 6 }, ENV, root);
  all = listAgents(ENV, root);
  assert.equal(byName(all, 'Lead').teamCalls, MAX_TEAM_CALLS);
});
