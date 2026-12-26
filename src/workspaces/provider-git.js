/**
 * Workspace provider: git worktrees. One provider of src/workspaces/ (see index.js for the
 * interface). A workspace is a worktree of the project's repository, next to it, on its own branch:
 *
 *   <repo>/../<repo name>-<name>   on branch   agent/<name>      name = <agent id>-<n>
 *
 * The project's history and branches live once in <repo>/.git. Integrating = `git merge` of the
 * branch into the branch the project folder is on; a merge that conflicts is aborted, so the project
 * is never left half-merged. Releasing = `git worktree remove` + `git branch -d`, only for a
 * workspace whose work is merged and that has nothing uncommitted — git's own safe forms.
 * Discarding (a run that failed, or work that cannot be brought in) is the one forced removal:
 * `git worktree remove --force` + `git branch -D`, the branch kept when asked. The repo's
 * node_modules (ignored by git, so absent from a new worktree) is linked, and never committed.
 */
import { compiledFileKind } from '../services/compiledFiles.js';
import { execFile } from 'child_process';
import { existsSync, symlinkSync, realpathSync, lstatSync, unlinkSync, readdirSync } from 'fs';
import { basename, dirname, join, resolve } from 'path';

const BRANCH_PREFIX = 'agent/';
// A report-only agent's work (Tester): kept under its own prefix so the workspace sweep and the
// conflict branches (agent/…) never mix with it; only the newest few are kept (keepReport).
export const REPORT_PREFIX = 'report/';
const MAX_DIFF_CHARS = 12000;

const sh = (cwd, args) => new Promise((res) => {
  execFile('git', args, { cwd, timeout: 30000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) =>
    res({ ok: !err, stdout: String(stdout), stderr: String(stderr || err?.message || '') }));
});
const lastLine = (s) => String(s).trim().split('\n').pop();
const same = (a, b) => { try { return realpathSync(a) === realpathSync(b); } catch { return resolve(a) === resolve(b); } };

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

/** Where workspace `name` of the repo goes, and its branch. Pure. */
export function workspacePlan(root, name) {
  const r = resolve(root);
  return { path: join(dirname(r), `${basename(r)}-${name}`), branch: `${BRANCH_PREFIX}${name}` };
}

// Two copies of one agent started in the same round must not pick the same number.
const locks = new Map();
function locked(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  locks.set(key, next.catch(() => {}));
  return next;
}

/** The names of a workspace's branches: agent/<agent>-<n>. */
export const WORKSPACE_BRANCH_RE = /^agent\/.+-\d+$/;

/**
 * Setup's own paths (`paths`, e.g. ['.lumispec', '.gitignore']) split from the rest of what is
 * uncommitted: → { pending: the paths with something to commit, in their order; others: every other
 * file }. A path counts when a listed file is it or under it (git lists an untracked folder as
 * "dir/"). Pure.
 */
export function splitSetupFiles(files, paths) {
  const under = (f, p) => f === p || f === `${p}/` || f.startsWith(`${p}/`);
  return {
    pending: paths.filter(p => files.some(f => under(f, p))),
    others: files.filter(f => !paths.some(p => under(f, p))),
  };
}

/** `git status --porcelain` → the files it lists (a rename gives its new name). Pure. */
export function dirtyFiles(porcelain) {
  return String(porcelain || '').split('\n').filter(l => l.trim()).map(l => l.slice(3).replace(/^.* -> /, '').replace(/^"(.*)"$/, '$1'));
}

export function createGitProvider({ run = sh } = {}) {
  const top = async (folder) => {
    const r = await run(folder, ['rev-parse', '--show-toplevel']);
    return r.ok ? r.stdout.trim() : null;
  };

  /** Workspaces of this repo: worktrees on an agent/ branch. */
  // A workspace branch whose worktree is gone and whose work is already in the project's branch is
  // left over (a branch kept because the project was dirty, then merged by hand: run 26's
  // agent/coder-1). Deleted with `branch -d`, which git refuses for anything not merged, and only
  // for names the workspaces use (agent/<agent>-<n>). Run before a new workspace is made, so the
  // numbering starts again at 1. → the branches deleted.
  async function sweepMerged(root) {
    const refs = await run(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/agent/']);
    const inUse = new Set(parseWorktreeList((await run(root, ['worktree', 'list', '--porcelain'])).stdout).map(w => w.branch).filter(Boolean));
    const deleted = [];
    for (const b of refs.stdout.split('\n').map(x => x.trim()).filter(Boolean)) {
      if (!WORKSPACE_BRANCH_RE.test(b) || inUse.has(b)) continue;
      if ((await run(root, ['branch', '-d', b])).ok) deleted.push(b);
    }
    return deleted;
  }

  async function list({ folder }) {
    const root = await top(folder);
    if (!root) return [];
    const wl = await run(root, ['worktree', 'list', '--porcelain']);
    const out = [];
    for (const w of parseWorktreeList(wl.stdout)) {
      if (!w.branch?.startsWith(BRANCH_PREFIX) || same(w.path, root)) continue;
      const ahead = await run(root, ['rev-list', '--count', `HEAD..${w.branch}`]);
      const dirty = existsSync(w.path) ? await run(w.path, ['status', '--porcelain', '--untracked-files=normal']) : { ok: false, stdout: '' };
      const pending = Number(ahead.stdout.trim()) || 0;
      out.push({
        provider: 'git',
        name: w.branch.slice(BRANCH_PREFIX.length),
        path: w.path,
        label: w.branch,
        unmerged: pending,                                  // commits not yet in the project's branch
        uncommitted: dirty.ok ? dirty.stdout.split('\n').filter(l => l.trim() && !/ node_modules$/.test(l)).length : 0,
        missing: !existsSync(w.path),
      });
    }
    return out;
  }

  return {
    id: 'git',
    label: 'Git worktrees',
    description: 'Each run of an agent gets a git worktree of the project — its own folder next to it, on its own branch agent/<agent>-<n>. Needs the project folder to be a git repository with at least one commit.',

    async status() {
      const v = await run(process.cwd(), ['--version']);
      return v.ok ? { ok: true, text: v.stdout.trim() } : { ok: false, text: 'git was not found on PATH' };
    },

    /**
     * Project preparation (2026-12-19, the Agents setup box's "Prepare the project"): what the folder
     * still needs before agents run — a repository, a first commit, setup's own files committed.
     * `paths`: the files the app's setup writes. → { provider, label, repo, hasCommit, pending, others,
     * ready } — pending: those of `paths` with something to commit; others: the user's own uncommitted
     * files (in a folder that is no repository yet, its top-level entries). Never changes anything.
     */
    async readiness({ folder, paths = [] }) {
      if (!folder || !existsSync(folder)) return null;
      const root = await top(folder);
      if (!root) {
        let names = [];
        try { names = readdirSync(folder).filter(n => n !== '.git'); } catch { /* unreadable: nothing listed */ }
        const s = splitSetupFiles(names, paths);
        return { provider: 'git', label: 'git', repo: false, hasCommit: false, pending: s.pending, others: s.others, ready: false };
      }
      const head = await run(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
      const st = await run(root, ['status', '--porcelain', '--untracked-files=normal']);
      const s = splitSetupFiles(st.ok ? dirtyFiles(st.stdout) : [], paths);
      return { provider: 'git', label: 'git', repo: true, hasCommit: head.ok, pending: s.pending, others: s.others, ready: head.ok && !s.pending.length && !s.others.length };
    },

    /**
     * How far a file is behind the project's history (the PROJECT.md reminder, 2026-12-20): the
     * commits since the last one that changed `path`, along the project's own line (first parents). → { tracked, since } — tracked false: no commit
     * ever had it, since = every commit — or null (no repository, no commit). Never changes anything.
     */
    async fileAge({ folder, path }) {
      if (!folder || !existsSync(folder)) return null;
      const root = await top(folder);
      if (!root) return null;
      if (!(await run(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])).ok) return null;
      const last = (await run(root, ['log', '-1', '--format=%H', '--', path])).stdout.trim();
      // --first-parent: the project's own steps, not the commits an agent's merge brought in with it
      const count = await run(root, ['rev-list', '--count', '--first-parent', last ? `${last}..HEAD` : 'HEAD']);
      if (!count.ok) return null;
      return { tracked: !!last, since: Number(count.stdout.trim()) || 0 };
    },

    /**
     * Prepares the project: `git init` when it is no repository, then commits setup's own files —
     * only `paths`, never anything else (`git commit -- <paths>`), unless `includeOthers` (the user
     * ticked "commit my other files too"): then everything git does not ignore. A missing git identity
     * is reported with the commands, after the init (nothing else is done). → { initialized, committed
     * (short sha or null), files, others (still uncommitted) } | { error, initialized }
     */
    async prepareProject({ folder, paths = [], includeOthers = false, message = 'Agents' }) {
      if (!folder || !existsSync(folder)) return { error: `The project folder ${folder || '(none)'} does not exist.`, initialized: false };
      let root = await top(folder), initialized = false;
      if (!root) {
        const init = await run(folder, ['init']);
        if (!init.ok) return { error: `git init failed: ${lastLine(init.stderr)}`, initialized: false };
        initialized = true;
        root = await top(folder) || folder;
      }
      const ident = await run(root, ['var', 'GIT_COMMITTER_IDENT']);
      if (!ident.ok) {
        return { initialized, error: `git does not know who you are, so nothing was committed${initialized ? ' (the repository was created)' : ''}. In a terminal run:\n  git config --global user.name "Your Name"\n  git config --global user.email "you@example.com"\nthen prepare again.` };
      }
      const st = await run(root, ['status', '--porcelain', '--untracked-files=normal']);
      const s = splitSetupFiles(st.ok ? dirtyFiles(st.stdout) : [], paths);
      const what = includeOthers ? [...s.pending, ...s.others] : s.pending;
      if (!what.length) return { initialized, committed: null, files: [], others: s.others };
      const add = await run(root, includeOthers ? ['add', '-A'] : ['add', '--', ...s.pending]);
      if (!add.ok) return { initialized, error: `git add failed: ${lastLine(add.stderr)}` };
      const commit = await run(root, includeOthers ? ['commit', '-q', '-m', message] : ['commit', '-q', '-m', message, '--', ...s.pending]);
      if (!commit.ok) return { initialized, error: `git commit failed: ${lastLine(commit.stderr)}` };
      const sha = (await run(root, ['rev-parse', '--short', 'HEAD'])).stdout.trim() || null;
      const after = await run(root, ['status', '--porcelain', '--untracked-files=normal']);
      return { initialized, committed: sha, files: what, others: splitSetupFiles(after.ok ? dirtyFiles(after.stdout) : [], paths).others };
    },

    /** Mine when the folder is inside a git repository that has a commit to start from. */
    async detect(folder) {
      const root = await top(folder);
      if (!root) return { ok: false, reason: `${folder} is not a git repository` };
      const head = await run(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
      return head.ok ? { ok: true } : { ok: false, reason: `the repository at ${root} has no commit yet — commit once so a workspace has something to start from` };
    },

    /** A fresh workspace for one run: the first number whose folder and branch are both free. */
    async prepare({ folder, agentId }) {
      const root = await top(folder);
      if (!root) return { error: `${folder} is not a git repository.` };
      return locked(root, async () => {
        await sweepMerged(root);
        let n = 1;
        let plan;
        for (; n < 1000; n++) {
          plan = workspacePlan(root, `${agentId}-${n}`);
          const taken = await run(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${plan.branch}`]);
          if (!existsSync(plan.path) && !taken.ok) break;
        }
        const head = await run(root, ['rev-parse', '--short', 'HEAD']);
        const add = await run(root, ['worktree', 'add', '-b', plan.branch, plan.path, 'HEAD']);
        if (!add.ok) return { error: `git worktree add failed: ${lastLine(add.stderr)}` };
        const mods = join(root, 'node_modules');
        let linked = false;
        if (existsSync(mods) && !existsSync(join(plan.path, 'node_modules'))) {
          try { symlinkSync(mods, join(plan.path, 'node_modules'), 'dir'); linked = true; } catch { /* the note says what is there */ }
        }
        const dirty = await run(root, ['status', '--porcelain', '--untracked-files=no']);
        const note = [
          `Git worktree ${plan.path} on a new branch ${plan.branch}, from the project's last commit (${head.stdout.trim()}).`,
          dirty.stdout.trim() ? 'Changes not yet committed in the project are not in it.' : null,
          linked ? 'node_modules is linked from the project.' : null,
        ].filter(Boolean).join(' ');
        return { provider: 'git', name: `${agentId}-${n}`, path: plan.path, label: plan.branch, base: head.stdout.trim(), note };
      });
    },

    list,

    /** What a workspace changed against the project's current branch: commits, files, the diff. */
    async diff({ folder, workspace: w }) {
      const root = await top(folder);
      const log = await run(root, ['log', '--oneline', `HEAD..${w.label}`]);
      const stat = await run(root, ['diff', '--stat', `HEAD...${w.label}`]);
      const full = await run(root, ['diff', `HEAD...${w.label}`]);
      const names = await run(root, ['diff', '--name-only', `HEAD...${w.label}`]);
      const text = full.stdout;
      return {
        names: names.stdout.trim().split('\n').filter(Boolean),
        commits: log.stdout.trim().split('\n').filter(Boolean),
        files: stat.stdout.trim(),
        diff: text.length > MAX_DIFF_CHARS ? text.slice(0, MAX_DIFF_CHARS) + `\n…[diff cut at ${MAX_DIFF_CHARS} of ${text.length} characters]` : text,
      };
    },

    /** Merge the workspace's branch into the project's branch; a conflict is aborted and reported. */
    async integrate({ folder, workspace: w }) {
      const root = await top(folder);
      if (!w.unmerged) return { merged: false, note: `Nothing to merge: ${w.label} has no commits that are not already in the project.` };
      // Uncommitted changes in the project block the merge only when they could mix with it: a file
      // the branch also changes, or a merge that would not be clean (checked without touching the
      // working tree — `merge --abort` cannot always restore uncommitted changes). Otherwise the
      // merge goes ahead and the changes stay as they were. Until 2026-12-12 any change blocked it
      // and the branch was kept (run 26: Lead's own edit kept agent/coder-1).
      const dirty = dirtyFiles((await run(root, ['status', '--porcelain', '--untracked-files=no'])).stdout);
      if (dirty.length) {
        const touched = new Set((await run(root, ['diff', '--name-only', `HEAD...${w.label}`])).stdout.split('\n').filter(Boolean));
        const overlap = dirty.filter(f => touched.has(f));
        const clean = overlap.length ? null : await run(root, ['merge-tree', '--write-tree', 'HEAD', w.label]);
        if (overlap.length || !clean.ok) {
          const files = overlap.length ? overlap : dirty;
          return { dirty: true, files, error: `The project at ${root} has changes not committed in ${files.slice(0, 5).join(', ')}: commit or stash them first, so a merge cannot mix with them.` };
        }
      }
      const branch = (await run(root, ['branch', '--show-current'])).stdout.trim() || '(detached HEAD)';
      const m = await run(root, ['merge', '--no-edit', w.label]);
      if (!m.ok) {
        const u = await run(root, ['diff', '--name-only', '--diff-filter=U']);
        await run(root, ['merge', '--abort']);
        const conflicts = u.stdout.trim().split('\n').filter(Boolean);
        return { merged: false, conflicts, error: conflicts.length
          ? `Merging ${w.label} into ${branch} conflicts in ${conflicts.join(', ')}. The merge was undone; the project is as it was.`
          : `git merge ${w.label} failed: ${lastLine(m.stderr)}. The project is as it was.` };
      }
      const head = await run(root, ['rev-parse', '--short', 'HEAD']);
      return { merged: true, into: branch, commit: head.stdout.trim(), commits: w.unmerged,
        note: w.uncommitted ? `${w.uncommitted} uncommitted file(s) in the workspace were not part of the merge.` : undefined };
    },

    /** Commit everything left uncommitted in the workspace (never the linked node_modules). → { committed } | { error } */
    async commit({ workspace: w, message }) {
      const add = await run(w.path, ['add', '-A', '--', '.', ':(exclude)node_modules']);
      if (!add.ok) return { error: `git add failed: ${lastLine(add.stderr)}` };
      const staged = await run(w.path, ['diff', '--cached', '--name-only']);
      const files = staged.stdout.trim().split('\n').filter(Boolean);
      if (!files.length) return { committed: 0 };
      const c = await run(w.path, ['commit', '-q', '-m', message]);
      return c.ok ? { committed: files.length, files } : { error: `git commit failed: ${lastLine(c.stderr)}` };
    },

    /**
     * Before a merge (2026-12-26): the node_modules link `prepare` made, when the branch holds it,
     * is taken out of git in one more commit. The app's own commit never adds it, but an agent's
     * `git add -A` does ("node_modules/" in a .gitignore matches a directory, not a link), and a
     * merge then puts the link where the project's ignored node_modules directory is: a link to
     * itself, and nothing in the project runs. A node_modules the project itself tracks is left.
     * → { left: boolean } | { error }
     */
    async leaveOutLink({ folder, workspace: w }) {
      const root = await top(folder);
      const mine = await run(w.path, ['ls-tree', 'HEAD', '--', 'node_modules']);
      if (!mine.ok || !/^120000 /.test(mine.stdout)) return { left: false };
      const theirs = await run(root, ['ls-tree', 'HEAD', '--', 'node_modules']);
      if (theirs.stdout.trim()) return { left: false };
      const rm = await run(w.path, ['rm', '-q', '--cached', '--', 'node_modules']);
      if (!rm.ok) return { error: `git rm failed: ${lastLine(rm.stderr)}` };
      const c = await run(w.path, ['commit', '-q', '-m', 'Leave out the node_modules link']);
      return c.ok ? { left: true } : { error: `git commit failed: ${lastLine(c.stderr)}` };
    },

    /**
     * Before a merge (#5): files the branch adds that are compiled programs or object files
     * (services/compiledFiles.js, by header) are taken out of git in one more commit — they stay on
     * disk in the workspace, which is removed. Changed files the project already tracks are left.
     * → { files: [path…] } (empty: nothing taken out) | { error }
     */
    async leaveOutCompiled({ folder, workspace: w }) {
      const root = await top(folder);
      const base = (await run(root, ['rev-parse', 'HEAD'])).stdout.trim();
      if (!base) return { files: [] };
      const added = await run(w.path, ['diff', '--diff-filter=A', '--name-only', '-z', `${base}...HEAD`]);
      if (!added.ok) return { files: [] };
      const files = added.stdout.split('\0').filter(Boolean).filter(f => compiledFileKind(join(w.path, f)));
      if (!files.length) return { files: [] };
      const rm = await run(w.path, ['rm', '-q', '--cached', '--', ...files]);
      if (!rm.ok) return { error: `git rm failed: ${lastLine(rm.stderr)}` };
      const shown = files.slice(0, 8).join(', ') + (files.length > 8 ? `, and ${files.length - 8} more` : '');
      const c = await run(w.path, ['commit', '-q', '-m', `Leave out compiled files: ${shown}`]);
      return c.ok ? { files } : { error: `git commit failed: ${lastLine(c.stderr)}` };
    },

    /** Remove a workspace whatever it holds; its branch too unless `keepBranch`. → { discarded } | { error } */
    async discard({ folder, workspace: w, keepBranch = false }) {
      const root = await top(folder);
      if (existsSync(w.path)) {
        const nm = join(w.path, 'node_modules');
        try { if (lstatSync(nm).isSymbolicLink()) unlinkSync(nm); } catch { /* none there */ }
        const rm = await run(root, ['worktree', 'remove', '--force', w.path]);
        if (!rm.ok) return { error: `git worktree remove failed: ${lastLine(rm.stderr)}` };
      } else {
        await run(root, ['worktree', 'prune']);
      }
      if (keepBranch) return { discarded: true, branchKept: w.label };
      const del = await run(root, ['branch', '-D', w.label]);
      return { discarded: true, branchDeleted: del.ok };
    },

    /**
     * A report-only agent's finished workspace (#6, 2026-12-14): the worktree is removed, its branch
     * renamed to report/<name>-<time> and kept, unmerged, for whoever wants its files; then that agent's
     * report branches beyond the newest `keep` are deleted — merged ones with -d, the rest with -D (they
     * are only ever this app's report copies; a report's findings are in the agent's answer).
     * → { branch, deleted } | { error }
     */
    async keepReport({ folder, workspace: w, keep = 3, now = new Date() }) {
      const root = await top(folder);
      const gone = await this.discard({ folder, workspace: w, keepBranch: true });
      if (gone.error) return gone;
      const agent = w.name.replace(/-\d+$/, '');          // tester-3 → tester: kept per agent
      const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);   // 20261214-153012
      // for-each-ref matches whole path parts only: list report/ and pick this agent's by name.
      const list = async () => (await run(root, ['for-each-ref', '--format=%(refname:short)', `refs/heads/${REPORT_PREFIX}`])).stdout
        .split('\n').map(x => x.trim()).filter(b => b.startsWith(`${REPORT_PREFIX}${agent}-`) && /^\d{8}-\d{6}(-\d+)?$/.test(b.slice(REPORT_PREFIX.length + agent.length + 1)));   // not tester-2's for tester
      // Newest first by the name's own time and suffix (commit times tie within a second). A new
      // name takes the suffix after the highest in use at that second, never a freed lower one.
      const order = (b) => { const m = /-(\d{8}-\d{6})(?:-(\d+))?$/.exec(b); return m ? `${m[1]}-${String(m[2] || 1).padStart(3, '0')}` : ''; };
      const base = `${REPORT_PREFIX}${agent}-${stamp}`;
      const used = (await list()).filter(b => b === base || b.startsWith(`${base}-`)).map(b => Number(/-(\d+)$/.exec(b.slice(base.length))?.[1] || 1));
      let branch = null;
      for (let k = used.length ? Math.max(...used) + 1 : 1, tries = 0; tries < 20 && !branch; k++, tries++) {
        const name = k > 1 ? `${base}-${k}` : base;
        if ((await run(root, ['branch', '-m', w.label, name])).ok) branch = name;
      }
      if (!branch) return { branch: w.label, deleted: [] };
      const mine = (await list()).filter(order).sort((a, b) => order(b).localeCompare(order(a)));
      const deleted = [];
      for (const b of mine.slice(keep)) {
        if (b === branch) continue;
        if ((await run(root, ['branch', '-d', b])).ok || (await run(root, ['branch', '-D', b])).ok) deleted.push(b);
      }
      return { branch, deleted };
    },

    /**
     * Delete every report branch of the agent a report branch belongs to (`branch` names one:
     * report/tester-20261214-185909 → all report/tester-<time> ones, not tester-2's). Used when the
     * agent After a report-only one settles the work as DONE: what adds coverage is in the project,
     * the rest is not wanted. → { deleted } | { error }
     */
    async dropReports({ folder, branch }) {
      const m = new RegExp(`^${REPORT_PREFIX}(.+)-\\d{8}-\\d{6}(-\\d+)?$`).exec(String(branch || ''));
      if (!m) return { error: `${branch} is not a report branch.` };
      const root = await top(folder);
      const agent = m[1];
      const mine = (await run(root, ['for-each-ref', '--format=%(refname:short)', `refs/heads/${REPORT_PREFIX}`])).stdout
        .split('\n').map(x => x.trim()).filter(b => b.startsWith(`${REPORT_PREFIX}${agent}-`) && /^\d{8}-\d{6}(-\d+)?$/.test(b.slice(REPORT_PREFIX.length + agent.length + 1)));
      const deleted = [];
      for (const b of mine) if ((await run(root, ['branch', '-D', b])).ok) deleted.push(b);
      return { deleted };
    },

    /** Remove a finished workspace: only when its work is merged and nothing is left uncommitted. */
    async release({ folder, workspace: w }) {
      const root = await top(folder);
      if (w.unmerged) return { error: `${w.label} has ${w.unmerged} commit(s) not merged into the project: integrate it first, or merge it yourself.` };
      if (w.uncommitted) return { error: `${w.path} has ${w.uncommitted} uncommitted file(s): they would be lost. Commit or remove them first.` };
      if (!w.missing) {
        const nm = join(w.path, 'node_modules');
        try { if (lstatSync(nm).isSymbolicLink()) unlinkSync(nm); } catch { /* none there; git refuses below if anything else is left */ }
        const rm = await run(root, ['worktree', 'remove', w.path]);
        if (!rm.ok) return { error: `git worktree remove failed: ${lastLine(rm.stderr)}` };
      } else {
        await run(root, ['worktree', 'prune']);
      }
      const del = await run(root, ['branch', '-d', w.label]);
      return { released: true, path: w.path, branchDeleted: del.ok, note: del.ok ? undefined : `The branch ${w.label} was kept: ${lastLine(del.stderr)}` };
    },
  };
}

export default createGitProvider();
