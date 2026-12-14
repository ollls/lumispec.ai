// #19 (abc1, 2026-12-14): servers agents started kept running after their runs, one all evening.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { runShell, takeRunGroups } from '../src/services/shellRun.js';
import { processesIn, describeStopped, stopRunGroups, stopWorktreeProcesses, listProcesses } from '../src/services/leftovers.js';

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const linux = process.platform === 'linux';

test('processesIn: working folder or program inside the folder, never a sibling that starts the same, never this process', () => {
  const procs = [
    { pid: 1, name: 'kvstore', cwd: '/w/abc1-tester-1', exe: '/w/abc1-tester-1/kvstore' },
    { pid: 2, name: 'kvstore', cwd: '/tmp/kvtest', exe: '/w/abc1-tester-1/kvstore (deleted)' },
    { pid: 3, name: 'sh', cwd: '/w/abc1-tester-1/tests', exe: '/bin/sh' },
    { pid: 4, name: 'kvstore', cwd: '/w/abc1-tester-10', exe: '/w/abc1-tester-10/kvstore' },
    { pid: 5, name: 'node', cwd: '/w/lumispec', exe: '/usr/bin/node' },
    { pid: 99, name: 'node', cwd: '/w/abc1-tester-1', exe: '/usr/bin/node' },
  ];
  assert.deepEqual(processesIn('/w/abc1-tester-1', procs, 99).map(p => p.pid), [1, 2, 3]);
  assert.deepEqual(processesIn('', procs, 99), []);
  assert.equal(describeStopped(procs.slice(0, 2)), 'kvstore (pid 1), kvstore (pid 2)');
  assert.match(describeStopped(Array.from({ length: 12 }, (_, i) => ({ name: 'x', pid: i }))), /and 2 more$/);
});

test('a run\'s commands: what they leave running in their groups is stopped with the run; another run\'s is not', { skip: !linux }, async () => {
  // Unique durations, so the test finds (and cleans up) only its own sleeps.
  const tag = String(Date.now() % 100000);
  const mineArg = `3${tag}.1`, otherArg = `3${tag}.2`, chatArg = `3${tag}.3`;
  const byArg = (arg) => readdirSync('/proc').filter(d => /^\d+$/.test(d)).filter(d => { try { return readFileSync(`/proc/${d}/cmdline`, 'utf-8').split('\0').join(' ').trim() === `sleep ${arg}`; } catch { return false; } }).map(Number);
  const started = await runShell(`sleep ${mineArg} >/dev/null 2>&1 & echo started`, { runId: 'run-A', timeoutMs: 10000 });
  assert.match(started.stdout, /started/, 'the command returns while its background job runs');
  await runShell(`sleep ${otherArg} >/dev/null 2>&1 &`, { runId: 'run-B', timeoutMs: 10000 });
  await runShell('echo no background', { runId: 'run-A', timeoutMs: 10000 });   // a finished group: skipped
  await runShell(`sleep ${chatArg} >/dev/null 2>&1 &`, { timeoutMs: 10000 });   // no run id: the chat's command, not tracked
  const [mine] = byArg(mineArg), [other] = byArg(otherArg), [chat] = byArg(chatArg);
  assert.ok(mine && other && chat, 'all three run after their commands ended');
  try {
    const stopped = await stopRunGroups('run-A', { graceMs: 1000 });
    assert.deepEqual(stopped.map(p => [p.name, p.pid]), [['sleep', mine]]);
    assert.ok(!alive(mine), 'run A\'s is stopped');
    assert.ok(alive(other) && alive(chat), 'run B\'s and the chat\'s still run');
    assert.deepEqual(await stopRunGroups('run-A'), [], 'forgotten once stopped');
    assert.deepEqual((await stopRunGroups('run-B', { graceMs: 1000 })).map(p => p.pid), [other]);
    assert.deepEqual(takeRunGroups('run-B'), []);
  } finally {
    for (const pid of [mine, other, chat]) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  }
});

test('a workspace folder: what still runs from it is stopped (a process that left its group too); a process elsewhere is not', { skip: !linux }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'leftovers-ws-'));
  const other = mkdtempSync(join(tmpdir(), 'leftovers-other-'));
  try {
    const inside = spawn('setsid', ['sleep', '304'], { cwd: dir, detached: true, stdio: 'ignore' }); inside.unref();
    const outside = spawn('sleep', ['305'], { cwd: other, detached: true, stdio: 'ignore' }); outside.unref();
    await new Promise(r => setTimeout(r, 300));
    const stopped = await stopWorktreeProcesses(dir, { graceMs: 1000 });
    assert.ok(stopped.some(p => p.name === 'sleep'), 'the one in the workspace');
    await new Promise(r => setTimeout(r, 100));
    assert.equal(processesIn(dir).length, 0);
    assert.ok(alive(outside.pid), 'the one elsewhere still runs');
    process.kill(outside.pid, 'SIGKILL');
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(other, { recursive: true, force: true }); }
});

// #18: a block of ports per agent run, in its commands' environment.
test('port blocks: one per run, the same for all its commands, different between runs, freed at the end', async () => {
  const { portBlockFor, releasePortBlock, runEnv, runShell, PORT_FIRST, PORT_BLOCK } = await import('../src/services/shellRun.js');
  const a = portBlockFor('run-port-a'), b = portBlockFor('run-port-b');
  assert.ok(a >= PORT_FIRST && b >= PORT_FIRST);
  assert.notEqual(a, b, 'two runs side by side never share a block');
  assert.equal(Math.abs(a - b) % PORT_BLOCK, 0);
  assert.equal(portBlockFor('run-port-a'), a, 'the same run keeps its block');
  assert.equal(portBlockFor(null), null, 'not an agent run: no block');
  assert.equal(runEnv(undefined, null), undefined, 'and its environment is untouched');
  const out = await runShell('echo "$LUMISPEC_PORT_BASE $LUMISPEC_PORT_COUNT"', { runId: 'run-port-a' });
  assert.equal(out.stdout.trim(), `${a} ${PORT_BLOCK}`, 'its commands see the block');
  assert.equal((await runShell('echo "[$LUMISPEC_PORT_BASE]"', {})).stdout.trim(), '[]', 'other commands do not');
  const { stopRunGroups } = await import('../src/services/leftovers.js');
  await stopRunGroups('run-port-a');
  assert.ok(!(await stopRunGroups('run-port-b')).length);
  const c = portBlockFor('run-port-c');
  assert.ok(c === a || c === b || c === Math.min(a, b), 'a finished run\'s block is given out again');
  releasePortBlock('run-port-c');
});
