/**
 * Agents, step 3 (docs/dev/AGENTS_DESIGN.md): the engine that runs ONE agent on one task and returns its answer.
 *
 * An agent is a delegate: its own prompt, its own tools (an allow-list, enforced by executeTool()
 * through `context.allowedTools`), its own model (`clientFor(agent.target)`), its own context that
 * starts empty but for the task. The caller (step 5's `agent` tool) gets back its final text.
 *
 * Isolation (decided 2026-12-08): this file imports nothing from routes/. The chat loop
 * (routes/conversations.js) and the pipeline (routes/taskProcessor.js) are not touched; the round
 * logic below follows processOneStep() — same limits, same wind-down, same repairs — on purpose,
 * as a copy, so the feature can be removed by deleting files.
 *
 * Model: everything model-specific is a method of the client (never `if (kind === …)`).
 *
 * Slots — must be correct on every llama-server layout (one slot, a shared pool, slots with a
 * window each, another server):
 * - An agent names NO slot by default (`slotId: null`): llama-server picks a free one, or queues
 *   the request until one is free. Naming the chat's slot would be wrong on a multi-slot server
 *   when that slot is busy with another conversation, and a slot of its own cannot be reserved:
 *   slots.js assigns slots to conversations, and the user may pin any of them.
 * - The budget is then `model.contextLimit({ slotId: null })` = the SMALLEST window on offer, so
 *   whichever slot the server picks, the wind-down fires before that slot's wall.
 * - The calling chat turn is idle while the agent runs (it waits for the tool result), so on a
 *   one-slot server the agent takes that slot; llama-server keeps the chat's prompt in its prompt
 *   cache and restores it on the chat's next round (measured for alternating conversations, see
 *   CLAUDE.md "Slots, window and VRAM"). That is a speed question, never a correctness one.
 * - Several agents asked in one round run side by side; with fewer slots the server queues them.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { stagesSection, stopModeSection, asksToStop, stopQuestions } from './agentStages.js';
import { checkedSection, closerContract } from './tester/texts.js';
import { clientFor } from './models/index.js';
import {
  describeTools, executeTool, getDatetimeStamp, parseToolCalls, detectArgFixes,
  capToolCalls, droppedCallsNote, filesOfCall,
} from '../tools/index.js';
import {
  toolProtocolSection, agentToolProtocolSection, toolRulesReminder, toolFinalReminder, toolReminder, repairMessage,
  truncatedCallMessage, truncatedCallStub,
  stripToolCallBlocks,
} from './toolFormat.js';
import { fitToolResultsToContext, trimOldToolResults } from './toolResultLimits.js';
import { evalPredicates, logRouteDecision } from './routeLog.js';
import { recordTimings } from './llamaDashboard.js';

export const AGENT_DEFAULTS = Object.freeze({
  maxRounds: 8,          // tool rounds; the chat and the pipeline allow 20
  resultChars: 8000,     // of the agent's answer handed back to the caller
});
// The ceiling of an agent's own maxRounds: a guard against a runaway agent, not a budget. 20 → 40
// on 2026-12-10 (a coordinator whose members needed second runs used 20 up); 40 → 80 on 2026-12-12
// (mdcheck: Coder set to 38 and still out of rounds in run 28; the trims let a run go on far longer
// than its window alone would); 80 → 100 the same day at the user's decision (run 29: a Coder used 49 of 50); 100 → 140 the same day, just in case (run 31: a local Coder answered in round 77 of 80).
export const MAX_AGENT_ROUNDS = 140;
export const MIN_RESULT_CHARS = 500;
export const MAX_RESULT_CHARS = 40000;
const MAX_REPAIR_ROUNDS = 3;
const MAX_SAME_TOOL_REPEATS = 3;
const MAX_PARALLEL_TOOLS = 4;
export const STALE_COPY_MIN_CHARS = 2000;
export const ROOM_TRIM_AT = 0.65;     // share of the window at which reads of unchanged files are cut for room
const ROOM_KEEP_READS = 3;            // the newest reads stay whole   // a file's copy in the history worth replacing once it is out of date
const CTX_WIND_DOWN = 0.8;
// An agent's own tool list never holds this name. Only a coordinator — an agent with a team —
// gets the tool, from its team (not its tool list), and only one level deep: a team member's
// context carries no team, so it cannot call anyone.
export const AGENT_TOOL = 'agent';
export const MAX_TEAM = 8;              // agents in one team
export const MAX_TEAM_CALLS = 6;        // calls to its team in one coordinator run, unless the agent sets teamCalls
export const MAX_TEAM_CALLS_LIMIT = 100; // the most an agent's teamCalls may be (50 until 2026-12-14: Lead's template went to 30)

const clampInt = (v, lo, hi, dflt) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};

/** An agent definition with its limits clamped and its tool list cleaned. Pure. */
export function normalizeAgent(agent = {}) {
  const tools = [...new Set((Array.isArray(agent.tools) ? agent.tools : [])
    .map(t => String(t).trim()).filter(t => t && t !== AGENT_TOOL))];
  return {
    name: String(agent.name || 'agent').trim() || 'agent',
    prompt: String(agent.prompt || '').trim(),
    tools,
    target: agent.target || undefined,
    maxRounds: clampInt(agent.maxRounds, 1, MAX_AGENT_ROUNDS, AGENT_DEFAULTS.maxRounds),
    resultChars: clampInt(agent.resultChars, MIN_RESULT_CHARS, MAX_RESULT_CHARS, AGENT_DEFAULTS.resultChars),
    tellLimits: agent.tellLimits === true,
    think: agent.think === true,
    // A coordinator's team as resolved for this run: the members' lines (who it may call) and its
    // call budget. null = not a coordinator.
    project: String(agent.project || '').trim(),
    testCommand: String(agent.testCommand || '').trim(),
    team: agent.team?.lines ? { lines: String(agent.team.lines), maxCalls: clampInt(agent.team.maxCalls, 1, MAX_TEAM_CALLS_LIMIT, MAX_TEAM_CALLS), workspaces: agent.team.workspaces === true } : null,
    // What runs before and after it, as it is told (services/agentStages.js stagesOf()); null = nothing to tell.
    stages: agent.stages?.before || agent.stages?.after ? agent.stages : null,
    // Set by the runner on every run: 'attended' | 'unattended' (the Unattended switch, or the
    // agent's own Unattended setting). Decides how a STOP answer is handled (runAgent's opts.ask).
    stopMode: ['attended', 'unattended'].includes(agent.stopMode) ? agent.stopMode : null,
    // Checked by Tester / Closer (services/tester/texts.js): told in its prompt. `inFolder`: no
    // workspace, so its work is committed by nobody but itself.
    checked: agent.checked === true,
    closer: agent.closer === true,
    inFolder: !agent.workspace || agent.workspace === 'off',
  };
}

/**
 * Added to every "answer now" an agent gets when its run is cut short (context or rounds).
 * Run 10 (2026-12-11, 4 x 32K slots): Tester hit the context wind-down before running its own test
 * file, and reported every requirement ✓ and "No issues found" — the README it marked as checked did
 * not mention the option, and the build had a bug its hand checks missed. In run 9 the same cut-off
 * gave an honest "I was unable to run the tests". In a workspace, a run cut short brings in only
 * what it committed — hence the last clause.
 */
/** An answer with no letter or digit in it ("...", "…", "-") says nothing: it is no answer. Pure. */
export const saysNothing = (text) => !/[\p{L}\p{N}]/u.test(String(text || ''));
/** Sent once when a run's answer says nothing (2026-12-12: Coder Solo answered "..." in round 1, did no work, and its After ran on nothing). */
export const EMPTY_ANSWER_NUDGE = 'Your answer was empty. Do the task now: use your tools as it needs, then write your answer — what you did, what you found, and what you could not do.';
/**
 * STOP, the same for every agent wherever it runs (2026-12-13; before, only a Before agent's STOP
 * was honoured, by the runner, and it ended the whole call). An answer whose first line is STOP
 * pauses the agent: attended, its questions go to the user (opts.ask); the answers come back as a
 * new message and the agent goes on. No answer (Skip, time-out), unattended, or past the cap: it is
 * told to decide and goes on. Nothing is aborted: stopping a run is the Stop button's job.
 */
export const MAX_STOP_ASKS = 3;
export const stopAnsweredNote = (answers) => `The user answered your questions:\n${answers}\n\nGo on with your work now, as your instructions say.`;
export const STOP_UNANSWERED = 'Nobody answered your questions. Decide each one yourself, list what you assumed in your answer, and go on with your work now.';
/**
 * A run cut short (repeat limit, rounds, context, unreadable calls) with writes it never committed:
 * before it answers, up to MAX_COMMIT_ROUNDS rounds in which only source_git runs, one call a round
 * (add, then commit — two in one round would run at once). Only for an agent that has source_git.
 * Why (2026-12-13, abc run): two Coders ended on the repeat limit with fixes uncommitted, and their
 * workspaces were closed with only what they had committed — the build stayed broken.
 */
export const MAX_COMMIT_ROUNDS = 3;
export const COMMIT_BEFORE_END = 'Your run is ending, and you changed files you have not committed. Commit them now with source_git — first {"command": "add -A"}, then {"command": "commit -m \'<what and why>\'"}, one call per answer. Only source_git works now; work that is not committed when your run ends is lost.';
/** Tools whose same call means something new once a file was written: they run, test or ask git about the project. */
export const RERUN_AFTER_WRITE = new Set(['source_test', 'source_run', 'agent_source_run', 'source_git']);
export const CUT_SHORT_HONESTY = 'Your run is being cut short: report only what you actually did and saw. List what you did not finish, run or check — never report an unchecked requirement or a test you did not run as passing — and name any changes you did not commit.';

/** What the coordinator reads about its team: how to call it, the rules, one line per member. Pure. */
export function teamSection(team) {
  if (!team?.lines) return '';
  return `\n\n## Your team
You lead a team of agents. Hand one of them a task with the "agent" tool: {"name": "<member>", "task": "<the task>"}.
- A member sees ONLY the task you write — not your task, not the other members' answers. Put everything it needs into "task": file names, decisions already made, what to return.
- Its answer comes back as the tool result. Check it before you rely on it; send it back with corrections when it falls short.
- Members cannot call each other or you: you pass results between them.
- Never write a folder path, a "cd" or a "working directory" into a task: the app puts each member in its folder (a copy of the project for a member that runs several at once), and a path sends it outside it. Name files relative to the project.
${team.workspaces
    // Before workspaces this said only "one at a time, never in the same round" — read literally by
    // a small model, that forbade the parallel calls Lead's prompt asks for (runs 5-9, 2026-12-11).
    ? '- A member marked "several calls can run at once" works in a copy of the project of its own on every call: give it one part per call and put all those calls in the SAME answer — they run side by side. Each call starts from the project as it stands, and its changes are in the project when its answer comes back. To have something fixed, call it again with what to fix.\n- Other members that change the same files work one at a time. Members that only read may run alongside anyone.\n'
    : '- Members that change the same files work one at a time, never in the same round. Members that only read may run alongside them.\n'}- You have ${team.maxCalls} team call${team.maxCalls === 1 ? '' : 's'} in this run. Do the simple parts yourself.
- Your final answer reports what the team did: who did what, what was checked, what is still open.
${team.lines}`;
}

/** Where its file tools work, when the agent has a folder of its own. Pure. */
export function projectSection(agent) {
  if (!agent.project) return '';
  return `\n\n## Your project folder
Your source tools and run_python work in ${agent.project}${agent.testCommand ? `; source_test runs \`${agent.testCommand}\` there` : ''}. Paths you give them are relative to that folder. Other agents may work in other folders: name files by their path in yours. If it is a git repository, commit on the branch it is on: do not create or switch branches.`;
}

/**
 * The project page (2026-12-15): PROJECT.md at the root of the agent's folder — what the project is,
 * its commands, where things are, the rules that cause a bug when broken, conventions, which document
 * holds what. Written and kept up to date by the Wiki agent (or by hand); delivered to every agent
 * that works with the project's files (has source_read), the way CLAUDE.md reaches Claude Code.
 * It is the agents' one way into the project's knowledge: until 2026-12-16 a "## The project's
 * wiki" section (#37) also told them to grep wiki/ first, which small models seldom did; it was
 * dropped — PROJECT.md is always there, and its "Docs by topic" names each document itself. wiki/
 * stays the Wiki agent's working material (what it writes Docs by topic from, what changed since).
 * 2026-12-16: the page grows as the project needs. Up to PROJECT_PAGE_CHARS it is given whole; past
 * it, its opening (before the first "##") and the KEPT_SECTIONS as written, every other section by
 * its heading and line — and the "###" under it — to read with source_read. No model-written summary:
 * the outline is made from the page itself, so it cannot be stale or drop a rule. Whatever is shown
 * stays within PROJECT_PAGE_CHARS (cut at a line break, the cut said). Pure apart from projectPageAt.
 */
export const PROJECT_PAGE = 'PROJECT.md';
export const PROJECT_PAGE_CHARS = 6000;
export const KEPT_SECTIONS = ['Commands', 'Rules'];
const cutAt = (text, max) => {
  if (text.length <= max) return text;
  const cut = text.lastIndexOf('\n', max);
  return `${text.slice(0, cut > max / 2 ? cut : max)}\n\n[… cut at ${max.toLocaleString('en-US')} characters: read ${PROJECT_PAGE} for the rest]`;
};
/**
 * The page in outline: the opening and the kept sections as written, every other "##" section as
 * its heading with its line in the file ("## Conventions (line 95)"), its "###" headings likewise.
 * Headings inside code fences are text. Pure.
 */
export function pageOutline(page, kept = KEPT_SECTIONS) {
  const keep = new Set(kept.map(k => k.toLowerCase()));
  const out = [];
  let fence = false;
  let showing = true;   // the opening is shown
  String(page || '').replace(/\s+$/, '').split('\n').forEach((line, i) => {
    const isFence = /^\s*(```|~~~)/.test(line);
    const h = !fence && !isFence && line.match(/^(#{2,3})\s+(.+?)\s*#*\s*$/);
    if (isFence) fence = !fence;
    if (h && h[1] === '##') showing = keep.has(h[2].toLowerCase());
    if (showing) out.push(line);
    else if (h) out.push(`${h[1]} ${h[2]} (line ${i + 1})`);
  });
  return out.join('\n').trim();
}
export function projectPageSection(agent, page) {
  const text = String(page || '').trim();
  if (!text || !agent.tools?.includes('source_read')) return '';
  const head = `\n\n## The project (${PROJECT_PAGE})\n`;
  if (text.length <= PROJECT_PAGE_CHARS) {
    return `${head}The project's own briefing, as it is in your folder. Where it and the code disagree, the code is right.\n\n${text}`;
  }
  const kept = KEPT_SECTIONS.map(k => `"${k}"`).join(' and ');
  return `${head}The project's own briefing, as it is in your folder. It is ${text.length.toLocaleString('en-US')} characters, too long to give here whole: its opening and its ${kept} sections are below as written; every other section is listed by its heading and its line in the file — read it with source_read (${PROJECT_PAGE}, "offset": that line) when your work needs it. Where it and the code disagree, the code is right.\n\n${cutAt(pageOutline(page), PROJECT_PAGE_CHARS)}`;
}
/** PROJECT.md at the root of `folder`, or ''. */
export function projectPageAt(folder) {
  if (!folder) return '';
  try { return readFileSync(join(folder, PROJECT_PAGE), 'utf-8'); } catch { return ''; }
}

/** The tool line a coordinator sees for its team, and the parameters its examples are built from. */
const TEAM_TOOL_LINE = '- agent: Hand one task to a member of your team (listed under "## Your team") and get its answer back. The member sees only "task" — write everything it needs into it.';
const TEAM_TOOL_DEF = { name: AGENT_TOOL, parameters: { name: 'string', task: 'string' } };

/** describe() for an agent's tools, plus the team tool for a coordinator. */
export function describeWithTeam(agent, describe) {
  const own = agent.tools.length ? describe(agent.tools) : { lines: '', missing: [], tools: [] };
  if (!agent.team) return own;
  return {
    lines: [own.lines, TEAM_TOOL_LINE].filter(Boolean).join('\n'),
    missing: own.missing || [],
    tools: [...(own.tools || []), TEAM_TOOL_DEF],
  };
}

/**
 * The agent's system prompt: its own text, then — only when it has tools — the call format, its
 * tools in the chat prompt's format, the tool rules (with the model's own) and the final reminder.
 * No date in it (the stamp rides on the task message, as in the chat), so it is stable per agent.
 * → { prompt, missing } — `missing`: listed tools not available now (their plugin is off). Pure
 * apart from the registry read in `describe`.
 */
/**
 * The limits section (the agent's "Tell the agent its limits" switch): its answer length, with a
 * target below the cut because models count characters loosely, and — when it has tools — its
 * tool rounds. Pure.
 */
export function limitsSection(agent, { tools = false } = {}) {
  const fmt = (n) => Number(n).toLocaleString('en-US');
  const aim = Math.floor((agent.resultChars * 0.8) / 100) * 100;
  const lines = [`- Your answer is cut at ${fmt(agent.resultChars)} characters. Keep it under about ${fmt(aim)}. If the material is longer, give the most important part first and end by saying what you left out.`];
  if (tools) lines.push(`- You have up to ${agent.maxRounds} tool-call round${agent.maxRounds === 1 ? '' : 's'}; several independent calls can go in one round. Plan your calls to fit, then answer.`);
  return `\n\n## Your limits\n${lines.join('\n')}`;
}

/** An agent given no tools is told so, so it never claims to have fetched or looked anything up. */
export const NO_TOOLS_LINE = `\n\nYou have no tools: you cannot fetch pages, search or look anything up. Work only from the task text, and if the task needs more than that, say so plainly.`;

export function buildAgentPrompt(agent, { fmt = 'json', model, describe = describeTools, projectPage = '' } = {}) {
  const own = agent.prompt || `You are "${agent.name}", an assistant that completes one task and reports the result.`;
  const role = `\n\n## Where your answer goes
You were called by another assistant to do one task. Your final answer goes back to it, not to the user, and it is all that assistant will see of your work: make it complete and self-contained — facts, figures, names, sources — with no questions back and no offers of further help.`;
  // A coordinator writes nothing itself — its members' work arrives committed — so only an agent
  // with no team is told to commit.
  const tester = (agent.checked ? checkedSection({ inFolder: agent.inFolder && !agent.team, after: agent.stages?.after?.name || null }) : '') + (agent.closer ? closerContract() : '');
  const limits = (tools) => stagesSection(agent.stages) + tester + stopModeSection(agent.stopMode) + (agent.tellLimits ? limitsSection(agent, { tools }) : '');
  const team = teamSection(agent.team) + projectSection(agent) + projectPageSection(agent, projectPage);
  if (!agent.tools.length && !agent.team) return { prompt: own + role + limits(false) + NO_TOOLS_LINE, missing: [] };
  const { lines, missing, tools: defs } = agent.team ? describeWithTeam(agent, describe) : describe(agent.tools);
  if (!lines) return { prompt: own + role + limits(false) + `\n\nYou have no tools available right now; answer from what you know and say so.`, missing };
  const modelRules = (model?.promptRules?.() || []).map(r => `\n- ${r}`).join('');
  const prompt = `${own}${role}${limits(true)}${team}

${defs?.length ? agentToolProtocolSection(fmt, defs) : toolProtocolSection(fmt)}

Available tools:
${lines}

Tool rules:
- Output ONLY <tool_call> blocks when using tools, no other text before or after.
- Wait for the tool result before answering.
- Use only the tools listed above.
${toolRulesReminder(fmt)}${modelRules}

## FINAL REMINDER
${toolFinalReminder(fmt)}`;
  return { prompt, missing };
}

/**
 * The answer as handed back: think blocks and stray tool calls removed, capped at `max` — at the
 * last line break before it when that keeps at least half, so no line is cut in two. Pure.
 */
export function finishAgentText(text, max) {
  let out = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '');
  out = stripToolCallBlocks(out).trim();
  if (/^\s*\{"name"\s*:/.test(out) && out.replace(/\s/g, '').endsWith('}}')) out = '';
  if (out.length <= max) return { text: out, truncated: false };
  const nl = out.lastIndexOf('\n', max);
  const keep = nl >= max / 2 ? nl : max;
  const kept = out.slice(0, keep).trimEnd();
  return {
    text: kept + `\n\n[… the agent's answer was cut: ${kept.length} of ${out.length} characters kept, over its ${max}-character answer length]`,
    truncated: true,
  };
}

/** One tool result as the agent's model reads it. Page-only keys never reach the model. Pure. */
export function agentToolResultText(name, result) {
  try {
    const parsed = JSON.parse(result);
    if (parsed && typeof parsed === 'object') {
      if (parsed.error) return `⚠ TOOL ERROR — "${name}" FAILED: ${parsed.error}. Say so in your answer; do NOT report success.`;
      if (parsed.denied) return `⚠ DENIED — "${name}": ${parsed.message}. The operation was NOT performed.`;
      const { _markdown, _images, _rateMap, _diff, _citeWarnings, _modelImages, ...rest } = parsed;
      if (_modelImages) rest.youSeeIt = false;
      if (_images) rest.imageCount = Array.isArray(_images) ? _images.length : 0;
      if (_rateMap) rest.rateCount = Object.keys(_rateMap).length;
      const md = _markdown && !parsed._autoSaved ? `${_markdown}\n\n` : '';
      return `Tool "${name}" result: ${md}${JSON.stringify(rest)}`;
    }
  } catch {}
  return `Tool "${name}" result: ${result}`;
}

/**
 * Run one agent on one task.
 *
 * @param agent   { name, prompt, tools: [names], target?, maxRounds?, resultChars? }
 * @param task    the caller's instruction (text)
 * @param opts.context  the CALLING tool's context: conversationId, session, autorun, cite,
 *                      confirmFn — approvals asked by the agent's tools reach the user through it
 * @param opts.model    the agent's client (default clientFor(agent.target)); tests pass a fake
 * @param opts.signal   abort (the chat's Stop)
 * @param opts.onEvent  ({ type: 'reasoning' | 'tool_use' | 'status', … }) — progress for the page
 * @param opts.slotId   default null: the server picks (see the header)
 * @param opts.execute  default executeTool
 * @param opts.emptyAnswerOk  an After that may add nothing (docs/dev/AGENTS_DESIGN.md, Before and After): a run that
 *   ends normally with an empty answer is accepted as it is — no forced answer, no error. A run that
 *   ran out of rounds or context still gets both.
 * → { text, truncated, toolUses, rounds, ended, usage, promptTokens, contextLimit, missing, error? }
 *   `ended`: answer | no-tools | rounds | ctx-budget | repeat-limit | repair-limit | error | aborted
 */
export async function runAgent(agentDef, task, opts = {}) {
  const agent = normalizeAgent(agentDef);
  const {
    context = {}, signal, onEvent = () => {}, slotId = null, execute = executeTool, emptyAnswerOk = false, ask = null,
    now = () => new Date(), log = logRouteDecision, describe = describeTools, filesOf = filesOfCall,
  } = opts;
  const model = opts.model || clientFor(agent.target);
  const emit = (e) => { try { onEvent(e); } catch {} };

  // Tools whose plugin is off now are left out; with none left the agent runs as a no-tools one.
  const own = agent.tools.length ? describe(agent.tools) : { lines: '', missing: [], tools: [] };
  const listed = describeWithTeam(agent, () => own);
  const hasTools = !!listed.lines;
  const fmt = hasTools ? await model.refreshToolFormat() : 'json';
  const folder = agent.project || context.projectDir;
  const { prompt, missing } = buildAgentPrompt(agent, { fmt, model, describe: () => own, projectPage: projectPageAt(folder) });
  const messages = [
    { role: 'system', content: prompt },
    { role: 'user', content: `${String(task || '').trim()}\n\n${getDatetimeStamp(now())}` },
  ];

  // The context every tool call of this agent gets: the caller's, narrowed to the agent's tools
  // and naming the agent's model (llm_status, mail's picture check, wiki_index ask context.model).
  const toolContext = {
    conversationId: context.conversationId ?? null,
    session: context.session ?? null,
    autorun: !!context.autorun,
    cite: !!context.cite,
    confirmFn: context.confirmFn,
    model,
    allowedTools: new Set(agent.team ? [...agent.tools, AGENT_TOOL] : agent.tools),
    agent: agent.name,
    // Read by the `agent` tool when a coordinator calls its team (plugin-agents.js): the run that
    // calls (parent of the member's run), who is asking (approval labels), the user's own approval
    // function, and the team itself. A member's context gets no team, so it cannot call further.
    runId: context.runId ?? null,
    agentPath: context.agentPath || [agent.name],
    rootConfirmFn: context.rootConfirmFn || context.confirmFn,
    team: agent.team ? context.team : undefined,
    // Its own folder, else the caller's (a member without one works where its coordinator does).
    projectDir: agent.project || context.projectDir || undefined,
    testCommand: agent.project ? (agent.testCommand || undefined) : (agent.testCommand || context.testCommand || undefined),
    chatModel: context.chatModel,   // what "main" means for a team member: the chat's model
  };

  const toolUses = [];
  const sigCounts = {};
  const readPath = {};   // call signature → the file it reads (filesOf), for resetting after a write
  const copies = [];     // whole copies of a file in `messages`: { path, msg, text, chars, kind } (shrinkStaleCopies)
  const limit = model.contextLimit({ slotId });
  let promptTokens = 0;
  let lastUsage = null;
  let lastFinish = null;
  let rounds = 0;
  let repairRounds = 0;
  let windDown = false;
  let ended = null;
  let finalContent = '';
  let emptyNudged = false;
  let stopAsks = 0;
  let dirty = false;   // a write succeeded since the last commit that worked
  const hasGit = agent.tools.includes('source_git');
  // The next instruction to the agent: added to the last message when that one is already the
  // user's (tool results), so two user messages never follow each other.
  const say = (text) => {
    const last = messages[messages.length - 1];
    if (last?.role === 'user') last.content = `${last.content}\n\n${text}`;
    else messages.push({ role: 'user', content: text });
  };
  /** Commit-only rounds before a cut-short answer (MAX_COMMIT_ROUNDS). `carry`: text for the first message. → text for the next one. */
  async function commitBeforeEnd(carry = '') {
    if (!dirty || !hasGit) return carry;
    emit({ type: 'status', text: `Agent "${agent.name}": committing before its run ends` });
    for (let i = 0; i < MAX_COMMIT_ROUNDS && dirty; i++) {
      say(`${carry ? `${carry}\n\n` : ''}${COMMIT_BEFORE_END}`);
      carry = '';
      promptTokens = await model.countTokens(messages);
      const r = await streamRound();
      const calls = parseToolCalls(r.content, [], fmt).filter(tc => tc.name === 'source_git').slice(0, 1);
      route(rounds - 1, r, calls.length ? 'tools' : 'end', 'commit-before-end', [], calls);
      messages.push({ role: 'assistant', content: r.content });
      if (!calls.length) break;
      carry = (await runCalls(calls)).join('\n\n');
    }
    return carry;
  }
  // A STOP answer → the message the agent gets next, or null when it is not one to act on (no STOP,
  // or past the cap: then it stands as the answer). Asks the user only when attended.
  async function stopReply(content) {
    if (!asksToStop(content) || stopAsks >= MAX_STOP_ASKS) return null;
    stopAsks++;
    const questions = stopQuestions(content);
    const canAsk = agent.stopMode === 'attended' && typeof ask === 'function' && !!questions;
    emit({ type: 'questions', questions, asked: canAsk });
    let answers = null;
    if (canAsk) {
      try { answers = String((await ask(questions)) ?? '').trim() || null; } catch { answers = null; }
      if (signal?.aborted) { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
    }
    emit({ type: 'answers', answered: !!answers });
    return answers ? stopAnsweredNote(answers) : STOP_UNANSWERED;
  }
  let forcedPrompt = `You have used all your tool rounds. Write your answer now from what you have. Do NOT call any tools. ${CUT_SHORT_HONESTY}`;

  async function streamRound() {
    let content = '', reasoning = '', usage = null, finish = null;
    const round = rounds;
    const t0 = Date.now();
    let firstAt = null;
    emit({ type: 'round_start', round, promptTokens, limit, load: model.serverLoad?.() ?? null });
    for await (const chunk of model.stream(messages, { slotId, signal, thinking: agent.think })) {
      if (firstAt == null) { firstAt = Date.now(); emit({ type: 'first_token', round, waitMs: firstAt - t0 }); }
      const choice = chunk.choices?.[0];
      if (choice?.finish_reason) finish = choice.finish_reason;
      const delta = choice?.delta;
      if (delta?.reasoning_content) { reasoning += delta.reasoning_content; emit({ type: 'reasoning', text: delta.reasoning_content }); }
      if (delta?.content) content += delta.content;
      const t = chunk.timings || chunk.usage;
      if (t) {
        const p = t.prompt_n ?? t.prompt_tokens ?? 0;
        const c = t.predicted_n ?? t.completion_tokens ?? 0;
        usage = { prompt_tokens: p, completion_tokens: c, total_tokens: p + c };
        if (t.cache) usage.cache = t.cache;   // Claude prompt caching: { read, written }
        const speed = chunk.timings ? recordTimings(chunk.timings) : null;
        if (speed) usage.speed = speed;
      }
    }
    rounds++;
    if (usage) lastUsage = usage;
    lastFinish = finish;
    emit({
      type: 'round_end', round, ms: Date.now() - t0,
      completionTokens: usage?.completion_tokens ?? null,
      tokPerSec: usage?.speed?.gen ?? null, promptProcessed: usage?.speed?.promptN ?? null, promptCached: usage?.speed?.cacheN ?? null,
      ...(usage?.cache ? { apiPromptTokens: usage.prompt_tokens, cacheRead: usage.cache.read, cacheWritten: usage.cache.written } : {}),
      reasoningChars: reasoning.length, contentChars: content.length, finish,
    });
    return { content, reasoning, usage, finish };
  }

  const route = (round, result, edge, reason = null, fixes = [], calls = [], extra = {}) => void log({
    run: context.conversationId ?? null, loop: 'agent', step: agent.name, round, edge, reason,
    model, format: fmt, content: result.content, fixes,
    ctx: { prompt: promptTokens, limit, completion: result.usage?.completion_tokens ?? null, finish: result.finish ?? null, speed: result.usage?.speed ?? null,
      ...(result.usage?.cache ? { billed: { prompt: result.usage.prompt_tokens, cache: result.usage.cache } } : {}) },
    pred: evalPredicates({
      content: result.content, toolCallCount: calls.length,
      callSigs: calls.map(sigOf), sigCounts, maxRepeats: MAX_SAME_TOOL_REPEATS,
      toolUseCount: toolUses.length, round, maxRounds: agent.maxRounds,
    }),
    state: { toolUseCount: toolUses.length, round, maxRounds: agent.maxRounds, ...extra },
  });

  // A file the agent changed is new content: reads of it start counting again. Only a write that
  // succeeded counts; a change made by other means (a shell command, git) is not seen, so its reads
  // count as before. 2026-12-12 (mdcheck run 22): a docs Coder read src/help.js after each of its
  // edits, the third read hit the repeat limit, and its uncommitted work was dropped.
  function forgetReadsOfWrittenFiles(calls, uses) {
    calls.forEach((tc, i) => {
      const w = filesOf(tc.name, tc.arguments).writes;
      if (!w) return;
      try { const r = JSON.parse(uses[i]?.result); if (r?.error || r?.denied) return; } catch {}
      for (const [s, path] of Object.entries(readPath)) if (path === w) delete sigCounts[s];
    });
  }

  // A file's text the agent wrote out (the body of a write, in its own answer) or read back stays in
  // its history in full, and nothing else trims the agent's own messages. Once a later write or edit
  // of that file succeeds, those copies are out of date: each becomes one line saying where the file
  // is and to read it again. Only copies of at least STALE_COPY_MIN_CHARS; changing an earlier message
  // makes the server read the prompt again from there, once. 2026-12-12 (mdcheck run 22): a local test
  // Coder wrote a 24K-char test file (~7K tokens), then wrote it whole again, and reached the
  // wind-down at 34K of 43,776 tokens with the second version uncommitted.
  function shrinkStaleCopies(calls, uses, parts, assistantAt) {
    const ok = (i) => { try { const r = JSON.parse(uses[i]?.result); return !(r?.error || r?.denied); } catch { return true; } };
    const changed = new Set();
    calls.forEach((tc, i) => { const w = filesOf(tc.name, tc.arguments).writes; if (w && ok(i)) changed.add(w); });
    for (const c of copies) {
      if (c.done || !changed.has(c.path)) continue;
      const m = messages[c.msg];
      if (typeof m?.content !== 'string') continue;
      const note = c.kind === 'write'
        ? `[${c.path}: ${c.chars} chars written here; changed later in this run — the file on disk is current: read it again before relying on its text]`
        : `Tool "${c.name}" result: {"note":"${c.path}: ${c.chars} chars read here; the file changed later in this run — read it again before relying on its text"}`;
      const at = c.texts.find(t => m.content.includes(t));
      if (!at) continue;   // already trimmed or rewritten
      m.content = m.content.replace(at, () => note);
      c.done = true;
      emit({ type: 'shrunk', path: c.path, kind: c.kind, chars: c.chars });
    }
    // This round's copies, for a later change. The answer will be messages[assistantAt], its results the next.
    calls.forEach((tc, i) => {
      if (!ok(i)) return;
      const { reads, writes } = filesOf(tc.name, tc.arguments);
      if (writes) {
        const body = Object.values(tc.arguments || {}).filter(v => typeof v === 'string').sort((a, b) => b.length - a.length)[0] || '';
        if (body.length >= STALE_COPY_MIN_CHARS) {
          copies.push({ path: writes, msg: assistantAt, kind: 'write', name: tc.name, chars: body.length, texts: [JSON.stringify(body).slice(1, -1), body] });
        }
      }
      if (reads && !writes && parts[i]?.length >= STALE_COPY_MIN_CHARS) {
        copies.push({ path: reads, msg: assistantAt + 1, kind: 'read', name: tc.name, chars: parts[i].length, texts: [parts[i]] });
      }
    });
  }

  // Room, not staleness: past ROOM_TRIM_AT of the window, the oldest reads still whole (files the
  // agent has not changed since — changed ones are already cut) become one line each, keeping the
  // newest ROOM_KEEP_READS. Reading such a file again is not a repeat. Nothing is cut in a run that
  // fits. 2026-12-12 (mdcheck run 24): a local Coder carried 38K chars of files it read only for
  // reference (16K of another option's tests, 14K of a module it never touched) into the wind-down.
  function trimReadsForRoom() {
    const whole = copies.filter(c => c.kind === 'read' && !c.done);
    const cut = whole.slice(0, Math.max(0, whole.length - ROOM_KEEP_READS));
    let n = 0;
    for (const c of cut) {
      const m = messages[c.msg];
      const at = typeof m?.content === 'string' && c.texts.find(t => m.content.includes(t));
      if (!at) { c.done = true; continue; }
      m.content = m.content.replace(at, () => `Tool "${c.name}" result: {"note":"${c.path}: ${c.chars} chars read here, cut to make room — read it again if you need it"}`);
      c.done = true;
      n++;
      for (const [sig, path] of Object.entries(readPath)) if (path === c.path) delete sigCounts[sig];
      emit({ type: 'shrunk', path: c.path, kind: 'read', chars: c.chars, reason: 'room' });
    }
    return n > 0;
  }

  async function runCalls(calls) {
    const results = await Promise.all(calls.map(async (tc) => {
      const call = toolUses.length + calls.indexOf(tc);
      emit({ type: 'tool_start', call, name: tc.name, args: tc.arguments });
      const t0 = Date.now();
      const result = await execute(tc.name, tc.arguments, toolContext);
      emit({ type: 'tool_use', call, name: tc.name, args: tc.arguments, result, ms: Date.now() - t0 });
      return result;
    }));
    calls.forEach((tc, i) => noteChange(tc, results[i]));
    return calls.map((tc, i) => {
      toolUses.push({ name: tc.name, args: tc.arguments, result: results[i] });
      return agentToolResultText(tc.name, results[i]);
    });
  }

  // After a call: a write that worked makes the project dirty and makes running, testing or asking
  // git again new information (its repeat count starts over — before, "fix, test, fix, test" hit the
  // repeat limit on the third identical source_test); a commit that worked (or found nothing to
  // commit) makes it clean.
  // A team member's answer (the `agent` tool) is a change too: its work may have come into the
  // project, any file may differ, so running, testing, git AND reading again are new information.
  // 2026-12-15 (runb02): Lead ran `make test` after each of four parts plus a fix — five identical
  // source_test {} — and the fifth ended its run on the repeat limit at round 20 of 80, with the
  // HTTP part never started. A coordinator never writes itself, so the write reset never fired.
  // The project is not made dirty: what a member brings in arrives committed.
  function noteChange(tc, raw) {
    let r = raw;
    if (typeof raw === 'string') { try { r = JSON.parse(raw); } catch { r = {}; } }
    const failed = !!(r?.error || r?.denied);
    if (filesOf(tc.name, tc.arguments).writes && !failed) {
      dirty = true;
      for (const sig of Object.keys(sigCounts)) if (RERUN_AFTER_WRITE.has(sig.slice(0, sig.indexOf(':')))) delete sigCounts[sig];
    }
    if (tc.name === AGENT_TOOL && !failed) {
      for (const sig of Object.keys(sigCounts)) if (RERUN_AFTER_WRITE.has(sig.slice(0, sig.indexOf(':'))) || sig in readPath) delete sigCounts[sig];
    }
    const cmd = String(tc.arguments?.command ?? '');
    const isCommit = (tc.name === 'source_git' && /^\s*commit\b/.test(cmd)) || (tc.name === 'agent_source_run' && /\bgit\s+commit\b/.test(cmd));
    if (isCommit && !failed && ((r?.exitCode ?? 0) === 0 || /nothing to commit/.test(String(r?.stdout ?? '')))) dirty = false;
  }

  try {
    if (!hasTools) {
      for (let round = 0; ; round++) {
        promptTokens = await model.countTokens(messages);
        const result = await streamRound();
        const reply = await stopReply(result.content);
        if (reply) {
          route(round, result, 'ask', 'stop-questions');
          messages.push({ role: 'assistant', content: result.content });
          messages.push({ role: 'user', content: reply });
          continue;
        }
        route(round, result, 'end', 'no-tools');
        finalContent = result.content;
        ended = 'no-tools';
        break;
      }
    } else {
      for (let round = 0; round < agent.maxRounds; round++) {
        promptTokens = await model.countTokens(messages);
        if (!windDown && promptTokens > limit * ROOM_TRIM_AT && trimReadsForRoom()) {
          promptTokens = await model.countTokens(messages);
        }
        if (!windDown && promptTokens > limit * CTX_WIND_DOWN) {
          windDown = true;
          const fit = await fitToolResultsToContext(messages, { count: (m) => model.countTokens(m), target: limit * 0.9, trimOld: trimOldToolResults });
          promptTokens = fit.promptTokens;
          emit({ type: 'status', text: `⚠ Agent "${agent.name}": context nearly full — answering with what it has` });
          const carry = await commitBeforeEnd();
          const last = `CONTEXT LIMIT REACHED (${promptTokens} of ${limit} tokens). This is your LAST round — older tool results were trimmed. Write your answer NOW from what you have. Do NOT call any tools. Say plainly what you could not find. ${CUT_SHORT_HONESTY}`;
          if (carry) say(`${carry}\n\n${last}`);
          else messages.push({ role: 'user', content: last });
        }

        const result = await streamRound();
        const fixes = [];
        const calls = parseToolCalls(result.content, fixes, fmt);
        fixes.push(...detectArgFixes(calls));

        if (windDown) { route(round, result, 'end', 'ctx-budget', fixes, calls); finalContent = result.content; ended = 'ctx-budget'; break; }

        if (calls.length) {
          // Count what will run: identical calls in one answer run once (capToolCalls collapses
          // them) and calls past the parallel cap do not run, so neither counts as a repeat.
          // 2026-12-11: a Claude Coder wrote each of five reads twice (<invoke> and JSON) in one
          // answer; all ten counted, its one later read of src/cli.js made four and the tool was
          // switched off in round 1 with nothing written.
          const { kept, dropped } = capToolCalls(calls, MAX_PARALLEL_TOOLS);
          for (const tc of kept) {
            const s = sigOf(tc);
            sigCounts[s] = (sigCounts[s] || 0) + 1;
            const r = filesOf(tc.name, tc.arguments).reads;
            if (r) readPath[s] = r;
          }
          const over = kept.filter(tc => sigCounts[sigOf(tc)] > MAX_SAME_TOOL_REPEATS);
          if (over.length) {
            // Which call repeated goes in the routes log (2026-12-13: two Coders hit the limit and
            // the log could not say on what).
            route(round, result, 'force', 'repeat-limit', fixes, calls, { repeated: sigOf(over[0]).slice(0, 300) });
            const rest = kept.filter(tc => sigCounts[sigOf(tc)] <= MAX_SAME_TOOL_REPEATS);
            const parts = rest.length ? await runCalls(rest) : [];
            messages.push({ role: 'assistant', content: result.content });
            const disabled = `${parts.length ? parts.join('\n\n') + '\n\n' : ''}Tool "${over[0].name}" was called ${sigCounts[sigOf(over[0])]} times with identical arguments and is now DISABLED.`;
            const carry = await commitBeforeEnd(disabled);
            say(`${carry ? `${carry}\n\n` : ''}Write your answer NOW from the results you have. Do NOT call any tools.`);
            const forced = await streamRound();
            finalContent = forced.content;
            ended = 'repeat-limit';
            break;
          }
          route(round, result, 'tools', null, fixes, calls);
          repairRounds = 0;
          const parts = await runCalls(kept);
          const uses = toolUses.slice(-kept.length);
          forgetReadsOfWrittenFiles(kept, uses);
          shrinkStaleCopies(kept, uses, parts, messages.length);
          messages.push({ role: 'assistant', content: result.content });
          const left = agent.maxRounds - round - 1;
          messages.push({ role: 'user', content: parts.join('\n\n') + droppedCallsNote(dropped, MAX_PARALLEL_TOOLS) + `\n\nRounds left: ${left}. ${toolReminder(fmt)}` });
          continue;
        }

        const hasTag = /<tool_call|<invoke[\s>]|<function\s*=/i.test(result.content);
        const bareJson = !hasTag && /\{"name"\s*:\s*"/.test(result.content);
        if ((hasTag || bareJson) && ++repairRounds > MAX_REPAIR_ROUNDS) {
          route(round, result, 'end', 'repair-limit', fixes, calls);
          messages.push({ role: 'assistant', content: result.content });
          forcedPrompt = `Your last ${repairRounds} tool calls could not be read and never ran. Do NOT call any tools. Answer now from what you have, and say plainly which lookups did not happen.`;
          ended = 'repair-limit';
          break;
        }
        if (hasTag || bareJson) {
          // Cut off by the per-answer limit: the call was too long, not written wrong. Say so, and
          // keep only the start of it (the rest never ran and would fill the window).
          const cut = result.finish === 'length';
          route(round, result, 'repair', cut ? 'truncated-call' : bareJson ? 'bare-json' : 'malformed-tag', fixes, calls);
          messages.push({ role: 'assistant', content: cut ? truncatedCallStub(result.content) : result.content });
          messages.push({ role: 'user', content: cut
            ? truncatedCallMessage({ tokens: result.usage?.completion_tokens, tools: agent.tools })
            : repairMessage(fmt, bareJson ? 'bare-json' : 'malformed-tag', result.content) });
          continue;
        }
        // An answer with nothing in it: one nudge to do the task, then it counts as no answer
        // (an After agent that may add nothing is left alone).
        if (saysNothing(result.content) && !emptyAnswerOk) {
          if (!emptyNudged && round + 1 < agent.maxRounds) {
            emptyNudged = true;
            route(round, result, 'repair', 'empty-answer', fixes, calls);
            messages.push({ role: 'assistant', content: result.content || '...' });
            messages.push({ role: 'user', content: EMPTY_ANSWER_NUDGE });
            continue;
          }
          route(round, result, 'end', null, fixes, calls);
          ended = 'answer';
          break;   // finalContent stays empty: "The agent returned no answer."
        }
        // STOP with questions: the agent waits for the answers (or for "decide yourself") and goes on.
        // Its last round has no room to go on in, so there a STOP stands as the answer.
        const reply = round + 1 < agent.maxRounds ? await stopReply(result.content) : null;
        if (reply) {
          route(round, result, 'ask', 'stop-questions', fixes, calls);
          messages.push({ role: 'assistant', content: result.content });
          messages.push({ role: 'user', content: `${reply}\n\nRounds left: ${agent.maxRounds - round - 1}.` });
          continue;
        }
        route(round, result, 'end', null, fixes, calls);
        finalContent = result.content;
        ended = 'answer';
        break;
      }

      if (!finalContent && ended !== 'repeat-limit' && ended !== 'answer') {
        ended = ended || 'rounds';
        const carry = await commitBeforeEnd();
        if (carry) say(`${carry}\n\n${forcedPrompt}`);
        else messages.push({ role: 'user', content: forcedPrompt });
        promptTokens = await model.countTokens(messages);
        const forced = await streamRound();
        finalContent = forced.content;
      }
    }
  } catch (err) {
    if (err?.name === 'AbortError') {
      return { text: '', truncated: false, toolUses, rounds, ended: 'aborted', usage: lastUsage, promptTokens, contextLimit: limit, missing, error: 'Stopped before the agent answered.' };
    }
    return { text: '', truncated: false, toolUses, rounds, ended: 'error', usage: lastUsage, promptTokens, contextLimit: limit, missing, error: err?.message || String(err) };
  }

  let { text, truncated } = finishAgentText(saysNothing(finalContent) ? '' : finalContent, agent.resultChars);
  if (text && lastFinish === 'length') {
    text += model.hitCompletionCap(lastUsage)
      ? `\n\n⚠ The agent's answer was cut off at its per-answer limit (${model.maxCompletionTokensSetting}).`
      : `\n\n⚠ The agent's answer was cut off at the context limit (${promptTokens} of ${limit} tokens).`;
  }
  // finish: the last round's finish reason as the client reports it ('stop', 'length',
  // 'content_filter' for a refusal) — the Tester gives no verdict when its model refused (2026-12-20).
  const result = { text, truncated, toolUses, rounds, ended, finish: lastFinish, usage: lastUsage, promptTokens, contextLimit: limit, missing };
  if (!text && !(emptyAnswerOk && (ended === 'answer' || ended === 'no-tools'))) {
    result.error = lastFinish === 'length'
      ? `The agent ran out of room (${promptTokens} of ${limit} tokens) before writing an answer.`
      : lastFinish === 'content_filter'
        ? 'The model refused to go on (its safety filter stopped the answer).'
        : 'The agent returned no answer.';
  }
  return result;
}

function sigOf(tc) { return tc.name + ':' + JSON.stringify(tc.arguments || {}); }
