import { Router } from 'express';
import slotsService from '../services/slots.js';
import { clientFor, backendOptions, selectBackend } from '../services/models/index.js';

const router = Router();

router.get('/', async (_req, res) => {
  const health = await slotsService.checkHealth();
  if (health.status === 'error') {
    return res.status(502).json(health);
  }
  res.json(health);
});

router.get('/internet', async (_req, res) => {
  try {
    const resp = await fetch('https://1.1.1.1/cdn-cgi/trace', {
      signal: AbortSignal.timeout(3000),
    });
    res.json({ ok: resp.ok });
  } catch {
    res.json({ ok: false });
  }
});


// ── LLM backend switcher ────────────────────────────
// The list, the labels, "configured" and the ping are the model clients' (services/models/); the
// switch itself is selectBackend(). Nothing here knows which backends exist.

router.get('/llm', async (_req, res) => {
  const model = clientFor();
  const backends = backendOptions().map(({ id, client }) => ({
    id, label: client.backendLabel, configured: client.configured(), active: client === model,
  }));
  res.json({ ok: await model.ping(), backend: model.backendLabel, backends });
});

router.post('/llm', (req, res) => {
  const out = selectBackend(req.body?.backend);
  if (out.error) return res.status(out.status).json({ error: out.error });
  res.json(out);
});

// Live check of the Browser Search engines: one real query per engine through the extension,
// judged by checkEngine() in plugin-browser.js. POST because it opens hidden tabs in the user's
// Chrome. Body: { engines?: string[], query?: string, pages?: boolean } — `pages` returns each
// loaded page (scripts/check-engines.mjs --save refreshes the test fixtures from them).
router.post('/browser-engines', async (req, res) => {
  try {
    const { checkEngines } = await import('../tools/plugin-browser.js');
    const body = req.body || {};
    const engines = Array.isArray(body.engines) ? body.engines.filter(e => typeof e === 'string').slice(0, 10) : undefined;
    const query = typeof body.query === 'string' && body.query.trim() ? body.query.trim().slice(0, 200) : undefined;
    res.json({ engines: await checkEngines({ engines, query, keepPage: body.pages === true }) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Experimental-branch probe: what the Browser Search extension gets back from one address (hidden
// tab) or from one of the user's open tabs (read in place), before any parser is written for a
// site. The page is saved under logs/browser-debug/ and only a summary is returned.
// Body: { tabs: true } → open tabs · { tabId } → read that tab · { url, settleMs?, retryDelays?, actions? } → hidden fetch.
router.post('/browser-probe', async (req, res) => {
  try {
    const { default: bridge } = await import('../services/browserBridge.js');
    const { mkdir, writeFile } = await import('fs/promises');
    const { resolve, dirname } = await import('path');
    const { fileURLToPath } = await import('url');
    const body = req.body || {};
    if (body.tabs) return res.json({ tabs: (await bridge.listTabs()).map(t => ({ id: t.id, title: t.title, url: t.url, current: t.current })) });
    const page = Number.isInteger(body.tabId)
      ? await bridge.readTab(body.tabId)
      : await bridge.fetchPage(String(body.url), { ...(Number.isFinite(body.settleMs) ? { settleMs: body.settleMs } : {}), ...(Array.isArray(body.retryDelays) ? { retryDelays: body.retryDelays } : {}), ...(Array.isArray(body.actions) ? { actions: body.actions } : {}), timeoutMs: 90000 });
    const dir = resolve(dirname(fileURLToPath(import.meta.url)), '../../logs/browser-debug');
    await mkdir(dir, { recursive: true });
    let host = 'page';
    try { host = new URL(page.url).hostname.replace(/[^a-z0-9.-]/gi, ''); } catch { /* keep the default */ }
    const file = resolve(dir, `probe-${host}-${new Date().toISOString().replace(/[:.]/g, '-')}.html`);
    await writeFile(file, page.html, 'utf-8');
    if (typeof page.text === 'string') await writeFile(file.replace(/\.html$/, '.txt'), page.text, 'utf-8');
    const { html, text, ...meta } = page;
    res.json({ ...meta, htmlChars: html.length, file, textStart: (text || '').slice(0, 1500) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
