// Agents panel — step 6 of AGENTS.MD. The chip after the Llama Dashboard chip opens a full-area
// panel with two tabs:
//   Agents — the list (left) and an editor (right) with every field an agent has: name,
//            description (what the chat reads), model, limits, tools, prompt, on/off. It works
//            over the store's REST (/api/agents, /api/agents/options); the server checks every
//            save and the editor shows its errors under the fields they name.
//   Runs   — recent agent runs (/api/agents/runs) and one run's timeline with its tool results.
// Plain script after app.js, inline styles (no Tailwind rebuild), like llama-dashboard.js. The
// form and run helpers (`window.AgentsPanel`) are pure and tested in test/agentsPanel.test.js.
(function () {
  'use strict';

  // ── Pure helpers ────────────────────────────────────
  const FIELDS = ['name', 'description', 'model', 'tools', 'maxRounds', 'resultChars', 'tellLimits', 'think', 'enabled', 'prompt'];
  // Tools that can do anything the user's account can: marked in the picker.
  const OPEN_ACCESS = { run_python: 'runs any Python code', source_run: 'runs any shell command', source_write: 'writes files', source_edit: 'edits files', source_delete: 'deletes files', source_git: 'runs git' };

  function formFromAgent(agent, defaults = {}) {
    const a = agent || {};
    return {
      name: a.name ?? '',
      description: a.description ?? '',
      model: a.model ?? defaults.model ?? 'main',
      tools: [...(a.tools ?? defaults.tools ?? [])],
      maxRounds: a.maxRounds ?? defaults.maxRounds ?? 8,
      resultChars: a.resultChars ?? defaults.resultChars ?? 8000,
      tellLimits: a.tellLimits ?? defaults.tellLimits ?? true,
      think: a.think ?? defaults.think ?? false,
      enabled: a.enabled ?? defaults.enabled ?? true,
      prompt: a.prompt ?? '',
    };
  }

  /** The body the REST takes. Numbers stay numbers when they parse; the server checks ranges. */
  function payloadFromForm(f) {
    const num = (v) => (String(v).trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : v);
    return {
      name: String(f.name).trim(), description: String(f.description).trim(), model: f.model,
      tools: [...f.tools], maxRounds: num(f.maxRounds), resultChars: num(f.resultChars), tellLimits: !!f.tellLimits, think: !!f.think,
      enabled: !!f.enabled, prompt: String(f.prompt),
    };
  }

  function sameForm(a, b) {
    if (!a || !b) return a === b;
    const norm = (f) => JSON.stringify({ ...payloadFromForm(f), tools: [...f.tools].sort() });
    return norm(a) === norm(b);
  }

  /** Tools grouped by plugin: groups with something usable first, then by name. */
  function toolGroups(tools = []) {
    const groups = new Map();
    for (const t of tools) {
      const key = t.plugin || t.group || 'Other';
      if (!groups.has(key)) groups.set(key, { plugin: key, alwaysOn: !!t.alwaysOn, tools: [] });
      groups.get(key).tools.push({ ...t, openAccess: OPEN_ACCESS[t.name] || null });
    }
    return [...groups.values()].sort((x, y) => {
      const ax = x.tools.some(t => t.available), ay = y.tools.some(t => t.available);
      if (ax !== ay) return ax ? -1 : 1;
      if (x.alwaysOn !== y.alwaysOn) return x.alwaysOn ? -1 : 1;
      return x.plugin.localeCompare(y.plugin);
    });
  }

  /** The Think checkbox for the chosen model: can it be ticked, and the note under it. */
  function thinkState(model, think) {
    if (!model) return { can: false, note: 'Pick a model first.' };
    if (model.canThink) return { can: true, note: think ? 'The model reasons before each step: slower, better at planning several calls.' : 'No reasoning: faster; fine for fetching, extracting and reformatting.' };
    const who = model.id === 'main' ? 'The chat\'s current model' : model.label;
    return { can: false, note: `${who} cannot have its thinking switched${model.model ? ` (${model.model})` : ''}, so this has no effect${think ? ' — it is stored as on and applies when the model can' : ''}.` };
  }

  /**
   * The picker's groups: those with a usable tool, or with a tool this agent already has, are
   * shown; groups whose plugin is off fold into one row. Pure.
   */
  function splitGroups(groups, selected = []) {
    const shown = [], folded = [];
    for (const g of groups) (g.tools.some(t => t.available || selected.includes(t.name)) ? shown : folded).push(g);
    return { shown, folded };
  }

  /** A tool's description cut to its first sentence, for the one-line row (the tooltip has it all). */
  function firstSentence(text = '') {
    const m = String(text).match(/^.*?[.!?](?=\s|$)/);
    return (m ? m[0] : String(text)).trim();
  }

  /** The server's 400 errors → { field: [messages] }. */
  function errorsByField(errors = []) {
    const out = {};
    for (const e of errors) (out[e.field || 'form'] ||= []).push(e.message);
    return out;
  }

  /** Why the chat does not offer this agent now, from the list entry (mirrors unavailableReason()). */
  function offerState(a) {
    if (!a.enabled) return { offered: false, text: 'switched off' };
    if (a.errors?.length) return { offered: false, text: a.errors[0].message };
    const w = (a.warnings || []).find(x => x.field === 'tools' || x.field === 'model');
    if (w) return { offered: false, text: w.message };
    return { offered: true, text: 'offered to the chat' };
  }

  const secs = (ms) => (ms == null ? '—' : ms < 1000 ? `${ms} ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`);
  const nf = (n) => (n == null ? '—' : Number(n).toLocaleString('en-US'));
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const argLine = (args) => Object.entries(args || {}).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join(', ') || 'no arguments';

  /** One run's events → rows { t, text, tone, result? } for the timeline. */
  function runRows(run) {
    const rows = [];
    for (const e of run?.events || []) {
      const t = secs(e.t);
      switch (e.type) {
        case 'start': rows.push({ t, tone: 'dim', text: `started on ${run.model?.label || 'the model'}${run.model?.name ? ` (${run.model.name})` : ''}` }); break;
        case 'round_start': rows.push({ t, tone: 'dim', text: `round ${e.round + 1}: prompt ${nf(e.promptTokens)} of ${nf(e.limit)} tokens${e.load ? ` · server slots in use ${e.load.busy} of ${e.load.total}` : ''}` }); break;
        case 'first_token': rows.push({ t, tone: e.waitMs > 10000 ? 'warn' : 'dim', text: `first token after ${secs(e.waitMs)}` }); break;
        case 'round_end': rows.push({ t, tone: 'dim', text: `round ${e.round + 1} done in ${secs(e.ms)} · ${nf(e.completionTokens)} tokens written${e.reasoningChars ? ` (${nf(e.reasoningChars)} chars of reasoning)` : ''}${e.tokPerSec ? ` at ${e.tokPerSec} tok/s` : ''}${e.promptCached != null ? ` · prompt ${nf(e.promptProcessed)} read, ${nf(e.promptCached)} cached` : ''}` }); break;
        case 'tool_start': break;
        case 'tool_use': rows.push({
          t, tone: e.outcome === 'failed' || e.outcome === 'denied' ? 'warn' : 'ok',
          text: `${e.outcome === 'failed' ? '⚠' : e.outcome === 'denied' ? '⚠' : '✓'} ${e.name} — ${argLine(e.args)} · ${secs(e.ms)}${e.outcome === 'failed' ? ` · failed: ${e.detail || ''}` : e.outcome === 'denied' ? ' · denied' : e.outcome === 'fallback' ? ' · fallback' : ''} · ${nf(e.resultChars)} chars`,
          result: e.result ?? null, dropped: !!e.dropped,
        }); break;
        case 'status': rows.push({ t, tone: 'warn', text: e.text }); break;
        case 'end': rows.push({ t, tone: e.status === 'done' ? 'ok' : 'warn', text: `${e.status} (${e.ended || '—'})${e.error ? ` — ${e.error}` : ''}` }); break;
        default: break;
      }
    }
    return rows;
  }

  function runIcon(r) {
    return r.status === 'running' ? '⏳' : r.status === 'done' ? '✓' : r.status === 'stopped' ? '■' : '⚠';
  }

  const helpers = { splitGroups, firstSentence, thinkState, formFromAgent, payloadFromForm, sameForm, toolGroups, errorsByField, offerState, runRows, runIcon, secs, FIELDS, OPEN_ACCESS };
  if (typeof window !== 'undefined') window.AgentsPanel = helpers;
  if (typeof document === 'undefined' || (typeof window !== 'undefined' && window.__agentsPanelNoUI)) return;

  // ── UI ──────────────────────────────────────────────
  const button = document.getElementById('agents-toggle');
  const pluginPanel = document.getElementById('plugin-config-panel');
  if (!button || !pluginPanel) return;

  const css = `
  #agents-panel{position:absolute;inset:0;z-index:40;background:#09090b;overflow-y:auto;padding:28px 24px 32px;color:#d4d4d8;font-size:13px;line-height:1.45}
  #agents-panel.ap-hidden{display:none}
  #agents-panel .ap-wrap{max-width:1200px;margin:0 auto}
  #agents-panel .ap-head{display:flex;align-items:center;gap:16px;margin-bottom:14px}
  #agents-panel h2{font-size:18px;font-weight:600;color:#e4e4e7;margin:0}
  #agents-panel .ap-tabs{display:flex;gap:4px;margin-left:12px}
  #agents-panel .ap-tab{padding:4px 12px;border-radius:6px;color:#a1a1aa;cursor:pointer}
  #agents-panel .ap-tab.on{background:#27272a;color:#e4e4e7}
  #agents-panel .ap-close{margin-left:auto;color:#71717a;font-size:24px;line-height:1;width:36px;height:36px;border-radius:8px;cursor:pointer}
  #agents-panel .ap-close:hover{color:#e4e4e7;background:#3f3f46}
  #agents-panel .ap-banner{border-radius:8px;padding:8px 12px;margin-bottom:12px;border:1px solid;display:flex;gap:12px;align-items:center}
  #agents-panel .ap-banner.warn{background:#422006;border-color:#854d0e;color:#fde68a}
  #agents-panel .ap-banner.info{background:#1e1b4b;border-color:#3730a3;color:#c7d2fe}
  #agents-panel .ap-banner.ok{background:#052e16;border-color:#166534;color:#bbf7d0}
  #agents-panel .ap-cols{display:grid;grid-template-columns:300px 1fr;gap:14px;align-items:start}
  #agents-panel .ap-card{background:#18181b;border:1px solid #27272a;border-radius:10px;padding:12px 14px;min-width:0}
  #agents-panel .ap-item{padding:8px 10px;border-radius:8px;cursor:pointer;border:1px solid transparent;margin-bottom:4px}
  #agents-panel .ap-item:hover{background:#27272a}
  #agents-panel .ap-item.on{background:#1e1b4b;border-color:#3730a3}
  #agents-panel .ap-item .ap-name{color:#e4e4e7;font-weight:600}
  #agents-panel .ap-item .ap-meta{color:#71717a;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  #agents-panel .ap-ok{color:#4ade80} #agents-panel .ap-warn{color:#fbbf24} #agents-panel .ap-err{color:#f87171} #agents-panel .ap-dim{color:#71717a}
  #agents-panel label.ap-l{display:block;color:#a1a1aa;font-size:12px;margin:12px 0 4px}
  #agents-panel .ap-hint{color:#71717a;font-size:12px;margin-top:3px}
  #agents-panel .ap-count{float:right;color:#71717a;font-size:11px;font-variant-numeric:tabular-nums}
  #agents-panel .ap-count.over{color:#f87171}
  #agents-panel input[type=text],#agents-panel input[type=number],#agents-panel select,#agents-panel textarea{width:100%;background:#09090b;border:1px solid #3f3f46;border-radius:6px;color:#e4e4e7;padding:6px 8px;font:inherit}
  #agents-panel textarea{resize:vertical}
  #agents-panel textarea.ap-prompt{min-height:260px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
  #agents-panel input:focus,#agents-panel select:focus,#agents-panel textarea:focus{outline:none;border-color:#6366f1}
  #agents-panel .ap-fielderr{color:#f87171;font-size:12px;margin-top:3px}
  #agents-panel .ap-fieldwarn{color:#fbbf24;font-size:12px;margin-top:3px}
  #agents-panel .ap-row{display:grid;grid-template-columns:1fr 1fr;gap:12px}
  #agents-panel .ap-tools{columns:260px;column-gap:10px;margin-top:4px}
  #agents-panel .ap-group{border:1px solid #27272a;border-radius:8px;padding:6px 10px;break-inside:avoid;display:inline-block;width:100%;margin-bottom:10px}
  #agents-panel details.ap-fold>summary{color:#a1a1aa;font-size:12px;padding:4px 0 8px;list-style:none}
  #agents-panel details.ap-fold>summary::before{content:'▸ ';color:#71717a} #agents-panel details.ap-fold[open]>summary::before{content:'▾ '}
  #agents-panel .ap-group h4{margin:0 0 4px;font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:#71717a;font-weight:600}
  #agents-panel .ap-tool{display:flex;gap:6px;align-items:center;padding:2px 0;cursor:pointer;min-width:0}
  #agents-panel .ap-tool .ap-tline{display:flex;gap:6px;align-items:baseline;min-width:0;white-space:nowrap}
  #agents-panel .ap-tool .ap-tname{flex-shrink:0}
  #agents-panel .ap-tool.off{opacity:.55}
  #agents-panel .ap-tool small{color:#71717a;font-size:11px;overflow:hidden;text-overflow:ellipsis;min-width:0}
  #agents-panel .ap-tag{font-size:10px;border-radius:4px;padding:0 4px;margin-left:4px}
  #agents-panel .ap-tag.open{background:#422006;color:#fde68a} #agents-panel .ap-tag.offp{background:#27272a;color:#a1a1aa}
  #agents-panel .ap-btn{font-size:12px;color:#c7d2fe;border:1px solid #3f3f46;border-radius:6px;padding:4px 12px;cursor:pointer;background:transparent}
  #agents-panel .ap-btn:hover{background:#27272a}
  #agents-panel .ap-btn.primary{background:#4f46e5;border-color:#4f46e5;color:#fff}
  #agents-panel .ap-btn.primary:hover{background:#6366f1}
  #agents-panel .ap-btn.danger{color:#fca5a5} #agents-panel .ap-btn.armed{background:#7f1d1d;color:#fff;border-color:#991b1b}
  #agents-panel .ap-btn[disabled]{opacity:.45;cursor:default}
  #agents-panel .ap-actions{display:flex;gap:8px;align-items:center;margin-top:14px;position:sticky;bottom:-32px;background:#18181b;padding:10px 0}
  #agents-panel .ap-dirty{color:#fbbf24;font-size:12px}
  #agents-panel .ap-check{display:flex;gap:6px;align-items:center;margin-top:12px;cursor:pointer}
  #agents-panel table{width:100%;border-collapse:collapse;font-size:12px}
  #agents-panel td,#agents-panel th{padding:5px 6px;border-top:1px solid #27272a;text-align:left;vertical-align:top}
  #agents-panel th{color:#71717a;font-weight:600}
  #agents-panel tr.ap-run{cursor:pointer} #agents-panel tr.ap-run:hover{background:#27272a} #agents-panel tr.ap-run.on{background:#1e1b4b}
  #agents-panel pre{background:#09090b;border:1px solid #27272a;border-radius:6px;padding:8px 10px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;max-height:340px;overflow-y:auto;margin:6px 0 0}
  #agents-panel .ap-tl td:first-child{color:#71717a;white-space:nowrap;font-variant-numeric:tabular-nums;width:70px}
  #agents-panel details summary{cursor:pointer;color:#a1a1aa}
  #agents-toggle .ap-dot{display:none;width:6px;height:6px;border-radius:999px;background:#818cf8;margin-left:4px;animation:ap-pulse 1.2s infinite}
  #agents-toggle.ap-busy .ap-dot{display:inline-block}
  @keyframes ap-pulse{0%,100%{opacity:.35}50%{opacity:1}}
  `;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  const panel = document.createElement('div');
  panel.id = 'agents-panel';
  panel.className = 'ap-hidden slim-scrollbar';
  pluginPanel.parentElement.insertBefore(panel, pluginPanel.nextSibling);
  const dot = document.createElement('span');
  dot.className = 'ap-dot';
  button.appendChild(dot);

  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const api = async (path, opts = {}) => {
    const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
    let body = null;
    try { body = await res.json(); } catch {}
    return { ok: res.ok, status: res.status, body };
  };

  const st = {
    tab: 'agents', options: null, foldOpen: false, agents: [], pluginOn: null,
    selected: null,        // agent id, 'new', or null
    form: null, saved: null, errors: {}, warnings: [], notice: null,
    pending: null,         // { id } — a switch waiting for "discard unsaved changes?"
    deleteArmed: false, saving: false,
    runs: [], runId: null, run: null,
  };
  const dirty = () => st.form && !sameForm(st.form, st.saved);
  const isOpen = () => !panel.classList.contains('ap-hidden');

  // ── data ────────────────────────────────────────────
  async function loadAll() {
    const [opts, list, plugins] = await Promise.all([api('/api/agents/options'), api('/api/agents'), api('/api/plugins')]);
    if (opts.ok) st.options = opts.body;
    if (list.ok) st.agents = list.body;
    if (plugins.ok) st.pluginOn = !!plugins.body.find(g => g.group === 'agents')?.enabled;
  }
  async function loadRuns() {
    const r = await api('/api/agents/runs');
    if (r.ok) st.runs = r.body;
    if (st.runId) {
      const one = await api(`/api/agents/runs/${encodeURIComponent(st.runId)}`);
      st.run = one.ok ? one.body : null;
    }
  }

  async function select(id, { force = false } = {}) {
    if (!force && dirty() && id !== st.selected) { st.pending = { id }; render(); return; }
    st.pending = null; st.deleteArmed = false; st.errors = {}; st.notice = null;
    st.selected = id;
    if (id === 'new') {
      st.form = formFromAgent({ name: '', description: '', prompt: '' }, st.options?.defaults);
      st.saved = formFromAgent({ name: '', description: '', prompt: '' }, st.options?.defaults);
      st.warnings = [];
    } else if (id) {
      const r = await api(`/api/agents/${encodeURIComponent(id)}`);
      if (!r.ok) { st.selected = null; st.form = st.saved = null; st.notice = { tone: 'warn', text: r.body?.error || 'Could not load the agent.' }; }
      else {
        st.form = formFromAgent(r.body); st.saved = formFromAgent(r.body);
        st.warnings = r.body.warnings || [];
        if (r.body.errors?.length) st.errors = errorsByField(r.body.errors);
      }
    } else { st.form = st.saved = null; }
    render();
  }

  async function save() {
    if (!st.form || st.saving) return;
    st.saving = true; renderActions();
    const isNew = st.selected === 'new';
    const r = await api(isNew ? '/api/agents' : `/api/agents/${encodeURIComponent(st.selected)}`, { method: isNew ? 'POST' : 'PATCH', body: JSON.stringify(payloadFromForm(st.form)) });
    st.saving = false;
    if (!r.ok) {
      st.errors = errorsByField(r.body?.errors || [{ field: 'form', message: r.body?.error || `Save failed (${r.status}).` }]);
      st.notice = { tone: 'warn', text: 'Not saved — see the fields marked below.' };
      render();
      return;
    }
    st.errors = {}; st.warnings = r.body.warnings || [];
    st.selected = r.body.id;
    st.form = formFromAgent(r.body); st.saved = formFromAgent(r.body);
    st.notice = { tone: 'ok', text: isNew ? `Agent "${r.body.name}" created.` : 'Saved.' };
    await loadAll();
    render();
  }

  async function remove() {
    if (!st.deleteArmed) { st.deleteArmed = true; renderActions(); setTimeout(() => { if (st.deleteArmed) { st.deleteArmed = false; renderActions(); } }, 4000); return; }
    const name = st.saved?.name;
    const r = await api(`/api/agents/${encodeURIComponent(st.selected)}`, { method: 'DELETE' });
    st.deleteArmed = false;
    if (!r.ok) { st.notice = { tone: 'warn', text: r.body?.error || 'Delete failed.' }; render(); return; }
    st.selected = null; st.form = st.saved = null;
    await loadAll();
    st.notice = { tone: 'ok', text: `Agent "${name}" deleted.` };
    render();
  }

  async function pluginOn() {
    const r = await api('/api/plugins/agents/toggle', { method: 'POST', body: JSON.stringify({ enabled: true }) });
    st.notice = r.ok ? { tone: 'ok', text: 'Agents plugin on: the chat can call the agents marked "offered".' } : { tone: 'warn', text: r.body?.error || 'Could not switch the plugin on.' };
    await loadAll();
    render();
  }

  // ── render ──────────────────────────────────────────
  function render() {
    if (!isOpen()) return;
    const head = `<div class="ap-head"><h2>Agents</h2>
      <div class="ap-tabs"><span class="ap-tab ${st.tab === 'agents' ? 'on' : ''}" data-act="tab" data-tab="agents">Agents</span><span class="ap-tab ${st.tab === 'runs' ? 'on' : ''}" data-act="tab" data-tab="runs">Runs</span></div>
      <button class="ap-close" data-act="close" title="Close (Esc)">×</button></div>`;
    const plug = st.pluginOn === false
      ? `<div class="ap-banner warn">The Agents plugin is off: you can edit agents here, but the chat cannot call them. <button class="ap-btn" data-act="plugin-on">Turn it on</button></div>` : '';
    const note = st.notice ? `<div class="ap-banner ${st.notice.tone}">${esc(st.notice.text)}</div>` : '';
    panel.innerHTML = `<div class="ap-wrap">${head}${plug}${note}${st.tab === 'agents' ? agentsTab() : runsTab()}</div>`;
    if (st.tab === 'agents') { updateCounters(); renderActions(); }
  }

  function agentsTab() {
    const list = st.agents.map(a => {
      const o = offerState(a);
      if (o.offered && st.pluginOn === false) o.text = 'ready — offered once the plugin is on';
      const model = st.options?.models.find(m => m.id === a.model)?.label || a.model;
      return `<div class="ap-item ${a.id === st.selected ? 'on' : ''}" data-act="select" data-id="${esc(a.id)}">
        <div class="ap-name">${esc(a.name)}</div>
        <div class="ap-meta">${esc(model)} · ${a.tools.length ? `${a.tools.length} tool${a.tools.length === 1 ? '' : 's'}` : 'no tools'}</div>
        <div class="ap-meta ${o.offered ? 'ap-ok' : a.enabled ? 'ap-warn' : 'ap-dim'}" title="${esc(o.text)}">${o.offered ? '● ' : '○ '}${esc(o.text)}</div></div>`;
    }).join('') || '<div class="ap-dim" style="padding:8px">No agents yet.</div>';
    const left = `<div class="ap-card"><button class="ap-btn primary" data-act="select" data-id="new" style="width:100%;margin-bottom:10px">+ New agent</button>${list}</div>`;
    return `<div class="ap-cols">${left}<div class="ap-card">${editor()}</div></div>`;
  }

  function fieldNotes(field) {
    const errs = (st.errors[field] || []).map(m => `<div class="ap-fielderr">${esc(m)}</div>`).join('');
    const warns = st.warnings.filter(w => w.field === field).map(w => `<div class="ap-fieldwarn">${esc(w.message)}</div>`).join('');
    return errs + warns;
  }

  function editor() {
    if (st.pending) {
      return `<div class="ap-banner warn">This agent has unsaved changes.
        <button class="ap-btn" data-act="discard">Discard them</button><button class="ap-btn" data-act="keep">Keep editing</button></div>`;
    }
    if (!st.form) return `<div class="ap-dim" style="padding:24px 8px">Pick an agent on the left, or create one.<br><br>
      An agent is an assistant the chat can hand one task to. It has its own prompt, its own tools and its own model, and sees nothing but the task it is given.</div>`;
    const o = st.options || { models: [], tools: [], limits: {} };
    const L = o.limits || {};
    const f = st.form;
    const models = o.models.map(m => `<option value="${esc(m.id)}" ${m.id === f.model ? 'selected' : ''}>${esc(m.label)}${m.model && m.id !== 'main' ? ` — ${esc(m.model)}` : ''}${m.configured === false ? ' (not set up)' : ''}</option>`).join('');
    const chosen = o.models.find(m => m.id === f.model);
    const modelNote = chosen?.dataRecipient ? `<div class="ap-fieldwarn">This agent's task, prompt and tool results are sent to ${esc(chosen.dataRecipient)}.</div>` : '';
    const box = (g) => `<div class="ap-group"><h4>${esc(g.plugin)}</h4>${g.tools.map(t => `
      <label class="ap-tool ${t.available ? '' : 'off'}" title="${esc(t.description)}">
        <input type="checkbox" data-tool="${esc(t.name)}" ${f.tools.includes(t.name) ? 'checked' : ''}>
        <span class="ap-tline"><span class="ap-tname">${esc(t.name)}${t.openAccess ? `<span class="ap-tag open" title="${esc(t.openAccess)}">open access</span>` : ''}${t.available ? '' : '<span class="ap-tag offp">plugin off</span>'}</span><small>${esc(firstSentence(t.description))}</small></span>
      </label>`).join('')}</div>`;
    const { shown, folded } = splitGroups(toolGroups(o.tools), f.tools);
    const groups = shown.map(box).join('');
    const fold = folded.length
      ? `<details class="ap-fold" ${st.foldOpen ? 'open' : ''}><summary>Plugin off: ${esc(folded.map(g => g.plugin).join(', '))} — ${folded.reduce((n, g) => n + g.tools.length, 0)} tools you can pick now and use once the plugin is on</summary><div class="ap-tools">${folded.map(box).join('')}</div></details>`
      : '';
    const unknown = f.tools.filter(t => !o.tools.some(x => x.name === t));
    const isNew = st.selected === 'new';
    return `
      ${(st.errors.form || []).map(m => `<div class="ap-banner warn">${esc(m)}</div>`).join('')}
      <label class="ap-l">Name <span class="ap-count" data-count="name" data-max="${L.name || 40}"></span></label>
      <input type="text" data-field="name" value="${esc(f.name)}" placeholder="e.g. Researcher" maxlength="${(L.name || 40) + 20}">
      ${fieldNotes('name')}
      <label class="ap-l">Description <span class="ap-count" data-count="description" data-max="${L.description || 500}"></span></label>
      <textarea data-field="description" rows="2" placeholder="What it does and when to use it, in one or two sentences">${esc(f.description)}</textarea>
      <div class="ap-hint">The chat reads only this to decide when to hand this agent a task.</div>
      ${fieldNotes('description')}
      <div class="ap-row">
        <div><label class="ap-l">Model</label><select data-field="model">${models}</select>${modelNote}${fieldNotes('model')}</div>
        <div class="ap-row">
          <div><label class="ap-l">Tool rounds (${L.maxRounds?.min ?? 1}–${L.maxRounds?.max ?? 20})</label><input type="number" data-field="maxRounds" value="${esc(f.maxRounds)}" min="${L.maxRounds?.min ?? 1}" max="${L.maxRounds?.max ?? 20}">${fieldNotes('maxRounds')}</div>
          <div><label class="ap-l">Answer length, chars</label><input type="number" data-field="resultChars" value="${esc(f.resultChars)}" min="${L.resultChars?.min ?? 500}" max="${L.resultChars?.max ?? 40000}" step="500">${fieldNotes('resultChars')}</div>
        </div>
      </div>
      <div class="ap-hint">Tool rounds: how many times it may call tools before it must answer. Answer length: the most the chat receives back (${L.resultChars?.min ?? 500}–${L.resultChars?.max ?? 40000}); a longer answer is cut at the last full line.</div>
      <label class="ap-check"><input type="checkbox" data-field="tellLimits" ${f.tellLimits ? 'checked' : ''}> Tell the agent its limits</label>
      <div class="ap-hint">On: the app adds both limits to the agent's prompt, so it can fit its answer and plan its tool calls. Off: the limits are still enforced, the agent just isn't told.</div>
      ${fieldNotes('tellLimits')}
      ${(() => { const t = thinkState(chosen, f.think); return `<label class="ap-check" style="${t.can ? '' : 'opacity:.55;cursor:default'}"><input type="checkbox" data-field="think" ${f.think ? 'checked' : ''} ${t.can || f.think ? '' : 'disabled'}> Think — let the model reason before it answers</label><div class="ap-hint" data-think-note>${esc(t.note)}</div>`; })()}
      ${fieldNotes('think')}
      <label class="ap-l">Tools <span class="ap-count" data-count="tools"></span></label>
      <div class="ap-hint">None = an agent that only writes (it can still run on another model). "Open access" tools can run anything your account can.</div>
      ${unknown.length ? `<div class="ap-fielderr">Not a tool any more: ${esc(unknown.join(', '))} — untick it below or it cannot be saved.</div>` : ''}
      ${fieldNotes('tools')}
      <div class="ap-tools">${groups}${unknown.map(t => `<label class="ap-tool"><input type="checkbox" data-tool="${esc(t)}" checked><span>${esc(t)}<span class="ap-tag offp">unknown</span></span></label>`).join('')}</div>
      ${fold}
      <label class="ap-l">Prompt <span class="ap-count" data-count="prompt" data-max="${L.prompt || 20000}"></span></label>
      <textarea class="ap-prompt" data-field="prompt" placeholder="Its instructions: its role, how to work, what to return.">${esc(f.prompt)}</textarea>
      <div class="ap-hint">The app adds the rest itself: that the answer goes back to the chat, and — when it has tools — the tool-call format and its tools.</div>
      ${fieldNotes('prompt')}
      <label class="ap-check"><input type="checkbox" data-field="enabled" ${f.enabled ? 'checked' : ''}> On — the chat may call it</label>
      <div class="ap-actions" id="ap-actions"></div>
      ${isNew ? '' : '<div class="ap-hint">Saved as data/agents/' + esc(st.selected) + '.md — you can also edit that file by hand.</div>'}`;
  }

  function renderActions() {
    const el = panel.querySelector('#ap-actions');
    if (!el || !st.form) return;
    const isNew = st.selected === 'new';
    el.innerHTML = `<button class="ap-btn primary" data-act="save" ${st.saving || (!dirty() && !isNew) ? 'disabled' : ''}>${st.saving ? 'Saving…' : isNew ? 'Create agent' : 'Save'}</button>
      ${dirty() && !isNew ? '<button class="ap-btn" data-act="revert">Revert</button>' : ''}
      ${dirty() ? '<span class="ap-dirty">Unsaved changes</span>' : ''}
      <span style="flex:1"></span>
      ${isNew ? '' : `<button class="ap-btn danger ${st.deleteArmed ? 'armed' : ''}" data-act="delete">${st.deleteArmed ? 'Delete? Click again' : 'Delete'}</button>`}`;
  }

  function updateCounters() {
    if (!st.form) return;
    for (const el of panel.querySelectorAll('[data-count]')) {
      const k = el.dataset.count;
      if (k === 'tools') { el.textContent = st.form.tools.length ? `${st.form.tools.length} selected` : 'none selected'; continue; }
      const n = String(st.form[k] || '').length, max = Number(el.dataset.max);
      el.textContent = `${n.toLocaleString('en-US')} / ${max.toLocaleString('en-US')}`;
      el.classList.toggle('over', n > max);
    }
  }

  function runsTab() {
    const rows = st.runs.map(r => `<tr class="ap-run ${r.id === st.runId ? 'on' : ''}" data-act="run" data-id="${esc(r.id)}">
      <td>${runIcon(r)}</td><td>${esc(r.agent)}</td><td class="ap-dim">${esc(new Date(r.startedAt).toLocaleString())}</td>
      <td>${secs(r.elapsedMs ?? r.durationMs)}</td><td>${r.rounds}</td><td>${r.toolCalls}${r.failedCalls ? ` <span class="ap-warn">(${r.failedCalls} failed)</span>` : ''}</td>
      <td class="ap-dim">${esc(r.model?.label || '')}</td><td class="ap-dim" style="max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(r.task)}</td></tr>`).join('');
    const list = st.runs.length
      ? `<table><tr><th></th><th>Agent</th><th>Started</th><th>Time</th><th>Rounds</th><th>Tool calls</th><th>Model</th><th>Task</th></tr>${rows}</table>`
      : '<div class="ap-dim">No agent runs since the app started. Older runs are in logs/agent-runs_*.jsonl.</div>';
    return `<div class="ap-card">${list}<div class="ap-hint" style="margin-top:8px">The last 50 runs since the app started; every finished run is also a line in logs/agent-runs_YYYY-MM-DD.jsonl.</div></div>
      ${st.run ? `<div class="ap-card" style="margin-top:14px">${runDetail(st.run)}</div>` : ''}`;
  }

  function runDetail(r) {
    const rows = runRows(r).map(row => `<tr><td>${esc(row.t)}</td><td class="ap-${row.tone}">${esc(row.text)}${row.result ? `<details><summary>result</summary><pre>${esc(row.result)}</pre></details>` : row.dropped ? ' <span class="ap-dim">(result dropped: the run had too many events)</span>' : ''}</td></tr>`).join('');
    return `<div style="display:flex;gap:12px;align-items:baseline;flex-wrap:wrap"><strong style="color:#e4e4e7">${runIcon(r)} ${esc(r.agent)}</strong>
      <span class="ap-dim">${esc(r.id)} · ${esc(r.status)} · ${secs(r.elapsedMs ?? r.durationMs)} · ${plural(r.rounds, 'round')} · ${plural(r.toolCalls, 'tool call')}${r.conversationId ? ` · chat ${esc(r.conversationId.slice(0, 8))}` : ''}</span></div>
      <label class="ap-l">Task</label><pre>${esc(r.task)}</pre>
      ${r.answer != null ? `<label class="ap-l">Answer (${(r.answerChars ?? 0).toLocaleString('en-US')} chars${r.truncated ? ', cut to the agent\'s answer length' : ''})</label><pre>${esc(r.answer)}</pre>` : ''}
      ${r.error ? `<div class="ap-fielderr">${esc(r.error)}</div>` : ''}
      <label class="ap-l">Timeline</label><table class="ap-tl">${rows}</table>`;
  }

  // ── events ──────────────────────────────────────────
  let runsTimer = null;
  function setRunsPolling() {
    clearInterval(runsTimer); runsTimer = null;
    if (isOpen() && st.tab === 'runs') {
      const busy = st.runs.some(r => r.status === 'running');
      runsTimer = setInterval(async () => { await loadRuns(); render(); setRunsPolling(); }, busy ? 2000 : 10000);
    }
  }

  async function open() {
    if (!pluginPanel.classList.contains('hidden')) document.getElementById('plugin-config-close')?.click();
    const dash = document.getElementById('llama-dash');
    if (dash && !dash.classList.contains('ld-hidden')) document.getElementById('llama-toggle')?.click();
    panel.classList.remove('ap-hidden');
    render();
    await loadAll();
    if (st.tab === 'runs') await loadRuns();
    render();
    setRunsPolling();
  }
  function close() {
    panel.classList.add('ap-hidden');
    clearInterval(runsTimer); runsTimer = null;
  }

  button.addEventListener('click', (e) => { e.stopPropagation(); isOpen() ? close() : open(); });
  document.getElementById('plugins-toggle')?.addEventListener('click', () => { if (isOpen()) close(); });
  document.getElementById('llama-toggle')?.addEventListener('click', () => { if (isOpen()) close(); });
  document.addEventListener('keydown', (e) => {
    if (!isOpen()) return;
    if (e.key === 'Escape' && !e.defaultPrevented) close();
    if ((e.ctrlKey || e.metaKey) && e.key === 's' && st.tab === 'agents' && st.form) { e.preventDefault(); save(); }
  });

  panel.addEventListener('click', async (e) => {
    const t = e.target.closest('[data-act]');
    if (!t) return;
    const act = t.dataset.act;
    if (act === 'close') return close();
    if (act === 'tab') { st.tab = t.dataset.tab; st.notice = null; if (st.tab === 'runs') await loadRuns(); render(); setRunsPolling(); return; }
    if (act === 'select') return select(t.dataset.id);
    if (act === 'discard') return select(st.pending?.id, { force: true });
    if (act === 'keep') { st.pending = null; return render(); }
    if (act === 'save') return save();
    if (act === 'revert') { st.form = formFromAgent(st.saved); st.errors = {}; return render(); }
    if (act === 'delete') return remove();
    if (act === 'plugin-on') return pluginOn();
    if (act === 'run') { st.runId = t.dataset.id; await loadRuns(); render(); }
  });

  // The "Plugin off" fold stays as the user left it across re-renders (toggle does not bubble).
  panel.addEventListener('toggle', (e) => { if (e.target.matches?.('details.ap-fold')) st.foldOpen = e.target.open; }, true);

  panel.addEventListener('input', (e) => {
    if (!st.form) return;
    const el = e.target;
    if (el.dataset.tool) {
      const name = el.dataset.tool;
      st.form.tools = el.checked ? [...new Set([...st.form.tools, name])] : st.form.tools.filter(x => x !== name);
    } else if (el.dataset.field) {
      const k = el.dataset.field;
      st.form[k] = el.type === 'checkbox' ? el.checked : el.value;
      if (k === 'model') { render(); return; }   // the data note under the select changes
      if (k === 'think') {
        const note = panel.querySelector('[data-think-note]');
        if (note) note.textContent = thinkState(st.options?.models.find(m => m.id === st.form.model), st.form.think).note;
      }
    } else return;
    if (st.notice?.tone === 'ok') { st.notice = null; panel.querySelector('.ap-banner.ok')?.remove(); }
    updateCounters();
    renderActions();
  });

  // Chip dot while any agent runs (agent-runs.js announces starts and ends); Runs tab follows.
  document.addEventListener('agent-runs-change', async (e) => {
    button.classList.toggle('ap-busy', (e.detail?.running || 0) > 0);
    if (isOpen() && st.tab === 'runs') { await loadRuns(); render(); setRunsPolling(); }
  });
  window.addEventListener('beforeunload', (e) => { if (isOpen() && dirty()) { e.preventDefault(); e.returnValue = ''; } });
})();
