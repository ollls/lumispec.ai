/**
 * What an agent may not run, and what must always ask — shared by `source_run` (plugin-source.js)
 * and the Tester's checks (services/tester/runChecks.js), so a command the Tester runs by itself
 * meets the same rules as one an agent runs through its tool (CLAUDE.md: Autorun never bypasses
 * stopping llama-server or reaching the mailbox). Moved here from plugin-source.js 2026-12-18; that
 * file re-exports the checks. Text recognition, not a sandbox.
 */
import { resolve } from 'path';
import { tmpdir, homedir } from 'os';
import { pipRedirect } from './pythonEnv.js';
import { findLlamaStop, llamaStopWarning, LLAMA_STOP_DENIED } from './llamaGuard.js';
import { findMailboxAccess, mailboxWarning, MAILBOX_DENIED } from './mailGuard.js';

/**
 * The `git worktree` subcommand in a source_git command (add, remove, list…), or null. Reads past
 * git's own leading options (`-c x=y`, `-C dir`…), so `-C . worktree add` is still seen. Pure.
 */
export function worktreeCommand(cmd) {
  const parts = String(cmd || '').trim().split(/\s+/);
  let i = 0;
  while (i < parts.length && parts[i].startsWith('-')) i += /^(-C|-c|--git-dir|--work-tree|--namespace)$/.test(parts[i]) ? 2 : 1;
  if (parts[i] !== 'worktree') return null;
  return parts[i + 1] && !parts[i + 1].startsWith('-') ? parts[i + 1] : 'list';
}

/** Git options that point a command at another folder or repository. Pure. */
export function escapesFolder(cmd) {
  return /(^|\s)(-C(\s|$)|--git-dir(=|\s|$)|--work-tree(=|\s|$))/.test(String(cmd || ''));
}

/**
 * What an agent may not do with git, in source_git or in a shell command (source_run): change the
 * worktree layout, point git at another folder, make a repository, or create / switch branches —
 * its folder and branch are set up by the app, and its work must land on that branch for the user
 * to merge. Seen 2026-12-10: two coders, each in its worktree, ran `git checkout -b wordcount`
 * through source_run and committed there, leaving agent/<id> empty. Text recognition over each
 * `git …` in the command, not a sandbox. → the reason (to follow the agent's name), or null. Pure.
 */
export function agentGitProblem(command) {
  for (const m of String(command || '').matchAll(/(?:^|[\s;&|(`])git\s+([^;&|\n`)]*)/g)) {
    const rest = m[1].trim();
    if (escapesFolder(rest)) return 'runs git only in its own folder; -C, --git-dir and --work-tree are not allowed.';
    const wt = worktreeCommand(rest);
    if (wt && wt !== 'list') return `cannot ${wt} worktrees: they are set up in the Agents panel. Work inside yours.`;
    const sub = rest.split(/\s+/).filter(p => !p.startsWith('-'))[0];
    if (sub === 'init') return 'cannot make a repository: its folder is already one.';
    if (sub === 'switch' || (sub === 'checkout' && /(^|\s)-[bB](\s|$)/.test(rest)) || (sub === 'branch' && /(^|\s)-[mMcC](\s|$)/.test(rest))) {
      return 'cannot create or switch branches: commit on the branch its folder is on, which is where the user merges from.';
    }
  }
  return null;
}

/**
 * A kill in an agent's shell command that picks its targets by name, pattern or port instead of by a
 * PID it started: `killall`, `pkill`, `kill $(pgrep|pidof|ps|lsof|fuser …)`, `… | xargs kill`,
 * `fuser -k`, `kill … -1`. → the reason, or null. Allowed: `kill <pid>` / `$PID` / `$!` / `%job`, and
 * `pkill -f` / `pgrep -f` with an absolute path inside its own folder. Text recognition, like
 * agentGitProblem — not a sandbox. Why (2026-12-14, abc1 run, #7 in docs/dev/AGENTS_IMPROVING.md):
 * Tester and Coders ran `pkill -f test`, `pkill -9 -f test`, `kill $(pgrep -f test)` and
 * `pkill -9 -f kvstore` — any process with "test" or "kvstore" in its command line, which could be
 * the dev server, llama-server, the user's own programs or another agent's server in its worktree.
 */
export function agentKillProblem(command, folder) {
  const cmd = String(command || '');
  const root = folder ? resolve(folder) : null;
  const ownPath = (args) => {
    if (!root || !/(^|\s)-\w*f\b/.test(args)) return false;              // only a full-command-line match (-f) on a path
    const words = args.trim().split(/\s+/).filter(w => !w.startsWith('-'));
    const pat = (words.at(-1) || '').replace(/^["']|["']$/g, '');
    return pat.startsWith('/') && (pat === root || pat.startsWith(root + '/'));
  };
  const B = String.raw`(?:^|[\s;&|(\x60"'])`;   // a quote too: os.system("pkill …"), ['pkill', …]
  // A match inside a command that only searches or prints text (grep -n pkill tests/*.c, a commit
  // message, sed deleting the line) is not a kill: the first word of its segment decides.
  const TEXT_ONLY = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'git', 'echo', 'printf', 'sed', 'cat', 'head', 'tail', 'less', 'wc']);
  // `at` is where the match starts — at the boundary before the word (a newline, a space): it is
  // included, so the segment is the kill's own line, not the one before it (echo "…"\nkill %1).
  const textOnly = (at) => {
    const seg = cmd.slice(0, at + 1).split(/;|&&|\|\||\||\n/).at(-1);
    return TEXT_ONLY.has((seg.trim().split(/\s+/)[0] || '').replace(/^.*\//, ''));
  };
  const hit = (re) => [...cmd.matchAll(re)].find(m => !textOnly(m.index));
  let m;
  if (hit(new RegExp(`${B}killall(?=[\\s'"]|$)`, 'g'))) return why('killall');
  for (m of cmd.matchAll(new RegExp(`${B}pkill(?=[\\s'"]|$)([^;&|\\n\\x60)]*)`, 'g'))) if (!textOnly(m.index) && !ownPath(m[1])) return why(`pkill${m[1].trimEnd()}`);
  for (m of cmd.matchAll(new RegExp(`${B}kill\\b[^;&|\\n]*?(?:\\$\\(|\\x60)\\s*(pgrep|pidof|ps|lsof|fuser)\\b([^)\\x60]*)`, 'g'))) {
    if (!textOnly(m.index) && !(m[1] === 'pgrep' && ownPath(m[2]))) return why(`kill $(${m[1]}${m[2].trimEnd()})`);
  }
  if (hit(/\bxargs\b[^;&\n]*?\bkill\b/g)) return why('… | xargs kill');
  // PIDs looked up by name and killed through a variable or a loop: PIDS=$(pgrep -f test); kill $PIDS,
  // for p in $(pgrep -f test); do kill $p; done. Allowed when each one's working folder is checked
  // (/proc/$p/cwd, the leftovers idiom below) or the lookup names a path inside its own folder.
  const lookup = [...cmd.matchAll(new RegExp(`(?:\\$\\(|\\x60)\\s*(pgrep|pidof|lsof|fuser)\\b([^)\\x60]*)`, 'g'))].find(x => !textOnly(x.index) && !(x[1] === 'pgrep' && ownPath(x[2])));
  if (lookup && hit(new RegExp(`${B}kill\\s`, 'g')) && !/\/proc\/\$\{?\w+\}?\/cwd/.test(cmd)) return why(`$(${lookup[1]}${lookup[2].trimEnd()}) … kill`);
  if (hit(new RegExp(`${B}fuser\\b[^;&|\\n]*\\s-\\w*k`, 'g'))) return why('fuser -k');
  if (hit(new RegExp(`${B}kill\\s+(?:-\\S+\\s+)+-1(?=$|[\\s;&|)\\x60])`, 'g'))) return why('kill -1');
  // A job number (kill %1, kill -9 %%): commands run without job control, where the shell may not
  // know its jobs (dash: "No such process", hidden by 2>/dev/null) — the server keeps running and a
  // following `wait` hangs to the time limit. 7 of the 15 agent commands that hit the 120s limit in
  // the abc1/runb01 logs did that (2026-12-14). Refused with the PID way, whatever the shell.
  const job = hit(new RegExp(`${B}kill\\s+(?:-\\S+\\s+)*%[\\w%+-]*`, 'g'));
  if (job) {
    return `cannot stop a job by its number ("${job[0].trim()}"): commands here run without job control, so it may stop nothing — the program keeps running and a following "wait" hangs until the time limit. `
      + 'Keep its PID instead: start it with "./prog … >/dev/null 2>&1 & PID=$!" and end the same command with "kill $PID; wait $PID".';
  }
  return null;

  function why(what) {
    return `cannot stop processes by name, pattern or port ("${what}"): that can stop processes that are not its own — another agent's server, the app, llama-server. `
      + 'Stop what you start by its PID: start it with "./prog … >/dev/null 2>&1 & PID=$!" and end the same command with "kill $PID". '
      + 'To stop your own leftovers from an earlier command: for p in $(pgrep -f <name>); do [ "$(readlink /proc/$p/cwd)" = "$PWD" ] && kill $p; done';
  }
}


/**
 * A `cd` in an agent's shell command that leaves its folder: an absolute (or ~) path outside it,
 * other than a temporary folder (Tester tries the program on samples under /tmp). → the reason, or
 * null. Text recognition, like agentGitProblem — not a sandbox. Why (2026-12-12, mdcheck run 15):
 * Lead's brief said "Project: /home/ols/mdcheck"; a Coder working in its copy ran
 * `cd /home/ols/mdcheck && npm test` five times, tested the real project instead of its own work,
 * and ran out of rounds. Pure apart from os.tmpdir().
 */
export function agentCdProblem(command, folder) {
  if (!folder) return null;
  const root = resolve(folder);
  const temps = [resolve(tmpdir()), '/tmp', '/var/tmp'];
  const inside = (p, d) => p === d || p.startsWith(d.endsWith('/') ? d : d + '/');
  for (const m of String(command || '').matchAll(/(?:^|[\s;&|(`])(?:cd|pushd)\s+(["']?)([^\s;&|)`"']+)\1/g)) {
    let target = m[2];
    if (target.startsWith('~')) target = homedir() + target.slice(1);
    if (target.startsWith('$')) continue;           // a variable: cannot tell
    const abs = resolve(root, target);
    if (inside(abs, root) || temps.some(t => inside(abs, t))) continue;
    return `works only in its own folder (${root}); "cd ${m[2]}" leaves it. Run the command without the cd: it already runs in that folder.`;
  }
  return null;
}

// A shell command without its here-document bodies: what is in them is text for a program or a file
// being written, not commands to judge.
const withoutHeredocs = (cmd) => String(cmd || '').replace(/<<-?\s*(["']?)(\w+)\1([^\n]*)\n[\s\S]*?\n[ \t]*\2(?=\n|$)/g, '<<$2$3');

// The command words of each simple command: split at ; && || | newline ( ` $( — then past leading
// VAR=value words and the words that only start another command.
const PREFIX_WORDS = new Set(['exec', 'time', 'nohup', 'env', 'command', 'then', 'do', 'else', '!', '{']);
function simpleCommands(cmd) {
  const out = [];
  for (const seg of withoutHeredocs(cmd).split(/;|&&|\|\||\||\n|\$\(|\(|\x60/)) {
    const words = seg.trim().split(/\s+/).filter(Boolean);
    while (words.length && (/^\w+=/.test(words[0]) || PREFIX_WORDS.has(words[0]))) words.shift();
    if (words.length) out.push(words);
  }
  return out;
}

/**
 * sudo (su, doas) in an agent's shell command. → the reason, or null. Why (2026-12-24, tmp1): to
 * make a test pass that named a folder outside its own, Coder Solo ran "sudo cp nc /home/…" and
 * "sudo -n mkdir -p /home/…". It failed only because sudo asked for a password. Text recognition.
 */
export function agentSudoProblem(command) {
  const hit = simpleCommands(command).find(w => ['sudo', 'su', 'doas'].includes(w[0].replace(/^.*\//, '')));
  return hit ? `cannot use ${hit[0]}: it works with the user's own rights, in its own folder. What needs more than that is the user's to do — say so in your answer.` : null;
}

const WRITES_EVERY_PATH = new Set(['mkdir', 'rmdir', 'rm', 'touch', 'tee', 'truncate', 'chmod', 'chown']);
const WRITES_LAST_PATH = new Set(['cp', 'mv', 'ln', 'install', 'rsync']);

/**
 * A write in an agent's shell command to a path outside its folder: mkdir, rm, touch, tee, chmod… on
 * an absolute (or ~, $HOME) path, cp / mv / ln / install with such a destination, or output sent
 * there with > or >>. Temporary folders (/tmp) and /dev are allowed, as for cd; reading from outside
 * is not judged. → the reason, or null. Text recognition, like agentCdProblem — not a sandbox: a
 * program the agent runs can still write anywhere. Why (2026-12-24, tmp1): a Tester test named its
 * own workspace's path (/home/ols/tmp1-tester-coder-solo-1/nc); to make it pass, Coder Solo ran
 * "mkdir -p" on that path and copied its binary there — a folder next to the project, left behind.
 */
export function agentOutsideWriteProblem(command, folder) {
  if (!folder) return null;
  const root = resolve(folder);
  const temps = [resolve(tmpdir()), '/tmp', '/var/tmp', '/dev'];
  const inside = (p, d) => p === d || p.startsWith(d.endsWith('/') ? d : d + '/');
  const outside = (raw) => {
    let t = String(raw || '').replace(/^["']|["']$/g, '').replace(/^\$(HOME\b|\{HOME\})/, '~');
    if (t.startsWith('~/') || t === '~') t = homedir() + t.slice(1);
    if (!t.startsWith('/')) return false;           // relative (inside), an option, a variable: cannot tell
    const abs = resolve(t);
    return !inside(abs, root) && !temps.some(d => inside(abs, d));
  };
  const why = (what) => `writes only in its own folder (${root}) and in temporary folders under /tmp; "${what}" is outside them. A path outside your folder that a test or a task names is not yours to create: leave it, and say so in your answer.`;
  // A ">" inside a quoted string is text (echo "a > /b", a commit message): quoted strings are
  // emptied first, except one that is itself a redirect's target (> "/path").
  const unquoted = withoutHeredocs(command).replace(/(>\s*)?(["'])(?:\\.|(?!\2)[^\\])*\2/g, (s, redirect, q) => (redirect ? s : q + q));
  for (const m of unquoted.matchAll(/(?:^|[^<>&\d-])\d?>>?\s*(["']?)([^\s;&|)\x60"'<>]+)\1/g)) if (outside(m[2])) return why(`> ${m[2]}`);
  for (const words of simpleCommands(command)) {
    const name = words[0].replace(/^.*\//, '');
    const args = words.slice(1).filter(w => !w.startsWith('-'));
    const targets = WRITES_EVERY_PATH.has(name) ? args : WRITES_LAST_PATH.has(name) && args.length > 1 ? [args.at(-1)] : [];
    const bad = targets.find(outside);
    if (bad) return why(`${name} … ${bad.replace(/^["']|["']$/g, '')}`);
  }
  return null;
}

/**
 * An agent run may not change its project's .lumispec folder: its own agents live there, and a
 * Coder's workspace holds a copy that would merge back (2026-12-12). The chat may, when asked. → message | null.
 */
export function agentLumispecProblem(full, root, context) {
  if (!context?.agent) return null;
  const rel = full.slice(resolve(root).length + 1);
  return rel === '.lumispec' || rel.startsWith('.lumispec/')
    ? `Blocked: agent "${context.agent}" cannot change ${rel} — .lumispec holds the project's agents, and only the user changes them.`
    : null;
}

/** The same rule for a command an agent runs: a .lumispec path next to something that writes. Text recognition, not a sandbox. → message | null. */
export function agentLumispecCommandProblem(command, context) {
  if (!context?.agent || !/\.lumispec\b/.test(command)) return null;
  return /(^|[\s;&|(])(rm|mv|cp|tee|touch|mkdir|rmdir|ln|truncate|install)\b|sed\s+(-\w*\s+)*-i|>|\bgit\s+(rm|mv|checkout|restore|apply)\b/.test(command)
    ? `Blocked: agent "${context.agent}" cannot change .lumispec — it holds the project's agents, and only the user changes them.`
    : null;
}


/**
 * Everything decided about a shell command before it runs, in `source_run`'s order: an agent's
 * refusals (.lumispec writes, git outside its branch, a cd or a write out of its folder, sudo, kills
 * by name), a
 * `pip install` that would reach the system Python, then the two cases that always ask the user —
 * stopping llama-server and reaching the mailbox — whatever Autorun says.
 * → { blocked: message, suggestion? } | { ask: question, denied: message } | { ok: true }.
 * `context.agent` set = an agent's command (the chat's own commands skip the agent refusals).
 */
export async function agentCommandCheck(command, { folder, context = {}, pyEnv, findStop = findLlamaStop, findMailbox = findMailboxAccess } = {}) {
  const cmd = String(command || '');
  if (context?.agent) {
    const lp = agentLumispecCommandProblem(cmd, context);
    if (lp) return { blocked: lp };
    const why = agentGitProblem(cmd) || agentCdProblem(cmd, folder) || agentSudoProblem(cmd) || agentOutsideWriteProblem(cmd, folder) || agentKillProblem(cmd, folder);
    if (why) return { blocked: `Blocked: agent "${context.agent}" ${why}` };
  }
  const redirect = pyEnv ? pipRedirect(cmd, pyEnv) : null;
  if (redirect) return { blocked: redirect.error, suggestion: redirect.suggestion };
  const stop = await findStop(cmd, { cwd: folder });
  if (stop) return { ask: `${llamaStopWarning(stop)}\n\nRun in ${folder}:\n${cmd}`, denied: LLAMA_STOP_DENIED };
  const mailbox = await findMailbox(cmd, { cwd: folder });
  if (mailbox) return { ask: `${mailboxWarning(mailbox)}\n\nRun in ${folder}:\n${cmd}`, denied: MAILBOX_DENIED };
  return { ok: true };
}
