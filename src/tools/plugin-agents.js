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
import { startRun, recordEvent, finishRun } from '../services/agentRuns.js';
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
  const {
    find = (name) => findAgent(name, env()),
    list = () => listAgents(env()),
    run = runAgent,
    watch = watchTurnCancel,
    track = { startRun, recordEvent, finishRun },
    // main = the chat's model this turn — for a team member too, not its coordinator's model.
    resolveModel = (def, ctx) => (def.target ? clientFor(def.target) : ctx.chatModel || ctx.model || clientFor()),
    models = () => env().models,
    workspaces = { prepare: prepareWorkspace, resume: continueWorkspace },
  } = deps;
  // Called from inside an agent: only a coordinator may, and only its own team.
  const team = context.team || null;
  if ((context.agent || context.allowedTools) && !team) return { error: 'An agent cannot call another agent.' };
  // The agent's name under another key: in the JSON call format the tool's own "name" sits right
  // above it, and small models drop the inner one (seen 2026-12-10, Qwen4-35B-A3B IQ2_XXS as a
  // coordinator: three calls with "task" only). Keys that can only mean the agent are accepted.
  const name = String(args.name ?? args.agent ?? args.member ?? args.to ?? '').trim();
  const task = String(args.task ?? '').trim();
  const offeredNames = () => (team ? team.names : list().filter(a => !unavailableReason(a)).map(a => a.name));
  const who = team ? 'Your team' : 'Available';
  if (!name) {
    const first = offeredNames()[0] || 'Name';
    return { error: `The call has no "name": say which agent. ${who}: ${offeredNames().join(', ') || 'none'}. Write it like this: ${exampleCall(first, context.model)}` };
  }
  if (!task) return { error: 'Write the task for the agent: it sees nothing but "task".' };

  const agent = find(name);
  if (team && (!agent || !team.ids.has(agent.id))) return { error: `"${name}" is not in your team. ${who}: ${offeredNames().join(', ') || 'none'}.` };
  if (!agent) return { error: `There is no agent called "${name}". ${who}: ${offeredNames().join(', ') || 'none'}.` };
  const why = team ? cannotRunReason(agent) : unavailableReason(agent);
  if (why) return { error: `Agent "${agent.name}" cannot run now: ${why}` };
  if (team && team.used >= team.maxCalls) {
    return { error: `You have used all ${team.maxCalls} team calls of this run. Write your answer now from what the team has reported.` };
  }
  if (team) team.used++;   // counted before the run, so calls made in one round count too

  const def = runnableAgent(agent);
  // A coordinator's run: its team resolved now (only members that can run), and the budget.
  const resolved = agent.members?.length ? resolveTeam(agent, list(), models()) : null;
  def.team = resolved ? { lines: resolved.lines, maxCalls: resolved.maxCalls, workspaces: resolved.workspaces } : null;
  const ownTeam = resolved ? { ids: resolved.ids, names: resolved.names, maxCalls: resolved.maxCalls, used: 0 } : undefined;
  // Approvals go to the user's own confirmFn, labelled with the whole path: Agent "Lead › Coder".
  const path = [...(context.agentPath || []), agent.name];
  const tag = `Agent "${path.join(' › ')}"`;
  const ask = context.rootConfirmFn || context.confirmFn;
  const confirmFn = typeof ask === 'function'
    ? (command, options) => {
        const opts = options?.edit?.intro ? { ...options, edit: { ...options.edit, intro: `${tag}: ${options.edit.intro}` } } : options;
        return ask(`${tag} asks: ${command}`, opts);
      }
    : undefined;
  // A workspace of its own for this run (src/workspaces/), made before it starts from its project
  // folder — else the caller's, else SOURCE_DIR. No workspace (setting on, none possible): it works
  // in that folder, and its runs take turns there.
  let workspace = null;
  let workspaceNote = null;
  let queueKey = null;
  const again = String(args.workspace ?? '').trim();
  if (again || (agent.workspace && agent.workspace !== WORKSPACE_OFF)) {
    const from = def.project || context.projectDir || config.sourceDir || '';
    const got = again ? await workspaces.resume(agent, from, again) : await workspaces.prepare(agent, from);
    if (got.error) { if (team) team.used--; return { error: got.error }; }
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
  const model = resolveModel(def, context);   // main = the model answering this turn
  const record = track.startRun({ conversationId: context.conversationId ?? null, agent: agent.name, model, task, parentRunId: team ? context.runId ?? null : null,
    workspace: workspace ? { provider: workspace.provider, name: workspace.name, path: workspace.path, label: workspace.label } : null });
  const turn = watch(context.conversationId);
  let out;
  try {
    const go = () => run(def, task, {
      // The caller's context, minus whatever belongs to the caller as an agent: the member gets
      // its own path and run id, and a team only if it leads one (never, for a member).
      context: { ...context, confirmFn, rootConfirmFn: ask, agentPath: path, runId: record?.id ?? null, team: ownTeam, agent: undefined, allowedTools: undefined, chatModel: context.chatModel || context.model },
      model,
      signal: turn.signal,
      onEvent: (e) => track.recordEvent(record, e),
    });
    if (workspace) inUse.add(workspace.path);
    try { out = await (queueKey ? oneAtATime(queueKey, go) : go()); }
    finally { if (workspace) inUse.delete(workspace.path); }
  } catch (err) {
    out = { text: '', toolUses: [], rounds: 0, ended: 'error', error: err?.message || String(err) };
  } finally {
    turn.done();
  }
  await track.finishRun(record, out);
  const runId = record?.id ?? null;

  const steps = stepLines(out.toolUses || []);
  const failed = (out.toolUses || []).filter(tu => { try { return !!JSON.parse(tu.result)?.error; } catch { return false; } }).length;
  const where = workspace ? ` · ${workspace.continued ? 'continued in ' : ''}workspace \`${workspace.name}\` (${workspace.label})` : '';
  const head = `**${tag}**${runId ? ` (run \`${runId}\`)` : ''}${where} · ${out.rounds} round${out.rounds === 1 ? '' : 's'} · ${out.toolUses.length} tool call${out.toolUses.length === 1 ? '' : 's'}${failed ? ` (${failed} failed)` : ''}`;
  const result = {
    agent: agent.name,
    runId,
    answer: out.text,
    rounds: out.rounds,
    toolCalls: out.toolUses.length,
    ended: out.ended,
    _markdown: steps.length ? `${head}\n\n${steps.join('\n')}` : head,
  };
  if (workspace) result.workspace = { name: workspace.name, provider: workspace.provider, path: workspace.path, label: workspace.label, note: `${workspace.note} Its committed work is on ${workspace.label}; bring it into the project with the workspace tool (integrate) or by hand. To send it back to this work before that, call it again with "workspace": "${workspace.name}".` };
  if (workspaceNote) result.workspaceNote = workspaceNote;
  if (failed) result.failedCalls = failed;
  if (out.truncated) result.truncated = true;
  if (out.missing?.length) result.toolsUnavailable = out.missing;
  if (out.error) {
    if (!out.text) return { error: `${tag}: ${out.error}`, agent: agent.name, runId, rounds: out.rounds, toolCalls: out.toolUses.length, _markdown: result._markdown };
    result.note = out.error;
  }
  return result;
}
