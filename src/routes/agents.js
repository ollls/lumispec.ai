/**
 * Agents, step 4 (AGENTS.MD): REST over the agent store (services/agents.js).
 *
 *   GET    /api/agents          list: every field but the prompt, plus errors / warnings
 *   POST   /api/agents          create (missing fields take the form defaults) → 201
 *   GET    /api/agents/options  what the editor needs: models, tools, defaults, limits
 *   GET    /api/agents/events   server-sent events: every agent run's progress, live (step 5b);
 *                               first a { type: 'snapshot', runs } of the runs in progress
 *   GET    /api/agents/runs     recent runs, newest first (?conversation=ID, ?running=1)
 *   GET    /api/agents/runs/:runId  one run with its events and clipped tool results
 *   GET    /api/agents/:id      one agent in full
 *   PATCH  /api/agents/:id      change any fields
 *   DELETE /api/agents/:id      remove its file
 *
 * Invalid input → 400 { error, errors: [{ field, message }] }; a duplicate name is one of those
 * errors. Warnings (a tool whose plugin is off, a backend not configured) never block a save and
 * come back on the agent. createAgentRouter() takes its dependencies so the tests run it on a temp
 * directory with a fake tool catalog.
 */
import { Router } from 'express';
import {
  AGENTS_ROOT, NEW_AGENT_DEFAULTS, LIMITS, modelOptions,
  listAgents, getAgent, createAgent, updateAgent, deleteAgent, validateAgent, runnableAgent,
} from '../services/agents.js';
import { toolCatalog, describeTools } from '../tools/index.js';
import { normalizeAgent, buildAgentPrompt } from '../services/agentLoop.js';
import { agentsSection } from '../tools/plugin-agents.js';
import { clientFor, backendOptions } from '../services/models/index.js';
import { subscribe as subscribeRuns, listRuns, getRun } from '../services/agentRuns.js';

export { modelOptions };

const summary = ({ prompt, ...rest }) => ({ ...rest, promptChars: prompt.length });

/** Every model the editor offers, read again. Never throws. */
async function refreshModels() {
  const clients = [clientFor(), ...backendOptions().map(b => b.client)];
  await Promise.all(clients.map(c => c.refreshToolFormat().catch(() => {})));
}

export function createAgentRouter(opts = {}) {
  const {
    root = AGENTS_ROOT,
    tools = () => toolCatalog(),
    models = () => modelOptions(),
    runs = { subscribe: subscribeRuns, listRuns, getRun },
    heartbeatMs = 25000,
    // Re-read each model's /props (at most once a minute, 3 s) so canThink() is current. Injected
    // models (tests) get no refresh.
    refresh = opts.models ? async () => {} : refreshModels,
    describe = describeTools,
    client = (target) => clientFor(target),
  } = opts;
  const router = Router();
  const env = () => ({ tools: tools(), models: models() });
  const fail = (res, out) => res.status(out.status || 400).json(
    out.errors ? { error: out.errors.map(e => e.message).join(' '), errors: out.errors } : { error: out.error });

  router.get('/', (_req, res) => {
    res.json(listAgents(env(), root).map(summary));
  });

  router.get('/options', async (_req, res) => {
    await refresh();   // the model's chat template → canThink(), current even before the first chat turn
    res.json({
      models: models(),
      tools: tools().filter(t => t.name !== 'agent'),
      defaults: NEW_AGENT_DEFAULTS,
      limits: LIMITS,
    });
  });

  router.get('/events', (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify({ type: 'snapshot', runs: runs.listRuns({ running: true }) })}\n\n`);
    const off = runs.subscribe((msg) => res.write(`data: ${JSON.stringify(msg)}\n\n`));
    const beat = setInterval(() => res.write(': ping\n\n'), heartbeatMs);
    req.on('close', () => { off(); clearInterval(beat); });
  });

  // What an agent will see, from the editor's unsaved fields: the system prompt exactly as a run
  // builds it (same function, the model's current tool-call format, tools whose plugin is off left
  // out) and the line the chat reads to pick it. Nothing is stored.
  router.post('/preview', async (req, res) => {
    const v = validateAgent({ ...NEW_AGENT_DEFAULTS, ...(req.body || {}) }, { ...env(), others: [] });
    const agent = normalizeAgent(runnableAgent(v.agent));
    const model = client(agent.target);
    const fmt = agent.tools.length ? await model.refreshToolFormat().catch(() => 'json') : 'json';
    const { prompt, missing } = buildAgentPrompt(agent, { fmt, model, describe });
    const chatLine = agentsSection([{ ...v.agent, errors: [], warnings: [] }], models()).split('\n').at(-1);
    res.json({ prompt, chars: prompt.length, chatLine, missing, errors: v.errors });
  });

  router.get('/runs', (req, res) => {
    res.json(runs.listRuns({ conversationId: req.query.conversation || undefined, running: req.query.running === '1' }));
  });

  router.get('/runs/:runId', (req, res) => {
    const run = runs.getRun(req.params.runId);
    if (!run) return res.status(404).json({ error: `No run "${req.params.runId}" (only the last runs are kept in memory; older ones are in logs/agent-runs_*.jsonl).` });
    res.json(run);
  });

  router.get('/:id', (req, res) => {
    const agent = getAgent(req.params.id, env(), root);
    if (!agent) return res.status(404).json({ error: `No agent "${req.params.id}".` });
    res.json(agent);
  });

  router.post('/', (req, res) => {
    const out = createAgent(req.body || {}, env(), root);
    if (!out.agent) return fail(res, out);
    res.status(201).json(out.agent);
  });

  router.patch('/:id', (req, res) => {
    const out = updateAgent(req.params.id, req.body || {}, env(), root);
    if (!out.agent) return fail(res, out);
    res.json(out.agent);
  });

  router.delete('/:id', (req, res) => {
    const out = deleteAgent(req.params.id, root);
    if (out.error) return fail(res, out);
    res.json(out);
  });

  return router;
}

export default createAgentRouter();
