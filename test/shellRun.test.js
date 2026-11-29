import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runShell, clampToolTimeout, describeTimeout } from '../src/services/shellRun.js';

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const posix = process.platform !== 'win32';

test('runShell returns output and exit code', async () => {
  const r = await runShell('echo out; echo err >&2; exit 3');
  assert.deepEqual(r, { exitCode: 3, stdout: 'out\n', stderr: 'err\n', timedOut: false });
});

test('the timeout ends the command and the processes it started', { skip: !posix }, async () => {
  // a script that starts a child and waits on it — the shape that outlived its timeout on 2026-11-28
  const r = await runShell('sh -c \'sleep 30 & echo "child=$!"; wait\'', { timeoutMs: 300 });
  assert.equal(r.timedOut, true);
  assert.equal(r.exitCode, 124);
  const pid = Number(/child=(\d+)/.exec(r.stdout)?.[1]);
  assert.ok(pid > 0, r.stdout);
  await new Promise(res => setTimeout(res, 300));
  assert.equal(alive(pid), false, `sleep ${pid} is still running`);
});

test('a background job left behind does not hold the result back', { skip: !posix }, async () => {
  const t0 = Date.now();
  const r = await runShell('sleep 5 & echo started');
  assert.equal(r.stdout, 'started\n');
  assert.equal(r.exitCode, 0);
  assert.ok(Date.now() - t0 < 3500, `took ${Date.now() - t0} ms`);
  // tidy up: the sleep is in the command's process group
});

test('TOOL_TIMEOUT_SEC: default, clamp, wording', () => {
  assert.equal(clampToolTimeout(undefined), 120);
  assert.equal(clampToolTimeout(''), 120);
  assert.equal(clampToolTimeout('abc'), 120);
  assert.equal(clampToolTimeout('300'), 300);
  assert.equal(clampToolTimeout('3'), 10);
  assert.equal(clampToolTimeout('99999'), 600);
  assert.equal(describeTimeout(120), '2 minutes');
  assert.equal(describeTimeout(60), '1 minute');
  assert.equal(describeTimeout(90), '90 seconds');
});
