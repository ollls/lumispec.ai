// Checked by Tester in the runner (docs/dev/AGENTS_DESIGN.md, "Design 2026-12-18: the Tester, one
// sealed role", build step 8): plugin-agents.js runStaged → checkAndClose, with a fake Tester service.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runAgentTool, noBaseReason, uncommittedReason, porcelainPaths, unfinishedAfterCheck } from '../src/tools/plugin-agents.js';
import config from '../src/config.js';

const MODELS = [{ id: 'main', label: 'Main', configured: true }];

function agentsOf(defs) {
  return defs.map(([name, over = {}]) => ({
    id: name.toLowerCase().replace(/ /g, '-'), name, description: `${name}.`, prompt: `You are ${name}.`, model: 'main', tools: [], maxRounds: 5, resultChars: 4000,
    enabled: true, team: [], offeredTo: 'chat', project: '', testCommand: '', workspace: 'off', before: '', after: '',
    beforeReplaces: false, afterReplaces: false, tellBeforeAfter: true, checked: false, closing: '', closer: false, errors: [], warnings: [], ...over,
  }));
}

const DONE = { check: { verdict: 'done', rows: [{ req: 'R1', result: 'pass' }], unclear: [], branch: 'report/tester-lead-20261218-120000', hint: null },
  markdown: '**Tester** · DONE · 1 of 1 requirements pass', closerTask: 'The Tester\'s verdict: DONE — every requirement passed (R1).', branch: 'report/tester-lead-20261218-120000', files: ['test/r1.sh'], run: { rounds: 4, ended: 'answer' } };
const NOT_DONE = { check: { verdict: 'not-done', rows: [{ req: 'R1', result: 'fail' }], unclear: [], branch: 'report/tester-lead-20261218-120000', hint: '## To fix\nNext: call Lead again with this hint as it is.' },
  markdown: '**Tester** · NOT DONE · 0 of 1 requirements pass', closerTask: null, branch: 'report/tester-lead-20261218-120000', files: ['test/r1.sh'], run: { rounds: 4, ended: 'answer' } };

function harness(agents, { answers = {}, verdict = DONE } = {}) {
  const started = [], calls = [], checks = [], dropped = [], asked = [], events = [];
  let n = 0;
  const deps = {
    find: (x) => agents.find(a => a.name.toLowerCase() === x.toLowerCase() || a.id === x) || null,
    list: () => agents,
    run: async (def, task) => {
      calls.push({ name: def.name, task });
      const a = answers[def.name] ?? `${def.name} done`;
      return typeof a === 'string' ? { text: a, toolUses: [], rounds: 1, ended: 'answer', missing: [] } : { toolUses: [], rounds: 1, missing: [], ...a };
    },
    watch: () => ({ signal: new AbortController().signal, done() {} }),
    track: {
      newRunId: () => `run-${++n}`,
      startRun: (r) => { const rec = { ...r, id: r.id || `run-${++n}` }; started.push(rec); return rec; },
      recordEvent(rec, e) { events.push({ id: rec?.id, e }); },
      async finishRun() {},
    },
    resolveModel: (def) => ({ kind: 'fake', target: def.target || null }),
    models: () => MODELS,
    leftovers: { stopRun: async () => [], stopIn: async () => [] },
    workspaces: { dropReports: async (a) => { dropped.push(a); return { deleted: [a.branch] }; } },
    tester: {
      head: async () => 'base123',
      settings: () => ({ model: 'main', rounds: 30, timeLimitSec: 20 }),
      check: async (args) => { checks.push(args); calls.push({ name: 'Tester (check)', task: args.task }); if (args.context.confirmFn) await args.context.confirmFn('run 2 checks'); return typeof verdict === 'function' ? verdict(args) : verdict; },
    },
  };
  const context = { conversationId: 'c', confirmFn: async (q) => { asked.push(q); return true; } };
  return { deps, context, started, calls, checks, dropped, asked, events };
}

test('checked, DONE: the agent → the check → its closer with the Tester\'s task → the branches deleted → After', async () => {
  const agents = agentsOf([['Closer', { closer: true, offeredTo: 'team' }], ['Wiki', { offeredTo: 'team' }], ['Lead', { checked: true, after: 'wiki' }]]);
  const h = harness(agents);
  const r = await runAgentTool({ name: 'Lead', task: 'Add --max. Spec: plans/max.md' }, h.context, h.deps);
  assert.deepEqual(h.calls.map(c => c.name), ['Lead', 'Tester (check)', 'Closer', 'Wiki']);
  const [args] = h.checks;
  assert.deepEqual([args.task, args.base, args.owner, args.settings.rounds], ['Add --max. Spec: plans/max.md', 'base123', 'Lead', 30]);
  assert.equal(h.calls[2].task, DONE.closerTask, 'the closer gets the Tester\'s task');
  assert.deepEqual(h.dropped.map(d => d.branch), [DONE.branch]);
  assert.equal(r.answer, 'Lead done', 'the agent\'s own answer');
  assert.equal(r.check.verdict, 'done');
  assert.deepEqual({ agent: r.closing.agent, answer: r.closing.answer }, { agent: 'Closer', answer: 'Closer done' });
  assert.equal(r.after.agent, 'Wiki');
  const lead = h.started.find(s => s.agent === 'Lead');
  assert.deepEqual(h.started.filter(s => s.stage).map(s => [s.agent, s.stage, s.stageOf, s.parentRunId]),
    [['Tester', 'check', 'Lead', lead.id], ['Closer', 'closing', 'Lead', lead.id], ['Wiki', 'after', 'Lead', lead.id]]);
  assert.equal(r.check.runId, h.started.find(s => s.stage === 'check').id);
  assert.match(r._markdown, /Agent "Lead"[\s\S]*\*\*Tester\*\* · DONE[\s\S]*Agent "Lead → Closer"\*\* · closing[\s\S]*Agent "Lead → Wiki"\*\* · after/);
  assert.deepEqual(h.asked, ['Agent "Lead → Tester" asks: run 2 checks'], 'approvals carry the path');
});

test('checked, NOT DONE: the chain stops — no closer, no After; the caller gets the verdict and the hint', async () => {
  const agents = agentsOf([['Closer', { closer: true, offeredTo: 'team' }], ['Wiki', { offeredTo: 'team' }], ['Lead', { checked: true, after: 'wiki' }]]);
  const h = harness(agents, { verdict: NOT_DONE });
  const r = await runAgentTool({ name: 'Lead', task: 'Add --max.' }, h.context, h.deps);
  assert.deepEqual(h.calls.map(c => c.name), ['Lead', 'Tester (check)']);
  assert.equal(r.check.verdict, 'not-done');
  assert.match(r.check.hint, /call Lead again with this hint/);
  assert.equal(r.answer, 'Lead done');
  assert.equal(r.closing, undefined); assert.equal(r.after, undefined);
  assert.deepEqual(h.dropped, [], 'the branch stays: the hint names it');
});

test('checked, no verdict: the chain stops too', async () => {
  const agents = agentsOf([['Wiki', { offeredTo: 'team' }], ['Lead', { checked: true, after: 'wiki' }]]);
  const nv = { check: { verdict: 'no-verdict', why: 'The project is not a git repository.', rows: [], unclear: [], hint: null }, markdown: '**Tester** · no verdict', closerTask: null, branch: null, files: [], run: null };
  const h = harness(agents, { verdict: nv });
  const r = await runAgentTool({ name: 'Lead', task: 'x' }, h.context, h.deps);
  assert.deepEqual(h.calls.map(c => c.name), ['Lead', 'Tester (check)']);
  assert.equal(r.check.why, 'The project is not a git repository.');
});

// 2026-12-24, tmp1: in a repository with no commit Coder Solo built the whole program, and the check
// could give no verdict: there was no commit to tell its work from.
test('checked, no commit to start from: nothing runs — not its Before, not the agent, not the check', async () => {
  const agents = agentsOf([['Planner', { offeredTo: 'team' }], ['Wiki', { offeredTo: 'team' }], ['Lead', { checked: true, before: 'planner', after: 'wiki' }], ['Plain', {}]]);
  const h = harness(agents);
  h.deps.tester.head = async () => null;
  const r = await runAgentTool({ name: 'Lead', task: 'Build nc.' }, h.context, h.deps);
  assert.deepEqual(h.calls, [], 'no run at all');
  assert.match(r.error, /^Agent "Lead" did not run: it is checked by the Tester.*Then call Lead again with the same task\.$/);
  assert.equal(r.check, undefined);
  assert.deepEqual(h.started.map(s => s.agent), ['Lead'], 'a run record says why');
  const plain = await runAgentTool({ name: 'Plain', task: 'x' }, h.context, h.deps);
  assert.equal(plain.answer, 'Plain done', 'an agent that is not checked runs as before');
});

// 2026-12-24, tmp1: Coder Solo ran out of its 83 rounds; the Tester gave DONE 12 of 12 and the
// chain went on, while the caller still held "Send what is left as a new call".
test('checked, cut short: the check runs; the note follows the verdict and DONE carries a caution', async () => {
  const agents = agentsOf([['Wiki', { offeredTo: 'team' }], ['Lead', { checked: true, after: 'wiki' }]]);
  const cut = { Lead: { text: '', ended: 'rounds', toolUses: [{ name: 'source_write', args: {}, result: '{}' }] } };
  const done = await runAgentTool({ name: 'Lead', task: 'x' }, harness(agents, { answers: cut }).context, harness(agents, { answers: cut }).deps);
  assert.equal(done.check.verdict, 'done');
  assert.equal(done.unfinished, 'Lead ran out of rounds before finishing: its answer may be incomplete, and anything it changed is as it left it. The Tester\'s checks pass on what is in the project, so nothing is known to be left.');
  assert.equal(done.check.caution, 'Lead was cut short before it answered: the checks pass, but it reported nothing itself, and anything it had not committed is not in the project. Say so to the user.');
  assert.equal(done.after.agent, 'Wiki', 'DONE: the chain goes on');
  const h = harness(agents, { answers: cut, verdict: NOT_DONE });
  const nd = await runAgentTool({ name: 'Lead', task: 'x' }, h.context, h.deps);
  assert.match(nd.unfinished, /as it left it\. What is left is in the Tester's hint\.$/);
  assert.equal(nd.check.caution, undefined);
});

test('unfinishedAfterCheck', () => {
  const note = 'Coder ran out of rounds before finishing: only what it had committed was brought into the project (3 files); 1 file it had not committed was dropped. Send what is left as a new call, briefed on the project as it now is.';
  assert.equal(unfinishedAfterCheck(note, 'done', 'Coder').unfinished, 'Coder ran out of rounds before finishing: only what it had committed was brought into the project (3 files); 1 file it had not committed was dropped. The Tester\'s checks pass on what is in the project, so nothing is known to be left.');
  assert.equal(unfinishedAfterCheck(note, 'not-done', 'Coder').unfinished, 'Coder ran out of rounds before finishing: only what it had committed was brought into the project (3 files); 1 file it had not committed was dropped. What is left is in the Tester\'s hint.');
  assert.deepEqual(unfinishedAfterCheck(note, 'no-verdict', 'Coder'), { unfinished: note }, 'nothing was judged: the note stays');
});

// 2026-12-26, cli: Lead ran 13 minutes, then the check gave no verdict over data/sessions.json — a
// file changed before the run. The Tester's rule is now told before anything runs.
test('checked, the project has uncommitted changes: nothing runs; an agent that is not checked runs as before', async () => {
  const agents = agentsOf([['Planner', { offeredTo: 'team' }], ['Wiki', { offeredTo: 'team' }], ['Lead', { checked: true, before: 'planner', after: 'wiki' }], ['Plain', {}]]);
  const h = harness(agents);
  h.deps.tester.uncommitted = async () => ['data/sessions.json'];
  const r = await runAgentTool({ name: 'Lead', task: 'Write the spec.' }, h.context, h.deps);
  assert.deepEqual(h.calls, [], 'no run at all');
  assert.match(r.error, /^Agent "Lead" did not run: it is checked by the Tester, and the Tester checks committed work — .* has changes that are not committed \(data\/sessions\.json\).*Then call Lead again with the same task\.$/);
  assert.equal(r.check, undefined);
  assert.deepEqual(h.started.map(s => s.agent), ['Lead'], 'a run record says why');
  const plain = await runAgentTool({ name: 'Plain', task: 't' }, h.context, h.deps);
  assert.equal(plain.error, undefined);
  assert.deepEqual(h.calls.map(c => c.name), ['Plain']);
});

test('checked, a clean project: the run and the check go on', async () => {
  const h = harness(agentsOf([['Lead', { checked: true }]]));
  h.deps.tester.uncommitted = async () => [];
  await runAgentTool({ name: 'Lead', task: 't' }, h.context, h.deps);
  assert.deepEqual(h.calls.map(c => c.name).slice(0, 2), ['Lead', 'Tester (check)']);
});

test('uncommittedReason and porcelainPaths', () => {
  assert.deepEqual(porcelainPaths(' M data/sessions.json\n?? cli/\nA  new.js\n'), ['data/sessions.json', 'cli/', 'new.js']);
  assert.deepEqual(porcelainPaths(''), []);
  const why = uncommittedReason('Lead', '/p', ['a', 'b', 'c', 'd', 'e', 'f', 'g']);
  assert.match(why, /\/p has changes that are not committed \(a, b, c, d, e, and 2 more\), so the check could give no verdict on anything Lead did\./);
  assert.match(why, /git add and git commit to keep them, git stash to set them aside, or a line in \.gitignore for build output\. Then call Lead again with the same task\.$/);
});

test('noBaseReason: a repository with no commit, and a folder that is none', () => {
  assert.match(noBaseReason('Coder Solo', '/p', true), /the git repository in \/p has no commit yet\. The first commit is the user's to make: tell them — the Agents panel does it \("Commit it for me"\), or in a terminal in that folder: git add and git commit\. Then call Coder Solo again with the same task\.$/);
  assert.match(noBaseReason('Coder Solo', '/p', false), /\/p is not a git repository\. .*\("Prepare the project"\), or in a terminal in that folder: git init, then git add and git commit\./);
});

test('checked, DONE, Closing none (or no closer at all): After runs; the branch is left for the user', async () => {
  for (const agents of [agentsOf([['Closer', { closer: true, offeredTo: 'team' }], ['Wiki', { offeredTo: 'team' }], ['Lead', { checked: true, closing: 'none', after: 'wiki' }]]),
    agentsOf([['Wiki', { offeredTo: 'team' }], ['Lead', { checked: true, after: 'wiki' }]])]) {
    const h = harness(agents);
    const r = await runAgentTool({ name: 'Lead', task: 'x' }, h.context, h.deps);
    assert.deepEqual(h.calls.map(c => c.name), ['Lead', 'Tester (check)', 'Wiki']);
    assert.match(r.check.note, /No closer: the Tester's tests are on branch report\/tester-lead-20261218-120000, not in the project/);
    assert.deepEqual(h.dropped, []);
  }
});

test('checked, DONE, the closer fails: the branch stays, After still runs', async () => {
  const agents = agentsOf([['Closer', { closer: true, offeredTo: 'team' }], ['Wiki', { offeredTo: 'team' }], ['Lead', { checked: true, after: 'wiki' }]]);
  const h = harness(agents, { answers: { Closer: { text: '', ended: 'error', error: 'model down' } } });
  const r = await runAgentTool({ name: 'Lead', task: 'x' }, h.context, h.deps);
  assert.deepEqual(h.calls.map(c => c.name), ['Lead', 'Tester (check)', 'Closer', 'Wiki']);
  assert.match(r.closing.error, /^Closer did not finish: model down\. The Tester's tests stay on branch report\/tester-lead/);
  assert.deepEqual(h.dropped, []);
});

test('not checked, or the agent failed: no check', async () => {
  const plain = harness(agentsOf([['Wiki', { offeredTo: 'team' }], ['Lead', { after: 'wiki' }]]));
  await runAgentTool({ name: 'Lead', task: 'x' }, plain.context, plain.deps);
  assert.deepEqual(plain.calls.map(c => c.name), ['Lead', 'Wiki']);
  const failed = harness(agentsOf([['Lead', { checked: true }]]), { answers: { Lead: { text: '', ended: 'error', error: 'boom' } } });
  const r = await runAgentTool({ name: 'Lead', task: 'x' }, failed.context, failed.deps);
  assert.match(r.error, /boom/);
  assert.deepEqual(failed.checks, []);
});

test('the Tester\'s model comes from its settings', async () => {
  const h = harness(agentsOf([['Lead', { checked: true }]]));
  h.deps.tester.settings = () => ({ model: 'llama', rounds: 10, timeLimitSec: 60 });
  await runAgentTool({ name: 'Lead', task: 'x' }, h.context, h.deps);
  assert.deepEqual(h.checks[0].model.target, { id: 'llama' });
  assert.equal(h.started.find(s => s.stage === 'check').model.target.id, 'llama');
});

// Step 10: the Tester's settings on the Agents card.
import plugin, { testerSettingsOf, testerCardGroup, TESTER_LIMITS } from '../src/tools/plugin-agents.js';

test('Tester settings: defaults, clamped numbers, a model gone from Models falls back to main', () => {
  const models = [{ id: 'main', label: 'Main', configured: true }, { id: 'llama', label: 'llama.cpp', configured: true }, { id: 'claude', label: 'Claude', configured: false }];
  assert.deepEqual(testerSettingsOf({}, models), { model: 'main', rounds: 60, timeLimitSec: 60 });
  assert.deepEqual(testerSettingsOf({ testerModel: 'llama', testerRounds: 9999, testerTimeLimit: 1 }, models), { model: 'llama', rounds: TESTER_LIMITS.rounds.max, timeLimitSec: 5 });
  assert.equal(testerSettingsOf({ testerModel: 'removed' }, models).model, 'main');
  assert.equal(testerSettingsOf({ testerRounds: 'x' }, models).rounds, 60);
  for (const k of ['testerModel', 'testerRounds', 'testerTimeLimit']) assert.ok(k in plugin.defaults, `${k} declared in defaults`);
  assert.deepEqual([plugin.defaults.testerModel, plugin.defaults.testerRounds, plugin.defaults.testerTimeLimit], ['main', 60, 60]);
});

test('Tester card group: behind one disclosure row, its summary the settings, models from Models', () => {
  const models = [{ id: 'main', label: 'Main', configured: true }, { id: 'llama', label: 'llama.cpp', configured: true }, { id: 'claude', label: 'Claude', configured: false }];
  const g = testerCardGroup({ testerModel: 'llama', testerRounds: 30, testerTimeLimit: 90 }, models);
  assert.deepEqual(g.more, { label: 'Tester', summary: 'llama.cpp · 30 rounds · 90 s per check' });
  assert.ok(g.fields.every(f => f.more === true));
  const model = g.fields.find(f => f.key === 'testerModel');
  assert.deepEqual(model.options, [{ value: 'main', label: 'Main (the chat\'s model)' }, { value: 'llama', label: 'llama.cpp' }, { value: 'claude', label: 'Claude (not set up)' }]);
  assert.equal(model.value, 'llama');
  assert.match(model.note, /A cloud model receives the project files the Tester reads/);
  assert.equal(testerCardGroup({}, models).more.summary, 'Main (the chat\'s model) · 60 rounds · 60 s per check');
});

test('the check\'s record holds the verdict, and a verdict event goes to the page', async () => {
  const h = harness(agentsOf([['Lead', { checked: true }]]), { verdict: NOT_DONE });
  await runAgentTool({ name: 'Lead', task: 'x' }, h.context, h.deps);
  const rec = h.started.find(s => s.stage === 'check');
  assert.equal(rec.check.verdict, 'not-done');
  assert.equal(rec.check.text, 'NOT DONE · 0 of 1 requirement pass');
  assert.match(rec.check.hint, /call Lead again/);
  assert.deepEqual(h.events.filter(x => x.e.type === 'verdict').map(x => [x.id, x.e.text]), [[rec.id, 'NOT DONE · 0 of 1 requirement pass']]);
});

// Live check 2026-12-18: Lead (no workspace) called by the chat, whose context has no projectDir —
// the base was read from the app's project folder, but the check got no folder ("No workspace could
// be made for the Tester: it has no project folder"), and the branches would be dropped nowhere.
test('an agent with no workspace, called with no projectDir: the check and the branch clean-up get the project folder', async () => {
  const was = config.sourceDir;
  config.sourceDir = '/home/me/proj';
  try {
    const agents = agentsOf([['Closer', { closer: true, offeredTo: 'team' }], ['Lead', { checked: true }]]);
    const h = harness(agents);
    await runAgentTool({ name: 'Lead', task: 'Add --baseline.' }, h.context, h.deps);
    assert.equal(h.checks[0].folder, '/home/me/proj');
    assert.equal(h.dropped[0].folder, '/home/me/proj');
    const h2 = harness(agents);
    await runAgentTool({ name: 'Lead', task: 'Add --baseline.' }, { ...h2.context, projectDir: '/home/me/other' }, h2.deps);
    assert.equal(h2.checks[0].folder, '/home/me/other', 'the caller\'s project wins');
  } finally { config.sourceDir = was; }
});
