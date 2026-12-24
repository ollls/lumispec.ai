/**
 * Agents, step 4 (docs/dev/AGENTS_DESIGN.md): the agent store. One markdown file per agent under data/agents/,
 * editable by hand:
 *
 *   ---
 *   name: Researcher
 *   description: Finds and reads web pages on a question and reports what they say, with sources.
 *   useWhen: questions that need several pages read and compared   (optional; the chat's routing hint)
 *   notFor: a single page the user named                          (optional)
 *   model: main                  (main = the chat's model at the time; else a Models entry id — `llama`,
 *                                 `claude`, saved before Models, name the first entry of that type)
 *   tools: web_search, web_fetch (empty = no tools)
 *   maxRounds: 8
 *   resultChars: 8000
 *   tellLimits: true             (the app tells the agent its answer length and tool rounds)
 *   think: false                 (the model's reasoning; switched only where the model canThink())
 *   unattended: true             (only when on: nobody answers its STOP questions, Unattended switch or not)
 *   enabled: true
 *   team: coder, tester          (only on a coordinator: the agents it may hand tasks to, by id)
 *   teamCalls: 12                (only on a coordinator, when not 6: its calls to the team in one run, 1–100)
 *   offeredTo: team              (only when the chat must not call it: other agents only — coordinators, Before / After)
 *   before: planner              (only when set: an agent run first, on the task as the caller wrote it)
 *   beforeReplaces: true         (only when on: its answer replaces the task instead of following it)
 *   after: tester                (only when set: an agent run last, on the same task)
 *   afterReplaces: true          (only when on: it gets this agent's answer, and its answer replaces it)
 *   tellBeforeAfter: false       (only when off: this agent and its caller are not told about Before / After)
 *   project / testCommand        (retired 2026-12-12: ignored on read, dropped on save — an agent works in the project folder)
 *   workspace: auto              (only when set: each run in a workspace of its own — auto or a provider id)
 *   reportOnly: true             (only when on, with a workspace: its work is never brought into the project; its branch is kept and named)
 *   checked: true                (only when on: the sealed Tester checks its work; then Closing on DONE, then After — services/tester/)
 *   closing: closer              (only when set, on a checked agent: the closer run on DONE — a Closer-marked agent's id, or none; blank = the only closer)
 *   closer: true                 (only when on: a Closer — run on the Tester's DONE from a checked agent's Closing; always a workspace, other agents only)
 *   app: designer                (only on an app agent: see APP_AGENT_KINDS)
 *   builtin: lead                (only on a built-in agent: see services/builtinAgents.js)
 *   created: 2026-12-09T19:00:00.000Z
 *   updated: 2026-12-09T19:00:00.000Z
 *   ---
 *
 *   You are a careful web researcher. …   (the agent's prompt: everything after the frontmatter)
 *
 * The id is the file name, fixed at creation (renaming an agent keeps its file). Every way an
 * agent changes — the REST routes, a hand-edited file, later "create an agent" from chat — goes
 * through validateAgent(): hard errors refuse a save; warnings (a tool whose plugin is off now, a
 * backend not configured) are stored and shown. Model choices come from the model registry
 * (backendOptions()), so a new backend appears here with no change. Synchronous like memory.js;
 * every function takes the root directory so the tests run against a temp directory.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, rmSync, existsSync, statSync } from 'fs';
import { resolve, dirname, join, isAbsolute } from 'path';
import { homedir } from 'os';
import { fileURLToPath } from 'url';
import { parseFrontmatter } from './frontmatter.js';
import config from '../config.js';
import { PROJECT_AGENTS_DIR, agentsFolderOf } from './projectAgents.js';
import { AGENT_DEFAULTS, MAX_AGENT_ROUNDS, MIN_RESULT_CHARS, MAX_RESULT_CHARS, AGENT_TOOL, MAX_TEAM, MAX_TEAM_CALLS, MAX_TEAM_CALLS_LIMIT } from './agentLoop.js';
import { clientFor, backendOptions } from './models/index.js';
import { registeredProviders } from '../workspaces/index.js';
import { BUILTINS, BUILTIN_ORDER, BUILTIN_PREVIOUS, LINK_FIELDS, builtinChanges, builtinLinks } from './builtinAgents.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
// Where agents live (2026-12-12, dev4): each project has its own, in <project>/.lumispec/agents/,
// committed with it — the chat, the Agents panel and the ## Agents block read the current project's
// (config.sourceDir, which source_project switches). The app's own agents (the Agent designer) are
// app-wide in data/agents/ and never the chat's. Built-in agents are templates a project is set up from.
export const APP_AGENTS_ROOT = resolve(__dirname, '../../data/agents');
export const AGENTS_ROOT = APP_AGENTS_ROOT;   // the earlier name
export { PROJECT_AGENTS_DIR };
/** The agents folder of project `dir` (default: the current project), or null with no project. */
export function projectAgentsRoot(dir = config.sourceDir) {
  return agentsFolderOf(dir);
}
const NO_PROJECT = { error: 'No project is open: agents live in a project\'s .lumispec/agents folder. Set SOURCE_DIR, or switch to a project first.', status: 409 };

export const MAIN_MODEL = 'main';
export const MAX_NAME_CHARS = 40;
export const MAX_DESCRIPTION_CHARS = 500;
const MAX_ROUTING_CHARS = 150;      // useWhen / notFor
export const MAX_PROMPT_CHARS = 20000;
export const MAX_TOOLS = 30;
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} _.-]*$/u;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,59}$/;
export const RESERVED_IDS = new Set(['options', 'events', 'runs', 'draft', 'project', 'setup', 'preview']);

/**
 * App agents: agents the app's own features run, never offered to the chat. Each kind is defined
 * here by the code that uses it — users configure one (model, Think, prompt, tools) but cannot
 * create a kind. The file carries `app: <kind>`; the default lives with the feature
 * (agentDesigner.js) and is written again whenever no agent of that kind exists.
 */
export const APP_AGENT_KINDS = Object.freeze({
  designer: Object.freeze({ id: 'agent-designer', feature: 'Draft from description' }),
  // No model of its own until the user picks one (agreed 2026-12-14): it reads the run's logs, and a
  // cloud model receives what it reads, so that choice is the user's — never Main by default.
  supervisor: Object.freeze({ id: 'supervisor', feature: 'the Supervisor window', pickModel: true }),
});

/** What a new agent's form starts with. Saved agents keep their own values. */
export const NEW_AGENT_DEFAULTS = Object.freeze({
  model: MAIN_MODEL,
  tools: [],
  maxRounds: AGENT_DEFAULTS.maxRounds,
  resultChars: AGENT_DEFAULTS.resultChars,
  tellLimits: true,
  think: false,
  unattended: false,
  enabled: true,
  team: [],
  teamCalls: MAX_TEAM_CALLS,
  offeredTo: 'chat',
  project: '',
  testCommand: '',
  workspace: 'off',
  reportOnly: false,
  checked: false,
  closing: '',
  closer: false,
  before: '',
  beforeReplaces: false,
  after: '',
  afterReplaces: false,
  tellBeforeAfter: true,
});

/** The Before / After fields (docs/dev/AGENTS_DESIGN.md, "Design 2026-12-11: Before and After"): each an agent id or blank. */
export const STAGES = Object.freeze(['before', 'after']);

/** `~` and `~/…` expanded; anything else as typed. Pure apart from the home directory. */
export function expandHome(p) {
  const s = String(p ?? '').trim();
  return s === '~' ? homedir() : s.startsWith('~/') ? join(homedir(), s.slice(2)) : s;
}
const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };

/** Who may call an agent: the chat (and any agent that names it), or other agents only (stored `team`). */
export const OFFERED_TO = Object.freeze(['chat', 'team']);

export const LIMITS = Object.freeze({
  maxRounds: { min: 1, max: MAX_AGENT_ROUNDS },
  teamCalls: { min: 1, max: MAX_TEAM_CALLS_LIMIT },
  resultChars: { min: MIN_RESULT_CHARS, max: MAX_RESULT_CHARS },
  name: MAX_NAME_CHARS,
  description: MAX_DESCRIPTION_CHARS,
  useWhen: MAX_ROUTING_CHARS,
  notFor: MAX_ROUTING_CHARS,
  prompt: MAX_PROMPT_CHARS,
  tools: MAX_TOOLS,
  team: MAX_TEAM,
});

const lower = (s) => String(s ?? '').toLowerCase();
/** Does a team list name this agent? Entries are ids (what the panel stores) or names (by hand). Pure. */
export function inTeam(team, a) {
  return (team || []).some(m => lower(m) === a.id || lower(m) === lower(a.name));
}

/** Is this agent a Closer / checked by the Tester? Stored values are booleans, or 'true' in a raw file. Pure. */
export const isCloser = (a) => a?.closer === true || lower(a?.closer) === 'true';
export const isChecked = (a) => a?.checked === true || lower(a?.checked) === 'true';
export const CLOSING_NONE = 'none';

/**
 * The closer a checked agent's DONE goes to (docs/dev/AGENTS_DESIGN.md, "Closing: the Closer
 * type"): the one its Closing names when that agent is still a Closer; blank → the only Closer there
 * is; none, several and no choice, or a name that is gone or no longer a Closer → null (the Tester's
 * branch is left for the user). Pure.
 */
export function closingOf(a, all) {
  if (!isChecked(a)) return null;
  const ref = lower(a.closing).trim();
  if (ref === CLOSING_NONE) return null;
  const closers = all.filter(x => x !== a && x.id !== a.id && isCloser(x) && !x.app);
  if (!ref) return closers.length === 1 ? closers[0] : null;
  return closers.find(x => inTeam([ref], x)) || null;
}

/**
 * The agents a call of `a` can start: its team members, its Before, its After and its closer, each
 * with the field that names it. Entries are ids or names, as in a team. → [{ via, agent }]. Pure.
 */
export function callEdges(a, all) {
  const find = (ref) => all.find(x => x !== a && inTeam([ref], x));
  const out = [];
  for (const m of a.team || []) { const o = find(m); if (o) out.push({ via: 'team', agent: o }); }
  for (const via of STAGES) { if (a[via]) { const o = find(a[via]); if (o) out.push({ via, agent: o }); } }
  const c = closingOf(a, all);
  if (c) out.push({ via: 'closing', agent: c });
  return out;
}

/**
 * A loop through Before, After and Team that leads from `self` back to itself — a call that would
 * never end. Team-only loops are left to the team rules (one level only). → [{ via, name }…] (the
 * steps, starting at self) or null. Pure.
 */
export function stageLoop(self, others) {
  const all = [self, ...others];
  const seen = new Set();
  const walk = (node, path) => {
    for (const { via, agent } of callEdges(node, all)) {
      const step = [...path, { via, name: agent.name }];
      if (agent === self) return step.some(s => s.via !== 'team') ? step : null;
      if (seen.has(agent)) continue;
      seen.add(agent);
      const found = walk(agent, step);
      if (found) return found;
    }
    return null;
  };
  return walk(self, []);
}

// ── Pure helpers ─────────────────────────────────────────

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

export function slugify(name) {
  return String(name || '').toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '')
    .trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
}

export function isAgentId(id) { return ID_RE.test(String(id || '')); }

/** A tool list from an array or a comma / newline separated string, trimmed and de-duplicated. */
/**
 * Tools that no longer exist for agents. `workspace` (2026-12-11): workspaces are closed by the
 * machine (docs/dev/AGENTS_DESIGN.md, "workspaces are invisible"). Dropped when a file is read or a save checked,
 * so an agent that listed one stays offered; its file loses it at the next save.
 */
export const RETIRED_TOOLS = new Set(['workspace']);
// Tools an agent never gets, and the one it gets in their place: source_run is the chat's; an agent
// runs commands with agent_source_run (its folder only, its git rules). An agent file or a create /
// update that lists source_run is read with agent_source_run (2026-12-12).
export const AGENT_TOOL_FOR = Object.freeze({ source_run: 'agent_source_run' });
const liveTools = (list) => [...new Set(list.filter(t => !RETIRED_TOOLS.has(t)).map(t => AGENT_TOOL_FOR[t] || t))];

export function parseToolList(v) {
  const items = Array.isArray(v) ? v : String(v ?? '').split(/[,\n]/);
  return [...new Set(items.map(t => String(t).trim()).filter(Boolean))];
}

const toBool = (v, dflt) => {
  if (typeof v === 'boolean') return v;
  const s = String(v ?? '').trim().toLowerCase();
  if (['true', 'yes', 'on', '1'].includes(s)) return true;
  if (['false', 'no', 'off', '0'].includes(s)) return false;
  return dflt;
};

/**
 * Words that mean an agent is asked to reach outside the task: fetch, search, a web address…
 * Checked on "What it does" and the prompt of an agent with no tools. A heuristic: it only warns.
 * The page's agents-panel.js carries the same expression; keep them alike. Pure.
 */
export const NEEDS_TOOLS_RE = /\b(fetch\w*|search\w*|look(?:s|ing)? up|brows\w*|download\w*|web ?pages?|websites?|urls?|https?:\/\/\S+|[\w-]+\.(?:com|org|net|io|gov|edu))\b/i;

export function needsToolsHint(text) {
  const m = String(text || '').match(NEEDS_TOOLS_RE);
  return m ? m[0] : null;
}

/**
 * Check an agent and bring it to its stored shape. Pure.
 * @param input   the fields (from a request body, a file, or a merge of both)
 * @param env.tools   toolCatalog() entries: { name, available, plugin }
 * @param env.models  modelOptions() entries: { id, configured, label }
 * @param env.others  the other agents (unique names, team and Before / After rules): [{ id, name, team?, before?, after?, app? }]
 * → { agent, errors: [{ field, message }], warnings: [{ field, message }] }
 */
export function validateAgent(input = {}, { tools = [], models = [], others = [], dirExists = isDir, workspaceIds = registeredProviders().map(r => r.provider.id), gitRepo, gitCommit } = {}) {
  const errors = [], warnings = [];
  const err = (field, message) => errors.push({ field, message });
  const warn = (field, message, blocks = false) => warnings.push(blocks ? { field, message, blocks } : { field, message });

  const name = oneLine(input.name);
  if (!name) err('name', 'Give the agent a name.');
  else if (name.length > MAX_NAME_CHARS) err('name', `A name has at most ${MAX_NAME_CHARS} characters.`);
  else if (!NAME_RE.test(name)) err('name', 'A name starts with a letter or digit and holds only letters, digits, spaces, "-", "_" and ".".');
  else if (others.some(o => o.name.toLowerCase() === name.toLowerCase())) err('name', `Another agent is already called "${name}".`);

  const description = oneLine(input.description);
  if (!description) err('description', 'Describe what the agent does: the chat reads this to decide when to hand it a task.');
  else if (description.length > MAX_DESCRIPTION_CHARS) err('description', `A description has at most ${MAX_DESCRIPTION_CHARS} characters.`);

  // Routing hints for the chat: one short line each, in every chat prompt while the agent is offered.
  const routing = (field, label) => {
    const v = oneLine(input[field]).replace(/[.;,\s]+$/, '');
    if (v.length > MAX_ROUTING_CHARS) err(field, `"${label}" has at most ${MAX_ROUTING_CHARS} characters: it is in every chat prompt.`);
    return v;
  };
  const useWhen = routing('useWhen', 'Use it when');
  const notFor = routing('notFor', 'Not for');

  const prompt = String(input.prompt ?? '').replace(/\r\n/g, '\n').trim();
  if (!prompt) err('prompt', "Write the agent's prompt: its instructions.");
  else if (prompt.length > MAX_PROMPT_CHARS) err('prompt', `A prompt has at most ${MAX_PROMPT_CHARS} characters.`);

  // An id from Models, or a name an entry answers to (aliases: `claude` saved before Models); stored
  // as the entry's id. One this machine's Models lacks (an agent committed elsewhere) keeps its
  // value, so nothing is lost, and cannot run until another model is picked or the entry is added.
  // An app agent whose kind says pickModel may have none yet: it cannot run until one is picked.
  const noModelYet = Object.hasOwn(APP_AGENT_KINDS, String(input.app ?? '')) && !!APP_AGENT_KINDS[String(input.app)].pickModel && !String(input.model ?? '').trim();
  const asked = String(input.model ?? NEW_AGENT_DEFAULTS.model).trim() || MAIN_MODEL;
  const choice = noModelYet ? null : models.find(m => m.id === asked) || models.find(m => m.aliases?.includes(asked));
  const model = noModelYet ? '' : choice ? choice.id : asked;
  if (noModelYet) warn('model', `Pick a model for ${name || 'this agent'}: it has none yet, and cannot run until it has.`);
  else if (!choice) err('model', `The model "${asked}" is not in Models on this machine: pick another model, or add one with the id "${asked}" in the Models menu.`);
  else if (choice.configured === false) warn('model', `${choice.label} is not set up (no API key), so this agent cannot run until it is: open the Models menu.`);

  const toolNames = liveTools(parseToolList(input.tools ?? NEW_AGENT_DEFAULTS.tools));
  if (toolNames.includes(AGENT_TOOL)) err('tools', 'An agent cannot call other agents.');
  if (toolNames.length > MAX_TOOLS) err('tools', `An agent has at most ${MAX_TOOLS} tools.`);
  for (const t of toolNames) {
    if (t === AGENT_TOOL) continue;
    const known = tools.find(c => c.name === t);
    if (!known) err('tools', `There is no tool called "${t}".`);
    else if (!known.available) warnings.push({ field: 'tools', message: `"${t}" is off (the ${known.plugin} plugin, or the tool itself): the chat is not offered this agent until it is on again.`, offPlugin: known.plugin || '' });
  }

  // A no-tools agent asked to fetch or search: legal (it says it cannot), but almost always a missed tick.
  if (!toolNames.length) {
    const hint = needsToolsHint(`${description}\n${prompt}`);
    if (hint) warn('prompt', `It has no tools, but its prompt asks it to reach outside the task ("${hint}"). Tick web_fetch or web_search, or it can only say it cannot.`);
  }

  const intIn = (field, { min, max }) => {
    const raw = input[field] ?? NEW_AGENT_DEFAULTS[field];
    const n = Number(raw);
    if (!Number.isInteger(n)) { err(field, `${field} must be a whole number.`); return NEW_AGENT_DEFAULTS[field]; }
    if (n < min || n > max) err(field, `${field} must be between ${min} and ${max}.`);
    return n;
  };
  const maxRounds = intIn('maxRounds', LIMITS.maxRounds);
  const resultChars = intIn('resultChars', LIMITS.resultChars);
  const teamCalls = intIn('teamCalls', LIMITS.teamCalls);
  const enabled = toBool(input.enabled, NEW_AGENT_DEFAULTS.enabled);
  const tellLimits = toBool(input.tellLimits, NEW_AGENT_DEFAULTS.tellLimits);
  const think = toBool(input.think, NEW_AGENT_DEFAULTS.think);
  const unattended = toBool(input.unattended, NEW_AGENT_DEFAULTS.unattended);
  const reportOnly = toBool(input.reportOnly, NEW_AGENT_DEFAULTS.reportOnly);
  const app = Object.hasOwn(APP_AGENT_KINDS, String(input.app ?? '')) ? String(input.app) : '';
  const builtin = !app && Object.hasOwn(BUILTINS, String(input.builtin ?? '')) ? String(input.builtin) : '';

  // A team: the agents this one may hand tasks to (that makes it a coordinator). One level only —
  // a member never leads a team of its own — so a run is at most chat → coordinator → member.
  const team = parseToolList(input.team ?? []).map(lower);
  const self = { id: input.id, name };
  if (team.length > MAX_TEAM) err('team', `A team has at most ${MAX_TEAM} agents.`);
  if (app && team.length) err('team', 'An app agent has no team.');
  for (const m of team) {
    if (m === lower(self.id) || m === lower(name)) { err('team', 'An agent cannot be in its own team.'); continue; }
    const o = others.find(x => inTeam([m], x));
    if (!o) { warn('team', `There is no agent "${m}": it is left out of the team.`); continue; }
    if (o.app) err('team', `"${o.name}" is an app agent: it runs only for its own feature.`);
    else if (o.team?.length) err('team', `"${o.name}" leads a team of its own: a team member cannot (one level only).`);
  }
  if (team.length) {
    const leaders = others.filter(o => inTeam(o.team, self));
    if (leaders.length) err('team', `It is in the team of ${leaders.map(l => `"${l.name}"`).join(', ')}: a team member cannot lead a team of its own (one level only).`);
  }
  let offeredTo = OFFERED_TO.includes(input.offeredTo) ? input.offeredTo : 'chat';

  // Before and After: one agent each, run first and last around this one's every call.
  const stage = {};
  for (const field of STAGES) {
    const label = field === 'before' ? 'Before' : 'After';
    const ref = lower(oneLine(input[field]));
    stage[field] = ref;
    stage[`${field}Replaces`] = ref ? toBool(input[`${field}Replaces`], false) : false;
    if (!ref) continue;
    if (app) { err(field, `An app agent has no ${label}: it runs only for its own feature.`); continue; }
    if (ref === lower(self.id) || ref === lower(name)) { err(field, `An agent cannot be its own ${label}.`); continue; }
    const o = others.find(x => inTeam([ref], x));
    if (!o) warn(field, `There is no agent "${ref}": nothing runs ${field} it.`);
    else if (o.app) err(field, `"${o.name}" is an app agent: it runs only for its own feature.`);
  }
  const tellBeforeAfter = toBool(input.tellBeforeAfter, NEW_AGENT_DEFAULTS.tellBeforeAfter);

  // Checked by Tester, Closing, Closer (docs/dev/AGENTS_DESIGN.md, "Design 2026-12-18: the Tester,
  // one sealed role"). Values are kept as set either way; only their meaning depends on the box.
  const checked = toBool(input.checked, NEW_AGENT_DEFAULTS.checked);
  const closer = toBool(input.closer, NEW_AGENT_DEFAULTS.closer);
  const closing = lower(oneLine(input.closing));
  if (app && checked) err('checked', 'An app agent is not checked by the Tester: it runs only for its own feature.');
  if (app && closer) err('closer', 'An app agent cannot be a Closer: it runs only for its own feature.');
  if (closer && checked) err('checked', 'A Closer is not checked by the Tester: it runs after the check, on DONE.');
  if (checked && reportOnly) err('checked', 'Report only keeps its work out of the project, so the Tester would check the project without it: untick one of the two.');
  if (checked && !app) {
    const closers = others.filter(o => isCloser(o) && !o.app);
    if (closing && (closing === lower(self.id) || closing === lower(name))) err('closing', 'An agent cannot be its own Closing.');
    else if (!closing && closers.length > 1) warn('closing', `Several agents are Closers (${closers.map(o => o.name).join(', ')}): pick one in Closing, or None. Until then nothing closes after a DONE.`);
    else if (closing && closing !== CLOSING_NONE) {
      const o = others.find(x => inTeam([closing], x));
      if (!o) warn('closing', `There is no agent "${closing}": after a DONE nothing closes, and the Tester's branch is left for you.`);
      else if (!isCloser(o)) warn('closing', `"${o.name}" is not marked Closer: after a DONE nothing closes, and the Tester's branch is left for you. Tick Closer on it, or pick another.`);
    }
    // The runner refuses such a run before it starts (plugin-agents.js noBaseReason, 2026-12-24).
    if (gitRepo === false) warn('checked', 'The project is not a git repository, so the Tester cannot tell the change apart: this agent does not run until the project is one, with a first commit.');
    else if (gitCommit === false) warn('checked', 'The project\'s git repository has no commit yet, so the Tester cannot tell the change apart: this agent does not run until the first commit.');
    const leaders = others.filter(o => inTeam(o.team, self));
    if (leaders.length) warn('checked', `It is in the team of ${leaders.map(l => `"${l.name}"`).join(', ')}: inside a team it is checked on every part it is given, and each NOT DONE goes back to the coordinator.`);
  }
  if (stage.after) {
    const o = others.find(x => inTeam([stage.after], x));
    if (o && isCloser(o)) warn('after', `"${o.name}" is a Closer: a closer runs from Checked by Tester (its Closing), not as an After.`);
  }
  // A closer merges the Tester's branch, so it works in a workspace, and the chat never calls it.
  let workspaceIn = input.workspace;
  let offeredToIn = input.offeredTo;
  if (closer && !app) {
    if (!workspaceIn || oneLine(workspaceIn).toLowerCase() === 'off') workspaceIn = 'auto';
    offeredToIn = 'team';
  }

  if (!errors.some(e => STAGES.includes(e.field) || e.field === 'team' || e.field === 'closing')) {
    const loop = stageLoop({ ...self, team, before: stage.before, after: stage.after, checked, closing }, others);
    if (loop) {
      const label = { team: 'team', before: 'Before', after: 'After', closing: 'Closing' };
      const steps = loop.map(s => `→ (${label[s.via]}) ${s.name}`).join(' ');
      err(loop[0].via, `This makes a loop: ${name} ${steps}. A call would never end.`);
    }
  }

  // No folder of its own (decided 2026-12-12): an agent works in its caller's project folder — the
  // chat's Project button — or in a copy of it per run. A `project:` line in an older file is
  // ignored and dropped on the next save. Why: the only paths the chat ever saw were two agents'
  // "works in ~/mdcheck", so asked for work in another folder it wrote that path into the task.
  const project = '';
  // Nor a test command of its own (same day): the folder's command (Project button, data/projects.json)
  // or one worked out from the folder. A `testCommand:` line in an older file is ignored and dropped.
  const testCommand = '';
  if (OFFERED_TO.includes(offeredToIn)) offeredTo = offeredToIn;
  if (app && offeredTo !== 'chat') err('offeredTo', 'An app agent is never offered to anyone.');
  // Each run in a workspace of its own (src/workspaces/): off, auto, or a provider id.
  const workspace = oneLine(workspaceIn || 'off').toLowerCase();
  if (!/^[a-z][\w-]{0,30}$/.test(workspace)) err('workspace', 'Workspace is off, auto or a provider\'s id.');
  else if (workspaceIds && !['off', 'auto', ...workspaceIds].includes(workspace)) warn('workspace', `There is no workspace provider "${workspace}": its runs work in its project folder, one at a time.`);
  if (app && workspace !== 'off') err('workspace', 'An app agent works in no workspace.');

  return {
    agent: { name, description, useWhen, notFor, model, tools: toolNames, maxRounds, resultChars, tellLimits, think, unattended, enabled, team, teamCalls, offeredTo, project, testCommand, workspace, reportOnly, checked, closing, closer, ...stage, tellBeforeAfter, prompt, ...(app ? { app } : {}), ...(builtin ? { builtin } : {}) },
    errors,
    warnings,
  };
}

/** The file text for an agent. Pure. */
export function renderAgentFile(a) {
  return `---
name: ${oneLine(a.name)}
description: ${oneLine(a.description)}
useWhen: ${oneLine(a.useWhen)}
notFor: ${oneLine(a.notFor)}
model: ${a.model}
tools: ${(a.tools || []).join(', ')}
maxRounds: ${a.maxRounds}
resultChars: ${a.resultChars}
tellLimits: ${a.tellLimits === false ? 'false' : 'true'}
think: ${a.think ? 'true' : 'false'}
${a.unattended ? 'unattended: true\n' : ''}enabled: ${a.enabled ? 'true' : 'false'}
${a.team?.length ? `team: ${a.team.join(', ')}\n` : ''}${a.team?.length && a.teamCalls != null && Number(a.teamCalls) !== MAX_TEAM_CALLS ? `teamCalls: ${a.teamCalls}\n` : ''}${a.offeredTo === 'team' ? 'offeredTo: team\n' : ''}${a.project ? `project: ${oneLine(a.project)}\n` : ''}${a.testCommand ? `testCommand: ${oneLine(a.testCommand)}\n` : ''}${a.workspace && a.workspace !== 'off' ? `workspace: ${oneLine(a.workspace)}\n` : ''}${a.reportOnly ? 'reportOnly: true\n' : ''}${a.checked ? 'checked: true\n' : ''}${a.closing ? `closing: ${oneLine(a.closing)}\n` : ''}${a.closer ? 'closer: true\n' : ''}${a.before ? `before: ${oneLine(a.before)}\n` : ''}${a.before && a.beforeReplaces ? 'beforeReplaces: true\n' : ''}${a.after ? `after: ${oneLine(a.after)}\n` : ''}${a.after && a.afterReplaces ? 'afterReplaces: true\n' : ''}${a.tellBeforeAfter === false ? 'tellBeforeAfter: false\n' : ''}${a.app ? `app: ${a.app}\n` : ''}${a.builtin ? `builtin: ${a.builtin}\n` : ''}created: ${a.created}
updated: ${a.updated}
---

${String(a.prompt || '').trim()}
`;
}

/** A file's text → the raw fields (not validated). Pure. A file with no frontmatter = all prompt. */
export function parseAgentFile(text, id) {
  const fm = parseFrontmatter(text) || {};
  let body = text;
  if (text.startsWith('---')) {
    const close = text.indexOf('\n---', 4);
    if (close !== -1) body = text.slice(close + 4);
  }
  return {
    id,
    name: fm.name ?? id,
    description: fm.description ?? '',
    useWhen: fm.useWhen ?? '',
    notFor: fm.notFor ?? '',
    model: fm.model ?? MAIN_MODEL,
    tools: liveTools(parseToolList(fm.tools ?? '')),
    maxRounds: fm.maxRounds ?? NEW_AGENT_DEFAULTS.maxRounds,
    resultChars: fm.resultChars ?? NEW_AGENT_DEFAULTS.resultChars,
    tellLimits: fm.tellLimits ?? 'true',
    think: fm.think ?? 'false',
    unattended: fm.unattended ?? 'false',
    enabled: fm.enabled ?? 'true',
    team: parseToolList(fm.team ?? ''),
    teamCalls: fm.teamCalls ?? NEW_AGENT_DEFAULTS.teamCalls,
    offeredTo: fm.offeredTo ?? 'chat',
    project: '',            // retired: a stored folder is ignored (see validateAgent)
    testCommand: '',        // retired: the project folder's command is used (services/projects.js)
    workspace: fm.workspace ?? 'off',
    reportOnly: fm.reportOnly ?? 'false',
    checked: fm.checked ?? 'false',
    closing: fm.closing ?? '',
    closer: fm.closer ?? 'false',
    before: fm.before ?? '',
    beforeReplaces: fm.beforeReplaces ?? 'false',
    after: fm.after ?? '',
    afterReplaces: fm.afterReplaces ?? 'false',
    tellBeforeAfter: fm.tellBeforeAfter ?? 'true',
    app: fm.app ?? '',
    builtin: fm.builtin ?? fm.starter ?? '',   // "starter" was its name for a day (dev3)
    created: fm.created || null,
    updated: fm.updated || null,
    prompt: body.replace(/^\n+/, ''),
  };
}

/** What runAgent() takes. `model` main → no target (the chat's model when it runs), else { id }. Pure. */
export function runnableAgent(a) {
  return {
    name: a.name,
    prompt: a.prompt,
    tools: a.tools,
    maxRounds: a.maxRounds,
    resultChars: a.resultChars,
    tellLimits: a.tellLimits !== false,
    think: a.think === true,
    unattended: a.unattended === true,
    target: a.model && a.model !== MAIN_MODEL ? { id: a.model } : undefined,
    team: a.team || [],     // ids / names; the `agent` tool resolves them into team.lines per run
    teamCalls: a.teamCalls ?? MAX_TEAM_CALLS,
    project: a.project || '',
    testCommand: a.testCommand || '',
    workspace: a.workspace || 'off',
    reportOnly: a.reportOnly === true,
    checked: a.checked === true,
    closing: a.closing || '',
    closer: a.closer === true,
  };
}

/** The model choices: "main" (the chat's model when the agent runs), then every Models entry. */
export function modelOptions({ main = clientFor(), backends = backendOptions() } = {}) {
  const describe = (client) => ({
    label: client.backendLabel,
    model: client.model || null,
    configured: client.configured(),
    dataRecipient: client.dataRecipient,   // "Anthropic" → the editor says where the data goes
    canThink: !!client.canThink?.(),       // the editor's Think checkbox
    alwaysThinks: !!client.alwaysThinks?.(),
  });
  return [
    { id: MAIN_MODEL, ...describe(main), label: `Main — the chat's model (now ${main.backendLabel})`, configured: true },
    ...backends.map(({ id, client, aliases }) => ({ id, ...describe(client), ...(aliases?.length ? { aliases } : {}) })),
  ];
}

/**
 * Can this agent run now, called by the chat or by its coordinator? Enabled, no errors, every tool
 * available, its model configured, and — for a coordinator — someone in its team who can run.
 * → null, or the reason in words. An app agent is run only by its feature, never through here.
 */
export function cannotRunReason(a) {
  if (a.app) return `an app agent (run by ${APP_AGENT_KINDS[a.app]?.feature || 'the app'}), never offered to the chat`;
  if (!a.enabled) return 'switched off';
  if (a.errors?.length) return a.errors[0].message;
  const w = (a.warnings || []).find(x => x.field === 'tools' || x.field === 'model' || x.blocks);
  return w ? w.message : null;
}

/** Can the chat be offered this agent now? cannotRunReason(), or kept for its coordinators. */
export function unavailableReason(a) {
  const why = cannotRunReason(a);
  if (why) return why;
  if (a.offeredTo === 'team') {
    const leaders = a.leaders || [], users = a.stagedBy || [], closes = a.closingFor || [];
    if (!leaders.length && !users.length && !closes.length) return 'offered only to other agents, and no coordinator has it in its team and no agent runs it before or after itself';
    const coord = leaders.length ? `its coordinator${leaders.length === 1 ? '' : 's'} (${leaders.join(', ')})` : '';
    const parts = [coord, users.length ? `running before or after ${users.join(', ')}` : '', closes.length ? `closing after the Tester's DONE on ${closes.join(', ')}` : ''].filter(Boolean);
    if (parts.length === 1 && coord) return `offered only to ${coord}`;
    return `offered only to other agents: ${parts.join(', and ')}`;
  }
  return null;
}

/** The plugins that are off, when they alone keep agent `a` from running (on, no errors, model fine); else null. Pure. */
export function pluginsOffOnly(a) {
  if (!a?.enabled || a.errors?.length) return null;
  const blocking = (a.warnings || []).filter(w => w.field === 'tools' || w.field === 'model' || w.blocks);
  if (!blocking.length || !blocking.every(w => w.offPlugin !== undefined)) return null;
  return [...new Set(blocking.map(w => w.offPlugin || 'its'))];
}

/**
 * The Before / After rules that need every agent at once, added in place: `stagedBy` on each agent
 * (the agents that run it before or after themselves), and a blocking warning on an agent whose
 * Before or After cannot run now — it is then not offered (docs/dev/AGENTS_DESIGN.md, open point 5). Run until
 * nothing changes, so a chain blocks from its end. → true when a warning was added.
 */
export function checkStages(agents) {
  for (const a of agents) a.stagedBy = agents.filter(x => x !== a && STAGES.some(f => x[f] && inTeam([x[f]], a))).map(x => x.name);
  for (const a of agents) a.closingFor = agents.filter(x => x !== a && closingOf(x, agents) === a).map(x => x.name);
  let added = false;
  for (let pass = 0; pass <= agents.length; pass++) {
    let changed = false;
    for (const a of agents) {
      for (const field of STAGES) {
        if (!a[field] || (a.warnings || []).some(w => w.field === field && w.blocks)) continue;
        const o = agents.find(x => x !== a && inTeam([a[field]], x));
        if (!o) continue;   // a missing one is a plain warning (validateAgent)
        const why = o.app ? null : cannotRunReason(o);
        if (!why) continue;
        // An After that only adds to the answer, held back only by a plugin that is off, is skipped
        // at run time (plugin-agents.js runStagePart) — it does not block this agent. Why (2026-12-14):
        // with the Wiki plugin off, Wiki after Closer blocked Closer, then Tester, Lead and Planner.
        const off = field === 'after' && !a.afterReplaces ? pluginsOffOnly(o) : null;
        if (off) {
          if (!(a.warnings || []).some(w => w.field === field)) (a.warnings ||= []).push({ field, message: `After: "${o.name}" is skipped while the ${off.join(' and ')} plugin${off.length === 1 ? ' is' : 's are'} off.`, skips: o.name, offPlugins: off });
          continue;
        }
        (a.warnings ||= []).push({ field, blocks: true, message: `${field === 'before' ? 'Before' : 'After'}: "${o.name}" cannot run now (${why}), so this agent is not offered.` });
        changed = added = true;
      }
    }
    if (!changed) break;
  }
  return added;
}

/**
 * The team rules that need every agent at once, added in place by listAgents(): `leaders` on each
 * member (the coordinators that list it), a warning per member that cannot run, and a blocking
 * warning when none can (the coordinator is then not offered). `members` = the usable ones' ids.
 */
export function checkTeams(agents) {
  checkStages(agents);
  for (const a of agents) a.leaders = agents.filter(c => c.id !== a.id && inTeam(c.team, a)).map(c => c.name);
  for (const c of agents) {
    if (!c.team?.length) continue;
    const found = agents.filter(m => m.id !== c.id && inTeam(c.team, m));
    const usable = [];
    for (const m of found) {
      const why = cannotRunReason(m);
      if (why) c.warnings.push({ field: 'team', message: `"${m.name}" cannot run now (${why}): it is left out of the team.` });
      else usable.push(m.id);
    }
    c.members = usable;
    if (!usable.length) c.warnings.push({ field: 'team', blocks: true, message: 'No one in its team can run now, so it is not offered.' });
  }
  for (const a of agents) {
    if (a.offeredTo === 'team' && !a.leaders.length && !a.stagedBy?.length && !a.closingFor?.length && !a.app) {
      a.warnings.push({ field: 'offeredTo', message: isCloser(a)
        ? 'No checked agent closes with it (Closing): nothing runs it.'
        : 'It is offered only to other agents, and none has it in its team or as Before or After: nothing can call it.' });
    }
  }
  checkStages(agents);   // a member left out of every team blocks an agent that runs it before or after
  return checkLookalikes(agents);
}

/**
 * Agents the chat cannot tell apart. The chat picks an agent only from its line in "## Agents" —
 * name, What it does, Use when, Not for — never from its prompt. Two agents it may call with the
 * same "What it does" or the same "Use when" (a duplicate not yet changed) each get a warning
 * naming the other. Not blocking: both stay offered. Mutates and returns `agents`.
 */
export function checkLookalikes(agents) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const callable = agents.filter(a => a.enabled && !a.app && a.offeredTo !== 'team' && !a.errors?.length);
  for (const [field, label] of [['description', 'What it does'], ['useWhen', 'Use when']]) {
    const groups = new Map();
    for (const a of callable) {
      const k = norm(a[field]);
      if (k) groups.set(k, [...(groups.get(k) || []), a]);
    }
    for (const same of groups.values()) {
      if (same.length < 2) continue;
      for (const a of same) {
        const others = same.filter(o => o !== a).map(o => o.name);
        a.warnings.push({ field, lookalike: others, message: `"${label}" is the same as ${others.map(n => `"${n}"`).join(', ')}'s: the chat picks an agent by these lines only, so it cannot tell them apart. Change it on one of them, or switch one off.` });
      }
    }
  }
  return agents;
}

/**
 * A copy of an agent, to change without touching the original: every setting and the prompt,
 * named "<name> copy" (a number when taken), switched Off — so the chat is not offered two agents
 * it cannot tell apart until the copy has a line of its own. Never a built-in or app agent: the
 * copy is the user's own. → createAgent()'s answer, or { error, status }.
 */
export function duplicateAgent(id, env = {}, root = projectAgentsRoot(), now = new Date()) {
  const all = listAgents(env, root);
  const src = all.find(a => a.id === id);
  if (!src) return { error: `No agent "${id}".`, status: 404 };
  if (src.app) return { error: 'An app agent runs only for its own feature: it cannot be duplicated.', status: 400 };
  const taken = new Set(all.map(a => a.name.toLowerCase()));
  const base = `${src.name.slice(0, MAX_NAME_CHARS - 8).trim()} copy`;
  let name = base, n = 2;
  while (taken.has(name.toLowerCase())) name = `${base} ${n++}`;
  const fields = ['description', 'useWhen', 'notFor', 'model', 'tools', 'maxRounds', 'resultChars', 'tellLimits', 'think', 'unattended', 'team', 'teamCalls', 'offeredTo', 'project', 'testCommand', 'workspace', 'reportOnly', 'checked', 'closing', 'closer', 'before', 'beforeReplaces', 'after', 'afterReplaces', 'tellBeforeAfter', 'prompt'];
  return createAgent({ ...Object.fromEntries(fields.map(f => [f, src[f]])), name, enabled: false }, env, root, now);
}

// ── Files ────────────────────────────────────────────────

const fileOf = (root, id) => join(root, `${id}.md`);

function writeAtomic(path, text) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text, 'utf-8');
  renameSync(tmp, path);
}

/**
 * Has the repository in `project` a commit? true, false, or undefined when its files do not say
 * (reftable refs, a .git that cannot be read). Read from .git, no git process: listAgents() runs
 * for every prompt.
 */
export function hasCommitSync(project) {
  try {
    let gitDir = join(project, '.git');
    if (!statSync(gitDir).isDirectory()) {          // a worktree's or a submodule's .git is a file
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitDir, 'utf-8'));
      if (!m) return undefined;
      gitDir = resolve(project, m[1].trim());
    }
    if (existsSync(join(gitDir, 'reftable'))) return undefined;
    const head = readFileSync(join(gitDir, 'HEAD'), 'utf-8').trim();
    if (!head.startsWith('ref:')) return /^[0-9a-f]{40,64}$/.test(head) ? true : undefined;
    const ref = head.slice(4).trim();
    let common = gitDir;
    try { common = resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf-8').trim()); } catch { /* not a worktree */ }
    if (existsSync(join(common, ref))) return true;
    try { if (readFileSync(join(common, 'packed-refs'), 'utf-8').split('\n').some(l => l.endsWith(` ${ref}`))) return true; } catch { /* no packed refs */ }
    return false;
  } catch { return undefined; }
}

/**
 * `env` with `gitRepo` and `gitCommit` for a project's agents folder (<project>/.lumispec/agents):
 * is the project a git repository, and has it a commit? A checked agent there does not run
 * otherwise. Left as given when set, or when the folder is not a project's (the app's own agents).
 */
export function envAt(env = {}, root) {
  if (env.gitRepo !== undefined || !root) return env;
  const r = resolve(root);
  if (!r.endsWith(join(PROJECT_AGENTS_DIR))) return env;
  const project = r.slice(0, -join(PROJECT_AGENTS_DIR).length).replace(/[\\/]+$/, '');
  const gitRepo = existsSync(join(project, '.git'));
  return { ...env, gitRepo, ...(gitRepo ? { gitCommit: hasCommitSync(project) } : {}) };
}

/** Every agent file, parsed and checked against `env`: [{ id, …fields, errors, warnings }]. */
export function listAgents(env = {}, root = projectAgentsRoot()) {
  let files = [];
  if (!root) return [];
  try { files = readdirSync(root).filter(f => f.endsWith('.md') && isAgentId(f.slice(0, -3))); } catch { return []; }
  const raws = files.sort().map(f => {
    const id = f.slice(0, -3);
    try { return parseAgentFile(readFileSync(join(root, f), 'utf-8'), id); } catch { return null; }
  }).filter(Boolean);
  return checkTeams(raws.map(raw => {
    const others = raws.filter(o => o.id !== raw.id).map(o => ({ id: o.id, name: oneLine(o.name), team: o.team, before: o.before, after: o.after, app: o.app, checked: o.checked, closing: o.closing, closer: o.closer }));
    const { agent, errors, warnings } = validateAgent(raw, { ...envAt(env, root), others });
    const feature = agent.app ? { feature: APP_AGENT_KINDS[agent.app].feature } : {};
    return { id: raw.id, ...agent, ...feature, created: raw.created, updated: raw.updated, errors, warnings };
  }));
}

export function getAgent(id, env = {}, root = projectAgentsRoot()) {
  if (!isAgentId(id)) return null;
  return listAgents(env, root).find(a => a.id === id) || null;
}

/** Find an agent by id or by name (case-insensitive) — what the chat's `agent { name }` passes. */
export function findAgent(nameOrId, env = {}, root = projectAgentsRoot()) {
  const key = oneLine(nameOrId).toLowerCase();
  if (!key) return null;
  return listAgents(env, root).find(a => a.id === key || a.name.toLowerCase() === key) || null;
}

/** → { agent, warnings } or { errors, status } (400 invalid). Missing fields take the form defaults. */
export function createAgent(input, env = {}, root = projectAgentsRoot(), now = new Date()) {
  if (!root) return NO_PROJECT;
  const existing = listAgents(env, root);
  const { app: _app, builtin: _builtin, ...fields } = input || {};   // app and built-in agents come only from ensure…()
  const v = validateAgent({ ...NEW_AGENT_DEFAULTS, ...fields }, { ...envAt(env, root), others: existing });
  if (v.errors.length) return { errors: v.errors, status: 400 };
  mkdirSync(root, { recursive: true });
  // Ids that are routes under /api/agents get a suffix, so an agent called "Events" stays reachable.
  const slug = slugify(v.agent.name) || 'agent';
  const base = RESERVED_IDS.has(slug) ? `${slug}-agent` : slug;
  let id = base, n = 2;
  while (existsSync(fileOf(root, id))) id = `${base}-${n++}`.slice(0, 60);
  const ts = now.toISOString();
  const stored = { ...v.agent, created: ts, updated: ts };
  writeAtomic(fileOf(root, id), renderAgentFile(stored));
  return { agent: { id, ...stored, errors: [], warnings: v.warnings }, warnings: v.warnings };
}

/** Change some fields. → { agent, warnings } | { errors, status } (400) | { error, status: 404 }. */
export function updateAgent(id, changes, env = {}, root = projectAgentsRoot(), now = new Date()) {
  const all = listAgents(env, root);
  const current = all.find(a => a.id === id);
  if (!current) return { error: `No agent "${id}".`, status: 404 };
  const fields = ['name', 'description', 'useWhen', 'notFor', 'model', 'tools', 'maxRounds', 'resultChars', 'tellLimits', 'think', 'unattended', 'enabled', 'team', 'teamCalls', 'offeredTo', 'project', 'testCommand', 'workspace', 'reportOnly', 'checked', 'closing', 'closer', 'before', 'beforeReplaces', 'after', 'afterReplaces', 'tellBeforeAfter', 'prompt'];
  const merged = { id, ...Object.fromEntries(fields.map(f => [f, changes[f] !== undefined ? changes[f] : current[f]])) };
  if (current.app) merged.app = current.app;   // an app agent stays one, whatever the request says
  if (current.builtin) merged.builtin = current.builtin;   // so does a built-in agent
  const v = validateAgent(merged, { ...envAt(env, root), others: all.filter(a => a.id !== id) });
  if (v.errors.length) return { errors: v.errors, status: 400 };
  const stored = { ...v.agent, created: current.created || now.toISOString(), updated: now.toISOString() };
  writeAtomic(fileOf(root, id), renderAgentFile(stored));
  return { agent: { id, ...stored, errors: [], warnings: v.warnings }, warnings: v.warnings };
}

export function deleteAgent(id, root = projectAgentsRoot()) {
  if (!root) return NO_PROJECT;
  if (!isAgentId(id) || !existsSync(fileOf(root, id))) return { error: `No agent "${id}".`, status: 404 };
  rmSync(fileOf(root, id));
  return { deleted: id };
}

/**
 * The agent of an app kind, written from `defaults` when there is none (first use, or deleted by
 * the user — "recreated"). Its id is the kind's, with a suffix if a user agent holds it; a name
 * taken by another agent gets " 2", " 3"… → the agent as listAgents() gives it.
 */
export function ensureAppAgent(kind, defaults, env = {}, root = APP_AGENTS_ROOT, now = new Date()) {
  const spec = APP_AGENT_KINDS[kind];
  if (!spec) throw new Error(`Unknown app agent kind "${kind}".`);
  const all = listAgents(env, root);
  const found = all.find(a => a.app === kind);
  if (found) return found;
  const taken = new Set(all.map(a => a.name.toLowerCase()));
  let name = defaults.name, n = 2;
  while (taken.has(name.toLowerCase())) name = `${defaults.name} ${n++}`;
  const v = validateAgent({ ...NEW_AGENT_DEFAULTS, ...defaults, name, app: kind }, { ...env, others: all });
  if (v.errors.length) throw new Error(`The default ${kind} agent is invalid: ${v.errors.map(e => e.message).join(' ')}`);
  mkdirSync(root, { recursive: true });
  let id = spec.id; n = 2;
  while (existsSync(fileOf(root, id))) id = `${spec.id}-${n++}`;
  const ts = now.toISOString();
  writeAtomic(fileOf(root, id), renderAgentFile({ ...v.agent, created: ts, updated: ts }));
  return listAgents(env, root).find(a => a.id === id);
}

/**
 * The built-in agents (services/builtinAgents.js): each kind written from its default when no
 * agent of that kind exists — first use, or after "Reset to default". Lead's team names Coder by
 * the id it has. A name already taken by another agent gets a number ("Coder 2"). → the list.
 */
export function ensureBuiltinAgents(env = {}, root = projectAgentsRoot(), now = new Date()) {
  if (!root) return [];
  for (const kind of BUILTIN_ORDER) {
    const have = listAgents(env, root).find(a => a.builtin === kind);
    if (have) { upgradeBuiltin(have, kind, env, root, now); continue; }
    writeBuiltin(kind, env, root, now);
  }
  return listAgents(env, root);
}

/** Write built-in `kind` from its template into `root`; its links name the fellow built-ins already there. → its id. */
function writeBuiltin(kind, env, root, now) {
  const all = listAgents(env, root);
  const spec = BUILTINS[kind];
  const links = builtinLinks(kind, all);   // the fellow built-ins it names, by their ids here
  const taken = new Set(all.map(a => a.name.toLowerCase()));
  let name = spec.defaults.name, n = 2;
  while (taken.has(name.toLowerCase())) name = `${spec.defaults.name} ${n++}`;
  const v = validateAgent({ ...NEW_AGENT_DEFAULTS, ...spec.defaults, ...links, name, builtin: kind }, { ...env, others: all });
  if (v.errors.length) throw new Error(`The built-in ${kind} agent is invalid: ${v.errors.map(e => e.message).join(' ')}`);
  mkdirSync(root, { recursive: true });
  let id = spec.id; n = 2;
  while (existsSync(fileOf(root, id))) id = `${spec.id}-${n++}`;
  const ts = now.toISOString();
  writeAtomic(fileOf(root, id), renderAgentFile({ ...v.agent, created: ts, updated: ts }));
  return id;
}

/** `kinds` plus every built-in they name (Lead → Coder, Project, Closer), in BUILTIN_ORDER. Pure. */
export function builtinKindsWith(kinds = []) {
  const want = new Set(kinds.filter(k => BUILTINS[k]));
  for (let grew = true; grew;) {
    grew = false;
    for (const k of [...want]) {
      const l = BUILTINS[k].links || {};
      for (const dep of [...(l.team || []), l.before, l.after, l.closing].filter(Boolean)) if (!want.has(dep)) { want.add(dep); grew = true; }
    }
  }
  return BUILTIN_ORDER.filter(k => want.has(k));
}

/** The line .gitignore gets when the user keeps a project's agents out of git. */
export const AGENTS_GITIGNORE_LINE = '.lumispec/agents/';

/**
 * "Set up agents for this project": the chosen templates (and the built-ins they name) written into
 * <project>/.lumispec/agents — never over an agent of that kind already there. Nothing is committed.
 * `gitignore` adds AGENTS_GITIGNORE_LINE to the project's .gitignore.
 * → { root, written: [{ kind, id, name }], skipped: [kind], added: [kind], gitignored, agents } | { error, status }
 */
export function setupProjectAgents({ kinds = BUILTIN_ORDER, gitignore = false, env = {}, project = config.sourceDir, root = projectAgentsRoot(project), now = new Date() } = {}) {
  if (!root) return NO_PROJECT;
  const unknown = (kinds || []).filter(k => !BUILTINS[k]);
  if (unknown.length) return { error: `No template called ${unknown.map(k => `"${k}"`).join(', ')}. Templates: ${BUILTIN_ORDER.join(', ')}.`, status: 400 };
  const want = builtinKindsWith(kinds || []);
  if (!want.length) return { error: 'Choose at least one template.', status: 400 };
  const written = [], skipped = [];
  for (const kind of want) {
    if (listAgents(env, root).some(a => a.builtin === kind)) { skipped.push(kind); continue; }
    const id = writeBuiltin(kind, env, root, now);
    written.push({ kind, id, name: listAgents(env, root).find(a => a.id === id)?.name });
  }
  let gitignored = false;
  if (gitignore && project) {
    const file = join(resolve(expandHome(project)), '.gitignore');
    const text = existsSync(file) ? readFileSync(file, 'utf-8') : '';
    if (!text.split('\n').some(l => l.trim().replace(/^\//, '') === AGENTS_GITIGNORE_LINE)) {
      writeFileSync(file, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${AGENTS_GITIGNORE_LINE}\n`, 'utf-8');
    }
    gitignored = true;
  }
  return { root, written, skipped, added: want.filter(k => !kinds.includes(k)), gitignored, agents: listAgents(env, root) };
}

/**
 * Agents are a project's since 2026-12-12: the app-wide ones in data/agents (all but the app agents)
 * are moved, once, to data/agents.old — never deleted, so one can be copied into a project by hand.
 * A name already in agents.old gets a number. → the files moved.
 */
export function retireAppWideAgents(root = APP_AGENTS_ROOT, oldRoot = `${root}.old`) {
  let files = [];
  try { files = readdirSync(root).filter(f => f.endsWith('.md')); } catch { return []; }
  const moved = [];
  for (const f of files) {
    let raw = null;
    try { raw = parseAgentFile(readFileSync(join(root, f), 'utf-8'), f.slice(0, -3)); } catch { /* unreadable: move it too */ }
    if (raw?.app) continue;   // the app's own agents stay
    mkdirSync(oldRoot, { recursive: true });
    let to = join(oldRoot, f), n = 2;
    while (existsSync(to)) to = join(oldRoot, f.replace(/\.md$/, `-${n++}.md`));
    renameSync(join(root, f), to);
    moved.push(f);
  }
  return moved;
}

/**
 * The plugins that are off among those a tool list needs (the setup dialog says so beside the
 * template: it is set up anyway, and runs once they are on). Tools the catalog lacks are left out. Pure.
 */
export function offPluginsOf(toolNames = [], catalog = []) {
  const off = (toolNames || []).map(t => (catalog || []).find(c => c.name === (AGENT_TOOL_FOR[t] || t))).filter(c => c && !c.available);
  return [...new Set(off.map(c => c.plugin || c.group || c.name))];
}

/**
 * The files setup writes in the project (.lumispec/agents, and a line in .gitignore with Keep them
 * out of git): what "Prepare the project" commits and the panel's reminder names — the workspace
 * provider does the git part (src/workspaces/, projectReadiness / prepareProjectFolder).
 */
export const SETUP_PATHS = Object.freeze([PROJECT_AGENTS_DIR.split(/[\\/]/)[0], '.gitignore']);

/** What the Agents panel shows about the current project. → { project, folder, exists, count, isRepo, templates } (readiness: the route adds `prep`) */
export function projectAgentsStatus(env = {}, project = config.sourceDir, root = projectAgentsRoot(project)) {
  if (!root || !project) return { project: null, folder: null, exists: false, count: 0, isRepo: false, templates: [] };
  const dir = resolve(expandHome(project));
  const isRepo = existsSync(join(dir, '.git')), exists = isDir(root);
  return {
    project: dir,
    folder: root,
    exists,
    count: listAgents(env, root).filter(a => !a.app).length,
    isRepo,
    templates: BUILTIN_ORDER.map(kind => ({ kind, name: BUILTINS[kind].defaults.name, description: BUILTINS[kind].defaults.description, workspace: BUILTINS[kind].defaults.workspace, checked: !!BUILTINS[kind].defaults.checked, links: BUILTINS[kind].links || {}, offPlugins: offPluginsOf(BUILTINS[kind].defaults.tools, env.tools) })),
  };
}

/**
 * The fields of a built-in agent that still hold an earlier shipped value (BUILTIN_PREVIOUS) — so the
 * user never changed them — and the current default each moves to. A field whose old value is also
 * the current one is not out of date. → { field: newValue }
 */
function outdatedFields(agent, kind, all) {
  const links = builtinLinks(kind, all);
  const same = (x, y) => (Array.isArray(y)
    ? Array.isArray(x) && liveTools([...x]).sort().join(',') === liveTools([...y]).sort().join(',')   // retired tools were dropped on read
    : String(x ?? '').replace(/\r\n/g, '\n').trim() === String(y ?? '').replace(/\r\n/g, '\n').trim());
  const changes = {};
  for (const old of BUILTIN_PREVIOUS[kind] || []) {
    for (const [field, value] of Object.entries(old)) {
      if (field in changes || !same(agent[field], value)) continue;
      const now = LINK_FIELDS.includes(field) ? links[field] : BUILTINS[kind].defaults[field];
      if (!same(agent[field], now)) changes[field] = now;
    }
  }
  return changes;
}

/** A built-in agent written with an earlier default: its out-of-date fields move to the current default. → true when rewritten. */
function upgradeBuiltin(agent, kind, env, root, now) {
  const changes = outdatedFields(agent, kind, listAgents(env, root));
  if (!Object.keys(changes).length) return false;
  return !!updateAgent(agent.id, changes, env, root, now).agent;
}

/**
 * Is a project's agent made from a template behind it (#17 in docs/dev/AGENTS_IMPROVING.md)?
 * `fields`: those still holding an earlier template's value — the user never changed them, so an
 * update takes the new one; `missing`: templates the current one names (team, Before, After) that
 * the project lacks (Tester → Closer). A field the user changed is never listed. Why: a template fix
 * reached a project only on a hand "Reset to template", which also undoes the user's own changes;
 * in the runb01 run three were needed in one day. → { fields: [name], missing: [kind] }
 */
export function builtinOutdated(agent, all = []) {
  const kind = agent?.builtin;
  if (!BUILTINS[kind]) return { fields: [], missing: [] };
  const fields = Object.keys(outdatedFields(agent, kind, all));
  const have = new Set(all.map(a => a.builtin).filter(Boolean));
  const missing = builtinKindsWith([kind]).filter(k => k !== kind && !have.has(k));
  return { fields, missing };
}

/**
 * "Update from template": the templates it names that the project lacks are written first (so its
 * links can name them), then its out-of-date fields move to the current template. The user's own
 * changes stay — unlike Reset to template. Nothing is committed.
 * → { agent, added: [kind], updated: [field] } | { error, status }
 */
export function updateFromTemplate(id, env = {}, root = projectAgentsRoot(), now = new Date()) {
  const current = listAgents(env, root).find(a => a.id === id);
  if (!BUILTINS[current?.builtin]) return { error: `"${id}" was not made from a template.`, status: 400 };
  const { missing } = builtinOutdated(current, listAgents(env, root));
  for (const kind of missing) writeBuiltin(kind, env, root, now);
  const all = listAgents(env, root);
  const agent = all.find(a => a.id === id);
  const changes = outdatedFields(agent, agent.builtin, all);
  if (Object.keys(changes).length) {
    const out = updateAgent(id, changes, env, root, now);
    if (!out.agent) return out;
  }
  return { agent: listAgents(env, root).find(a => a.id === id), added: missing, updated: Object.keys(changes) };
}

/** For a built-in agent: which fields differ from its default (team, Before, After against the fellow built-ins' ids). */
export function changesFromBuiltin(agent, all = []) {
  const spec = BUILTINS[agent?.builtin];
  if (!spec) return [];
  return builtinChanges({ ...agent, name: agent.name }, spec.defaults, builtinLinks(agent.builtin, all)).filter(f => !(f === 'name' && new RegExp(`^${spec.defaults.name}( \\d+)?$`).test(agent.name)));
}

/**
 * "Reset to default" for a built-in agent: every shipped field back to its default (its team,
 * Before and After back to the fellow built-ins), the user's own settings kept — project folder, test command, On. The default
 * name only when no other agent has taken it. The file stays where it is. → updateAgent()'s answer.
 */
export function resetBuiltinAgent(id, env = {}, root = projectAgentsRoot(), now = new Date()) {
  const all = listAgents(env, root);
  const current = all.find(a => a.id === id);
  const spec = BUILTINS[current?.builtin];
  if (!spec) return { error: `"${id}" was not made from a template.`, status: 400 };
  const links = builtinLinks(current.builtin, all);
  const nameFree = !all.some(a => a.id !== id && a.name.toLowerCase() === spec.defaults.name.toLowerCase());
  const { enabled: _on, ...shipped } = spec.defaults;
  return updateAgent(id, { beforeReplaces: false, afterReplaces: false, ...shipped, ...links, name: nameFree ? spec.defaults.name : current.name }, env, root, now);
}
