/**
 * The Supervisor window (supervisor.html?conversation=ID; routes/supervisor.js). One button, "What's
 * new": the Supervisor app agent looks at the period since the last answer and reports. Each command
 * it runs is shown with its output as it runs; every answer is kept, oldest at the top, so the window
 * can be scrolled after the run and reopened after a restart.
 */
(() => {
  const id = new URLSearchParams(location.search).get('conversation') || '';
  const $ = (s) => document.getElementById(s);
  const list = $('list'), go = $('go'), stop = $('stop'), clear = $('clear');
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const md = (s) => (window.marked && window.DOMPurify ? DOMPurify.sanitize(marked.parse(String(s || ''))) : `<pre>${esc(s)}</pre>`);
  // Local time; the date too when it is not today.
  const when = (t) => {
    const d = new Date(t);
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString()} ${time}`;
  };
  let state = null;
  let ctrl = null;

  // One command, one line, as short as it can say what it does: no "cd <project> &&", the app's
  // API address as "API", spaces collapsed; the line ends with … where the window cuts it.
  const short = (cmd) => String(cmd || '')
    .replace(/^\s*cd\s+\S+\s*&&\s*/, '')
    .replace(/https?:\/\/(127\.0\.0\.1|localhost):\d+\/api/g, 'API')
    .replace(/\s+/g, ' ').trim();
  function cmdHtml(c) {
    const done = c.output != null || c.error != null || c.denied;
    const bad = c.error != null || c.denied || c.timedOut || (c.exitCode != null && c.exitCode !== 0);
    const note = c.error != null ? 'error' : c.denied ? 'refused' : c.timedOut ? 'timed out' : c.exitCode ? `exit ${c.exitCode}` : '';
    return `<div class="cmd" title="${esc(c.command)}"><span class="mark ${bad ? 'bad' : ''}">${done ? (bad ? '✗' : '✓') : '…'}</span>${esc(short(c.command))}${note ? `<span class="note">${esc(note)}</span>` : ''}</div>`;
  }
  function entryHtml(e, { live = false, status = '', error = '' } = {}) {
    const cmds = e.commands || [];
    const head = `<div class="head"><b>${esc(when(e.from))} – ${esc(when(e.to))}</b>${e.model ? `<span>${esc(e.model)}</span>` : ''}${e.rounds ? `<span>${e.rounds} round${e.rounds === 1 ? '' : 's'}</span>` : ''}${e.ended && e.ended !== 'answer' ? `<span>ended: ${esc(e.ended)}</span>` : ''}${e.runId ? `<span>run ${esc(e.runId)}</span>` : ''}</div>`;
    // While it runs: the lines themselves. Once the report is there: folded under one line.
    const lines = cmds.map(cmdHtml).join('');
    const c = live && !e.answer ? (cmds.length ? `<div class="cmds">${lines}</div>` : '')
      : cmds.length ? `<details class="cmds"><summary>${cmds.length} command${cmds.length === 1 ? '' : 's'}</summary>${lines}</details>` : '';
    return `${head}${c}${e.answer ? `<div class="answer">${md(e.answer)}</div>` : ''}${status ? `<div class="status">${esc(status)}</div>` : ''}${error ? `<div class="err">${esc(error)}</div>` : ''}`;
  }
  function render() {
    const s = state;
    document.title = `Supervisor — ${s.conversation.title || 'conversation'}`;
    $('title').innerHTML = `Supervisor<small>${esc(s.conversation.title || s.conversation.id)}</small>`;
    $('model').textContent = s.supervisor.modelLabel ? `${s.supervisor.name} · ${s.supervisor.modelLabel}` : '';
    const p = $('problem');
    p.style.display = s.supervisor.problem ? 'block' : 'none';
    p.textContent = s.supervisor.problem ? `${s.supervisor.problem} Open Agents → App agents → ${s.supervisor.name} in the chat window.` : '';
    go.disabled = !!s.supervisor.problem || !!ctrl || s.busy;
    clear.style.display = s.entries.length && !ctrl ? '' : 'none';
    disarm();
    $('next').textContent = `Next look: since ${when(s.next.from)}${s.next.first ? ' (when the conversation began)' : ' (the last answer)'}`;
    list.innerHTML = s.entries.length
      ? s.entries.map(e => `<div class="entry">${entryHtml(e)}</div>`).join('')
      : '<div class="empty">No answers yet. Click <b>What\'s new</b>: the Supervisor reads the logs since the conversation began and reports.</div>';
  }
  async function load() {
    if (!id) { list.innerHTML = '<div class="empty">Open this window from the chat: the eye icon in the top bar.</div>'; return; }
    const r = await fetch(`/api/supervisor/${encodeURIComponent(id)}`);
    const body = await r.json().catch(() => ({}));
    if (!r.ok) { list.innerHTML = `<div class="err">${esc(body.error || r.statusText)}</div>`; go.disabled = true; return; }
    state = body;
    render();
  }

  async function whatsNew() {
    if (ctrl) return;
    ctrl = new AbortController();
    go.disabled = true; stop.style.display = ''; clear.style.display = 'none';
    list.querySelector('.empty')?.remove();
    const box = document.createElement('div');
    box.className = 'entry live';
    list.appendChild(box);
    const live = { from: state.next.from, to: new Date().toISOString(), commands: [], model: state.supervisor.modelLabel };
    let status = 'Starting…', error = '';
    const draw = () => { box.innerHTML = entryHtml(live, { live: true, status, error }); };
    draw();
    box.scrollIntoView({ block: 'end' });
    const keepEnd = () => { if (innerHeight + scrollY >= document.body.scrollHeight - 160) box.scrollIntoView({ block: 'end' }); };
    let saved = false;
    try {
      const r = await fetch(`/api/supervisor/${encodeURIComponent(id)}/whats-new`, { method: 'POST', signal: ctrl.signal });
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
      if (saved) { await load(); list.lastElementChild?.scrollIntoView({ block: 'start' }); }
      else { go.disabled = !!state.supervisor.problem; }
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
    if (!r.ok) { list.insertAdjacentHTML('beforeend', `<div class="err">${esc(body.error || r.statusText)}</div>`); return; }
    await load();
  });
  go.addEventListener('click', whatsNew);
  stop.addEventListener('click', () => ctrl?.abort());
  // The model may be picked in the chat window meanwhile: re-read when this window comes back.
  addEventListener('focus', () => { if (!ctrl) load(); });
  load();
})();
