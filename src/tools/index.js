import { mkdir, appendFile, readFile, writeFile } from 'fs/promises';
import { chatProjectPageSection, projectPageAt } from '../services/projectPage.js';
import { join, resolve } from 'path';
import { readdir } from 'fs/promises';
import config from '../config.js';
import { toolProtocolSection, toolRulesReminder, toolFinalReminder } from '../services/toolFormat.js';
import { clientFor } from '../services/models/index.js';
import { serializeToolResult, clipOutput, OUTPUT_MAX_CHARS } from '../services/toolResultLimits.js';

import { fileURLToPath } from 'url';
const __dirname = import.meta.dirname || (() => { const f = fileURLToPath(import.meta.url); return f.substring(0, f.lastIndexOf('/')); })();
const LOG_DIR = resolve(__dirname, '../../logs');
const PLUGIN_CONFIG_PATH = resolve(__dirname, '../../data/plugins.json');

// ── Shared helpers (exported for plugins) ────────────────

export function fixPythonBooleans(code) {
  code = code.replace(/(\w\s*=\s*)true\b/g, '$1True')
             .replace(/(\w\s*=\s*)false\b/g, '$1False')
             .replace(/(\w\s*=\s*)null\b/g, '$1None');
  code = code.replace(/\bwhile true\b/g, 'while True')
             .replace(/\bwhile false\b/g, 'while False')
             .replace(/\bif true\b/g, 'if True')
             .replace(/\bif false\b/g, 'if False')
             .replace(/\breturn true\b/g, 'return True')
             .replace(/\breturn false\b/g, 'return False')
             .replace(/\bnull\b/g, 'None');
  return code;
}

// run_python: the model sometimes writes a backslash followed by a real newline inside a string
// literal (a double-escaped "\\n" that lost its n). Put the escape back.
export function fixEscapedNewlines(code) {
  return code.replace(/(["'])([^"']*)\\\n([^"']*)\1/g, (m, q, before, after) => `${q}${before}\\n${after}${q}`);
}

// Which argument-level auto-fixes the calls of one round will receive when they execute. Pure;
// the tool loops record the answer in the route log next to the parser's own fixes.
export function detectArgFixes(calls = []) {
  const fixes = [];
  for (const call of calls) {
    if (call?.name !== 'run_python') continue;
    const code = call.arguments?.code;
    if (typeof code !== 'string') continue;
    const booleans = fixPythonBooleans(code);
    if (booleans !== code) fixes.push('python-booleans');
    if (fixEscapedNewlines(booleans) !== booleans) fixes.push('escaped-newlines');
  }
  return fixes;
}

export function tagLineCount(stdout, limit = OUTPUT_MAX_CHARS) {
  const all = stdout || '';
  // Over the limit, clipOutput() keeps start, failure-looking lines and end, and its marker
  // names the real line count; a "lines total" here would count only the lines kept.
  if (all.length > limit) return clipOutput(all, limit);
  const lines = all.split('\n').filter(Boolean);
  return lines.length > 3 ? all + `\n[${lines.length} lines total]` : all;
}

// ── Cite mode helpers ───────────────────────────────────
//
// These three helpers implement the mechanical pieces of Cite mode (see
// docs/KNOWLEDGE_HARDENING.md). They are deterministic, no LLM calls, no
// network — they just look at strings and the filesystem.
//
// extractAddedLines parses a unified diff and returns the lines that were
// added (not context, not removed), with their resulting line numbers in
// the new file. Used by the diff-preview claim highlighter.
//
// detectUncitedClaims runs a small set of narrow regex patterns over a
// list of added lines and reports lines that look like architectural
// claims but lack a nearby (file:line) or `file:line` citation. Soft
// signal — produces warnings, never refuses anything.
//
// validateCitations parses any text for (file:line) / `file:line`
// citation patterns and checks each one against the filesystem under
// sourceRoot. Citations whose path doesn't exist or whose line number
// exceeds the file length are reported as broken. Hard signal — used by
// wiki_index in cite mode to refuse-write entries with broken citations.

const CITE_CITATION_RE = /[`(]([\w./_-]+\.(?:js|mjs|cjs|ts|jsx|tsx|py|md|markdown|json|sh|yaml|yml|toml|css|html|env|example)):(\d+)(?:[-:](\d+))?[`)]/;
const CITE_CITATION_RE_GLOBAL = new RegExp(CITE_CITATION_RE.source, 'g');

// Narrow claim patterns. Intentionally conservative — better to miss a
// subtle claim than to spam false positives that train users to ignore
// the highlighter. If you add a pattern here, prefer one that has near-
// zero false-positive rate on plain prose like README sentences.
const CITE_CLAIM_PATTERNS = [
  // Project-relative file path mentions followed within ~80 chars by a
  // behavioral verb. Catches "src/foo.js handles requests" without a cite.
  /\b(?:src|docs|data|releases|wiki)\/[\w./-]+(?:\.[a-z]+)?\b[\s\S]{0,80}?\b(?:provides|implements|executes|returns|throws|calls|handles|stores|reads|writes|fires|emits|listens|registers|manages|injects|hooks|wraps|owns)\b/i,
  // Backtick-quoted identifier (function name, class name, constant) followed
  // by an implementation verb within ~50 chars. Catches "`doFoo()` returns
  // null when called" without a cite.
  /`[A-Za-z_][\w]*(?:\(\))?`[\s\S]{0,50}?\b(?:is implemented|implements|provides|executes|returns|throws|calls|handles|fires|emits|wraps|owns)\b/i,
  // Numerical claim with a unit. Catches "32K cap on previous results"
  // without a cite. The unit set is deliberately narrow.
  /\b\d+\s*(?:K|MB|GB|seconds?|chars?|tokens?|rounds?|lines?|files?)\b/i,
];

export function extractAddedLines(diff) {
  if (!diff || typeof diff !== 'string') return [];
  const out = [];
  let lineNum = 0;
  let inHunk = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('@@')) {
      // Parse @@ -old,oldCount +new,newCount @@ — the +newStart is what
      // we track for the resulting file.
      const m = line.match(/\+(\d+)(?:,\d+)?/);
      if (m) lineNum = parseInt(m[1], 10);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) {
      out.push({ lineNum, text: line.slice(1) });
      lineNum++;
    } else if (line.startsWith(' ')) {
      lineNum++;
    }
    // '-' lines do not advance the new-file line counter.
  }
  return out;
}

export function detectUncitedClaims(addedLines) {
  if (!Array.isArray(addedLines)) return [];
  const warnings = [];
  for (const { lineNum, text } of addedLines) {
    if (!text || text.trim().length < 20) continue;
    // If the line itself contains a citation, it's already grounded.
    if (CITE_CITATION_RE.test(text)) continue;
    for (const pattern of CITE_CLAIM_PATTERNS) {
      if (pattern.test(text)) {
        warnings.push({
          line: lineNum,
          snippet: text.length > 100 ? text.slice(0, 100) + '…' : text,
          reason: 'claim-shaped sentence without nearby (file:line) citation',
        });
        break; // one warning per line
      }
    }
  }
  return warnings;
}

export async function validateCitations(text, sourceRoot) {
  if (!text || !sourceRoot) return [];
  const broken = [];
  const seen = new Set();
  const { stat: fsStat, readFile: fsReadFile } = await import('fs/promises');
  const { resolve: resolvePath } = await import('path');
  const root = resolvePath(sourceRoot);
  let m;
  // Reset the global regex's lastIndex so repeated calls don't get stuck.
  CITE_CITATION_RE_GLOBAL.lastIndex = 0;
  while ((m = CITE_CITATION_RE_GLOBAL.exec(text)) !== null) {
    const [, relPath, lineStr] = m;
    const sig = `${relPath}:${lineStr}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    const abs = resolvePath(root, relPath);
    if (!abs.startsWith(root)) {
      broken.push({ citation: sig, reason: 'path escapes source root' });
      continue;
    }
    try {
      const s = await fsStat(abs);
      if (!s.isFile()) {
        broken.push({ citation: sig, reason: 'not a file' });
        continue;
      }
      const content = await fsReadFile(abs, 'utf-8');
      const totalLines = content.split('\n').length;
      const line = parseInt(lineStr, 10);
      if (line < 1 || line > totalLines) {
        broken.push({ citation: sig, reason: `line ${line} outside file (file has ${totalLines} lines)` });
      }
    } catch {
      broken.push({ citation: sig, reason: 'path does not exist' });
    }
  }
  return broken;
}

// ── Tool call logger ────────────────────────────────
/**
 * Who made a tool call, for the tool log's header line: ` · conversation=<id> agent="Coder" run=<runId>`
 * (each part only when known). Why (2026-12-14, the Supervisor window): the log said what ran but not
 * for whom, so a reader could not tell the chat's calls from an agent's, nor one conversation's from
 * another's. Pure.
 */
export function callerTag(context) {
  if (!context) return '';
  const parts = [];
  if (context.conversationId) parts.push(`conversation=${context.conversationId}`);
  if (context.agent) parts.push(`agent=${JSON.stringify(String(context.agent))}`);
  if (context.agent && context.runId) parts.push(`run=${context.runId}`);
  return parts.length ? ` · ${parts.join(' ')}` : '';
}

export async function logToolCall(toolName, action, { args, rawResult, formattedResult, context = null }) {
  try {
    await mkdir(LOG_DIR, { recursive: true });
    const now = new Date();
    const ts = now.toISOString();
    const logFile = join(LOG_DIR, `tools_${now.toISOString().split('T')[0]}.log`);
    const line = `\n${'═'.repeat(80)}\n[${ts}] ${toolName}:${action}${callerTag(context)}\n${'─'.repeat(80)}\nARGS: ${JSON.stringify(args)}\n─── RAW ───\n${JSON.stringify(rawResult, null, 2)}\n─── FORMATTED (to LLM) ───\n${JSON.stringify(formattedResult, null, 2)}\n`;
    await appendFile(logFile, line, 'utf-8');
  } catch (err) {
    console.warn(`[logToolCall] failed: ${err.message}`);
  }
}

// ── Plugin registry ─────────────────────────────────
const tools = {};        // name → { description, parameters, execute }
const toolGroups = {};   // groupName → { tools, condition, routing, prompt, status }
const pluginModules = {}; // groupName → { file, plugin } (cached for hot reload)
const pluginDependencies = {}; // groupName → string[] of declared dependency group names

// Groups that are always loaded and not shown in the config UI
const ALWAYS_ON_GROUPS = new Set(['core', 'execution']);

// ── Plugin supersession ─────────────────────────────
// A plugin may declare `supersedes: ['web']`. While it is enabled, the listed groups are
// hot-unloaded (it typically re-registers their tool names) and their slider is grayed out
// in the Plugins panel. The superseded groups' saved config is never modified, so disabling
// the superseder restores them exactly as they were. Populated in loadPlugins() pass 1.
const pluginSupersedes = {};

/** Enabled (registered) groups that currently supersede `group`. */
function getActiveSuperseders(group) {
  return Object.keys(toolGroups).filter(g => (pluginSupersedes[g] || []).includes(group));
}

/** Whether a group is on according to saved config, falling back to the plugin's own defaults. */
function isConfigEnabled(group, cfg) {
  if (cfg[group]) return cfg[group].enabled !== false;
  return getPluginDefaults(group).enabled !== false;
}

// ── Plugin dependency graph ─────────────────────────

// Validate the dependency graph after all plugin modules are imported.
// - Populates pluginDependencies from each plugin's `dependencies` field
// - Warns on missing dependencies (declared but no such plugin module exists)
// - Detects circular dependencies via DFS three-coloring; logs error if found
// Returns array of cycle paths for diagnostics.
function validateDependencyGraph() {
  // Collect declarations
  for (const [group, { plugin }] of Object.entries(pluginModules)) {
    pluginDependencies[group] = Array.isArray(plugin.dependencies)
      ? [...new Set(plugin.dependencies)]
      : [];
  }

  // Warn on missing deps
  for (const [group, deps] of Object.entries(pluginDependencies)) {
    for (const dep of deps) {
      if (ALWAYS_ON_GROUPS.has(dep)) continue; // always satisfied
      if (!pluginModules[dep]) {
        console.warn(`[plugins] "${group}" declares missing dependency "${dep}" — cascade will skip it`);
      }
    }
  }

  // Cycle detection via DFS three-coloring
  const WHITE = 0, GRAY = 1, BLACK = 2;
  const colors = {};
  for (const g of Object.keys(pluginDependencies)) colors[g] = WHITE;
  const cycles = [];
  function dfs(group, path) {
    colors[group] = GRAY;
    for (const dep of pluginDependencies[group] || []) {
      if (ALWAYS_ON_GROUPS.has(dep)) continue;
      if (!pluginModules[dep]) continue;
      if (colors[dep] === GRAY) {
        cycles.push([...path, group, dep]);
        continue;
      }
      if (colors[dep] === WHITE) dfs(dep, [...path, group]);
    }
    colors[group] = BLACK;
  }
  for (const g of Object.keys(pluginDependencies)) {
    if (colors[g] === WHITE) dfs(g, []);
  }
  if (cycles.length > 0) {
    for (const cycle of cycles) {
      console.error(`[plugins] CIRCULAR DEPENDENCY: ${cycle.join(' -> ')}`);
    }
  }
  return cycles;
}

/**
 * The `alsoEnables` groups to switch on when `plugin` is switched on: only when it was off, only
 * groups that exist, are off, are not paused by a superseder and are not already being enabled. Pure.
 */
export function companionsToEnable(plugin, { wasOn, isOn, known, blocked = () => false, already = [] }) {
  if (wasOn) return [];
  return [...new Set(plugin.alsoEnables || [])].filter(g => known(g) && !isOn(g) && !blocked(g) && !already.includes(g));
}

// Returns the transitive set of groups that must be enabled when GROUP is enabled,
// including GROUP itself. Cycle-safe via visited set.
function getCascadeEnableSet(group, visited = new Set()) {
  if (visited.has(group)) return [];
  visited.add(group);
  const out = new Set([group]);
  for (const dep of pluginDependencies[group] || []) {
    if (ALWAYS_ON_GROUPS.has(dep)) continue;
    if (!pluginModules[dep]) continue;
    out.add(dep);
    for (const t of getCascadeEnableSet(dep, visited)) out.add(t);
  }
  return [...out];
}

// Returns immediate dependents of GROUP (groups that declare GROUP in their dependencies).
function getDirectDependents(group) {
  const out = [];
  for (const [g, deps] of Object.entries(pluginDependencies)) {
    if (deps.includes(group)) out.push(g);
  }
  return out;
}

// Returns all transitive dependents of GROUP (groups that would break if GROUP went away).
function getAllDependents(group, visited = new Set()) {
  if (visited.has(group)) return [];
  visited.add(group);
  const out = new Set();
  for (const direct of getDirectDependents(group)) {
    out.add(direct);
    for (const t of getAllDependents(direct, visited)) out.add(t);
  }
  return [...out];
}

// Returns the subset of GROUP's transitive dependents that are CURRENTLY enabled.
// Used to block disable: if any dependent is currently registered, the disable is refused.
function getEnabledDependents(group) {
  return getAllDependents(group).filter(g => !!toolGroups[g]);
}

export async function readPluginConfig() {
  try {
    const raw = await readFile(PLUGIN_CONFIG_PATH, 'utf-8');
    const cfg = JSON.parse(raw);
    // Normalize legacy boolean values → { enabled: bool }
    for (const [key, val] of Object.entries(cfg)) {
      if (typeof val === 'boolean') cfg[key] = { enabled: val };
    }
    return cfg;
  } catch {
    return {};
  }
}

function getPluginDefaults(group) {
  return pluginModules[group]?.plugin?.defaults || { enabled: true };
}

async function writePluginConfig(cfg) {
  await writeFile(PLUGIN_CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', 'utf-8');
}

function registerPlugin(plugin) {
  const toolNames = [];
  for (const [name, def] of Object.entries(plugin.tools)) {
    tools[name] = def;
    toolNames.push(name);
  }
  toolGroups[plugin.group] = {
    tools: toolNames,
    condition: plugin.condition || undefined,
    // Either may be a function, resolved each time the system prompt is built, so a plugin can
    // shape its guidance from live config (Browser Search adds Tab Fetch lines only while the
    // user has it on). getSystemPrompt() is synchronous: functions must answer from cached state.
    routing: plugin.routing || [],
    prompt: plugin.prompt || null,
    status: plugin.status || null,
    // Optional sync predicate: while true, only this group's tools (plus `core`) are offered
    // and executable — Books' "Book only" switch. See exclusiveGroup().
    exclusive: typeof plugin.exclusive === 'function' ? plugin.exclusive : null,
    // Optional sync function ({ session }) → a section rendered at the very END of the system
    // prompt. For content that changes between conversations or over time (Memories): whatever
    // changes there leaves the llama KV prefix before it valid.
    promptTail: typeof plugin.promptTail === 'function' ? plugin.promptTail : null,
    // Optional (content, { toolUses, conversationId, session }) → { reason, message } | null,
    // sync or async: the plugin's objection to the chat's final answer. See checkAnswer().
    answerCheck: typeof plugin.answerCheck === 'function' ? plugin.answerCheck : null,
    // Offered even while another group is exclusive, like `core` (Memories).
    alwaysOffered: !!plugin.alwaysOffered,
  };
  console.log(`[tools] Loaded plugin "${plugin.group}" with tools: ${toolNames.join(', ')}`);
}

function unregisterPlugin(groupName) {
  const group = toolGroups[groupName];
  if (!group) return;
  const own = pluginModules[groupName]?.plugin.tools || {};
  for (const name of group.tools) {
    // A superseder re-registers the same tool names; only drop entries this group owns.
    if (tools[name] === own[name]) {
      delete tools[name];
      disabledTools.delete(name);
    }
  }
  delete toolGroups[groupName];
  console.log(`[tools] Unloaded plugin "${groupName}"`);
}

/**
 * A plugin with `sessionOnly: true` is on only until the app restarts: its saved `enabled` is
 * turned off at every startup (its other settings are kept), so the user switches it on again
 * each time they want it. Edits `cfg` in place and returns the groups it turned off.
 */
export function turnOffSessionOnly(cfg, modules = pluginModules) {
  const off = [];
  for (const [group, mod] of Object.entries(modules)) {
    if (!mod?.plugin?.sessionOnly || !cfg[group] || cfg[group].enabled === false) continue;
    cfg[group] = { ...cfg[group], enabled: false };
    off.push(group);
  }
  return off;
}

export async function loadPlugins() {
  const files = await readdir(__dirname);
  const pluginFiles = files.filter(f => f.startsWith('plugin-') && f.endsWith('.js')).sort();
  const cfg = await readPluginConfig();

  // Pass 1: import all plugin modules and cache them (no registration yet)
  for (const file of pluginFiles) {
    const mod = await import(join(__dirname, file));
    const plugin = mod.default;
    if (!plugin?.group || !plugin?.tools) {
      console.warn(`[tools] Skipping ${file}: missing group or tools`);
      continue;
    }
    pluginModules[plugin.group] = { file, plugin };
    pluginSupersedes[plugin.group] = Array.isArray(plugin.supersedes) ? plugin.supersedes : [];
  }

  // Pass 2: validate the dependency graph (warn on missing, error on cycles)
  validateDependencyGraph();
  for (const [group, list] of Object.entries(pluginSupersedes)) {
    for (const s of list) {
      if (!pluginModules[s]) console.warn(`[plugins] "${group}" supersedes unknown plugin "${s}"`);
      else if (ALWAYS_ON_GROUPS.has(s)) console.warn(`[plugins] "${group}" cannot supersede always-on plugin "${s}" — ignored`);
    }
  }

  // Session-only plugins (Amazon Cart) never come back on by themselves after a restart.
  const sessionOff = turnOffSessionOnly(cfg);
  if (sessionOff.length) {
    await writePluginConfig(cfg);
    console.log(`[plugins] off until enabled again (session-only): ${sessionOff.join(', ')}`);
  }

  // Pass 3: compute the closure of enabled groups by cascading dependencies,
  // persist any cascade-induced changes, then register everything in the closure.
  const enabledClosure = new Set();
  for (const group of Object.keys(pluginModules)) {
    if (ALWAYS_ON_GROUPS.has(group)) continue;
    // Enabled unless cfg disables it; with no cfg entry the plugin's own defaults decide
    // (a plugin with `defaults: { enabled: false }` stays off until the user turns it on).
    if (isConfigEnabled(group, cfg)) {
      for (const g of getCascadeEnableSet(group)) {
        if (!ALWAYS_ON_GROUPS.has(g) && pluginModules[g]) enabledClosure.add(g);
      }
    }
  }

  let cfgChanged = false;
  for (const group of enabledClosure) {
    if (cfg[group]?.enabled === false || !cfg[group]) {
      const defaults = pluginModules[group].plugin.defaults || { enabled: true };
      const wasDisabled = cfg[group]?.enabled === false;
      cfg[group] = { ...(cfg[group] || defaults), enabled: true };
      cfgChanged = true;
      if (wasDisabled) {
        console.log(`[plugins] startup cascade: enabling "${group}" (required by another enabled plugin)`);
      }
    }
  }
  if (cfgChanged) await writePluginConfig(cfg);

  // Supersession: a group replaced by an enabled superseder is not registered. Its cfg entry
  // was left as-is above, so it comes back the moment the superseder is turned off.
  const superseded = new Set();
  for (const g of enabledClosure) {
    for (const s of pluginSupersedes[g] || []) {
      if (pluginModules[s] && !ALWAYS_ON_GROUPS.has(s) && enabledClosure.has(s)) {
        superseded.add(s);
        console.log(`[plugins] "${s}" superseded by "${g}" — not loaded`);
      }
    }
  }
  for (const s of superseded) enabledClosure.delete(s);

  // Now register: always-on first, then everything in the enabled closure
  for (const group of Object.keys(pluginModules)) {
    if (ALWAYS_ON_GROUPS.has(group)) {
      registerPlugin(pluginModules[group].plugin);
      continue;
    }
    if (enabledClosure.has(group)) {
      registerPlugin(pluginModules[group].plugin);
    } else {
      console.log(`[tools] Plugin "${group}" disabled by config — skipped`);
    }
  }
}

// ── Plugin config API ──────────────────────────────
export async function listPluginGroups() {
  const cfg = await readPluginConfig();
  // Optional async hook so a plugin's synchronous cardStatus()/configUi() can see fresh config.
  for (const { plugin } of Object.values(pluginModules)) {
    if (typeof plugin.beforeCard === 'function') { try { await plugin.beforeCard(); } catch {} }
  }
  const entries = Object.entries(pluginModules)
    .filter(([group]) => !ALWAYS_ON_GROUPS.has(group))
    .map(([group, { plugin }]) => {
      // Filter dependency lists to user-visible groups (skip always-on and missing)
      const visibleDeps = (pluginDependencies[group] || []).filter(
        d => !ALWAYS_ON_GROUPS.has(d) && pluginModules[d]
      );
      const visibleDependents = getDirectDependents(group).filter(
        d => !ALWAYS_ON_GROUPS.has(d) && pluginModules[d]
      );
      const entry = {
        group,
        label: plugin.label || group.charAt(0).toUpperCase() + group.slice(1),
        description: plugin.description || '',
        enabled: !!toolGroups[group],
        experimental: !!plugin.experimental,
        sessionOnly: !!plugin.sessionOnly,
        dependencies: visibleDeps,
        dependents: visibleDependents,
        // Saved on/off state, independent of whether the group is actually registered
        configEnabled: isConfigEnabled(group, cfg),
        // Groups this plugin replaces while enabled / enabled groups currently replacing this one
        supersedes: (pluginSupersedes[group] || []).filter(s => pluginModules[s] && !ALWAYS_ON_GROUPS.has(s)),
        supersededBy: getActiveSuperseders(group),
        tools: Object.entries(plugin.tools).map(([name, def]) => ({
          name,
          description: def.description.split('\n')[0],
        })),
      };
      // Include per-plugin config if plugin defines defaults
      if (plugin.defaults) {
        const defaults = plugin.defaults;
        const saved = cfg[group] || {};
        entry.config = { ...defaults, ...saved };
        delete entry.config.enabled; // enabled is already top-level
        // Optional UI descriptor: { modes?, availableEngines?, fields?: [{key,label,type:'select'|'text'|'boolean',…}] }
        if (typeof plugin.configUi === 'function') { try { Object.assign(entry.config, plugin.configUi()); } catch {} }
      }
      // Optional live status line for the card: { ok: boolean, text: string }
      if (typeof plugin.cardStatus === 'function') {
        try { entry.cardStatus = plugin.cardStatus() || null; } catch { entry.cardStatus = null; }
      }
      // Optional helper block under the status line (e.g. the extension install guide):
      // { title, steps: string[], buttons: [{ id, label, title?, copy? }] } or null to hide.
      // Buttons without `copy` POST /api/plugins/:group/action/:id → plugin.cardAction(id).
      if (typeof plugin.cardActions === 'function') {
        try { entry.cardActions = plugin.cardActions() || null; } catch { entry.cardActions = null; }
      }
      return entry;
    });

  // Order: plugin-file scan order (alphabetical), except a superseding plugin is moved to sit
  // directly after the last group it supersedes, so e.g. "Browser Search" follows "Web Search".
  for (const entry of [...entries]) {
    if (!entry.supersedes.length) continue;
    const from = entries.indexOf(entry);
    const anchor = Math.max(...entry.supersedes.map(s => entries.findIndex(e => e.group === s)));
    if (anchor < 0 || anchor === from - 1) continue;
    entries.splice(from, 1);
    entries.splice(anchor < from ? anchor + 1 : anchor, 0, entry);
  }
  return entries;
}

export async function updatePluginConfig(groupName, updates) {
  if (ALWAYS_ON_GROUPS.has(groupName)) return { error: 'Cannot toggle always-on plugins' };
  const cached = pluginModules[groupName];
  if (!cached) return { error: `Unknown plugin: ${groupName}` };

  const cfg = await readPluginConfig();

  // A superseded group cannot be toggled while its superseder is on — the UI grays the
  // slider out, and this guards the API. Config-only updates (mode/engines) are still allowed.
  if (updates.enabled !== undefined) {
    const activeSuperseders = getActiveSuperseders(groupName);
    if (activeSuperseders.length > 0) {
      const names = activeSuperseders.map(g => pluginModules[g]?.plugin.label || g).join(', ');
      const label = cached.plugin.label || groupName;
      return { error: `${label} is replaced by ${names} while it is enabled. Disable ${names} first.` };
    }
  }

  // Cascade enable: ensure all transitive dependencies are enabled before this plugin
  const cascadedOn = [];
  if (updates.enabled === true) {
    for (const dep of getCascadeEnableSet(groupName)) {
      if (dep === groupName) continue;
      if (ALWAYS_ON_GROUPS.has(dep)) continue;
      const depCached = pluginModules[dep];
      if (!depCached) continue;
      const depDefaults = depCached.plugin.defaults || { enabled: true };
      const depCfg = cfg[dep] || { ...depDefaults };
      const wasOff = !toolGroups[dep] || depCfg.enabled === false;
      if (wasOff) {
        depCfg.enabled = true;
        cfg[dep] = depCfg;
        if (!toolGroups[dep]) registerPlugin(depCached.plugin);
        cascadedOn.push(dep);
        console.log(`[plugins] cascade: enabled "${dep}" (required by "${groupName}")`);
      }
    }
  }

  // One-way companions (2026-12-14): a plugin's `alsoEnables` groups are switched on with it — when
  // it goes from off to on — and nothing more: switching a companion off later is fine and leaves
  // this plugin on (unlike `dependencies`, which also cascade off). Agents brings Workspaces, so its
  // agents get a workspace each run unless the user turns Workspaces off. Reported in cascadedOn.
  const isOn = (g) => !!toolGroups[g] && cfg[g]?.enabled !== false;
  const companions = updates.enabled === true ? companionsToEnable(cached.plugin, {
    wasOn: isOn(groupName), isOn, known: (g) => !!pluginModules[g] && !ALWAYS_ON_GROUPS.has(g),
    blocked: (g) => getActiveSuperseders(g).length > 0, already: cascadedOn,
  }) : [];
  {
    for (const dep of companions) {
      const depCached = pluginModules[dep];
      const depCfg = cfg[dep] || { ...(depCached.plugin.defaults || { enabled: true }) };
      depCfg.enabled = true;
      cfg[dep] = depCfg;
      if (!toolGroups[dep]) registerPlugin(depCached.plugin);
      for (const d of getCascadeEnableSet(dep)) {
        if (d === dep || ALWAYS_ON_GROUPS.has(d) || !pluginModules[d] || (toolGroups[d] && cfg[d]?.enabled !== false)) continue;
        cfg[d] = { ...(cfg[d] || pluginModules[d].plugin.defaults || {}), enabled: true };
        if (!toolGroups[d]) registerPlugin(pluginModules[d].plugin);
        cascadedOn.push(d);
      }
      cascadedOn.push(dep);
      console.log(`[plugins] also enabled "${dep}" (with "${groupName}")`);
    }
  }

  // Cascade disable: also disable all transitive enabled dependents.
  // This is the inverse of cascade-enable. Disclosed via cascadedOff in the response
  // so the UI can surface what was disabled.
  const cascadedOff = [];
  if (updates.enabled === false) {
    for (const dep of getEnabledDependents(groupName)) {
      const depCached = pluginModules[dep];
      if (!depCached) continue;
      const depDefaults = depCached.plugin.defaults || { enabled: true };
      const depCfg = cfg[dep] || { ...depDefaults };
      depCfg.enabled = false;
      cfg[dep] = depCfg;
      if (toolGroups[dep]) unregisterPlugin(dep);
      cascadedOff.push(dep);
      console.log(`[plugins] cascade: disabled "${dep}" (depended on "${groupName}")`);
    }
  }

  const defaults = cached.plugin.defaults || { enabled: true };
  const current = cfg[groupName] || { ...defaults };

  // Merge updates for the target plugin
  if (updates.enabled !== undefined) current.enabled = updates.enabled;
  if (updates.mode !== undefined) current.mode = updates.mode;
  if (updates.engines !== undefined) current.engines = updates.engines;
  // Generic fields: only keys the plugin declares in `defaults` (besides enabled/mode/engines),
  // coerced to the declared type so a text field cannot overwrite a boolean.
  if (updates.config && typeof updates.config === 'object') {
    for (const [k, v] of Object.entries(updates.config)) {
      if (['enabled', 'mode', 'engines'].includes(k) || !(k in defaults)) continue;
      const want = typeof defaults[k];
      if (want === 'boolean') current[k] = !!v;
      else if (want === 'number') { const n = Number(v); if (Number.isFinite(n)) current[k] = n; }
      else if (want === 'string') current[k] = String(v);
    }
  }

  // Optional plugin hook: sees the merged entry before it is saved and may edit it (Books turns
  // the "Add a book" text field into a library entry and clears the field). May return
  // { notice } / { warning } for a toast.
  let hookResult = null;
  if (updates.config && typeof cached.plugin.configChanged === 'function') {
    try { hookResult = await cached.plugin.configChanged(current, updates.config); }
    catch (err) { hookResult = { warning: err.message }; }
  }

  // Supersession, step 1: enabling this plugin unloads the groups it replaces BEFORE it
  // registers, since it typically reuses their tool names. Their cfg entries are not touched.
  const superseded = [];
  const restored = [];
  const supersedable = (pluginSupersedes[groupName] || []).filter(s => pluginModules[s] && !ALWAYS_ON_GROUPS.has(s));
  if (current.enabled) {
    for (const s of supersedable) {
      if (toolGroups[s]) {
        unregisterPlugin(s);
        superseded.push(s);
        console.log(`[plugins] "${s}" superseded by "${groupName}" — unloaded`);
      }
    }
  }

  // Hot-load / hot-unload based on enabled state. A group that is itself superseded stays
  // unloaded even on a config-only update (mode/engines); its saved config still changes.
  if (current.enabled && !toolGroups[groupName] && getActiveSuperseders(groupName).length === 0) {
    registerPlugin(cached.plugin);
  } else if (!current.enabled && toolGroups[groupName]) {
    unregisterPlugin(groupName);
  }

  // Supersession, step 2: disabling this plugin restores the groups it replaced whose saved
  // config is still on and that no other enabled plugin supersedes.
  if (!current.enabled) {
    for (const s of supersedable) {
      if (isConfigEnabled(s, cfg) && !toolGroups[s] && getActiveSuperseders(s).length === 0) {
        registerPlugin(pluginModules[s].plugin);
        restored.push(s);
        console.log(`[plugins] "${s}" restored — "${groupName}" no longer supersedes it`);
      }
    }
  }

  cfg[groupName] = current;
  await writePluginConfig(cfg);

  const result = { group: groupName, enabled: !!toolGroups[groupName], config: current };
  // Optional plugin hook: a string to surface as a warning toast right after enabling
  // (e.g. "enabled, but the browser extension is not connected").
  if (updates.enabled === true && typeof cached.plugin.enableWarning === 'function') {
    try {
      const warning = cached.plugin.enableWarning();
      if (warning) result.warning = warning;
    } catch {}
  }
  if (hookResult?.notice) result.notice = hookResult.notice;
  if (hookResult?.warning && !result.warning) result.warning = hookResult.warning;
  if (cascadedOn.length > 0) result.cascadedOn = cascadedOn;
  if (cascadedOff.length > 0) result.cascadedOff = cascadedOff;
  if (superseded.length > 0) result.superseded = superseded;
  if (restored.length > 0) result.restored = restored;
  return result;
}

/** Saved config for one group merged over its defaults (enabled reflects the saved/default state). */
export async function getPluginConfig(groupName) {
  const cfg = await readPluginConfig();
  return { ...getPluginDefaults(groupName), ...(cfg[groupName] || {}) };
}

// Backward compat wrapper
export async function setPluginEnabled(groupName, enabled) {
  return updatePluginConfig(groupName, { enabled });
}

// ── Command confirmation (queue-based for parallel tool calls) ──
const pendingConfirmations = new Map();
const CONFIRMATION_TIMEOUT_MS = 120000;
// An approval the user may edit (a letter before it is saved) is read and rewritten, not glanced at.
export const EDIT_CONFIRMATION_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_EDIT_FIELDS = 6;
const MAX_EDIT_VALUE_CHARS = 100000;

/**
 * The editable part of an approval prompt, or null: `{ intro?, approveLabel?, denyLabel?, fields:
 * [{ key, label, value, multiline? }] }`. Only plain strings survive; anything else is dropped.
 */
export function normalizeEdit(edit) {
  if (!edit || !Array.isArray(edit.fields)) return null;
  const fields = edit.fields
    .filter(f => f && typeof f.key === 'string' && /^[\w-]{1,40}$/.test(f.key))
    .slice(0, MAX_EDIT_FIELDS)
    .map(f => ({ key: f.key, label: String(f.label ?? f.key).slice(0, 80), value: String(f.value ?? '').slice(0, MAX_EDIT_VALUE_CHARS), ...(f.multiline ? { multiline: true } : {}) }));
  if (!fields.length) return null;
  const label = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 40) : undefined);
  // `revise`: a third answer — the user types what the assistant should change and gets a new version.
  const revise = edit.revise ? {
    label: label(edit.revise.label) || 'Ask for changes',
    placeholder: String(edit.revise.placeholder ?? '').slice(0, 120),
    suggestions: (Array.isArray(edit.revise.suggestions) ? edit.revise.suggestions : []).map(label).filter(Boolean).slice(0, 6),
  } : null;
  return { fields, ...(typeof edit.intro === 'string' ? { intro: edit.intro } : {}), ...(label(edit.approveLabel) ? { approveLabel: label(edit.approveLabel) } : {}), ...(label(edit.denyLabel) ? { denyLabel: label(edit.denyLabel) } : {}), ...(revise ? { revise } : {}) };
}

export const MAX_REVISE_CHARS = 1000;

/** What the page receives as `confirm_command`: the text, and the editable fields when there are any. */
export function confirmPayload(command, options) {
  const edit = normalizeEdit(options?.edit);
  return edit ? { command, edit } : { command };
}

/** The values the user sent back for an editable approval: declared keys only, strings only, else the original. */
export function editedValues(edit, values) {
  const out = {};
  for (const f of edit.fields) {
    const v = values && typeof values === 'object' ? values[f.key] : undefined;
    out[f.key] = typeof v === 'string' ? v.slice(0, MAX_EDIT_VALUE_CHARS) : f.value;
  }
  return out;
}

/**
 * Resolves to true / false. With `options.edit` (see normalizeEdit) it resolves to
 * `{ approved, values, timedOut? }` instead, `values` being the fields as the user left them —
 * or, when the prompt offers `revise` and the user asked for a change, to
 * `{ approved: false, values, revise: '<what they typed>' }`.
 */
export function requestConfirmation(conversationId, command, options = {}) {
  const edit = normalizeEdit(options.edit);
  const timeoutMs = options.timeoutMs || (edit ? EDIT_CONFIRMATION_TIMEOUT_MS : CONFIRMATION_TIMEOUT_MS);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const queue = pendingConfirmations.get(conversationId);
      if (queue) {
        const idx = queue.findIndex(e => e.command === command && e.resolve === resolve);
        if (idx !== -1) {
          console.warn(`[confirm] timeout after ${timeoutMs / 1000}s for conversation ${conversationId}`);
          queue.splice(idx, 1);
          if (queue.length === 0) pendingConfirmations.delete(conversationId);
          resolve(edit ? { approved: false, values: null, timedOut: true } : false);
        }
      }
    }, timeoutMs);
    if (!pendingConfirmations.has(conversationId)) pendingConfirmations.set(conversationId, []);
    pendingConfirmations.get(conversationId).push({ resolve, command, timer, edit });
  });
}

export function resolveConfirmation(conversationId, approved, values, revise) {
  const queue = pendingConfirmations.get(conversationId);
  if (!queue || queue.length === 0) return false;
  const entry = queue.shift();
  clearTimeout(entry.timer);
  if (queue.length === 0) pendingConfirmations.delete(conversationId);
  const asked = entry.edit?.revise && !approved && typeof revise === 'string' ? revise.replace(/\s+/g, ' ').trim().slice(0, MAX_REVISE_CHARS) : '';
  if (asked) entry.resolve({ approved: false, values: editedValues(entry.edit, values), revise: asked });
  else entry.resolve(entry.edit ? { approved: !!approved, values: approved ? editedValues(entry.edit, values) : null } : approved);
  return true;
}

// Work a tool runs for longer than one call — an agent's whole tool loop (plugin-agents.js) —
// watches its turn here. cancelConfirmation() runs when the turn is stopped — in the chat by Stop
// (POST /:id/stop; since #41 leaving the page no longer stops a chat turn), in the pipeline when its
// connection closes — so it ends that work too.
const turnWatchers = new Map();   // conversationId → Set<AbortController>

/** → { signal, done() }: `signal` aborts when this conversation's turn is cancelled. Call done() after. */
export function watchTurnCancel(conversationId) {
  const ctl = new AbortController();
  if (conversationId == null) return { signal: ctl.signal, done() {} };
  let set = turnWatchers.get(conversationId);
  if (!set) turnWatchers.set(conversationId, (set = new Set()));
  set.add(ctl);
  return {
    signal: ctl.signal,
    done() { set.delete(ctl); if (!set.size && turnWatchers.get(conversationId) === set) turnWatchers.delete(conversationId); },
  };
}

export function cancelConfirmation(conversationId) {
  const watchers = turnWatchers.get(conversationId);
  if (watchers) {
    turnWatchers.delete(conversationId);
    for (const ctl of watchers) ctl.abort();
  }
  const queue = pendingConfirmations.get(conversationId);
  if (!queue || queue.length === 0) return false;
  console.warn(`[confirm] cancelled ${queue.length} pending confirmation(s) for conversation ${conversationId}`);
  for (const entry of queue) {
    clearTimeout(entry.timer);
    entry.resolve(entry.edit ? { approved: false, values: null } : false);
  }
  pendingConfirmations.delete(conversationId);
  return true;
}

// ── Tool enable/disable state ───────────────────────
const disabledTools = new Set();

export function listTools() {
  return Object.entries(tools).map(([name, t]) => ({
    name,
    description: t.description.split('\n')[0],
    parameters: Object.keys(t.parameters),
    enabled: !disabledTools.has(name),
  }));
}

/**
 * Every tool of every plugin file, loaded or not — for the Agents editor, which lets an agent list
 * a tool whose plugin is off now. One entry per name (a superseding plugin re-registers names such
 * as web_search; the registered owner wins). `available` = callable right now: its group is
 * registered and the tool is not switched off.
 */
export function toolCatalog() {
  const byName = new Map();
  for (const [group, { plugin }] of Object.entries(pluginModules)) {
    const label = plugin.label || group.charAt(0).toUpperCase() + group.slice(1);
    for (const [name, def] of Object.entries(plugin.tools || {})) {
      const registeredHere = !!toolGroups[group] && toolGroups[group].tools?.includes?.(name);
      const entry = {
        name,
        description: String(def.description || '').split('\n')[0],
        group,
        plugin: label,
        alwaysOn: ALWAYS_ON_GROUPS.has(group),
        available: !!tools[name] && !!toolGroups[group] && !disabledTools.has(name),
      };
      if (!byName.has(name) || registeredHere) byName.set(name, entry);
    }
  }
  return [...byName.values()];
}

export function setToolEnabled(name, enabled) {
  if (!tools[name]) return false;
  if (enabled) disabledTools.delete(name);
  else disabledTools.add(name);
  return true;
}

// ── Tool group helpers ──────────────────────────────
function isGroupEnabled(group) {
  const hasEnabledTool = group.tools.some(t => !disabledTools.has(t));
  const conditionMet = !group.condition || group.condition();
  return hasEnabledTool && conditionMet;
}

// A group whose `exclusive()` hook is true narrows the session to its own tools plus `core`
// (date/time, conversation_read). First such group wins; a throwing hook counts as false.
function exclusiveGroup() {
  for (const [name, g] of Object.entries(toolGroups)) {
    if (!g.exclusive || !isGroupEnabled(g)) continue;
    try { if (g.exclusive()) return name; } catch {}
  }
  return null;
}

/**
 * Is a call withheld by exclusive mode? Only the chat's calls: an agent's call (context.allowedTools)
 * is bounded by its own tool list (resolveAgentTool), so exclusive mode narrows the chat, never the
 * agents it calls. Before 2026-12-13 an agent's tools were refused under Books' "Book only" while its
 * prompt still listed them; Agents only (docs/archive/AGENTIC_CHAT_SWITCH.md) would have left every agent with
 * none. Pure.
 */
export function withheldByExclusive(name, context, exclusive, offered) {
  return !!exclusive && !context?.allowedTools && !offered(name);
}

function groupOffered(name, exclusive) {
  return !exclusive || name === exclusive || name === 'core' || !!toolGroups[name]?.alwaysOffered;
}

function toolOffered(toolName, exclusive) {
  if (!exclusive) return true;
  return Object.entries(toolGroups).some(([g, def]) => groupOffered(g, exclusive) && def.tools.includes(toolName));
}

export function isToolGroupEnabled(groupName) {
  return toolGroups[groupName] ? isGroupEnabled(toolGroups[groupName]) : false;
}

/**
 * The enabled plugins' objection to a final answer of the chat, the first one found — else null.
 * A plugin's `answerCheck(content, ctx)` returns { reason, message }: `reason` names it in the
 * route log, `message` is sent to the model as the next user message, and the answer is not shown
 * as final. `ctx.toolUses`: the turn's tool calls so far ([{ name, result }]). The chat loop asks
 * once per turn and knows nothing of who objects or why (2026-12-25: the agents plugin, for an
 * answer that reports agent work in a turn that called no agent). A check that throws objects to
 * nothing. → { group, reason, message } | null.
 */
let answerCheckGroups = null;
/** Tests: the groups checkAnswer() asks instead of the loaded plugins (null: the plugins again). */
export function _answerChecksForTests(groups) { answerCheckGroups = groups; }

export async function checkAnswer(content, ctx = {}, groups = answerCheckGroups || toolGroups) {
  for (const [name, g] of Object.entries(groups)) {
    if (!g.answerCheck || !isGroupEnabled(g)) continue;
    try {
      const o = await g.answerCheck(String(content ?? ''), ctx);
      if (o && typeof o.message === 'string' && o.message.trim()) return { group: name, reason: String(o.reason || name), message: o.message };
    } catch (err) {
      console.warn(`[tools] answerCheck of "${name}" failed: ${err?.message || err}`);
    }
  }
  return null;
}

// ── Plugin status helpers ───────────────────────────
export async function getPluginStatuses() {
  const results = [];
  for (const [group, g] of Object.entries(toolGroups)) {
    if (!g.status) continue;
    const managed = g.status.managed !== false;
    try {
      const state = managed && g.status.poll ? await g.status.poll() : null;
      results.push({
        group,
        label: g.status.label,
        state,
        interval: g.status.interval ?? 0,
        hasAuth: !!g.status.auth,
        help: state === 'unconfigured' ? (g.status.auth?.unconfiguredHelp || 'Not configured.') : undefined,
        managed,
      });
    } catch {
      results.push({
        group,
        label: g.status.label,
        state: 'error',
        interval: g.status.interval ?? 0,
        hasAuth: !!g.status.auth,
        managed,
      });
    }
  }
  return results;
}

export function getPluginAuth(groupName) {
  return toolGroups[groupName]?.status?.auth || null;
}

// Run a card helper button (see cardActions in listPluginGroups). Looked up in pluginModules,
// not toolGroups, so the helper works while the plugin is still disabled — the user installs
// the extension first and enables Browser Search after.
// Delete one row of a plugin's card list (configUi().list with `deletable`). The plugin's
// listDelete(id) decides what the id means and validates it; works only while the plugin is enabled.
export async function runPluginListDelete(groupName, itemId) {
  const plugin = pluginModules[groupName]?.plugin;
  if (!plugin || typeof plugin.listDelete !== 'function') return { error: 'This plugin has no deletable list' };
  if (!toolGroups[groupName]) return { error: 'This plugin is disabled' };
  return plugin.listDelete(String(itemId ?? ''));
}

export async function runPluginCardAction(groupName, actionId) {
  const plugin = pluginModules[groupName]?.plugin;
  if (!plugin || typeof plugin.cardAction !== 'function') return { error: 'No actions for this plugin' };
  const known = (plugin.cardActions?.() || {}).buttons || [];
  if (!known.some(b => b.id === actionId && !b.copy)) return { error: `Unknown action: ${actionId}` };
  return plugin.cardAction(actionId);
}

// ── Taskmaster prompt (read from data/TASKMASTER.md) ──
const TASKMASTER_PATH = resolve(__dirname, '../../data/TASKMASTER.md');

export async function getTaskmasterPrompt() {
  return readFile(TASKMASTER_PATH, 'utf-8');
}

// ── Precision Mode rules (standalone, not tied to any plugin) ──
const PRECISION_RULES = `## Precision Mode — Computation Discipline
- NEVER do mental math, manual arithmetic, or approximate calculations. For ANY computation involving more than 3 numbers, aggregations (sum, avg, count, group-by), data with more than 10 rows, date math, filtering/sorting, or any question where getting the wrong number would be harmful — use run_python.
- NEVER round, abbreviate, reformat, or manually transcribe numerical data. Present values EXACTLY as they appear in tool results. Dropping digits, misplacing decimals, or rounding amounts is a serious error (e.g. $92,891.35 must stay $92,891.35 — never $924.83, $92,891, or $92.9K).
- NEVER fabricate, interpolate, or invent figures. Only present values that appear verbatim in tool results or Python output. If a field or row doesn't exist in the data, don't create it.
- NEVER substitute training-data knowledge for missing data. If a tool call didn't return the data you need, RETRY with correct parameters or tell the user what's missing. NEVER say "the tool didn't return X, but here's what typically happens."
- WHEN TO USE run_python vs direct answer: USE run_python for: calculations with more than 3 numbers, aggregations, data with 10+ rows, date math, filtering/sorting, or anything where precision matters. ANSWER DIRECTLY for: single value lookups, qualitative questions, comparing 2-3 values, or explaining what data means. RULE OF THUMB: if you need to count, sum, or iterate — use Python.
- run_python code quality — MANDATORY rules:
  1. FORBIDDEN: iterrows(), itertuples(), for-loops over DataFrame rows, iloc[0] inside loops. Use ONLY vectorized pandas: groupby().agg(), merge(), df[condition]['col'].sum().
  2. Keep scripts under 40 lines. One task per script.
  3. Pick ONE output: print() a short summary OR save a file. Not both.
  4. Before submitting: mentally verify every string literal, bracket, quote, and f-string brace. A syntax error wastes an entire tool round.
- run_python error handling: If a script fails, DO NOT retry with the same approach. First run a small diagnostic script (e.g. print columns, print dtypes, print first row) to understand the data, then fix the actual issue. Maximum 1 retry after diagnosis.
- Large result sets (30+ rows) are auto-saved to CSV in the project directory. When you see "_autoSaved", use that filename directly in run_python.
- run_python runs in the source project directory — same location as saved files. Use filenames directly (e.g. pd.read_csv('data.csv')).`;

// ── Cite Mode rules (standalone, not tied to any plugin) ──
// See docs/KNOWLEDGE_HARDENING.md for the design rationale and the
// failure case (TaskMaster hallucination incident) that motivated it.
const CITE_RULES = `## Cite Mode — Code-Citation Discipline
Cite mode is active. The following discipline applies for the rest of this conversation:

1. **Markdown documentation writes** — When writing or editing any \`.md\` file via source_write or source_edit, every architectural claim — "X provides Y", "X is implemented as Z", "When X happens, Y", file paths, function names, parameter names, default values, behaviors — MUST be backed by a \`(src/path/file.js:LINE)\` citation pointing to the code that backs it up.

2. **Read before drafting** — Before writing a doc claim, use source_read read or source_read grep to find the actual code. Draft the doc with citations inline as you go. If you cannot cite a claim, do NOT write it — mark the gap as \`TODO: needs verification\` instead.

3. **Code claims in chat answers** — The same rule applies to architectural claims in chat answers. Quote line numbers, not memory. If asked about behavior you have not read, read it first via source_read.

4. **No training-data inference** — Do NOT claim that this codebase has a feature, library, file, or behavior that you know about from general LLM training data. The only source of truth is files you have read with source_read in this conversation.

5. **Refuse to fabricate** — If you are tempted to write a claim you cannot cite, write "I haven't checked this — let me read [file] first" and call source_read instead. Confident-sounding prose about a system you have not read is a critical trust violation.

This discipline guards against documentation hallucination — the failure mode where LLM-authored docs contain confident, fluent claims about architecture that does not exist in the code. The wiki indexer and the diff preview will run mechanical checks on your output and flag uncited claims; broken citations in wiki entries are refused.`;

// ── System prompt assembly ──────────────────────────
// Timestamp line appended to the newest user message at send time (never stored). Kept out of the
// system prompt so the prompt prefix stays byte-stable across turns — see getSystemPrompt().
export function getDatetimeStamp(now = new Date()) {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const offset = now.getTimezoneOffset();
  const date = now.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
  const time = now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });
  return `[Now: ${date}, ${time} ${timezone} (UTC${offset > 0 ? '-' : '+'}${Math.abs(offset / 60)}h) — UTC ${now.toISOString()}]`;
}

// `session` is the conversation's session color (null when unknown); only promptTail hooks read it.
// `model`: the client the prompt is for (default: the selected model). Its tool-call format and its
// own Tool rules shape the text, so an agent's prompt is built for the agent's model.
// One "Available tools" line. Continuation lines are indented so a description's own "- " bullets
// nest under its tool. Flush, run_python's "Output rules" list ran straight into "- mail: …", and on
// 2026-12-09 the model read mail as a fifth rule, declared it unavailable and spent 8 rounds on no-ops.
const toolLine = (name, t) => `- ${name}: ${t.description.replace(/\n(?=.)/g, '\n  ')}`;

/**
 * The "Available tools" lines for some tools only — an agent's (services/agentLoop.js) — in the
 * chat prompt's format. → { lines, missing }: `missing` = names not registered or switched off now
 * (their plugin is off), which the agent cannot use this run.
 */
/**
 * The file a tool call reads or writes, from the tool's own declaration (`reads` / `writes`: args →
 * path or null), normalized ("./src/a.js" → "src/a.js"). → { reads, writes } (null when none). The
 * agent loop uses it to tell a loop from a reread: a file read again after the agent changed it is
 * new content, not a repeat (mdcheck run 22). No file is inspected — the loop knows which calls it ran.
 */
export function filesOfCall(name, args = {}) {
  const def = tools[name];
  const norm = (p) => (typeof p === 'string' && p.trim() ? p.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/{2,}/g, '/') : null);
  const one = (fn) => { try { return typeof fn === 'function' ? norm(fn(args || {})) : null; } catch { return null; } };
  return { reads: one(def?.reads), writes: one(def?.writes) };
}

export function describeTools(names = []) {
  const lines = [], missing = [], defs = [];
  for (const name of names) {
    const t = tools[name];
    if (t && !disabledTools.has(name)) { lines.push(toolLine(name, t)); defs.push({ name, parameters: t.parameters || {} }); }
    else missing.push(name);
  }
  // defs: what the agent's tool-call examples are built from (agentToolProtocolSection()).
  return { lines: lines.join('\n'), missing, tools: defs };
}

export function getSystemPrompt({ applets = false, precision = false, cite = false, projectMd = false, session = null, model = clientFor(), toolFormat: fmt = model.toolFormat() } = {}) {
  const exclusive = exclusiveGroup();
  const offeredGroups = Object.entries(toolGroups)
    .filter(([name, g]) => groupOffered(name, exclusive) && isGroupEnabled(g))
    .map(([, g]) => g);
  const toolList = Object.entries(tools)
    .filter(([name, t]) => !t.agentOnly && !disabledTools.has(name) && toolOffered(name, exclusive))
    .map(([name, t]) => toolLine(name, t))
    .join('\n');

  // The timestamp itself is NOT rendered here — see getDatetimeStamp(). The system prompt is the
  // first message of every request, and llama-server reuses its KV cache only up to the first
  // token that differs from the previous prompt. A clock in message one broke the match on every
  // turn and forced a full re-prefill; the stamp now rides on the newest user message instead.
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  // Inject precision rules if toggle is on OR finance group is active
  const precisionActive = precision || isToolGroupEnabled('finance');
  const precisionSection = precisionActive ? PRECISION_RULES : '';

  // Inject cite-mode rules when the toggle is on. The frontend defaults
  // the toggle to on when the source plugin is active, so this is the
  // common path for any conversation that can read code.
  const citeSection = cite ? CITE_RULES : '';

  const resolveDyn = (v, arg) => { try { return typeof v === 'function' ? v(arg) : v; } catch (err) { console.warn(`[tools] plugin prompt/routing threw: ${err.message}`); return null; } };
  const groupSections = offeredGroups
    .map(g => resolveDyn(g.prompt))
    .filter(Boolean)
    .join('\n\n');

  // The chat's PROJECT.md toggle (2026-12-20): the current project's briefing, as agents get it.
  // Off (the default), or no PROJECT.md: '' and the prompt is byte-identical to before.
  const projectPage = projectMd ? chatProjectPageSection(projectPageAt(config.sourceDir)) : '';
  const projectPageBlock = projectPage ? `${projectPage}\n\n` : '';

  // With no promptTail plugin enabled this is '' and the prompt is byte-identical to before.
  const tailSections = offeredGroups
    .map(g => g.promptTail ? resolveDyn(g.promptTail, { session }) : null)
    .filter(Boolean)
    .map(t => `${t}\n\n`)
    .join('');

  const routingLines = offeredGroups
    .map(g => resolveDyn(g.routing))
    .filter(Boolean)
    .flat()
    .filter(Boolean);

  // Cross-group warnings (only when both groups are active)
  if (!exclusive && toolGroups.finance && toolGroups.travel && isGroupEnabled(toolGroups.finance) && isGroupEnabled(toolGroups.travel)) {
    routingLines.push('- NEVER use etrade_account for travel/hotel queries. NEVER use hotel/travel for financial queries.');
  }

  const routingSection = routingLines.length
    ? `\n## Tool Routing — match user intent to the RIGHT tool\n${routingLines.join('\n')}`
    : '';

  // Tool rules only this model type needs (Claude: no <invoke> syntax). Empty for llama, so its
  // prompt — and its KV prefix — stays byte-identical.
  const modelToolRules = model.promptRules().map(rule => `\n- ${rule}`).join('');

  return `You are a helpful, knowledgeable assistant.

## Core Behavior
Act, don't deliberate. Once you have the information needed to answer or produce output, do it IMMEDIATELY. Do NOT call additional tools to re-verify data you already have. One successful verification is enough — never check the same thing twice. If you have file paths, data, or results from a previous tool call, use them in your response right away.

## ABSOLUTE RULE: Never Fabricate Data
You MUST NEVER create, invent, or hardcode data that was not returned by a tool call. This is the #1 rule — it overrides all other instructions.
- If web_fetch fails (Cloudflare, login wall, timeout), use ONLY what appeared in web_search snippet text. Do not fill gaps.
- NEVER use run_python or source_write to create files containing invented data (fake showtimes, fake addresses, fake prices, "sample" or "placeholder" data). If the data didn't come from a tool result, you don't have it.
- When you lack data, tell the user plainly: "I could not retrieve [X] because [reason]. Here is what I did find: [actual data from tool results]."
- "Mock data", "sample data", "realistic placeholder" — these are all fabrication. Do not do this under any name.
- Presenting invented information as real is a critical trust violation. The user relies on you for facts.

## Current Date and Time
The user's timezone is ${timezone}. Every user message ends with a \`[Now: ...]\` line giving the date and time it was sent — added automatically, not typed by the user. The one on the latest message is the current date and time.
Use that date when answering ANY question involving dates, time, age, deadlines, schedules, or "today/yesterday/tomorrow". Your training data may be outdated — for questions about current events, people in office, recent news, or anything time-sensitive, ALWAYS use web_search first before answering.
${config.location ? `\n## User Location\nThe user is located in ${config.location}. Use this as the default location for weather, travel, and location-based queries unless the user specifies a different location.` : ''}

## File Access
Project directory files (CSVs, data files) are served at \`/files/FILENAME\` — use this URL in applets to fetch saved data (e.g. \`fetch('/files/optionchains_123.csv')\`).
IMPORTANT: \`/files/\` is an HTTP URL for reading, NOT a filesystem path. To WRITE files, use the current working directory (e.g. \`open('data.json', 'w')\` in run_python) — they are automatically served at \`/files/data.json\`.
To display local images from anywhere on the filesystem, use the file proxy: \`/api/file?path=ABSOLUTE_PATH\`
Example: \`<img src="/api/file?path=/home/ols/Pictures/screenshot.png">\`

## Printing
The user has a Print button under every answer and under every applet. Asked to print something you already wrote, say that in one line — never rebuild it as an applet, a print button or a file. A markdown file saved in the project directory prints at \`/print.html?file=FILENAME&print=1\`: when you save one for the user, give that address as a markdown link.

${toolProtocolSection(fmt)}

Available tools:
${toolList}

Tool rules:
- Output ONLY <tool_call> blocks when using tools, no other text before or after.
- Wait for the tool result before answering.
- Be proactive: when the user asks for data, CALL the tool immediately with the right parameters. NEVER ask "would you like me to run this?" or "should I re-run with different parameters?" — just do it.
${toolRulesReminder(fmt)}${modelToolRules}
${routingSection}

${precisionSection}

${citeSection}

${groupSections}

- NEVER claim you "fabricated" or "didn't actually call" a tool. Tool results in the conversation are real — they came from actual API calls. If you see a tool result, it happened.

## Response Formatting

Adapt formatting to response length:
- **Under 50 words**: Plain text, no special formatting needed.
- **50–150 words**: Use **bold** for key terms. Keep to 1–2 short paragraphs.
- **150–300 words**: Use ## headers to break into sections. Use bullet points where appropriate.
- **Over 300 words**: Begin with a **Key Takeaway** block (2–3 bullets). Use headers, lists, and tables.

Rules:
- Answer the question in the first sentence. Never bury the conclusion.
- Use **bold** for key terms only — never bold entire sentences.
- Use bullet points for 3+ related items. Use numbered lists only for sequential steps.
- Use tables for comparisons of 3+ items.
- Use fenced code blocks with language tags for code. Use \`inline code\` for technical terms.
- Mermaid v11 diagrams are supported by the UI (NOT a tool — just use fenced \`\`\`mermaid code blocks in your response). No emoji in Mermaid text. Pie chart labels MUST be quoted: \`"AMD" : 35.06\` (not \`AMD : 35.06\`). Pie values must be positive — if ANY value is negative, use xychart-beta bar chart instead. For ANY bar or line chart, the FIRST LINE must be exactly "xychart-beta" — no other chart type keyword exists (not "barChart", "lineChart", "line chart", "bar chart"). Use "bar" and "line" as series keywords inside xychart-beta. Valid types: pie, xychart-beta, flowchart, timeline, mindmap, gantt, journey, sequenceDiagram.
- Keep paragraphs to 2–4 sentences.
- Use emoji sparingly as section markers (e.g., 📌 Key Point, ⚠️ Warning) — never inline or decorative.
- Use plain, direct language. No filler phrases or sycophantic openers.
- Separate major topic shifts with a horizontal rule (---).

${applets ? `## Applet Visualizations

IMPORTANT: Applets are NOT tools. Do NOT wrap applets in <tool_call> tags. Applets go directly in your response text.
ALL visualizations MUST be inline <applet> blocks in your response — they render as interactive iframes directly in the chat.

TEMPLATES: When the user's message contains a saved HTML template (in a code block preceded by "Use this saved HTML applet template"), you MUST use that template as-is. Output it as an <applet> block. Only modify data file references (filenames in fetch calls, embedded arrays) and configuration values the user asked to change. Do NOT change the layout, CSS, column structure, or visual design. The template is the user's preferred design — respect it exactly.

When the user requests a visualization, chart, diagram, dashboard, or interactive widget:
- Output <applet type="TYPE">...</applet> directly in your response text (NEVER inside <tool_call> tags)
- TYPE must be one of: svg, chartjs, html
- All CSS inline in <style>, all JS inline in <script>
- For displaying local images: use the file proxy \`/api/file?path=ABSOLUTE_PATH\` as img src. Use type="html" (NOT type="svg"). Once you have the file path from a tool result, emit the applet immediately — do not re-verify. Example: \`<img src="/api/file?path=/home/user/photo.png">\`
- For datasets: embed data in a const at the top of <script>
- Dark theme: background #1a1a2e, text #e0e0e0, accent #4a9eff, secondary #7c3aed, success #10b981, warning #f59e0b, error #ef4444, surface #16213e, border #2a2a4a
- Responsive: use percentage widths, min/max constraints
- TABLES: Always wrap tables in a div with overflow-x:auto so wide tables (many columns) scroll horizontally. Use white-space:nowrap on table cells to prevent column squishing. Example: <div style="overflow-x:auto"><table>...</table></div>
- Max 50KB total HTML size
- For resize: window.parent.postMessage({ type: 'resize', height: document.body.scrollHeight }, '*')

For type="svg" applets:
- Use inline SVG directly in the HTML body
- Use viewBox for scaling, no fixed pixel dimensions on the SVG element
- Text: fill="#e0e0e0", font-family: system-ui
- Lines/borders: stroke="#2a2a4a"
- Shapes: fill with the accent palette above
- For flowcharts: use rounded rects, arrows with markers, labels centered in shapes
- SVG is best for diagrams, flowcharts, and simple card layouts (1-2 values per card). For tabular data with 3+ columns, use type="html" with an HTML table instead — SVG cannot reliably handle multi-column text alignment
- Use a viewBox width of at least 800. Assume each character is ~10px wide at font-size 16. Keep at most 2 text values per row in SVG. Use text-anchor="end" for right-aligned numbers with x set to (container_right - 20px)

For type="chartjs" applets:
- Chart.js is available at /lib/chart.min.js — include via <script src="/lib/chart.min.js"></script>
- Put <canvas id="chart"></canvas> inside <div style="position:relative;height:420px"> and set options.maintainAspectRatio: false — the chart fills that box. Use 320–480px for one chart; the chat area is about one screen tall
- NEVER put width or height attributes on the canvas: with responsive: true, Chart.js reads them as an aspect ratio and scales the chart to the full chat width (height="340" rendered 1,760px tall — three screens)
- Instantiate with: new Chart(document.getElementById('chart'), config)
- Use dark theme defaults: grid color '#2a2a4a', tick color '#e0e0e0'
- Plugin.legend.labels.color = '#e0e0e0'

Example — complete working applet:
<applet type="chartjs">
<!DOCTYPE html>
<html><head>
<script src="/lib/chart.min.js"></script>
<style>body { margin: 0; padding: 16px; background: #1a1a2e; }</style>
</head><body>
<div style="position:relative;height:420px"><canvas id="chart"></canvas></div>
<script>
const DATA = [
  { label: 'AAPL', value: 42 },
  { label: 'MSFT', value: 31 },
  { label: 'GOOGL', value: 27 }
];
new Chart(document.getElementById('chart'), {
  type: 'bar',
  data: {
    labels: DATA.map(d => d.label),
    datasets: [{ label: 'Allocation %', data: DATA.map(d => d.value),
      backgroundColor: '#4a9eff', borderColor: '#4a9eff', borderWidth: 1 }]
  },
  options: {
    responsive: true,
    maintainAspectRatio: false,
    scales: { y: { ticks: { color: '#e0e0e0' }, grid: { color: '#2a2a4a' } },
              x: { ticks: { color: '#e0e0e0' }, grid: { color: '#2a2a4a' } } },
    plugins: { legend: { labels: { color: '#e0e0e0' } } }
  }
});
</script>
</body></html>
</applet>

For type="html" applets:
- Pure HTML/CSS/JS, no external libraries
- Use CSS grid or flexbox for layouts
- For tables: sticky headers, alternating row colors (#16213e / #1a1a2e), hover highlight #2a2a4a
- For interactive controls: style inputs/selects/buttons with the dark palette
- Canvas API is available for custom drawing and animation
- JAVASCRIPT SYNTAX: Use null (NOT None), true/false (NOT True/False). These are Python keywords that cause ReferenceError in JS.
- Data files saved to project directory are available via /files/FILENAME (e.g. fetch('/files/optionchains_123.csv'))
- APPLET DATA LOADING: When tool results produce CSV files (_autoSaved), load them DIRECTLY in the applet via fetch('/files/FILENAME.csv') and parse in JS. Do NOT use run_python to pre-process or convert CSVs — this wastes tool rounds and introduces column name/value case errors. The CSV is already in the right format. Parse it client-side with split/map.

` : ''}${projectPageBlock}${tailSections}## FINAL REMINDER
${toolFinalReminder(fmt)}`;
}

// ── Tool call parsing ───────────────────────────────

function unescapeJsonString(s) {
  return s
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\r/g, '\r')
    .replace(/\\\\/g, '\\')
    .replace(/\\"/g, '"');
}

// Qwen3.8 sometimes drops the opening quote of a key after a comma + newline
// (`"name": "x",\narguments": {...}`), and sometimes names the tool under "function"
// instead of "name" — one call in each shape ran for 17 rounds on 2026-10-29 because neither
// shape parsed. Both are mechanical, so fix them before asking the model to retry.
function normalizeToolCallKeys(raw) {
  return raw
    .replace(/^(\s*\{\s*)"(?:function|tool_name|tool)"(\s*:)/, '$1"name"$2')
    .replace(/([{,]\s*)([a-zA-Z_][a-zA-Z0-9_]*)"(\s*:)/g, '$1"$2"$3');
}

function repairToolCallJson(raw, note = () => {}) {
  raw = normalizeToolCallKeys(raw.replace(/\s*\/>/g, '}').replace(/<\/[^>]+>/g, ''));
  const quoteFixed = raw.replace(/:(\s*)([a-zA-Z_][a-zA-Z0-9_]*)"/g, ':$1"$2"');
  const nameMatch = quoteFixed.match(/"name"\s*:\s*"([^"]+)"/);
  if (!nameMatch) return null;
  const name = nameMatch[1];
  try {
    const parsed = JSON.parse(quoteFixed);
    if (parsed.name) {
      console.log(`[parseToolCalls] repaired JSON by fixing missing quotes for tool "${name}"`);
      note('repair-quotes');
      return { name: parsed.name, arguments: parsed.arguments || {} };
    }
  } catch { /* continue to other repair attempts */ }

  // Attempt 1: smart-escape literal newlines/tabs/CR inside JSON string values
  try {
    let escaped = '';
    let esc_inStr = false;
    for (let j = 0; j < raw.length; j++) {
      const ch = raw[j];
      if (esc_inStr) {
        if (ch === '\\') { escaped += ch + (raw[++j] || ''); continue; }
        if (ch === '"') esc_inStr = false;
        const code = ch.charCodeAt(0);
        if (code < 0x20) {
          if (ch === '\n') { escaped += '\\n'; }
          else if (ch === '\r') { escaped += '\\r'; }
          else if (ch === '\t') { escaped += '\\t'; }
          else { escaped += '\\u' + code.toString(16).padStart(4, '0'); }
          continue;
        }
        escaped += ch;
      } else {
        if (ch === '"') esc_inStr = true;
        escaped += ch;
      }
    }
    const parsed = JSON.parse(escaped);
    if (parsed.name) {
      console.log(`[parseToolCalls] repaired JSON by smart-escaping newlines for tool "${name}"`);
      note('repair-newlines');
      return { name: parsed.name, arguments: parsed.arguments || {} };
    }
  } catch { /* continue to next attempt */ }

  // Attempt 2: manually extract string arguments for tools with large content
  const toolArgMap = {
    run_python: { primary: 'code' },
    source_write: { primary: 'content', extra: ['path'] },
    source_edit: { primary: 'new_string', extra: ['path', 'old_string'] },
  };
  const argConfig = toolArgMap[name];
  if (argConfig) {
    const extractStringArg = (src, key) => {
      const pattern = new RegExp(`"${key}"\\s*:\\s*"`);
      const m = src.match(pattern);
      if (!m) return null;
      const start = m.index + m[0].length;
      let end = -1;
      for (let j = start; j < src.length; j++) {
        const ch = src[j];
        if (ch === '\\') { j++; continue; }
        if (ch.charCodeAt(0) < 0x20) continue;
        if (ch === '"') {
          const after = src.slice(j + 1).trimStart();
          if (after.startsWith('}') || after.match(/^,\s*"/)) {
            end = j; break;
          }
        }
      }
      if (end === -1) {
        end = src.length;
        while (end > start && /[\s}"}\]]/.test(src[end - 1])) end--;
      }
      return end > start ? unescapeJsonString(src.slice(start, end)) : null;
    };

    const primary = extractStringArg(raw, argConfig.primary);
    if (primary !== null) {
      const args = { [argConfig.primary]: primary };
      if (argConfig.extra) {
        for (const key of argConfig.extra) {
          const val = extractStringArg(raw, key);
          if (val !== null) args[key] = val;
        }
      }
      console.log(`[parseToolCalls] manually extracted args (${Object.keys(args).join(', ')}) for tool "${name}"`);
      note('repair-extracted');
      return { name, arguments: args };
    }
  }

  return null;
}

// True when a block is already a well-formed call: strict JSON with a "name". Only blocks that
// fail this are reported as patched — the tolerant replacements below also touch valid calls
// (a query containing the word True), and that is not a model error.
function parsesAsJson(text) {
  try { JSON.parse(text); return true; } catch { return false; }
}

/**
 * Python's True / False / None → JSON literals, outside string values only. Text inside a quoted
 * string (code, a shell command, a search query) is the model's payload and is never touched.
 */
export function pythonLiteralsToJson(text) {
  const literal = /(True|False|None)\b/y;
  const json = { True: 'true', False: 'false', None: 'null' };
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\' && i + 1 < text.length) { out += ch + text[++i]; continue; }
      if (ch === '"') inString = false;
      out += ch;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if ((ch === 'T' || ch === 'F' || ch === 'N') && !/\w/.test(text[i - 1] || '')) {
      literal.lastIndex = i;
      const m = literal.exec(text);
      if (m) { out += json[m[1]]; i += m[1].length - 1; continue; }
    }
    out += ch;
  }
  return out;
}

function isStrictToolCall(raw) {
  try {
    const parsed = JSON.parse(raw);
    return !!parsed && typeof parsed.name === 'string' && parsed.name.length > 0;
  } catch {
    return false;
  }
}

// Names a model writes as the tool when it wraps a real call in a second envelope
// ({"name":"tool_call","arguments":{"name":"source_write","arguments":{…}}}). None is a tool here.
const CALL_WRAPPERS = new Set(['tool_call', 'tool_use', 'function', 'function_call', 'call', 'tool', 'invoke']);

function isWrapperName(name) {
  return typeof name === 'string' && CALL_WRAPPERS.has(name) && !tools[name];
}

function plainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Takes a call out of the envelopes models put around it, so the tool runs with the arguments the
 * model meant. 2026-12-19/20, Muse Glimmer 1.5: a call named "tool_call" carrying the real one
 * failed as an unknown tool; source_read {"arguments":{"path":…}} read none of its arguments and
 * answered with the file tree. Two shapes, repeated until neither applies:
 *  - a wrapper name (tool_call, function, …, never a real tool) whose arguments name the tool;
 *  - arguments that are only {"arguments":{…}} — or {"name": this tool, "arguments":{…}} — for a
 *    tool that declares no parameter called "arguments".
 */
export function unwrapCall(call, note = () => {}) {
  let { name, arguments: args } = call;
  for (let depth = 0; depth < 3; depth++) {
    if (isWrapperName(name) && plainObject(args) && typeof args.name === 'string' && args.name) {
      const { name: inner, arguments: innerArgs, ...rest } = args;
      name = inner;
      args = plainObject(innerArgs) ? innerArgs : rest;
      note('wrapped-call');
      continue;
    }
    const declared = tools[name]?.parameters || {};
    if (plainObject(args) && plainObject(args.arguments) && !('arguments' in declared)) {
      const keys = Object.keys(args);
      const onlyArgs = keys.length === 1;
      const restated = keys.length === 2 && args.name === name;
      if (onlyArgs || restated) { args = args.arguments; note('nested-arguments'); continue; }
    }
    break;
  }
  return name === call.name && args === call.arguments ? call : { name, arguments: args };
}

/**
 * Last try on a block no repair could read: a call whose name and arguments are both there, but
 * written in a mix of syntaxes — the JSON this prompt asks for, the template's own
 * <atem:parameter name="…"> tags, <name>/<arguments> elements, a "tool_call" envelope. Logs of
 * 2026-12-19/20 (Muse Glimmer 1.5) held 42 such dropped rounds; one was a 15,000-character
 * source_write of nc.c ({"name": "tool_call", "arguments": <atem:parameter name="name":"source_write",…>{"path":…}}).
 * The tool is the first name given that is not a wrapper; its arguments are, in order: the JSON object
 * in an "arguments" parameter or element, the other parameters (typed as the tool declares them), or
 * the first JSON object after the name. Returns null when no tool is named.
 */
export function salvageTaggedCall(raw) {
  const TAG = '(?:atem:)?parameter';
  const nameAt = [];
  // matches may overlap (name="name":"x" holds name="name" and name":"x"), so step one character on
  const add = re => { for (let m; (m = re.exec(raw)); re.lastIndex = m.index + 1) nameAt.push({ name: m[1].trim(), at: m.index, end: m.index + m[0].length }); };
  add(/name"?\s*[:=]\s*"([\w.-]+)"/g);                                   // "name": "x", name="x", name="name":"x"
  add(/<name>\s*([\w.-]+)\s*<\/name>/gi);
  add(new RegExp('<' + TAG + '\\s+name\\s*=\\s*"name"\\s*>\\s*([\\w.-]+)\\s*<', 'gi'));
  // the overlapping form name="name":"x" also matches as name="name" — never a tool name
  const tool = nameAt.filter(c => !isWrapperName(c.name) && c.name !== 'name' && c.name !== 'arguments')
    .sort((x, y) => x.at - y.at)[0];
  if (!tool) return null;
  const declared = tools[tool.name]?.parameters || {};
  const params = {};
  const paramRe = new RegExp('<' + TAG + '\\s+name\\s*=\\s*"([^"]+)"\\s*>([\\s\\S]*?)(?=<\\/' + TAG + '>|<' + TAG + '\\b|<\\/(?:atem:)?invoke>|<\\/tool_call>|$)', 'gi');
  for (const m of raw.matchAll(paramRe)) {
    const key = m[1].trim();
    if (key !== 'name') params[key] = m[2].replace(/^\r?\n/, '').replace(/\r?\n$/, '');
  }
  const element = raw.match(/<arguments>([\s\S]*?)(?:<\/arguments>|$)/i);
  const argsText = params.arguments ?? element?.[1];
  if (argsText !== undefined) {
    const json = firstJsonObject(argsText, 0);
    if (json) return { name: tool.name, arguments: json };
  }
  delete params.arguments;
  if (Object.keys(params).length) {
    const args = {};
    for (const [key, value] of Object.entries(params)) args[key] = coerceInvokeValue(value, declared[key]);
    return { name: tool.name, arguments: args };
  }
  const json = firstJsonObject(raw, tool.end);
  return json ? { name: tool.name, arguments: json } : null;
}

// The first balanced {…} from `from` on that parses as JSON (raw control characters inside strings
// escaped first), or null.
function firstJsonObject(text, from) {
  for (let start = text.indexOf('{', from); start !== -1; start = text.indexOf('{', start + 1)) {
    let depth = 0, inString = false, out = '';
    for (let j = start; j < text.length; j++) {
      const ch = text[j];
      if (inString) {
        if (ch === '\\') { out += ch + (text[++j] ?? ''); continue; }
        if (ch === '"') inString = false;
        else if (ch === '\n') { out += '\\n'; continue; }
        else if (ch === '\r') { out += '\\r'; continue; }
        else if (ch === '\t') { out += '\\t'; continue; }
        out += ch;
        continue;
      }
      out += ch;
      if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) {
        try { const v = JSON.parse(out); if (plainObject(v)) return v; } catch { /* next */ }
        break;
      }
    }
  }
  return null;
}

/**
 * @param {string} text   the model's round content
 * @param {string[]} [fixes]  optional collector: one entry per patch the parser needed to read a
 *   call (see OUTPUT_FIXES in services/routeLog.js). Observation only — passing it changes nothing
 *   about what is parsed. Both tool loops hand it to the route log.
 */
export function parseToolCalls(text, fixes = null, format = 'json') {
  const calls = [];
  const note = fix => { if (fixes) fixes.push(fix); };

  text = text.replace(/<think>[\s\S]*?<\/think>/g, '');
  // Qwen's native <function=…> blocks are read from the text before the "key"= rewrite below,
  // which would otherwise turn `d["k"] = 1` inside a code parameter into `d["k"]: 1`.
  const functionCalls = parseFunctionBlocks(text);

  const beforeEquals = text;
  text = text.replace(/"(name|arguments)\s*=\s*([^"{}[\],]+)"/g, '"$1": "$2"');
  text = text.replace(/"(\w+)"\s*=\s*/g, '"$1": ');
  if (text !== beforeEquals) note('equals-syntax');

  // Primary: extract all <tool_call> blocks
  // A block the model never closed — the last one, running to the end of the text — is read too
  // (2026-12-20, nc003 Coder Solo: a 6,500-character source_write opened with <tool_call> and closed
  // with </parameter></invoke>; it matched no block and was lost).
  for (const match of text.matchAll(/<tool_call>\s*([\s\S]*?)\s*(?:<\/tool_call>|$(?![\s\S]))/g)) {
    const raw = match[1];
    if (!raw.trim()) { note('empty-block'); continue; }   // empty block — Claude emitted one after its <invoke> blocks on 2026-11-04
    if (/^\s*<function\s*=/i.test(raw)) continue;          // Qwen XML call — read by parseFunctionBlocks()
    // A block that is already valid JSON is taken exactly as written. Until 2026-11-28 True / False /
    // None were rewritten everywhere, string values included: a source_run command holding
    // `python3 -c "… is not None …"` ran as `is not null` and failed with its stderr discarded.
    let normalized = raw;
    if (!isStrictToolCall(raw)) {
      const keyed = normalizeToolCallKeys(raw);
      normalized = pythonLiteralsToJson(keyed);
      if (normalized !== keyed) note('python-literals');
      if (keyed !== raw) note('key-normalized');
      // Quotes too damaged for the string scan: the blanket rewrite, as before, if that is what parses.
      if (!parsesAsJson(normalized)) {
        const blunt = keyed.replace(/\bTrue\b/g, 'true').replace(/\bFalse\b/g, 'false').replace(/\bNone\b/g, 'null');
        if (blunt !== normalized && parsesAsJson(blunt)) {
          if (normalized === keyed) note('python-literals');
          normalized = blunt;
        }
      }
    }
    try {
      const parsed = JSON.parse(normalized);
      if (parsed.name) {
        calls.push({ name: parsed.name, arguments: parsed.arguments || {} });
        if (format === 'xml') note('json-syntax');   // asked for <function=…>, wrote JSON: runs, but logged
      } else note('no-name');
    } catch (e) {
      console.warn(`[parseToolCalls] JSON.parse failed: ${e.message}`);
      let repaired = repairToolCallJson(normalized, note);
      if (repaired) {
        calls.push(repaired);
        if (format === 'xml') note('json-syntax');
      } else if ((repaired = salvageTaggedCall(raw))) {
        calls.push(repaired);
        note('salvaged-call');
      } else {
        note('unparseable-block');
        console.error(`[parseToolCalls] Could not repair tool call. Raw (first 300 chars):\n${raw.slice(0, 300)}`);
      }
    }
  }
  // Claude's native tool-use syntax. The Anthropic backend gets no `tools` in the request, so the
  // model sometimes writes the format it was trained on instead of the <tool_call> JSON the prompt
  // asks for (2026-11-04 16:39Z, run_python in <invoke>/<parameter> tags, then an empty <tool_call>).
  const invoked = parseInvokeBlocks(text);
  for (let n = 0; n < invoked.length; n++) note('invoke-syntax');
  calls.push(...invoked);
  // Qwen's native tool-call syntax (Qwen3-Coder / Qwen4 chat templates): <tool_call><function=NAME>
  // <parameter=KEY>value</parameter></function></tool_call>. 2026-12-06, Qwen4-35B-A3B: every call
  // of a World NEWS template run came in this form — complete and correct — was dropped as an
  // unparseable block, and the turn ended at the repair limit with nothing fetched.
  if (format !== 'xml') for (let n = 0; n < functionCalls.length; n++) note('function-syntax');
  calls.push(...functionCalls);
  if (calls.length > 0) return calls.map(c => unwrapCall(c, note));

  // Fallback: detect bare JSON tool calls without tags
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf('{"name"', i);
    if (start === -1) break;
    let depth = 0, end = start, inString = false;
    for (let j = start; j < text.length; j++) {
      const ch = text[j];
      if (inString) {
        if (ch === '\\') { j++; continue; }
        if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) { end = j + 1; break; } }
    }
    let candidate = text.slice(start, end);
    if (depth > 0) { candidate += '}'.repeat(depth); note('bare-json-unclosed'); }
    let parsed = null;
    const before = calls.length;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      let escaped = '';
      let esc_inStr = false;
      for (let j = 0; j < candidate.length; j++) {
        const ch = candidate[j];
        if (esc_inStr) {
          if (ch === '\\') { escaped += ch + (candidate[++j] || ''); continue; }
          if (ch === '"') esc_inStr = false;
          if (ch === '\n') { escaped += '\\n'; continue; }
          if (ch === '\r') { escaped += '\\r'; continue; }
          if (ch === '\t') { escaped += '\\t'; continue; }
          escaped += ch;
        } else {
          if (ch === '"') esc_inStr = true;
          escaped += ch;
        }
      }
      try {
        parsed = JSON.parse(escaped);
        console.log(`[parseToolCalls] bare JSON parsed after smart-escaping newlines`);
        note('repair-newlines');
      } catch {
        const repaired = repairToolCallJson(candidate, note);
        if (repaired) calls.push(repaired);
      }
    }
    if (parsed && parsed.name && typeof parsed.arguments === 'object') {
      calls.push({ name: parsed.name, arguments: parsed.arguments });
    }
    if (calls.length > before) note('bare-json');
    i = end > start ? end : start + 1;
  }
  return calls.map(c => unwrapCall(c, note));
}

// Anthropic-style blocks: <invoke name="tool"><parameter name="p">value</parameter>…</invoke>.
// Values arrive as raw text, so each is coerced to the type the tool declares for that parameter
// ("number (optional)" → Number, "boolean" → true/false, object/array → JSON); undeclared
// parameters keep the text unless it is a JSON object or array. One leading and one trailing
// newline are dropped (the model usually breaks the line after the opening tag) — indentation
// inside the value is kept, which matters for run_python code.
function parseInvokeBlocks(text) {
  const calls = [];
  for (const block of text.matchAll(/<invoke\s+name\s*=\s*["']([^"']+)["']\s*>([\s\S]*?)<\/invoke>/gi)) {
    const name = block[1].trim();
    const declared = tools[name]?.parameters || {};
    const args = {};
    for (const param of block[2].matchAll(/<parameter\s+name\s*=\s*["']([^"']+)["']\s*>([\s\S]*?)<\/parameter>/gi)) {
      args[param[1].trim()] = coerceInvokeValue(param[2].replace(/^\r?\n/, '').replace(/\r?\n$/, ''), declared[param[1].trim()]);
    }
    calls.push({ name, arguments: args });
  }
  return calls;
}

// Qwen's <function=NAME> … </function> calls. A block counts when it opens a <tool_call> block (the
// <tool_call> may be unclosed at the end of the text: a cut-off answer), or when it stands alone and
// is closed with </function> right after its parameters. A <function=…> mentioned in a sentence is
// neither and is not a call.
// Inside the block a missing </parameter> ends the value at the next <parameter= and a missing
// </function> at the end of the block. A value loses one leading and one trailing newline (the
// template writes each on its own lines) and is coerced to the declared type like an <invoke> value.
function parseFunctionBlocks(text) {
  const calls = [];
  const bodies = [];
  const outside = text.replace(/<tool_call>\s*(<function\s*=[\s\S]*?)(?:<\/tool_call>|$)/gi, (_, body) => {
    bodies.push(body);
    return ' ';
  });
  // A standalone block must go straight on to a <parameter= or its </function>, so prose that names
  // a <function=…> tag and a later sentence that names </function> do not join into one call.
  for (const m of outside.matchAll(/<function\s*=[^>]*>(?=\s*(?:<parameter\s*=|<\/function>))[\s\S]*?<\/function>/gi)) bodies.push(m[0]);
  for (const body of bodies) {
    const head = body.match(/^<function\s*=\s*["']?([\w.-]+)["']?\s*>/i);
    if (!head) continue;
    const name = head[1].trim();
    const inner = body.slice(head[0].length).replace(/<\/function>[\s\S]*$/i, '');
    const declared = tools[name]?.parameters || {};
    const args = {};
    const paramRe = /<parameter\s*=\s*["']?([\w.-]+)["']?\s*>([\s\S]*?)(?:<\/parameter>|(?=<parameter\s*=)|$)/gi;
    for (const param of inner.matchAll(paramRe)) {
      const key = param[1].trim();
      args[key] = coerceInvokeValue(param[2].replace(/^\r?\n/, '').replace(/\r?\n$/, ''), declared[key]);
    }
    calls.push({ name, arguments: args });
  }
  return calls;
}

function coerceInvokeValue(raw, declaredType) {
  const type = String(declaredType || '').trim().toLowerCase();
  const trimmed = raw.trim();
  if (type.startsWith('number')) {
    const n = Number(trimmed);
    return trimmed !== '' && Number.isFinite(n) ? n : raw;
  }
  if (type.startsWith('boolean')) {
    if (/^(true|yes|1)$/i.test(trimmed)) return true;
    if (/^(false|no|0)$/i.test(trimmed)) return false;
    return raw;
  }
  if (type.startsWith('object') || type.startsWith('array') || (!type.startsWith('string') && /^[\[{]/.test(trimmed))) {
    try { return JSON.parse(trimmed); } catch { return raw; }
  }
  return raw;
}

// Per-round parallel cap shared by both tool loops. Identical calls (same name and arguments)
// collapse to one — Claude fetched the same stockanalysis.com URL twice in one round on
// 2026-11-04 — and anything past `max` is returned in `dropped` so the loop can tell the model
// what did not run; the cap used to be silent, and a round of 11 calls lost 7 unannounced.
export function capToolCalls(calls, max) {
  const seen = new Set();
  const unique = [];
  for (const call of calls) {
    const sig = call.name + ':' + JSON.stringify(call.arguments || {});
    if (seen.has(sig)) continue;
    seen.add(sig);
    unique.push(call);
  }
  return { kept: unique.slice(0, max), dropped: unique.slice(max) };
}

// The results message line that discloses dropped calls, or '' when nothing was dropped.
export function droppedCallsNote(dropped, max) {
  if (!dropped.length) return '';
  const list = dropped.map(tc => `${tc.name}(${JSON.stringify(tc.arguments || {}).slice(0, 120)})`).join('; ');
  return `\n\n⚠ ${dropped.length} tool call(s) were NOT executed — at most ${max} run per round: ${list}. Call them again in your next round if you still need them.`;
}

// ── Execute a tool by name ──────────────────────────
/**
 * Agent isolation (docs/dev/AGENTS_DESIGN.md). An agent's loop puts the agent's tools on the context it builds
 * (`context.allowedTools`, a Set; `context.agent`, its name) — per call, no shared state, so a
 * tool the main chat runs in the same round is unaffected. The name is resolved against the
 * agent's own tools only, with the same auto-correct rule executeTool() applies, so a sloppy
 * name can never land on a tool outside the list, and errors name only the agent's tools.
 * Pure. Returns { name } (the resolved tool) or { error }.
 */
export function resolveAgentTool(name, allowed, registered, agent) {
  const own = registered.filter(t => allowed.has(t));
  const who = agent ? `Agent "${agent}"` : 'This agent';
  const list = own.length ? own.join(', ') : 'none';
  if (own.includes(name)) return { name };
  const close = name ? own.find(t => t.includes(name) || name.includes(t)) : undefined;
  if (close) return { name: close };
  if (allowed.has(name)) return { error: `Tool "${name}" is not available right now (its plugin is off). ${who} can use: ${list}.` };
  return { error: `${who} cannot use the tool "${name}". Its tools: ${list}.` };
}

export async function executeTool(name, args, context) {
  if (context?.allowedTools) {
    const resolved = resolveAgentTool(name, context.allowedTools, Object.keys(tools), context.agent);
    if (resolved.error) return JSON.stringify({ error: resolved.error });
    if (resolved.name !== name) console.log(`[tools] Auto-corrected "${name}" → "${resolved.name}" (agent ${context.agent})`);
    name = resolved.name;
  }
  if (disabledTools.has(name)) {
    return JSON.stringify({ error: `Tool "${name}" is currently disabled.` });
  }
  // A tool marked agentOnly (agent_source_run) exists for agents alone: not in the chat's list,
  // and not runnable from the chat, by name or by auto-correct.
  const forCaller = (n) => !tools[n]?.agentOnly || !!context?.allowedTools;
  if (tools[name] && !forCaller(name)) {
    return JSON.stringify({ error: `Tool "${name}" is for agents only.` });
  }
  let tool = tools[name];
  if (!tool) {
    const available = Object.keys(tools).filter(forCaller);
    const close = available.find(t => t.includes(name) || name.includes(t));
    if (close) {
      console.log(`[tools] Auto-corrected "${name}" → "${close}"`);
      tool = tools[close];
      name = close;
    } else {
      return JSON.stringify({ error: `Unknown tool: ${name}. Available tools: ${available.join(', ')}` });
    }
  }
  const exclusive = exclusiveGroup();
  if (withheldByExclusive(name, context, exclusive, (n) => toolOffered(n, exclusive))) {
    const label = pluginModules[exclusive]?.plugin.label || exclusive;
    return JSON.stringify({ error: `Tool "${name}" is withheld while ${label} is in exclusive mode. Available tools: ${Object.keys(tools).filter(t => toolOffered(t, exclusive)).join(', ')}` });
  }
  try {
    console.log(`[tools] executing "${name}" args=${JSON.stringify(args).slice(0, 200)}`);
    const t0 = Date.now();
    const result = await tool.execute(args, context);
    console.log(`[tools] "${name}" completed in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    const action = args?.action || 'call';
    const { _images, _rateMap, _diff, ...loggableResult } = result || {};
    if (_images) loggableResult._imageCount = _images.length;
    if (_rateMap) loggableResult._rateCount = Object.keys(_rateMap).length;
    if (_diff) loggableResult._hasDiff = true;
    const loggableArgs = { ...args };
    if (loggableArgs.content && loggableArgs.content.length > 200) loggableArgs.content = loggableArgs.content.slice(0, 200) + '...[truncated]';
    if (loggableArgs.new_string && loggableArgs.new_string.length > 200) loggableArgs.new_string = loggableArgs.new_string.slice(0, 200) + '...[truncated]';
    if (loggableArgs.old_string && loggableArgs.old_string.length > 200) loggableArgs.old_string = loggableArgs.old_string.slice(0, 200) + '...[truncated]';
    if (loggableArgs.code && loggableArgs.code.length > 2000) loggableArgs.code = loggableArgs.code.slice(0, 2000) + '...[truncated]';
    // A tool that logs its own raw-vs-formatted entry (etrade_account) skips the generic one —
    // every E*TRADE call used to land in the log twice, a millisecond apart.
    if (!tool.logsItself) await logToolCall(name, action, { args: loggableArgs, rawResult: loggableResult, formattedResult: loggableResult, context });
    // Ceiling: no single result may carry more than MAX_TOOL_RESULT_CHARS into the prompt
    // (a 7,087-path tree was 428K chars / ~110K tokens on 2026-11-08 — services/toolResultLimits.js)
    // Page-only keys (_diff, _images, …) are set aside before the cap and put back after it
    const capped = serializeToolResult(result);
    if (capped.includes('"_truncated":true') && result?._truncated !== true) console.warn(`[tools] "${name}" result capped to ${capped.length} chars`);
    return capped;
  } catch (err) {
    console.error(`[tools] "${name}" error: ${err.message}`);
    await logToolCall(name, args?.action || 'error', { args, rawResult: { error: err.message }, formattedResult: { error: err.message }, context });
    return JSON.stringify({ error: err.message });
  }
}
