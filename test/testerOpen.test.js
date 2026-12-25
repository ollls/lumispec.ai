import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import express from 'express';
import { branchOf, rootOf, openCheck, ofProject, failingOf, hintOf, openNote, continueMessage, openSummary, projectIdSync, forUserOnly } from '../src/services/tester/open.js';
import { createStore } from '../src/services/tester/store.js';
import { createAgentRouter } from '../src/routes/agents.js';

const ledger = (rows) => ({ rows: rows.map(([id]) => ({ id, title: id, text: '' })), before: null, earlier: [],
  rounds: [{ outcomes: rows.map(([id, status, command]) => ({ row: id, status, command, output: '' })), files: {} }] });
const rec = (o) => ({ folder: '/p/a', owner: 'Coder Solo', project: 'abc', at: '2026-12-20T05:14:00.000Z', verdict: 'not-done', request: 'Build nc.', ledger: ledger([['R1', 'pass', 'sh t1'], ['R8', 'fail', 'sh t8']]), ...o });

test('rootOf: the first root commit, sorted, or empty', () => {
  assert.equal(rootOf('bbb\naaa\n'), 'aaa');
  assert.equal(rootOf(''), '');
});

test('openCheck: the newest check of the project, when NOT DONE and not dismissed', () => {
  const where = { folder: '/p/a', project: 'abc' };
  assert.equal(openCheck([rec()], where).owner, 'Coder Solo');
  // a later DONE of the same agent closes it
  assert.equal(openCheck([rec(), rec({ at: '2026-12-20T06:00:00.000Z', verdict: 'done' })], where), null);
  // a later DONE of another agent that ran its failures again closes it…
  const ranR8 = { ...ledger([['R1', 'pass', 'sh l1']]), earlier: [{ row: 'R8', command: 'sh t8', status: 'pass' }] };
  assert.equal(openCheck([rec(), rec({ owner: 'Lead', at: '2026-12-20T06:00:00.000Z', verdict: 'done', ledger: ranR8 })], where), null);
  // …one that never ran them does not (nc003: Lead's DONE, made before the rerun across agents)
  assert.equal(openCheck([rec(), rec({ owner: 'Lead', at: '2026-12-20T06:00:00.000Z', verdict: 'done' })], where).owner, 'Coder Solo');
  assert.equal(openCheck([rec({ dismissed: true })], where), null);
  // a moved folder: the project id still matches
  assert.ok(openCheck([rec()], { folder: '/elsewhere', project: 'abc' }));
  // another project
  assert.equal(openCheck([rec()], { folder: '/p/b', project: 'zzz' }), null);
  // records from before project ids: by folder
  assert.ok(ofProject(rec({ project: undefined }), { folder: '/p/a', project: 'abc' }));
  assert.equal(ofProject(rec({ project: undefined }), { folder: '/p/b', project: 'abc' }), false);
});

test('failingOf / openSummary / hint, note and message', () => {
  const r = rec({ branch: 'report/tester-coder-solo-1' });
  assert.deepEqual(failingOf(r), [{ req: 'R8', command: 'sh t8' }]);
  assert.equal(openSummary(r).failing.length, 1);
  const h = hintOf(r);
  assert.match(h, /R8: `sh t8` must exit 0/);
  assert.match(h, /Merge branch report\/tester-coder-solo-1 first/);
  assert.match(h, /## The original request[^\n]*\nBuild nc\./);
  assert.equal(hintOf({ ...r, hint: 'stored hint' }), 'stored hint');
  assert.match(continueMessage(r), /^Continue the open check in this project: call Coder Solo again with this hint as it is\.\n\n/);
  const n = openNote(r);
  assert.match(n, /^## Open check in this project\nCoder Solo's last check by the Tester is NOT DONE \(R8\); its tests are on branch report\/tester-coder-solo-1/);
  assert.equal(n, openNote(r), 'deterministic');
  assert.equal(openNote(null), '');
});

test('projectIdSync: the root commit of a repository, empty elsewhere', () => {
  const d = mkdtempSync(join(tmpdir(), 'open-id-'));
  assert.equal(projectIdSync(d), '');
  const g = (...a) => execFileSync('git', a, { cwd: d, encoding: 'utf-8' }).trim();
  g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't'); g('commit', '-q', '--allow-empty', '-m', 'a');
  const root = g('rev-parse', 'HEAD');
  g('commit', '-q', '--allow-empty', '-m', 'b');
  assert.equal(projectIdSync(d), root);
});

test('GET /open and POST /open/dismiss', async () => {
  const store = createStore(mkdtempSync(join(tmpdir(), 'open-store-')));
  store.save('/p/a', 'Coder Solo', rec());
  const app = express(); app.use(express.json());
  app.use('/a', createAgentRouter({ project: () => '/p/a', projectRoot: () => mkdtempSync(join(tmpdir(), 'open-ag-')), appRoot: mkdtempSync(join(tmpdir(), 'open-app-')), tools: () => [], models: () => [], testerStore: store, projectId: () => 'abc' }));
  const server = app.listen(0);
  try {
    const url = `http://127.0.0.1:${server.address().port}/a`;
    const o = (await (await fetch(`${url}/open`)).json()).open;
    assert.equal(o.owner, 'Coder Solo');
    assert.deepEqual(o.failing.map(f => f.req), ['R8']);
    assert.match(o.message, /call Coder Solo again/);
    const d = await fetch(`${url}/open/dismiss`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(d.status, 200);
    assert.equal((await (await fetch(`${url}/open`)).json()).open, null);
    assert.equal(store.load('/p/a', 'Coder Solo').dismissed, true, 'the record stays, marked');
    assert.equal((await fetch(`${url}/open/dismiss`, { method: 'POST' })).status, 404);
  } finally { server.close(); }
});

test('branchOf: the agent\'s newest report branch made no later than a check stored without one', () => {
  const bs = ['report/tester-coder-solo-20261220-044055', 'report/tester-coder-solo-20261220-051449', 'report/tester-coder-solo-20261220-060000', 'report/tester-lead-20261220-051000'];
  assert.equal(branchOf({ owner: 'Coder Solo', at: '2026-12-20T05:14:49.137Z' }, bs), 'report/tester-coder-solo-20261220-051449');
  assert.equal(branchOf({ owner: 'Coder Solo', at: '2026-12-20T04:00:00.000Z' }, bs), null);
  assert.equal(branchOf({ owner: 'Coder Solo', branch: 'kept', at: 'x' }, bs), 'kept');
});

test('an open check with nothing for an agent to fix: Continue and the note do not call the agent', () => {
  // 2026-12-24, tmp1: the one failing row was the Tester's bash-only command; Continue still said "call Coder Solo again".
  const l = ledger([['R1', 'pass', 'sh t1'], ['R6', 'fail', 'make test | tail; exit ${PIPESTATUS[0]}']]);
  l.rounds[0].outcomes[1].broken = true;
  const r = rec({ ledger: l, hint: 'NOT DONE — …\n\n## For the user\nEvery other check passed. R6 was not checked: …' });
  assert.equal(forUserOnly(r), true);
  assert.equal(forUserOnly(rec()), false);
  assert.equal(openSummary(r).forUser, true);
  assert.equal(openSummary(rec()).forUser, undefined);
  assert.match(continueMessage(r), /^The open check in this project has nothing for an agent to fix: do not call Coder Solo\. Tell me what it needs from me, from the hint below\.\n\nNOT DONE — /);
  assert.match(openNote(r), /NOT DONE \(R6\), with nothing for an agent to fix\. When the user asks to continue, or to finish or fix the open work, do not call Coder Solo: tell the user what the hint asks of them\./);
  assert.doesNotMatch(continueMessage(r) + openNote(r), /call Coder Solo (again )?with this hint/);
  // a real failure beside it: the agent is called as before
  const mixed = ledger([['R1', 'fail', 'sh t1'], ['R6', 'fail', 'x']]); mixed.rounds[0].outcomes[1].broken = true;
  assert.equal(forUserOnly(rec({ ledger: mixed })), false);
});
