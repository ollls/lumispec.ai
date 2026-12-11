/**
 * Agents (dev3): a git worktree per agent — its own folder and branch of the project, so agents
 * that change files can work side by side without seeing each other's half-done edits.
 *
 *   <repo>/../<repo name>-<agent id>   on branch   agent/<agent id>   (from the repo's HEAD)
 *
 * One repository, several working folders: history and branches live once in <repo>/.git; the
 * user merges the branch when the work is good. Nothing here merges, pushes or deletes. The repo's
 * node_modules (ignored by git, so absent from a new worktree) is linked in, so its tests run.
 * Uncommitted changes in the repo are not in the new folder — the result says so.
 */
import { execFile } from 'child_process';
import { existsSync, symlinkSync, realpathSync } from 'fs';
import { basename, dirname, join, resolve } from 'path';

/** Where an agent's worktree goes and its branch. Pure. */
export function worktreePlan(repo, agentId) {
  const root = resolve(repo);
  return { path: join(dirname(root), `${basename(root)}-${agentId}`), branch: `agent/${agentId}` };
}

const git = (cwd, args) => new Promise((res) => {
  execFile('git', args, { cwd, timeout: 30000 }, (err, stdout, stderr) => res({ ok: !err, stdout: String(stdout), stderr: String(stderr || err?.message || '') }));
});

/** `git worktree list --porcelain` → [{ path, branch }]. Pure. */
export function parseWorktreeList(text) {
  const out = [];
  let cur = null;
  for (const line of String(text).split('\n')) {
    if (line.startsWith('worktree ')) { cur = { path: line.slice(9), branch: null }; out.push(cur); }
    else if (cur && line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
  }
  return out;
}

const same = (a, b) => { try { return realpathSync(a) === realpathSync(b); } catch { return resolve(a) === resolve(b); } };

/**
 * Make (or find) the agent's worktree. → { path, branch, created, linked, note } or { error }.
 * `run` is injectable for the tests: (cwd, args) → { ok, stdout, stderr }.
 */
export async function ensureWorktree(repo, agentId, { run = git } = {}) {
  if (!repo) return { error: 'SOURCE_DIR is not set, so there is no project to make a worktree of.' };
  const top = await run(repo, ['rev-parse', '--show-toplevel']);
  if (!top.ok) return { error: `${repo} is not a git repository: a worktree needs one.` };
  const root = top.stdout.trim();
  const { path, branch } = worktreePlan(root, agentId);

  const list = await run(root, ['worktree', 'list', '--porcelain']);
  const found = parseWorktreeList(list.stdout).find(w => same(w.path, path));
  let created = false;
  if (found) {
    if (found.branch !== branch) return { error: `${path} is already a worktree, on branch ${found.branch || '(detached)'} — not ${branch}. Use it as the folder by hand, or remove it first.` };
  } else {
    if (existsSync(path)) return { error: `${path} already exists and is not a worktree of ${root}. Move it away first.` };
    const has = await run(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    const add = has.ok
      ? await run(root, ['worktree', 'add', path, branch])
      : await run(root, ['worktree', 'add', '-b', branch, path, 'HEAD']);
    if (!add.ok) return { error: `git worktree add failed: ${add.stderr.trim().split('\n').pop()}` };
    created = true;
  }

  // Dependencies: ignored by git, so a new worktree has none. Link the repo's own.
  let linked = false;
  const mods = join(root, 'node_modules');
  if (existsSync(mods) && !existsSync(join(path, 'node_modules'))) {
    try { symlinkSync(mods, join(path, 'node_modules'), 'dir'); linked = true; } catch { /* leave it: the note says so */ }
  }
  const dirty = await run(root, ['status', '--porcelain', '--untracked-files=no']);
  const note = [
    created ? `Made ${path} on a new branch ${branch} from the project's last commit.` : `${path} (branch ${branch}) was already there; it is used as it is.`,
    dirty.ok && dirty.stdout.trim() ? 'Changes not yet committed in the project are not in this folder.' : null,
    linked ? 'node_modules is linked from the project.' : null,
    'Files ignored by git (.env, data/) are not in it.',
    `When the work is good, merge the branch in the project: git merge ${branch}.`,
  ].filter(Boolean).join(' ');
  return { path, branch, created, linked, note };
}
