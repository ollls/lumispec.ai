/**
 * Workspaces (dev3): the card that shows and switches the workspace providers (src/workspaces/)
 * and lists the workspaces that exist now.
 *
 * The provider is never the model's choice: an agent's `workspace` setting (off / auto / a provider
 * id) and this card decide it. The app makes a workspace before a run starts and closes it when the
 * run ends — the work brought into the project, the workspace removed (plugin-agents.js,
 * closeWorkspace()). Neither the model nor the user handles one (AGENTS.MD, "Decision 2026-12-11:
 * workspaces are invisible"); until that day this plugin also gave the model a `workspace` tool
 * (list / diff / integrate / release).
 *
 * - The card lists the workspaces of every project folder an agent uses (and SOURCE_DIR): normally
 *   only those of runs going on now. The ✕ on a row removes a leftover one, only when its work is
 *   merged and nothing is uncommitted.
 * - A provider is a module of src/workspaces/: another one (another plugin's way of making a
 *   separate copy of a project) can take over without the agents noticing.
 */
import { createHash } from 'crypto';
import config from '../config.js';
import { readPluginConfig, toolCatalog } from './index.js';
import { listAgents, modelOptions, expandHome } from '../services/agents.js';
import { PROVIDERS, listWorkspaces, providerOf, registerWorkspacePlugin } from '../workspaces/index.js';

const GROUP = 'workspaces';
export const DEFAULTS = { enabled: false, ...Object.fromEntries(PROVIDERS.map(p => [p.id, true])) };

const cache = { cfg: { ...DEFAULTS }, rows: [], status: {}, at: 0 };

async function readCfg() {
  cache.cfg = { ...DEFAULTS, ...((await readPluginConfig())[GROUP] || {}) };
  return cache.cfg;
}

/** Ids of this plugin's providers that may be used now: none while the plugin is off. */
export async function enabledProviderIds() {
  const cfg = await readCfg();
  return cfg.enabled ? PROVIDERS.filter(p => cfg[p.id] !== false).map(p => p.id) : [];
}

// Offered to the agents through the registry (src/workspaces/index.js), never by import: the agents
// code finds this plugin's providers, and any other workspace plugin's, the same way.
registerWorkspacePlugin({ group: GROUP, label: 'Workspaces', providers: () => PROVIDERS, enabled: enabledProviderIds });

/**
 * The project folders whose workspaces the card shows: every agent's
 * project folder, and SOURCE_DIR. Not only those of agents whose own workspace setting is on: the
 * workspaces of a team are made in the coordinator's project by members that have no project of
 * their own (2026-12-11: Lead Claude in ~/mdcheck, Coder with "auto" and no folder — ~/mdcheck was
 * on no list, so neither the card nor the chat saw coder-1 and coder-2).
 */
function projectFolders() {
  const set = new Set();
  let agents = [];
  try { agents = listAgents({ tools: toolCatalog(), models: modelOptions() }); } catch { /* no agents folder */ }
  for (const a of agents) if (a.project) set.add(expandHome(a.project));
  if (config.sourceDir) set.add(config.sourceDir);
  return [...set];
}

const rowId = (folder, name) => createHash('sha1').update(`${folder}\0${name}`).digest('hex').slice(0, 12);

async function refresh() {
  const enabled = await enabledProviderIds();
  for (const p of PROVIDERS) cache.status[p.id] = await p.status().catch(e => ({ ok: false, text: e.message }));
  const rows = [];
  for (const folder of projectFolders()) {
    for (const w of await listWorkspaces(folder, { enabled }).catch(() => [])) rows.push({ ...w, folder, id: rowId(folder, w.name) });
  }
  cache.rows = rows;
  cache.at = Date.now();
}

const describeRow = (w) => [
  w.unmerged ? `${w.unmerged} commit(s) not merged` : 'merged (nothing new)',
  w.uncommitted ? `${w.uncommitted} uncommitted file(s)` : null,
  w.missing ? 'folder missing' : null,
].filter(Boolean).join(', ');

export default {
  group: GROUP,
  label: 'Workspaces',
  description: 'Lets several runs of one agent work at the same time, each in a workspace of its own made from the project; when a run ends its work is brought into the project and the workspace removed, by itself. Which providers may be used is set here; each agent chooses off / auto / a provider in its Project folder settings.',
  dependencies: ['agents'],
  defaults: DEFAULTS,
  beforeCard: refresh,

  configUi: () => ({
    fields: PROVIDERS.map(p => ({
      key: p.id, label: p.label, type: 'boolean',
      note: `${p.description}${cache.status[p.id] ? ` — ${cache.status[p.id].text}` : ''}`,
    })),
    list: {
      title: 'Workspaces in use',
      emptyText: 'None. A workspace exists only while a run of an agent whose workspace setting is on is working in it.',
      search: true,
      deletable: true,   // ✕ → listDelete(id): releases it, only when merged and clean
      items: cache.rows.map(w => ({
        id: w.id,
        title: w.name,
        text: `${w.label} · ${w.path} · ${describeRow(w)}`,
        meta: w.provider,
        ...(w.unmerged || w.uncommitted ? { flag: 'has work', flagTip: 'Not merged or not committed. While a run is working in it this is normal; a leftover one is merged by hand (its branch) before removing it.' } : {}),
      })),
    },
  }),

  configChanged: async (current) => { cache.cfg = { ...DEFAULTS, ...current }; return {}; },

  listDelete: async (id) => {
    await refresh();
    const w = cache.rows.find(r => r.id === id);
    if (!w) return { error: 'That workspace is no longer there.' };
    if (w.unmerged || w.uncommitted) return { error: `"${w.name}" still holds work (${describeRow(w)}). Merge it first; nothing was removed.` };
    const r = await providerOf(w, PROVIDERS).release({ folder: w.folder, workspace: w });
    await refresh();
    return r.error ? { error: r.error } : { ok: true, message: `Removed workspace "${w.name}" (${w.path}).` };
  },

  cardStatus: () => {
    const on = PROVIDERS.filter(p => cache.cfg[p.id] !== false);
    const held = cache.rows.filter(w => w.unmerged || w.uncommitted).length;
    const bad = on.filter(p => cache.status[p.id] && !cache.status[p.id].ok);
    const text = `${on.length ? `Providers on: ${on.map(p => p.label).join(', ')}` : 'No provider on: agents with a workspace setting run one at a time in their project folder'}`
      + ` · ${cache.rows.length} workspace${cache.rows.length === 1 ? '' : 's'}${held ? ` (${held} with work not merged)` : ''}`
      + (bad.length ? ` · ${bad.map(p => `${p.label}: ${cache.status[p.id].text}`).join('; ')}` : '');
    return { ok: !bad.length && on.length > 0, text };
  },

  tools: {},
};
