// Processes an agent run left running, stopped when the run ends (#19 in Improving_the_agents_Lumispec.md).
//
// Why (2026-12-14, abc1 kvstore run): servers agents started (`./kvstore --port 19899 … &`) kept running
// after their runs ended — one all evening. Stale servers held the tests' fixed ports, tests failed
// or hung, and the agents learned to `pkill -9 -f kvstore` before every run (#7, now refused).
//
// Two ways, neither by name:
// - stopRunGroups(runId): the process groups the run's own commands made (shellRun records them).
//   Precise — only groups this app created — and a server lives across the run's commands, so
//   "start it, then curl it in the next command" works; it ends with the run.
// - stopWorktreeProcesses(dir): what still runs from a workspace (cwd or program inside it) when the
//   workspace closes — what left its group (setsid, nohup). Only ever a workspace's own folder,
//   never a project folder, where the user's own programs may run.
// SIGTERM first (a server with a write-ahead log gets to flush), SIGKILL after `graceMs`.
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { takeRunGroups, releasePortBlock } from './shellRun.js';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** Every process as { pid, pgid, name, cwd, exe }, from /proc (Linux); elsewhere []. */
export function listProcesses() {
  let ids = [];
  try { ids = readdirSync('/proc').filter(d => /^\d+$/.test(d)); } catch { return []; }
  const out = [];
  for (const id of ids) {
    try {
      const stat = readFileSync(`/proc/${id}/stat`, 'utf-8');
      const close = stat.lastIndexOf(')');
      const name = stat.slice(stat.indexOf('(') + 1, close);
      const pgid = Number(stat.slice(close + 2).split(' ')[2]);   // state ppid pgrp …
      let cwd = '', exe = '';
      try { cwd = readlinkSync(`/proc/${id}/cwd`); } catch { /* not ours to read */ }
      try { exe = readlinkSync(`/proc/${id}/exe`); } catch { /* not ours to read */ }
      out.push({ pid: Number(id), pgid, name, cwd, exe });
    } catch { /* gone meanwhile */ }
  }
  return out;
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const groupAlive = (pgid) => { try { process.kill(-pgid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** The processes running from `dir` (working folder or program inside it), never this app itself. Pure over the list. */
export function processesIn(dir, procs = listProcesses(), self = process.pid) {
  if (!dir) return [];
  const root = resolve(dir);
  const inside = (p) => !!p && (p === root || p.startsWith(root + '/'));
  return procs.filter(p => p.pid !== self && (inside(p.cwd) || inside(p.exe.replace(/ \(deleted\)$/, ''))));
}

/** "kvstore (pid 123)" for each, at most 10. Pure. */
export function describeStopped(procs) {
  const names = procs.slice(0, 10).map(p => `${p.name} (pid ${p.pid})`);
  return names.join(', ') + (procs.length > 10 ? ` and ${procs.length - 10} more` : '');
}

/** Stop the groups a run's commands made that are still alive. → the processes that were in them. */
export async function stopRunGroups(runId, { graceMs = 2000, procs = listProcesses } = {}) {
  const groups = takeRunGroups(runId).filter(groupAlive);
  if (!groups.length) { releasePortBlock(runId); return []; }
  const members = procs().filter(p => groups.includes(p.pgid));
  for (const g of groups) { try { process.kill(-g, 'SIGTERM'); } catch { /* gone */ } }
  for (let t = 0; t < graceMs && groups.some(groupAlive); t += 100) await sleep(100);
  for (const g of groups) if (groupAlive(g)) { try { process.kill(-g, 'SIGKILL'); } catch { /* gone */ } }
  releasePortBlock(runId);   // its servers are gone: the ports can go to the next run
  return members;
}

/** Stop what still runs from a workspace folder. → the processes stopped. */
export async function stopWorktreeProcesses(dir, { graceMs = 2000, procs = listProcesses } = {}) {
  const found = processesIn(dir, procs());
  if (!found.length) return [];
  for (const p of found) { try { process.kill(p.pid, 'SIGTERM'); } catch { /* gone */ } }
  for (let t = 0; t < graceMs && found.some(p => alive(p.pid)); t += 100) await sleep(100);
  for (const p of found) if (alive(p.pid)) { try { process.kill(p.pid, 'SIGKILL'); } catch { /* gone */ } }
  return found;
}
