/**
 * The Supervisor window's routes (services/supervisor.js). Part of the Agents plugin: with it off,
 * every route answers 409 and the header icon is hidden.
 *
 *   GET  /api/supervisor/:conversationId            the window's state: the conversation, the
 *                                                   Supervisor agent (its model, or why it cannot
 *                                                   run), the answers so far, whether one is running
 *   POST /api/supervisor/:conversationId/whats-new  one click: runs the Supervisor on the period since
 *                                                   the last answer and streams it (server-sent events):
 *     { type: 'start', from, to, runId, model }    { type: 'round', round }
 *     { type: 'command', call, command }           { type: 'output', call, exitCode, output, … }
 *     { type: 'entry', entry }  (the answer, saved) { type: 'error', error }
 *   DELETE /api/supervisor/:conversationId/entries  Clear: the answers removed, the last one's end kept
 *
 * The run: the Supervisor app agent with autorun on (its commands run without asking; the window
 * shows each), no confirmation channel (what Autorun never bypasses — stopping llama-server, the
 * mailbox — is refused), no workspace, in the current project folder (else the app's). One run per
 * conversation at a time; closing the window stops it. Its run record has no conversation (like
 * the Agent designer's), so it never shows in the chat it watches.
 */
import { Router } from 'express';
import config from '../config.js';
import conversations from '../services/conversations.js';
import { APP_AGENTS_ROOT, ensureAppAgent, runnableAgent, modelOptions } from '../services/agents.js';
import { runAgent } from '../services/agentLoop.js';
import { startRun, recordEvent, finishRun, findRuns, RUN_LOG_DIR } from '../services/agentRuns.js';
import { stopRunGroups } from '../services/leftovers.js';
import { toolCatalog } from '../tools/index.js';
import { isToolGroupEnabled } from '../services/tools.js';
import { clientFor } from '../services/models/index.js';
import {
  SUPERVISOR_DEFAULTS, SUPERVISOR_DIR, APP_DIR, validConversationId, periodFor, daysOf, supervisorTask,
  commandOf, outputOf, loadHistory, addEntry, clearHistory,
} from '../services/supervisor.js';
import { join } from 'path';

export function createSupervisorRouter(opts = {}) {
  const {
    agentsOn = () => isToolGroupEnabled('agents'),
    conversation = (id) => conversations.get(id),
    appRoot = APP_AGENTS_ROOT,
    tools = () => toolCatalog(),
    models = () => modelOptions(),
    runs = ({ conversationId, days }) => findRuns({ conversationId, days }),
    project = () => config.sourceDir || '',
    client = (target) => clientFor(target),
    run = runAgent,
    track = { startRun, recordEvent, finishRun },
    stopLeftovers = (runId) => stopRunGroups(runId),
    dir = SUPERVISOR_DIR,
    apiBase = () => `http://127.0.0.1:${config.port}/api`,
    logDir = RUN_LOG_DIR,
    dataDir = join(APP_DIR, 'data'),
    now = () => new Date(),
  } = opts;
  const router = Router();
  const busy = new Map();   // conversationId → AbortController of the running click
  const env = () => ({ tools: tools(), models: models() });

  const off = (res) => res.status(409).json({ error: 'The Supervisor is part of the Agents plugin, which is off: turn it on in Plugins.' });
  /** The Supervisor agent and, when it cannot run, why. */
  const supervisor = () => {
    const a = ensureAppAgent('supervisor', SUPERVISOR_DEFAULTS, env(), appRoot);
    const label = a.model ? models().find(m => m.id === a.model)?.label || a.model : null;
    const problem = a.errors?.length ? a.errors[0].message
      : (a.warnings || []).find(w => w.field === 'model' || w.field === 'tools')?.message || null;
    return { agent: a, info: { id: a.id, name: a.name, model: a.model || null, modelLabel: label, maxRounds: a.maxRounds, problem } };
  };
  const conv = (req, res) => {
    const id = req.params.conversationId;
    if (!validConversationId(id)) { res.status(400).json({ error: 'Not a conversation id.' }); return null; }
    const c = conversation(id);
    if (!c) { res.status(404).json({ error: 'No such conversation: it was deleted, or the app restarted and it was not pinned.' }); return null; }
    return c;
  };

  router.get('/:conversationId', (req, res) => {
    if (!agentsOn()) return off(res);
    const c = conv(req, res); if (!c) return;
    let s;
    try { s = supervisor(); } catch (err) { return res.status(500).json({ error: err.message }); }
    const h = loadHistory(c.id, dir);
    res.json({ conversation: { id: c.id, title: c.title || '' }, supervisor: s.info, entries: h.entries, busy: busy.has(c.id), next: periodFor(h, c, now()) });
  });

  // Clear: the window's answers removed; the next look still starts where the last one ended.
  router.delete('/:conversationId/entries', (req, res) => {
    if (!agentsOn()) return off(res);
    const c = conv(req, res); if (!c) return;
    if (busy.has(c.id)) return res.status(409).json({ error: 'The Supervisor is looking now: wait for its answer, or Stop it.' });
    const h = clearHistory(c.id, dir);
    res.json({ entries: h.entries, next: periodFor(h, c, now()) });
  });

  router.post('/:conversationId/whats-new', async (req, res) => {
    if (!agentsOn()) return off(res);
    const c = conv(req, res); if (!c) return;
    if (busy.has(c.id)) return res.status(409).json({ error: 'The Supervisor is already looking at this conversation: wait for its answer.' });
    let s;
    try { s = supervisor(); } catch (err) { return res.status(500).json({ error: err.message }); }
    if (s.info.problem) return res.status(409).json({ error: `${s.agent.name} cannot run: ${s.info.problem} Open Agents → App agents → ${s.agent.name}.` });

    const ac = new AbortController();
    busy.set(c.id, ac);
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });   // the window closed or Stop: end the run
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    const send = (o) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(o)}\n\n`); };

    let record = null;
    try {
      const h = loadHistory(c.id, dir);
      const { from, to, first } = periodFor(h, c, now());
      const folder = project() || APP_DIR;
      const task = supervisorTask({
        conversation: c, from, to, first,
        runs: await runs({ conversationId: c.id, days: daysOf(from, to) }).catch(() => []),
        apiBase: apiBase(), logDir, dataDir, project: project(),
      });
      const def = runnableAgent(s.agent);
      const model = client(def.target);
      record = track.startRun({ conversationId: null, agent: s.agent.name, model, task });
      send({ type: 'start', from, to, runId: record?.id ?? null, model: s.info.modelLabel });

      const commands = new Map();   // call → { command, …output }
      let out;
      try {
        out = await run(def, task, {
          model, signal: ac.signal,
          // Autorun for the Supervisor alone; no confirmation channel, so what Autorun never
          // bypasses is refused. Never the chat's settings: its conversation is not this one.
          context: { conversationId: null, autorun: true, confirmFn: async () => false, projectDir: folder, runId: record?.id ?? null },
          onEvent: (e) => {
            track.recordEvent(record, e);
            if (e.type === 'round_start') send({ type: 'round', round: (e.round ?? 0) + 1 });
            else if (e.type === 'tool_start') {
              const cmd = { call: e.call, tool: e.name, command: commandOf(e) };
              commands.set(e.call, cmd);
              send({ type: 'command', ...cmd });
            } else if (e.type === 'tool_use') {
              const o = { ...(commands.get(e.call) || { call: e.call, tool: e.name, command: commandOf(e) }), ...outputOf(e.result) };
              commands.set(e.call, o);
              send({ type: 'output', ...o });
            }
          },
        });
      } catch (err) {
        out = { text: '', toolUses: [], rounds: 0, ended: 'error', error: err?.message || String(err) };
      }
      await stopLeftovers(record?.id).catch(() => []);
      await track.finishRun(record, out);
      if (ac.signal.aborted) return;   // stopped: nothing saved, the next click covers the same period
      const entry = {
        from, to, runId: record?.id ?? null, model: s.info.modelLabel,
        rounds: out.rounds ?? 0, ended: out.ended ?? null,
        ...(out.error ? { error: out.error } : {}),
        commands: [...commands.values()],
        answer: String(out.text || '').trim(),
      };
      // A run that failed with no answer is shown but not saved: the period stays open for the next click.
      if (!entry.answer) { send({ type: 'error', error: `${s.agent.name} gave no answer${out.error ? `: ${out.error}` : ''}.`, entry }); return; }
      addEntry(c.id, entry, { title: c.title || '', dir });
      send({ type: 'entry', entry });
    } catch (err) {
      send({ type: 'error', error: err?.message || String(err) });
    } finally {
      busy.delete(c.id);
      res.end();
    }
  });

  return router;
}

export default createSupervisorRouter();
