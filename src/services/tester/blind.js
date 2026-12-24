/**
 * The Tester is blind to the change (docs/dev/AGENTS_DESIGN.md, "Design 2026-12-18: the Tester, one
 * sealed role", phase 2 and decision 8; build step 5): it tests what was asked, not what was built.
 *
 * - **Refused to read:** every file the change touched (the diff from the commit the checked agent
 *   started on to the project as it is now) — its source and the builder's own tests — except what a
 *   user would read anyway: docs and markdown, README / LICENSE / CHANGELOG, the spec under plans/,
 *   and build files. Unchanged files, and the files the Tester writes itself, stay readable.
 * - **Never written:** a file that existed when the Tester's run began. The ledger's
 *   changed-after-fail rule rests on the program staying fixed (found while building step 3). Its
 *   own tools are checked here; what a shell command changed is found from `git status` before each
 *   commit and undone (preexistingChanges(), used by the orchestrator).
 * - **Shell commands** are checked as text, best effort: a reading command (cat, sed, grep…) that
 *   names a refused file, a recursive grep, and git's history commands are refused. Running the
 *   program (`node src/cli.js --help`) is not reading it, so naming a file alone is allowed. Not a
 *   sandbox: a command can still reach a file a text check misses (accepted in the design).
 */
import { execFile } from 'child_process';
import { basename, resolve, relative, isAbsolute, sep } from 'path';

// What a user reads anyway, even when the change touched it.
const DOC_EXT = /\.(md|markdown|txt|rst|adoc)$/i;
const DOC_NAME = /^(readme|license|licence|changelog|changes|contributing|authors|notice)(\..*)?$/i;
const BUILD_NAME = /^(makefile|gnumakefile|cmakelists\.txt|package\.json|package-lock\.json|cargo\.toml|cargo\.lock|go\.mod|go\.sum|pyproject\.toml|setup\.cfg|requirements(-[\w-]+)?\.txt|tsconfig\.json|meson\.build|build\.gradle|pom\.xml|\.gitignore)$/i;

/** A changed file the Tester may still read: docs, the spec, build files. Pure. */
export function readableChange(path) {
  const p = String(path || '');
  const name = basename(p);
  return DOC_EXT.test(p) || DOC_NAME.test(name) || BUILD_NAME.test(name) || /\.mk$/i.test(name)
    || p.startsWith('docs/') || p.startsWith('plans/');
}

/** The policy from the change and the files present at the start. → { refused: Set, existing: Set }. Pure. */
export function blindPolicy({ changed = [], existing = [] } = {}) {
  return { refused: new Set(changed.filter(p => !readableChange(p))), existing: new Set(existing) };
}

/** A path as the policy keeps it: relative to the folder, no ./, forward slashes. Pure. */
export function relPath(p, folder = '') {
  let s = String(p ?? '').trim();
  if (!s) return '';
  if (isAbsolute(s) && folder) {
    const r = relative(resolve(folder), resolve(s));
    if (r.startsWith('..')) return s;   // outside: the tools refuse it themselves
    s = r;
  }
  return s.split(sep).join('/').replace(/^\.\//, '').replace(/\/+$/, '');
}

const BLIND = 'You test what was asked, not what was built: learn the program from what a user sees — the README, docs, the spec, its --help (run it) — and from its behaviour.';

/** A source_read call on a refused file. → message | null. Pure. */
export function readProblem(policy, args = {}, folder = '') {
  const p = relPath(args.path, folder);
  if (p && policy.refused.has(p)) return `${p} is part of the change being checked, so you do not read it. ${BLIND}`;
  return null;
}

/** A write to a file that existed when the run began. → message | null. Pure. */
export function writeProblem(policy, path, folder = '') {
  const p = relPath(path, folder);
  if (p && policy.existing.has(p)) return `${p} was in the project before your run: you change no file of the project — the program must stay as it was built. Write your tests in new files of your own.`;
  return null;
}

// Commands whose purpose is to show a file's content.
const READERS = new Set(['cat', 'less', 'more', 'head', 'tail', 'sed', 'awk', 'gawk', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'strings', 'xxd', 'od', 'hexdump', 'diff', 'cmp', 'vim', 'vi', 'nano', 'view', 'bat', 'nl', 'tac', 'cut', 'sort', 'uniq', 'wc', 'cp', 'mv', 'ln', 'tar', 'zip', 'base64', 'python', 'python3', 'perl', 'ruby', 'node']);
const GIT_HISTORY = new Set(['show', 'diff', 'log', 'blame', 'grep', 'whatchanged', 'format-patch', 'cat-file', 'archive', 'stash']);

/** A shell command that would read the change. → message | null. Text recognition, best effort. Pure. */
export function commandProblem(policy, command) {
  const cmd = String(command || '');
  const names = new Map();   // a word that means a refused file → the file
  for (const p of policy.refused) { names.set(p, p); const b = basename(p); if (b.length >= 4 && !names.has(b)) names.set(b, p); }
  for (const seg of cmd.split(/;|&&|\|\||\||\n|\$\(|`/)) {
    const words = seg.trim().split(/\s+/).filter(Boolean);
    while (words.length && /^(\w+=\S*|sudo|env|command|exec|nice|timeout|\d+[smh]?)$/.test(words[0])) words.shift();
    const first = basename(words[0] || '');
    if (first === 'git') {
      const sub = words.slice(1).find(w => !w.startsWith('-'));
      if (GIT_HISTORY.has(sub)) return `"git ${sub}" shows the change being checked, so it is not for you. ${BLIND}`;
      continue;
    }
    if (!READERS.has(first)) continue;
    // An interpreter reads a file only when given code (-c / -e / -p) that names one; running a script is fine.
    if (/^(python3?|perl|ruby|node)$/.test(first) && !words.some(w => /^-(c|e|p|-eval|-print)$/.test(w))) continue;
    if (/^(grep|egrep|fgrep)$/.test(first) && words.some(w => /^-\w*[rR]/.test(w) || w === '--recursive')) {
      return `A recursive grep reaches the files of the change. Use source_read's grep instead — it leaves those files out. ${BLIND}`;
    }
    if (first === 'rg' || first === 'ag') return `${first} searches every file, those of the change included. Use source_read's grep instead — it leaves them out. ${BLIND}`;
    // A refused file's path or name anywhere in the segment — an argument, or inside code given to -c / -e.
    const rest = words.slice(1).join(' ');
    for (const [word, file] of names) {
      const esc = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(^|[^\\w.-])${esc}($|[^\\w-])`).test(rest)) return `"${first}" here reads ${file}, which is part of the change being checked. ${BLIND}`;
    }
  }
  return null;
}

/** A source_read grep result with the refused files' lines taken out. Pure. */
export function filterGrep(result, policy) {
  if (!result || !Array.isArray(result.matches)) return result;
  const kept = result.matches.filter(line => !policy.refused.has(String(line).split(':')[0]));
  const hidden = result.matches.length - kept.length;
  if (!hidden) return result;
  return { ...result, matches: kept, matchCount: kept.length, hiddenNote: `${hidden} match${hidden === 1 ? '' : 'es'} in files of the change being checked ${hidden === 1 ? 'was' : 'were'} left out: you do not read them.` };
}

/**
 * The name a call resolves to, as executeTool's resolveAgentTool does it (exact, else a tool whose
 * name contains it or is contained in it: "read" → source_read, "source_run" → agent_source_run).
 * Checked on the resolved name, or a near name would slip past the policy. Pure.
 */
export function resolveName(name, names) {
  if (!names?.length || names.includes(name)) return name;
  return (name && names.find(t => t.includes(name) || name.includes(t))) || name;
}

/**
 * The Tester's executor: its tool calls checked against the policy, then passed to `inner`
 * (executeTool's signature: name, args, context → JSON string). `names`: the tools it has.
 */
export function blindExecute(inner, policy, folder, names = null) {
  const refuse = (error) => JSON.stringify({ error });
  return async (asked, args = {}, context) => {
    const name = resolveName(asked, names);
    args = args && typeof args === 'object' ? args : {};
    if (name === 'source_read') {
      const why = readProblem(policy, args, folder);
      if (why) return refuse(why);
      const out = await inner(name, args, context);
      // The action as source_read picks it (sourceReadAction): named, else read with a path, grep with a pattern.
      const action = args.action || (args.path ? 'read' : args.pattern ? 'grep' : 'tree');
      if (action !== 'grep') return out;
      try { return JSON.stringify(filterGrep(JSON.parse(out), policy)); } catch { return out; }
    }
    if (name === 'source_write' || name === 'source_edit') {
      const why = writeProblem(policy, args.path, folder);
      if (why) return refuse(why);
    }
    if (name === 'agent_source_run') {
      const why = commandProblem(policy, args.command);
      if (why) return refuse(why);
    }
    return inner(name, args, context);
  };
}

/**
 * The Tester's own folder written into its test files or check commands. → what to tell it, or null.
 * `files`: its files that contain the path; `commands`: the check commands. Its folder is gone
 * after the check and the fixer runs the same tests in another one, where that path does not exist
 * (2026-12-24, tmp1: test_tester_final.py started /home/ols/tmp1-tester-coder-solo-1/nc; the fixer
 * made that folder and copied its binary there to get the test to pass). Pure.
 */
export function ownFolderProblem(folder, { files = [], commands = [] } = {}) {
  const inCommands = folder ? commands.filter(c => String(c || '').includes(folder)) : [];
  if (!folder || (!files.length && !inCommands.length)) return null;
  const where = [files.length ? files.slice(0, 5).join(', ') + (files.length > 5 ? ', …' : '') : '', inCommands.length ? `${inCommands.length} check command${inCommands.length === 1 ? '' : 's'}` : ''].filter(Boolean).join(' and ');
  return `The path of your folder (${folder}) is written into ${where}. Your folder is removed after the check, and whoever fixes a failure runs these tests in another folder, where that path does not exist. Name the program and your files relative to the test file or to the folder the command runs in (./prog, the test file's own directory), then call the checks again. Nothing was run.`;
}

/** The pre-existing files a `git status --porcelain` shows changed or deleted (to undo). Pure. */
export function preexistingChanges(porcelain, existing) {
  const out = [];
  for (const line of String(porcelain || '').split('\n')) {
    if (line.length < 4 || line.startsWith('??')) continue;
    let p = line.slice(3);
    if (p.includes(' -> ')) p = p.split(' -> ')[0];   // a rename: the old name is the existing file
    p = p.replace(/^"|"$/g, '');
    if (existing.has(p)) out.push(p);
  }
  return out;
}

const git = (cwd, args) => new Promise((res) => execFile('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => res({ ok: !err, stdout: stdout || '', stderr: stderr || '' })));

/** The change and the files present now, from git. → { changed, existing } | { error }. */
export async function readChangeSets(folder, base, { run = git } = {}) {
  const d = await run(folder, ['diff', '--name-only', '--no-renames', `${base}`, 'HEAD']);
  if (!d.ok) return { error: `the change could not be read (git diff ${base}: ${d.stderr.trim().split('\n').pop()})` };
  const ls = await run(folder, ['ls-files']);
  if (!ls.ok) return { error: `the project's files could not be listed (${ls.stderr.trim()})` };
  const lines = (s) => s.split('\n').map(x => x.trim()).filter(Boolean);
  return { changed: lines(d.stdout), existing: lines(ls.stdout) };
}
