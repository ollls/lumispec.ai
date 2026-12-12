// Before and After (AGENTS.MD, "Design 2026-12-11: Before and After"), build step 1: the fields,
// the store, validation (self, app agents, missing, loops over Before / After / Team edges,
// blocking when a Before or After cannot run) and "Other agents only". The runner is step 2.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  listAgents, createAgent, updateAgent, duplicateAgent, validateAgent, unavailableReason, cannotRunReason,
  parseAgentFile, renderAgentFile, stageLoop, NEW_AGENT_DEFAULTS,
} from '../src/services/agents.js';

const TOOLS = [
  { name: 'source_read', description: 'Read source.', available: true, plugin: 'Source' },
  { name: 'mail', description: 'Mail.', available: false, plugin: 'Mail' },
];
const MODELS = [{ id: 'main', label: 'Main', configured: true }];
const ENV = { tools: TOOLS, models: MODELS };
const dirs = [];
const tempRoot = () => { const d = mkdtempSync(join(tmpdir(), 'agent-stages-')); dirs.push(d); return d; };
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));

const base = (name, over = {}) => ({ name, description: `${name} does things.`, prompt: `You are ${name}.`, ...over });
const byName = (list, n) => list.find(a => a.name === n);
const made = (r) => { assert.ok(r.agent, JSON.stringify(r.errors)); return r.agent; };

/** Planner and Tester (other agents only), and Lead with Before Planner and After Tester. */
function stageStore(leadOver = {}) {
  const root = tempRoot();
  made(createAgent(base('Planner', { tools: ['source_read'], offeredTo: 'team' }), ENV, root));
  made(createAgent(base('Tester', { tools: ['source_read'], offeredTo: 'team' }), ENV, root));
  made(createAgent(base('Lead', { before: 'planner', after: 'tester', ...leadOver }), ENV, root));
  return root;
}

test('new agents start with nothing before or after, append, and tell on', () => {
  assert.equal(NEW_AGENT_DEFAULTS.before, '');
  assert.equal(NEW_AGENT_DEFAULTS.after, '');
  assert.equal(NEW_AGENT_DEFAULTS.beforeReplaces, false);
  assert.equal(NEW_AGENT_DEFAULTS.afterReplaces, false);
  assert.equal(NEW_AGENT_DEFAULTS.tellBeforeAfter, true);
  const root = tempRoot();
  const a = made(createAgent(base('Plain'), ENV, root));
  assert.deepEqual([a.before, a.after, a.beforeReplaces, a.afterReplaces, a.tellBeforeAfter], ['', '', false, false, true]);
});

test('Before and After are stored by id, written only when set, and read back', () => {
  const root = stageStore({ afterReplaces: true, tellBeforeAfter: false });
  const lead = byName(listAgents(ENV, root), 'Lead');
  assert.equal(lead.before, 'planner');
  assert.equal(lead.after, 'tester');
  assert.equal(lead.beforeReplaces, false);
  assert.equal(lead.afterReplaces, true);
  assert.equal(lead.tellBeforeAfter, false);
  const text = renderAgentFile(lead);
  assert.match(text, /^before: planner$/m);
  assert.match(text, /^after: tester$/m);
  assert.match(text, /^afterReplaces: true$/m);
  assert.doesNotMatch(text, /^beforeReplaces:/m, 'off is the default: not written');
  assert.match(text, /^tellBeforeAfter: false$/m);
  const raw = parseAgentFile(text, 'lead');
  assert.equal(raw.before, 'planner');
  assert.equal(raw.afterReplaces, 'true');
  const plain = renderAgentFile(byName(listAgents(ENV, root), 'Planner'));
  assert.doesNotMatch(plain, /^(before|after|beforeReplaces|afterReplaces|tellBeforeAfter):/m, 'nothing for an agent without them');
});

test('a Replace box without its agent is not kept', () => {
  const v = validateAgent({ ...NEW_AGENT_DEFAULTS, ...base('X'), beforeReplaces: true, afterReplaces: 'true' }, ENV);
  assert.equal(v.agent.beforeReplaces, false);
  assert.equal(v.agent.afterReplaces, false);
});

test('a name typed by hand is accepted and stored lowercased', () => {
  const root = tempRoot();
  made(createAgent(base('Tester'), ENV, root));
  const x = made(createAgent(base('X', { after: 'Tester' }), ENV, root));
  assert.equal(x.after, 'tester');
  assert.equal(cannotRunReason(byName(listAgents(ENV, root), 'X')), null);
});

test('an agent cannot be its own Before or After', () => {
  const root = tempRoot();
  const r = createAgent(base('Self', { after: 'self' }), ENV, root);
  assert.equal(r.status, 400);
  assert.ok(r.errors.some(e => e.field === 'after' && /its own After/.test(e.message)));
  made(createAgent(base('Other'), ENV, root));
  const u = updateAgent('other', { before: 'other' }, ENV, root);
  assert.ok(u.errors.some(e => e.field === 'before' && /its own Before/.test(e.message)));
});

test('an app agent is never a Before or After, and has none', () => {
  const others = [{ id: 'agent-designer', name: 'Agent designer', app: 'designer' }];
  const v = validateAgent({ ...NEW_AGENT_DEFAULTS, ...base('X'), before: 'agent-designer' }, { ...ENV, others });
  assert.ok(v.errors.some(e => e.field === 'before' && /app agent/.test(e.message)));
  const w = validateAgent({ ...NEW_AGENT_DEFAULTS, ...base('Designer'), app: 'designer', after: 'x' }, { ...ENV, others: [{ id: 'x', name: 'X' }] });
  assert.ok(w.errors.some(e => e.field === 'after' && /An app agent has no After/.test(e.message)));
});

test('a missing Before or After is a warning, not blocking', () => {
  const root = tempRoot();
  const r = made(createAgent(base('X', { after: 'ghost' }), ENV, root));
  assert.ok(r.warnings.some(w => w.field === 'after' && /no agent "ghost"/.test(w.message) && !w.blocks));
  assert.equal(cannotRunReason(byName(listAgents(ENV, root), 'X')), null);
});

test('loops over Before and After are refused', () => {
  const root = tempRoot();
  made(createAgent(base('Coder'), ENV, root));
  made(createAgent(base('Tester', { after: 'coder' }), ENV, root));
  const r = updateAgent('coder', { after: 'tester' }, ENV, root);
  assert.equal(r.status, 400);
  const e = r.errors.find(x => x.field === 'after');
  assert.match(e.message, /loop: Coder → \(After\) Tester → \(After\) Coder/);
});

test('a loop through a team is refused too: a Lead whose After runs the Lead', () => {
  const root = tempRoot();
  made(createAgent(base('Coder'), ENV, root));
  made(createAgent(base('Lead', { team: ['coder'] }), ENV, root));
  const r = updateAgent('coder', { after: 'lead' }, ENV, root);
  assert.equal(r.status, 400);
  assert.match(r.errors.find(x => x.field === 'after').message, /Coder → \(After\) Lead → \(team\) Coder/);
});

test('a chain without a loop is allowed', () => {
  const root = tempRoot();
  made(createAgent(base('Logger'), ENV, root));
  made(createAgent(base('Tester', { after: 'logger' }), ENV, root));
  made(createAgent(base('Solo', { after: 'tester' }), ENV, root));
  const all = listAgents(ENV, root);
  assert.ok(all.every(a => !a.errors.length), JSON.stringify(all.map(a => a.errors)));
});

test('stageLoop: team-only loops are left to the team rules', () => {
  const a = { id: 'a', name: 'A', team: ['b'] }, b = { id: 'b', name: 'B', team: ['a'] };
  assert.equal(stageLoop(a, [b]), null);
  const c = { id: 'c', name: 'C', before: 'd' }, d = { id: 'd', name: 'D', before: 'c' };
  assert.deepEqual(stageLoop(c, [d]), [{ via: 'before', name: 'D' }, { via: 'before', name: 'C' }]);
});

test('a loop written by hand into the files marks every agent on it', () => {
  const root = tempRoot();
  writeFileSync(join(root, 'p.md'), '---\nname: P\ndescription: P.\nafter: q\n---\n\nYou are P.\n');
  writeFileSync(join(root, 'q.md'), '---\nname: Q\ndescription: Q.\nafter: p\n---\n\nYou are Q.\n');
  const all = listAgents(ENV, root);
  for (const n of ['P', 'Q']) assert.match(cannotRunReason(byName(all, n)), /loop/);
});

test('a Before or After that cannot run blocks the agent, with the reason', () => {
  const root = stageStore();
  updateAgent('tester', { enabled: false }, ENV, root);
  const lead = byName(listAgents(ENV, root), 'Lead');
  const w = lead.warnings.find(x => x.field === 'after' && x.blocks);
  assert.match(w.message, /After: "Tester" cannot run now \(switched off\)/);
  assert.match(unavailableReason(lead), /not offered/);
});

test('blocking follows a chain to its end', () => {
  const root = tempRoot();
  made(createAgent(base('Logger', { tools: ['mail'] }), ENV, root));   // mail is off
  made(createAgent(base('Tester', { after: 'logger' }), ENV, root));
  made(createAgent(base('Solo', { after: 'tester' }), ENV, root));
  const all = listAgents(ENV, root);
  assert.match(cannotRunReason(byName(all, 'Tester')), /Logger/);
  assert.match(cannotRunReason(byName(all, 'Solo')), /Tester/);
});

test('"Other agents only": an agent used as Before or After has someone to call it', () => {
  const all = listAgents(ENV, stageStore());
  const planner = byName(all, 'Planner');
  assert.deepEqual(planner.stagedBy, ['Lead']);
  assert.ok(!planner.warnings.some(w => w.field === 'offeredTo'), 'not "nothing can call it"');
  assert.equal(cannotRunReason(planner), null);
  assert.match(unavailableReason(planner), /offered only to other agents: running before or after Lead/);
  assert.equal(unavailableReason(byName(all, 'Lead')), null, 'Lead itself is offered to the chat');
});

test('"Other agents only" with nobody using it still says nothing can call it', () => {
  const root = tempRoot();
  made(createAgent(base('Orphan', { offeredTo: 'team' }), ENV, root));
  const o = listAgents(ENV, root)[0];
  assert.match(o.warnings.find(w => w.field === 'offeredTo').message, /nothing can call it/);
});

test('Duplicate keeps Before, After and their boxes', () => {
  const root = stageStore({ beforeReplaces: true, tellBeforeAfter: false });
  const copy = made(duplicateAgent('lead', ENV, root));
  assert.equal(copy.before, 'planner');
  assert.equal(copy.after, 'tester');
  assert.equal(copy.beforeReplaces, true);
  assert.equal(copy.tellBeforeAfter, false);
  assert.equal(copy.enabled, false);
});

test('updating other fields keeps Before and After; blank clears them', () => {
  const root = stageStore({ afterReplaces: true });
  made(updateAgent('lead', { description: 'Leads.' }, ENV, root));
  let lead = byName(listAgents(ENV, root), 'Lead');
  assert.equal(lead.after, 'tester');
  assert.equal(lead.afterReplaces, true);
  made(updateAgent('lead', { after: '' }, ENV, root));
  lead = byName(listAgents(ENV, root), 'Lead');
  assert.equal(lead.after, '');
  assert.equal(lead.afterReplaces, false);
});

// ── Step 2: the runner (tools/plugin-agents.js runAgentTool → runStaged), with fake runs ──

import { runAgentTool } from '../src/tools/plugin-agents.js';
import { runAgent } from '../src/services/agentLoop.js';

/** Agents as listAgents() gives them, by hand: no files, nothing blocked. */
function agentsOf(defs) {
  return defs.map(([name, over = {}]) => ({
    id: name.toLowerCase(), name, description: `${name}.`, prompt: `You are ${name}.`, model: 'main', tools: [], maxRounds: 5, resultChars: 4000,
    enabled: true, team: [], offeredTo: 'chat', project: '', testCommand: '', workspace: 'off', before: '', after: '',
    beforeReplaces: false, afterReplaces: false, tellBeforeAfter: true, errors: [], warnings: [], ...over,
  }));
}
/** Fake runs: `answers[name]` is the text, a function (task) → text or out, or an out object. */
function stageDeps(agents, answers = {}) {
  const started = [], finished = [], calls = [];
  let n = 0;
  const deps = {
    find: (x) => agents.find(a => a.name.toLowerCase() === x.toLowerCase() || a.id === x) || null,
    list: () => agents,
    run: async (def, task, opts) => {
      calls.push({ name: def.name, task, opts });
      let a = answers[def.name] ?? `${def.name} done`;
      if (typeof a === 'function') a = a(task, opts);
      return typeof a === 'string' ? { text: a, toolUses: [], rounds: 1, ended: 'answer', missing: [] } : { toolUses: [], rounds: 1, missing: [], ...a };
    },
    watch: () => ({ signal: new AbortController().signal, done() {} }),
    track: {
      newRunId: () => `run-${++n}`,
      startRun: (r) => { const rec = { ...r, id: r.id || `run-${++n}` }; started.push(rec); return rec; },
      recordEvent() {},
      async finishRun(rec, out) { finished.push({ id: rec?.id, out }); },
    },
    resolveModel: () => ({ kind: 'llama' }),
    models: () => MODELS,
  };
  return { deps, started, finished, calls };
}

test('Before, then the agent on the request followed by Before\'s answer, then After on the same task', async () => {
  const agents = agentsOf([['Planner'], ['Tester'], ['Lead', { before: 'planner', after: 'tester' }]]);
  const { deps, calls, started } = stageDeps(agents, { Planner: 'R1. do it.', Lead: 'built', Tester: 'R1 passes' });
  const r = await runAgentTool({ name: 'Lead', task: 'Add --max.' }, { conversationId: 'c' }, deps);
  assert.deepEqual(calls.map(c => c.name), ['Planner', 'Lead', 'Tester']);
  assert.equal(calls[0].task, 'Add --max.');
  assert.equal(calls[1].task, 'Add --max.\n\nFrom Planner:\nR1. do it.');
  assert.equal(calls[2].task, calls[1].task, 'After gets the task the agent got, not its answer');
  assert.equal(r.answer, 'built', 'the agent\'s answer first, untouched');
  assert.deepEqual({ agent: r.after.agent, answer: r.after.answer }, { agent: 'Tester', answer: 'R1 passes' });
  assert.equal(r.before, undefined, 'Before\'s answer is not in the result');
  // records in the order they ran: Planner (pointing at Lead's reserved id), Lead with the task it
  // really got, Tester under Lead
  assert.deepEqual(started.map(s => s.agent), ['Planner', 'Lead', 'Tester']);
  const lead = started[1];
  assert.equal(lead.task, calls[1].task, 'the record holds the task with Planner\'s answer');
  assert.deepEqual(started.filter(s => s.stage).map(s => [s.agent, s.stage, s.stageOf, s.parentRunId]), [['Planner', 'before', 'Lead', lead.id], ['Tester', 'after', 'Lead', lead.id]]);
  assert.match(r._markdown, /Agent "Lead → Planner"\*\* · before[\s\S]*Agent "Lead"[\s\S]*Agent "Lead → Tester"\*\* · after/);
  assert.equal(r.runId, lead.id);
});

test('Replace on Before: the agent gets Before\'s answer alone', async () => {
  const agents = agentsOf([['Planner'], ['X', { before: 'planner', beforeReplaces: true }]]);
  const { deps, calls } = stageDeps(agents, { Planner: 'the spec' });
  await runAgentTool({ name: 'X', task: 'raw request' }, {}, deps);
  assert.equal(calls[1].task, 'the spec');
});

test('Replace on After: After sees the answer and the caller gets After\'s answer instead', async () => {
  const agents = agentsOf([['Formatter'], ['X', { after: 'formatter', afterReplaces: true }]]);
  const { deps, calls } = stageDeps(agents, { X: 'raw', Formatter: 'pretty' });
  const r = await runAgentTool({ name: 'X', task: 'T' }, {}, deps);
  assert.equal(calls[1].task, 'T\n\nX\'s answer:\nraw');
  assert.equal(r.answer, 'pretty');
  assert.equal(r.replaced.agent, 'Formatter');
  assert.equal(calls[1].opts.emptyAnswerOk, undefined, 'a replacing After must answer');
});

test('Before fails or answers nothing: neither the agent nor After runs', async () => {
  const agents = agentsOf([['Planner'], ['Tester'], ['Lead', { before: 'planner', after: 'tester' }]]);
  for (const planner of [{ text: '', ended: 'rounds', error: 'The agent returned no answer.' }, '   ']) {
    const { deps, calls, finished, started } = stageDeps(agents, { Planner: planner });
    const r = await runAgentTool({ name: 'Lead', task: 'T' }, {}, deps);
    assert.deepEqual(calls.map(c => c.name), ['Planner']);
    assert.match(r.error, /^Agent "Lead": Planner did not finish: .*Lead did not run\./);
    const lead = started.find(s => s.agent === 'Lead');
    assert.match(finished.find(f => f.id === lead.id).out.error, /Did not run/, 'the agent\'s record is closed');
  }
});

test('the agent fails: After does not run, the caller gets the agent\'s error', async () => {
  const agents = agentsOf([['Tester'], ['X', { after: 'tester' }]]);
  const { deps, calls } = stageDeps(agents, { X: { text: '', ended: 'error', error: 'boom' } });
  const r = await runAgentTool({ name: 'X', task: 'T' }, {}, deps);
  assert.deepEqual(calls.map(c => c.name), ['X']);
  assert.match(r.error, /Agent "X": boom/);
});

test('After fails: the answer stays, the failure is reported', async () => {
  const agents = agentsOf([['Tester'], ['X', { after: 'tester' }]]);
  const { deps } = stageDeps(agents, { X: 'work', Tester: { text: '', ended: 'rounds', error: 'The agent returned no answer.' } });
  const r = await runAgentTool({ name: 'X', task: 'T' }, {}, deps);
  assert.equal(r.answer, 'work');
  assert.match(r.after.error, /^Tester did not finish: The agent returned no answer\./);
});

test('After answers nothing: Replace off → accepted silently; Replace on → the agent\'s answer and a note', async () => {
  let agents = agentsOf([['Logger'], ['X', { after: 'logger' }]]);
  let s = stageDeps(agents, { X: 'work', Logger: { text: '', ended: 'answer' } });
  let r = await runAgentTool({ name: 'X', task: 'T' }, {}, s.deps);
  assert.equal(r.answer, 'work');
  assert.equal(r.after, undefined);
  assert.equal(s.calls[1].opts.emptyAnswerOk, true, 'an appending After may add nothing');
  assert.match(r._markdown, /Agent "X → Logger"\*\* · after .*nothing to add/);
  agents = agentsOf([['Fmt'], ['X', { after: 'fmt', afterReplaces: true }]]);
  s = stageDeps(agents, { X: 'work', Fmt: { text: '', ended: 'answer' } });
  r = await runAgentTool({ name: 'X', task: 'T' }, {}, s.deps);
  assert.equal(r.answer, 'work', 'a replacement never empties the result');
  assert.match(r.after.error, /Fmt returned nothing/);
});

test('chains nest: After\'s own After sits inside it', async () => {
  const agents = agentsOf([['Logger'], ['Tester', { after: 'logger' }], ['Solo', { after: 'tester' }]]);
  const { deps, calls, started } = stageDeps(agents, { Solo: 'code', Tester: 'ok', Logger: 'logged' });
  const r = await runAgentTool({ name: 'Solo', task: 'T' }, {}, deps);
  assert.deepEqual(calls.map(c => c.name), ['Solo', 'Tester', 'Logger']);
  assert.equal(r.after.answer, 'ok');
  assert.equal(r.after.after.answer, 'logged');
  const tester = started.find(x => x.agent === 'Tester');
  assert.equal(started.find(x => x.agent === 'Logger').parentRunId, tester.id);
});

test('approvals are named after the chain; Before and After work where the agent does', async () => {
  const asked = [];
  const agents = agentsOf([['Planner'], ['Tester', { project: '/own' }], ['Lead', { before: 'planner', after: 'tester', project: '/repo', testCommand: 'npm test' }]]);
  const { deps, calls } = stageDeps(agents, {
    Tester: (task, opts) => { opts.context.confirmFn('Run npm test?'); return 'ok'; },
  });
  await runAgentTool({ name: 'Lead', task: 'T' }, { rootConfirmFn: async (t) => { asked.push(t); return true; } }, deps);
  assert.deepEqual(asked, ['Agent "Lead → Tester" asks: Run npm test?']);
  const planner = calls.find(c => c.name === 'Planner').opts.context;
  assert.equal(planner.projectDir, '/repo', 'no folder of its own: the agent\'s');
  assert.equal(planner.testCommand, 'npm test');
  assert.equal(planner.team, undefined);
  const tester = calls.find(c => c.name === 'Tester');
  assert.equal(tester.opts.context.projectDir, '/repo', 'the caller\'s folder is passed; its own project wins in runAgent');
});

test('a team member\'s Before and After run too, and do not count as team calls', async () => {
  const agents = agentsOf([['Tester'], ['Coder', { after: 'tester', offeredTo: 'team' }]]);
  const { deps, calls } = stageDeps(agents);
  const team = { ids: new Set(['coder']), names: ['Coder'], maxCalls: 2, used: 0 };
  const r = await runAgentTool({ name: 'Coder', task: 'T' }, { agent: 'Lead', allowedTools: new Set(['agent']), team, runId: 'run-lead', agentPath: ['Lead'] }, deps);
  assert.deepEqual(calls.map(c => c.name), ['Coder', 'Tester']);
  assert.equal(team.used, 1);
  assert.match(r._markdown, /Agent "Lead › Coder → Tester"/);
});

test('a Before that cannot run at call time stops the call with the reason', async () => {
  const agents = agentsOf([['Planner', { enabled: false }], ['X', { before: 'planner' }]]);
  const { deps, calls } = stageDeps(agents);
  const r = await runAgentTool({ name: 'X', task: 'T' }, {}, deps);
  assert.deepEqual(calls, []);
  assert.match(r.error, /Planner did not finish: Agent "X → Planner" cannot run now: switched off/);
});

test('a missing Before or After: nothing runs there', async () => {
  const agents = agentsOf([['X', { before: 'ghost', after: 'ghost' }]]);
  const { deps, calls } = stageDeps(agents);
  const r = await runAgentTool({ name: 'X', task: 'T' }, {}, deps);
  assert.deepEqual(calls.map(c => c.name), ['X']);
  assert.equal(r.answer, 'X done');
});

test('runAgent: an After that ends normally with nothing is not forced to answer; out of rounds still is', async () => {
  const fake = (replies) => ({
    kind: 'fake', model: 'fake-1', maxCompletionTokensSetting: 'FAKE_MAX', sent: 0,
    async refreshToolFormat() { return 'json'; }, promptRules() { return []; }, contextLimit() { return 64000; },
    async countTokens() { return 1000; }, hitCompletionCap() { return false; },
    async *stream() {
      this.sent++;
      const content = replies.shift() ?? '';
      yield { choices: [{ delta: { content } }] };
      yield { choices: [{ finish_reason: 'stop', delta: {} }], usage: { prompt_tokens: 5, completion_tokens: 10 } };
    },
  });
  const opts = (model, extra) => ({ model, describe: (n) => ({ lines: n.map(x => `- ${x}`).join('\n'), missing: [] }), log: () => {}, execute: async () => '{"ok":true}', ...extra });
  const def = { name: 'Logger', prompt: 'p', tools: ['source_read'], maxRounds: 2 };
  // with tools: an empty answer round → accepted, one request, no error
  let m = fake(['']);
  let r = await runAgent(def, 't', opts(m, { emptyAnswerOk: true }));
  assert.equal(r.ended, 'answer');
  assert.equal(r.text, '');
  assert.equal(r.error, undefined);
  assert.equal(m.sent, 1, 'no forced answer');
  // the same without the flag: forced, and an error when still empty
  m = fake(['']);
  r = await runAgent(def, 't', opts(m));
  assert.equal(m.sent, 2);
  assert.match(r.error, /no answer/);
  // out of rounds: forced even with the flag
  const call = '<tool_call>{"name": "source_read", "arguments": {"action": "tree"}}</tool_call>';
  m = fake([call, call.replace('tree', 'read'), '']);
  r = await runAgent(def, 't', opts(m, { emptyAnswerOk: true }));
  assert.equal(r.ended, 'rounds');
  assert.equal(m.sent, 3, 'two rounds, then the forced answer');
  assert.match(r.error, /no answer/);
  // no tools: an empty answer is accepted too
  m = fake(['']);
  r = await runAgent({ name: 'Q', prompt: 'p' }, 't', opts(m, { emptyAnswerOk: true }));
  assert.equal(r.ended, 'no-tools');
  assert.equal(r.error, undefined);
});
