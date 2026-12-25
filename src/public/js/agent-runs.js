/*
 * Agents, step 5b — live progress of agent runs in the chat (docs/dev/AGENTS_DESIGN.md).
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
      case 'verdict': v.verdict = { verdict: e.verdict, text: e.text }; break;   // the Tester's check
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
    if (v.verdict) out.push({ tone: v.verdict.verdict === 'done' ? 'ok' : 'warn', text: `${v.verdict.verdict === 'done' ? '✓' : '✗'} ${v.verdict.text}` });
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

  // ── After the turn: a summary of its agents, kept under the answer ──────────────────────────
  // The live blocks above go when the turn ends (the answer is re-rendered from the server); this
  // draws one compact tree from the run records instead, on every render of a stored answer.

  const ENDED = { rounds: 'ran out of rounds', 'ctx-budget': 'ran out of room', 'repeat-limit': 'repeated a call too often', 'repair-limit': 'calls could not be read', error: 'error', aborted: 'stopped' };

  /** One line of the summary for a run (pure). */
  function summaryText(r, { usualModel = null } = {}) {
    const finished = r.ended === 'answer' || r.ended === 'no-tools';
    const icon = r.status === 'running' ? '⏳' : r.status === 'stopped' ? '■' : r.status === 'failed' ? '✗' : finished ? '✓' : '⚠';
    const stage = r.stage ? `${r.stage}: ` : '';   // before, after, check, closing
    const ws = r.workspace?.name ? ` (${r.workspace.name})` : '';
    const label = r.model?.label || r.model?.name || '';
    const model = label && label !== usualModel ? ` · ${label}` : '';   // only a model that differs from most of the turn's
    const parts = [`${icon} ${stage}${r.agent}${ws}${model}`];
    if (r.rounds != null) parts.push(`${r.rounds} round${r.rounds === 1 ? '' : 's'}`);
    if (r.status !== 'running') parts.push(fmt(r.durationMs ?? r.elapsedMs));
    if (!finished && r.status === 'done' && ENDED[r.ended]) parts.push(ENDED[r.ended]);
    if (r.failedCalls) parts.push(`${r.failedCalls} failed call${r.failedCalls === 1 ? '' : 's'}`);
    if (r.noTestCommand) parts.push('no test command found');
    if (r.check?.text) parts.push(r.check.text);   // the Tester's verdict
    const b = r.brought;
    if (b) parts.push(b.error ? 'not applied (conflict)' : b.applied ? `${b.files} file${b.files === 1 ? '' : 's'} into the project` : b.nothing && !b.dropped ? 'no changes' : 'nothing applied');
    return parts.join(' · ');
  }

  /**
   * The rows of a turn's summary (pure): each top-level run, then under it its Before, the members
   * it called (in start order, each with its own members), then its After.
   */
  function summaryRows(list) {
    const byParent = new Map();
    const ids = new Set(list.map(r => r.id));
    for (const r of list) {
      const key = r.parentRunId && ids.has(r.parentRunId) ? r.parentRunId : null;
      if (!byParent.has(key)) byParent.set(key, []);
      byParent.get(key).push(r);
    }
    const order = (r) => ({ before: 0, check: 2, closing: 3, after: 4 }[r.stage] ?? 1);   // the agent's own members, then its check, closing and After
    // The model most of the turn's runs used goes unnamed; any other is named on its line.
    const counts = new Map();
    for (const r of list) { const l = r.model?.label || r.model?.name || ''; if (l) counts.set(l, (counts.get(l) || 0) + 1); }
    const usualModel = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    const rows = [];
    const walk = (key, depth) => {
      const kids = (byParent.get(key) || []).slice().sort((a, b) => order(a) - order(b) || String(a.startedAt).localeCompare(String(b.startedAt)));
      for (const r of kids) { rows.push({ depth, text: summaryText(r, { usualModel }), runId: r.id, tone: r.status === 'failed' || (r.check && r.check.verdict !== 'done') ? 'warn' : 'ok' }); walk(r.id, depth + 1); }
    };
    walk(null, 0);
    return rows;
  }

  /** The runs of one turn: started at or after `from`, before `to` (ISO strings; pure). */
  function runsOfTurn(list, from, to) {
    return list.filter(r => r.startedAt && (!from || r.startedAt >= from) && (!to || r.startedAt < to));
  }

  /** Head line: how many agents ran and how long, first start to last end (pure). */
  function summaryHead(list) {
    const start = Math.min(...list.map(r => Date.parse(r.startedAt)));
    const end = Math.max(...list.map(r => Date.parse(r.startedAt) + (r.durationMs ?? r.elapsedMs ?? 0)));
    return `Agents — ${list.length} run${list.length === 1 ? '' : 's'} · ${fmt(end - start)}`;
  }

  /** The warning under a turn's summary when an agent found no test command (pure): text or null. */
  function noTestNote(list) {
    const r = list.find(x => x.noTestCommand);
    if (!r) return null;
    const folder = typeof r.noTestCommand === 'string' ? r.noTestCommand.replace(/^\/home\/[^/]+/, '~') : 'this project';
    return `⚠ No test command for ${folder}: the agents had to guess how to run the tests. Set one on the Project button.`;
  }

  /**
   * Which turn gets the Continue button (2026-12-20): the last one whose runs hold a NOT DONE check
   * of the project's open check's agent — only while that check is open. → index into `turns` | -1. Pure.
   */
  function continueTurn(turnRuns, open) {
    if (!open?.owner) return -1;
    for (let i = turnRuns.length - 1; i >= 0; i--) {
      if ((turnRuns[i] || []).some(r => r.stage === 'check' && r.stageOf === open.owner && r.check?.verdict === 'not-done')) return i;
    }
    return -1;
  }

  /**
   * The stored answers worth asking the app about (POST /api/agents/claims): those that name a commit
   * id in backticks, or say an agent did the work in a turn that called none. → [{ i, text, agentCalled }]. Pure.
   */
  function claimCandidates(messages) {
    const out = [];
    (messages || []).forEach((m, i) => {
      if (m.role !== 'assistant') return;
      const text = typeof m.content === 'string' ? m.content : (m.content && m.content.text) || '';
      const tu = typeof m.content === 'object' && m.content ? m.content.toolUses : null;
      const agentCalled = Array.isArray(tu) && tu.some(t => t.name === 'agent');
      if (/`[0-9a-f]{7,40}`/.test(text) || (!agentCalled && /\b(did|done|finished|completed)\b[^.\n]{0,30}\b(work|job|task)\b/i.test(text))) out.push({ i, text, agentCalled });
    });
    return out;
  }

  let claimToken = 0;
  /** Under each stored answer: what it claims that no record backs (2026-12-25: a made-up agent report). */
  async function drawClaims(messages) {
    if (typeof document === 'undefined') return;
    const ask = claimCandidates(messages);
    if (!ask.length) return;
    const token = ++claimToken;
    let found = [];
    try {
      const res = await fetch('/api/agents/claims', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ answers: ask }) });
      found = res.ok ? (await res.json()).answers || [] : [];
    } catch { return; }
    if (token !== claimToken) return;
    for (const f of found) {
      const wrapper = document.querySelector(`#response-area [data-msg-index="${f.i}"]`);
      const bubble = wrapper?.querySelector(':scope > div');
      if (!bubble || bubble.querySelector('.agent-claims') || !f.lines?.length) continue;
      const box = document.createElement('div');
      box.className = 'agent-claims';
      box.style.cssText = `margin:8px 0 2px;padding:6px 10px;border-left:2px solid ${TONE.warn};background:rgba(245,158,11,0.08);border-radius:4px;font-size:12px;line-height:1.55;color:${TONE.warn};white-space:pre-wrap;`;
      for (const l of f.lines) { const d = document.createElement('div'); d.textContent = l; box.appendChild(d); }
      const row = bubble.lastElementChild;
      if (row && row.querySelector('button') && !row.querySelector('span, p, pre')) bubble.insertBefore(box, row);
      else bubble.appendChild(box);
    }
  }

  let summaryToken = 0;
  /** Draws the summary under each stored answer that called an agent (app.js renderMessages). */
  async function drawSummaries(convId, messages) {
    if (!convId || typeof document === 'undefined') return;
    drawClaims(messages);   // by itself: also for a conversation where no agent was ever called
    const turns = [];
    messages.forEach((m, i) => {
      const tu = typeof m.content === 'object' ? m.content?.toolUses : null;
      if (m.role === 'assistant' && Array.isArray(tu) && tu.some(t => t.name === 'agent')) turns.push({ i, from: m.sentAt, to: messages[i + 1]?.sentAt });
    });
    if (!turns.length) return;
    const token = ++summaryToken;
    const days = new Set();
    for (const t of turns) for (const iso of [t.from, t.to]) if (iso) { days.add(iso.slice(0, 10)); days.add(new Date(Date.parse(iso) + 864e5).toISOString().slice(0, 10)); }
    let list, open = null;
    try {
      const [res, o] = await Promise.all([
        fetch(`/api/agents/runs?conversation=${encodeURIComponent(convId)}&days=${[...days].join(',')}`),
        fetch('/api/agents/open').catch(() => null),
      ]);
      list = res.ok ? await res.json() : [];
      open = o?.ok ? (await o.json()).open : null;
    } catch { return; }
    if (token !== summaryToken) return;          // a newer render took over
    const turnRuns = turns.map(t => runsOfTurn(list, t.from, t.to));
    const cont = continueTurn(turnRuns, open);
    for (const [ti, t] of turns.entries()) {
      const mine = turnRuns[ti];
      if (!mine.length) continue;
      const wrapper = document.querySelector(`#response-area [data-msg-index="${t.i}"]`);
      const bubble = wrapper?.querySelector(':scope > div');
      if (!bubble || bubble.querySelector('.agent-run-summary')) continue;
      const box = document.createElement('details');
      box.className = 'agent-run-summary';
      box.open = true;
      box.style.cssText = 'margin:8px 0 2px;padding:6px 10px;border-left:2px solid #6366f1;background:rgba(99,102,241,0.06);border-radius:4px;font-size:12px;line-height:1.55;font-family:ui-monospace,monospace;';
      const head = document.createElement('summary');
      head.textContent = summaryHead(mine);
      head.style.cssText = 'cursor:pointer;color:#d4d4d8;';
      box.appendChild(head);
      for (const row of summaryRows(mine)) {
        const line = document.createElement('div');
        line.textContent = row.text;
        line.title = 'Open this run in the Agents panel';
        line.style.cssText = `padding-left:${0.6 + row.depth * 1.4}em;color:${row.tone === 'warn' ? TONE.warn : TONE.ok};cursor:pointer;white-space:pre-wrap;`;
        line.addEventListener('click', () => window.AgentsPanel?.openRun?.(row.runId));
        box.appendChild(line);
      }
      const note = noTestNote(mine);
      if (note) {
        const line = document.createElement('div');
        line.textContent = note;
        line.style.cssText = `color:${TONE.warn};margin-top:4px;white-space:pre-wrap;`;
        box.appendChild(line);
      }
      if (ti === cont) {
        // The project's open check: Continue sends the message the Agents panel's Continue sends.
        const line = document.createElement('div');
        line.style.cssText = 'margin-top:6px;display:flex;gap:8px;align-items:center;';
        const btn = document.createElement('button');
        btn.textContent = `Continue — call ${open.owner} again`;
        btn.title = "Sends a message that calls it with the Tester's hint as it is (a new message: the agent rounds start over)";
        btn.style.cssText = 'padding:2px 10px;border:1px solid #6366f1;border-radius:4px;background:rgba(99,102,241,0.15);color:#e4e4e7;cursor:pointer;font:inherit;';
        btn.addEventListener('click', () => { if (!window.LumiChat?.send?.(open.message)) btn.title = 'The chat is answering: wait for it to finish'; });
        const hint = document.createElement('span');
        hint.textContent = 'still open in this project';
        hint.style.cssText = `color:${TONE.warn};`;
        line.append(btn, hint);
        box.appendChild(line);
      }
      // Under the answer, above its Print / Troubleshoot row (app.js appendMessage).
      const row = bubble.lastElementChild;
      if (row && row.querySelector('button') && !row.querySelector('span, p, pre')) bubble.insertBefore(box, row);
      else bubble.appendChild(box);
    }
  }

  /** Draw every known run of a conversation again — its turn's bubble was rebuilt (app.js reattachTurn, #41). */
  function redraw(conversationId) {
    for (const v of [...runs.values()].sort((a, b) => a.startedAt - b.startedAt)) {
      if (v.conversationId !== conversationId) continue;
      v.el = null;
      draw(v);
    }
  }

  const api = { claimCandidates, continueTurn, reduce, lines, fmt, running, summaryText, summaryRows, runsOfTurn, summaryHead, noTestNote, drawSummaries, redraw };
  if (typeof window !== 'undefined') {
    window.AgentRuns = api;
    if (typeof document !== 'undefined' && !window.__agentRunsNoConnect) connect();
  }
})();
