// Before and After (docs/dev/AGENTS_DESIGN.md, "Design 2026-12-11: Before and After"), build step 1: the fields,
// the store, validation (self, app agents, missing, loops over Before / After / Team edges,
// blocking when a Before or After cannot run) and "Other agents only". The runner is step 2.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  listAgents, createAgent, updateAgent, duplicateAgent, validateAgent, unavailableReason, cannotRunReason,
  parseAgentFile, renderAgentFile, stageLoop, NEW_AGENT_DEFAULTS, pluginsOffOnly,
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
  made(createAgent(base('Logger', { enabled: false }), ENV, root));   // switched off: blocks (a plugin that is off does not: below)
  made(createAgent(base('Tester', { after: 'logger' }), ENV, root));
  made(createAgent(base('Solo', { after: 'tester' }), ENV, root));
  const all = listAgents(ENV, root);
  assert.match(cannotRunReason(byName(all, 'Tester')), /Logger/);
  assert.match(cannotRunReason(byName(all, 'Solo')), /Tester/);
});

// 2026-12-14: Wiki after Closer with the Wiki plugin off blocked Closer, Tester, Lead and Planner.
test('an After that only adds, held back only by a plugin that is off, does not block: a plain warning', () => {
  const root = tempRoot();
  made(createAgent(base('Logger', { tools: ['mail'], offeredTo: 'team' }), ENV, root));   // mail is off
  made(createAgent(base('Tester', { after: 'logger' }), ENV, root));
  made(createAgent(base('Solo', { after: 'tester' }), ENV, root));
  const all = listAgents(ENV, root);
  assert.equal(cannotRunReason(byName(all, 'Tester')), null, 'Tester runs; Logger is skipped after it');
  assert.equal(cannotRunReason(byName(all, 'Solo')), null);
  const w = byName(all, 'Tester').warnings.find(x => x.field === 'after');
  assert.deepEqual(w, { field: 'after', message: 'After: "Logger" is skipped while the Mail plugin is off.', skips: 'Logger', offPlugins: ['Mail'] });
  assert.deepEqual(pluginsOffOnly(byName(all, 'Logger')), ['Mail']);
  // A replacing After still blocks: its answer is the one that goes back.
  made(createAgent(base('Judge', { after: 'logger', afterReplaces: true }), ENV, root));
  assert.match(cannotRunReason(byName(listAgents(ENV, root), 'Judge')), /After: "Logger" cannot run now/);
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
      calls.push({ name: def.name, task, opts, def });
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
  assert.ok(calls[2].task.endsWith(`## The request Lead was given\n${calls[1].task}`), 'After gets the task the agent got, not its answer');
  assert.match(calls[2].task, /^Lead has finished the request below; its work is in your folder\. The request was written for Lead: what it asks Lead to build, add, run or report is Lead's work, already done — not yours\./);
  assert.match(calls[2].task, /But the rules it states \(do not …, only …, fix X, not Y\) apply to your work too\./, 'abc1 #28: "no new test files" read as Lead\'s rule');
  assert.doesNotMatch(calls[2].task, /built/, 'not its answer');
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

// ── Step 3: what the agent and its caller are told (services/agentStages.js) ──

import { abilities, stagesOf, resolveStages, stagesSection, stagesCallerNote } from '../src/services/agentStages.js';
import { buildAgentPrompt, normalizeAgent } from '../src/services/agentLoop.js';
import { agentLine, agentsSection } from '../src/tools/plugin-agents.js';
import express from 'express';
import { createAgentRouter } from '../src/routes/agents.js';

const PLANNER = { id: 'planner', name: 'Planner', description: 'Turns a request into numbered requirements.', tools: ['source_read'], workspace: 'off' };
const TESTER = { id: 'tester', name: 'Tester', description: 'Checks a change from outside.', tools: ['source_read', 'source_write', 'source_run'], workspace: 'auto' };

test('abilities: words from the tools, generic; where it works is never said', () => {
  assert.equal(abilities(['source_read', 'source_write', 'source_run']), 'reads, writes and runs commands');
  assert.equal(abilities(['web_fetch']), 'reads');
  assert.equal(abilities([]), 'no tools');
  assert.equal(abilities(['hotel']), 'uses hotel');
});

test('the agent\'s section: the four wordings, from the configuration only', () => {
  const both = stagesSection(stagesOf({ beforeReplaces: false, afterReplaces: false }, PLANNER, TESTER));
  assert.equal(both, '\n\n## Before and after you\n'
    + '- Before you, **Planner** ran — "Turns a request into numbered requirements" (reads). It got the task as the caller wrote it. Your task is that request, followed by Planner\'s answer.\n'
    + '- After you, **Tester** runs — "Checks a change from outside" (reads, writes and runs commands). It gets the same task you were given, not your answer. Leave its work to it and finish your own.');
  const rep = stagesSection(stagesOf({ beforeReplaces: true, afterReplaces: true }, PLANNER, TESTER));
  assert.match(rep, /It got the task as the caller wrote it; its answer is your task\./);
  assert.match(rep, /After you, \*\*Tester\*\* — "Checks a change from outside" \(.*\) — gets your answer, and the caller receives Tester's answer instead of yours: write for Tester\./);
  const generated = (both + rep).replace(/"[^"]*"/g, '').replace(/Planner|Tester/g, '');
  assert.doesNotMatch(generated, /plan|test|spec|finding|requirement|bug/i, 'no role words outside the configured names and descriptions');
});

test('Tell off, or nothing to tell: no section, no note', () => {
  assert.equal(stagesOf({ tellBeforeAfter: false }, PLANNER, TESTER), null);
  assert.equal(stagesOf({}, null, null), null);
  assert.equal(stagesSection(null), '');
  assert.equal(stagesCallerNote(null), '');
  assert.equal(resolveStages({ id: 'x', before: 'ghost' }, [PLANNER]), null, 'a missing one is not mentioned');
});

test('the caller\'s note: both, one, and an After that replaces', () => {
  assert.equal(stagesCallerNote(stagesOf({}, PLANNER, TESTER)), 'Planner runs before it and Tester after it, both on the task as you send it: pass the request on as it was asked, and report everything that comes back');
  assert.equal(stagesCallerNote(stagesOf({}, PLANNER, null)), 'Planner runs before it, on the task as you send it: pass the request on as it was asked, and report everything that comes back');
  assert.equal(stagesCallerNote(stagesOf({ afterReplaces: true }, null, TESTER)), 'Tester runs after it, on the task as you send it: pass the request on as it was asked; its answer comes back rewritten by Tester');
});

test('the prompt: the section right after "Where your answer goes", with tools or without', () => {
  const stages = stagesOf({}, PLANNER, TESTER);
  const describe = (n) => ({ lines: n.map(x => `- ${x}`).join('\n'), missing: [] });
  for (const tools of [[], ['source_read']]) {
    const { prompt } = buildAgentPrompt(normalizeAgent({ name: 'Lead', prompt: 'Lead.', tools, tellLimits: true, stages }), { describe });
    assert.match(prompt, /## Where your answer goes\n[^\n]+\n\n## Before and after you\n- Before you, \*\*Planner\*\*[^\n]+\n- After you, \*\*Tester\*\*[^\n]+\n\n## Your limits/);
  }
  const { prompt } = buildAgentPrompt(normalizeAgent({ name: 'Lead', prompt: 'Lead.', tools: [] }), { describe });
  assert.doesNotMatch(prompt, /Before and after you/);
});

test('the chat\'s and a coordinator\'s line about the agent carry the note; only the agent is told, never its neighbours', () => {
  const all = agentsOf([['Planner', { offeredTo: 'team' }], ['Tester', { offeredTo: 'team' }], ['Lead', { before: 'planner', after: 'tester' }], ['Quiet', { after: 'tester', tellBeforeAfter: false }]]);
  const section = agentsSection(all, MODELS);
  assert.match(section, /- Lead — Lead\. \(no tools; Planner runs before it and Tester after it, both on the task as you send it: pass the request on as it was asked, and report everything that comes back\)/);
  assert.match(section, /- Quiet — Quiet\. \(no tools\)$/m, 'Tell off: nothing in the caller\'s line');
  const tester = all.find(a => a.name === 'Tester');
  assert.doesNotMatch(agentLine(tester, MODELS, all), /runs (before|after)/);
});

test('a run tells the agent (and not with Tell off); Before and After get no section about it', async () => {
  for (const tell of [true, false]) {
    const agents = agentsOf([['Planner'], ['Tester'], ['Lead', { before: 'planner', after: 'tester', tellBeforeAfter: tell }]]);
    const { deps, calls } = stageDeps(agents);
    await runAgentTool({ name: 'Lead', task: 'T' }, {}, deps);
    const def = (n) => calls.find(c => c.name === n).def;
    if (tell) assert.deepEqual(plainStages(def('Lead').stages), { before: 'Planner', after: 'Tester' });
    else assert.equal(def('Lead').stages, null);
    assert.equal(def('Planner').stages, null, 'Before is not told who uses it');
    assert.equal(def('Tester').stages, null, 'nor is After');
  }
});

function plainStages(st) { return st ? { before: st.before?.name, after: st.after?.name } : null; }

test('REST preview shows the section and the caller\'s note from unsaved fields', async () => {
  const root = stageStore();
  const app = express();
  app.use(express.json());
  const fake = { refreshToolFormat: async () => 'json', promptRules: () => [] };
  app.use('/api/agents', createAgentRouter({ root, tools: () => TOOLS, models: () => MODELS, client: () => fake,
    describe: (names) => ({ lines: names.map(n => `- ${n}`).join('\n'), missing: [] }) }));
  const server = app.listen(0);
  try {
    const post = async (body) => (await fetch(`http://127.0.0.1:${server.address().port}/api/agents/preview`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
    let b = await post({ ...base('Solo'), id: 'solo', after: 'tester', afterReplaces: true });
    assert.match(b.prompt, /## Before and after you\n- After you, \*\*Tester\*\* — "Tester does things" \(reads\) — gets your answer/);
    assert.match(b.chatLine, /Tester runs after it, on the task as you send it: pass the request on as it was asked; its answer comes back rewritten by Tester\)$/);
    b = await post({ ...base('Solo'), id: 'solo', after: 'tester', tellBeforeAfter: false });
    assert.doesNotMatch(b.prompt + b.chatLine, /Before and after you|runs after it/);
  } finally { server.close(); }
});

// ── Step 5: the Unattended switch and the STOP rule ──

import { stopModeSection, asksToStop, stopQuestions } from '../src/services/agentStages.js';
import { noteRunFlags, isUnattended, forgetRunFlags } from '../src/services/runFlags.js';

test('the stop-mode section for each mode; nothing otherwise', () => {
  assert.match(stopModeSection('attended'), /^\n\n## Questions\nIf something must be answered before you can go on, begin your answer with the line STOP, then ask your questions: the user answers them, and you go on with your work\./);
  assert.equal(stopModeSection('unattended'), '\n\n## Questions\nNobody can answer questions during this run: decide, and list what you assumed.');
  assert.equal(stopModeSection(null), '');
  const describe = (n) => ({ lines: n.map(x => `- ${x}`).join('\n'), missing: [] });
  const { prompt } = buildAgentPrompt(normalizeAgent({ name: 'Planner', prompt: 'Plan.', tools: [], tellLimits: true, stopMode: 'attended' }), { describe });
  assert.match(prompt, /## Where your answer goes\n[^\n]+\n\n## Questions\n[^\n]+\n\n## Your limits/);
  assert.doesNotMatch(buildAgentPrompt(normalizeAgent({ name: 'P', prompt: 'p', tools: [], stopMode: 'sometimes' }), { describe }).prompt, /## Questions/);
});

test('STOP: the first line only, marks tolerated; the questions are what follows', () => {
  for (const a of ['STOP\nWhich?', '  **STOP**\nWhich?', 'STOP:\nWhich?', '# STOP\nWhich?', '\n\nSTOP.\nWhich?']) assert.equal(asksToStop(a), true, a);
  for (const a of ['Stop\nx', 'STOP the press', 'I would STOP\nx', 'Requirements:\nSTOP', '', null]) assert.equal(asksToStop(a), false, String(a));
  assert.equal(stopQuestions('STOP\n1. Which format?\n2. Which locale?\n'), '1. Which format?\n2. Which locale?');
});

test('the switch travels with the turn: noted from the POST body per conversation', () => {
  const next = () => {};
  noteRunFlags({ params: { id: 'c1' }, body: { unattended: true } }, {}, next);
  noteRunFlags({ params: { id: 'c2' }, body: {} }, {}, next);
  assert.equal(isUnattended('c1'), true);
  assert.equal(isUnattended('c2'), false);
  assert.equal(isUnattended(null), false);
  noteRunFlags({ params: { id: 'c1' }, body: { unattended: 'yes' } }, {}, next);
  assert.equal(isUnattended('c1'), false, 'only a real true');
  forgetRunFlags('c1'); forgetRunFlags('c2');
});

const STOPPING = { Planner: 'STOP\n1. Which locale?\n2. Keep accents?' };
// Planner first, Lead after it (Replace), Tester after Lead; Coder in Lead's team, Unattended of its own.
const CHAIN = () => agentsOf([['Tester', { offeredTo: 'team' }], ['Coder', { offeredTo: 'team', unattended: true }], ['Lead', { after: 'tester', team: ['coder'], members: ['coder'] }], ['Planner', { after: 'lead', afterReplaces: true }]]);

test('every agent, wherever it runs, is told the same: attended unless the turn or the agent itself is Unattended', async () => {
  let { deps, calls } = stageDeps(CHAIN());
  await runAgentTool({ name: 'Planner', task: 'slugify' }, { conversationId: 'att' }, { ...deps, unattended: () => false });
  assert.deepEqual(calls.map(c => [c.name, c.def.stopMode]), [['Planner', 'attended'], ['Lead', 'attended'], ['Tester', 'attended']], 'called, After, After of an After');
  ({ deps, calls } = stageDeps(CHAIN()));
  await runAgentTool({ name: 'Planner', task: 'slugify' }, { conversationId: 'un' }, { ...deps, unattended: () => true });
  assert.deepEqual(calls.map(c => c.def.stopMode), ['unattended', 'unattended', 'unattended']);
  assert.equal(calls[1].opts.context.unattended, true, 'the mode travels into the run, so members inherit it');
  // Coder's own Unattended, as a team member (and from the chat it would be the same)
  ({ deps, calls } = stageDeps(CHAIN()));
  const team = { ids: new Set(['coder']), names: ['Coder'], maxCalls: 6, used: 0 };
  await runAgentTool({ name: 'Coder', task: 't' }, { conversationId: 'att', team, agentPath: ['Lead'], unattended: false, runId: 'lead-run' }, deps);
  assert.equal(calls[0].def.stopMode, 'unattended', 'its own setting wins over an attended turn');
});

test('the runner never reads STOP: whatever an agent answers, the chain goes on (the agent loop handles the pause)', async () => {
  for (const at of ['Planner', 'Lead', 'Tester']) {
    const { deps, calls } = stageDeps(CHAIN(), { [at]: STOPPING.Planner });
    const out = await runAgentTool({ name: 'Planner', task: 'slugify' }, { conversationId: 'att' }, { ...deps, unattended: () => false });
    assert.deepEqual(calls.map(c => c.name), ['Planner', 'Lead', 'Tester'], at);
    assert.equal(out.stopped, undefined);
    assert.equal(out.error, undefined);
  }
});

test('a Before agent\'s STOP answer is passed on like any answer: the chain is not cut', async () => {
  const agents = agentsOf([['Planner'], ['Tester'], ['Lead', { before: 'planner', after: 'tester' }]]);
  const { deps, calls } = stageDeps(agents, STOPPING);
  const out = await runAgentTool({ name: 'Lead', task: 'slugify' }, { conversationId: 'att' }, { ...deps, unattended: () => false });
  assert.deepEqual(calls.map(c => c.name), ['Planner', 'Lead', 'Tester']);
  assert.match(calls[1].task, /^slugify\n\nFrom Planner:\nSTOP\n1\. Which locale\?/);
  assert.equal(out.stopped, undefined);
});

test('the questions dialog: the user\'s own approval prompt, labelled with the path, with a box for the answers; Skip → no answers', async () => {
  const { deps, calls } = stageDeps(CHAIN());
  const prompts = [];
  let reply = { approved: true, values: { answers: '  en-US, keep accents  ' } };
  const confirmFn = async (command, options) => { prompts.push({ command, options }); return reply; };
  await runAgentTool({ name: 'Planner', task: 'slugify' }, { conversationId: 'att', confirmFn }, { ...deps, unattended: () => false });
  const lead = calls.find(c => c.name === 'Lead');
  assert.equal(await lead.opts.ask('1. Which locale?'), 'en-US, keep accents');
  assert.match(prompts[0].command, /^Agent "Planner → Lead" has questions before it goes on:\n\n1\. Which locale\?$/);
  assert.deepEqual(prompts[0].options.edit.fields, [{ key: 'answers', label: 'Your answers', value: '', multiline: true }]);
  assert.equal(prompts[0].options.edit.denyLabel, 'Skip — decide yourself');
  reply = { approved: false, values: null };
  assert.equal(await lead.opts.ask('Q?'), null, 'Skip');
  reply = { approved: false, values: null, timedOut: true };
  assert.equal(await lead.opts.ask('Q?'), null, 'time-out');
  const noDialog = stageDeps(CHAIN());
  await runAgentTool({ name: 'Planner', task: 'slugify' }, { conversationId: 'att' }, { ...noDialog.deps, unattended: () => false });
  assert.equal(noDialog.calls[0].opts.ask, null, 'no dialog to ask in: the agent decides');
});

test('an After skipped because its plugin is off: one quiet line, the agent\'s answer untouched; a Before still fails', async () => {
  const offWarn = [{ field: 'tools', message: '"wiki_scan" is off (the Wiki plugin, or the tool itself): …', offPlugin: 'Wiki' }];
  const agents = agentsOf([['Wiki', { warnings: offWarn }], ['Closer', { after: 'wiki' }]]);
  const { deps, calls } = stageDeps(agents, { Closer: 'DONE' });
  const r = await runAgentTool({ name: 'Closer', task: 'T' }, {}, deps);
  assert.deepEqual(calls.map(c => c.name), ['Closer'], 'Wiki never starts');
  assert.equal(r.answer, 'DONE');
  assert.deepEqual(r.after, { agent: 'Wiki', skipped: 'Wiki skipped: the Wiki plugin is off' });
  assert.match(r._markdown, /\*\*Agent "Closer → Wiki"\*\* · after · skipped: the Wiki plugin is off/);
  assert.doesNotMatch(r._markdown, /did not finish|cannot run/);
  const before = agentsOf([['Wiki', { warnings: offWarn }], ['X', { before: 'wiki' }]]);
  const b = stageDeps(before, {});
  const rb = await runAgentTool({ name: 'X', task: 'T' }, {}, b.deps);
  assert.match(rb.error, /cannot run now/, 'a Before that cannot run still stops the agent');
});

// 2026-12-14: with Workspaces off, a report-only agent writes into the project like any agent (the
// user chose it, warned in the editor); the caller is told. Since 2026-12-18 its Replace After gets
// no line about its files (that line was the old Tester → Closer protocol).
test('no workspace for a report-only agent: it works in the project and says so; its Replace After gets its answer only', async () => {
  const agents = agentsOf([['Closer'], ['Tester', { workspace: 'auto', reportOnly: true, after: 'closer', afterReplaces: true }]]);
  const { deps, calls } = stageDeps(agents, { Tester: 'R1 passes', Closer: 'DONE' });
  deps.workspaces = { prepare: async () => ({ reason: 'no workspace provider is switched on (Plugins)' }), close: async () => { throw new Error('nothing to close'); }, dropReports: async () => ({}) };
  deps.leftovers = { stopRun: async () => [], stopIn: async () => [] };
  const r = await runAgentTool({ name: 'Tester', task: 'Check R1.' }, {}, deps);
  assert.deepEqual(calls.map(c => c.name), ['Tester', 'Closer']);
  assert.match(calls[1].task, /Tester's answer:\nR1 passes$/);
  assert.doesNotMatch(calls[1].task, /already in the project|on branch/);
  assert.equal(r.answer, 'DONE');
  assert.match(r.inProject, /worked in the project folder .* — Report only could not apply/);
});

// #47 (runb02, 2026-12-15): Lead ended on its round limit ("NOT COMPLETE") and Tester and Closer
// were handed its work as finished. The After agent still runs, and is told.
test('an agent cut short by a limit: its After agent is told so, appending or replacing; a finished one is not', async () => {
  const early = { text: 'NOT COMPLETE: part 3 left', ended: 'rounds' };
  {
    const agents = agentsOf([['Tester'], ['Lead', { after: 'tester' }]]);
    const { deps, calls } = stageDeps(agents, { Lead: early });
    await runAgentTool({ name: 'Lead', task: 'Build it.' }, { conversationId: 'c' }, deps);
    assert.deepEqual(calls.map(c => c.name), ['Lead', 'Tester'], 'the After agent still runs');
    assert.match(calls[1].task, /^Lead ran out of rounds before finishing the request below: what it did is in your folder, and it may be incomplete\. .*is Lead's work — not yours\./);
    assert.doesNotMatch(calls[1].task, /already done|has finished/);
  }
  {
    // No workspace: the caller is told in a sentence too, not only by `ended` (2026-12-15).
    const agents = agentsOf([['Reader']]);
    const { deps } = stageDeps(agents, { Reader: { ...early, ended: 'ctx-budget' } });
    const r = await runAgentTool({ name: 'Reader', task: 'Read it.' }, { conversationId: 'c' }, deps);
    assert.equal(r.unfinished, 'Reader ran out of room before finishing: its answer may be incomplete. Send what is left as a new call.');
    const { deps: d2 } = stageDeps(agents, { Reader: { ...early, toolUses: [{ name: 'web_fetch' }] } });
    const r2 = await runAgentTool({ name: 'Reader', task: 'Read it.' }, { conversationId: 'c' }, d2);
    assert.match(r2.unfinished, /^Reader ran out of rounds before finishing: its answer may be incomplete, and anything it changed is as it left it\./);
    const { deps: d3 } = stageDeps(agents, { Reader: 'all read' });
    assert.equal((await runAgentTool({ name: 'Reader', task: 'Read it.' }, { conversationId: 'c' }, d3)).unfinished, undefined);
  }
  {
    const agents = agentsOf([['Closer'], ['Tester', { after: 'closer', afterReplaces: true }]]);
    const { deps, calls } = stageDeps(agents, { Tester: { ...early, ended: 'ctx-budget' } });
    await runAgentTool({ name: 'Tester', task: 'Check it.' }, { conversationId: 'c' }, deps);
    assert.match(calls[1].task, /Tester's answer:\nNOT COMPLETE: part 3 left\n\nTester ran out of room before finishing: its work may be incomplete\.$/);
  }
  {
    const agents = agentsOf([['Closer'], ['Tester', { after: 'closer', afterReplaces: true }]]);
    const { deps, calls } = stageDeps(agents, { Tester: 'all pass' });
    await runAgentTool({ name: 'Tester', task: 'Check it.' }, { conversationId: 'c' }, deps);
    assert.doesNotMatch(calls[1].task, /before finishing/);
  }
});
