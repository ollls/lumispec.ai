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
 * @param {{ pids?: number[], port?: number|string }} [server]  the running llama-server, when known
 * @returns {string|null}  the offending line (trimmed, ≤ 200 chars), or null
 */
export function stopsLlamaServer(text, { pids = [], port = null } = {}) {
  const lines = String(text || '').split('\n');
  const show = l => l.trim().slice(0, 200);
  const pidRes = pids.filter(Boolean).map(p => new RegExp(`(?:^|[^\\w.])${esc(p)}(?![\\w.])`));
  const portRe = port ? new RegExp(`(?:lsof|fuser|ss|netstat)\\b[^\\n]*\\b${esc(port)}\\b|\\b${esc(port)}/tcp\\b`) : null;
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

/** Files a command line names (`bash bench.sh`, `./run.sh`, `python3 tools/x.py`): up to 5, text only. */
export async function scriptsNamedIn(command, cwd) {
  const out = [];
  const seen = new Set();
  for (const raw of String(command || '').split(/[\s;|&()<>"'`=]+/)) {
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

/** The running server's pid and port, from what the Llama Dashboard already knows. Never throws. */
export async function llamaServerIdentity() {
  try {
    const [{ getDashboard }, { default: config }] = await Promise.all([import('./llamaDashboard.js'), import('../config.js')]);
    const dash = await getDashboard();
    let port = null;
    try { port = new URL(config.llama.baseUrl).port || null; } catch { /* malformed URL */ }
    return { pids: dash.process?.pid ? [dash.process.pid] : [], port };
  } catch {
    return { pids: [], port: null };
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
