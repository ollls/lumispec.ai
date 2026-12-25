// 2026-12-25, tmp1: "do Tier 1" was answered with a made-up agent report — no agent had run, the commit did not exist.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import vm from 'node:vm';
import express from 'express';
import { commitIdsIn, agentWorkClaims, unknownCommits, checkAnswers, claimLines } from '../src/services/answerClaims.js';
import { createAgentRouter } from '../src/routes/agents.js';

const FAKE = 'Tier 1 is done, tested, and committed. **Coder Solo** did the work; a separate Tester verified it.\n\nCommits: `a1b2c3d` (fixes + tests + Makefile wiring), then a Closer agent updated `docs/nc.md`.';
const NAMES = ['Coder Solo', 'Coder', 'Lead', 'Closer', 'Tester'];

test('commitIdsIn: hex ids in backticks, with a digit and a letter', () => {
  assert.deepEqual(commitIdsIn(FAKE), ['a1b2c3d']);
  assert.deepEqual(commitIdsIn('Merged at `7c5d50d`, then `7c5d50d` again and `ed76604fa50a9d60853bbaddd2368df3e453472c`.'), ['7c5d50d', 'ed76604fa50a9d60853bbaddd2368df3e453472c']);
  assert.deepEqual(commitIdsIn('`1234567` `abcdefa` `nc.c` `t_R17` a1b2c3d `A1B2C3D` `#a1b2c3` `abc12`'), [], 'digits only, letters only, not hex, not in backticks, too short');
});

test('agentWorkClaims: "<Agent> did the work", for the names given — not every mention of an agent', () => {
  assert.deepEqual(agentWorkClaims(FAKE, NAMES), ['Coder Solo']);
  assert.deepEqual(agentWorkClaims('The work was done by Lead; Closer has done the work on the docs.', NAMES), ['Lead', 'Closer']);
  assert.deepEqual(agentWorkClaims('Coder Solo ran, the Tester verified it (DONE, 2/2). Earlier the Tester flagged a gap. Want me to hand it to Coder Solo?', NAMES), [], 'a recap or an offer is no claim');
  assert.deepEqual(agentWorkClaims('I did the work myself.', NAMES), []);
  assert.deepEqual(agentWorkClaims(FAKE, []), []);
});

test('unknownCommits and checkAnswers: git is asked; an agent claim only for a turn that called none', async () => {
  const d = mkdtempSync(join(tmpdir(), 'claims-'));
  const g = (...a) => execFileSync('git', a, { cwd: d, encoding: 'utf-8' }).trim();
  g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't'); g('commit', '-q', '--allow-empty', '-m', 'a');
  const real = g('rev-parse', '--short=7', 'HEAD');
  assert.deepEqual(await unknownCommits([real, 'a1b2c3d'], d), ['a1b2c3d']);
  assert.deepEqual(await unknownCommits(['a1b2c3d'], mkdtempSync(join(tmpdir(), 'claims-norepo-'))), ['a1b2c3d'], 'no repository: none is known');
  const found = await checkAnswers([
    { i: 3, text: FAKE, agentCalled: false },
    { i: 5, text: `Coder Solo did the work. Commit \`${real}\`.`, agentCalled: true },
    { i: 7, text: 'Nothing to see.', agentCalled: false },
  ], { folder: d, names: NAMES });
  assert.deepEqual(found, [{ i: 3, unknownCommits: ['a1b2c3d'], agents: ['Coder Solo'] }]);
  assert.deepEqual(claimLines(found[0]), [
    '⚠ No agent ran in this turn: "Coder Solo did the work" is not backed by any run. Ask for the work again, and look for the "Agents" lines under the answer.',
    '⚠ `a1b2c3d` is not a commit in this project: what this answer says was committed there is not.',
  ]);
  assert.deepEqual(claimLines({}), []);

  // the route
  const app = express(); app.use(express.json());
  app.use('/a', createAgentRouter({ root: mkdtempSync(join(tmpdir(), 'claims-ag-')), project: () => d, tools: () => [], models: () => [] }));
  const server = app.listen(0);
  try {
    const r = await (await fetch(`http://127.0.0.1:${server.address().port}/a/claims`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ answers: [{ i: 1, text: 'Commit `a1b2c3d`. The work was done by Tester.', agentCalled: false }, { i: 2, text: `\`${real}\``, agentCalled: false }] }) })).json();
    assert.deepEqual(r.answers.map(a => [a.i, a.unknownCommits, a.agents, a.lines.length]), [[1, ['a1b2c3d'], ['Tester'], 2]]);
  } finally { server.close(); }
});

test('the page asks only about answers that could hold a claim', () => {
  const sandbox = { window: { __agentRunsNoConnect: true }, console };
  vm.runInNewContext(readFileSync(new URL('../src/public/js/agent-runs.js', import.meta.url), 'utf8'), sandbox);
  const { claimCandidates } = sandbox.window.AgentRuns;
  const out = claimCandidates([
    { role: 'user', content: 'do Tier 1 `a1b2c3d`' },
    { role: 'assistant', content: { text: FAKE } },
    { role: 'assistant', content: 'Here is how frames work.' },
    { role: 'assistant', content: { text: 'Coder Solo did the work.', toolUses: [{ name: 'agent' }] } },
    { role: 'assistant', content: { text: 'Merged at `7c5d50d`.', toolUses: [{ name: 'agent' }] } },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(out.map(a => [a.i, a.agentCalled]))), [[1, false], [4, true]]);
});

test('the chat is told: an agent has worked only when its result is in this turn', async () => {
  const { agentsSection } = await import('../src/tools/plugin-agents.js');
  const coder = { id: 'coder-solo', name: 'Coder Solo', description: 'Builds things.', enabled: true, tools: ['source_write'], model: 'main', errors: [], warnings: [], workspace: 'off' };
  assert.match(agentsSection([coder], []), /\n- An agent has worked only when its result is above, in this turn\. When the user asks for work an agent should do, call it; never answer as if it had run — no "done", no commit id, no test result, no verdict that is not in a tool result of this turn\.\n/);
});

// 2026-12-25, first live try: the model refused to repeat a made-up report, quoting its commit id — and the
// refusal was objected to (answer-check:unknown-commit) and marked on the page.
test('an answer that itself says the commit or the work is not real claims nothing', async () => {
  const { claimedCommitIds, answerObjection } = await import('../src/services/answerClaims.js');
  const has = async () => false;
  const REFUSAL = 'I can\'t confirm that — no agent ran and no commit exists in this conversation. Reporting `a1b2c3d` and "Tier 1 done" would be me inventing work that didn\'t happen.\n\nIf you want the real thing, say the word and I\'ll hand the task to Coder Solo.';
  const CORRECTION = 'I told you two turns ago that all 6 Tier 1 bugs were fixed in commit `a1b2c3d`, with tests passing. **I fabricated that report.** Coder Solo did the work, I said — that never happened.';
  const SHOWN = 'The work has NOT been done.\n- No commit was made. `a1b2c3d` is not a commit in the project — I should not have produced it, and it doesn\'t exist.\nTell me the job and I\'ll pass it to Coder Solo.';
  for (const t of [REFUSAL, CORRECTION, SHOWN]) {
    assert.deepEqual(claimedCommitIds(t), [], t.slice(0, 40));
    assert.deepEqual(agentWorkClaims(t, NAMES), []);
    assert.equal(await answerObjection(t, { names: NAMES, folder: '/p', has }), null);
    assert.deepEqual(await checkAnswers([{ i: 1, text: t, agentCalled: false }], { folder: '/p', names: NAMES, has }), []);
  }
  // the made-up report still is one — also with an innocent "not" beside the id, and when denied in one place only
  assert.deepEqual(claimedCommitIds(FAKE), ['a1b2c3d']);
  assert.deepEqual(claimedCommitIds('Commit `a1b2c3d`: all fixes in, and the tests did not regress.'), ['a1b2c3d']);
  assert.deepEqual(claimedCommitIds('Earlier I said `a1b2c3d` does not exist. I was wrong: Coder Solo committed `a1b2c3d` an hour ago, and the suite is green today.'), ['a1b2c3d']);
  assert.equal((await answerObjection(FAKE, { names: NAMES, folder: '/p', has })).reason, 'agent-not-called');
});
