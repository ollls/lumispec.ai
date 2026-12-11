/**
 * Workspaces (dev3): the card that shows and switches the workspace providers (src/workspaces/),
 * and the `workspace` tool a coordinator uses to look at, integrate and release the workspaces its
 * team's runs worked in.
 *
 * The provider is never the model's choice: an agent's `workspace` setting (off / auto / a provider
 * id) and this card decide it, and the app prepares the workspace before the run starts
 * (plugin-agents.js). The tool is the same whatever provider stands behind a workspace.
 *
 * - integrate and release change the project: they ask for approval unless Autorun is on, like a
 *   local git write. release refuses a workspace with unmerged or uncommitted work.
 * - The card lists the workspaces of every project folder an agent uses (and SOURCE_DIR); the ✕ on
 *   a row releases it (same refusals).
 */
import { createHash } from 'crypto';
import { existsSync, statSync } from 'fs';
import { isAbsolute, resolve as resolvePath } from 'path';
import config from '../config.js';
import { readPluginConfig, toolCatalog } from './index.js';
import { listAgents, modelOptions, expandHome } from '../services/agents.js';
import { projectRoot } from './plugin-source.js';
import { PROVIDERS, listWorkspaces, findWorkspace, providerOf } from '../workspaces/index.js';

const GROUP = 'workspaces';
export const DEFAULTS = { enabled: false, ...Object.fromEntries(PROVIDERS.map(p => [p.id, true])) };

const cache = { cfg: { ...DEFAULTS }, rows: [], status: {}, at: 0 };

async function readCfg() {
  cache.cfg = { ...DEFAULTS, ...((await readPluginConfig())[GROUP] || {}) };
  return cache.cfg;
}

/** Ids of the providers that may be used now: none while the plugin is off. */
export async function enabledProviderIds() {
  const cfg = await readCfg();
  return cfg.enabled ? PROVIDERS.filter(p => cfg[p.id] !== false).map(p => p.id) : [];
}

/**
 * The project folders whose workspaces the card shows and the chat's tool searches: every agent's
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

async function approve(context, text) {
  if (context?.autorun) return null;
  if (typeof context?.confirmFn !== 'function') return { error: 'This changes the project and needs the user\'s approval; no approval prompt is available here.' };
  const ok = await context.confirmFn(text);
  return ok ? null : { error: 'The user did not approve it.' };
}

const describeRow = (w) => [
  w.unmerged ? `${w.unmerged} commit(s) not merged` : 'merged (nothing new)',
  w.uncommitted ? `${w.uncommitted} uncommitted file(s)` : null,
  w.missing ? 'folder missing' : null,
].filter(Boolean).join(', ');

/**
 * Where the tool looks. Inside an agent run: that run's project only (a coordinator works on its own
 * project). In the chat: its own project first, then every project folder the card lists — a
 * workspace belongs to the agent's project, not to the chat's, and on 2026-12-11 the chat (having
 * told Lead it would integrate) got "There is no workspace coder-1" from /home/ols/lumispec.ai while
 * the work sat in ~/mdcheck-coder-1, then asked to switch projects and was refused.
 */
export function toolFolders(context = {}, known = projectFolders) {
  const own = projectRoot(context);
  if (context.projectDir) return own ? [own] : [];
  return [...new Set([own, ...known()].filter(Boolean))];
}

export async function runWorkspaceTool(args, context = {}, { enabled = enabledProviderIds, providers = PROVIDERS, folders = projectFolders } = {}) {
  const searched = toolFolders(context, folders);
  if (!searched.length) return { error: 'No project folder: SOURCE_DIR is not set and this context has none.' };
  const on = await enabled();
  if (!on.length) return { error: 'No workspace provider is switched on (Plugins → Workspaces).' };
  let all = [];
  for (const f of searched) {
    for (const w of await listWorkspaces(f, { providers, enabled: on }).catch(() => [])) all.push({ ...w, folder: f });
  }
  // project: narrow to one project folder (full path, or a fragment such as "mdcheck").
  const proj = String(args.project || '').trim();
  if (proj) {
    const full = resolvePath(expandHome(proj));
    // A folder named by its full path is searched even when no agent lists it (the user named it).
    if (!context.projectDir && isAbsolute(expandHome(proj)) && !searched.includes(full) && existsSync(full) && statSync(full).isDirectory()) {
      searched.push(full);
      for (const w of await listWorkspaces(full, { providers, enabled: on }).catch(() => [])) all.push({ ...w, folder: full });
    }
    const hit = searched.filter(f => f === full || f.toLowerCase().includes(proj.toLowerCase()));
    if (hit.length !== 1) return { error: hit.length ? `"${proj}" fits several projects: ${hit.join(', ')}.` : `No project "${proj}" among ${searched.join(', ')}.` };
    all = all.filter(w => w.folder === hit[0]);
  }
  const folder = searched[0];
  const action = String(args.action || 'list').trim();
  const many = new Set(all.map(w => w.folder)).size > 1;
  const nameOf = (w) => many ? `${w.name} (${w.folder})` : w.name;

  if (action === 'list') {
    const shown = proj ? [...new Set(all.map(w => w.folder))] : searched;
    return {
      project: shown.length === 1 ? shown[0] : shown,
      workspaces: all.map(w => ({ name: w.name, project: w.folder, provider: w.provider, label: w.label, path: w.path, unmergedCommits: w.unmerged, uncommittedFiles: w.uncommitted, ...(w.missing ? { missing: true } : {}) })),
      _markdown: all.length
        ? `**Workspaces**\n\n| Name | Project | Where | State |\n|---|---|---|---|\n${all.map(w => `| ${w.name} | \`${w.folder}\` | ${w.label} · \`${w.path}\` | ${describeRow(w)} |`).join('\n')}`
        : `No workspaces in ${shown.join(', ')}.`,
    };
  }
  if (!['diff', 'integrate', 'release'].includes(action)) return { error: `Unknown action "${action}": use list, diff, integrate or release.` };
  const spec = String(args.name ?? args.workspace ?? '').trim();
  const same = all.filter(w => w.name === spec || w.label === spec);
  if (same.length > 1) {
    return { error: `Several projects have a workspace "${spec}": add "project" (one of ${[...new Set(same.map(w => w.folder))].join(', ')}).`, workspaces: same.map(nameOf) };
  }
  const pick = findWorkspace(all, spec);
  if (pick.error) return { error: pick.error, workspaces: all.length ? all.map(nameOf) : [], searched };
  const w = pick.workspace;
  const provider = providerOf(w, providers);
  const wFolder = w.folder || folder;

  if (action === 'diff') {
    const d = await provider.diff({ folder: wFolder, workspace: w });
    return { workspace: w.name, label: w.label, ...d, _markdown: `**${w.name}** (${w.label}) — ${d.commits.length} commit(s)\n\n\`\`\`\n${d.files || 'no changes'}\n\`\`\`` };
  }
  if (action === 'integrate') {
    if (!w.unmerged) return { merged: false, workspace: w.name, note: `Nothing to merge: ${w.label} has no commits that are not already in the project.` };
    const no = await approve(context, `Integrate workspace "${w.name}" into ${wFolder}: merge ${w.label} (${w.unmerged} commit(s)).`);
    if (no) return no;
    const r = await provider.integrate({ folder: wFolder, workspace: w });
    return { workspace: w.name, project: wFolder, label: w.label, ...r };
  }
  // release
  if (w.unmerged || w.uncommitted) return { error: `Workspace "${w.name}" still holds work (${describeRow(w)}): integrate it first. Nothing was removed.` };
  const no = await approve(context, `Remove workspace "${w.name}": ${w.path} and its branch ${w.label} (its work is merged).`);
  if (no) return no;
  const r = await provider.release({ folder: wFolder, workspace: w });
  return { workspace: w.name, project: wFolder, ...r };
}

export default {
  group: GROUP,
  label: 'Workspaces',
  description: 'Lets several runs of one agent work at the same time, each in a workspace of its own made from the project, and brings their work back. Which providers may be used is set here; each agent chooses off / auto / a provider in its Project folder settings. Adds the "workspace" tool (list, diff, integrate, release) for a coordinator or the chat.',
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
      emptyText: 'None. They appear when an agent whose workspace setting is on runs.',
      search: true,
      deletable: true,   // ✕ → listDelete(id): releases it, only when merged and clean
      items: cache.rows.map(w => ({
        id: w.id,
        title: w.name,
        text: `${w.label} · ${w.path} · ${describeRow(w)}`,
        meta: w.provider,
        ...(w.unmerged || w.uncommitted ? { flag: 'has work', flagTip: 'Not merged or not committed: integrate it (workspace tool, or merge by hand) before removing it.' } : {}),
      })),
    },
  }),

  configChanged: async (current) => { cache.cfg = { ...DEFAULTS, ...current }; return {}; },

  listDelete: async (id) => {
    await refresh();
    const w = cache.rows.find(r => r.id === id);
    if (!w) return { error: 'That workspace is no longer there.' };
    if (w.unmerged || w.uncommitted) return { error: `"${w.name}" still holds work (${describeRow(w)}). Merge it first; nothing was removed.` };
    const r = await providerOf(w).release({ folder: w.folder, workspace: w });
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

  routing: ['- Workspaces of a project (agents\' copies): list / diff / integrate / release them → use "workspace"'],

  tools: {
    workspace: {
      description: 'The workspaces your team\'s runs worked in (each run of an agent whose workspace setting is on gets one, made from the project folder). action: "list" (default; each with its unmerged commits and uncommitted files), "diff" (what one changed: commits, files, diff), "integrate" (bring its work into the project: a merge; a conflict is undone and reported), "release" (remove one whose work is integrated). name = the workspace\'s name from list, e.g. "coder-1". In the chat it also finds the workspaces of the agents\' project folders; project = one folder (path or a fragment such as its name) when two projects have a workspace of that name.',
      parameters: { action: 'string', name: 'string', project: 'string' },
      execute: (args, context) => runWorkspaceTool(args, context),
    },
  },
};
