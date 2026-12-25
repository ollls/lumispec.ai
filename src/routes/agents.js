/**
 * Agents, step 4 (docs/dev/AGENTS_DESIGN.md): REST over the agent store (services/agents.js).
 *
 *   GET    /api/agents          list: every field but the prompt, plus errors / warnings
 *   POST   /api/agents          create (missing fields take the form defaults) → 201
 *   GET    /api/agents/options  what the editor needs: models, tools, defaults, limits
 *   GET    /api/agents/events   server-sent events: every agent run's progress, live (step 5b);
 *                               first a { type: 'snapshot', runs } of the runs in progress
 *   GET    /api/agents/runs     recent runs, newest first (?conversation=ID, ?running=1)
 *   GET    /api/agents/runs/:runId  one run with its events and clipped tool results
 *   POST   /api/agents/claims  { answers: [{ i, text, agentCalled }] } → what they claim that no record backs
 *   GET    /api/agents/timeline?conversation=ID  its agent runs as one timeline (#20): { entries, text }
 *   POST   /api/agents/draft    run the Agent designer on { description } → an unsaved draft
 *                               (services/agentDesigner.js); nothing is stored but the run record
 *   GET    /api/agents/:id      one agent in full
 *   PATCH  /api/agents/:id      change any fields
 *   DELETE /api/agents/:id      remove its file; an app agent is written again from its default
 *
 * Invalid input → 400 { error, errors: [{ field, message }] }; a duplicate name is one of those
 * errors. Warnings (a tool whose plugin is off, a backend not configured) never block a save and
 * come back on the agent. createAgentRouter() takes its dependencies so the tests run it on a temp
 * directory with a fake tool catalog.
 */
import { resolveStages } from '../services/agentStages.js';
import { Router } from 'express';
import {
  APP_AGENTS_ROOT, projectAgentsRoot, setupProjectAgents, projectAgentsStatus, SETUP_PATHS, NEW_AGENT_DEFAULTS, LIMITS, modelOptions,
  listAgents, getAgent, createAgent, updateAgent, deleteAgent, validateAgent, runnableAgent, ensureAppAgent,
  ensureBuiltinAgents, changesFromBuiltin, builtinOutdated, updateFromTemplate, resetBuiltinAgent, duplicateAgent, AGENT_TOOL_FOR,
} from '../services/agents.js';
import { BUILTINS } from '../services/builtinAgents.js';
import { SUPERVISOR_DEFAULTS } from '../services/supervisor.js';
import { DESIGNER_DEFAULTS, MAX_DESCRIPTION_INPUT, designerTask, parseDesignerAnswer, draftFromAnswer } from '../services/agentDesigner.js';
import { runAgent } from '../services/agentLoop.js';
import { startRun, recordEvent, finishRun } from '../services/agentRuns.js';
import { toolCatalog, describeTools } from '../tools/index.js';
import { normalizeAgent, buildAgentPrompt, projectPageAt } from '../services/agentLoop.js';
import { agentLine, resolveTeam } from '../tools/plugin-agents.js';
import { clientFor, backendOptions } from '../services/models/index.js';
import { subscribe as subscribeRuns, listRuns, getRun, findRuns, findRun, findFullRuns } from '../services/agentRuns.js';
import { runTimeline, timelineText } from '../services/runTimeline.js';
import { daysOf as daysBetween } from '../services/supervisor.js';
import conversations from '../services/conversations.js';
import config from '../config.js';

import { registeredProviders, enabledProviderIds, projectReadiness, prepareProjectFolder, projectFileAge } from '../workspaces/index.js';
import { createStore as createTesterStore } from '../services/tester/store.js';
import { openCheck, openSummary, continueMessage, projectIdSync, withBranch } from '../services/tester/open.js';
import { checkAnswers, claimLines } from '../services/answerClaims.js';
/**
 * The workspace providers for the editor's "Each run" select — every provider a workspace plugin
 * has registered, with the plugin offering it and whether it may be used now.
 */
async function workspaceOptions() {
  const on = await enabledProviderIds().catch(() => []);
  return registeredProviders().map(r => ({ id: r.provider.id, label: r.provider.label, plugin: r.plugin, enabled: on.includes(r.provider.id) }));
}

export { modelOptions };

const summary = ({ prompt, ...rest }) => ({ ...rest, promptChars: prompt.length });

/** Every model the editor offers, read again. Never throws. */
async function refreshModels() {
  const clients = [clientFor(), ...backendOptions().map(b => b.client)];
  await Promise.all(clients.map(c => c.refreshToolFormat().catch(() => {})));
}

/**
 * The open /events streams. They never end by themselves (a page keeps one open as long as it is
 * loaded), so a shutdown ends them: server.close() waits for every open connection, and `node
 * --watch` starts the new process only once the old one has exited — with a page open, every
 * source edit left the app unreachable for up to the 90 s cap (65 s measured, 2026-12-12).
 * EventSource reconnects by itself, to the new process, and the snapshot redraws running runs.
 */
const eventStreams = new Set();

/** End every open /events stream (server shutdown). → how many were open. */
export function closeEventStreams() {
  const n = eventStreams.size;
  // The connection itself, not only the response: an ended stream leaves the browser's keep-alive
  // socket open, and server.close() waits for that too.
  for (const res of eventStreams) { try { res.end(); res.socket?.destroy(); } catch {} }
  eventStreams.clear();
  return n;
}

export function createAgentRouter(opts = {}) {
  const {
    // `root` (tests) puts the project's agents and the app agents in one folder.
    root = null,
    projectRoot = root ? () => root : () => projectAgentsRoot(),
    project = () => config.sourceDir,   // the current project (source_project switches it)
    appRoot = root || APP_AGENTS_ROOT,
    tools = () => toolCatalog(),
    models = () => modelOptions(),
    runs = { subscribe: subscribeRuns, listRuns, getRun, findRuns, findRun, findFullRuns },
    conversation = (id) => conversations.get(id),
    heartbeatMs = 25000,
    // Re-read each model's /props (at most once a minute, 3 s) so canThink() is current. Injected
    // models (tests) get no refresh.
    refresh = opts.models ? async () => {} : refreshModels,
    describe = describeTools,
    client = (target) => clientFor(target),
    run = runAgent,
    track = { startRun, recordEvent, finishRun },
    repo = () => config.sourceDir,
    // Project preparation, through the workspace registry (a provider does the git part); tests inject.
    prep = { readiness: projectReadiness, prepare: prepareProjectFolder, fileAge: projectFileAge },
    // The Tester's stored checks (data/tester/) and the project id; tests inject both.
    testerStore = createTesterStore(),
    projectId = projectIdSync,
  } = opts;
  const router = Router();
  const env = () => ({ tools: tools(), models: models() });
  const fail = (res, out) => res.status(out.status || 400).json(
    out.errors ? { error: out.errors.map(e => e.message).join(' '), errors: out.errors } : { error: out.error });

  // The app agents exist whenever the list is read: one deleted by the user comes back on default.
  const ensureAppAgents = () => {
    try { ensureAppAgent('designer', DESIGNER_DEFAULTS, env(), appRoot); } catch (err) { console.warn('[agents]', err.message); }
    try { ensureAppAgent('supervisor', SUPERVISOR_DEFAULTS, env(), appRoot); } catch (err) { console.warn('[agents]', err.message); }
  };
  // The current project's agents (an app agent's file there is not one of them) and the app agents.
  const projectAgents = () => listAgents(env(), projectRoot()).filter(a => !a.app);
  const appAgents = () => listAgents(env(), appRoot).filter(a => a.app);
  const everyAgent = () => [...projectAgents(), ...appAgents()];
  // Where agent `id` lives: the app folder for an app agent, else the project's.
  const rootOf = (id) => (appAgents().some(a => a.id === id) ? appRoot : projectRoot());
  // A built-in agent carries which fields differ from its default (the panel shows them).
  const withBuiltin = (a, all) => {
    if (!a.builtin) return a;
    const o = builtinOutdated(a, all);   // behind its template: fields never changed by the user, templates it now names (#17)
    return { ...a, builtinChanges: changesFromBuiltin(a, all), builtinOutdated: o.fields, builtinMissing: o.missing };
  };

  router.get('/', (_req, res) => {
    ensureAppAgents();
    const all = everyAgent();
    res.json(all.map(a => summary(withBuiltin(a, all))));
  });

  router.get('/options', async (_req, res) => {
    await refresh();   // the model's chat template → canThink(), current even before the first chat turn
    res.json({
      models: models(),
      tools: tools().filter(t => t.name !== 'agent' && !AGENT_TOOL_FOR[t.name]),   // source_run is the chat's: agents get agent_source_run
      defaults: NEW_AGENT_DEFAULTS,
      limits: LIMITS,
      workspaces: await workspaceOptions(),
      // The built-in agents' defaults: the reference the panel shows and compares with.
      builtins: Object.fromEntries(Object.entries(BUILTINS).map(([kind, s]) => [kind, { defaults: s.defaults, links: s.links || {} }])),
    });
  });

  // The current project and its agents folder: the panel's header and its empty state.
  // `prep`: what the folder still needs before agents run (repository, first commit, setup's files
  // committed), from the workspace provider that prepares projects — null when none is on.
  router.get('/project', async (_req, res) => {
    const st = projectAgentsStatus(env(), project(), projectRoot());
    const prepState = st.project ? await prep.readiness({ folder: st.project, paths: [...SETUP_PATHS] }).catch(() => null) : null;
    // The PROJECT.md reminder (2026-12-20): only with a Project agent in the project, and only
    // through a provider that can tell (null otherwise: the panel shows nothing).
    const keeper = st.project ? projectAgents().find(a => a.builtin === 'wiki') : null;
    const age = keeper && prep.fileAge ? await prep.fileAge({ folder: st.project, path: 'PROJECT.md' }).catch(() => null) : null;
    res.json({ ...st, prep: prepState, projectMd: age ? { agent: keeper.name, ...age } : null });
  });

  // "Prepare the project": git init if needed and commit setup's own files (or everything, with
  // includeOthers) — the user's click in the panel, done by the workspace provider.
  router.post('/prepare', async (req, res) => {
    const folder = project();
    if (!folder) return res.status(400).json({ error: 'No project is open.' });
    const out = await prep.prepare({ folder, paths: [...SETUP_PATHS], includeOthers: !!req.body?.includeOthers });
    if (out.error) return res.status(400).json(out);
    res.json(out);
  });

  // The current project's open check (services/tester/open.js): the newest Tester check stored for
  // it, when NOT DONE and not dismissed — with the message the Continue button sends.
  const currentOpen = () => {
    const folder = project();
    return folder ? withBranch(openCheck(testerStore.list(), { folder, project: projectId(folder) }), folder) : null;
  };
  router.get('/open', (_req, res) => {
    const rec = currentOpen();
    res.json({ open: rec ? { ...openSummary(rec), message: continueMessage(rec) } : null });
  });
  // What stored answers claim that the records do not back (services/answerClaims.js): a commit id
  // that is no commit in the project, "<Agent> did the work" in a turn with no agent call. The page
  // asks for the answers it shows and draws the lines under them (public/js/agent-runs.js).
  router.post('/claims', async (req, res) => {
    const answers = Array.isArray(req.body?.answers) ? req.body.answers : [];
    ensureAppAgents();
    const found = await checkAnswers(answers, { folder: project(), names: everyAgent().map(a => a.name).concat('Tester') });
    res.json({ answers: found.map(f => ({ ...f, lines: claimLines(f) })) });
  });
  // Dismiss: the user drops the open check. The record stays, marked; the report branch is not touched.
  router.post('/open/dismiss', (_req, res) => {
    const rec = currentOpen();
    if (!rec) return res.status(404).json({ error: 'No open check in this project.' });
    if (!testerStore.update(rec.folder, rec.owner, { dismissed: true })) return res.status(500).json({ error: 'The open check could not be dismissed.' });
    res.json({ dismissed: { owner: rec.owner, at: rec.at } });
  });

  // "Set up agents for this project": templates written into .lumispec/agents (nothing committed).
  // `prepare` (the box's "Prepare the project"): then the provider prepares it; its result, or its
  // error, comes back as `prepared` — the agents are set up either way.
  router.post('/setup', async (req, res) => {
    const { kinds, gitignore, prepare, includeOthers } = req.body || {};
    const out = setupProjectAgents({ kinds: Array.isArray(kinds) ? kinds.map(String) : undefined, gitignore: !!gitignore, env: env(), project: project(), root: projectRoot() });
    if (out.error) return fail(res, out);
    const prepared = prepare && project() ? await prep.prepare({ folder: project(), paths: [...SETUP_PATHS], includeOthers: !!includeOthers }).catch(err => ({ error: err.message })) : null;
    res.status(201).json({ ...out, prepared, agents: out.agents.map(a => summary(withBuiltin(a, out.agents))) });
  });

  router.get('/events', (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify({ type: 'snapshot', runs: runs.listRuns({ running: true }) })}\n\n`);
    const off = runs.subscribe((msg) => res.write(`data: ${JSON.stringify(msg)}\n\n`));
    const beat = setInterval(() => res.write(': ping\n\n'), heartbeatMs);
    eventStreams.add(res);
    req.on('close', () => { off(); clearInterval(beat); eventStreams.delete(res); });
  });

  // What an agent will see, from the editor's unsaved fields: the system prompt exactly as a run
  // builds it (same function, the model's current tool-call format, tools whose plugin is off left
  // out) and the line the chat reads to pick it. Nothing is stored.
  router.post('/preview', async (req, res) => {
    const body = req.body || {};
    const all = projectAgents();
    const others = all.filter(a => a.id !== body.id);
    const v = validateAgent({ ...NEW_AGENT_DEFAULTS, ...body }, { ...env(), others });
    // A coordinator's team as a run would see it: the saved agents it names that can run now.
    const team = resolveTeam({ ...v.agent, id: body.id }, others, models());
    const agent = normalizeAgent({ ...runnableAgent(v.agent), team, stages: resolveStages({ ...v.agent, id: body.id }, others) });
    const model = client(agent.target);
    const fmt = agent.tools.length || team ? await model.refreshToolFormat().catch(() => 'json') : 'json';
    const folder = agent.project || project();
    const { prompt, missing } = buildAgentPrompt(agent, { fmt, model, describe, projectPage: projectPageAt(folder) });
    const members = team ? others.filter(a => team.ids.has(a.id)) : [];
    const chatLine = v.agent.offeredTo === 'team' ? null
      : agentLine({ ...v.agent, id: body.id, members: members.map(m => m.id) }, models(), others);
    res.json({ prompt, chars: prompt.length, chatLine, missing, errors: v.errors });
  });

  // Draft from description: run the Agent designer (its own model, Think and prompt) on the
  // description; its answer is checked and returned as an unsaved draft for the editor.
  router.post('/draft', async (req, res) => {
    const description = String(req.body?.description ?? '').trim();
    if (!description) return res.status(400).json({ error: 'Describe the agent you want.' });
    if (description.length > MAX_DESCRIPTION_INPUT) return res.status(400).json({ error: `A description has at most ${MAX_DESCRIPTION_INPUT} characters.` });
    let designer;
    try { designer = ensureAppAgent('designer', DESIGNER_DEFAULTS, env(), appRoot); }
    catch (err) { return res.status(500).json({ error: err.message }); }
    if (designer.errors?.length) return res.status(409).json({ error: `Agent designer cannot run: ${designer.errors[0].message} Fix it under App agents.` });
    const modelWarn = (designer.warnings || []).find(w => w.field === 'model');
    if (modelWarn) return res.status(409).json({ error: `Agent designer cannot run: ${modelWarn.message} Pick another model for it under App agents.` });

    const catalog = tools().filter(t => t.name !== 'agent' && !AGENT_TOOL_FOR[t.name]);
    const names = projectAgents().map(a => a.name);
    const def = runnableAgent(designer);
    const model = client(def.target);
    const record = track.startRun({ conversationId: null, agent: designer.name, model, task: description });
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });   // the page left: stop the run
    let out;
    try {
      out = await run(def, designerTask(description, { catalog, names, limits: LIMITS }), {
        model, signal: ac.signal, onEvent: (e) => track.recordEvent(record, e),
      });
    } catch (err) {
      out = { text: '', toolUses: [], rounds: 0, ended: 'error', error: err?.message || String(err) };
    }
    await track.finishRun(record, out);
    const runId = record?.id ?? null;
    const by = { id: designer.id, name: designer.name, model: models().find(m => m.id === designer.model)?.label || designer.model };
    if (ac.signal.aborted) return;
    const parsed = parseDesignerAnswer(out.text);
    if (!parsed) {
      const error = out.error && !out.text
        ? `${by.name} could not run: ${String(out.error).replace(/\.+$/, '')}.`   // transport: the model's own wording
        : `${by.name} did not produce a draft: ${out.text ? 'its answer was not a JSON agent configuration' : 'it gave no answer'}. Try again, or give it a stronger model under App agents.`;
      return res.status(502).json({ error, runId, by, answer: String(out.text || '').slice(0, 2000) });
    }
    const { draft, dropped, suggested } = draftFromAnswer(parsed, { catalog, names, limits: LIMITS, defaults: NEW_AGENT_DEFAULTS });
    const v = validateAgent(draft, { ...env(), others: projectAgents() });
    res.json({ draft, dropped, suggested, errors: v.errors, warnings: v.warnings, runId, by });
  });

  router.get('/runs', async (req, res) => {
    // ?conversation=ID&days=YYYY-MM-DD,… also reads those days' run logs (the chat's turn summaries).
    if (req.query.conversation && req.query.days) {
      return res.json(await runs.findRuns({ conversationId: String(req.query.conversation), days: String(req.query.days).split(',') }));
    }
    res.json(runs.listRuns({ conversationId: req.query.conversation || undefined, running: req.query.running === '1' }));
  });

  router.get('/runs/:runId', async (req, res) => {
    const run = await runs.findRun(req.params.runId);
    if (!run) return res.status(404).json({ error: `No run "${req.params.runId}" (not in memory, nor in the run log of its day).` });
    res.json(run);
  });

  // #20: one conversation's agent runs as one timeline (services/runTimeline.js) — briefs, tests,
  // commits, refusals, what came into the project, endings — over the days since it began.
  router.get('/timeline', async (req, res) => {
    const id = String(req.query.conversation || '');
    if (!id) return res.status(400).json({ error: 'Name a conversation: ?conversation=ID.' });
    const conv = conversation(id);
    const today = new Date().toISOString().slice(0, 10);
    const from = String(conv?.createdAt || '').slice(0, 10) || today;
    const days = req.query.days ? String(req.query.days).split(',') : daysBetween(from, today);
    const full = await runs.findFullRuns({ conversationId: id, days });
    const entries = runTimeline(full);
    res.json({ conversation: { id, title: conv?.title || '' }, runs: full.length, entries, text: timelineText(entries) });
  });

  router.get('/:id', (req, res) => {
    const all = everyAgent();
    const agent = all.find(a => a.id === req.params.id);
    if (!agent) return res.status(404).json({ error: `No agent "${req.params.id}".` });
    res.json(withBuiltin(agent, all));
  });

  router.post('/', (req, res) => {
    const out = createAgent(req.body || {}, env(), projectRoot());
    if (!out.agent) return fail(res, out);
    res.status(201).json(out.agent);
  });

  // A copy to change without touching the original: same settings and prompt, "<name> copy", Off.
  router.post('/:id/duplicate', (req, res) => {
    const out = duplicateAgent(req.params.id, env(), rootOf(req.params.id));
    if (!out.agent) return fail(res, out);
    res.status(201).json(out.agent);
  });

  router.patch('/:id', (req, res) => {
    const out = updateAgent(req.params.id, req.body || {}, env(), rootOf(req.params.id));
    if (!out.agent) return fail(res, out);
    res.json(out.agent);
  });

  // "Reset to template": a project agent made from a template gets every template field back; its On switch stays.
  router.post('/:id/reset', (req, res) => {
    const root = rootOf(req.params.id);
    const r = resetBuiltinAgent(req.params.id, env(), root);
    if (r.error || r.errors) return fail(res, r.error ? r : { error: r.errors[0].message, status: 400 });
    const all = everyAgent();
    const back = all.find(a => a.id === req.params.id);
    res.json({ ok: true, reset: true, agent: back ? summary(withBuiltin(back, all)) : null });
  });

  // "Update from template": what the template changed since — fields the user never changed, templates it now names; the user's changes stay.
  router.post('/:id/update', (req, res) => {
    const root = rootOf(req.params.id);
    const r = updateFromTemplate(req.params.id, env(), root);
    if (r.error || r.errors) return fail(res, r.error ? r : { error: r.errors[0].message, status: 400 });
    const all = everyAgent();
    const back = all.find(a => a.id === req.params.id);
    res.json({ ok: true, added: r.added, updated: r.updated, agent: back ? summary(withBuiltin(back, all)) : null });
  });

  router.delete('/:id', (req, res) => {
    const root = rootOf(req.params.id);
    const was = getAgent(req.params.id, env(), root);
    // A project's agent made from a template is the project's: Delete deletes it ("Reset to template" is /:id/reset).
    const out = deleteAgent(req.params.id, root);
    if (out.error) return fail(res, out);
    if (was?.app) {   // an app agent is not removed: written again from its default ("Reset to default")
      ensureAppAgents();
      const back = appAgents().find(a => a.app === was.app);
      return res.json({ ...out, reset: true, agent: back ? summary(back) : null });
    }
    res.json(out);
  });

  return router;
}

export default createAgentRouter();
