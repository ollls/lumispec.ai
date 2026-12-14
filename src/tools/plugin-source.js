import { mkdir, writeFile, readFile, stat, unlink } from 'fs/promises';
import { noMatchHelp } from '../services/editMatch.js';
import { join, resolve, basename, extname } from 'path';
import { tmpdir, homedir } from 'os';
import config from '../config.js';
import { listTemplates, getTemplateByName } from '../services/templates.js';
import { renderTemplateFile } from '../services/templateExpansion.js';
import { getPythonEnv, toolEnv, pipRedirect } from '../services/pythonEnv.js';
import { summarizeTree, readSlice, clipOutput, OUTPUT_MAX_CHARS, STDERR_MAX_CHARS } from '../services/toolResultLimits.js';
import { runShell } from '../services/shellRun.js';
import { detectTestCommand, pytestAvailable, noTestCommandMessage } from '../services/testCommand.js';
import { saveCurrent, testFor } from '../services/projects.js';
import { findLlamaStop, llamaStopWarning, LLAMA_STOP_DENIED } from '../services/llamaGuard.js';
import { findMailboxAccess, mailboxWarning, MAILBOX_DENIED } from '../services/mailGuard.js';
import { isSecretFile, isModelsFile, redactSecretFile, redactionNote, grepRedacted } from '../services/secretFiles.js';
import { fixPythonBooleans, tagLineCount, extractAddedLines, detectUncitedClaims, validateCitations, isToolGroupEnabled } from './index.js';
import { agentsNoteFor } from '../services/projectAgents.js';
import { workspaceFingerprint, createTestMemo, unchangedResult } from '../services/testRerun.js';

// Single source of truth for "what counts as source": used by the tree action
// and as the candidate set for grep, so grep can never wander into
// node_modules/ or .git/ regardless of glob.
const TREE_FIND_CMD = 'find . -type f -not -path "*/node_modules/*" -not -path "*/.git/*" -not -path "*/data/*" -not -path "*/logs/*" -not -path "*/public/css/output.css" -not -path "*/public/lib/*" -not -name "package-lock.json" | sort';

// Extensions grep searches when no glob is given.
const GREP_DEFAULT_EXTS = ['.js', '.json', '.html', '.css', '.md'];

export async function listSourceFiles(sourceRoot) {
  const { execSync } = await import('child_process');
  const output = execSync(TREE_FIND_CMD, { cwd: sourceRoot, encoding: 'utf-8', timeout: 5000 });
  return output.trim().split('\n').filter(Boolean).map(f => f.replace(/^\.\//, ''));
}

/**
 * The files a grep with "path" searches: that one file, or everything under that directory.
 * No path → every file. Pure. 2026-11-30: `grep { path: "Blank.md" }` ignored the path and
 * searched 301 files (1,086 matches, the first 50 from other files).
 */
/**
 * The action a source_read call runs: the one it names, else "read" with a path, "grep" with a
 * pattern, "tree" with neither. One rule for execute() and the `reads` declaration the agent loop
 * uses, so the two cannot disagree (until 2026-12-12 `reads` knew only a named action, and the
 * local model names none). A "read" of a folder still becomes a tree inside execute().
 */
export function sourceReadAction({ action, path, pattern } = {}) {
  if (action) return action;
  if (path) return 'read';
  if (pattern) return 'grep';
  return 'tree';
}

export function grepScope(all, path) {
  const p = String(path ?? '').trim().replace(/^\.\//, '').replace(/\/+$/, '');
  if (!p || p === '.') return { files: all };
  if (all.includes(p)) return { files: [p], file: true, path: p };
  const under = all.filter(f => f.startsWith(p + '/'));
  if (under.length) return { files: under, path: p };
  return { files: [], path: p, error: `"${p}" is not a file or directory of this project — nothing was searched. Use action "tree" to list files.` };
}

// Convert a file glob to a RegExp. Supports *, ?, **, and {a,b}.
// A glob with no "/" matches the basename (like grep --include); a glob with a
// "/" matches the root-relative path — so "src/tools/*.js" and
// "**/plugin-etrade.js" both work. A leading "./" or "/" is ignored.
export function globToRegex(glob) {
  let g = glob.trim().replace(/^(\.\/|\/)+/, '');
  const pathMode = g.includes('/');
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        i++;
        if (g[i + 1] === '/') { i++; re += '(?:.*/)?'; } // "**/" → zero or more dirs
        else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = g.indexOf('}', i);
      if (end === -1) { re += '\\{'; continue; }
      re += '(?:' + g.slice(i + 1, end).split(',').map(s => s.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('|') + ')';
      i = end;
    } else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return { regex: new RegExp('^' + re + '$'), pathMode };
}

export function matchGlob(glob, relPath) {
  const { regex, pathMode } = globToRegex(glob);
  return regex.test(pathMode ? relPath : basename(relPath));
}

// Cite mode helper — runs the diff-preview claim highlighter on a markdown
// file write/edit. Combines two checks:
//   1. Pattern-based: scans the diff's added lines for claim-shaped sentences
//      that have no nearby (file:line) citation
//   2. Reference-based: scans the entire new content for cited paths and
//      verifies each one resolves on disk
// Returns a flat list of warning objects, or null if nothing to flag.
// Soft-only — never refuses the write, just decorates the result.
async function runCiteCheck(diff, newContent, filePath, sourceRoot) {
  if (!filePath || !/\.(md|markdown)$/i.test(filePath)) return null;
  const warnings = [];
  if (diff) {
    const added = extractAddedLines(diff);
    warnings.push(...detectUncitedClaims(added));
  }
  if (newContent && sourceRoot) {
    const broken = await validateCitations(newContent, sourceRoot);
    for (const b of broken) {
      warnings.push({
        line: null,
        snippet: b.citation,
        reason: `broken citation — ${b.reason}`,
      });
    }
  }
  return warnings.length ? warnings : null;
}

// Original SOURCE_DIR from .env — used by source_project to reset
const originalSourceDir = config.envSourceDir ?? config.sourceDir;

/**
 * The folder the source tools act in for this call: an agent's own project folder
 * (`context.projectDir`, set by services/agentLoop.js from the agent's `project` field) or the
 * app's SOURCE_DIR. Per call, nothing global changes — two agents in two folders run side by side
 * and the chat keeps its own. Same for the test command (`context.testCommand` / SOURCE_TEST).
 */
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
 * agentGitProblem — not a sandbox. Why (2026-12-14, abc1 run, #7 in Improving_the_agents_Lumispec.md):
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

export const projectRoot = (context) => context?.projectDir || config.sourceDir;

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
/**
 * A folder's test command and where it comes from: set for it on the Project button ('project'),
 * SOURCE_TEST when it is the folder .env names ('env'), worked out from what is in it ('detected',
 * services/testCommand.js), or none. → { command, source }.
 */
export const projectTest = (dir) => testFor(dir, {
  envDir: originalSourceDir, envTest: config.sourceTest,
  detect: (d) => detectTestCommand(d, { hasPytest: () => pytestAvailable(toolEnv(getPythonEnv(config.python.venvPath))) }),
});

/**
 * The test command for this call: the one an agent run carries (its project's, passed into a copy
 * of it — a copy's own path has no setting), else its folder's (projectTest).
 */
export const testCommandOf = (context) => context?.testCommand || projectTest(projectRoot(context)).command;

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

/** With the Agents plugin on: `{ agentsNote }` when project `dir` has no agents (.lumispec/agents), else nothing. */
export function agentsNote(dir) {
  let on = false;
  try { on = isToolGroupEnabled('agents'); } catch { /* plugins not loaded */ }
  const note = on ? agentsNoteFor(dir) : null;
  return note ? { agentsNote: note } : {};
}

/** Switch the chat's project folder and remember it across restarts (Project button and source_project). */
export function switchProject(dir) {
  config.sourceDir = dir;
  try { saveCurrent(dir); } catch (err) { console.warn(`[projects] could not save the project folder: ${err.message}`); }
}

// ── source_edit helpers ────────────────────────────────
const fileEditLocks = new Map();

// An agent's last source_test per run + folder + command, to answer an identical call on an
// unchanged folder without running it (services/testRerun.js). Agents only: the chat is unchanged.
const testMemo = createTestMemo();

/**
 * `.models` holds the API keys and where each may be sent (`sentTo`): an edit through the tools —
 * under Autorun, without a prompt — could send a key anywhere. Models change in the Models menu.
 */
const MODELS_WRITE_REFUSED = '.models (models and API keys) is not changed with the source tools: the user changes models and keys in the Models menu.';

async function withFileLock(filePath, fn) {
  const prev = fileEditLocks.get(filePath) || Promise.resolve();
  const current = prev.then(fn, fn);
  fileEditLocks.set(filePath, current);
  try { return await current; }
  finally { if (fileEditLocks.get(filePath) === current) fileEditLocks.delete(filePath); }
}

function simpleDiff(oldContent, newContent, filePath) {
  const oldLines = oldContent.split('\n');
  const newLines = newContent.split('\n');
  let top = 0;
  while (top < oldLines.length && top < newLines.length && oldLines[top] === newLines[top]) top++;
  let oldBot = oldLines.length - 1;
  let newBot = newLines.length - 1;
  while (oldBot > top && newBot > top && oldLines[oldBot] === newLines[newBot]) { oldBot--; newBot--; }
  if (top > oldBot && top > newBot) return `--- ${filePath}\n+++ ${filePath}\n(no changes)`;
  const ctx = 3;
  const hunkStart = Math.max(0, top - ctx);
  const hunkOldEnd = Math.min(oldLines.length - 1, oldBot + ctx);
  const hunkNewEnd = Math.min(newLines.length - 1, newBot + ctx);
  const out = [`--- ${filePath}`, `+++ ${filePath}`,
    `@@ -${hunkStart + 1},${hunkOldEnd - hunkStart + 1} +${hunkStart + 1},${hunkNewEnd - hunkStart + 1} @@`];
  for (let i = hunkStart; i < top; i++) out.push(` ${oldLines[i]}`);
  for (let i = top; i <= oldBot; i++) out.push(`-${oldLines[i]}`);
  for (let i = top; i <= newBot; i++) out.push(`+${newLines[i]}`);
  for (let i = oldBot + 1; i <= hunkOldEnd; i++) out.push(` ${oldLines[i]}`);
  return out.join('\n');
}

/**
 * The test command for one file: the suite's command with the file added — after "--" for an
 * npm / pnpm / yarn script, so the script's own runner gets it (`npm test -- test/x.test.js` →
 * `node --test test/x.test.js`). make, cargo and go take no file there, so a path is refused for
 * them. The file must be inside the folder. → { command } or { error }. Why (2026-12-12): Coders
 * lost source_run, which they used to run their own test file while fixing instead of the whole
 * suite (~8K chars of output a run).
 */
export async function testFileCommand(suite, file, root) {
  if (/^\s*(make|cargo|go)\b/.test(suite)) return { error: `This project's test command (${suite}) cannot run one file: call source_test without "path".` };
  const full = resolve(root, file);
  if (full !== root && !full.startsWith(root + '/')) return { error: `"${file}" is outside the project folder.` };
  const st = await stat(full).catch(() => null);
  // A folder (".", "test") means the tests in general: the whole suite (2026-12-12, mdcheck run 28:
  // a Coder sent "test", Lead ".").
  if (st?.isDirectory()) return { command: suite, whole: true };
  if (!st?.isFile()) return { error: `No test file "${file}" in the project folder.` };
  const rel = full.slice(root.length + 1);
  const quoted = `'${rel.replace(/'/g, `'\\''`)}'`;
  if (/^\s*(npm|pnpm|yarn)\s+(run\s+)?test\s*$/.test(suite)) {
    // A test script that names its own files (node --test "test/**/*.test.js") would run them all
    // plus this one: run node's runner on the file alone.
    const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf-8').catch(() => '{}'));
    if (/^\s*node\s+--test\b/.test(pkg?.scripts?.test || '')) return { command: `node --test ${quoted}` };
  }
  return { command: /^\s*(npm|pnpm|yarn)\b/.test(suite) ? `${suite} -- ${quoted}` : `${suite} ${quoted}` };
}

const plugin = {
  group: 'source',
  label: 'Source Code',
  description: 'Read, write, edit, and manage source code files. Git operations, project switching, and test runner.',
  condition: () => !!config.sourceDir,
  prompt: `## Self-Awareness
You have access to your own source code via source tools. You are "LLM Workbench" — an Express-based chat app.

Source tool workflow:
1. Use source_project to switch to a different project directory (if needed — always do this BEFORE using other source tools on a non-default project)
2. Use source_read to browse files (tree/read/grep)
3. Use source_edit for ALL changes to existing files (targeted string replacement — always prefer this over source_write)
4. Use source_write ONLY to create new files — never use it to modify existing files
5. Use source_delete to remove files
6. Use source_run to execute scripts and commands in the project directory
7. Use source_test to verify changes work
8. Use source_git for version control

IMPORTANT: When writing Python code, use correct Python syntax — True, False, None (not JavaScript true, false, null).

CRITICAL RULE: When asked to modify code, IMMEDIATELY use source_edit or source_write. Do NOT show code snippets, examples, or previews in chat — apply the change directly with tools. Never describe what you would change — just change it. Read the file first with source_read if needed, then edit it.`,
  tools: {
    source_project: {
      description: 'Switch the source code working directory to a different project. All source tools (source_read, source_write, source_edit, source_delete, source_git, source_test) will operate on the new directory.\n\n'
        + 'Actions:\n'
        + '- "switch": switch to a new project. Requires "path" (absolute or ~/ path, e.g. "~/prj/my_app")\n'
        + '- "reset": revert to the original project directory from .env\n'
        + '- "status": show current and original source directories\n\n'
        + 'Always requires user approval.',
      parameters: {
        action: 'string (switch, reset, status)',
        path: 'string (optional, absolute path for switch action)',
      },
      execute: async ({ action, path: targetPath }, context) => {
        // An agent's folder is set on the agent; switching would move the chat and every other agent.
        if (context?.agent) return { error: `Agent "${context.agent}" cannot switch projects: its folder is ${projectRoot(context)}. Set another one on the agent in the Agents panel.` };
        if (!context?.confirmFn) return { error: 'No confirmation channel available' };

        switch (action) {
          case 'status':
            return { current: config.sourceDir || '(not set)', original: originalSourceDir || '(not set)' };

          case 'reset': {
            if (!originalSourceDir) return { error: 'No original SOURCE_DIR configured in .env' };
            if (config.sourceDir === originalSourceDir) return { message: 'Already pointing to original project', current: config.sourceDir };
            const prev = config.sourceDir;
            const approved = await context.confirmFn(`Reset source directory:\n  from: ${prev}\n  to:   ${originalSourceDir}`);
            if (!approved) return { denied: true, message: 'User denied project reset.' };
            switchProject(originalSourceDir);
            return { switched: true, previous: prev, current: config.sourceDir, ...agentsNote(config.sourceDir) };
          }

          case 'switch': {
            if (!targetPath?.trim()) return { error: 'path is required for switch action' };
            const expanded = targetPath.startsWith('~') ? targetPath.replace('~', process.env.HOME || '') : targetPath;
            const full = resolve(expanded);
            try {
              const s = await stat(full);
              if (!s.isDirectory()) return { error: `Not a directory: ${full}` };
            } catch (err) {
              if (err.code === 'ENOENT') return { error: `Directory not found: ${full}` };
              return { error: err.message };
            }
            if (config.sourceDir === full) return { message: 'Already pointing to this directory', current: full };
            const prev = config.sourceDir;
            const approved = await context.confirmFn(`Switch source directory:\n  from: ${prev || '(not set)'}\n  to:   ${full}`);
            if (!approved) return { denied: true, message: 'User denied project switch.' };
            switchProject(full);
            return { switched: true, previous: prev || '(not set)', current: full, ...agentsNote(full) };
          }

          case 'tree': {
            if (!config.sourceDir) return { error: 'SOURCE_DIR not configured in .env' };
            const { execSync } = await import('child_process');
            const treeRoot = resolve(config.sourceDir);
            try {
              const output = execSync(
                TREE_FIND_CMD,
                { cwd: treeRoot, encoding: 'utf-8', timeout: 5000 }
              );
              const files = output.trim().split('\n').filter(Boolean);
              return summarizeTree(files, { root: treeRoot });
            } catch (err) {
              return { error: err.message };
            }
          }

          default:
            return { error: 'Unknown action. Use: switch, reset, status, tree' };
        }
      },
    },
    source_read: {
      description: 'Read this application\'s own source code. This is YOUR source code — use it to understand how you work, review your own implementation, or help the user modify you.\n\n'
        + 'Actions:\n'
        + '- "tree": list source files (excludes node_modules/.git/data/logs). Optional "path" lists one subdirectory. A tree over 300 files comes back summarized: top-level layout with counts plus the first 300 paths — then narrow with "path" or use grep\n'
        + '- "read": read a file. Requires "path" (relative to project root, e.g. "src/server.js"). One call returns up to 15,000 chars of whole lines; a longer file comes back with "fromLine", "toLine" and a note naming the "offset" for the next part. Optional "offset" (line to start at, 1 = first) and "limit" (number of lines)\n'
        + '- "grep": search source code. Requires "pattern" (extended regex). Optional "path" searches only that file or directory. Optional "glob" to filter files: no "/" matches file names (e.g. "*.js"), with "/" matches the path from project root (e.g. "src/tools/*.js", "**/plugin-etrade.js"). node_modules/.git/data/logs are always excluded',
      // agentLoop: a reread after a change is not a repeat, and an older copy is replaced. The action
      // comes from sourceReadAction(), as in execute: mdcheck run 23's Coders never named it.
      reads: (args) => { const a = sourceReadAction(args); return a === 'read' || a === 'grep' ? args.path || null : null; },
      parameters: {
        action: 'string (tree, read, grep)',
        path: 'string (optional: file path for read; subdirectory for tree; file or directory to search for grep)',
        offset: 'number (optional, read: line to start at, 1 = first line)',
        limit: 'number (optional, read: how many lines)',
        pattern: 'string (optional, regex for grep)',
        glob: 'string (optional, file glob for grep: "*.js" matches names, "src/**/*.js" matches paths)',
      },
      execute: async ({ action, path: filePath, pattern, glob: fileGlob, offset, limit, startLine, endLine }, context) => {
        // The names the model reaches for when it has not read the description (2026-11-30)
        if (offset == null && startLine != null) offset = startLine;
        if (limit == null && endLine != null && Number(endLine) >= (Number(offset) || 1)) limit = Number(endLine) - (Number(offset) || 1) + 1;
        action = sourceReadAction({ action, path: filePath, pattern });

        if (!projectRoot(context)) return { error: 'SOURCE_DIR not configured in .env' };
        const sourceRoot = resolve(projectRoot(context));

        // A folder given to "read" (or a path of "tree", ".", "/") is a tree of it, not an error:
        // agents read "src", "test/" and "tree" on 2026-12-11 and each call failed (EISDIR /
        // File not found) — four or so of every agent's calls in a run.
        let folderNote = null;
        if (action === 'read' && filePath?.trim()) {
          const p = filePath.trim();
          const full = resolve(sourceRoot, p);
          const st = full.startsWith(sourceRoot) ? await stat(full).catch(() => null) : null;
          if (st?.isDirectory()) { action = 'tree'; folderNote = `"${p}" is a folder: here are its files. Read one with its full path.`; }
          else if (!st && /^(tree|\.\/?|\/)$/.test(p)) { action = 'tree'; filePath = ''; folderNote = 'Listed the project\'s files: "tree" is an action, not a path.'; }
        }

        switch (action) {
          case 'tree': {
            const { execSync } = await import('child_process');
            // Optional subdirectory: lets the model walk a large repository one folder at a time
            const subdir = (filePath || '').trim().replace(/^\.\/?$|^\/$/, '').replace(/^\.\/|\/$/g, '');
            const treeRoot = subdir ? resolve(sourceRoot, subdir) : sourceRoot;
            if (!treeRoot.startsWith(sourceRoot)) return { error: 'Path escapes source directory' };
            try {
              const output = execSync(
                TREE_FIND_CMD,
                { cwd: treeRoot, encoding: 'utf-8', timeout: 5000 }
              );
              const files = output.trim().split('\n').filter(Boolean).map(f => subdir ? `${subdir}/${f.replace(/^\.\//, '')}` : f);
              const out = summarizeTree(files, { root: sourceRoot, subdir });
              return folderNote ? { ...out, note: out.note ? `${folderNote} ${out.note}` : folderNote } : out;
            } catch (err) {
              if (err.code === 'ENOENT' || /No such file/.test(err.message)) return { error: `Directory not found: ${subdir}` };
              return { error: err.message };
            }
          }
          case 'read': {
            if (!filePath?.trim()) return { error: 'path is required for read action' };
            const full = resolve(sourceRoot, filePath);
            if (!full.startsWith(sourceRoot)) return { error: 'Path escapes source directory' };
            try {
              let content = await readFile(full, 'utf-8');
              const secret = isSecretFile(full);
              if (secret) content = redactSecretFile(full, content);
              const part = { path: filePath, ...readSlice(content, { offset, limit }) };
              if (secret) part.note = part.note ? `${redactionNote(full)} ${part.note}` : redactionNote(full);
              return part;
            } catch (err) {
              if (err.code === 'ENOENT') {
                const dirName = basename(sourceRoot);
                const hint = filePath.startsWith(dirName) ? ` (hint: you are already in ${dirName}/ — use "${filePath.replace(dirName + '/', '')}" instead)` : '';
                return { error: `File not found: ${filePath}${hint}` };
              }
              return { error: err.message };
            }
          }
          case 'grep': {
            if (!pattern?.trim()) return { error: 'pattern is required for grep action' };
            const { execFileSync } = await import('child_process');
            try {
              // Candidate set is the same file list "tree" returns, so
              // node_modules/.git/data/logs are excluded no matter what glob
              // the caller passes. Glob filtering is done here, path-aware,
              // instead of via grep --include (which only ever sees basenames
              // and silently matches nothing for globs containing "/").
              const all = await listSourceFiles(sourceRoot);
              const globStr = fileGlob?.trim();
              const scoped = grepScope(all, filePath);
              if (scoped.error) return { pattern, path: scoped.path, filesSearched: 0, matchCount: 0, matches: [], warning: scoped.error };
              // A file named by "path" is searched whatever its extension
              const matched = globStr
                ? scoped.files.filter(f => matchGlob(globStr, f))
                : scoped.file ? scoped.files : scoped.files.filter(f => GREP_DEFAULT_EXTS.includes(extname(f)));
              // .env files are searched here, over their redacted text, never by grep itself
              const secretFiles = matched.filter(isSecretFile);
              const files = matched.filter(f => !isSecretFile(f));
              const secretLines = [];
              for (const f of secretFiles) {
                try { secretLines.push(...grepRedacted(f, await readFile(resolve(sourceRoot, f), 'utf-8'), pattern)); } catch { /* unreadable: skip */ }
              }
              if (!files.length && secretFiles.length) {
                return { pattern, glob: globStr || null, filesSearched: secretFiles.length, matchCount: secretLines.length, matches: secretLines.slice(0, 50), note: redactionNote(secretFiles[0]) };
              }
              if (!files.length) {
                return {
                  pattern, glob: globStr || null, filesSearched: 0, matchCount: 0, matches: [],
                  warning: globStr
                    ? `glob "${globStr}" matched no source files — nothing was searched. Globs without "/" match the file name (e.g. "*.js"); globs with "/" match the path from the project root (e.g. "src/tools/*.js", "**/plugin-etrade.js"). Use action "tree" to list files.`
                    : 'no source files with a searchable extension found',
                };
              }
              const lines = [...secretLines];
              const CHUNK = 500;
              const MAX_OUT = 4 * 1024 * 1024;
              let overflowed = false;
              for (let i = 0; i < files.length && !overflowed; i += CHUNK) {
                try {
                  // -I skips binary files (screenshots, .node addons) instead of
                  // emitting "binary file matches" noise
                  const out = execFileSync('grep', ['-nHIE', '-e', pattern, '--', ...files.slice(i, i + CHUNK)], {
                    cwd: sourceRoot, encoding: 'utf-8', timeout: 10000, maxBuffer: MAX_OUT, stdio: ['ignore', 'pipe', 'pipe'],
                  });
                  lines.push(...out.split('\n').filter(Boolean));
                } catch (err) {
                  // grep exits 1 when nothing matched; anything else is real
                  if (err.status === 1) { if (err.stdout) lines.push(...err.stdout.split('\n').filter(Boolean)); continue; }
                  if (err.code === 'ENOBUFS') {
                    // Output exceeded maxBuffer. Keep what arrived (minus a
                    // possibly cut-off last line) and report it as partial
                    // rather than failing the whole call.
                    const partial = (err.stdout || '').split('\n');
                    partial.pop();
                    lines.push(...partial.filter(Boolean));
                    overflowed = true;
                    continue;
                  }
                  if (err.status === 2 && /regex|Unmatched|Invalid/i.test(err.stderr || '')) return { error: `Invalid regex: ${(err.stderr || '').trim()}` };
                  throw err;
                }
              }
              const base = { pattern, glob: globStr || null, filesSearched: matched.length, matchCount: lines.length };
              if (scoped.path) base.path = scoped.path;
              if (secretFiles.length) base.note = redactionNote(secretFiles[0]);
              if (overflowed) {
                base.matchCount = `${lines.length}+`;
                base.warning = `output exceeded ${MAX_OUT / 1024 / 1024}MB; matchCount is a lower bound. Narrow the pattern or add a glob.`;
              }
              if (lines.length > 50 || overflowed) return { ...base, matches: lines.slice(0, 50), truncated: true };
              return { ...base, matches: lines };
            } catch (err) {
              return { error: err.message };
            }
          }
          default:
            return { error: 'Unknown action. Use: tree, read, grep' };
        }
      },
    },
    template_save: {
      description: 'Save a stored applet template as a file in the source project directory. Use this when the user asks to copy/extract/export a template to a file.\n\n'
        + 'Parameters:\n'
        + '- "name": template name (case-insensitive lookup)\n'
        + '- "path": relative file path to save to (e.g. "watch.html"). Defaults to "<name>.html"\n\n'
        + 'Lists available templates if name not found. Requires user approval unless autorun is enabled.',
      parameters: {
        name: 'string (template name)',
        path: 'string (optional, relative file path)',
      },
      execute: async ({ name, path: filePath }, context) => {
        if (!projectRoot(context)) return { error: 'SOURCE_DIR not configured in .env' };
        if (!name?.trim()) {
          const all = listTemplates();
          if (!all.length) return { error: 'No templates saved' };
          return { error: 'name is required', available: all.map(t => t.name) };
        }

        const tpl = getTemplateByName(name.trim());
        if (!tpl) {
          const all = listTemplates();
          return { error: `Template "${name}" not found`, available: all.map(t => t.name) };
        }

        const safeName = tpl.name.replace(/[^a-zA-Z0-9_-]/g, '_');
        if (!filePath?.trim()) filePath = `${safeName}.html`;

        const sourceRoot = resolve(projectRoot(context));
        const full = resolve(sourceRoot, filePath);
        if (!full.startsWith(sourceRoot)) return { error: 'Path escapes source directory' };
        if (isModelsFile(full)) return { error: MODELS_WRITE_REFUSED };

        // Notes go back in as the leading comment, so the file re-saves through the same split.
        const content = renderTemplateFile(tpl);
        let oldContent = '';
        try { oldContent = await readFile(full, 'utf-8'); } catch {}
        const diff = simpleDiff(oldContent, content, filePath);

        let approved;
        if (context.autorun) {
          console.log(`[template_save] autorun enabled, skipping confirmation`);
          approved = true;
        } else {
          approved = await context.confirmFn(`Save template "${tpl.name}" to: ${filePath}\n${diff}`);
        }
        if (!approved) return { denied: true, message: 'User denied template save.' };

        try {
          const { dirname: dirnameFn } = await import('path');
          const { mkdir: mkdirFn, writeFile: writeFn } = await import('fs/promises');
          await mkdirFn(dirnameFn(full), { recursive: true });
          await writeFn(full, content, 'utf-8');
          const lines = content.split('\n').length;
          return { template: tpl.name, path: filePath, lines, size: Buffer.byteLength(content, 'utf-8'), _diff: diff };
        } catch (err) {
          return { error: err.message };
        }
      },
    },
    source_write: {
      description: 'Create a new file or fully replace an existing file in the source code directory. For small changes to existing files, prefer source_edit instead.\n\n'
        + 'Parameters:\n'
        + '- "path": relative file path (e.g. "src/services/newFile.js")\n'
        + '- "content": the full file content to write\n\n'
        + 'Creates parent directories automatically. Shows a diff preview to the user. Requires user approval unless autorun is enabled.',
      writes: (args) => args.path,
      parameters: {
        path: 'string (relative file path)',
        content: 'string (file content)',
      },
      execute: async ({ path: filePath, content }, context) => {
        if (!projectRoot(context)) return { error: 'SOURCE_DIR not configured in .env' };
        if (!filePath?.trim()) return { error: 'path is required' };
        if (content == null) return { error: 'content is required' };
        if (!context?.confirmFn) return { error: 'No confirmation channel available' };

        const { resolve: resolvePath, dirname } = await import('path');
        const { mkdir: mkdirFn, writeFile: fsWriteFile } = await import('fs/promises');
        const sourceRoot = resolvePath(projectRoot(context));
        const full = resolvePath(sourceRoot, filePath);
        if (!full.startsWith(sourceRoot)) return { error: 'Path escapes source directory' };
        { const lp = agentLumispecProblem(full, sourceRoot, context); if (lp) return { error: lp }; }
        if (isModelsFile(full)) return { error: MODELS_WRITE_REFUSED };

        if (filePath.endsWith('.py')) content = fixPythonBooleans(content);

        let oldContent = '';
        try { oldContent = await readFile(full, 'utf-8'); } catch {}
        const diff = simpleDiff(oldContent, content, filePath);

        let approved;
        if (context.autorun) {
          console.log(`[source_write] autorun enabled, skipping confirmation`);
          approved = true;
        } else {
          approved = await context.confirmFn(`Write file: ${filePath}\n${diff}`);
        }
        if (!approved) return { denied: true, message: 'User denied file write.' };

        try {
          await mkdirFn(dirname(full), { recursive: true });
          await fsWriteFile(full, content, 'utf-8');
          const lines = content.split('\n').length;
          const result = { path: filePath, lines, size: Buffer.byteLength(content, 'utf-8'), _diff: diff };
          if (context.cite) {
            const warnings = await runCiteCheck(diff, content, filePath, sourceRoot);
            if (warnings) result._citeWarnings = warnings;
          }
          return result;
        } catch (err) {
          return { error: err.message };
        }
      },
    },
    source_edit: {
      description: 'Make targeted edits to source files. Replaces an exact string with new content — use source_read first to see the current file, then specify the exact text to replace.\n\n'
        + 'Parameters:\n'
        + '- "path": relative file path (e.g. "src/services/tools.js")\n'
        + '- "old_string": exact text to find and replace (must match exactly one location in the file). Empty string = create new file.\n'
        + '- "new_string": replacement text. Empty string = delete the matched text.\n\n'
        + 'Rules:\n'
        + '- old_string must be unique in the file. If multiple matches found, the tool returns all match locations — retry with more surrounding context.\n'
        + '- Copy old_string exactly from source_read output, including indentation.\n'
        + '- A color-coded diff is always shown to the user. Requires approval unless autorun is enabled.',
      writes: (args) => args.path,
      parameters: {
        path: 'string (relative file path)',
        old_string: 'string (exact text to find, or empty to create new file)',
        new_string: 'string (replacement text)',
      },
      execute: async ({ path: filePath, old_string: oldStr, new_string: newStr }, context) => {
        if (!projectRoot(context)) return { error: 'SOURCE_DIR not configured in .env' };
        if (!filePath?.trim()) return { error: 'path is required' };
        if (newStr == null) return { error: 'new_string is required' };
        if (!context?.confirmFn) return { error: 'No confirmation channel available' };

        const sourceRoot = resolve(projectRoot(context));
        const full = resolve(sourceRoot, filePath);
        if (!full.startsWith(sourceRoot)) return { error: 'Path escapes source directory' };
        { const lp = agentLumispecProblem(full, sourceRoot, context); if (lp) return { error: lp }; }
        if (isModelsFile(full)) return { error: MODELS_WRITE_REFUSED };

        // CREATE mode
        if (!oldStr) {
          try {
            await stat(full);
            return { error: 'old_string is required when editing an existing file' };
          } catch {
            let approved;
            if (context.autorun) { approved = true; }
            else { approved = await context.confirmFn(`Create file: ${filePath}\n(${newStr.split('\n').length} lines)`); }
            if (!approved) return { denied: true, message: 'User denied file creation.' };
            const { dirname } = await import('path');
            await mkdir(dirname(full), { recursive: true });
            await writeFile(full, newStr, 'utf-8');
            return { path: filePath, created: true, lines: newStr.split('\n').length, size: Buffer.byteLength(newStr, 'utf-8') };
          }
        }

        if (filePath.endsWith('.py')) {
          oldStr = fixPythonBooleans(oldStr);
          newStr = fixPythonBooleans(newStr);
        }

        if (oldStr === newStr) return { noChange: true, message: 'old_string and new_string are identical' };

        // EDIT mode
        return withFileLock(full, async () => {
          let content;
          try {
            content = await readFile(full, 'utf-8');
          } catch (err) {
            if (err.code === 'ENOENT') return { error: `File not found: ${filePath}` };
            return { error: err.message };
          }

          const buf = Buffer.from(content.slice(0, 8192));
          if (buf.includes(0)) return { error: 'Binary file — use source_write for binary content' };
          if (Buffer.byteLength(content, 'utf-8') > 1024 * 1024) {
            return { error: `File too large (${Buffer.byteLength(content, 'utf-8')} bytes) — use source_run with sed for large files` };
          }
          if (oldStr.includes('[truncated]')) {
            return { warning: 'old_string contains "[truncated]" — this is a truncation marker from source_read, not actual file content. Re-read the file to get the real text.' };
          }

          let matchCount = 0;
          let idx = -1;
          let searchFrom = 0;
          const matchPositions = [];
          while ((idx = content.indexOf(oldStr, searchFrom)) !== -1) {
            matchCount++;
            const lineNum = content.slice(0, idx).split('\n').length;
            const lines = content.split('\n');
            const ctxStart = Math.max(0, lineNum - 3);
            const ctxEnd = Math.min(lines.length - 1, lineNum + 1);
            matchPositions.push({ line: lineNum, context: lines.slice(ctxStart, ctxEnd + 1).join('\n') });
            searchFrom = idx + 1;
          }

          // Whitespace fallback
          let whitespaceAdjusted = false;
          if (matchCount === 0) {
            const normalize = s => s.replace(/[ \t]+/g, ' ');
            const normOld = normalize(oldStr);
            const normContent = normalize(content);
            let normIdx = -1;
            let normCount = 0;
            let normSearchFrom = 0;
            while ((normIdx = normContent.indexOf(normOld, normSearchFrom)) !== -1) {
              normCount++;
              normSearchFrom = normIdx + 1;
            }
            if (normCount === 1) {
              const contentLines = content.split('\n');
              const oldLines = oldStr.split('\n');
              outer: for (let i = 0; i <= contentLines.length - oldLines.length; i++) {
                for (let j = 0; j < oldLines.length; j++) {
                  if (normalize(contentLines[i + j]) !== normalize(oldLines[j])) continue outer;
                }
                oldStr = contentLines.slice(i, i + oldLines.length).join('\n');
                matchCount = 1;
                whitespaceAdjusted = true;
                break;
              }
            }
          }

          if (matchCount === 0) {
            return noMatchHelp(content, oldStr);
          }
          if (matchCount > 1) {
            return { error: `Found ${matchCount} matches — old_string must be unique. Include more surrounding context.`, matches: matchPositions };
          }

          const newContent = content.replace(oldStr, newStr);
          const diff = simpleDiff(content, newContent, filePath);

          let approved;
          if (context.autorun) {
            console.log(`[source_edit] autorun enabled, skipping confirmation`);
            approved = true;
          } else {
            approved = await context.confirmFn(`Edit file: ${filePath}\n${diff}`);
          }
          if (!approved) return { denied: true, message: 'User denied edit.' };

          await writeFile(full, newContent, 'utf-8');
          const oldLineCount = oldStr.split('\n').length;
          const newLineCount = newStr.split('\n').length;
          const result = { path: filePath, linesRemoved: oldLineCount, linesAdded: newLineCount, size: Buffer.byteLength(newContent, 'utf-8'), _diff: diff };
          if (whitespaceAdjusted) result.whitespaceAdjusted = true;
          if (context.cite) {
            const warnings = await runCiteCheck(diff, newContent, filePath, sourceRoot);
            if (warnings) result._citeWarnings = warnings;
          }
          return result;
        });
      },
    },
    source_delete: {
      description: 'Delete a file from the application\'s source code directory. Use during refactors to remove unused files.\n\n'
        + 'Parameters:\n'
        + '- "path": relative file path to delete (e.g. "src/services/old.js")\n\n'
        + 'Requires user approval unless autorun is enabled.',
      writes: (args) => args.path,
      parameters: {
        path: 'string (relative file path)',
      },
      execute: async ({ path: filePath }, context) => {
        if (!projectRoot(context)) return { error: 'SOURCE_DIR not configured in .env' };
        if (!filePath?.trim()) return { error: 'path is required' };
        if (!context?.confirmFn) return { error: 'No confirmation channel available' };

        const sourceRoot = resolve(projectRoot(context));
        const full = resolve(sourceRoot, filePath);
        if (!full.startsWith(sourceRoot)) return { error: 'Path escapes source directory' };
        { const lp = agentLumispecProblem(full, sourceRoot, context); if (lp) return { error: lp }; }
        if (isModelsFile(full)) return { error: MODELS_WRITE_REFUSED };

        let fileStats;
        try {
          fileStats = await stat(full);
        } catch (err) {
          if (err.code === 'ENOENT') return { error: `File not found: ${filePath}` };
          return { error: err.message };
        }
        if (fileStats.isDirectory()) return { error: 'Cannot delete directories — only files' };

        let approved;
        if (context.autorun) {
          console.log(`[source_delete] autorun enabled, skipping confirmation`);
          approved = true;
        } else {
          approved = await context.confirmFn(`Delete file: ${filePath} (${fileStats.size} bytes)`);
        }
        if (!approved) return { denied: true, message: 'User denied file deletion.' };

        let diff = '';
        try {
          const oldContent = await readFile(full, 'utf-8');
          diff = simpleDiff(oldContent, '', filePath);
        } catch {}

        await unlink(full);
        return { path: filePath, deleted: true, size: fileStats.size, _diff: diff };
      },
    },
    source_git: {
      description: 'Run git commands in the source code directory. Pass the git subcommand and arguments as "command" (without the "git" prefix).\n\n'
        + 'Examples: {"command": "status"}, {"command": "diff src/server.js"}, {"command": "log --oneline -10"}, {"command": "add src/"}, {"command": "commit -m \'fix bug\'"}, {"command": "push"}\n\n'
        + 'Safety tiers:\n'
        + '- Read-only (status, diff, log, show, branch -l): no approval needed\n'
        + '- Local writes (add, commit, checkout, branch, stash, merge, tag): approval or autorun\n'
        + '- Remote (push, pull, fetch): always requires approval\n'
        + '- Blocked: reset --hard, push --force, clean -f, rebase',
      parameters: {
        command: 'string (git subcommand + args, without "git" prefix)',
      },
      execute: async ({ command }, context) => {
        if (!projectRoot(context)) return { error: 'SOURCE_DIR not configured in .env' };
        if (!command?.trim()) return { error: 'command is required — use {"command": "status"} not {"action": "status"}' };
        if (!context?.confirmFn) return { error: 'No confirmation channel available' };

        const sourceRoot = resolve(projectRoot(context));
        const parts = command.trim().split(/\s+/);
        const sub = parts[0];
        const fullCmd = command.trim();

        const blocked = [
          { match: () => fullCmd.match(/reset\s+--hard/), reason: 'reset --hard discards uncommitted work — use checkout or stash instead' },
          { match: () => fullCmd.match(/push\s+.*--force/) || fullCmd.match(/push\s+-f/), reason: 'force push can destroy remote history — not allowed' },
          { match: () => fullCmd.match(/clean\s+.*-f/), reason: 'clean -f permanently deletes untracked files — use status to review first' },
          { match: () => sub === 'rebase', reason: 'rebase rewrites history — use merge instead, or run via source_run if needed' },
        ];
        for (const b of blocked) {
          if (b.match()) return { error: `Blocked: ${b.reason}` };
        }
        const wt = worktreeCommand(fullCmd);
        if (context.agent) {
          // An agent's folder and branch are set up by the app (Agents panel); it works inside them.
          if (wt && wt !== 'list') return { error: `Blocked: agent "${context.agent}" cannot ${wt} worktrees. The app makes a workspace for a run when the agent needs one; you work inside the folder you were given.` };
          if (escapesFolder(fullCmd)) return { error: `Blocked: agent "${context.agent}" runs git only in its own folder (${sourceRoot}); -C, --git-dir and --work-tree are not allowed.` };
          const why = agentGitProblem(`git ${fullCmd}`);
          if (why) return { error: `Blocked: agent "${context.agent}" ${why}` };
        }

        const safe = ['status', 'diff', 'log', 'show', 'blame', 'shortlog', 'describe', 'remote', 'ls-files', 'rev-parse'];
        const isBranchList = sub === 'branch' && (parts.includes('-l') || parts.includes('--list') || parts.includes('-a') || parts.includes('-r') || parts.length === 1);
        const isReadOnly = safe.includes(sub) || isBranchList;
        const remote = ['push', 'pull', 'fetch'];
        // Changing worktrees (add, remove, move, prune…) changes the folder layout agents work in:
        // always asked, like a push — Autorun does not skip it.
        const isRemote = remote.includes(sub) || (!!wt && wt !== 'list');

        let approved;
        if (isReadOnly) {
          approved = true;
        } else if (isRemote) {
          approved = await context.confirmFn(`git ${fullCmd}`);
        } else if (context.autorun) {
          console.log(`[source_git] autorun enabled, skipping confirmation`);
          approved = true;
        } else {
          approved = await context.confirmFn(`git ${fullCmd}`);
        }
        if (!approved) return { denied: true, message: 'User denied git command.' };

        const { exec } = await import('child_process');
        return new Promise((res) => {
          exec(`git ${fullCmd}`, {
            cwd: sourceRoot,
            encoding: 'utf-8',
            timeout: 30000,
            maxBuffer: 1024 * 1024,
          }, (err, stdout, stderr) => {
            if (err) {
              res({
                command: `git ${fullCmd}`,
                exitCode: typeof err.code === 'number' ? err.code : 1,
                stdout: tagLineCount(stdout, OUTPUT_MAX_CHARS),
                stderr: clipOutput((stderr || '') + (err.killed ? '\n[source_git] killed: exceeded 30s timeout' : ''), STDERR_MAX_CHARS),
              });
            } else {
              res({ command: `git ${fullCmd}`, exitCode: 0, stdout: tagLineCount(stdout, OUTPUT_MAX_CHARS), stderr: clipOutput(stderr || '', STDERR_MAX_CHARS) });
            }
          });
        });
      },
    },
    source_run: {
      description: 'Run a shell command in the source project directory. Unlike run_python (which runs in the saved files directory), this runs in the source project directory.\n\n'
        + 'Examples: "python3 colorful_text.py", "npm run build", "make", "go run main.go"\n\n'
        + 'python3 here is the same interpreter run_python uses (PYTHON_VENV when set). To add a Python package use the install command given in the Code Execution section, not a bare pip install.\n\n'
        + 'Requires user approval unless autorun is enabled.',
      parameters: {
        command: 'string (shell command to run in the source project directory)',
      },
      execute: async ({ command }, context) => {
        if (!projectRoot(context)) return { error: 'SOURCE_DIR not configured in .env' };
        if (!command?.trim()) return { error: 'command is required' };
        if (context?.agent) {
          const why = agentGitProblem(command) || agentCdProblem(command, projectRoot(context)) || agentKillProblem(command, projectRoot(context));
          if (why) return { error: `Blocked: agent "${context.agent}" ${why}` };
        }
        // A `pip install` that cannot reach run_python's interpreter (venv without pip → system pip)
        // is answered with the right command instead of modifying the system Python (2026-11-07).
        const pyEnv = getPythonEnv(config.python.venvPath);
        const redirect = pipRedirect(command, pyEnv);
        if (redirect) return redirect;
        if (!context?.confirmFn) return { error: 'No confirmation channel available' };

        const sourceRoot = resolve(projectRoot(context));
        // Stopping llama-server ends the turn that asked for it: always the user's call, Autorun or not
        const stop = await findLlamaStop(command, { cwd: sourceRoot });
        const mailbox = stop ? null : await findMailboxAccess(command, { cwd: sourceRoot });
        let approved;
        if (stop) {
          approved = await context.confirmFn(`${llamaStopWarning(stop)}\n\nRun in ${sourceRoot}:\n${command}`);
          if (!approved) return { denied: true, message: LLAMA_STOP_DENIED };
        } else if (mailbox) {
          // The mailbox is reached through the mail tool only: a command that signs in by itself always asks
          approved = await context.confirmFn(`${mailboxWarning(mailbox)}\n\nRun in ${sourceRoot}:\n${command}`);
          if (!approved) return { denied: true, message: MAILBOX_DENIED };
        } else if (context.autorun) {
          console.log(`[source_run] autorun enabled, skipping confirmation`);
          approved = true;
        } else {
          approved = await context.confirmFn(`Run in ${sourceRoot}:\n${command}`);
        }
        if (!approved) return { denied: true, message: 'User denied command.' };

        // PYTHON_VENV "activated" for the shell: python3 is run_python's interpreter
        const { exitCode, stdout, stderr, timedOut } = await runShell(command, { cwd: sourceRoot, env: toolEnv(pyEnv), timeoutMs: config.toolTimeoutSec * 1000, runId: context?.agent ? context.runId ?? null : null });
        const result = { command, exitCode, stdout: tagLineCount(stdout, OUTPUT_MAX_CHARS), stderr: clipOutput(stderr || '', STDERR_MAX_CHARS) };
        if (timedOut) {
          result.timedOut = true;
          result.stderr = (result.stderr + `\n[source_run] stopped: exceeded the ${config.toolTimeoutSec}s limit; the command and everything it started were ended. `
            + 'For a longer job, give the user the command to run and read its output in a later turn.').slice(-STDERR_MAX_CHARS);
        }
        return result;
      },
    },
    source_test: {
      description: 'Run the project\'s test/check command to verify code changes work. No parameters needed — the command is worked out from the project (npm test, pytest or unittest, cargo test, go test, make test) unless one is configured.\n\n'
        + 'Call this after making code changes with source_edit or source_write to catch errors early. '
        + 'If tests fail, review the output, fix the issue with source_edit, and run source_test again.\n\n'
        + 'Optional "path": one test file to run instead of the whole suite (e.g. "test/x.test.js").',
      parameters: {
        path: 'string (optional: one test file to run instead of the whole suite)',
      },
      // `again` is not declared above on purpose: the chat's prompt stays byte-identical, and only an
      // agent that got an "unchanged" result (whose note names it) has a use for it.
      execute: async ({ path: testFile, again } = {}, context) => {
        if (!projectRoot(context)) return { error: 'SOURCE_DIR not configured in .env' };
        const suite = testCommandOf(context);
        // Not an error: the call worked, there is just nothing to run. The run record notes it
        // (agentRuns: noTestCommand) so the turn's summary can tell the user where to set one.
        if (!suite) return { noTestCommand: true, folder: projectRoot(context), note: noTestCommandMessage(projectRoot(context)) };

        const sourceRoot = resolve(projectRoot(context));
        let command = suite;
        let note;
        if (testFile?.trim()) {
          const one = await testFileCommand(suite, testFile.trim(), sourceRoot);
          if (one.error) return { error: one.error };
          command = one.command;
          if (one.whole) note = `"${testFile.trim()}" is a folder: the whole suite was run. "path" takes one test file.`;
        }
        const memoKey = context?.agent ? `${context.runId ?? context.agent}\0${sourceRoot}\0${command}` : null;
        if (memoKey && again !== true) {
          const last = testMemo.unchanged(memoKey, await workspaceFingerprint(sourceRoot));
          if (last) return unchangedResult(last);
        }
        const { exitCode, stdout, stderr, timedOut } = await runShell(command, {
          cwd: sourceRoot, env: toolEnv(getPythonEnv(config.python.venvPath)), timeoutMs: config.toolTimeoutSec * 1000,
          runId: context?.agent ? context.runId ?? null : null,   // a server its tests leave running is stopped with the run (#19)
        });
        const result = {
          command,
          exitCode,
          passed: exitCode === 0,
          stdout: tagLineCount(stdout, OUTPUT_MAX_CHARS),
          stderr: clipOutput((stderr || '') + (timedOut ? `\n[source_test] killed: exceeded ${config.toolTimeoutSec}s timeout` : ''), STDERR_MAX_CHARS),
          ...(note ? { note } : {}),
        };
        // A run cut by the timeout proves nothing about the code: it is never answered from memory.
        if (memoKey) testMemo.remember(memoKey, timedOut ? null : await workspaceFingerprint(sourceRoot), result);
        return result;
      },
    },
    // The run tool for agents (an agent never gets source_run: services/agents.js turns that into
    // this one). Same runner, approvals and guards as source_run, which runs them for any call with
    // context.agent — this front door adds only that it exists for agents alone: never in the
    // chat's tool list (agentOnly, tools/index.js) and refused from the chat.
    agent_source_run: {
      agentOnly: true,
      description: 'Run a shell command in your own folder (e.g. "npm install", "npm run build", "node bin/tool.js --help"). '
        + 'It runs where your work is; a "cd" may go to a subfolder or to a temporary folder under /tmp, never to another project. '
        + 'git here follows your git rules: no branches, no worktrees, no -C. Run tests with source_test, not with this.\n\n'
        + 'Requires user approval unless autorun is enabled.',
      parameters: {
        command: 'string (shell command to run in your folder)',
      },
      execute: async (args, context) => {
        if (!context?.agent) return { error: 'agent_source_run is for agents only; in the chat use source_run.' };
        { const lp = agentLumispecCommandProblem(String(args?.command || ''), context); if (lp) return { error: lp }; }
        return plugin.tools.source_run.execute(args, context);
      },
    },
  },
};

export default plugin;
