/**
 * The Supervisor icon in the top bar (the window: supervisor.html, js/supervisor.js). Part of the
 * Agents plugin: shown only while it is on. A click opens — or brings to the front — the Supervisor
 * window of the conversation open now: one window per conversation (its name), beside the chat or on
 * another screen. The dot shows while that conversation's turn runs (the chat or its agents).
 */
(() => {
  const btn = document.getElementById('supervisor-toggle');
  if (!btn) return;
  const css = document.createElement('style');
  css.textContent = '#supervisor-toggle .sv-dot{display:none;width:6px;height:6px;border-radius:999px;background:#818cf8;margin-left:4px;animation:sv-pulse 1.2s infinite}'
    + '#supervisor-toggle.sv-busy .sv-dot{display:inline-block}@keyframes sv-pulse{0%,100%{opacity:1}50%{opacity:.3}}';
  document.head.appendChild(css);
  const current = () => (typeof state !== 'undefined' ? state.currentConversationId : null);   // app.js

  async function checkPlugin() {
    try {
      const groups = await (await fetch('/api/plugins')).json();
      // The whole box, not just the button: an empty box still takes its place in the bar's gaps.
      (btn.closest('#supervisor-icon') || btn).style.display = groups.find(g => g.group === 'agents')?.enabled ? '' : 'none';
    } catch {}
  }
  function checkBusy() {
    const id = current();
    const busy = !!id && typeof liveStreams !== 'undefined' && liveStreams.has(id);   // app.js: the turns in flight
    btn.classList.toggle('sv-busy', busy);
  }
  btn.addEventListener('click', () => {
    const id = current();
    if (!id) { btn.title = 'Supervisor — open a conversation first'; return; }
    const w = window.open(`/supervisor.html?conversation=${encodeURIComponent(id)}`, `supervisor-${id}`);
    w?.focus();
  });
  checkPlugin();
  setInterval(checkBusy, 1500);
  // The Agents plugin may be switched in the Plugins panel: look again now and then, and on focus.
  setInterval(checkPlugin, 30000);
  addEventListener('focus', checkPlugin);
  document.addEventListener('click', (e) => { if (e.target.closest?.('#plugin-config-panel')) setTimeout(checkPlugin, 800); });
})();
