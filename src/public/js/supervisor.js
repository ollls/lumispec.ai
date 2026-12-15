/**
 * The Supervisor (routes/supervisor.js), as one component used in two places: the Supervisor tab
 * of the Agents panel (next to Timeline) and its pop-out window (supervisor.html?conversation=ID).
 * One button, "What's new": the Supervisor app agent looks at the period since the last answer and
 * reports. Each command it runs is one line while it runs; every answer is kept, oldest at the top.
 *
 *   const view = SupervisorView.mount(hostElement, { conversationId, popOut: true, page: false });
 *   view.setConversation(id)   // the panel follows the chat's open conversation (not while a look runs)
 *   view.reload()
 *
 * 2026-12-14: moved from its own window into the Agents panel (tab next to Timeline) — the review
 * next to the facts it reviews; the window stays as the pop-out, for a second screen.
 */
(() => {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const md = (s) => (window.marked && window.DOMPurify ? DOMPurify.sanitize(marked.parse(String(s || ''))) : `<pre>${esc(s)}</pre>`);
  // Local time; the date too when it is not today.
  const when = (t) => {
    const d = new Date(t);
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString()} ${time}`;
  };
  // One command, one line, as short as it can say what it does: no "cd <project> &&", the app's
  // API address as "API", spaces collapsed; the line ends with … where the view cuts it.
  const short = (cmd) => String(cmd || '')
    .replace(/^\s*cd\s+\S+\s*&&\s*/, '')
    .replace(/https?:\/\/(127\.0\.0\.1|localhost):\d+\/api/g, 'API')
    .replace(/\s+/g, ' ').trim();

  // Scoped styles: in the panel it shares the page with the whole app.
  const CSS = `
  .svv { color: #d4d4d8; font-size: 13px; line-height: 1.5; }
  .svv .sv-bar { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; padding: 2px 0 10px; }
  .svv .sv-title { font-size: 14px; font-weight: 600; color: #e4e4e7; margin: 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
  .svv .sv-title small { color: #71717a; font-weight: 400; margin-left: 8px; font-size: 12px; }
  .svv .sv-model { color: #a1a1aa; font-size: 12px; }
  .svv button { padding: 5px 12px; border: 0; border-radius: 6px; background: #3f3f46; color: #e4e4e7; font: inherit; font-weight: 600; cursor: pointer; }
  .svv button.primary { background: #4f46e5; }
  .svv button.armed { background: #991b1b; }
  .svv button.sv-pop { padding: 5px 9px; font-weight: 400; }
  .svv button:disabled { opacity: .45; cursor: default; }
  .svv .sv-next { flex-basis: 100%; color: #71717a; font-size: 12px; }
  .svv .sv-problem { display: none; margin: 0 0 10px; padding: 8px 12px; border-radius: 8px; background: #422006; border: 1px solid #854d0e; color: #fde68a; }
  .svv .sv-empty { color: #71717a; padding: 24px 0; text-align: center; }
  .svv .sv-entry { border: 1px solid #27272a; border-radius: 10px; margin: 0 0 12px; background: #111113; }
  .svv .sv-entry.live { border-color: #3730a3; }
  .svv .sv-entry.failed { border-color: #7f1d1d; }
  .svv .sv-head { padding: 7px 12px; color: #a1a1aa; font-size: 12px; border-bottom: 1px solid #27272a; display: flex; gap: 10px; flex-wrap: wrap; }
  .svv .sv-head b { color: #e4e4e7; }
  .svv .sv-cmds { padding: 6px 12px; border-bottom: 1px solid #27272a; }
  .svv .sv-cmds summary { cursor: pointer; color: #71717a; font-size: 12px; }
  .svv .sv-cmd { font: 12px/1.6 ui-monospace, Menlo, Consolas, monospace; color: #a1a1aa; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .svv .sv-cmd .mark { display: inline-block; width: 1.4em; color: #6366f1; }
  .svv .sv-cmd .mark.bad { color: #f87171; }
  .svv .sv-cmd .note { color: #71717a; margin-left: 8px; }
  .svv .sv-answer { padding: 4px 14px 8px; }
  .svv .sv-answer h1, .svv .sv-answer h2, .svv .sv-answer h3 { font-size: 14px; color: #e4e4e7; margin: 12px 0 6px; font-weight: 600; }
  .svv .sv-answer p, .svv .sv-answer li { color: #d4d4d8; margin: 4px 0; }
  .svv .sv-answer ul, .svv .sv-answer ol { padding-left: 20px; list-style: revert; }
  .svv .sv-answer code { font: 12px ui-monospace, monospace; background: #27272a; padding: 1px 4px; border-radius: 4px; }
  .svv .sv-answer pre code { display: block; padding: 8px; overflow: auto; }
  .svv .sv-answer strong { color: #f4f4f5; }
  .svv .sv-status { padding: 8px 14px; color: #a5b4fc; font-size: 12px; }
  .svv .sv-err { padding: 8px 14px; color: #fca5a5; }
  .svv.page .sv-bar { position: sticky; top: 0; z-index: 2; padding: 10px 18px; background: #18181b; border-bottom: 1px solid #27272a; }
  .svv.page .sv-title { font-size: 15px; }
  .svv.page .sv-problem { margin: 14px 18px 0; }
  .svv.page .sv-list { max-width: 1000px; margin: 0 auto; padding: 12px 18px 60px; }
  .svv.page .sv-entry { margin: 14px 0; }`;
  function addStyle() {
    if (document.getElementById('svv-style')) return;
    const s = document.createElement('style');
    s.id = 'svv-style'; s.textContent = CSS;
    document.head.appendChild(s);
  }

  function cmdHtml(c) {
    const done = c.output != null || c.error != null || c.denied;
    const bad = c.error != null || c.denied || c.timedOut || (c.exitCode != null && c.exitCode !== 0);
    const note = c.error != null ? 'error' : c.denied ? 'refused' : c.timedOut ? 'timed out' : c.exitCode ? `exit ${c.exitCode}` : '';
    return `<div class="sv-cmd" title="${esc(c.command)}"><span class="mark ${bad ? 'bad' : ''}">${done ? (bad ? '✗' : '✓') : '…'}</span>${esc(short(c.command))}${note ? `<span class="note">${esc(note)}</span>` : ''}</div>`;
  }
  function entryHtml(e, { live = false, status = '', error = '' } = {}) {
    const cmds = e.commands || [];
    const head = `<div class="sv-head"><b>${esc(when(e.from))} – ${esc(when(e.to))}</b>${e.model ? `<span>${esc(e.model)}</span>` : ''}${e.rounds ? `<span>${e.rounds} round${e.rounds === 1 ? '' : 's'}</span>` : ''}${e.ended && e.ended !== 'answer' ? `<span>ended: ${esc(e.ended)}</span>` : ''}${e.runId ? `<span>run ${esc(e.runId)}</span>` : ''}</div>`;
    // While it runs: the lines themselves. Once the report is there: folded under one line.
    const lines = cmds.map(cmdHtml).join('');
    const c = live && !e.answer ? (cmds.length ? `<div class="sv-cmds">${lines}</div>` : '')
      : cmds.length ? `<details class="sv-cmds"><summary>${cmds.length} command${cmds.length === 1 ? '' : 's'}</summary>${lines}</details>` : '';
    return `${head}${c}${e.answer ? `<div class="sv-answer">${md(e.answer)}</div>` : ''}${status ? `<div class="sv-status">${esc(status)}</div>` : ''}${error ? `<div class="sv-err">${esc(error)}</div>` : ''}`;
  }

  function mount(host, { conversationId = '', popOut = false, page = false } = {}) {
    addStyle();
    host.classList.add('svv');
    if (page) host.classList.add('page');
    host.innerHTML = `<div class="sv-bar">
        <h1 class="sv-title">Supervisor</h1>
        <span class="sv-model"></span>
        <button class="sv-go primary" disabled title="Look at what happened since the last answer, and report">What's new</button>
        <button class="sv-clear" style="display:none" title="Remove the reports. The next What's new still starts where the last report ended.">Clear</button>
        <button class="sv-stop" style="display:none" title="Stop this look: nothing is saved, and the next click covers the same period">Stop</button>
        ${popOut ? '<button class="sv-pop" title="Open in its own window — beside the chat or on another screen">⧉</button>' : ''}
        <div class="sv-next"></div>
      </div>
      <div class="sv-problem"></div>
      <div class="sv-list"><div class="sv-empty">Loading…</div></div>`;
    const q = (s) => host.querySelector(s);
    const list = q('.sv-list'), go = q('.sv-go'), stop = q('.sv-stop'), clear = q('.sv-clear');
    let id = conversationId;
    let state = null;
    let ctrl = null;

    function render() {
      const s = state;
      if (page) document.title = `Supervisor — ${s.conversation.title || 'conversation'}`;
      q('.sv-title').innerHTML = `Supervisor<small>${esc(s.conversation.title || s.conversation.id)}</small>`;
      q('.sv-model').textContent = s.supervisor.modelLabel ? `${s.supervisor.name} · ${s.supervisor.modelLabel}` : '';
      const p = q('.sv-problem');
      p.style.display = s.supervisor.problem ? 'block' : 'none';
      p.textContent = s.supervisor.problem ? `${s.supervisor.problem} Open Agents → App agents → ${s.supervisor.name}.` : '';
      go.disabled = !!s.supervisor.problem || !!ctrl || s.busy;
      clear.style.display = s.entries.length && !ctrl ? '' : 'none';
      disarm();
      q('.sv-next').textContent = `Next look: since ${when(s.next.from)}${s.next.first ? ' (when the conversation began)' : ' (the last answer)'}`;
      list.innerHTML = s.entries.length
        ? s.entries.map(e => `<div class="sv-entry">${entryHtml(e)}</div>`).join('')
        : '<div class="sv-empty">No answers yet. Click <b>What\'s new</b>: the Supervisor reads the logs since the conversation began and reports.</div>';
    }
    async function load() {
      if (ctrl) return;
      if (!id) {
        state = null; go.disabled = true; clear.style.display = 'none';
        q('.sv-title').textContent = 'Supervisor'; q('.sv-model').textContent = ''; q('.sv-next').textContent = '';
        list.innerHTML = '<div class="sv-empty">Open a conversation in the chat: the Supervisor reports on its agents.</div>';
        return;
      }
      const asked = id;
      const r = await fetch(`/api/supervisor/${encodeURIComponent(id)}`);
      const body = await r.json().catch(() => ({}));
      if (asked !== id || ctrl) return;   // switched, or a look started, meanwhile
      if (!r.ok) { list.innerHTML = `<div class="sv-err">${esc(body.error || r.statusText)}</div>`; go.disabled = true; return; }
      state = body;
      render();
    }
    // The element that scrolls: the panel in the app, the page in the window.
    const scrollParent = () => {
      for (let el = host.parentElement; el; el = el.parentElement) {
        const o = getComputedStyle(el).overflowY;
        if ((o === 'auto' || o === 'scroll') && el.scrollHeight > el.clientHeight) return el;
      }
      return document.scrollingElement;
    };

    async function whatsNew() {
      if (ctrl || !state) return;
      ctrl = new AbortController();
      const runFor = id;
      go.disabled = true; stop.style.display = ''; clear.style.display = 'none';
      list.querySelector('.sv-empty')?.remove();
      const box = document.createElement('div');
      box.className = 'sv-entry live';
      list.appendChild(box);
      const live = { from: state.next.from, to: new Date().toISOString(), commands: [], model: state.supervisor.modelLabel };
      let status = 'Starting…', error = '';
      const draw = () => { box.innerHTML = entryHtml(live, { live: true, status, error }); };
      draw();
      if (host.isConnected) box.scrollIntoView({ block: 'end' });
      const keepEnd = () => {
        if (!host.isConnected) return;
        const sp = scrollParent();
        if (sp.scrollTop + sp.clientHeight >= sp.scrollHeight - 160) box.scrollIntoView({ block: 'end' });
      };
      let saved = false;
      try {
        const r = await fetch(`/api/supervisor/${encodeURIComponent(runFor)}/whats-new`, { method: 'POST', signal: ctrl.signal });
        if (!r.ok) { const b = await r.json().catch(() => ({})); throw new Error(b.error || r.statusText); }
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
            const line = chunk.split('\n').find(l => l.startsWith('data: '));
            if (!line) continue;
            let m; try { m = JSON.parse(line.slice(6)); } catch { continue; }
            if (m.type === 'start') { Object.assign(live, { from: m.from, to: m.to, runId: m.runId, model: m.model }); status = 'Looking…'; }
            else if (m.type === 'round') { live.rounds = m.round; status = `Round ${m.round} of ${state.supervisor.maxRounds}…`; }
            else if (m.type === 'command' || m.type === 'output') {
              const k = live.commands.findIndex(c => c.call === m.call);
              const { type, ...c } = m;
              if (k >= 0) live.commands[k] = { ...live.commands[k], ...c }; else live.commands.push(c);
            } else if (m.type === 'entry') { Object.assign(live, m.entry); status = ''; saved = true; }
            else if (m.type === 'error') { if (m.entry) Object.assign(live, m.entry); status = ''; error = m.error; }
            draw(); keepEnd();
          }
        }
      } catch (err) {
        status = '';
        error = err.name === 'AbortError' ? 'Stopped. Nothing was saved: the next click covers the same period.' : (err.message || String(err));
        draw();
      } finally {
        ctrl = null;
        stop.style.display = 'none';
        box.classList.remove('live');
        if (error) box.classList.add('failed');
        if (saved) { await load(); if (host.isConnected) list.lastElementChild?.scrollIntoView({ block: 'start' }); }
        else { go.disabled = !!state?.supervisor.problem; }
      }
    }

    // Clear asks with a second click (the reports are deleted); it disarms by itself after 4 s.
    let armed = null;
    function disarm() { clearTimeout(armed); armed = null; clear.classList.remove('armed'); clear.textContent = 'Clear'; }
    clear.addEventListener('click', async () => {
      if (!armed) {
        clear.classList.add('armed'); clear.textContent = 'Clear? Click again';
        armed = setTimeout(disarm, 4000);
        return;
      }
      disarm();
      const r = await fetch(`/api/supervisor/${encodeURIComponent(id)}/entries`, { method: 'DELETE' });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) { list.insertAdjacentHTML('beforeend', `<div class="sv-err">${esc(body.error || r.statusText)}</div>`); return; }
      await load();
    });
    go.addEventListener('click', whatsNew);
    stop.addEventListener('click', () => ctrl?.abort());
    q('.sv-pop')?.addEventListener('click', () => {
      if (!id) return;
      window.open(`/supervisor.html?conversation=${encodeURIComponent(id)}`, `supervisor-${id}`)?.focus();
    });
    load();
    return {
      // The panel follows the chat; a look that runs keeps its conversation until it ends.
      setConversation(next) { if ((next || '') !== id && !ctrl) { id = next || ''; load(); } },
      reload: load,
      get running() { return !!ctrl; },
    };
  }

  window.SupervisorView = { mount };

  // The pop-out window: supervisor.html has <div id="supervisor-page">.
  const pageHost = document.getElementById('supervisor-page');
  if (pageHost) {
    const view = mount(pageHost, { conversationId: new URLSearchParams(location.search).get('conversation') || '', page: true });
    // The model may be picked in the chat window meanwhile: re-read when this window comes back.
    addEventListener('focus', () => view.reload());
  }
})();
