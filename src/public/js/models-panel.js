// Models panel — the panel behind the Models button in the top bar: the entries of `.models`
// (llama-servers, Claude models) and their API keys. Data: /api/models (src/routes/models.js).
// Plain script after app.js, inline styles (no Tailwind rebuild), like llama-dashboard.js.
//
// A key is typed here once and never shown again: the server answers its name and a masked hint
// only. The form is drawn from the type's settings as the server lists them (`kinds`), so a new
// model type needs no change here; field names get their words from FIELD_TEXT.
(function () {
  'use strict';

  const button = document.getElementById('models-toggle');
  const pluginPanel = document.getElementById('plugin-config-panel');
  if (!button || !pluginPanel) return;

  const css = `
  #models-panel{position:absolute;inset:0;z-index:40;background:#09090b;overflow-y:auto;padding:40px 24px 32px;color:#d4d4d8;font-size:13px;line-height:1.45}
  #models-panel.mp-hidden{display:none}
  #models-panel .mp-wrap{max-width:1040px;margin:0 auto}
  #models-panel .mp-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;margin-bottom:16px}
  #models-panel h2{font-size:18px;font-weight:600;color:#e4e4e7;margin:0}
  #models-panel .mp-sub{color:#a1a1aa;margin-top:4px;overflow-wrap:anywhere}
  #models-panel .mp-close{color:#71717a;font-size:24px;line-height:1;width:36px;height:36px;border-radius:8px;flex-shrink:0;cursor:pointer}
  #models-panel .mp-close:hover{color:#e4e4e7;background:#3f3f46}
  #models-panel .mp-cols{display:grid;grid-template-columns:minmax(220px,300px) 1fr;gap:12px;align-items:start}
  @media (max-width:760px){#models-panel .mp-cols{grid-template-columns:1fr}}
  #models-panel .mp-card{background:#18181b;border:1px solid #27272a;border-radius:10px;padding:14px 16px;min-width:0}
  #models-panel h3{font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:#71717a;margin:0 0 10px;display:flex;justify-content:space-between;gap:8px;align-items:center}
  #models-panel .mp-item{display:block;width:100%;text-align:left;padding:8px 10px;border-radius:8px;border:1px solid transparent;cursor:pointer;margin-bottom:4px}
  #models-panel .mp-item:hover{background:#27272a}
  #models-panel .mp-item.on{background:#1e1b4b;border-color:#3730a3}
  #models-panel .mp-item b{color:#e4e4e7;font-weight:600}
  #models-panel .mp-item .mp-meta{color:#71717a;font-size:12px;overflow-wrap:anywhere}
  #models-panel .mp-chip{display:inline-block;font-size:10px;border-radius:999px;padding:0 7px;margin-left:6px;vertical-align:1px;border:1px solid}
  #models-panel .mp-chip.use{color:#4ade80;border-color:#166534}
  #models-panel .mp-chip.warn{color:#fbbf24;border-color:#854d0e}
  #models-panel .mp-adds{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
  #models-panel .mp-btn{font-size:12px;color:#c7d2fe;border:1px solid #3f3f46;border-radius:6px;padding:4px 10px;cursor:pointer;background:transparent}
  #models-panel .mp-btn:hover{background:#27272a}
  #models-panel .mp-btn.primary{background:#4f46e5;border-color:#4f46e5;color:#fff}
  #models-panel .mp-btn.primary:hover{background:#4338ca}
  #models-panel .mp-btn.danger{color:#fca5a5;border-color:#7f1d1d}
  #models-panel .mp-btn.danger:hover{background:#450a0a}
  #models-panel .mp-btn[disabled]{opacity:.45;cursor:default;background:transparent}
  #models-panel .mp-btn.primary[disabled]{background:#4f46e5}
  #models-panel .mp-row{display:grid;grid-template-columns:170px 1fr;gap:4px 14px;align-items:start;margin-bottom:10px}
  @media (max-width:560px){#models-panel .mp-row{grid-template-columns:1fr}}
  #models-panel label.mp-l{color:#a1a1aa;padding-top:5px}
  #models-panel .mp-hint{color:#71717a;font-size:12px;margin-top:3px}
  #models-panel input[type=text],#models-panel input[type=number],#models-panel input[type=password],#models-panel select{width:100%;background:#09090b;border:1px solid #3f3f46;border-radius:6px;padding:5px 8px;color:#e4e4e7;font-size:13px}
  #models-panel input:focus,#models-panel select:focus{outline:none;border-color:#6366f1}
  #models-panel input.mp-bad{border-color:#b91c1c}
  #models-panel .mp-err{color:#f87171;font-size:12px;margin-top:3px}
  #models-panel .mp-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px;padding-top:12px;border-top:1px solid #27272a;align-items:center}
  #models-panel .mp-spacer{flex:1}
  #models-panel .mp-alert{border-radius:8px;padding:8px 12px;margin-bottom:10px;border:1px solid}
  #models-panel .mp-alert.warn{background:#422006;border-color:#854d0e;color:#fde68a}
  #models-panel .mp-alert.error{background:#450a0a;border-color:#991b1b;color:#fecaca}
  #models-panel .mp-alert.info{background:#1e1b4b;border-color:#3730a3;color:#c7d2fe}
  #models-panel .mp-alert.ok{background:#052e16;border-color:#166534;color:#bbf7d0}
  #models-panel .mp-alert .mp-btn{margin-left:8px}
  #models-panel .mp-test{margin-top:12px;border-radius:8px;padding:8px 12px;background:#09090b;border:1px solid #27272a}
  #models-panel .mp-ok{color:#4ade80} #models-panel .mp-bad-t{color:#f87171} #models-panel .mp-muted{color:#71717a}
  #models-panel .mp-pick{display:inline-block;font-size:12px;border:1px solid #3f3f46;border-radius:6px;padding:1px 7px;margin:4px 4px 0 0;cursor:pointer;color:#c7d2fe;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  #models-panel .mp-pick:hover{background:#27272a}
  #models-panel code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:#e4e4e7}
  #models-panel table{width:100%;border-collapse:collapse}
  #models-panel td,#models-panel th{text-align:left;padding:6px 8px 6px 0;border-top:1px solid #27272a;vertical-align:top;overflow-wrap:anywhere}
  #models-panel th{color:#71717a;font-weight:500;font-size:12px;border-top:none}
  #models-panel .mp-keys{margin-top:12px}
  `;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  const panel = document.createElement('div');
  panel.id = 'models-panel';
  panel.className = 'mp-hidden slim-scrollbar';
  pluginPanel.parentElement.insertBefore(panel, pluginPanel.nextSibling);

  // Words for the settings, by field name (the server sends the fields and their defaults).
  const FIELD_TEXT = {
    url: ['Address', 'Where the server listens, e.g. http://localhost:8080 (another port for a second server).'],
    model: ['Model', 'The model id. Test lists the ones the key can use: click one to take it.'],
    maxTokens: ['Max answer tokens', 'Per answer, thinking included.'],
    maxCompletionTokens: ['Max answer tokens', 'Per answer, reasoning included. 0 = no cap.'],
    maxContext: ['Context window', 'Tokens the model reads at most (for a llama-server, its running size wins).'],
    promptCache: ['Prompt cache', 'Mark the conversation for caching: later turns cost less.'],
  };

  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const originOf = (url) => { try { return new URL(url).origin; } catch { return null; } };

  const st = {
    data: null,         // GET /api/models
    sel: null,          // selected model id, or null with a new-model form
    form: null,         // { kind, name, id (new models only), fields: {}, secret, apiKey }
    base: '',           // the form as loaded, to tell unsaved changes
    pending: null,      // { id } or { kind }: where to go once unsaved changes are kept or dropped
    test: null,         // { busy } | { ok, model, models, error }
    notice: null,       // { level, text }
    confirmDelete: false,
    keyEdit: null,      // name of the key whose new value is being typed
    loadError: null,
  };

  const kindOf = (kind) => st.data?.kinds.find(k => k.kind === kind);
  const modelOf = (id) => st.data?.models.find(m => m.id === id);
  const broken = () => (st.data?.status?.problems || []).length > 0;
  const dirty = () => !!st.form && JSON.stringify({ ...st.form, apiKey: st.form.apiKey ? 'typed' : '' }) !== st.base;

  // ── data ────────────────────────────────────────────
  async function api(method, path = '', body) {
    const res = await fetch('/api/models' + path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    return json;
  }

  async function load() {
    try {
      st.data = await api('GET');
      st.loadError = null;
    } catch (e) {
      st.loadError = e.message;
    }
  }

  /** The top bar's LLM menu and label (app.js) follow a change made here. */
  function refreshTopBar() {
    if (typeof pollLLM === 'function') pollLLM();
  }

  function formFrom(entry) {
    const info = kindOf(entry.kind);
    const fields = {};
    for (const f of Object.keys(info?.defaults || {})) fields[f] = entry[f] ?? info.defaults[f];
    return { kind: entry.kind, name: entry.name || info?.label || entry.kind, fields, secret: entry.secret || '', apiKey: '' };
  }
  function setForm(form) {
    st.form = form;
    st.base = JSON.stringify({ ...form, apiKey: '' });
    st.test = null; st.confirmDelete = false;
  }

  function select(id, { force = false } = {}) {
    if (!force && dirty() && id !== st.sel) { st.pending = { id }; return render(); }
    st.pending = null; st.notice = null;
    const m = modelOf(id) || st.data?.models[0];
    st.sel = m ? m.id : null;
    if (m) setForm(formFrom(m)); else st.form = null;
    render();
  }
  function startNew(kind, { force = false } = {}) {
    if (!force && dirty()) { st.pending = { kind }; return render(); }
    const info = kindOf(kind);
    if (!info) return;
    st.pending = null; st.notice = null; st.sel = null;
    const taken = new Set(st.data.models.map(m => m.name));
    let name = info.label, n = 2;
    while (taken.has(name)) name = `${info.label} ${n++}`;
    setForm({ kind, name, id: '', fields: { ...info.defaults }, secret: '', apiKey: '' });
    render();
    panel.querySelector('[data-f="name"]')?.select();
  }

  /** The id the server will make from a name (store.js newModelId, without the -2 for a taken one). */
  function idFrom(name) {
    return String(name || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36).replace(/-+$/, '') || 'model';
  }

  /** Where the form's model sends its requests (and its key): its address, else the type's. */
  function formDestination() {
    if (!st.form) return null;
    if (typeof st.form.fields.url === 'string') return originOf(st.form.fields.url);
    return kindOf(st.form.kind)?.destination ?? null;
  }

  function payload() {
    const f = st.form;
    const model = { name: f.name.trim(), ...f.fields, secret: f.secret || null };
    if (st.sel === null) { model.kind = f.kind; if (f.id?.trim()) model.id = f.id.trim(); }
    return { model, apiKey: f.apiKey.trim() || undefined };
  }

  // ── actions ─────────────────────────────────────────
  async function save() {
    if (!st.form || broken()) return;
    try {
      const body = payload();
      let out;
      if (st.sel === null) out = await api('POST', '', body);
      else out = await api('PATCH', '/' + encodeURIComponent(st.sel), body);
      await load();
      st.sel = out.model.id;
      setForm(formFrom(modelOf(st.sel) || out.model));
      st.notice = out.keyDetached
        ? { level: 'warn', text: 'Saved. The address changed, so the key was taken off this model: a key goes only where it was typed for. Type it again to send it to the new address.' }
        : { level: 'ok', text: body.apiKey ? 'Saved. The key is stored in .models and will not be shown again.' : 'Saved.' };
      refreshTopBar();
    } catch (e) {
      st.notice = { level: 'error', text: e.message };
    }
    render();
  }

  async function test() {
    if (!st.form) return;
    st.test = { busy: true }; render();
    try {
      const body = payload();
      if (st.sel !== null) body.id = st.sel;
      body.model.kind = st.form.kind;
      st.test = await api('POST', '/test', body);
    } catch (e) {
      st.test = { ok: false, models: [], error: e.message };
    }
    render();
  }

  async function activate() {
    try {
      const out = await api('POST', '/' + encodeURIComponent(st.sel) + '/activate');
      await load();
      st.notice = { level: 'ok', text: `The app now uses ${out.label}.` };
      refreshTopBar();
    } catch (e) {
      st.notice = { level: 'error', text: e.message };
    }
    render();
  }

  async function remove() {
    try {
      const name = st.form.name;
      const out = await api('DELETE', '/' + encodeURIComponent(st.sel));
      await load();
      st.notice = { level: 'ok', text: `${name} removed.` + (out.orphanedKey ? ` No model uses the key "${out.orphanedKey}" now; remove it under Keys if it is no longer needed.` : '') };
      const keep = st.notice;
      select(st.data.models.find(m => m.active)?.id, { force: true });
      st.notice = keep;
      refreshTopBar();
    } catch (e) {
      st.notice = { level: 'error', text: e.message };
    }
    render();
  }

  async function saveKey(name) {
    const input = panel.querySelector(`[data-key-value="${CSS.escape(name)}"]`);
    try {
      await api('PUT', '/keys/' + encodeURIComponent(name), { value: input?.value || '' });
      st.keyEdit = null;
      await load();
      st.notice = { level: 'ok', text: `The key "${name}" has its new value.` };
      refreshTopBar();
    } catch (e) {
      st.notice = { level: 'error', text: e.message };
    }
    render();
  }

  async function removeKey(name) {
    try {
      await api('DELETE', '/keys/' + encodeURIComponent(name));
      await load();
      st.notice = { level: 'ok', text: `The key "${name}" was removed from .models.` };
    } catch (e) {
      st.notice = { level: 'error', text: e.message };
    }
    render();
  }

  // ── drawing ─────────────────────────────────────────
  function statusAlerts() {
    const s = st.data.status || {};
    let out = '';
    for (const p of s.problems || []) out += `<div class="mp-alert error"><b>.models cannot be read in full</b> — ${esc(p)}<br>Saving is off until the file is fixed by hand (it is read again when it changes; reopen this panel).</div>`;
    for (const w of s.warnings || []) out += `<div class="mp-alert warn">${esc(w)}</div>`;
    if (!s.saved && !(s.problems || []).length) {
      out += `<div class="mp-alert info">No <code>.models</code> yet: the app uses the default llama-server below. Check its address and Save, or add a model. Save creates <code>.models</code> in the app folder (only you can read it; git ignores it).</div>`;
    }
    if (s.migratedFrom?.length) out += `<div class="mp-alert info">Moved here from <code>.env</code> at this start: ${s.migratedFrom.map(k => `<code>${esc(k)}</code>`).join(', ')}. Those lines are gone from <code>.env</code>.</div>`;
    return out;
  }

  function listCard() {
    const items = st.data.models.map(m => {
      const chips = (m.active ? '<span class="mp-chip use">in use</span>' : '')
        + (!m.configured ? '<span class="mp-chip warn">needs a key</span>' : '');
      const key = m.keyHint ? ` · key ${esc(m.keyHint)}` : '';
      return `<button class="mp-item${m.id === st.sel ? ' on' : ''}" data-act="select" data-id="${esc(m.id)}">
        <b>${esc(m.name)}</b>${chips}
        <div class="mp-meta">${esc(kindOf(m.kind)?.label || m.kind)}${m.model ? ' · ' + esc(m.model) : ''} · ${esc(m.destination || '—')}${key}</div>
      </button>`;
    }).join('') || '<div class="mp-muted">No models yet.</div>';
    const adds = st.data.kinds.map(k => `<button class="mp-btn" data-act="new" data-kind="${esc(k.kind)}" ${broken() ? 'disabled' : ''}>+ ${esc(k.label)}</button>`).join('');
    const draft = st.sel === null && st.form
      ? `<div class="mp-item on"><b>${esc(st.form.name || 'New model')}</b><span class="mp-chip warn">not saved</span><div class="mp-meta">${esc(kindOf(st.form.kind)?.label)}</div></div>`
      : '';
    return `<div class="mp-card"><h3>Models</h3>${items}${draft}<div class="mp-adds">${adds}</div></div>`;
  }

  function fieldRow(f, value, def) {
    const [label, hint] = FIELD_TEXT[f] || [f, ''];
    let input;
    if (typeof def === 'boolean') {
      input = `<label style="display:flex;gap:8px;align-items:center;padding-top:5px"><input type="checkbox" data-field="${esc(f)}" ${value ? 'checked' : ''}> on</label>`;
    } else if (typeof def === 'number') {
      input = `<input type="number" min="0" step="1" data-field="${esc(f)}" value="${esc(value)}">`;
    } else {
      input = `<input type="text" spellcheck="false" autocomplete="off" data-field="${esc(f)}" value="${esc(value)}">`;
    }
    const picks = f === 'model' && st.test?.models?.length
      ? `<div>${st.test.models.map(id => `<span class="mp-pick" data-act="pick" data-field="${esc(f)}" data-value="${esc(id)}">${esc(id)}</span>`).join('')}</div>`
      : '';
    return `<div class="mp-row"><label class="mp-l">${esc(label)}</label><div>${input}${hint ? `<div class="mp-hint">${esc(hint)}</div>` : ''}${picks}</div></div>`;
  }

  function keyRow() {
    const f = st.form;
    const dest = formDestination();
    const keys = st.data.keys || [];
    const usable = keys.filter(k => dest && k.sentTo.includes(dest));
    const current = keys.find(k => k.name === f.secret);
    let options = `<option value="">No key</option>`;
    for (const k of usable) options += `<option value="${esc(k.name)}" ${k.name === f.secret ? 'selected' : ''}>${esc(k.name)} (${esc(k.hint)})</option>`;
    let note = '';
    if (current && !usable.includes(current)) {
      options += `<option value="${esc(current.name)}" selected>${esc(current.name)} (${esc(current.hint)}) — not for this address</option>`;
      note = `<div class="mp-err">This key was typed for ${esc(current.sentTo.join(', ') || 'another address')}, not ${esc(dest || 'this address')}: saving takes it off unless you type it again below.</div>`;
    }
    const typed = f.apiKey ? '<div class="mp-hint mp-ok">A new key will be stored on Save (and used instead of the one chosen above).</div>' : '';
    return `<div class="mp-row"><label class="mp-l">API key</label><div>
      <select data-f="secret">${options}</select>${note}
      <input type="password" data-f="apiKey" autocomplete="new-password" spellcheck="false" placeholder="Or paste a new key" value="${esc(f.apiKey)}" style="margin-top:6px">
      ${typed}
      <div class="mp-hint">Stored in <code>.models</code> and never shown again, only its last 4 characters. A stored key is offered only for the address it was typed for${dest ? ` (here: <code>${esc(dest)}</code>)` : ''}. Leave it empty if the server needs no key.</div>
    </div></div>`;
  }

  function testBox() {
    const t = st.test;
    if (!t) return '';
    if (t.busy) return '<div class="mp-test mp-muted">Testing…</div>';
    const head = t.ok
      ? `<span class="mp-ok">✓ Answers.</span>${t.model ? ` Model: <code>${esc(t.model)}</code>.` : ''}`
      : '<span class="mp-bad-t">✗ Does not answer.</span>';
    const list = t.models?.length
      ? `<div class="mp-muted" style="margin-top:4px">Offers ${t.models.length === 1 ? 'one model' : `${t.models.length} models`}: ${t.models.slice(0, 40).map(m => `<code>${esc(m)}</code>`).join(', ')}${t.models.length > 40 ? ', …' : ''}</div>`
      : '';
    const err = t.error ? `<div class="mp-bad-t" style="margin-top:4px">${esc(t.error)}</div>` : '';
    return `<div class="mp-test">${head}${list}${err}</div>`;
  }

  function formCard() {
    const f = st.form;
    if (!f) return `<div class="mp-card mp-muted">Add a model to start.</div>`;
    const info = kindOf(f.kind);
    const saved = st.sel !== null ? modelOf(st.sel) : null;
    const rows = Object.entries(info?.defaults || {}).map(([k, def]) => fieldRow(k, f.fields[k], def)).join('');
    const title = saved ? esc(saved.name) : `New ${esc(info?.label || f.kind)} model`;
    const idLine = saved ? `<span class="mp-muted" style="text-transform:none;letter-spacing:0;font-weight:400">id <code>${esc(saved.id)}</code> — agents name it; it does not change</span>` : '';
    const del = st.confirmDelete
      ? `<span class="mp-err" style="margin:0">Remove ${esc(saved?.name)}?</span><button class="mp-btn danger" data-act="delete-yes">Remove</button><button class="mp-btn" data-act="delete-no">Cancel</button>`
      : `<button class="mp-btn danger" data-act="delete" ${!saved || saved.active || broken() ? 'disabled' : ''} title="${saved?.active ? 'The model in use cannot be removed: switch to another first' : ''}">Remove</button>`;
    return `<div class="mp-card">
      <h3><span>${title}</span>${idLine}</h3>
      <div class="mp-row"><label class="mp-l">Name</label><div><input type="text" data-f="name" value="${esc(f.name)}"><div class="mp-hint">What the LLM menu shows.</div></div></div>
      ${saved ? '' : `<div class="mp-row"><label class="mp-l">Id</label><div><input type="text" data-f="id" spellcheck="false" autocomplete="off" placeholder="${esc(idFrom(f.name))}" value="${esc(f.id || '')}"><div class="mp-hint">How agents name this model; it cannot change later. Leave it empty to use the one shown, or type the id an agent asks for ("not in Models").</div></div></div>`}
      ${rows}
      ${keyRow()}
      ${testBox()}
      <div class="mp-actions">
        <button class="mp-btn primary" data-act="save" ${broken() || (!dirty() && saved && st.data.status?.saved) ? 'disabled' : ''}>Save</button>
        <button class="mp-btn" data-act="test" ${st.test?.busy ? 'disabled' : ''}>Test</button>
        ${saved && !saved.active ? `<button class="mp-btn" data-act="activate" ${dirty() ? 'disabled title="Save first"' : !saved.configured ? 'disabled title="Give it an API key first"' : ''}>Use this model</button>` : ''}
        ${dirty() ? `<button class="mp-btn" data-act="revert">${saved ? 'Undo changes' : 'Cancel'}</button>` : ''}
        <span class="mp-spacer"></span>
        ${del}
      </div>
    </div>`;
  }

  function keysCard() {
    const keys = st.data.keys || [];
    if (!keys.length) return '';
    const name = (id) => modelOf(id)?.name || id;
    const rows = keys.map(k => {
      const editing = st.keyEdit === k.name;
      const actions = editing
        ? `<input type="password" data-key-value="${esc(k.name)}" autocomplete="new-password" placeholder="Paste the new value" style="max-width:240px">
           <button class="mp-btn primary" data-act="key-save" data-key="${esc(k.name)}">Save</button><button class="mp-btn" data-act="key-cancel">Cancel</button>`
        : `<button class="mp-btn" data-act="key-edit" data-key="${esc(k.name)}" ${broken() ? 'disabled' : ''}>New value</button>
           <button class="mp-btn danger" data-act="key-remove" data-key="${esc(k.name)}" ${k.usedBy.length || broken() ? 'disabled title="In use: give its models another key first"' : ''}>Remove</button>`;
      return `<tr><td><code>${esc(k.name)}</code></td><td><code>${esc(k.hint)}</code></td>
        <td>${k.sentTo.length ? k.sentTo.map(d => `<code>${esc(d)}</code>`).join('<br>') : '<span class="mp-muted">nowhere yet</span>'}</td>
        <td>${k.usedBy.length ? k.usedBy.map(id => esc(name(id))).join(', ') : '<span class="mp-muted">unused</span>'}</td>
        <td style="white-space:nowrap">${actions}</td></tr>`;
    }).join('');
    return `<div class="mp-card mp-keys"><h3>Keys</h3>
      <table><tr><th>Name</th><th>Key</th><th>Sent to</th><th>Used by</th><th></th></tr>${rows}</table>
      <div class="mp-hint" style="margin-top:8px">A new value replaces the key everywhere it is used (e.g. after rotating it in the Claude Console).</div></div>`;
  }

  function render() {
    if (!isOpen()) return;
    const focus = document.activeElement && panel.contains(document.activeElement) ? focusKey(document.activeElement) : null;
    const head = `<div class="mp-head"><div><h2>Models</h2>
      <div class="mp-sub">The models the app can use and their API keys, kept in <code>${esc(st.data?.status?.file || '.models')}</code>.</div></div>
      <button class="mp-close" data-act="close" title="Close (Esc)">×</button></div>`;
    if (st.loadError) { panel.innerHTML = `<div class="mp-wrap">${head}<div class="mp-alert error">Could not load the models: ${esc(st.loadError)}</div></div>`; return; }
    if (!st.data) { panel.innerHTML = `<div class="mp-wrap">${head}<div class="mp-muted">Loading…</div></div>`; return; }
    const pending = st.pending
      ? `<div class="mp-alert warn">This model has unsaved changes.<button class="mp-btn" data-act="discard">Discard them</button><button class="mp-btn" data-act="keep">Keep editing</button></div>`
      : '';
    const notice = st.notice ? `<div class="mp-alert ${esc(st.notice.level)}">${esc(st.notice.text)}</div>` : '';
    panel.innerHTML = `<div class="mp-wrap">${head}${statusAlerts()}${pending}${notice}
      <div class="mp-cols">${listCard()}<div>${formCard()}${keysCard()}</div></div></div>`;
    if (focus) restoreFocus(focus);
  }

  // Redrawing replaces the inputs: keep the caret where the user was typing.
  function focusKey(el) {
    const key = el.dataset.f ? `[data-f="${el.dataset.f}"]` : el.dataset.field ? `[data-field="${el.dataset.field}"]` : el.dataset.keyValue ? `[data-key-value="${CSS.escape(el.dataset.keyValue)}"]` : null;
    return key ? { key, start: el.selectionStart, end: el.selectionEnd } : null;
  }
  function restoreFocus({ key, start, end }) {
    const el = panel.querySelector(key);
    if (!el) return;
    el.focus();
    try { if (start != null) el.setSelectionRange(start, end); } catch { /* number inputs have no caret */ }
  }

  // ── open / close ────────────────────────────────────
  const isOpen = () => !panel.classList.contains('mp-hidden');

  /** Opens the panel; `id` selects that model (the LLM menu's "set up" items). */
  async function open(id) {
    if (!pluginPanel.classList.contains('hidden')) document.getElementById('plugin-config-close')?.click();
    const dash = document.getElementById('llama-dash');
    if (dash && !dash.classList.contains('ld-hidden')) document.getElementById('llama-toggle')?.click();
    const agents = document.getElementById('agents-panel');
    if (agents && !agents.classList.contains('ap-hidden')) document.getElementById('agents-toggle')?.click();
    panel.classList.remove('mp-hidden');
    st.notice = null; st.pending = null; st.keyEdit = null;
    render();
    await load();
    if (st.data) {
      const keepDraft = st.sel === null && dirty() && !id;
      if (!keepDraft) select(id || (modelOf(st.sel) ? st.sel : st.data.models.find(m => m.active)?.id), { force: true });
    }
    render();
  }
  function close() {
    panel.classList.add('mp-hidden');
  }

  button.addEventListener('click', (e) => { e.stopPropagation(); isOpen() ? close() : open(); });
  for (const other of ['plugins-toggle', 'llama-toggle', 'agents-toggle']) {
    document.getElementById(other)?.addEventListener('click', () => { if (isOpen()) close(); });
  }
  document.addEventListener('keydown', (e) => {
    if (!isOpen()) return;
    if (e.key === 'Escape' && !e.defaultPrevented) {
      if (st.confirmDelete || st.keyEdit) { st.confirmDelete = false; st.keyEdit = null; render(); return; }
      close();
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); save(); }
  });

  // Typing updates the form without a redraw (the input keeps its state); a redraw follows only
  // where something else shown depends on it (the Save button, the key list for a new address).
  panel.addEventListener('input', (e) => {
    const t = e.target;
    if (!st.form) return;
    if (t.dataset.f === 'name') st.form.name = t.value;
    else if (t.dataset.f === 'id') st.form.id = t.value;
    else if (t.dataset.f === 'apiKey') st.form.apiKey = t.value;
    else if (t.dataset.field) {
      const def = kindOf(st.form.kind)?.defaults[t.dataset.field];
      st.form.fields[t.dataset.field] = typeof def === 'boolean' ? t.checked
        : typeof def === 'number' ? (t.value === '' ? '' : Number(t.value)) : t.value;
    } else return;
    // Save follows at once (a click right after typing must not meet a disabled button).
    const saveBtn = panel.querySelector('[data-act="save"]');
    if (saveBtn && !broken() && dirty()) saveBtn.disabled = false;
    scheduleRender();
  });
  panel.addEventListener('change', (e) => {
    if (e.target.dataset.f === 'secret' && st.form) { st.form.secret = e.target.value; render(); }
  });
  let renderTimer = null;
  function scheduleRender() {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(render, 400);
  }

  panel.addEventListener('click', async (e) => {
    const t = e.target.closest('[data-act]');
    if (!t) return;
    const act = t.dataset.act;
    clearTimeout(renderTimer);
    if (act === 'close') return close();
    if (act === 'select') return select(t.dataset.id);
    if (act === 'new') return startNew(t.dataset.kind);
    if (act === 'discard') {
      const p = st.pending;
      return p?.kind ? startNew(p.kind, { force: true }) : select(p?.id, { force: true });
    }
    if (act === 'keep') { st.pending = null; return render(); }
    if (act === 'save') return save();
    if (act === 'test') return test();
    if (act === 'activate') return activate();
    if (act === 'revert') {
      if (st.sel === null) return select(st.data.models.find(m => m.active)?.id, { force: true });
      setForm(formFrom(modelOf(st.sel))); st.notice = null; return render();
    }
    if (act === 'pick') { st.form.fields[t.dataset.field] = t.dataset.value; return render(); }
    if (act === 'delete') { st.confirmDelete = true; return render(); }
    if (act === 'delete-no') { st.confirmDelete = false; return render(); }
    if (act === 'delete-yes') return remove();
    if (act === 'key-edit') { st.keyEdit = t.dataset.key; render(); panel.querySelector(`[data-key-value="${CSS.escape(t.dataset.key)}"]`)?.focus(); return; }
    if (act === 'key-cancel') { st.keyEdit = null; return render(); }
    if (act === 'key-save') return saveKey(t.dataset.key);
    if (act === 'key-remove') return removeKey(t.dataset.key);
  });

  window.ModelsPanel = { open, close };
})();
