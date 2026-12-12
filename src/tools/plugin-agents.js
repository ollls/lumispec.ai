/**
 * Agents, step 5 (AGENTS.MD): the `agent` tool and the `## Agents` block of the chat's prompt.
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
 * - Stop: watchTurnCancel() — the turn's connection closing ends the agent's run too.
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
  listAgents, findAgent, runnableAgent, ensureBuiltinAgents, unavailableReason, cannotRunReason, inTeam, modelOptions, MAIN_MODEL,
} from '../services/agents.js';
import { runAgent, MAX_TEAM_CALLS } from '../services/agentLoop.js';
import { stagesOf, resolveStages, stagesCallerNote } from '../services/agentStages.js';
import { startRun, recordEvent, finishRun, newRunId } from '../services/agentRuns.js';
import { clientFor } from '../services/models/index.js';
import { toolCatalog, watchTurnCancel } from './index.js';
import config from '../config.js';
import { resolveProvider, listWorkspaces, findWorkspace, WORKSPACE_OFF } from '../workspaces/index.js';
import { enabledProviderIds } from './plugin-workspaces.js';

/**
 * A workspace of its own for one run of `agent`, made from `folder` by the provider its setting
 * resolves to among those switched on. → { workspace } or { reason } (no workspace: why).
 */
export async function prepareWorkspace(agent, folder, { enabled = enabledProviderIds, resolve = resolveProvider } = {}) {
  const { provider, reason } = await resolve(agent.workspace, folder, { enabled: await enabled() });
  if (!provider) return { reason };
  const w = await provider.prepare({ folder, agentId: agent.id });
  return w.error ? { reason: w.error } : { workspace: w };
}

/**
 * Continue in a workspace an earlier run of `agent` worked in (the `agent` tool's "workspace"):
 * one of its own, still there, and not being worked in right now. → { workspace } or { error }.
 */
export async function continueWorkspace(agent, folder, spec, { enabled = enabledProviderIds, list = listWorkspaces, busy = (p) => inUse.has(p) } = {}) {
  if (!agent.workspace || agent.workspace === WORKSPACE_OFF) return { error: `"${agent.name}" does not work in workspaces (its "Each run" setting is off): call it without "workspace".` };
  const own = (await list(folder, { enabled: await enabled() })).filter(w => new RegExp(`^${agent.id}-\\d+$`).test(w.name));
  const pick = findWorkspace(own, spec);
  if (pick.error) return { error: `${pick.error} ${agent.name}'s workspaces: ${own.map(w => w.name).join(', ') || 'none'}. The project itself is not a workspace: name the one that part was built in, or leave "workspace" out for a fresh one.` };
  const w = pick.workspace;
  if (w.missing) return { error: `The folder of workspace "${w.name}" (${w.path}) is gone.` };
  if (busy(w.path)) return { error: `Workspace "${w.name}" is being worked in by another run right now: wait for its answer, then call again.` };
  return { workspace: { ...w, continued: true, note: `Continued in workspace ${w.name} (${w.path}, ${w.label}): the earlier run's work is there, committed or not.` } };
}

// Workspace folders a run is working in now: a second run cannot continue in one of them.
const inUse = new Set();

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
  if (a.project) bits.push(`works in ${a.project}`);
  if (a.workspace && a.workspace !== 'off') bits.push('each run in a workspace of its own');
  const note = stagesCallerNote(resolveStages(a, all));   // what runs before and after it, when it is told
  if (note) bits.push(note);
  const desc = a.description.replace(/[.\s]+$/, '');
  const when = a.useWhen ? ` Use when: ${a.useWhen}.` : '';
  const not = a.notFor ? ` Not for: ${a.notFor}.` : '';
  return `- ${a.name} — ${desc}.${when}${not} (${bits.join('; ')})`;
}

/**
 * A coordinator's team for one run: the members that can run now (ids from checkTeams(), or the
 * team list resolved against `all` when the agent is unsaved), their lines, and the call budget.
 * → null for an agent with no team. Pure.
 */
export function resolveTeam(agent, all = [], models = [], maxCalls = MAX_TEAM_CALLS) {
  const ids = agent.members || all.filter(m => m.id !== agent.id && inTeam(agent.team, m) && !cannotRunReason(m)).map(m => m.id);
  if (!agent.team?.length || !ids.length) return null;
  const members = all.filter(m => ids.includes(m.id));
  return {
    lines: members.map(m => agentLine(m, models, all)).join('\n'),
    ids: new Set(members.map(m => m.id)),
    names: members.map(m => m.name),
    maxCalls,
    workspaces: members.some(m => m.workspace && m.workspace !== 'off'),   // the team rules then explain "workspace"
  };
}

/** The `## Agents` block: one line per agent the chat may call now. Pure over the list. */
export function agentsSection(agents, models = []) {
  const offered = agents.filter(a => !unavailableReason(a));
  if (!offered.length) return '';
  const lines = offered.map(a => agentLine(a, models, agents));
  // Only while a coordinator is offered, so the block is unchanged otherwise. 2026-12-11: the chat
  // briefed Lead Claude "Do not merge to the main project yourself — I will integrate", Lead obeyed,
  // and the chat could not reach the workspaces (they were in the agent's project), so the built
  // and tested work was left unmerged.
  const coordinatorRule = offered.some(a => a.members?.length)
    ? '\n- An agent with a team (a coordinator) finishes the whole job itself, including bringing its team\'s work into the project and releasing the workspaces when the user asks for that. Pass the user\'s request on as asked; never tell it to leave integrating, merging or releasing to you.'
    : '';
  return `## Agents
Agents are assistants you can hand one task to with the "agent" tool: {"name": "<agent>", "task": "<the task>"}.
- Call one only when the task fits its description; answer simple questions yourself.
- The agent sees ONLY the task you write — not this conversation, not the user's files or earlier results. Put everything it needs into "task": the question, names, figures, constraints, and what to return.
- Its answer comes back as the tool result. Check it like any tool result before you rely on it, and say that the agent did the work.
- Several agents may run in one round when their tasks are independent.${coordinatorRule}
${lines.join('\n')}`;
}

export default {
  group: 'agents',
  label: 'Agents',
  description: 'Lets the assistant hand a task to one of your agents — each with its own prompt, tools and model — and use its answer.',
  defaults: { enabled: false },

  cardStatus() {
    const agents = listAgents(env()).filter(a => !a.app);   // app agents are never the chat's
    if (!agents.length) return { ok: false, text: 'No agents yet. Create one in the Agents panel (the agents icon after the Llama Dashboard icon in the top bar).' };
    const off = agents.filter(a => unavailableReason(a));
    const n = agents.length - off.length;
    const text = `${n} of ${agents.length} agent${agents.length === 1 ? '' : 's'} offered to the chat`
      + (off.length ? ` · not offered: ${off.map(a => `${a.name} (${unavailableReason(a)})`).join('; ')}` : '');
    return { ok: off.every(a => !a.enabled), text };
  },

  promptTail: () => {
    const e = env();
    // The built-in Lead and Coder are always in the registry (written when missing; sync, cheap).
    let all;
    try { all = ensureBuiltinAgents(e); } catch (err) { console.warn('[agents]', err.message); all = listAgents(e); }
    return agentsSection(all, e.models);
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
  const task = String(args.task ?? '').trim();
  const offeredNames = () => (team ? team.names : d.list().filter(a => !unavailableReason(a)).map(a => a.name));
  const who = team ? 'Your team' : 'Available';
  if (!name) {
    const first = offeredNames()[0] || 'Name';
    return { error: `The call has no "name": say which agent. ${who}: ${offeredNames().join(', ') || 'none'}. Write it like this: ${exampleCall(first, context.model)}` };
  }
  if (!task) return { error: 'Write the task for the agent: it sees nothing but "task".' };

  const agent = d.find(name);
  if (team && (!agent || !team.ids.has(agent.id))) return { error: `"${name}" is not in your team. ${who}: ${offeredNames().join(', ') || 'none'}.` };
  if (!agent) return { error: `There is no agent called "${name}". ${who}: ${offeredNames().join(', ') || 'none'}.` };
  const why = team ? cannotRunReason(agent) : unavailableReason(agent);
  if (why) return { error: `Agent "${agent.name}" cannot run now: ${why}` };
  if (team && team.used >= team.maxCalls) {
    return { error: `You have used all ${team.maxCalls} team calls of this run. Write your answer now from what the team has reported.` };
  }
  if (team) team.used++;   // counted before the run, so calls made in one round count too

  const out = await runStaged(agent, task, context, d, {
    parentRunId: team ? context.runId ?? null : null,
    path: [...(context.agentPath || []), agent.name],
    label: [context.agentLabel || (context.agentPath || []).join(' › '), agent.name].filter(Boolean).join(' › '),
    again: String(args.workspace ?? '').trim(),
  });
  if (out.refused && team) team.used--;   // a refused workspace call is not counted
  delete out.refused;
  return out;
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
    workspaces: { prepare: prepareWorkspace, resume: continueWorkspace },
    ...deps,
  };
}

/** How deep Before / After may nest. Loops are refused at save; this only guards a file edited mid-run. */
const MAX_STAGE_DEPTH = 6;

/**
 * One call of `agent` with its Before and After (AGENTS.MD, "Design 2026-12-11: Before and
 * After"): B on the task as written → the agent on the task (followed by B's answer, or B's answer
 * alone with Replace) → A on the same task (and the agent's answer, with Replace). The runner knows
 * no roles: it runs what the fields name and passes text along. What stops what:
 * - B fails or answers nothing → neither the agent nor A runs; the caller gets "‹B› did not finish".
 * - the agent fails → A does not run; the caller gets the agent's error.
 * - A fails or (Replace on) answers nothing → the caller gets the agent's answer and A's failure.
 * - A answers nothing, Replace off → accepted, nothing appended.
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
  const runId = B ? (d.track.newRunId?.() ?? null) : null;
  const stageCtx = (folder, testCommand) => ({ ...context, projectDir: folder || context.projectDir, testCommand: testCommand || context.testCommand, stageDepth: depth + 1 });
  const parts = [];

  let xTask = task;
  if (B) {
    const rB = await runStagePart(B, task, stageCtx(def.project || context.projectDir, def.testCommand), d, { stage: 'before', stageOf: agent.name, parentRunId: runId, path, label });
    parts.push(rB._markdown);
    const failure = rB.error ? `${B.name} did not finish: ${rB.error.replace(/^Agent "[^"]*": /, '')}` : !String(rB.answer || '').trim() ? `${B.name} did not finish: it returned nothing.` : null;
    if (failure) {
      const record = d.track.startRun({ id: runId, conversationId: context.conversationId ?? null, agent: agent.name, model: d.resolveModel(def, context), task, parentRunId: opts.parentRunId ?? null, stage: opts.stage ?? null, stageOf: opts.stageOf ?? null });
      await d.track.finishRun(record, { text: '', toolUses: [], rounds: 0, ended: 'error', error: `Did not run: ${failure}` });
      return { error: `${tag}: ${failure} ${agent.name} did not run.`, agent: agent.name, runId: record?.id ?? null, before: { agent: B.name, runId: rB.runId ?? null }, _markdown: parts.join('\n\n') };
    }
    xTask = agent.beforeReplaces ? rB.answer : `${task}\n\nFrom ${B.name}:\n${rB.answer}`;
  }

  const x = await runSingle(agent, xTask, context, d, { ...opts, def, runId });
  if (x.refused) return x;
  const result = x.result;
  if (B) result._markdown = [...parts, result._markdown].join('\n\n');
  if (!A || result.error) return result;

  // After: where the agent worked (its workspace, if it had one), unless it has a folder of its own.
  const aTask = agent.afterReplaces ? `${xTask}\n\n${agent.name}'s answer:\n${result.answer}` : xTask;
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
  if (aFailed) result.after = { agent: A.name, runId: rA.runId ?? null, error: aFailed };
  else if (String(rA.answer || '').trim()) result.after = { agent: A.name, runId: rA.runId ?? null, answer: rA.answer, ...(rA.after ? { after: rA.after } : {}), ...(rA.replaced ? { replaced: rA.replaced } : {}) };
  return result;
}

/** A Before or After run: an ordinary call of that agent (with its own Before and After), checked first. */
async function runStagePart(S, task, context, d, { stage, stageOf, parentRunId, path, label, emptyAnswerOk = false }) {
  const sLabel = `${label} → ${S.name}`;
  const why = cannotRunReason(S);
  if (why) return { error: `Agent "${sLabel}" cannot run now: ${why}`, _markdown: `**Agent "${sLabel}"** · ${stage} · cannot run now: ${why}` };
  return runStaged(S, task, context, d, { stage, stageOf, parentRunId, path: [...path, S.name], label: sLabel, again: '', emptyAnswerOk });
}

/**
 * One run of one agent: its workspace, its run record, the loop, the result. `opts.runId` = an id
 * reserved earlier (its Before points at it). → { result, folder, testCommand } or { refused, error }.
 */
async function runSingle(agent, task, context, d, opts) {
  const { path, label, again = '', stage = null, stageOf = null, emptyAnswerOk = false } = opts;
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
  // A workspace of its own for this run (src/workspaces/), made before it starts from its project
  // folder — else the caller's, else SOURCE_DIR. No workspace (setting on, none possible): it works
  // in that folder, and its runs take turns there.
  let workspace = null;
  let workspaceNote = null;
  let queueKey = null;
  if (again || (agent.workspace && agent.workspace !== WORKSPACE_OFF)) {
    const from = def.project || context.projectDir || config.sourceDir || '';
    const got = again ? await d.workspaces.resume(agent, from, again) : await d.workspaces.prepare(agent, from);
    if (got.error) return { refused: true, error: got.error };
    if (got.workspace) {
      workspace = got.workspace;
      if (!def.project) def.testCommand = def.testCommand || context.testCommand || '';
      def.project = workspace.path;
      def.workspace = { label: workspace.label, from, provider: workspace.provider, name: workspace.name, continued: !!workspace.continued };
    } else {
      workspaceNote = `No workspace of its own: ${got.reason}. It worked in ${from || 'the project folder'}, one run at a time.`;
      queueKey = `${agent.id}\0${from}`;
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
      ...(emptyAnswerOk ? { emptyAnswerOk: true } : {}),
    });
    if (workspace) inUse.add(workspace.path);
    try { out = await (queueKey ? oneAtATime(queueKey, go) : go()); }
    finally { if (workspace) inUse.delete(workspace.path); }
  } catch (err) {
    out = { text: '', toolUses: [], rounds: 0, ended: 'error', error: err?.message || String(err) };
  } finally {
    turn.done();
  }
  await d.track.finishRun(record, out);
  const runId = record?.id ?? null;
  const toolUses = out.toolUses || [];

  const steps = stepLines(toolUses);
  const failed = toolUses.filter(tu => { try { return !!JSON.parse(tu.result)?.error; } catch { return false; } }).length;
  const where = workspace ? ` · ${workspace.continued ? 'continued in ' : ''}workspace \`${workspace.name}\` (${workspace.label})` : '';
  const head = `**${tag}**${stage ? ` · ${stage}` : ''}${runId ? ` (run \`${runId}\`)` : ''}${where} · ${out.rounds} round${out.rounds === 1 ? '' : 's'} · ${toolUses.length} tool call${toolUses.length === 1 ? '' : 's'}${failed ? ` (${failed} failed)` : ''}${!out.text && !out.error ? ' · nothing to add' : ''}`;
  const result = {
    agent: agent.name,
    runId,
    answer: out.text,
    rounds: out.rounds,
    toolCalls: toolUses.length,
    ended: out.ended,
    _markdown: steps.length ? `${head}\n\n${steps.join('\n')}` : head,
  };
  if (workspace) result.workspace = { name: workspace.name, provider: workspace.provider, path: workspace.path, label: workspace.label, note: `${workspace.note} Its committed work is on ${workspace.label}; bring it into the project with the workspace tool (integrate) or by hand. To send it back to this work before that, call it again with "workspace": "${workspace.name}".` };
  if (workspaceNote) result.workspaceNote = workspaceNote;
  if (failed) result.failedCalls = failed;
  if (out.truncated) result.truncated = true;
  if (out.missing?.length) result.toolsUnavailable = out.missing;
  const done = { folder: def.project || context.projectDir || '', testCommand: def.testCommand || context.testCommand || '' };
  if (out.error) {
    if (!out.text) return { ...done, result: { error: `${tag}: ${out.error}`, agent: agent.name, runId, rounds: out.rounds, toolCalls: toolUses.length, _markdown: result._markdown } };
    result.note = out.error;
  }
  return { ...done, result };
}
