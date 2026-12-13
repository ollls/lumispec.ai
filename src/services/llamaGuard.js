// Commands that would stop the llama-server this app is talking to.
//
// 2026-11-28: asked for tokens-per-second figures of the models on disk, the model wrote a script
// that began with `pkill -f llama-server` (to free the GPU for llama-bench) and ran it under
// Autorun. The server was the model itself: the next round had nothing to answer with and the turn
// ended in "fetch failed". The tools now recognise such a command — in the command line, in a
// script file it names, or in run_python code — and ask the user first, Autorun or not.
//
// This is recognition by text, not a sandbox: an indirect enough command gets past it. A false
// positive costs one approval prompt.

import { readFile, stat } from 'fs/promises';
import { resolve } from 'path';

const KILL = /(?:^|[^\w.-])(?:pkill|killall|kill|taskkill)(?![\w-])|\bfuser\s+-\w*k|\bsystemctl\s+(?:--user\s+)?(?:stop|restart|kill)\b|\bservice\s+\S+\s+(?:stop|restart)\b|\bos\.kill(?:pg)?\s*\(|\.(?:terminate|kill|send_signal)\s*\(/;
const TARGET = /llama/i;
const FINDS_PID = /\b(?:pgrep|pidof)\b|\bps\b[^\n]*\bgrep\b|\bprocess_iter\b/;

const esc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * @param {string} text  a command line, a shell script or Python source
 * @param {{ pids?: number[], port?: number|string, ports?: (number|string)[] }} [server]  the
 *   running llama-servers, when known (llamaServerIdentity(); `port` for one)
 * @returns {string|null}  the offending line (trimmed, ≤ 200 chars), or null
 */
export function stopsLlamaServer(text, { pids = [], port = null, ports = [] } = {}) {
  const lines = String(text || '').split('\n');
  const show = l => l.trim().slice(0, 200);
  const pidRes = pids.filter(Boolean).map(p => new RegExp(`(?:^|[^\\w.])${esc(p)}(?![\\w.])`));
  const portList = [...new Set([port, ...ports].filter(Boolean).map(String))];
  const portRe = portList.length ? new RegExp(`(?:lsof|fuser|ss|netstat)\\b[^\\n]*\\b(?:${portList.map(esc).join('|')})\\b|\\b(?:${portList.map(esc).join('|')})/tcp\\b`) : null;
  let pidLookup = null;
  let firstKill = null;
  for (const line of lines) {
    if (/^\s*#/.test(line)) continue;
    const kills = KILL.test(line);
    if (kills && !firstKill) firstKill = line;
    if (kills && TARGET.test(line)) return show(line);
    if (kills && pidRes.some(re => re.test(line))) return show(line);
    if (kills && portRe?.test(line)) return show(line);
    if (FINDS_PID.test(line) && TARGET.test(line) && !pidLookup) pidLookup = line;
  }
  // PID=$(pgrep -f llama-server) on one line, kill "$PID" on another
  if (pidLookup && firstKill) return `${show(pidLookup)} … ${show(firstKill)}`;
  return null;
}

const MAX_SCRIPT_BYTES = 256 * 1024;

// Words that run the file after them (flags in between allowed): interpreters, and the wrappers that
// start one (`sudo`, `time`, `env X=1`…). Package managers are left out: `npm test` runs what
// package.json names, not package.json.
const RUNNERS = new Set(['node', 'nodejs', 'deno', 'bun', 'tsx', 'ts-node', 'python', 'python3', 'python2', 'pypy', 'pypy3',
  'bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'source', '.', 'perl', 'ruby', 'php', 'Rscript', 'osascript', 'pwsh']);
const WRAPPERS = new Set(['sudo', 'time', 'nohup', 'nice', 'env', 'exec', 'timeout', 'xargs', 'watch', 'stdbuf', 'command']);
const isRunner = (w) => RUNNERS.has(w) || /^python\d(\.\d+)?$/.test(w) || /\/(node|python\d?(\.\d+)?|bash|sh)$/.test(w);

/**
 * The words of a command line that name a file it RUNS: after an interpreter (`node x.js`,
 * `python3 -u tools/x.py`, `bash run.sh`, `source env.sh`), as the command itself (`./run.sh`,
 * `bin/tool`), or — when something is piped into an interpreter (`cat x.sh | bash`) — every file
 * it names. A file only read (`cat package.json`, `grep pkill notes.md`) is not one. Pure.
 *
 * 2026-12-10: two agents' first command `ls -la; git log …; cat package.json` asked for mailbox
 * approval — package.json lists `imapflow` — and with no one at the page each waited 2 minutes.
 */
export function executedFiles(command) {
  const text = String(command || '');
  const words = (seg) => seg.split(/[\s"'`()<>]+/).filter(Boolean);
  if (/\|\s*(?:sudo\s+)?([\w./-]+)/.test(text) && [...text.matchAll(/\|\s*(?:sudo\s+)?([\w./-]+)/g)].some(m => isRunner(m[1]))) {
    return words(text.replace(/[;|&=]+/g, ' ')).filter(w => !w.startsWith('-'));   // piped into an interpreter: anything may run
  }
  const out = [];
  for (const seg of text.split(/;|&&|\|\||\||&|\n|\$\(|`/)) {
    const ws = words(seg);
    let i = 0;
    while (i < ws.length && (WRAPPERS.has(ws[i]) || /^\w+=/.test(ws[i]) || (i > 0 && /^(-\S*|\d+(\.\d+)?[smhd]?)$/.test(ws[i])))) i++;   // flags and numbers of a wrapper: timeout 60, nice -n 5
    if (i >= ws.length) continue;
    if (isRunner(ws[i])) {
      // The first word after the interpreter's own flags; `-c` / `-e` code is in the command itself.
      let j = i + 1;
      while (j < ws.length && ws[j].startsWith('-')) { if (/^-(c|e|m)$/.test(ws[j])) { j = ws.length; break; } j++; }
      if (j < ws.length) out.push(ws[j]);
    } else if (ws[i].includes('/')) {
      out.push(ws[i]);                                                                  // ./run.sh, bin/tool
    }
  }
  return out;
}

/** Files a command line runs (`bash bench.sh`, `./run.sh`, `python3 tools/x.py`): up to 5, text only. */
export async function scriptsNamedIn(command, cwd) {
  const out = [];
  const seen = new Set();
  for (const raw of executedFiles(command)) {
    if (!raw || raw.startsWith('-') || raw.length > 400 || out.length >= 5) continue;
    const token = raw.startsWith('~/') ? raw.replace('~', process.env.HOME || '~') : raw;
    const full = resolve(cwd || '.', token);
    if (seen.has(full)) continue;
    seen.add(full);
    try {
      const st = await stat(full);
      if (!st.isFile() || st.size > MAX_SCRIPT_BYTES) continue;
      const text = await readFile(full, 'utf-8');
      if (text.includes('\u0000')) continue;
      out.push({ path: full, text });
    } catch { /* not a file */ }
  }
  return out;
}

/**
 * Every llama-server the app may be running on: the pids of all llama-server processes on this
 * machine, and the ports of every llama-server in Models plus those the processes listen on. Not
 * only the watched one (2026-12-13, Models): an agent may run on a second server while the chat
 * is on the first. Never throws.
 */
export async function llamaServerIdentity() {
  try {
    const [{ llamaServerProcesses }, { llamaServers }] = await Promise.all([import('./llamaDashboard.js'), import('./models/current.js')]);
    const procs = await llamaServerProcesses();
    const ports = new Set(procs.map(p => p.port));
    for (const m of llamaServers()) {
      try { const u = new URL(m.url); ports.add(u.port || (u.protocol === 'https:' ? '443' : '80')); } catch { /* not an address */ }
    }
    return { pids: procs.map(p => p.pid), ports: [...ports] };
  } catch {
    return { pids: [], ports: [] };
  }
}

/**
 * @returns {Promise<null | { line: string, file: string|null }>}  what in the command (or a script
 *   it names) would stop llama-server
 */
export async function findLlamaStop(command, { cwd = null, server = null, scripts = true } = {}) {
  const id = server || await llamaServerIdentity();
  const direct = stopsLlamaServer(command, id);
  if (direct) return { line: direct, file: null };
  if (!scripts) return null;
  for (const { path, text } of await scriptsNamedIn(command, cwd)) {
    const line = stopsLlamaServer(text, id);
    if (line) return { line, file: path };
  }
  return null;
}

export function llamaStopWarning(found) {
  return '⚠ This would STOP llama-server — the model this app is running on. The current answer cannot be finished after that, '
    + 'and the server stays down unless the command itself brings it back.\n'
    + `Found${found.file ? ` in ${found.file}` : ''}: ${found.line}`;
}

export const LLAMA_STOP_DENIED = 'The user did not approve stopping llama-server. Do not stop, kill or restart it from a tool — '
  + 'you are running on it. Give the user the script and ask them to run it, then read its output in a later turn.';
