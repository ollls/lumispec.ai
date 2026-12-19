/**
 * Draft from description — the first app agent (APP_AGENT_KINDS.designer in agents.js).
 *
 * "+ New agent" in the Agents panel takes a description; POST /api/agents/draft runs the Agent
 * designer on it and returns a draft that fills the editor UNSAVED: the user reviews, changes and
 * saves it. The designer is an ordinary stored agent, so the user picks its model, Think and
 * prompt in the panel; it is never offered to the chat. Deleted, it is written again from
 * DESIGNER_DEFAULTS on "main" (the chat's model at the time).
 *
 * Split of control:
 *   - the designer's PROMPT (user-editable) is house style: how good agents are written;
 *   - the TASK (designerTask(), code) carries the facts and the answer's shape: the description,
 *     the live tool catalog, limits, names in use, the JSON fields — so an edited prompt cannot
 *     break the format or hide a tool;
 *   - a tool that is off (its plugin off, or the tool switched off) does not exist for the
 *     designer: it is not in the task and cannot be picked (decided 2026-12-10);
 *   - the CHECKS (draftFromAnswer(), code) decide what reaches the editor: unknown tools dropped,
 *     open-access tools never ticked (only suggested), numbers clamped, texts cut to their limits.
 * The designer cannot save anything: it has no tool that writes agents. Everything here is pure.
 */
import { LIMITS, NEW_AGENT_DEFAULTS, MAX_TOOLS, parseToolList } from './agents.js';
import { AGENT_TOOL } from './agentLoop.js';

/** Tools that can do anything the user's account can. Same list as OPEN_ACCESS in agents-panel.js (tested). */
export const OPEN_ACCESS_TOOLS = Object.freeze(['run_python', 'source_run', 'agent_source_run', 'source_write', 'source_edit', 'source_delete', 'source_git']);

export const MAX_DESCRIPTION_INPUT = 2000;

export const DESIGNER_DEFAULTS = Object.freeze({
  name: 'Agent designer',
  description: 'Writes a draft agent configuration from a description, for the Agents panel\'s "Draft from description".',
  useWhen: '',
  notFor: '',
  model: 'main',
  tools: [],
  maxRounds: 1,
  resultChars: 16000,
  tellLimits: false,
  think: true,
  enabled: false,
  prompt: `## Role
You design agents: small assistants another assistant (the chat) hands one task to.

## How to work
- Read the description for what the user wants done, by whom it will be asked, and what must come back.
- Pick the fewest tools that do the job. An agent that only rewrites, translates or reasons over the task text needs none.
- Write "Use when" in the words a user would type, and "Not for" for requests that look alike but belong elsewhere.
- In "How to work", give the order of work, what to check, and what never to do (guess, fill in from memory, go beyond the task).
- In "What to return", give the format and order of the answer: lead with the result, name sources when the agent reads pages.
- Keep every line concrete. No praise, no filler, no "you are an AI".`,
});

/** The three prompt sections, as the panel's Form stores them. Same text as composePrompt() in agents-panel.js. */
export function composeSections({ role = '', how = '', ret = '' } = {}) {
  return [['Role', role], ['How to work', how], ['What to return', ret]]
    .map(([t, v]) => [t, String(v ?? '').trim()]).filter(([, v]) => v)
    .map(([t, v]) => `## ${t}\n${v}`).join('\n\n');
}

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const clampInt = (v, { min, max }, dflt) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt;
};

/** The tools the designer may choose from: the ones that are on, never `agent`. */
export const usableTools = (catalog = []) => catalog.filter(t => t.available && t.name !== AGENT_TOOL);

/**
 * The designer's task: the description plus everything it must know, and the answer's shape.
 * @param catalog  toolCatalog() entries (name, description, plugin, available); only those on are listed
 * @param names    names already in use (the draft must not take one)
 */
export function designerTask(description, { catalog = [], names = [], limits = LIMITS } = {}) {
  const tools = usableTools(catalog).map(t =>
    `- ${t.name} (${t.plugin})${OPEN_ACCESS_TOOLS.includes(t.name) ? ' [open access]' : ''} — ${oneLine(t.description).split(/(?<=\.)\s/)[0]}`);
  return `Design one agent from the description below.

## The description
${String(description).trim()}

## How agents work here
- The chat decides when to call an agent from four fields only: name, description, useWhen, notFor. It never sees the agent's prompt.
- The agent sees only its prompt (role, how, ret) and the task the chat writes. It cannot see the conversation, cannot ask questions, and its answer goes back to the chat, not to the user.
- It can use only the tools ticked for it, for at most maxRounds rounds of tool calls.

## Fields
- name: at most ${limits.name} characters; letters, digits, spaces, "-", "_" and "." only.${names.length ? ` Not one of: ${names.join(', ')}.` : ''}
- description: at most ${limits.description} characters. One or two sentences: what it does and what it returns.
- useWhen: at most ${limits.useWhen} characters. The requests that fit, in the user's words.
- notFor: at most ${limits.notFor} characters. Requests that look similar but should not come here.
- tools: names from the list below — no others exist — the fewest that do the job; [] for an agent that only works on the task text.
- maxRounds: ${limits.maxRounds.min}–${limits.maxRounds.max}, the rounds of tool calls it needs (1 with no tools).
- resultChars: ${limits.resultChars.min}–${limits.resultChars.max}, the longest answer it should return, in characters.
- think: true when it must plan several steps or weigh sources; false for fetching, extracting and reformatting.
- role: one or two lines: who it is and what it is good at.
- how: the order of work, what to check, what never to do. One point per line, each starting "- ".
- ret: the format and contents of its answer. One point per line, each starting "- ".

## Tools to choose from
${tools.join('\n') || '(none)'}
Tools marked "open access" can run anything on the user's computer: choose one only when the description clearly needs it — the user decides whether to tick it.

## Your answer
Only one JSON object, no text before or after it and no code fence:
{"name": "…", "description": "…", "useWhen": "…", "notFor": "…", "tools": ["…"], "maxRounds": 3, "resultChars": 8000, "think": false, "role": "…", "how": "- …\\n- …", "ret": "- …\\n- …"}`;
}

/** The designer's answer → the JSON object it holds, or null. Tolerates a fence, a think block, text around it. */
export function parseDesignerAnswer(text) {
  let s = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '');
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1];
  const start = s.indexOf('{'), end = s.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  const body = s.slice(start, end + 1);
  for (const candidate of [body, body.replace(/,\s*([}\]])/g, '$1')]) {
    try {
      const obj = JSON.parse(candidate);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
    } catch {}
  }
  return null;
}

/**
 * A parsed answer → the editor's draft. Only tools that are on survive (one that is off counts as
 * not existing); open-access tools are never
 * ticked; numbers are clamped and texts cut to the limits; a name in use gets " 2", " 3"…
 * → { draft: { name, description, useWhen, notFor, model, tools, maxRounds, resultChars,
 *     tellLimits, think, enabled, prompt }, dropped: [unknown tools], suggested: [open-access tools] }
 */
export function draftFromAnswer(obj = {}, { catalog = [], names = [], limits = LIMITS, defaults = NEW_AGENT_DEFAULTS } = {}) {
  const known = new Set(usableTools(catalog).map(t => t.name));
  const dropped = [], suggested = [], tools = [];
  for (const t of parseToolList(obj.tools ?? [])) {
    if (t === AGENT_TOOL || !known.has(t)) dropped.push(t);
    else if (OPEN_ACCESS_TOOLS.includes(t)) suggested.push(t);
    else if (tools.length < MAX_TOOLS) tools.push(t);
  }
  const cut = (v, n) => oneLine(v).slice(0, n).trim();
  const lines = (v) => (Array.isArray(v) ? v.map(x => `- ${String(x).replace(/^\s*-\s*/, '')}`).join('\n') : String(v ?? '')).trim();
  const taken = new Set(names.map(n => n.toLowerCase()));
  const base = cut(obj.name, limits.name).replace(/[^\p{L}\p{N} _.-]/gu, '').trim() || 'New agent';
  let name = base, n = 2;
  while (taken.has(name.toLowerCase())) name = `${base.slice(0, limits.name - 3)} ${n++}`;
  const sections = composeSections({ role: lines(obj.role), how: lines(obj.how), ret: lines(obj.ret) });
  const prompt = sections || String(obj.prompt ?? '').trim();
  const resultChars = clampInt(obj.resultChars, limits.resultChars, defaults.resultChars);
  return {
    draft: {
      name,
      description: cut(obj.description, limits.description),
      useWhen: cut(obj.useWhen, limits.useWhen),
      notFor: cut(obj.notFor, limits.notFor),
      model: defaults.model,
      tools,
      maxRounds: clampInt(obj.maxRounds, limits.maxRounds, defaults.maxRounds),
      resultChars: Math.max(limits.resultChars.min, Math.round(resultChars / 500) * 500),
      tellLimits: defaults.tellLimits,
      think: obj.think === true || obj.think === 'true',
      enabled: true,
      prompt,
    },
    dropped,
    suggested,
  };
}
