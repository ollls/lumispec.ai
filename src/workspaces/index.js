/**
 * Workspace providers: how a run of an agent gets a folder of its own, so copies of one agent can
 * work side by side, and how their work comes back into the project.
 *
 * The model never chooses a provider. The app picks one per project folder (an agent's
 * `workspace` setting, chosen in the Agents editor: auto, or a provider id), prepares the
 * workspace before the run starts and closes it when the run ends.
 *
 * Who offers providers: workspace plugins. A plugin registers its providers here when it is loaded
 * (registerWorkspacePlugin()) with a function saying which of them are switched on now. The agents
 * code asks this registry — never a particular plugin — so another workspace plugin can be added
 * beside the Workspaces plugin (git worktrees) and its providers appear in the editor and are found
 * at run time with no change to the agents code.
 *
 * A provider is a module `provider-<id>.js` in this folder, found at startup (drop one in, restart):
 *   id, label, description
 *   status()                      → { ok, text }                 (card)
 *   detect(folder)                → { ok } | { ok: false, reason }
 *   prepare({ folder, agentId })  → { provider, name, path, label, base, note } | { error }
 *   list({ folder })              → [{ provider, name, path, label, unmerged, uncommitted, missing }]
 *   diff({ folder, workspace })   → { commits, files, diff }
 *   integrate({ folder, workspace }) → { merged, ... } | { error, conflicts?, dirty? }
 *   release({ folder, workspace })   → { released, ... } | { error }
 *   commit({ workspace, message })   → { committed, files? } | { error }
 *   discard({ folder, workspace, keepBranch? }) → { discarded } | { error }
 *   readiness({ folder, paths })  → { provider, label, repo, hasCommit, pending, others, ready } | null   (optional)
 *   prepareProject({ folder, paths, includeOthers?, message? }) → { initialized, committed, files, others } | { error }   (optional)
 * First provider: git worktrees (provider-git.js).
 *
 * Workspaces are invisible to the model and the chat (docs/dev/AGENTS_DESIGN.md, "Decision 2026-12-11: workspaces
 * are invisible"): the app makes one before a run, and closeWorkspace() brings the work into the
 * project and removes it when the run ends. The Workspaces card still shows the providers and the
 * workspaces in use.
 */
import { readdirSync } from 'fs';
import { dirname } from 'path';
import { fileURLToPath } from 'url';

const here = dirname(fileURLToPath(import.meta.url));
const files = readdirSync(here).filter(f => /^provider-[\w-]+\.js$/.test(f)).sort();
export const PROVIDERS = (await Promise.all(files.map(f => import(`./${f}`).then(m => m.default)))).filter(p => p?.id);

/**
 * The registry of workspace plugins: group → { group, label, providers(), enabled() }.
 * providers() → the provider objects it offers; enabled() → ids of those usable now (none while the
 * plugin is off). A provider id belongs to one plugin; a second registration of an id is ignored.
 */
const plugins = new Map();

export function registerWorkspacePlugin({ group, label = group, providers, enabled }) {
  if (!group || typeof providers !== 'function' || typeof enabled !== 'function') throw new Error('registerWorkspacePlugin needs group, providers() and enabled()');
  plugins.set(group, { group, label, providers, enabled });
}

/** Every registered provider with the plugin that offers it: [{ provider, group, plugin }]. */
export function registeredProviders() {
  const out = [];
  const seen = new Set();
  for (const p of plugins.values()) {
    for (const provider of p.providers() || []) {
      if (!provider?.id || seen.has(provider.id)) continue;
      seen.add(provider.id);
      out.push({ provider, group: p.group, plugin: p.label });
    }
  }
  return out;
}

/** Ids of the registered providers usable now, across workspace plugins. */
export async function enabledProviderIds() {
  const ids = [];
  for (const p of plugins.values()) ids.push(...await Promise.resolve(p.enabled()).catch(() => []));
  return [...new Set(ids)];
}

/**
 * Project preparation (2026-12-19): the first enabled provider that offers it (readiness +
 * prepareProject) — none while every workspace plugin is off, so the Agents panel then shows only
 * the manual steps. The Agents code asks here, never a provider by name.
 */
export async function projectPreparer({ providers = registeredProviders().map(r => r.provider), enabled } = {}) {
  const on = enabled || await enabledProviderIds();
  return providers.find(p => on.includes(p.id) && typeof p.readiness === 'function' && typeof p.prepareProject === 'function') || null;
}
/** What the project still needs (the preparer's readiness), or null when no provider prepares. */
export async function projectReadiness({ folder, paths, ...opts }) {
  const p = await projectPreparer(opts);
  return p ? await p.readiness({ folder, paths }).catch(() => null) : null;
}
/** How many commits a project file is behind (PROJECT.md reminder), through the preparer. → { tracked, since } | null. */
export async function projectFileAge({ folder, path, ...opts }) {
  const p = await projectPreparer(opts);
  return p?.fileAge ? await p.fileAge({ folder, path }).catch(() => null) : null;
}
/** Prepares the project through the preparer. → its result, or { error } when none is on. */
export async function prepareProjectFolder({ folder, paths, includeOthers = false, ...opts }) {
  const p = await projectPreparer(opts);
  if (!p) return { error: 'No workspace provider can prepare the project: turn on the Workspaces plugin (Plugins), or follow the steps by hand.' };
  return p.prepareProject({ folder, paths, includeOthers });
}

/** The agent setting: off (works in its project folder, as before), auto, or a provider id. */
export const WORKSPACE_OFF = 'off';
export const WORKSPACE_AUTO = 'auto';
export const workspaceChoices = (providers = registeredProviders().map(r => r.provider)) => [WORKSPACE_OFF, WORKSPACE_AUTO, ...providers.map(p => p.id)];

/**
 * Which provider serves `folder` for an agent's `choice`, among the providers switched on.
 * → { provider } or { provider: null, reason }.
 */
export async function resolveProvider(choice, folder, { providers = registeredProviders().map(r => r.provider), enabled } = {}) {
  enabled = enabled ?? await enabledProviderIds();
  if (!choice || choice === WORKSPACE_OFF) return { provider: null, reason: 'its workspace setting is off' };
  if (!folder) return { provider: null, reason: 'it has no project folder (and SOURCE_DIR is not set)' };
  const on = providers.filter(p => enabled.includes(p.id));
  const candidates = choice === WORKSPACE_AUTO ? on : on.filter(p => p.id === choice);
  if (!candidates.length) {
    const p = providers.find(x => x.id === choice);
    return { provider: null, reason: choice === WORKSPACE_AUTO
      ? 'no workspace provider is switched on (Plugins)'
      : p ? `the ${p.label} provider is switched off (Plugins → ${pluginOf(p.id) || 'its plugin'})` : `there is no workspace provider "${choice}"` };
  }
  const reasons = [];
  for (const p of candidates) {
    const d = await p.detect(folder);
    if (d.ok) return { provider: p };
    reasons.push(d.reason);
  }
  return { provider: null, reason: reasons.join('; ') };
}

/** Every workspace of `folder`, across the providers switched on. */
export async function listWorkspaces(folder, { providers = PROVIDERS, enabled = providers.map(p => p.id) } = {}) {
  const out = [];
  for (const p of providers.filter(x => enabled.includes(x.id))) {
    if (!(await p.detect(folder)).ok) continue;
    out.push(...await p.list({ folder }));
  }
  return out;
}

/** One workspace by name, branch / label, folder path or a fragment matching exactly one. */
export function findWorkspace(list, spec) {
  const s = String(spec || '').trim();
  if (!s) return { error: 'Say which workspace (its name, e.g. "coder-1").', candidates: list.map(w => w.name) };
  const exact = list.find(w => w.name === s || w.label === s || w.path === s);
  if (exact) return { workspace: exact };
  const low = s.toLowerCase();
  const hits = list.filter(w => [w.name, w.label, w.path].some(x => String(x).toLowerCase().includes(low)));
  if (hits.length === 1) return { workspace: hits[0] };
  return { error: hits.length ? `"${s}" fits several workspaces: say which.` : `There is no workspace "${s}".`, candidates: (hits.length ? hits : list).map(w => w.name) };
}

export const providerOf = (w, providers = registeredProviders().map(r => r.provider)) => providers.find(p => p.id === w.provider);
const pluginOf = (id) => registeredProviders().find(r => r.provider.id === id)?.plugin;

// Work is brought into a project one run at a time: two runs that finish together merge in turn.
const closing = new Map();
function inTurn(key, fn) {
  const prev = closing.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  closing.set(key, next.catch(() => {}));
  return next;
}

/**
 * The end of a run that had a workspace: what a person would otherwise do by hand.
 * - ok (the run ended with an answer): commit what is left ("Work of <agent>"), merge it into the
 *   project, remove the workspace.
 * - not ok (failed, stopped, out of rounds or context with no answer): remove it, apply nothing.
 * - a conflict (or a merge git refuses): the merge is undone, the workspace removed, nothing
 *   applied, its branch kept and named in the error, so the work can be merged and the conflict
 *   settled instead of done again. Until 2026-12-14 the branch was deleted: in the abc1 run a
 *   finished persistence layer (809 lines, 39/39 tests) was thrown away over a Makefile conflict.
 * - the project has uncommitted changes the merge could mix with (a file the workspace changed too,
 *   or a merge that would not be clean): nothing applied, the workspace removed, its branch kept so
 *   the work is not lost (the caller is told how to bring it in). Changes elsewhere do not block it.
 *   A kept branch merged later is deleted when the next workspace of that project is made.
 * Reported in project terms: files, commits, never the workspace's name.
 * → { applied, files?, commits?, into?, nothing?, discarded?, error?, conflicts?, keptBranch? }
 */
/** " Its work is kept on branch <b> (<n> commits)." Pure. */
export function keptCommitsText(commits, branch) {
  const n = Number(commits) || 0;
  return ` Its work is kept on branch ${branch}${n ? ` (${n} commit${n === 1 ? '' : 's'})` : ''}.`;
}

// How many report-only branches (report/…) a project keeps; older ones are deleted (#6).
export const REPORT_BRANCHES_KEPT = 3;

/**
 * Delete all report branches of the agent `branch` (one of them) belongs to: the work they held is
 * settled — the sealed Tester answered DONE and the closer ran (plugin-agents.js checkAndClose).
 * In the folder's turn, like a close. → { deleted } | { error }
 */
export async function dropReports({ folder, branch, providers = registeredProviders().map(r => r.provider) }) {
  const provider = providers.find(p => typeof p.dropReports === 'function');
  if (!provider) return { error: 'No workspace provider keeps report branches.' };
  return inTurn(folder, () => provider.dropReports({ folder, branch }));
}

export async function closeWorkspace({ folder, workspace, ok, leftovers = true, agentName, reportOnly = false, providers = registeredProviders().map(r => r.provider) }) {
  const provider = providerOf(workspace, providers);
  if (!provider) return { applied: false, error: `The workspace provider "${workspace.provider}" is gone; nothing was applied.` };
  return inTurn(folder, async () => {
    if (!ok) {
      await provider.discard({ folder, workspace });
      return { applied: false, discarded: true };
    }
    // A run that did not finish (out of rounds, out of room) brings in only what it committed:
    // its uncommitted leftovers are half-done work, dropped with the workspace.
    const c = leftovers ? await provider.commit({ workspace, message: `Work of ${agentName}` }) : {};
    if (c.error) {
      await provider.discard({ folder, workspace });
      return { applied: false, error: `Its changes could not be committed (${c.error}); nothing was applied.` };
    }
    let now = (await provider.list({ folder })).find(w => w.name === workspace.name);
    const dropped = leftovers ? 0 : now?.uncommitted || 0;
    // Compiled files the branch adds stay out of the project (#5): in the abc1 run agents' `git add -A`
    // brought test programs into master. However they were committed — the leftovers commit above, the
    // agent's own source_git or shell — they all pass here. A report branch too (2026-12-14): it is
    // merged later by whoever brings its tests in (Closer, or a fix's Coder), and runb01's held binaries.
    // The workspace's node_modules link, when the agent's own `git add -A` committed it, stays out
    // too (2026-12-26): merged, it replaced the project's node_modules with a link to itself.
    let linkOut = false;
    if (now?.unmerged && typeof provider.leaveOutLink === 'function') {
      const ll = await provider.leaveOutLink({ folder, workspace: now });
      if (ll.error) {
        await provider.discard({ folder, workspace: now, keepBranch: true });
        return { applied: false, keptBranch: now.label, error: `The node_modules link could not be left out of ${agentName}'s work (${ll.error}); nothing was applied.${keptCommitsText(now.unmerged, now.label)}` };
      }
      linkOut = !!ll.left;
      if (linkOut) now = (await provider.list({ folder })).find(w => w.name === workspace.name);
    }
    let compiled = [];
    if (now?.unmerged && typeof provider.leaveOutCompiled === 'function') {
      const lo = await provider.leaveOutCompiled({ folder, workspace: now });
      if (lo.error) {
        await provider.discard({ folder, workspace: now, keepBranch: true });
        return { applied: false, keptBranch: now.label, error: `Compiled files could not be left out of ${agentName}'s work (${lo.error}); nothing was applied.${keptCommitsText(now.unmerged, now.label)}` };
      }
      compiled = lo.files || [];
      if (compiled.length) now = (await provider.list({ folder })).find(w => w.name === workspace.name);
    }
    const withCompiled = (o) => (compiled.length ? { ...o, compiledLeftOut: compiled } : o);
    if (!now || !now.unmerged) {
      await provider.discard({ folder, workspace });
      return { applied: false, nothing: true, ...(reportOnly ? { reportOnly: true } : {}), ...(dropped ? { dropped } : {}) };
    }
    const d = await provider.diff({ folder, workspace: now });
    if ((compiled.length || linkOut) && !(d.names || []).length) {   // it added nothing but compiled files (or the link)
      await provider.discard({ folder, workspace: now });
      return withCompiled({ applied: false, nothing: true, ...(dropped ? { dropped } : {}) });
    }
    // Report only (Tester, #6 in docs/dev/AGENTS_IMPROVING.md): never merged. In the abc1 run
    // every Tester's test file, Makefile edit and binaries merged into master; each next round
    // spent a call wiring in or deleting the orphan, and that kept the chat going round after round.
    if (reportOnly) {
      const k = typeof provider.keepReport === 'function'
        ? await provider.keepReport({ folder, workspace: now, keep: REPORT_BRANCHES_KEPT })
        : await provider.discard({ folder, workspace: now, keepBranch: true }).then(r => (r.error ? r : { branch: r.branchKept, deleted: [] }));
      if (k.error) return { applied: false, reportOnly: true, error: `${agentName}'s work could not be kept (${k.error}).` };
      return { applied: false, reportOnly: true, keptBranch: k.branch, files: d.names || [], commits: d.commits?.length ?? now.unmerged, ...(k.deleted?.length ? { deletedBranches: k.deleted } : {}), ...(dropped ? { dropped } : {}) };
    }
    const m = await provider.integrate({ folder, workspace: now });
    if (m.merged) {
      const r = await provider.release({ folder, workspace: { ...now, unmerged: 0, uncommitted: 0 } });
      if (r.error) await provider.discard({ folder, workspace: now });
      return withCompiled({ applied: true, files: d.names || [], commits: d.commits?.length ?? now.unmerged, into: m.into, ...(dropped ? { dropped } : {}) });
    }
    if (m.dirty) {
      await provider.discard({ folder, workspace: now, keepBranch: true });
      return withCompiled({ applied: false, keptBranch: now.label, files: d.names || [],
        error: `The project has changes not committed (${(m.files || []).slice(0, 5).join(', ')}), so ${agentName}'s work was not brought in. It is kept on branch ${now.label}: commit your changes, then merge that branch.` });
    }
    const kept = await provider.discard({ folder, workspace: now, keepBranch: true });
    const keptBranch = kept.branchKept;
    const where = keptBranch ? keptCommitsText(now.unmerged, keptBranch) : '';
    return withCompiled({ applied: false, conflicts: m.conflicts || [], files: d.names || [], ...(keptBranch ? { keptBranch } : {}),
      error: m.conflicts?.length
        ? `${agentName}'s changes to ${m.conflicts.join(', ')} conflict with changes already in the project; nothing was applied.${where}${keptBranch ? ` To bring it in, merge that branch (git merge ${keptBranch}) and settle the conflicts in ${m.conflicts.join(', ')}; do not do the work again.` : ''}`
        : `${agentName}'s work could not be brought in (${m.error}); nothing was applied.${where}` });
  });
}
