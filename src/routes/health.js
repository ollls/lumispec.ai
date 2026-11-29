import { Router } from 'express';
import slotsService from '../services/slots.js';
import config from '../config.js';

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

const LLM_BACKENDS = {
  llama:  { label: 'llama.cpp', configured: () => !!config.llama.baseUrl },
  claude: { label: 'Claude',   configured: () => !!config.claude.apiKey },
};

async function pingBackend(id) {
  if (id === 'claude') {
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': config.claude.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({ model: config.claude.model, max_tokens: 1, messages: [] }),
      signal: AbortSignal.timeout(5000),
    });
    return resp.status !== 401 && resp.status !== 403;
  }
  // llama
  const resp = await fetch(`${config.llama.baseUrl}/health`, {
    signal: AbortSignal.timeout(3000),
  });
  return resp.ok;
}

router.get('/llm', async (_req, res) => {
  const id = config.llm.backend;
  const label = LLM_BACKENDS[id]?.label || id;
  const backends = Object.entries(LLM_BACKENDS).map(([bid, b]) => ({
    id: bid, label: b.label, configured: b.configured(), active: bid === id,
  }));
  try {
    const ok = await pingBackend(id);
    res.json({ ok, backend: label, backends });
  } catch {
    res.json({ ok: false, backend: label, backends });
  }
});

router.post('/llm', (req, res) => {
  const { backend } = req.body;
  if (!LLM_BACKENDS[backend]) {
    return res.status(400).json({ error: `Unknown backend: ${backend}` });
  }
  if (!LLM_BACKENDS[backend].configured()) {
    return res.status(400).json({ error: `${LLM_BACKENDS[backend].label} requires configuration` });
  }
  config.llm.backend = backend;
  res.json({ backend, label: LLM_BACKENDS[backend].label });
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
