/*
 * Agents, step 5b — live progress of agent runs in the chat (AGENTS.MD).
 *
 * Listens to GET /api/agents/events (services/agentRuns.js) and draws each run that belongs to a
 * conversation with a turn in flight as a block at the end of that turn's assistant bubble:
 *
 *   ⏳ Agent Researcher · llama.cpp · round 3 · 41s
 *      waiting for the model — 12s (slots 1/1 busy)
 *      ✓ web_search — query: node lts · 1.2s
 *      ⚠ web_fetch — url: https://… · failed: timeout
 *
 * The block lives in the stream's nodes (app.js `liveStreams`), so it follows the conversation
 * when you switch away and back; when the turn ends app.js re-renders the answer from the server
 * and the block gives way to the stored "Used agent" details. Plain script after app.js; the
 * event-folding part (`AgentRuns.reduce`, `AgentRuns.lines`) is pure and tested in
 * test/agentRunsPage.test.js. Agents in pipeline steps show the same way.
 *
 * A team member's run (dev3: `parentRunId` = its coordinator's run) is drawn as its own block right
 * under the coordinator's, indented, headed "Agent Lead › Coder".
 */
(function () {
  const runs = new Map();   // runId → view

  const fmt = (ms) => {
    const s = Math.max(0, Math.round((ms || 0) / 1000));
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
  };
  const argText = (args) => Object.entries(args || {})
    .map(([k, v]) => `${k}: ${String(typeof v === 'string' ? v : JSON.stringify(v)).replace(/\s+/g, ' ')}`)
    .join(', ');
  const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

  /** Fold one { runId, conversationId, agent, event } into the view map. Pure apart from `now`. */
  function reduce(map, msg, now = Date.now()) {
    const e = msg.event || {};
    let v = map.get(msg.runId);
    if (!v) {
      const parent = msg.parentRunId ? map.get(msg.parentRunId) : null;
      v = { runId: msg.runId, conversationId: msg.conversationId, agent: msg.agent, model: null, status: 'running',
        parentRunId: msg.parentRunId || null, parentAgent: parent?.agent || null, stage: msg.stage || null, stageOf: msg.stageOf || null,
        startedAt: now - (e.t || 0), rounds: 0, phase: null, steps: [], note: null, end: null };
      map.set(msg.runId, v);
    }
    switch (e.type) {
      case 'start': v.model = e.model; v.workspace = e.workspace || null; v.startedAt = now - (e.t || 0); break;
      case 'round_start': v.phase = { kind: 'waiting', round: e.round, since: now, load: e.load || null, promptTokens: e.promptTokens }; break;
      case 'first_token': v.phase = { kind: 'writing', round: e.round, since: now, waitMs: e.waitMs }; break;
      case 'round_end': v.rounds = Math.max(v.rounds, (e.round ?? 0) + 1); v.phase = null; v.lastTokPerSec = e.tokPerSec ?? v.lastTokPerSec; break;
      case 'tool_start': v.steps.push({ call: e.call, name: e.name, args: e.args, running: true, since: now }); break;
      case 'tool_use': {
        const step = v.steps.find(s => s.call === e.call && s.running) || (v.steps.push({ call: e.call, name: e.name, args: e.args }), v.steps[v.steps.length - 1]);
        Object.assign(step, { running: false, outcome: e.outcome || 'ok', detail: e.detail || null, ms: e.ms });
        break;
      }
      case 'status': v.note = e.text; break;
      case 'end': v.status = e.status; v.end = e; v.phase = null; v.durationMs = e.t; break;
      default: break;
    }
    return v;
  }

  /** The block's lines for a view: [{ text, tone }], tone = head | dim | ok | warn | note. Pure. */
  function lines(v, now = Date.now()) {
    const out = [];
    const model = (v.model?.label ? ` · ${v.model.label}` : '') + (v.workspace?.name ? ` · workspace ${v.workspace.name}` : '');
    // A team member: "Lead › Coder"; a Before or After: "Lead → Tester (after)".
    const parentName = v.parentAgent || v.stageOf;   // a Before runs before its agent's own run exists
    const who = v.stage ? `${parentName ? `${parentName} → ` : ''}${v.agent} (${v.stage})` : v.parentAgent ? `${v.parentAgent} › ${v.agent}` : v.agent;
    if (v.status === 'running') {
      const round = v.phase ? v.phase.round + 1 : v.rounds;
      out.push({ tone: 'head', text: `⏳ Agent ${who}${model} · round ${Math.max(1, round)} · ${fmt(now - v.startedAt)}` });
      if (v.phase?.kind === 'waiting') {
        // The slot reading comes from a 3 s poll and may count this run itself (its previous round, or
        // the prompt it is reading now), so it is shown as a reading, not as the reason for the wait.
        const load = v.phase.load ? ` · server slots in use: ${v.phase.load.busy} of ${v.phase.load.total}` : '';
        out.push({ tone: 'dim', text: `waiting for the first token — ${fmt(now - v.phase.since)}${load}` });
      } else if (v.phase?.kind === 'writing') {
        out.push({ tone: 'dim', text: `writing — ${fmt(now - v.phase.since)}` });
      }
    } else {
      const icon = v.status === 'done' ? '✓' : v.status === 'stopped' ? '■' : '⚠';
      const failed = v.end?.failedCalls ? ` (${v.end.failedCalls} failed)` : '';
      const word = v.status === 'done' ? 'finished' : v.status === 'stopped' ? 'stopped' : 'failed';
      const n = v.end?.rounds ?? v.rounds, c = v.end?.toolCalls ?? v.steps.length;
      out.push({ tone: v.status === 'done' ? 'head' : 'warn', text: `${icon} Agent ${who} ${word} · ${n} round${n === 1 ? '' : 's'} · ${c} tool call${c === 1 ? '' : 's'}${failed} · ${fmt(v.durationMs)}` });
      if (v.end?.error && v.status !== 'done') out.push({ tone: 'warn', text: v.end.error });
    }
    if (v.note) out.push({ tone: 'note', text: v.note });
    for (const s of v.steps) {
      const args = clip(argText(s.args), 90);
      if (s.running) out.push({ tone: 'dim', text: `… ${s.name}${args ? ` — ${args}` : ''} · ${fmt(now - s.since)}` });
      else if (s.outcome === 'failed') out.push({ tone: 'warn', text: `⚠ ${s.name}${args ? ` — ${args}` : ''} · failed: ${clip(s.detail || '', 120)}` });
      else if (s.outcome === 'denied') out.push({ tone: 'warn', text: `⚠ ${s.name}${args ? ` — ${args}` : ''} · denied` });
      else out.push({ tone: 'ok', text: `✓ ${s.name}${args ? ` — ${args}` : ''}${s.outcome === 'fallback' ? ' · fallback' : ''}${s.ms != null ? ` · ${fmt(s.ms)}` : ''}` });
    }
    return out;
  }

  const TONE = { head: '#d4d4d8', dim: '#71717a', ok: '#a1a1aa', warn: '#f59e0b', note: '#f59e0b' };

  function hostFor(v) {
    if (typeof liveStreams === 'undefined') return null;      // app.js's map of turns in flight
    const live = liveStreams.get(v.conversationId);
    const wrapper = live?.nodes?.[live.nodes.length - 1];
    return wrapper?.querySelector(':scope > div') || null;    // the assistant bubble
  }

  function draw(v) {
    const host = hostFor(v);
    if (!host) return;
    let el = v.el;
    if (!el || !el.isConnected || el.parentNode !== host) {
      el = document.createElement('div');
      el.className = 'agent-run-live';
      el.dataset.runId = v.runId;
      el.style.cssText = 'margin:6px 0;padding:6px 10px;border-left:2px solid #6366f1;background:rgba(99,102,241,0.06);border-radius:4px;font-size:12px;line-height:1.5;font-family:ui-monospace,monospace;';
      // A team member's block goes under its coordinator's (after the members already there).
      const parent = v.parentRunId ? runs.get(v.parentRunId) : null;
      if (parent?.el?.isConnected && parent.el.parentNode === host) {
        el.style.marginLeft = '18px';
        el.style.borderLeftColor = '#a78bfa';
        let after = parent.el;
        while (after.nextSibling?.dataset?.parentRunId === parent.runId) after = after.nextSibling;
        el.dataset.parentRunId = parent.runId;
        host.insertBefore(el, after.nextSibling);
      } else {
        host.appendChild(el);
      }
      v.el = el;
    }
    el.textContent = '';
    for (const l of lines(v)) {
      const row = document.createElement('div');
      row.textContent = l.text;
      row.style.color = TONE[l.tone] || TONE.dim;
      if (l.tone !== 'head') row.style.paddingLeft = '1.2em';
      row.style.whiteSpace = 'pre-wrap';
      el.appendChild(row);
    }
  }

  const running = () => [...runs.values()].filter(v => v.status === 'running').length;
  function notify() {
    try { document.dispatchEvent(new CustomEvent('agent-runs-change', { detail: { running: running() } })); } catch {}
  }

  function handle(msg) {
    if (msg.type === 'snapshot') {
      for (const r of [...(msg.runs || [])].reverse()) {   // oldest first: a coordinator before its members
        for (const event of r.events || []) reduce(runs, { runId: r.id, conversationId: r.conversationId, agent: r.agent, parentRunId: r.parentRunId, stage: r.stage, stageOf: r.stageOf, event }, Date.now() - (r.elapsedMs - (event.t || 0)));
        const v = runs.get(r.id);
        if (v) draw(v);
      }
      notify();
      return;
    }
    const v = reduce(runs, msg);
    draw(v);
    // The Agents panel (agents-panel.js) follows starts and ends: chip dot, Runs tab.
    const type = msg.event?.type;
    if (type === 'start' || type === 'end') notify();
    if (v.status !== 'running') setTimeout(() => runs.delete(v.runId), 10 * 60 * 1000);
  }

  function connect() {
    if (typeof EventSource === 'undefined') return;
    const es = new EventSource('/api/agents/events');
    es.onmessage = (m) => { try { handle(JSON.parse(m.data)); } catch (err) { console.warn('[agent-runs]', err); } };
    // EventSource reconnects by itself; the snapshot on reconnect redraws runs still going.
  }

  // Running blocks count their seconds.
  if (typeof setInterval === 'function' && typeof document !== 'undefined') {
    setInterval(() => { for (const v of runs.values()) if (v.status === 'running') draw(v); }, 1000);
  }

  const api = { reduce, lines, fmt, running };
  if (typeof window !== 'undefined') {
    window.AgentRuns = api;
    if (typeof document !== 'undefined' && !window.__agentRunsNoConnect) connect();
  }
})();
