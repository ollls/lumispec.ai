/**
 * Agents, step 4 (AGENTS.MD): the agent store. One markdown file per agent under data/agents/,
 * editable by hand:
 *
 *   ---
 *   name: Researcher
 *   description: Finds and reads web pages on a question and reports what they say, with sources.
 *   useWhen: questions that need several pages read and compared   (optional; the chat's routing hint)
 *   notFor: a single page the user named                          (optional)
 *   model: main                  (main = the chat's model at the time; else a backend id: llama, claude)
 *   tools: web_search, web_fetch (empty = no tools)
 *   maxRounds: 8
 *   resultChars: 8000
 *   tellLimits: true             (the app tells the agent its answer length and tool rounds)
 *   think: false                 (the model's reasoning; switched only where the model canThink())
 *   enabled: true
 *   app: designer                (only on an app agent: see APP_AGENT_KINDS)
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
import { mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, rmSync, existsSync } from 'fs';
import { resolve, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { parseFrontmatter } from './frontmatter.js';
import { AGENT_DEFAULTS, MAX_AGENT_ROUNDS, MIN_RESULT_CHARS, MAX_RESULT_CHARS, AGENT_TOOL } from './agentLoop.js';
import { clientFor, backendOptions } from './models/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const AGENTS_ROOT = resolve(__dirname, '../../data/agents');

export const MAIN_MODEL = 'main';
export const MAX_NAME_CHARS = 40;
export const MAX_DESCRIPTION_CHARS = 500;
const MAX_ROUTING_CHARS = 150;      // useWhen / notFor
export const MAX_PROMPT_CHARS = 20000;
export const MAX_TOOLS = 30;
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} _.-]*$/u;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,59}$/;
export const RESERVED_IDS = new Set(['options', 'events', 'runs', 'draft']);

/**
 * App agents: agents the app's own features run, never offered to the chat. Each kind is defined
 * here by the code that uses it — users configure one (model, Think, prompt, tools) but cannot
 * create a kind. The file carries `app: <kind>`; the default lives with the feature
 * (agentDesigner.js) and is written again whenever no agent of that kind exists.
 */
export const APP_AGENT_KINDS = Object.freeze({
  designer: Object.freeze({ id: 'agent-designer', feature: 'Draft from description' }),
});

/** What a new agent's form starts with. Saved agents keep their own values. */
export const NEW_AGENT_DEFAULTS = Object.freeze({
  model: MAIN_MODEL,
  tools: [],
  maxRounds: AGENT_DEFAULTS.maxRounds,
  resultChars: AGENT_DEFAULTS.resultChars,
  tellLimits: true,
  think: false,
  enabled: true,
});

export const LIMITS = Object.freeze({
  maxRounds: { min: 1, max: MAX_AGENT_ROUNDS },
  resultChars: { min: MIN_RESULT_CHARS, max: MAX_RESULT_CHARS },
  name: MAX_NAME_CHARS,
  description: MAX_DESCRIPTION_CHARS,
  useWhen: MAX_ROUTING_CHARS,
  notFor: MAX_ROUTING_CHARS,
  prompt: MAX_PROMPT_CHARS,
  tools: MAX_TOOLS,
});

// ── Pure helpers ─────────────────────────────────────────

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

export function slugify(name) {
  return String(name || '').toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '')
    .trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
}

export function isAgentId(id) { return ID_RE.test(String(id || '')); }

/** A tool list from an array or a comma / newline separated string, trimmed and de-duplicated. */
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
 * @param env.others  the other agents (for the unique-name rule): [{ id, name }]
 * → { agent, errors: [{ field, message }], warnings: [{ field, message }] }
 */
export function validateAgent(input = {}, { tools = [], models = [], others = [] } = {}) {
  const errors = [], warnings = [];
  const err = (field, message) => errors.push({ field, message });
  const warn = (field, message) => warnings.push({ field, message });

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

  const model = String(input.model ?? NEW_AGENT_DEFAULTS.model).trim() || MAIN_MODEL;
  const choice = models.find(m => m.id === model);
  if (!choice) err('model', `Unknown model "${model}". Choose one of: ${models.map(m => m.id).join(', ')}.`);
  else if (choice.configured === false) warn('model', `${choice.label} is not configured, so this agent cannot run until it is.`);

  const toolNames = parseToolList(input.tools ?? NEW_AGENT_DEFAULTS.tools);
  if (toolNames.includes(AGENT_TOOL)) err('tools', 'An agent cannot call other agents.');
  if (toolNames.length > MAX_TOOLS) err('tools', `An agent has at most ${MAX_TOOLS} tools.`);
  for (const t of toolNames) {
    if (t === AGENT_TOOL) continue;
    const known = tools.find(c => c.name === t);
    if (!known) err('tools', `There is no tool called "${t}".`);
    else if (!known.available) warn('tools', `"${t}" is off (the ${known.plugin} plugin, or the tool itself): the chat is not offered this agent until it is on again.`);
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
  const enabled = toBool(input.enabled, NEW_AGENT_DEFAULTS.enabled);
  const tellLimits = toBool(input.tellLimits, NEW_AGENT_DEFAULTS.tellLimits);
  const think = toBool(input.think, NEW_AGENT_DEFAULTS.think);
  const app = Object.hasOwn(APP_AGENT_KINDS, String(input.app ?? '')) ? String(input.app) : '';

  return {
    agent: { name, description, useWhen, notFor, model, tools: toolNames, maxRounds, resultChars, tellLimits, think, enabled, prompt, ...(app ? { app } : {}) },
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
enabled: ${a.enabled ? 'true' : 'false'}
${a.app ? `app: ${a.app}\n` : ''}created: ${a.created}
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
    tools: parseToolList(fm.tools ?? ''),
    maxRounds: fm.maxRounds ?? NEW_AGENT_DEFAULTS.maxRounds,
    resultChars: fm.resultChars ?? NEW_AGENT_DEFAULTS.resultChars,
    tellLimits: fm.tellLimits ?? 'true',
    think: fm.think ?? 'false',
    enabled: fm.enabled ?? 'true',
    app: fm.app ?? '',
    created: fm.created || null,
    updated: fm.updated || null,
    prompt: body.replace(/^\n+/, ''),
  };
}

/** What runAgent() takes. `model` main → no target (the chat's model when it runs). Pure. */
export function runnableAgent(a) {
  return {
    name: a.name,
    prompt: a.prompt,
    tools: a.tools,
    maxRounds: a.maxRounds,
    resultChars: a.resultChars,
    tellLimits: a.tellLimits !== false,
    think: a.think === true,
    target: a.model && a.model !== MAIN_MODEL ? { kind: a.model } : undefined,
  };
}

/** The model choices: "main" (the chat's model when the agent runs), then every backend. */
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
    ...backends.map(({ id, client }) => ({ id, ...describe(client) })),
  ];
}

/**
 * Can the chat be offered this agent now? Enabled, no errors, every tool available, its model
 * configured. → null, or the reason in words (for the card).
 */
export function unavailableReason(a) {
  if (a.app) return `an app agent (run by ${APP_AGENT_KINDS[a.app]?.feature || 'the app'}), never offered to the chat`;
  if (!a.enabled) return 'switched off';
  if (a.errors?.length) return a.errors[0].message;
  const w = (a.warnings || []).find(x => x.field === 'tools' || x.field === 'model');
  return w ? w.message : null;
}

// ── Files ────────────────────────────────────────────────

const fileOf = (root, id) => join(root, `${id}.md`);

function writeAtomic(path, text) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text, 'utf-8');
  renameSync(tmp, path);
}

/** Every agent file, parsed and checked against `env`: [{ id, …fields, errors, warnings }]. */
export function listAgents(env = {}, root = AGENTS_ROOT) {
  let files = [];
  try { files = readdirSync(root).filter(f => f.endsWith('.md') && isAgentId(f.slice(0, -3))); } catch { return []; }
  const raws = files.sort().map(f => {
    const id = f.slice(0, -3);
    try { return parseAgentFile(readFileSync(join(root, f), 'utf-8'), id); } catch { return null; }
  }).filter(Boolean);
  return raws.map(raw => {
    const others = raws.filter(o => o.id !== raw.id).map(o => ({ id: o.id, name: oneLine(o.name) }));
    const { agent, errors, warnings } = validateAgent(raw, { ...env, others });
    const feature = agent.app ? { feature: APP_AGENT_KINDS[agent.app].feature } : {};
    return { id: raw.id, ...agent, ...feature, created: raw.created, updated: raw.updated, errors, warnings };
  });
}

export function getAgent(id, env = {}, root = AGENTS_ROOT) {
  if (!isAgentId(id)) return null;
  return listAgents(env, root).find(a => a.id === id) || null;
}

/** Find an agent by id or by name (case-insensitive) — what the chat's `agent { name }` passes. */
export function findAgent(nameOrId, env = {}, root = AGENTS_ROOT) {
  const key = oneLine(nameOrId).toLowerCase();
  if (!key) return null;
  return listAgents(env, root).find(a => a.id === key || a.name.toLowerCase() === key) || null;
}

/** → { agent, warnings } or { errors, status } (400 invalid). Missing fields take the form defaults. */
export function createAgent(input, env = {}, root = AGENTS_ROOT, now = new Date()) {
  const existing = listAgents(env, root);
  const { app: _app, ...fields } = input || {};   // app agents come only from createAppAgent()
  const v = validateAgent({ ...NEW_AGENT_DEFAULTS, ...fields }, { ...env, others: existing });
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
export function updateAgent(id, changes, env = {}, root = AGENTS_ROOT, now = new Date()) {
  const all = listAgents(env, root);
  const current = all.find(a => a.id === id);
  if (!current) return { error: `No agent "${id}".`, status: 404 };
  const fields = ['name', 'description', 'useWhen', 'notFor', 'model', 'tools', 'maxRounds', 'resultChars', 'tellLimits', 'think', 'enabled', 'prompt'];
  const merged = Object.fromEntries(fields.map(f => [f, changes[f] !== undefined ? changes[f] : current[f]]));
  if (current.app) merged.app = current.app;   // an app agent stays one, whatever the request says
  const v = validateAgent(merged, { ...env, others: all.filter(a => a.id !== id) });
  if (v.errors.length) return { errors: v.errors, status: 400 };
  const stored = { ...v.agent, created: current.created || now.toISOString(), updated: now.toISOString() };
  writeAtomic(fileOf(root, id), renderAgentFile(stored));
  return { agent: { id, ...stored, errors: [], warnings: v.warnings }, warnings: v.warnings };
}

export function deleteAgent(id, root = AGENTS_ROOT) {
  if (!isAgentId(id) || !existsSync(fileOf(root, id))) return { error: `No agent "${id}".`, status: 404 };
  rmSync(fileOf(root, id));
  return { deleted: id };
}

/**
 * The agent of an app kind, written from `defaults` when there is none (first use, or deleted by
 * the user — "recreated"). Its id is the kind's, with a suffix if a user agent holds it; a name
 * taken by another agent gets " 2", " 3"… → the agent as listAgents() gives it.
 */
export function ensureAppAgent(kind, defaults, env = {}, root = AGENTS_ROOT, now = new Date()) {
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
