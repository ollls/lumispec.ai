/**
 * "Agents only" beside the message box (2026-12-14): the same setting as the Agents card in Plugins
 * (plugin-agents.js `agentsOnly`), not a per-turn flag — it is saved in data/plugins.json and holds
 * for every conversation until switched again, in either place. Shown only while the Agents plugin
 * is on. Read again on focus and after a click in the Plugins panel, so the two never disagree for long.
 */
(() => {
  const label = document.getElementById('agents-only-toggle-label');
  const box = document.getElementById('agents-only-toggle');
  if (!label || !box) return;
  let saving = false;

  async function read() {
    if (saving) return;
    try {
      const g = (await (await fetch('/api/plugins')).json()).find(p => p.group === 'agents');
      label.style.display = g?.enabled ? '' : 'none';
      box.checked = !!g?.config?.agentsOnly;
    } catch {}
  }
  box.addEventListener('change', async () => {
    const want = box.checked;
    saving = true;
    try {
      const r = await fetch('/api/plugins/agents/toggle', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ config: { agentsOnly: want } }),
      });
      if (!r.ok) box.checked = !want;   // not saved: show what holds
    } catch { box.checked = !want; } finally { saving = false; }
  });
  read();
  addEventListener('focus', read);
  document.addEventListener('click', (e) => { if (e.target.closest?.('#plugin-config-panel')) setTimeout(read, 800); });
  setInterval(read, 30000);
})();
