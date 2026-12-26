/**
 * Agents, step 5 (docs/dev/AGENTS_DESIGN.md): the `agent` tool and the `## Agents` block of the chat's prompt.
 *
 * The chat hands a task to one of the agents stored in data/agents/ (services/agents.js); the agent
 * runs its own loop (services/agentLoop.js) with its own prompt, tools and model, and its answer
 * comes back as this tool's result. Off by default.
 *
 * - Only agents that can run now are offered: enabled, no errors, every tool available, model
 *   configured (`unavailableReason()`). The block is a promptTail (end of the system prompt), so
 *   adding or changing an agent re-reads the KV cache from there only.
 * - Model "main" = the model answering this turn (`context.model`), not whatever the switch says
 *   by the time the agent runs.
 * - Approvals: the agent's tools ask through the caller's confirmFn, the text prefixed with the
 *   agent's name. Autorun is passed on unchanged, so a tool that always asks still asks.
 * - Stop: watchTurnCancel() — stopping the turn ends the agent's run too (a page reload does not: #41).
 * - Teams (dev3): an agent with a `team` is a coordinator. Its run gets this tool, limited to its
 *   team, with a call budget (MAX_TEAM_CALLS); a member's run has no team, so nesting stops at
 *   chat → coordinator → member. Any other agent calling this tool is refused. A member's run
 *   records its coordinator's run as `parentRunId`; approvals read `Agent "Coordinator › Coder"`.
 * - What the chat's model reads: the answer and a short list of the agent's steps (`_markdown`,
 *   also shown under "Used agent"); the agent's full tool results stay out of the chat's context.
 * - Observable (step 5b): every call is a run in services/agentRuns.js — live on
 *   GET /api/agents/events (drawn in the chat bubble by public/js/agent-runs.js), kept in
 *   logs/agent-runs_*.jsonl; the result carries its `runId`. The chat loop is not changed.
 */
import {
  listAgents, findAgent, runnableAgent, ensureBuiltinAgents, unavailableReason, cannotRunReason, pluginsOffOnly, inTeam, modelOptions, MAIN_MODEL, closingOf,
} from '../services/agents.js';
import { runAgent, MAX_TEAM_CALLS, MAX_AGENT_ROUNDS } from '../services/agentLoop.js';
import { afterTask, stagesOf, resolveStages, stagesCallerNote } from '../services/agentStages.js';
import { startRun, recordEvent, finishRun, newRunId } from '../services/agentRuns.js';
import { clientFor } from '../services/models/index.js';
import { toolCatalog, watchTurnCancel, readPluginConfig, isToolGroupEnabled } from './index.js';
import config from '../config.js';
import { agentsNoteFor } from '../services/projectAgents.js';
import { projectTest } from './plugin-source.js';
import { existsSync } from 'fs';
import { answerObjection } from '../services/answerClaims.js';
import { join, dirname, resolve as resolvePath } from 'path';
// Workspaces come from whichever workspace plugins registered providers (src/workspaces/index.js):
// the agent's "Each run" setting names one (or auto), the registry finds it.
import { resolveProvider, closeWorkspace, dropReports, enabledProviderIds, WORKSPACE_OFF } from '../workspaces/index.js';
import { reportNote } from '../services/reportNote.js';
import { isUnattended } from '../services/runFlags.js';
import { check as testerCheck, TESTER_NAME, DEFAULT_ROUNDS as TESTER_ROUNDS } from '../services/tester/index.js';
import { DEFAULT_TIME_LIMIT_SEC } from '../services/tester/runChecks.js';
import { checkedCallerNote } from '../services/tester/texts.js';
import { checkSummary, notesMarkdown, notesObjection } from '../services/tester/hint.js';
import { execFile } from 'child_process';
import { stopRunGroups, stopWorktreeProcesses, describeStopped } from '../services/leftovers.js';
import conversations from '../services/conversations.js';
import { withUserMessage } from '../services/userMessage.js';
import { createFollowUpCounter, turnKeyOf, followUpsOf, DEFAULT_FOLLOW_UPS, FOLLOW_UPS_RANGE } from '../services/followUpLimit.js';
import { createStore as createTesterStore } from '../services/tester/store.js';
import { openCheck, openNote, projectIdSync, withBranch } from '../services/tester/open.js';

let testerStoreInstance = null;   // the Tester's stored checks: the open check's note (promptTail)
const testerStore = () => (testerStoreInstance ||= createTesterStore());

/**
 * A workspace of its own for one run of `agent`, made from `folder` by the provider its setting
 * resolves to among those switched on. → { workspace } or { reason } (no workspace: why).
 */
export async function prepareWorkspace(agent, folder, { enabled = enabledProviderIds, resolve = resolveProvider, providers } = {}) {
  const { provider, reason } = await resolve(agent.workspace, folder, { enabled: await enabled(), ...(providers ? { providers } : {}) });
  if (!provider) return { reason };
  const w = await provider.prepare({ folder, agentId: agent.id });
  return w.error ? { reason: w.error } : { workspace: w };
}

// Runs of one agent that could not get a workspace share its folder: they run one at a time.
const folderQueues = new Map();
function oneAtATime(key, fn) {
  const prev = folderQueues.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  folderQueues.set(key, next.catch(() => {}));
  return next;
}

const env = () => ({ tools: toolCatalog(), models: modelOptions() });

const MAX_STEP_LINES = 15;
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** One line per step of the agent's run, for the page and (compactly) for the chat's model. Pure. */
export function stepLines(toolUses) {
  const lines = toolUses.slice(0, MAX_STEP_LINES).map((tu, i) => {
    const args = Object.entries(tu.args || {})
      .map(([k, v]) => `${k}: ${clip(typeof v === 'string' ? v : JSON.stringify(v), 70)}`).join(', ');
    let outcome = 'ok';
    try {
      const r = JSON.parse(tu.result);
      if (r?.error) outcome = `⚠ failed: ${clip(String(r.error), 120)}`;
      else if (r?.denied) outcome = '⚠ denied by the user';
      else if (r?.fallback) outcome = `ok (fallback: ${clip(String(r.fallback), 60)})`;
    } catch {}
    return `${i + 1}. ${tu.name}${args ? ` — ${clip(args, 120)}` : ''} → ${outcome}`;
  });
  if (toolUses.length > MAX_STEP_LINES) lines.push(`… and ${toolUses.length - MAX_STEP_LINES} more`);
  return lines;
}

/** One agent's line, as the chat (## Agents) and a coordinator (## Your team) read it. Pure. */
export function agentLine(a, models = [], all = []) {
  const label = (id) => models.find(m => m.id === id)?.label || id;
  const bits = [];
  if (a.members?.length) bits.push(`team: ${all.filter(m => a.members.includes(m.id)).map(m => m.name).join(', ')}`);
  bits.push(a.tools.length ? `tools: ${a.tools.join(', ')}` : (a.members?.length ? 'no tools of its own' : 'no tools'));
  if (a.model !== MAIN_MODEL) bits.push(`runs on ${label(a.model)}`);
  if (a.workspace && a.workspace !== 'off') bits.push('several calls can run at once');
  const note = stagesCallerNote(resolveStages(a, all));   // what runs before and after it, when it is told
  if (note) bits.push(note);
  if (a.checked) bits.push(checkedCallerNote());
  const desc = a.description.replace(/[.\s]+$/, '');
  const when = a.useWhen ? ` Use when: ${a.useWhen}.` : '';
  const not = a.notFor ? ` Not for: ${a.notFor}.` : '';
  return `- ${a.name} — ${desc}.${when}${not} (${bits.join('; ')})`;
}

/**
 * A coordinator's team for one run: the members that can run now (ids from checkTeams(), or the
 * team list resolved against `all` when the agent is unsaved), their lines, and the call budget
 * (the agent's teamCalls, else MAX_TEAM_CALLS; agentLoop clamps it to 1–MAX_TEAM_CALLS_LIMIT).
 * → null for an agent with no team. Pure.
 */
export function resolveTeam(agent, all = [], models = [], maxCalls = agent.teamCalls ?? MAX_TEAM_CALLS) {
  const ids = agent.members || all.filter(m => m.id !== agent.id && inTeam(agent.team, m) && !cannotRunReason(m)).map(m => m.id);
  if (!agent.team?.length || !ids.length) return null;
  const members = all.filter(m => ids.includes(m.id));
  return {
    lines: members.map(m => agentLine(m, models, all)).join('\n'),
    ids: new Set(members.map(m => m.id)),
    names: members.map(m => m.name),
    maxCalls,
    workspaces: members.some(m => m.workspace && m.workspace !== 'off'),   // the team rules then say they may run at once
  };
}

/**
 * A cut-short agent's note, once its work was checked. → { unfinished, caution? }. DONE: every
 * requirement passes on what is in the project, so nothing is known to be left — but the agent gave
 * no answer of its own and what it had not committed is gone: the caller is told to say so. NOT
 * DONE: what is left is in the hint. No verdict: the note stays as it was. 2026-12-24, tmp1: Coder
 * Solo ran out of its 83 rounds; the Tester gave DONE 12 of 12, Closer and Project ran, and the
 * chat held both "Send what is left as a new call" and DONE. Pure.
 */
export function unfinishedAfterCheck(unfinished, verdict, name) {
  const text = String(unfinished || '');
  if (verdict !== 'done' && verdict !== 'not-done') return { unfinished: text };
  const base = text.replace(/\s*Send what is left as a new call[^.]*\.\s*$/, '');
  if (verdict === 'not-done') return { unfinished: `${base} What is left is in the Tester's hint.` };
  return {
    unfinished: `${base} The Tester's checks pass on what is in the project, so nothing is known to be left.`,
    caution: `${name} was cut short before it answered: the checks pass, but it reported nothing itself, and anything it had not committed is not in the project. Say so to the user.`,
  };
}

/**
 * Why a checked agent does not run in a project with no commit to start from. The first commit is
 * the user's (it may take in their own files), so the chat is told to tell them. Pure.
 */
export function noBaseReason(name, folder, isRepo) {
  const where = folder || 'the project folder';
  return `it is checked by the Tester, and the Tester tells its work apart by the commit the project was on when it started — ${isRepo ? `the git repository in ${where} has no commit yet` : `${where} is not a git repository`}. The first commit is the user's to make: tell them — the Agents panel does it ("${isRepo ? 'Commit it for me' : 'Prepare the project'}"), or in a terminal in that folder: ${isRepo ? '' : 'git init, then '}git add and git commit. Then call ${name} again with the same task.`;
}

/**
 * Why a checked agent does not run in a project with uncommitted changes: the Tester checks
 * committed work and gives no verdict while anything in the project folder is uncommitted — said
 * here before the run, not after it. Whether to commit, stash or ignore them is the user's. Pure.
 */
export function uncommittedReason(name, folder, files = []) {
  const where = folder || 'the project folder';
  const shown = files.slice(0, 5).join(', ') + (files.length > 5 ? `, and ${files.length - 5} more` : '');
  return `it is checked by the Tester, and the Tester checks committed work — ${where} has changes that are not committed (${shown}), so the check could give no verdict on anything ${name} did. What to do with them is the user's to decide: tell them — in a terminal in that folder: git add and git commit to keep them, git stash to set them aside, or a line in .gitignore for build output. Then call ${name} again with the same task.`;
}

/** The paths `git status --porcelain` lists (changed, staged, untracked; not ignored). Pure. */
export function porcelainPaths(out) {
  return String(out || '').split('\n').filter(Boolean).map(l => l.slice(3));
}

/** True when `dir` is inside a git repository (a `.git` folder or file in it or a folder above). */
export function inGitRepo(dir) {
  let d = dir ? resolvePath(dir) : '';
  while (d) {
    if (existsSync(join(d, '.git'))) return true;
    const up = dirname(d);
    if (up === d) return false;
    d = up;
  }
  return false;
}

/**
 * Where the chat's agents work: its project folder (the Project button), and whether that is a git
 * repository (workspaces, parallel runs and commits need one). Pure. 2026-12-12: the chat was never
 * told its folder and wrote "working directory /home/ols/mdcheck" — the only path it had seen, on
 * two agents' lines — into a task meant for ~/ttt.
 */
export function folderLine(folder, isRepo) {
  if (!folder) return '';
  // 2026-12-12 (mdcheck run 20): Tester named the branch of its workspace in its answer
  // ("committed … on branch agent/tester-1"); the chat told the user to merge it — but that branch
  // had been merged and removed when Tester answered.
  const repo = isRepo
    ? ' When an agent answers, what it changed is already in this folder, committed. A branch or workspace an agent names is the app\'s temporary one, already merged and removed: never offer to merge it.'
    : ' It is not a git repository yet: agents work in it directly, one at a time, and nothing they do is kept as a commit.';
  return `- Every agent works in your project folder, ${folder}.${repo} Never write a folder path, a "cd" or a "working directory" into a task: the app puts the agent there.`;
}

/** The `## Agents` block: one line per agent the chat may call now. Pure over the list. */
// Agents only (docs/archive/AGENTIC_CHAT_SWITCH.md, 2026-12-13): the line that replaces "answer simple questions
// yourself" while the chat's other tools are withheld.
export const AGENTS_ONLY_LINE = '- Agents only is on: you do no work yourself, and the agent tool is your only way to act. Hand every request to the agent whose description fits — new work, fixes, follow-ups, questions about the project — write its task, and report its answer. When the user\'s items are done and the agent\'s answer shows it (tests pass, each item named), report to the user and stop. Call an agent again only for a failure or contradiction you can name, and say which — never to verify, adjudicate or clean up work already reported done. With no agent that fits, say so and ask the user.';

export function agentsSection(agents, models = [], { folder = '', isRepo = true, agentsOnly = false } = {}) {
  const offered = agents.filter(a => !unavailableReason(a));
  if (!offered.length) return '';
  const lines = offered.map(a => agentLine(a, models, agents));
  return `## Agents
Agents are assistants you can hand one task to with the "agent" tool: {"name": "<agent>", "task": "<the task>"}.
${agentsOnly ? AGENTS_ONLY_LINE : '- Call one only when the task fits its description; answer simple questions yourself.'}
- The agent sees ONLY the task you write — not this conversation, not the user's files or earlier results. Put everything it needs into "task": the question, names, figures, constraints, and what to return.
- The app adds the user's message of this turn to the task, word for word. Never restate its requirements in your own words — a reworded requirement is a changed one, and a phrase you read one way the user may have meant the other. Write what the message does not say: which part is this agent's, what earlier results it needs, what to return.
- Its answer comes back as the tool result. Check it like any tool result before you rely on it, and say that the agent did the work.
- An agent has worked only when its result is above, in this turn. When the user asks for work an agent should do, call it; never answer as if it had run — no "done", no commit id, no test result, no verdict that is not in a tool result of this turn.
- Several agents may run in one round when their tasks are independent.
${folder ? folderLine(folder, isRepo) + '\n' : ''}${lines.join('\n')}`;
}

// ── Agents only: the card switch, cached because exclusive() and promptTail are synchronous ──
const DEFAULTS = Object.freeze({ enabled: false, agentsOnly: false, followUps: DEFAULT_FOLLOW_UPS, testerModel: MAIN_MODEL, testerRounds: TESTER_ROUNDS, testerTimeLimit: DEFAULT_TIME_LIMIT_SEC });

/**
 * The sealed Tester's settings (docs/dev/AGENTS_DESIGN.md, decisions 5 and 11): app-wide, on the
 * Agents card — there is one Tester, so no agent file holds them. A model no longer in Models falls
 * back to main (the chat's model), as an unset one does. Pure.
 */
export const TESTER_LIMITS = Object.freeze({ rounds: { min: 5, max: MAX_AGENT_ROUNDS }, timeLimit: { min: 5, max: 600 } });
export function testerSettingsOf(cfg = {}, models = []) {
  const clamp = (v, { min, max }, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
  const id = String(cfg.testerModel || MAIN_MODEL);
  return {
    model: id === MAIN_MODEL || models.some(m => m.id === id) ? id : MAIN_MODEL,
    rounds: clamp(cfg.testerRounds, TESTER_LIMITS.rounds, TESTER_ROUNDS),
    timeLimitSec: clamp(cfg.testerTimeLimit, TESTER_LIMITS.timeLimit, DEFAULT_TIME_LIMIT_SEC),
  };
}

/** The card's Tester group: three fields behind one disclosure row, its summary the settings in one line. Pure. */
export function testerCardGroup(cfg = {}, models = []) {
  const t = testerSettingsOf(cfg, models);
  const label = (id) => (id === MAIN_MODEL ? 'Main (the chat\'s model)' : models.find(m => m.id === id)?.label || id);
  const options = [{ value: MAIN_MODEL, label: label(MAIN_MODEL) }, ...models.filter(m => m.id !== MAIN_MODEL).map(m => ({ value: m.id, label: `${m.label}${m.configured === false ? ' (not set up)' : ''}` }))];
  return {
    more: { label: 'Tester', summary: `${label(t.model)} · ${t.rounds} rounds · ${t.timeLimitSec} s per check` },
    fields: [{
      key: 'testerModel', label: 'Model', type: 'select', options, value: t.model, more: true,
      note: 'The model that writes the checks for agents with Checked by Tester. A cloud model receives the project files the Tester reads (the README, docs, the spec, its own tests) and the checks\' output.',
    }, {
      key: 'testerRounds', label: 'Rounds', type: 'number', min: TESTER_LIMITS.rounds.min, max: TESTER_LIMITS.rounds.max, step: 1, value: t.rounds, more: true,
      note: 'Its tool rounds for one check: reading, writing tests, running them.',
    }, {
      key: 'testerTimeLimit', label: 'Time limit per check (s)', type: 'number', min: TESTER_LIMITS.timeLimit.min, max: TESTER_LIMITS.timeLimit.max, step: 5, value: t.timeLimitSec, more: true,
      note: 'Each check command — one per requirement — is stopped after this long, and the requirement fails as timed out.',
    }],
  };
}
// Rounds of agent calls the chat may make per user message (#28; services/followUpLimit.js).
const followUpCounter = createFollowUpCounter();
const cache = { cfg: { ...DEFAULTS }, books: {} };
async function refresh() {
  const all = await readPluginConfig();
  cache.cfg = { ...DEFAULTS, ...(all.agents || {}) };
  cache.books = all.books || {};   // for the Book only warning on the card
}
/** Books' "Book only" in effect (its switch on and a book open), as last read. */
const booksOnlyOn = () => !!(cache.books.bookOnly && cache.books.activeBook);
await refresh().catch(() => {});

/** The current project's agents the chat may call (app agents never). */
const offeredAgents = () => listAgents(env()).filter(a => !a.app && !unavailableReason(a));

/**
 * Agents only narrows the chat only while some agent is offered: with none, a chat with no tools and
 * no agents could do nothing, so it keeps its tools (the card says why). Pure.
 */
export function agentsOnlyActive(cfg, offeredCount) {
  return !!cfg?.agentsOnly && offeredCount > 0;
}

/** Book only and Agents only both narrow the chat; exclusiveGroup() takes the first: say which. Pure. */
export function exclusiveConflictNote(agentsOnly, bookOnlyOn) {
  return agentsOnly && bookOnlyOn ? ' · Book only is on too: only one can narrow the chat, the first plugin loaded wins — turn one off' : '';
}

export default {
  group: 'agents',
  // Switched on with Agents, so agents get a workspace each run; turning it off later is fine
  // (they then work in the project folder, and the editor says so under Each run).
  alsoEnables: ['workspaces'],
  label: 'Agents',
  description: 'Lets the assistant hand a task to one of your agents — each with its own prompt, tools and model — and use its answer.',
  defaults: DEFAULTS,
  beforeCard: refresh,
  // While true, getSystemPrompt() lists only `agent` (plus core and Memories) and executeTool()
  // refuses the chat's other calls; agents keep their own tools (withheldByExclusive()).
  exclusive: () => agentsOnlyActive(cache.cfg, offeredAgents().length),

  configUi: () => {
    const tester = testerCardGroup(cache.cfg, env().models);
    return {
    more: tester.more,
    fields: [{
      key: 'agentsOnly', label: 'Agents only', type: 'boolean',
      note: 'The chat does no work itself: it hands every request to an agent and reports the answer. Its other tools are withheld (the current time, LLM status and Memories stay); agents keep theirs. Takes effect only while the project has an agent the chat can call.',
    }, {
      key: 'followUps', label: 'Follow-up agent rounds per message', type: 'number',
      min: FOLLOW_UPS_RANGE[0], max: FOLLOW_UPS_RANGE[1], step: 1, value: followUpsOf(cache.cfg.followUps),
      note: 'After its first round of agent calls for your message, how many more rounds the chat may start before it must answer you. Agents called together in one round count once; an agent\'s own team calls do not count. Stops a chat that keeps going ("final verification", "final cleanup", …) by itself.',
    }, ...tester.fields],
    };
  },

  configChanged: async (current) => { cache.cfg = { ...DEFAULTS, ...current }; return {}; },

  cardStatus() {
    const agents = listAgents(env()).filter(a => !a.app);   // app agents are never the chat's
    const only = cache.cfg.agentsOnly;
    if (!agents.length) return { ok: false, text: (config.sourceDir ? `No agents yet in ${config.sourceDir}: set them up in the Agents panel (the agents icon after the Models icon in the top bar).` : 'No project is open: agents live in a project (Project button).') + (only ? ' · Agents only is on, but with no agent the chat keeps its tools' : '') };
    const off = agents.filter(a => unavailableReason(a));
    const n = agents.length - off.length;
    const text = `${n} of ${agents.length} agent${agents.length === 1 ? '' : 's'} offered to the chat`
      + (off.length ? ` · not offered: ${off.map(a => `${a.name} (${unavailableReason(a)})`).join('; ')}` : '')
      + (only ? (n ? ' · Agents only' : ' · Agents only is on, but with no agent offered the chat keeps its tools') : '')
      + exclusiveConflictNote(only && n > 0, isToolGroupEnabled('books') && booksOnlyOn());
    return { ok: off.every(a => !a.enabled), text };
  },

  // The chat's final answer, before it is shown (tools/index.js checkAnswer()): an answer that
  // reports agent work in a turn that called no agent goes back to the model once, with what is
  // wrong (services/answerClaims.js answerObjection()). 2026-12-25, tmp1: "do Tier 1" was answered
  // with a made-up report — Coder Solo, a Tester verdict, commit a1b2c3d — and no tool call.
  answerCheck: (content, { toolUses = [] } = {}) => {
    const offered = offeredAgents();
    if (!offered.length) return null;   // nothing to call: the prompt already says so
    // An answer that leaves out the questions and cautions of a check of this turn (tester/hint.js).
    const notes = notesObjection(content, toolUses.filter(t => t.name === 'agent').map(t => t.result));
    if (notes) return notes;
    return answerObjection(content, { names: offered.map(a => a.name).concat(TESTER_NAME), agentCalled: toolUses.some(t => t.name === 'agent'), folder: config.sourceDir || '' });
  },

  promptTail: () => {
    const e = env();
    // The current project's agents (.lumispec/agents); built-ins are templates, never written here.
    const all = listAgents(e).filter(a => !a.app);
    const folder = config.sourceDir || '';
    // A project with no agents: say so, so "ask Lead" gets a plain answer instead of a guess.
    if (!all.length) return folder ? `## Agents\n${agentsNoteFor(folder) || ''} If the user asks for an agent, tell them that — do not do the agent's work in its name.` : '';
    const section = agentsSection(all, e.models, { folder, isRepo: inGitRepo(folder), agentsOnly: agentsOnlyActive(cache.cfg, all.filter(a => !unavailableReason(a)).length) });
    // The project's open check (services/tester/open.js), so a typed "continue" finds it.
    const note = folder ? openNote(withBranch(openCheck(testerStore().list(), { folder, project: projectIdSync(folder) }), folder)) : '';
    return note ? `${section}\n\n${note}` : section;
  },

  tools: {
    agent: {
      description: 'Hand one task to one of the agents listed under "## Agents" and get its answer back. The agent sees only "task" — write everything it needs into it.',
      parameters: { name: 'string', task: 'string' },
      execute: async (args = {}, context = {}) => runAgentTool(args, context),
    },
  },
};

/** A correct `agent` call in the format the caller's model was taught (json or xml). Pure. */
export function exampleCall(name, model) {
  let fmt = 'json';
  try { fmt = model?.toolFormat?.() === 'xml' ? 'xml' : 'json'; } catch {}
  return fmt === 'xml'
    ? `<tool_call><function=agent><parameter=name>${name}</parameter><parameter=task>the whole task</parameter></function></tool_call>`
    : `<tool_call>{"name": "agent", "arguments": {"name": "${name}", "task": "the whole task"}}</tool_call>`;
}

/** The tool body, with its dependencies injectable for the tests. */
export async function runAgentTool(args, context = {}, deps = {}) {
  const d = toolDeps(deps);
  // Called from inside an agent: only a coordinator may, and only its own team.
  const team = context.team || null;
  if ((context.agent || context.allowedTools) && !team) return { error: 'An agent cannot call another agent.' };
  // The agent's name under another key: in the JSON call format the tool's own "name" sits right
  // above it, and small models drop the inner one (seen 2026-12-10, Qwen4-35B-A3B IQ2_XXS as a
  // coordinator: three calls with "task" only). Keys that can only mean the agent are accepted.
  const name = String(args.name ?? args.agent ?? args.member ?? args.to ?? '').trim();
  let task = String(args.task ?? '').trim();
  const offeredNames = () => (team ? team.names : d.list().filter(a => !unavailableReason(a)).map(a => a.name));
  const who = team ? 'Your team' : 'Available';
  if (!name) {
    const first = offeredNames()[0] || 'Name';
    return { error: `The call has no "name": say which agent. ${who}: ${offeredNames().join(', ') || 'none'}. Write it like this: ${exampleCall(first, context.model)}` };
  }
  if (!task) return { error: 'Write the task for the agent: it sees nothing but "task".' };

  const agent = d.find(name);
  if (team && (!agent || !team.ids.has(agent.id))) return { error: `"${name}" is not in your team. ${who}: ${offeredNames().join(', ') || 'none'}.` };
  if (!agent) {
    const none = !team && !d.list().some(a => !a.app) && config.sourceDir ? agentsNoteFor(config.sourceDir) : null;
    return { error: none || `There is no agent called "${name}". ${who}: ${offeredNames().join(', ') || 'none'}.` };
  }
  const why = team ? cannotRunReason(agent) : unavailableReason(agent);
  if (why) return { error: `Agent "${agent.name}" cannot run now: ${why}` };
  if (team && team.used >= team.maxCalls) {
    return { error: `You have used all ${team.maxCalls} team calls of this run. Write your answer now from what the team has reported.` };
  }
  if (team) team.used++;   // counted before the run, so calls made in one round count too

  // The chat's own calls: a limited number of rounds per user message (#28). The round's context
  // object is the round token (one per round in the chat loop); checked before the context is copied.
  if (!team && !context.agent && !context.allowedTools && context.conversationId) {
    const turn = turnKeyOf(d.conversation(context.conversationId));
    const admitted = d.followUps.admit(turn, context, d.followUpLimit());
    if (!admitted.ok) return { error: admitted.error };
    // The chat's wording of the request, and the user's own beside it (services/userMessage.js).
    task = withUserMessage(task, lastUserText(d.conversation(context.conversationId)));
  }

  // The turn's Unattended switch (services/runFlags.js), read once at the chat's call and passed
  // down, so a member and every Before / After run in the same mode.
  if (context.unattended === undefined) context = { ...context, unattended: d.unattended(context.conversationId) };

  return runStaged(agent, task, context, d, {
    parentRunId: team ? context.runId ?? null : null,
    path: [...(context.agentPath || []), agent.name],
    label: [context.agentLabel || (context.agentPath || []).join(' › '), agent.name].filter(Boolean).join(' › '),
  });
}

function toolDeps(deps) {
  return {
    find: (name) => findAgent(name, env()),
    list: () => listAgents(env()),
    run: runAgent,
    watch: watchTurnCancel,
    track: { startRun, recordEvent, finishRun, newRunId },
    // main = the chat's model this turn — for a team member too, not its coordinator's model.
    resolveModel: (def, ctx) => (def.target ? clientFor(def.target) : ctx.chatModel || ctx.model || clientFor()),
    models: () => env().models,
    unattended: isUnattended,
    conversation: (id) => conversations.get(id),
    leftovers: { stopRun: (id) => stopRunGroups(id), stopIn: (dir) => stopWorktreeProcesses(dir) },
    followUps: followUpCounter,
    followUpLimit: () => followUpsOf(cache.cfg.followUps),
    workspaces: { prepare: prepareWorkspace, close: closeWorkspace, dropReports },
    // The sealed Tester (services/tester/): the check, the commit a checked agent starts from, and
    // its settings (the Agents card's Tester group).
    tester: {
      check: testerCheck,
      head: (folder) => new Promise(res => execFile('git', ['rev-parse', 'HEAD'], { cwd: folder || undefined }, (err, out) => res(err ? null : String(out).trim() || null))),
      // What the Tester's own check would refuse over (services/tester/index.js check()), asked before the run.
      uncommitted: (folder) => new Promise(res => execFile('git', ['status', '--porcelain'], { cwd: folder || undefined }, (err, out) => res(err ? [] : porcelainPaths(out)))),
      settings: () => testerSettingsOf(cache.cfg, env().models),
    },
    ...deps,
  };
}

/** How deep Before / After may nest. Loops are refused at save; this only guards a file edited mid-run. */
const MAX_STAGE_DEPTH = 6;

/**
 * One call of `agent` with its Before and After (docs/dev/AGENTS_DESIGN.md, "Design 2026-12-11: Before and
 * After"): B on the task as written → the agent on the task (followed by B's answer, or B's answer
 * alone with Replace) → A on the same task (and the agent's answer, with Replace). The runner knows
 * no roles: it runs what the fields name and passes text along. What stops what:
 * - B fails or answers nothing → neither the agent nor A runs; the caller gets "‹B› did not finish".
 * - the agent fails → A does not run; the caller gets the agent's error.
 * - A fails or (Replace on) answers nothing → the caller gets the agent's answer and A's failure.
 * - A answers nothing, Replace off → accepted, nothing appended.
 * - any agent's STOP pauses that agent only, for the user's answers (runAgent): never the chain.
 * Each part keeps its own agent's answer limit. B and A run where the agent does (their own project
 * folder first), each with a run record under the agent's (`stage`).
 */
async function runStaged(agent, task, context, d, opts) {
  const { path, label } = opts;
  const depth = context.stageDepth || 0;
  const all = d.list();
  const stageAgent = (field) => {
    if (!agent[field]) return null;
    const o = all.find(x => x.id !== agent.id && inTeam([agent[field]], x));
    return o || null;   // a missing one is a warning on the agent: nothing runs there
  };
  const B = depth < MAX_STAGE_DEPTH ? stageAgent('before') : null;
  const A = depth < MAX_STAGE_DEPTH ? stageAgent('after') : null;
  const tag = `Agent "${label}"`;

  // The agent's run id is reserved first, so Before's run points at it; its record starts only
  // when the agent does, with the task it really got.
  const def = runnableAgent(agent);
  def.stages = stagesOf(agent, B, A);   // what it is told about them (null when "Tell" is off)
  // Every agent, wherever it runs, is told whether anyone can answer its questions: nobody when the
  // turn is Unattended or the agent's own Unattended setting is on (2026-12-13; before, only a
  // Before agent was told, and its STOP ended the call — now STOP is the agent loop's, see runAgent).
  def.stopMode = context.unattended || agent.unattended === true ? 'unattended' : 'attended';
  const runId = B ? (d.track.newRunId?.() ?? null) : null;
  const stageCtx = (folder, testCommand) => ({ ...context, projectDir: folder || context.projectDir, testCommand: testCommand || context.testCommand, stageDepth: depth + 1 });
  const parts = [];

  // Checked by Tester, and the project has no commit to start from: the check could only end in no
  // verdict, after the whole run. Refused before anything runs (2026-12-24, tmp1: Coder Solo built
  // the whole program in a repository with no commit, and the Tester could check none of it).
  const checkFrom = def.project || context.projectDir || config.sourceDir || '';
  if (agent.checked && !(await d.tester.head(checkFrom))) {
    const why = noBaseReason(agent.name, checkFrom, inGitRepo(checkFrom));
    const record = d.track.startRun({ id: runId, conversationId: context.conversationId ?? null, agent: agent.name, model: d.resolveModel(def, context), task, parentRunId: opts.parentRunId ?? null, stage: opts.stage ?? null, stageOf: opts.stageOf ?? null });
    await d.track.finishRun(record, { text: '', toolUses: [], rounds: 0, ended: 'error', error: `Did not run: ${why}` });
    return { error: `${tag} did not run: ${why}`, agent: agent.name, runId: record?.id ?? null, _markdown: `**${tag}** · did not run: ${why}` };
  }

  // Checked by Tester, and the project has uncommitted changes: the check refuses those too, and
  // also only after the whole run (2026-12-26, cli: Lead worked 13 minutes on a spec, then the check
  // gave no verdict in 6 ms over data/sessions.json, changed before the run began). The check keeps
  // its own test: it then catches what became uncommitted during the run.
  const uncommitted = agent.checked && typeof d.tester.uncommitted === 'function' ? await d.tester.uncommitted(checkFrom) : [];
  if (uncommitted.length) {
    const why = uncommittedReason(agent.name, checkFrom, uncommitted);
    const record = d.track.startRun({ id: runId, conversationId: context.conversationId ?? null, agent: agent.name, model: d.resolveModel(def, context), task, parentRunId: opts.parentRunId ?? null, stage: opts.stage ?? null, stageOf: opts.stageOf ?? null });
    await d.track.finishRun(record, { text: '', toolUses: [], rounds: 0, ended: 'error', error: `Did not run: ${why}` });
    return { error: `${tag} did not run: ${why}`, agent: agent.name, runId: record?.id ?? null, _markdown: `**${tag}** · did not run: ${why}` };
  }

  let xTask = task;
  if (B) {
    const rB = await runStagePart(B, task, stageCtx(def.project || context.projectDir, def.testCommand), d, { stage: 'before', stageOf: agent.name, parentRunId: runId, path, label });
    parts.push(rB._markdown);
    const failure = rB.error ? `${B.name} did not finish: ${rB.error.replace(/^Agent "[^"]*": /, '')}` : !String(rB.answer || '').trim() ? `${B.name} did not finish: it returned nothing.` : null;
    const notRun = async (why) => {
      const record = d.track.startRun({ id: runId, conversationId: context.conversationId ?? null, agent: agent.name, model: d.resolveModel(def, context), task, parentRunId: opts.parentRunId ?? null, stage: opts.stage ?? null, stageOf: opts.stageOf ?? null });
      await d.track.finishRun(record, { text: '', toolUses: [], rounds: 0, ended: 'error', error: `Did not run: ${why}` });
      return record?.id ?? null;
    };
    if (failure) {
      const id = await notRun(failure);
      return { error: `${tag}: ${failure} ${agent.name} did not run.`, agent: agent.name, runId: id, before: { agent: B.name, runId: rB.runId ?? null }, _markdown: parts.join('\n\n') };
    }
    xTask = agent.beforeReplaces ? rB.answer : `${task}\n\nFrom ${B.name}:\n${rB.answer}`;
  }

  // Checked by Tester: the commit it starts from, so the Tester can tell the change apart.
  const base = agent.checked ? await d.tester.head(checkFrom) : null;

  const x = await runSingle(agent, xTask, context, d, { ...opts, def, runId });
  const result = x.result;
  if (B) result._markdown = [...parts, result._markdown].join('\n\n');
  if (agent.checked && !result.error) {
    // The folder its work is in: x.folder has no app-folder fallback, so an agent with no workspace
    // called by the chat (Lead) has none — the check then got no folder (live check, 2026-12-18).
    const goOn = await checkAndClose(agent, xTask, { ...x, folder: x.folder || checkFrom }, result, base, context, d, { path, label, stageCtx, all });
    if (!goOn) return result;   // NOT DONE or no verdict: the chain stops; the caller gets the verdict and the hint
  }
  if (!A || result.error) return result;

  // After: in the project the agent worked on (its work is already brought in), or its own folder.
  // A report-only agent's branch is not named to it (2026-12-18: settling a branch is a closer's
  // work, after the sealed Tester's DONE); the caller gets the Report only note (result.kept).
  // #47 (runb02, 2026-12-15): an agent cut short by a limit was handed on as finished — Tester and
  // Closer checked a build Lead had called incomplete. The After agent is told; it still runs.
  const earlyLine = x.endedEarly ? `\n\n${agent.name} ${x.endedEarly} before finishing: its work may be incomplete.` : '';
  const aTask = agent.afterReplaces ? `${xTask}\n\n${agent.name}'s answer:\n${result.answer}${earlyLine}` : afterTask(agent.name, xTask, x.endedEarly);
  const rA = await runStagePart(A, aTask, stageCtx(x.folder, x.testCommand), d, { stage: 'after', stageOf: agent.name, parentRunId: result.runId, path, label, emptyAnswerOk: !agent.afterReplaces });
  result._markdown = `${result._markdown}\n\n${rA._markdown}`;
  const aFailed = rA.error ? `${A.name} did not finish: ${rA.error.replace(/^Agent "[^"]*": /, '')}` : null;
  if (agent.afterReplaces) {
    const why = aFailed || (!String(rA.answer || '').trim() ? `${A.name} returned nothing` : null);
    if (why) { result.after = { agent: A.name, runId: rA.runId ?? null, error: `${why}. This is ${agent.name}'s own answer.` }; return result; }
    result.answer = rA.answer;
    result.replaced = { agent: A.name, runId: rA.runId ?? null };
    if (rA.after) result.after = rA.after;
    if (rA.replaced) result.replaced.replaced = rA.replaced;
    return result;
  }
  if (rA.skipped) result.after = { agent: A.name, skipped: rA.skipped };
  else if (aFailed) result.after = { agent: A.name, runId: rA.runId ?? null, error: aFailed };
  else if (String(rA.answer || '').trim()) result.after = { agent: A.name, runId: rA.runId ?? null, answer: rA.answer, ...(rA.after ? { after: rA.after } : {}), ...(rA.replaced ? { replaced: rA.replaced } : {}), ...(rA.kept ? { kept: rA.kept } : {}) };
  return result;
}

/**
 * A checked agent's work, checked and closed (docs/dev/AGENTS_DESIGN.md, "Design 2026-12-18: the
 * Tester, one sealed role"): the sealed Tester checks it, with a run record "(check)" under the
 * agent's and approvals labelled "‹path› → Tester"; on DONE its closer (Closing, closingOf()) runs
 * with the Tester's task, "(closing)", and the checked agent's Tester report branches are deleted
 * after it. Mutates `result`: `check` (verdict, rows, hint…), `closing`. → true when the chain goes
 * on (DONE: its After runs), false when it stops (NOT DONE, no verdict).
 */
/** The text of the conversation's newest user message that the page shows — the one this turn answers. Pure. */
export function lastUserText(conv) {
  const m = [...(conv?.messages || [])].reverse().find(x => x?.role === 'user' && !x.hidden);
  if (!m) return null;
  const c = m.content;
  const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => (typeof p === 'string' ? p : p?.text || '')).join('\n') : c?.text || '';
  return text.trim() || null;
}

async function checkAndClose(agent, task, x, result, base, context, d, { path, label, stageCtx, all }) {
  const tag = `Agent "${label} → ${TESTER_NAME}"`;
  const settings = d.tester.settings();
  const model = d.resolveModel(settings.model && settings.model !== MAIN_MODEL ? { target: { id: settings.model } } : {}, context);
  const record = d.track.startRun({ conversationId: context.conversationId ?? null, agent: TESTER_NAME, model, task, parentRunId: result.runId ?? null, stage: 'check', stageOf: agent.name });
  const ask = context.rootConfirmFn || context.confirmFn;
  const confirmFn = typeof ask === 'function' ? (command, options) => ask(`${tag} asks: ${command}`, options) : undefined;
  const turn = d.watch(context.conversationId);
  let r;
  try {
    r = await d.tester.check({
      task, folder: x.folder, base, owner: agent.name, testCommand: x.testCommand, model, settings,
      userMessage: lastUserText(d.conversation(context.conversationId)),   // the user's own words, beside the chat's task (tester/hint.js userWords())
      context: { conversationId: context.conversationId ?? null, session: context.session ?? null, autorun: !!context.autorun, confirmFn, rootConfirmFn: ask, runId: record?.id ?? null, agentPath: [...path, TESTER_NAME], agentLabel: `${label} → ${TESTER_NAME}`, chatModel: context.chatModel || context.model, unattended: context.unattended },
      signal: turn.signal,
      onEvent: (e) => d.track.recordEvent(record, e),
    });
  } catch (err) {
    r = { check: { verdict: 'no-verdict', why: `The check failed: ${err?.message || err}.`, rows: [], unclear: [], hint: null }, markdown: `**${TESTER_NAME}** · no verdict · the check failed: ${err?.message || err}`, run: { rounds: 0, ended: 'error', error: err?.message || String(err) } };
  } finally {
    turn.done();
  }
  const leftovers = record?.id ? await d.leftovers.stopRun(record.id).catch(() => []) : [];
  if (leftovers.length) d.track.recordEvent?.(record, { type: 'status', text: `Stopped ${leftovers.length} process${leftovers.length === 1 ? '' : 'es'} the checks left running: ${describeStopped(leftovers)}.` });
  // The verdict on the record (the Runs tab, the run log) and as an event (the live block, the summary).
  if (record) record.check = { ...r.check, ...checkSummary(r.check) };
  d.track.recordEvent?.(record, { type: 'verdict', ...checkSummary(r.check) });
  await d.track.finishRun(record, { text: r.markdown, toolUses: [], rounds: r.run?.rounds ?? 0, ended: r.run?.ended === 'aborted' ? 'aborted' : 'answer', ...(r.run?.error && r.check.verdict === 'no-verdict' ? { error: r.run.error } : {}) });
  result.check = { ...r.check, ...(record?.id ? { runId: record.id } : {}) };
  // The agent was cut short (out of rounds, out of room…) and checked all the same: its note ended
  // on "Send what is left as a new call", next to a DONE that says nothing is left, or a NOT DONE
  // whose hint already is the next call.
  if (result.unfinished) {
    const u = unfinishedAfterCheck(result.unfinished, r.check.verdict, agent.name);
    result.unfinished = u.unfinished;
    if (u.caution) result.check.caution = [result.check.caution, u.caution].filter(Boolean).join(' ');
  }
  // With what the check leaves for the user, on the page by code (tester/hint.js notesMarkdown()).
  result._markdown = [result._markdown, r.markdown, notesMarkdown(result.check, { label: TESTER_NAME })].filter(Boolean).join('\n\n');
  if (r.check.verdict !== 'done') return false;

  const C = closingOf(agent, all);
  if (!C) {
    if (r.branch) result.check.note = `No closer: the Tester's tests are on branch ${r.branch}, not in the project. Bringing them in is the user's decision.`;
    return true;
  }
  const rC = await runStagePart(C, r.closerTask, stageCtx(x.folder, x.testCommand), d, { stage: 'closing', stageOf: agent.name, parentRunId: result.runId, path, label });
  result._markdown = `${result._markdown}\n\n${rC._markdown}`;
  if (rC.error || !String(rC.answer || '').trim()) {
    const why = rC.error ? rC.error.replace(/^Agent "[^"]*": /, '') : 'it returned nothing';
    result.closing = { agent: C.name, runId: rC.runId ?? null, error: `${C.name} did not finish: ${why}.${r.branch ? ` The Tester's tests stay on branch ${r.branch}.` : ''}` };
    return true;
  }
  result.closing = { agent: C.name, runId: rC.runId ?? null, answer: rC.answer };
  if (r.branch) {
    const dr = await d.workspaces.dropReports({ folder: x.folder, branch: r.branch }).catch(err => ({ error: err?.message || String(err) }));
    result.closing.branches = dr.error ? `The Tester's branch ${r.branch} could not be deleted: ${dr.error}` : `Deleted: ${(dr.deleted || []).join(', ') || 'none left'}.`;
  }
  return true;
}

/** A Before or After run: an ordinary call of that agent (with its own Before and After), checked first. */
async function runStagePart(S, task, context, d, { stage, stageOf, parentRunId, path, label, emptyAnswerOk = false }) {
  const sLabel = `${label} → ${S.name}`;
  const why = cannotRunReason(S);
  // An After that adds to the answer (not replacing) and cannot run only because a plugin it needs is
  // off is skipped quietly: one line, no "did not finish" — nothing failed (2026-12-14: Wiki after
  // Closer with the Wiki plugin off ended every run with a failure note). A Before, a replacing
  // After, or any other reason keeps the error.
  const off = why && stage === 'after' && emptyAnswerOk ? pluginsOffOnly(S) : null;
  if (off) {
    const skipped = `${S.name} skipped: the ${off.join(' and ')} plugin${off.length === 1 ? ' is' : 's are'} off`;
    return { skipped, _markdown: `**Agent "${sLabel}"** · ${stage} · skipped: the ${off.join(' and ')} plugin${off.length === 1 ? ' is' : 's are'} off` };
  }
  if (why) return { error: `Agent "${sLabel}" cannot run now: ${why}`, _markdown: `**Agent "${sLabel}"** · ${stage} · cannot run now: ${why}` };
  return runStaged(S, task, context, d, { stage, stageOf, parentRunId, path: [...path, S.name], label: sLabel, emptyAnswerOk });
}

/**
 * One run of one agent: its workspace, its run record, the loop, the result. `opts.runId` = an id
 * reserved earlier (its Before points at it). → { result, folder, testCommand }.
 */
async function runSingle(agent, task, context, d, opts) {
  const { path, label, stage = null, stageOf = null, emptyAnswerOk = false } = opts;
  const team = context.team || null;
  const def = opts.def || runnableAgent(agent);
  // A coordinator's run: its team resolved now (only members that can run), and the budget.
  const resolved = agent.members?.length ? resolveTeam(agent, d.list(), d.models()) : null;
  def.team = resolved ? { lines: resolved.lines, maxCalls: resolved.maxCalls, workspaces: resolved.workspaces } : null;
  const ownTeam = resolved ? { ids: resolved.ids, names: resolved.names, maxCalls: resolved.maxCalls, used: 0 } : undefined;
  // Approvals go to the user's own confirmFn, labelled with the whole path: Agent "Lead › Coder",
  // and "Lead → Tester" for a Before or After.
  const tag = `Agent "${label}"`;
  const ask = context.rootConfirmFn || context.confirmFn;
  const confirmFn = typeof ask === 'function'
    ? (command, options) => {
        const o = options?.edit?.intro ? { ...options, edit: { ...options.edit, intro: `${tag}: ${options.edit.intro}` } } : options;
        return ask(`${tag} asks: ${command}`, o);
      }
    : undefined;
  // A STOP's questions go to the user in the approval dialog, with a box for the answers (runAgent's
  // opts.ask). → the answers, or null for Skip / a time-out / no dialog: the agent then decides itself.
  const askQuestions = typeof ask === 'function'
    ? async (questions) => {
        const r = await ask(`${tag} has questions before it goes on:\n\n${questions}`, {
          edit: { intro: 'Answer what you can. Skip, and it decides itself and lists what it assumed.', approveLabel: 'Send answers', denyLabel: 'Skip — decide yourself', fields: [{ key: 'answers', label: 'Your answers', value: '', multiline: true }] },
        });
        return r?.approved ? String(r.values?.answers ?? '').trim() || null : null;
      }
    : null;
  // A workspace of its own for this run (src/workspaces/), made before it starts from its project
  // folder — else the caller's, else SOURCE_DIR — and closed by the machine when it ends: the work
  // brought into the project, the workspace removed. Invisible to the agent and its caller
  // (docs/dev/AGENTS_DESIGN.md, "Decision 2026-12-11: workspaces are invisible"): the agent is told only the folder,
  // the caller only what came into the project. No workspace possible (setting on, no provider
  // fits): it works in the project folder, and its runs take turns there.
  let workspace = null;
  let queueKey = null;
  let noWorkspace = null;   // why it works in the project folder although its setting asks for a workspace
  const from = def.project || context.projectDir || config.sourceDir || '';
  if (agent.workspace && agent.workspace !== WORKSPACE_OFF) {
    const got = await d.workspaces.prepare(agent, from);
    if (got.workspace) {
      workspace = got.workspace;
      // A copy's own path has no setting: it takes its project's command (or its caller's).
      if (!def.project) def.testCommand = context.testCommand || projectTest(from).command || '';
      def.project = workspace.path;
    } else {
      queueKey = `${agent.id}\0${from}`;
      noWorkspace = got.reason || 'no workspace could be made';
    }
  }
  const model = d.resolveModel(def, context);   // main = the model answering this turn
  const ws = workspace ? { provider: workspace.provider, name: workspace.name, path: workspace.path, label: workspace.label } : null;
  const record = d.track.startRun({ id: opts.runId ?? null, conversationId: context.conversationId ?? null, agent: agent.name, model, task, parentRunId: opts.parentRunId ?? null, workspace: ws, stage, stageOf });
  const turn = d.watch(context.conversationId);
  let out;
  try {
    const go = () => d.run(def, task, {
      // The caller's context, minus whatever belongs to the caller as an agent: the member gets
      // its own path and run id, and a team only if it leads one (never, for a member).
      context: { ...context, confirmFn, rootConfirmFn: ask, agentPath: path, agentLabel: label, runId: record?.id ?? null, team: ownTeam, agent: undefined, allowedTools: undefined, chatModel: context.chatModel || context.model },
      model,
      signal: turn.signal,
      onEvent: (e) => d.track.recordEvent(record, e),
      ask: askQuestions,
      ...(emptyAnswerOk ? { emptyAnswerOk: true } : {}),
    });
    out = await (queueKey ? oneAtATime(queueKey, go) : go());
  } catch (err) {
    out = { text: '', toolUses: [], rounds: 0, ended: 'error', error: err?.message || String(err) };
  } finally {
    turn.done();
  }
  // Stop what it left running (#19): the process groups its commands made, then — with a workspace —
  // whatever still runs from it (left its group: setsid, nohup). Before the workspace closes, so a
  // server does not hold files in a folder being removed. Never by name, never the project folder.
  const leftovers = [
    ...(record?.id ? await d.leftovers.stopRun(record.id).catch(() => []) : []),
    ...(workspace ? await d.leftovers.stopIn(workspace.path).catch(() => []) : []),
  ];
  if (leftovers.length) d.track.recordEvent?.(record, { type: 'status', text: `Stopped ${leftovers.length} process${leftovers.length === 1 ? '' : 'es'} it left running: ${describeStopped(leftovers)}.` });
  // Close the workspace: a run that ended with an answer has all its work brought in; a run cut
  // short (out of rounds, out of room, a repeat or repair limit) only what it committed — its
  // uncommitted files are half-done; a failed or stopped run nothing. Told in project terms.
  let brought = null;
  const finished = !out.error && ['answer', 'no-tools'].includes(out.ended);
  if (workspace) {
    const ok = !out.error;
    brought = await d.workspaces.close({ folder: from, workspace, ok, leftovers: finished, agentName: agent.name, reportOnly: def.reportOnly === true })
      .catch(err => ({ applied: false, error: `${agent.name}'s work could not be brought into the project (${err?.message || err}); nothing was applied.` }));
    d.track.recordEvent?.(record, { type: 'status', text: brought.applied
      ? `Its work came into the project: ${brought.files.length} file(s), ${brought.commits} commit(s)${brought.into ? ` on ${brought.into}` : ''}.${brought.compiledLeftOut?.length ? ` Compiled files left out: ${brought.compiledLeftOut.join(', ')}.` : ''}`
      : brought.compiledLeftOut?.length && brought.nothing ? `It added only compiled files (${brought.compiledLeftOut.join(', ')}): left out, nothing applied.`
      : brought.keptBranch && brought.reportOnly ? `Report only: its ${brought.files.length} file(s) were not brought into the project; kept on branch ${brought.keptBranch}.${brought.deletedBranches?.length ? ` Older report branches deleted: ${brought.deletedBranches.join(', ')}.` : ''}`
      : brought.error || (brought.nothing ? 'It changed nothing in the project.' : 'Nothing it changed was applied to the project.') });
  }
  // What its workspace brought into the project, on the record (the chat's turn summary reads it).
  if (record && brought) record.brought = { applied: !!brought.applied, files: brought.files?.length || 0, commits: brought.commits || 0, nothing: !!brought.nothing, dropped: brought.dropped || 0, error: brought.error ? true : undefined, ...(brought.reportOnly ? { reportOnly: true, keptBranch: brought.keptBranch || undefined } : {}) };
  await d.track.finishRun(record, out);
  const runId = record?.id ?? null;
  const toolUses = out.toolUses || [];

  const steps = stepLines(toolUses);
  const failed = toolUses.filter(tu => { try { return !!JSON.parse(tu.result)?.error; } catch { return false; } }).length;
  const where = !brought ? '' : brought.reportOnly && brought.keptBranch ? ` · report only, kept on ${brought.keptBranch}` : brought.applied
    ? ` · ${brought.files.length} file${brought.files.length === 1 ? '' : 's'} changed in the project`
    : brought.nothing ? (brought.dropped ? ' · nothing applied' : ' · no changes to the project') : brought.discarded ? ' · nothing applied' : ' · not applied';
  const head = `**${tag}**${stage ? ` · ${stage}` : ''}${runId ? ` (run \`${runId}\`)` : ''} · ${out.rounds} round${out.rounds === 1 ? '' : 's'} · ${toolUses.length} tool call${toolUses.length === 1 ? '' : 's'}${failed ? ` (${failed} failed)` : ''}${!out.text && !out.error ? ' · nothing to add' : ''}${where}`;
  const result = {
    agent: agent.name,
    runId,
    answer: out.text,
    rounds: out.rounds,
    toolCalls: toolUses.length,
    ended: out.ended,
    _markdown: steps.length ? `${head}\n\n${steps.join('\n')}` : head,
  };
  if (brought?.applied) result.project = { changed: brought.files, commits: brought.commits };
  // No workspace although it asks for one (Workspaces off, no git…): it wrote in the project folder,
  // like an agent set to "off" — Report only included (decided 2026-12-14: the user chose it, warned
  // in the Agents editor). Said in the result, so the caller and an After know.
  if (noWorkspace) result.inProject = `${agent.name} worked in the project folder (${noWorkspace}): what it wrote is in the project${def.reportOnly ? ' — Report only could not apply' : ''}.`;
  // Report only: what it wrote stays off the project, on a branch the caller can merge if a test is worth keeping.
  if (brought?.reportOnly && brought.keptBranch) result.kept = { branch: brought.keptBranch, files: brought.files, commits: brought.commits, note: reportNote(agent.name, brought.keptBranch) };
  // Cut short by a limit: said to the caller (with a workspace, what came in) and to an After agent.
  // Without a workspace too (2026-12-15, limits review): the caller had only `ended: "rounds"` to go
  // on, and a chat reads a sentence far more reliably than a field. Nothing was brought in or
  // dropped: what it wrote is where it wrote it.
  const endedEarly = !finished && !out.error ? ({ rounds: 'ran out of rounds', 'ctx-budget': 'ran out of room', 'repeat-limit': 'repeated a call too often', 'repair-limit': 'kept writing calls that could not be read' }[out.ended] || 'did not finish') : null;
  if (workspace && endedEarly) {
    const kept = brought?.reportOnly ? (brought.keptBranch ? `what it had committed is kept on branch ${brought.keptBranch} (report only)` : 'it had committed nothing') : brought?.applied ? `only what it had committed was brought into the project (${brought.files.length} file${brought.files.length === 1 ? '' : 's'})` : 'it had committed nothing, so nothing was brought into the project';
    result.unfinished = `${agent.name} ${endedEarly} before finishing: ${kept}${brought?.dropped ? `; ${brought.dropped} file${brought.dropped === 1 ? ' it had not committed was' : 's it had not committed were'} dropped` : ''}. Send what is left as a new call, briefed on the project as it now is.`;
  } else if (endedEarly) {
    result.unfinished = `${agent.name} ${endedEarly} before finishing: its answer may be incomplete${toolUses.length ? ', and anything it changed is as it left it' : ''}. Send what is left as a new call.`;
  }
  if (brought?.compiledLeftOut?.length) {
    const n = brought.compiledLeftOut.length;
    result.compiledLeftOut = `Left out ${n} compiled file${n === 1 ? '' : 's'} it had added: ${brought.compiledLeftOut.slice(0, 10).join(', ')}${n > 10 ? `, and ${n - 10} more` : ''}. Build output does not go into the project: add a .gitignore for it (its build file's owner).`;
  }
  if (leftovers.length) result.stoppedLeftovers = `Stopped ${leftovers.length} process${leftovers.length === 1 ? '' : 'es'} ${agent.name} left running: ${describeStopped(leftovers)}. A run's servers end with the run: the next agent starts its own.`;
  if (failed) result.failedCalls = failed;
  if (out.truncated) result.truncated = true;
  if (out.missing?.length) result.toolsUnavailable = out.missing;
  const done = { folder: workspace ? from : def.project || context.projectDir || '', testCommand: def.testCommand || context.testCommand || '' };
  const unapplied = workspace && brought?.discarded ? ' Nothing it changed was applied to the project.' : '';
  if (out.error) {
    if (!out.text) return { ...done, result: { error: `${tag}: ${out.error}${unapplied && !/[.!?]$/.test(out.error) ? '.' : ''}${unapplied}`, agent: agent.name, runId, rounds: out.rounds, toolCalls: toolUses.length, _markdown: result._markdown } };
    result.note = out.error;
  }
  // Its work could not be brought in (a conflict, or the project has uncommitted changes): an error
  // with its answer kept, so the caller sees both and nothing runs After on a project without it.
  if (brought?.error) return { ...done, result: { ...result, error: `${tag}: ${brought.error}`, ...(brought.conflicts?.length ? { conflicts: brought.conflicts } : {}), ...(brought.keptBranch ? { keptBranch: brought.keptBranch } : {}) } };
  return { ...done, endedEarly, result };
}
