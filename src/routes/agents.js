/**
 * Agents, step 4 (AGENTS.MD): REST over the agent store (services/agents.js).
 *
 *   GET    /api/agents          list: every field but the prompt, plus errors / warnings
 *   POST   /api/agents          create (missing fields take the form defaults) → 201
 *   GET    /api/agents/options  what the editor needs: models, tools, defaults, limits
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
  AGENTS_ROOT, MAIN_MODEL, NEW_AGENT_DEFAULTS, LIMITS,
  listAgents, getAgent, createAgent, updateAgent, deleteAgent,
} from '../services/agents.js';
import { toolCatalog } from '../tools/index.js';
import { clientFor, backendOptions } from '../services/models/index.js';

/** The model choices: "main" (the chat's model when the agent runs), then every backend. */
export function modelOptions({ main = clientFor(), backends = backendOptions() } = {}) {
  const describe = (client) => ({
    label: client.backendLabel,
    model: client.model || null,
    configured: client.configured(),
    dataRecipient: client.dataRecipient,   // "Anthropic" → the editor says where the data goes
  });
  return [
    { id: MAIN_MODEL, ...describe(main), label: `Main — the chat's model (now ${main.backendLabel})`, configured: true },
    ...backends.map(({ id, client }) => ({ id, ...describe(client) })),
  ];
}

const summary = ({ prompt, ...rest }) => ({ ...rest, promptChars: prompt.length });

export function createAgentRouter({
  root = AGENTS_ROOT,
  tools = () => toolCatalog(),
  models = () => modelOptions(),
} = {}) {
  const router = Router();
  const env = () => ({ tools: tools(), models: models() });
  const fail = (res, out) => res.status(out.status || 400).json(
    out.errors ? { error: out.errors.map(e => e.message).join(' '), errors: out.errors } : { error: out.error });

  router.get('/', (_req, res) => {
    res.json(listAgents(env(), root).map(summary));
  });

  router.get('/options', (_req, res) => {
    res.json({
      models: models(),
      tools: tools().filter(t => t.name !== 'agent'),
      defaults: NEW_AGENT_DEFAULTS,
      limits: LIMITS,
    });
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
