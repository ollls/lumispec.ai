import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { runChecks, exitReason, checkOutput, batchQuestion } from '../src/services/tester/runChecks.js';
import { agentCommandCheck } from '../src/services/agentCommandGuard.js';

const dir = () => mkdtempSync(join(tmpdir(), 'tester-checks-'));
const AUTO = { agent: 'Tester', autorun: true };
const noStop = async () => null;
// The real guard, without the llama-server / mailbox lookups (they read the machine's processes).
const guard = (cmd, o) => agentCommandCheck(cmd, { ...o, findStop: noStop, findMailbox: noStop });

test('runChecks: exit 0 passes, anything else fails; 127 says why', async () => {
  const folder = dir();
  const out = await runChecks([
    { row: 'R1', command: 'echo ok' },
    { row: 'R2', command: 'echo wrong >&2; exit 3' },
    { row: 'R3', command: 'no_such_command_xyz' },
  ], { folder, context: AUTO, guard });
  assert.deepEqual(out.map(o => o.status), ['pass', 'fail', 'fail']);
  assert.equal(out[0].output, 'ok');
  assert.equal(out[1].exitCode, 3);
  assert.equal(out[1].output, 'wrong', 'stderr is kept for the hint');
  assert.equal(out[1].why, undefined, 'a plain failure needs no reason: its output says it');
  assert.equal(out[2].exitCode, 127);
  assert.equal(out[2].why, 'command not found (exit 127)');
});

test('runChecks: a failure that passes when run again is flaky, not a pass', async () => {
  const folder = dir();
  const [o] = await runChecks([{ row: 'R1', command: 'if [ -f once ]; then exit 0; fi; touch once; exit 1' }], { folder, context: AUTO, guard });
  assert.equal(o.status, 'flaky');
});

test('runChecks: a check that fails twice keeps the second failure', async () => {
  const folder = dir();
  const [o] = await runChecks([{ row: 'R1', command: 'echo run >> n; echo "run $(wc -l < n)"; exit 1' }], { folder, context: AUTO, guard });
  assert.equal(o.status, 'fail');
  assert.equal(o.output, 'run 2');
});

test('runChecks: a check over the time limit fails, is stopped, and is not run again', async () => {
  const folder = dir();
  const t0 = Date.now();
  const [o] = await runChecks([{ row: 'R1', command: 'echo x >> runs; sleep 30' }], { folder, context: AUTO, guard, timeLimitSec: 1 });
  assert.equal(o.status, 'fail');
  assert.equal(o.timedOut, true);
  assert.equal(o.why, 'timed out after 1 s');
  assert.equal(readFileSync(join(folder, 'runs'), 'utf-8'), 'x\n', 'run once');
  assert.ok(Date.now() - t0 < 15000, 'the sleep was stopped');
});

test('runChecks: without Autorun the ordinary checks are approved once, together', async () => {
  const folder = dir();
  const asked = [];
  const context = { agent: 'Tester', autorun: false, confirmFn: async (q) => { asked.push(q); return true; } };
  const out = await runChecks([{ row: 'R1', command: 'true' }, { row: 'R2', command: 'false' }], { folder, context, guard });
  assert.equal(asked.length, 1);
  assert.match(asked[0], /^Tester will run these 2 commands in .*:\n1\. true\n2\. false$/);
  assert.deepEqual(out.map(o => o.status), ['pass', 'fail']);
});

test('runChecks: a batch the user refuses runs nothing', async () => {
  const folder = dir();
  const context = { agent: 'Tester', autorun: false, confirmFn: async () => false };
  const out = await runChecks([{ row: 'R1', command: 'touch ran' }], { folder, context, guard });
  assert.equal(out[0].status, 'denied');
  assert.ok(!existsSync(join(folder, 'ran')));
});

test('runChecks: the guard\'s refusals are never run', async () => {
  const folder = dir();
  const out = await runChecks([{ row: 'R1', command: 'touch ran; pkill -f test' }, { row: 'R2', command: 'true' }], { folder, context: AUTO, guard });
  assert.equal(out[0].status, 'blocked');
  assert.match(out[0].why, /^Blocked: agent "Tester" cannot stop processes by name/);
  assert.ok(!existsSync(join(folder, 'ran')));
  assert.equal(out[1].status, 'pass', 'the others still run');
});

test('runChecks: a check that always asks is asked even with Autorun, and a no is respected', async () => {
  const folder = dir();
  const asked = [];
  const fake = async (cmd) => (cmd.includes('llama') ? { ask: 'stop llama?', denied: 'not approved' } : { ok: true });
  const context = { agent: 'Tester', autorun: true, confirmFn: async (q) => { asked.push(q); return false; } };
  const out = await runChecks([{ row: 'R1', command: 'touch ran-llama' }, { row: 'R2', command: 'true' }], { folder, context, guard: fake });
  assert.deepEqual(asked, ['stop llama?'], 'only the always-ask one; Autorun covers the rest');
  assert.equal(out[0].status, 'denied');
  assert.equal(out[0].why, 'not approved');
  assert.ok(!existsSync(join(folder, 'ran-llama')));
  assert.equal(out[1].status, 'pass');
});

test('runChecks: no way to ask means not run', async () => {
  const folder = dir();
  const out = await runChecks([{ row: 'R1', command: 'touch ran' }], { folder, context: { agent: 'Tester', autorun: false }, guard });
  assert.equal(out[0].status, 'denied');
  assert.ok(!existsSync(join(folder, 'ran')));
});

test('exitReason, checkOutput, batchQuestion', () => {
  assert.equal(exitReason({ exitCode: 124, timedOut: true }, 60), 'timed out after 60 s');
  assert.equal(exitReason({ exitCode: 126 }), 'not executable (exit 126)');
  assert.equal(exitReason({ exitCode: 1 }), null);
  assert.equal(checkOutput('a\n', 'b\n'), 'a\nb');
  assert.equal(checkOutput('', ''), '');
  assert.ok(checkOutput('x'.repeat(10000), '').length <= 2000);
  assert.equal(batchQuestion([{ command: 'make test' }], '/p'), 'Tester will run this command in /p, each with a time limit, to check the work:\n1. make test');
});

test('agentCommandCheck: an agent\'s refusals, in source_run\'s order', async () => {
  const o = { folder: '/home/u/proj', findStop: noStop, findMailbox: noStop };
  assert.match((await agentCommandCheck('rm -rf .lumispec/agents', { ...o, context: { agent: 'Coder' } })).blocked, /cannot change \.lumispec/);
  assert.match((await agentCommandCheck('git checkout -b x', { ...o, context: { agent: 'Coder' } })).blocked, /^Blocked: agent "Coder" cannot create or switch branches/);
  assert.match((await agentCommandCheck('cd /etc && ls', { ...o, context: { agent: 'Coder' } })).blocked, /leaves it/);
  assert.match((await agentCommandCheck('killall node', { ...o, context: { agent: 'Coder' } })).blocked, /by name/);
  assert.deepEqual(await agentCommandCheck('git checkout -b x', { ...o, context: {} }), { ok: true }, 'the chat\'s own command: no agent refusals');
  assert.deepEqual(await agentCommandCheck('make test', { ...o, context: { agent: 'Coder' } }), { ok: true });
});

test('agentCommandCheck: stopping llama-server and the mailbox always ask', async () => {
  const stop = async () => ({ line: 'pkill llama-server', file: null });
  const mail = async () => ({ line: 'imaplib.IMAP4_SSL', file: 'x.py' });
  const s = await agentCommandCheck('./restart.sh', { folder: '/p', context: {}, findStop: stop, findMailbox: noStop });
  assert.match(s.ask, /STOP llama-server[\s\S]*Run in \/p:\n\.\/restart\.sh$/);
  assert.match(s.denied, /did not approve stopping llama-server/);
  const m = await agentCommandCheck('python3 x.py', { folder: '/p', context: {}, findStop: noStop, findMailbox: mail });
  assert.match(m.ask, /MAILBOX[\s\S]*Found in x\.py/);
});

test('agentCommandCheck: a pip install that would reach the system Python is refused with the right command', async () => {
  const pyEnv = { venvPath: '/v', hasPip: false, bin: '/v/bin/python', kind: 'uv', install: (p) => `uv pip install ${p}` };
  const r = await agentCommandCheck('pip install requests', { folder: '/p', context: {}, pyEnv, findStop: noStop, findMailbox: noStop });
  assert.match(r.blocked, /would use the system pip/);
  assert.equal(r.suggestion, 'uv pip install requests');
});

test('runChecks: commands already approved this run are not asked again; the always-ask ones still are', async () => {
  const folder = dir();
  const asked = [];
  const context = { agent: 'Tester', autorun: false, confirmFn: async (q) => { asked.push(q); return true; } };
  const fake = async (cmd) => (cmd.includes('llama') ? { ask: 'stop llama?', denied: 'no' } : { ok: true });
  const out = await runChecks([{ row: 'R1', command: 'true' }, { row: 'R2', command: 'echo llama' }, { row: 'R3', command: 'echo new' }],
    { folder, context, guard: fake, preApproved: new Set(['true', 'echo llama']) });
  assert.deepEqual(asked.map(q => q.split('\n')[0]), ['stop llama?', 'Tester will run this command in ' + folder + ', each with a time limit, to check the work:']);
  assert.match(asked[1], /1\. echo new$/);
  assert.deepEqual(out.map(o => o.status), ['pass', 'pass', 'pass']);
});
