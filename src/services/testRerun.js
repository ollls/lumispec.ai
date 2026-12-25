// "Unchanged since the last run": an agent's source_test that would run the same command on a folder
// that has not changed since that command last ran gets the last result back instead.
//
// Why (2026-12-14, abc1 kvstore run, #13 in docs/dev/AGENTS_IMPROVING.md): Lead, Coders and the
// final Lead all ended at the repeat limit on `source_test {}` — the same full suite, nothing changed
// since the last run, "to be sure". Each rerun cost minutes and rounds, and the run ended with a
// forced answer instead of a written one.
//
// What "changed" means: git HEAD, and every changed or untracked (not ignored) file with its size and
// mtime. The state is taken right AFTER a run, so whatever the tests themselves write (binaries, data
// files) is part of it, and taken again before the next call. Writes by shell command count too —
// the loop's own write tracking (agentLoop noteChange) sees only the source tools. Ignored files
// (build output behind a .gitignore) do not count; neither does anything outside the folder, hence
// `again`. Not a git repo → no fingerprint → always run.
//
// A remembered FAILURE is dropped when the agent runs a shell command afterwards (forgetFailures();
// 2026-12-25, tmp1): the Closer's `make test` failed on a test that keeps its files under /tmp, the
// Closer removed them with a command and called source_test again — and got the old failure back in
// 10 ms, because nothing in the folder had changed. A command is the one way an agent changes what
// lies outside its folder, so after one the failure is run again. A pass is kept: "to be sure" reruns
// were the reason for all this.
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

const MAX_ENTRIES = 50;

function git(dir, args) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd: dir, maxBuffer: 16 * 1024 * 1024, timeout: 15000 }, (err, stdout) => resolve(err ? null : stdout));
  });
}

/** The folder's state as one string, or null when it is no git work tree (or git fails). */
export async function workspaceFingerprint(dir) {
  const top = (await git(dir, ['rev-parse', '--show-toplevel']))?.trim();
  if (!top) return null;
  const head = (await git(dir, ['rev-parse', '--verify', '-q', 'HEAD']))?.trim() || 'no-commit';
  const status = await git(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (status == null) return null;
  // -z: "XY path\0", a rename adds "orig\0" after; only the first path of an entry is a file to stat.
  const parts = status.split('\0').filter(Boolean);
  const lines = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const code = p.slice(0, 2), path = p.slice(3);
    if (code[0] === 'R' || code[0] === 'C') i++;
    const s = await stat(join(top, path)).catch(() => null);
    lines.push(`${code} ${path} ${s ? `${s.size}:${Math.floor(s.mtimeMs)}` : 'gone'}`);
  }
  return [head, ...lines.sort()].join('\n');
}

/** A small store of { fingerprint, result, at } by key (run + folder + command), oldest dropped first. */
export function createTestMemo(max = MAX_ENTRIES) {
  const memo = new Map();
  return {
    /** The last result for `key` when the folder is as that run left it, else null. */
    unchanged(key, fingerprint) {
      const m = fingerprint ? memo.get(key) : null;
      return m && m.fingerprint === fingerprint ? m : null;
    },
    remember(key, fingerprint, result, at = Date.now()) {
      memo.delete(key);
      if (!fingerprint) return;
      memo.set(key, { fingerprint, result, at });
      while (memo.size > max) memo.delete(memo.keys().next().value);
    },
    /** Drops the remembered failures whose key starts with `prefix` (run + folder): a command ran since. */
    forgetFailures(prefix) {
      for (const [k, m] of memo) if (k.startsWith(prefix) && !m.result?.passed) memo.delete(k);
    },
    get size() { return memo.size; },
  };
}

const lastLines = (text, n) => String(text ?? '').split('\n').filter(l => l.trim()).slice(-n).join('\n');

/**
 * The result handed back instead of running: the last one, marked and explained. Pure.
 * Only the last lines of its output (the summary): the agent already has the whole output in its
 * conversation from that run, and a second copy (up to 8K + 4K chars) would only use up its window.
 */
export function unchangedResult(m, time = new Date(m.at).toLocaleTimeString('en-GB', { hour12: false })) {
  const what = m.result.passed
    ? 'One passing run after your last change is enough: write your answer, or change something first.'
    : 'Running it again would fail the same way: change the code first.';
  const { stdout, stderr, ...rest } = m.result;
  return {
    ...rest,
    stdout: lastLines(stdout, 5),
    ...(lastLines(stderr, 3) ? { stderr: lastLines(stderr, 3) } : {}),
    unchanged: true,
    note: `Not run again: nothing in the folder changed since this ran at ${time} (same commit, same changed and new files). Its output is in your earlier source_test result; its last lines are in stdout here. ${what} If something outside the folder changed (a process you stopped, a tool you installed), call source_test with "again": true.${m.result.passed ? '' : ' After a shell command of yours it is run again by itself.'}`,
  };
}
