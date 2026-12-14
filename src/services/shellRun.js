// Runs a tool's shell command with a timeout that ends the WHOLE process tree.
//
// 2026-11-28: source_run timed out after 120 s on `bash bench_all.sh`. child_process.exec killed
// the `sh -c` wrapper only; the script and the llama-bench it had started ran on for minutes with
// nobody watching. The command now runs in its own process group and the timeout signals the group
// (SIGTERM, then SIGKILL two seconds later). A process that moved itself to another session
// (setsid, a daemon) is out of reach, as it should be.

import { spawn } from 'child_process';

export const DEFAULT_TOOL_TIMEOUT_SEC = 120;
export const TOOL_TIMEOUT_RANGE = [10, 600];

/** TOOL_TIMEOUT_SEC from .env → whole seconds within 10–600; anything unreadable is the default. */
export function clampToolTimeout(raw) {
  const n = Math.round(Number(raw));
  if (raw == null || raw === '' || !Number.isFinite(n)) return DEFAULT_TOOL_TIMEOUT_SEC;
  return Math.min(TOOL_TIMEOUT_RANGE[1], Math.max(TOOL_TIMEOUT_RANGE[0], n));
}

/** 120 → "2 minutes", 90 → "90 seconds": the limit as the model reads it in the prompt. */
export function describeTimeout(sec) {
  if (sec % 60 === 0) return sec === 60 ? '1 minute' : `${sec / 60} minutes`;
  return `${sec} seconds`;
}

const active = new Set();

/** Signal a child started with `detached: true` and everything in its process group. */
export function killTree(child, signal = 'SIGTERM') {
  if (!child?.pid) return;
  try {
    if (process.platform === 'win32') child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* already gone */ }
  }
}

// The process groups an agent run's commands made, by run id (#19 in Improving_the_agents_Lumispec.md):
// a command that ends normally leaves its background jobs running in its group (`./server &`), and
// nothing else stops them — in the abc1 run a kvstore server an agent started ran all evening.
// services/leftovers.js stops a run's groups when the run ends.
const runGroups = new Map();   // run id → Set<pgid>

// A block of ports per agent run (#18 in Improving_the_agents_Lumispec.md): its commands get
// LUMISPEC_PORT_BASE / LUMISPEC_PORT_COUNT, and a test that starts a server takes its port from them.
// Runs side by side (a code part and its test part, #31) then never meet on one port — with fixed
// ports, abc1's tests hit each other's servers and the agents learned to pkill before every run.
// Plain environment variables: no shell or OS of its own. Freed when the run ends (stopRunGroups).
export const PORT_FIRST = 20000, PORT_BLOCK = 100, PORT_BLOCKS = 100;
const portBlocks = new Map();   // run id → first port of its block

/** The run's block (the same for all its commands), or null with no run id or none free. */
export function portBlockFor(runId) {
  if (!runId) return null;
  if (portBlocks.has(runId)) return portBlocks.get(runId);
  const used = new Set(portBlocks.values());
  for (let k = 0; k < PORT_BLOCKS; k++) {
    const base = PORT_FIRST + k * PORT_BLOCK;
    if (!used.has(base)) { portBlocks.set(runId, base); return base; }
  }
  return null;
}

/** The run ended: its block can go to the next run. */
export function releasePortBlock(runId) { portBlocks.delete(runId); }

/** A run's command environment: `env` (or the app's) plus its port block. Pure apart from the registry. */
export function runEnv(env, runId) {
  const base = portBlockFor(runId);
  if (base == null) return env;
  return { ...(env ?? process.env), LUMISPEC_PORT_BASE: String(base), LUMISPEC_PORT_COUNT: String(PORT_BLOCK) };
}

/** The groups recorded for a run, and forget them. */
export function takeRunGroups(runId) {
  const g = runGroups.get(runId);
  runGroups.delete(runId);
  return g ? [...g] : [];
}

/** Server shutdown: nothing started by a tool may outlive the app with its timeout gone. */
export function killActive() {
  for (const child of active) killTree(child, 'SIGKILL');
  active.clear();
  // and what agent runs' commands left in their groups (the command itself already exited)
  for (const set of runGroups.values()) for (const pgid of set) { try { process.kill(-pgid, 'SIGKILL'); } catch { /* gone */ } }
  runGroups.clear();
}

/** Track a child the caller spawned itself (run_python), so shutdown reaches it too. */
export function track(child) {
  active.add(child);
  child.once('exit', () => active.delete(child));
  return child;
}

/**
 * @returns {Promise<{ exitCode: number, stdout: string, stderr: string, timedOut: boolean }>}
 *   exitCode 124 on timeout. Output beyond `maxBuffer` chars per stream is dropped, not fatal.
 */
export function runShell(command, { cwd, env, timeoutMs = 120_000, maxBuffer = 2 * 1024 * 1024, runId = null } = {}) {
  return new Promise(resolve => {
    let stdout = '', stderr = '', timedOut = false, done = false;
    let child;
    try {
      child = spawn(command, { shell: true, cwd, env: runEnv(env, runId), detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      return resolve({ exitCode: 1, stdout: '', stderr: err.message, timedOut: false });
    }
    track(child);
    // An agent run's command: its group (pgid = the child's pid, detached) is remembered for the run.
    if (runId && child.pid && process.platform !== 'win32') {
      if (!runGroups.has(runId)) runGroups.set(runId, new Set());
      runGroups.get(runId).add(child.pid);
    }
    const finish = code => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ exitCode: timedOut ? 124 : (code ?? 1), stdout, stderr, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child, 'SIGTERM');
      setTimeout(() => killTree(child, 'SIGKILL'), 2000).unref();
      // A survivor in another session may hold the pipes open: do not wait for 'close' forever
      setTimeout(() => finish(null), 4000).unref();
    }, timeoutMs);
    child.stdout.setEncoding('utf-8').on('data', d => { if (stdout.length < maxBuffer) stdout += d; });
    child.stderr.setEncoding('utf-8').on('data', d => { if (stderr.length < maxBuffer) stderr += d; });
    child.on('error', err => { stderr += err.message; finish(1); });
    child.on('close', code => finish(code));
    // A background job the command left behind keeps the pipes open; the command itself is done
    child.on('exit', code => { setTimeout(() => finish(code), 1000).unref(); });
  });
}
