/**
 * Workspace providers: how a run of an agent gets a folder of its own, so copies of one agent can
 * work side by side, and how their work comes back into the project.
 *
 * The model never chooses a provider. The app picks one per project folder (an agent's
 * `workspace` setting: auto, or a provider id), prepares the workspace before the run starts, and
 * the `workspace` tool (plugin-workspaces.js) lists / shows / integrates / releases through
 * whichever provider owns it. Providers are switched on and off on the Workspaces card.
 *
 * A provider is a module `provider-<id>.js` in this folder, found at startup (drop one in, restart):
 *   id, label, description
 *   status()                      → { ok, text }                 (card)
 *   detect(folder)                → { ok } | { ok: false, reason }
 *   prepare({ folder, agentId })  → { provider, name, path, label, base, note } | { error }
 *   list({ folder })              → [{ provider, name, path, label, unmerged, uncommitted, missing }]
 *   diff({ folder, workspace })   → { commits, files, diff }
 *   integrate({ folder, workspace }) → { merged, ... } | { error, conflicts? }
 *   release({ folder, workspace })   → { released, ... } | { error }
 * First provider: git worktrees (provider-git.js).
 */
import { readdirSync } from 'fs';
import { dirname } from 'path';
import { fileURLToPath } from 'url';

const here = dirname(fileURLToPath(import.meta.url));
const files = readdirSync(here).filter(f => /^provider-[\w-]+\.js$/.test(f)).sort();
export const PROVIDERS = (await Promise.all(files.map(f => import(`./${f}`).then(m => m.default)))).filter(p => p?.id);

/** The agent setting: off (works in its project folder, as before), auto, or a provider id. */
export const WORKSPACE_OFF = 'off';
export const WORKSPACE_AUTO = 'auto';
export const workspaceChoices = (providers = PROVIDERS) => [WORKSPACE_OFF, WORKSPACE_AUTO, ...providers.map(p => p.id)];

/**
 * Which provider serves `folder` for an agent's `choice`, among the providers switched on.
 * → { provider } or { provider: null, reason }.
 */
export async function resolveProvider(choice, folder, { providers = PROVIDERS, enabled = providers.map(p => p.id) } = {}) {
  if (!choice || choice === WORKSPACE_OFF) return { provider: null, reason: 'its workspace setting is off' };
  if (!folder) return { provider: null, reason: 'it has no project folder (and SOURCE_DIR is not set)' };
  const on = providers.filter(p => enabled.includes(p.id));
  const candidates = choice === WORKSPACE_AUTO ? on : on.filter(p => p.id === choice);
  if (!candidates.length) {
    const p = providers.find(x => x.id === choice);
    return { provider: null, reason: choice === WORKSPACE_AUTO
      ? 'no workspace provider is switched on (Plugins → Workspaces)'
      : p ? `the ${p.label} provider is switched off (Plugins → Workspaces)` : `there is no workspace provider "${choice}"` };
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

export const providerOf = (w, providers = PROVIDERS) => providers.find(p => p.id === w.provider);
