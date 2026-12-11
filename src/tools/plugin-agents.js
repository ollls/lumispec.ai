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
 * - No nesting: refused when called from inside an agent (the allow-list also never holds it).
 * - What the chat's model reads: the answer and a short list of the agent's steps (`_markdown`,
 *   also shown under "Used agent"); the agent's full tool results stay out of the chat's context.
 * - Observable (step 5b): every call is a run in services/agentRuns.js — live on
 *   GET /api/agents/events (drawn in the chat bubble by public/js/agent-runs.js), kept in
 *   logs/agent-runs_*.jsonl; the result carries its `runId`. The chat loop is not changed.
 */
import {
  listAgents, findAgent, runnableAgent, unavailableReason, modelOptions, MAIN_MODEL,
} from '../services/agents.js';
import { runAgent } from '../services/agentLoop.js';
import { startRun, recordEvent, finishRun } from '../services/agentRuns.js';
import { clientFor } from '../services/models/index.js';
import { toolCatalog, watchTurnCancel } from './index.js';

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

/** The `## Agents` block: one line per agent the chat may call now. Pure over the list. */
export function agentsSection(agents, models = []) {
  const offered = agents.filter(a => !unavailableReason(a));
  if (!offered.length) return '';
  const label = (id) => models.find(m => m.id === id)?.label || id;
  const lines = offered.map(a => {
    const bits = [a.tools.length ? `tools: ${a.tools.join(', ')}` : 'no tools'];
    if (a.model !== MAIN_MODEL) bits.push(`runs on ${label(a.model)}`);
    const desc = a.description.replace(/[.\s]+$/, '');
    const when = a.useWhen ? ` Use when: ${a.useWhen}.` : '';
    const not = a.notFor ? ` Not for: ${a.notFor}.` : '';
    return `- ${a.name} — ${desc}.${when}${not} (${bits.join('; ')})`;
  });
  return `## Agents
Agents are assistants you can hand one task to with the "agent" tool: {"name": "<agent>", "task": "<the task>"}.
- Call one only when the task fits its description; answer simple questions yourself.
- The agent sees ONLY the task you write — not this conversation, not the user's files or earlier results. Put everything it needs into "task": the question, names, figures, constraints, and what to return.
- Its answer comes back as the tool result. Check it like any tool result before you rely on it, and say that the agent did the work.
- Several agents may run in one round when their tasks are independent.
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
    return agentsSection(listAgents(e), e.models);
  },

  tools: {
    agent: {
      description: 'Hand one task to one of the agents listed under "## Agents" and get its answer back. The agent sees only "task" — write everything it needs into it.',
      parameters: { name: 'string', task: 'string' },
      execute: async (args = {}, context = {}) => runAgentTool(args, context),
    },
  },
};

/** The tool body, with its dependencies injectable for the tests. */
export async function runAgentTool(args, context = {}, deps = {}) {
  const {
    find = (name) => findAgent(name, env()),
    list = () => listAgents(env()),
    run = runAgent,
    watch = watchTurnCancel,
    track = { startRun, recordEvent, finishRun },
    resolveModel = (def, ctx) => (def.target ? clientFor(def.target) : ctx.model || clientFor()),
  } = deps;
  if (context.agent || context.allowedTools) return { error: 'An agent cannot call another agent.' };
  const name = String(args.name ?? '').trim();
  const task = String(args.task ?? '').trim();
  const offeredNames = () => list().filter(a => !unavailableReason(a)).map(a => a.name);
  if (!name) return { error: `Name the agent. Available: ${offeredNames().join(', ') || 'none'}.` };
  if (!task) return { error: 'Write the task for the agent: it sees nothing but "task".' };

  const agent = find(name);
  if (!agent) return { error: `There is no agent called "${name}". Available: ${offeredNames().join(', ') || 'none'}.` };
  const why = unavailableReason(agent);
  if (why) return { error: `Agent "${agent.name}" cannot run now: ${why}` };

  const def = runnableAgent(agent);
  const tag = `Agent "${agent.name}"`;
  const confirmFn = typeof context.confirmFn === 'function'
    ? (command, options) => {
        const opts = options?.edit?.intro ? { ...options, edit: { ...options.edit, intro: `${tag}: ${options.edit.intro}` } } : options;
        return context.confirmFn(`${tag} asks: ${command}`, opts);
      }
    : undefined;
  const model = resolveModel(def, context);   // main = the model answering this turn
  const record = track.startRun({ conversationId: context.conversationId ?? null, agent: agent.name, model, task });
  const turn = watch(context.conversationId);
  let out;
  try {
    out = await run(def, task, {
      context: { ...context, confirmFn },
      model,
      signal: turn.signal,
      onEvent: (e) => track.recordEvent(record, e),
    });
  } catch (err) {
    out = { text: '', toolUses: [], rounds: 0, ended: 'error', error: err?.message || String(err) };
  } finally {
    turn.done();
  }
  await track.finishRun(record, out);
  const runId = record?.id ?? null;

  const steps = stepLines(out.toolUses || []);
  const failed = (out.toolUses || []).filter(tu => { try { return !!JSON.parse(tu.result)?.error; } catch { return false; } }).length;
  const head = `**${tag}**${runId ? ` (run \`${runId}\`)` : ''} · ${out.rounds} round${out.rounds === 1 ? '' : 's'} · ${out.toolUses.length} tool call${out.toolUses.length === 1 ? '' : 's'}${failed ? ` (${failed} failed)` : ''}`;
  const result = {
    agent: agent.name,
    runId,
    answer: out.text,
    rounds: out.rounds,
    toolCalls: out.toolUses.length,
    ended: out.ended,
    _markdown: steps.length ? `${head}\n\n${steps.join('\n')}` : head,
  };
  if (failed) result.failedCalls = failed;
  if (out.truncated) result.truncated = true;
  if (out.missing?.length) result.toolsUnavailable = out.missing;
  if (out.error) {
    if (!out.text) return { error: `${tag}: ${out.error}`, agent: agent.name, runId, rounds: out.rounds, toolCalls: out.toolUses.length, _markdown: result._markdown };
    result.note = out.error;
  }
  return result;
}
