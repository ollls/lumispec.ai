// Browser bridge — WebSocket endpoint the Lumispec Browser Search Chrome extension
// (extension/) connects to. The extension runs searches and page loads in a hidden tab of
// the user's real browser and sends parsed results back. One extension connection at a
// time; a newer connection (extension reloaded) replaces the older one.
//
// Attached to the main Express HTTP server at /ws/browser (same port as the UI), so the
// endpoint is live whenever the server runs — the extension can connect before the
// Browser Search plugin is even enabled, and the status dot goes green as soon as it does.
//
// The extension is engine-agnostic: it only loads a URL in a hidden tab and returns the
// rendered HTML. Search-engine URLs and result parsing live in tools/plugin-browser.js.
//
// Protocol (JSON text frames):
//   ext → srv  { type: 'hello', version, capabilities: ['fetch', 'tabs', 'read', 'resolve', 'act', 'navigate'], ua }
//   srv → ext  { type: 'fetch',  id, url, maxChars?, settleMs?, retryDelays?, openTabs?, reuseTabId?, navigateTabId?, resolveLinks?, actions? }
//   ext → srv  { type: 'result', id, page: { title, url, html, htmlChars, text, textSource, textChars, domChars, wall, wallText?, truncated, reads }, ms, openTabs?, tab?, reused? }
//   srv → ext  { type: 'tabs',   id }                      → { type: 'result', id, tabs: [...] }
//   srv → ext  { type: 'read',   id, tabId, maxChars? }    → { type: 'result', id, page, tab, ms }
//   ext → srv  { type: 'error',  id, message }
// `tabs` / `read` are Tab Fetch (docs/TAB_FETCH.md): the user's own open tabs, listed and read in
// place. The extension never navigates or closes them; policy (toggles, confirmation) is the
// plugin's. Extensions before 0.7.0 do not advertise the capabilities and the methods reject.
// `resolveLinks: { selector, limit? }` (capability 'resolve', 0.8.0+): the extension follows the
// matching same-site redirect links in hidden frames, cancels each navigation and writes the
// destination on the link as data-resolved-href; the page carries `links: { asked, resolved, ms }`.
// `actions: [{ require } | { select, value } | { click }]` (capability 'act', 0.9.0+): steps the
// extension performs on the page in its own hidden tab before reading it; the page carries
// `actions: { asked, done, error? }`. The extension refuses them together with reuseTabId — nothing
// is clicked in a tab the user opened. tools/plugin-amazon.js is the only caller.
// Liveness uses WebSocket protocol-level ping/pong (browsers answer automatically).

import { WebSocketServer } from 'ws';
import { randomUUID } from 'node:crypto';
import config from '../config.js';
import { webSocketOriginAllowed } from './localGuard.js';

const PATH = '/ws/browser';
const HEARTBEAT_MS = 30000;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

class BrowserBridge {
  #wss = null;
  #socket = null;
  #hello = null;
  #pending = new Map(); // id → { resolve, reject, timer }
  #heartbeat = null;
  lastSeen = null;        // Date of last message/pong from the extension
  lastConnected = null;   // Date of last successful connection
  everConnected = false;

  get connected() {
    return !!this.#socket && this.#socket.readyState === this.#socket.OPEN;
  }

  get info() {
    return {
      connected: this.connected,
      everConnected: this.everConnected,
      lastSeen: this.lastSeen?.toISOString() || null,
      lastConnected: this.lastConnected?.toISOString() || null,
      extension: this.#hello ? { version: this.#hello.version, capabilities: this.#hello.capabilities || [] } : null,
      pending: this.#pending.size,
      path: PATH,
    };
  }

  /** @param {import('node:http').Server} server */
  attach(server) {
    if (this.#wss) return;
    this.#wss = new WebSocketServer({
      server,
      path: PATH,
      verifyClient: ({ req }, done) => {
        // Loopback only: anything that can reach this socket can drive the user's browser.
        const addr = req.socket.remoteAddress || '';
        if (!LOOPBACK.has(addr)) return done(false, 403, 'Loopback connections only');
        // A web page in the user's browser connects from loopback too: only the extension may.
        if (!webSocketOriginAllowed(req.headers.origin)) {
          console.warn(`[browser-bridge] refused a connection from ${req.headers.origin}`);
          return done(false, 403, 'Only the Browser Search extension may connect');
        }
        const token = config.browserSearch.token;
        if (token) {
          const url = new URL(req.url, 'http://localhost');
          if (url.searchParams.get('token') !== token) return done(false, 401, 'Bad token');
        }
        done(true);
      },
    });
    this.#wss.on('connection', (ws) => this.#onConnection(ws));
    this.#wss.on('error', (err) => console.error(`[browser-bridge] server error: ${err.message}`));
    this.#heartbeat = setInterval(() => this.#pingAlive(), HEARTBEAT_MS);
    this.#heartbeat.unref?.();
    console.log(`[browser-bridge] listening on ws://localhost:${config.port}${PATH}${config.browserSearch.token ? ' (token required)' : ''}`);
  }

  close() {
    clearInterval(this.#heartbeat);
    this.#rejectAll(new Error('Bridge closed'));
    try { this.#socket?.close(1001, 'server shutdown'); } catch {}
    this.#wss?.close();
    this.#wss = null;
  }

  #onConnection(ws) {
    if (this.#socket && this.#socket !== ws) {
      console.log('[browser-bridge] new extension connection replaces the previous one');
      this.#rejectAll(new Error('Extension reconnected'));
      try { this.#socket.close(1000, 'replaced by newer connection'); } catch {}
    }
    this.#socket = ws;
    this.#hello = null;
    this.everConnected = true;
    this.lastConnected = new Date();
    this.lastSeen = new Date();
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; this.lastSeen = new Date(); });
    ws.on('message', (data) => this.#onMessage(ws, data));
    ws.on('close', (code, reason) => {
      if (this.#socket === ws) {
        this.#socket = null;
        this.#rejectAll(new Error('Browser extension disconnected'));
        console.log(`[browser-bridge] extension disconnected (${code}${reason ? ' ' + reason : ''})`);
      }
    });
    ws.on('error', (err) => console.warn(`[browser-bridge] socket error: ${err.message}`));
    console.log('[browser-bridge] extension connected');
  }

  #onMessage(ws, data) {
    if (ws !== this.#socket) return;
    this.lastSeen = new Date();
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    switch (msg.type) {
      case 'hello':
        this.#hello = msg;
        console.log(`[browser-bridge] extension v${msg.version} — capabilities: ${(msg.capabilities || []).join(', ') || 'none advertised'}`);
        return;
      case 'pong':
        return;
      case 'result':
      case 'error': {
        const p = this.#pending.get(msg.id);
        if (!p) return;
        this.#pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.type === 'error') p.reject(new Error(msg.message || 'Extension reported an error'));
        else p.resolve(msg);
        return;
      }
      default:
        console.warn(`[browser-bridge] unknown message type "${msg.type}"`);
    }
  }

  #pingAlive() {
    const ws = this.#socket;
    if (!ws) return;
    if (ws.isAlive === false) {
      console.warn('[browser-bridge] extension missed heartbeat — dropping connection');
      ws.terminate();
      return;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }

  #rejectAll(err) {
    for (const p of this.#pending.values()) { clearTimeout(p.timer); p.reject(err); }
    this.#pending.clear();
  }

  #request(payload, timeoutMs) {
    if (!this.connected) return Promise.reject(new Error('Browser extension not connected'));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`Browser extension did not answer within ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      try {
        this.#socket.send(JSON.stringify({ id, ...payload }));
      } catch (err) {
        this.#pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  /** Whether the connected extension advertised a capability ('fetch' | 'tabs' | 'read' | 'resolve' | 'act' | 'navigate'). */
  hasCapability(name) {
    return this.connected && Array.isArray(this.#hello?.capabilities) && this.#hello.capabilities.includes(name);
  }

  /**
   * Load a URL in a hidden tab and return the rendered page.
   * @param {string} url
   * @param {{ maxChars?: number, settleMs?: number, retryDelays?: number[], openTabs?: boolean, reuseTabId?: number }} [opts]
   *   settleMs: wait after load before the first read (client-rendered pages);
   *   retryDelays: extra waits while the page is still a bot wall / thin ([] = read once);
   *   openTabs: also report the user's open tabs on the same host (`openTabs` on the result);
   *   reuseTabId: read that user tab in place instead of opening a hidden one (`tab`, `reused` on the result);
   *   navigateTabId: load the address in that user tab (same site only) instead of a hidden one — the user sees it
   *     load; the tab is not activated or closed (`tab`, `navigated` on the result; needs capability 'navigate', 0.10.0+);
   *   resolveLinks: { selector, limit? } — resolve redirect links before the page is read (`links` on the result);
   *   actions: steps performed on the page before it is read (`actions` on the result; needs capability 'act');
   *   timeoutMs: wait this long instead of BROWSER_SEARCH_TIMEOUT_MS (a page with actions loads twice).
   * @returns {Promise<{ title: string, url: string, html: string, text?: string, textChars: number, domChars?: number, wall: boolean, wallText?: string, ms: number, openTabs?: object[], tab?: object, reused?: boolean }>}
   */
  async fetchPage(url, opts = {}) {
    const { timeoutMs, ...rest } = opts;
    if (rest.actions?.length && !this.hasCapability('act')) throw new Error(this.connected ? 'The connected extension cannot act on pages — reload it at chrome://extensions (0.9.0 or later)' : 'Browser extension not connected');
    if (Number.isFinite(rest.navigateTabId)) {
      if (rest.actions?.length) throw new Error('Actions are never performed in a tab the user opened');
      if (!this.hasCapability('navigate')) throw new Error(this.connected ? 'The connected extension cannot load pages in your open tabs — reload it at chrome://extensions (0.10.0 or later)' : 'Browser extension not connected');
    }
    const msg = await this.#request({ type: 'fetch', url, ...rest }, Number.isFinite(timeoutMs) ? timeoutMs : config.browserSearch.timeoutMs);
    if (!msg.page || typeof msg.page.html !== 'string') throw new Error('Extension returned no page content');
    const out = { ...msg.page, ms: msg.ms };
    if (Array.isArray(msg.openTabs)) out.openTabs = msg.openTabs;
    if (msg.tab) out.tab = msg.tab;
    if (msg.reused) out.reused = true;
    if (msg.navigated) out.navigated = true;
    return out;
  }

  /**
   * The user's open web tabs (the extension's own excluded).
   * @returns {Promise<Array<{ id: number, windowId: number, active: boolean, current: boolean, title: string, url: string, lastAccessed: number|null, discarded: boolean }>>}
   */
  async listTabs() {
    if (!this.hasCapability('tabs')) throw new Error(this.connected ? 'The connected extension predates Tab Fetch — reload it at chrome://extensions' : 'Browser extension not connected');
    const msg = await this.#request({ type: 'tabs' }, Math.min(config.browserSearch.timeoutMs, 10000));
    return Array.isArray(msg.tabs) ? msg.tabs : [];
  }

  /**
   * Read one of the user's tabs in place (no navigation, reload, activation or close).
   * @param {number} tabId
   * @param {{ maxChars?: number }} [opts]
   * @returns {Promise<{ title: string, url: string, html: string, text?: string, textChars: number, ms: number, tab: object }>}
   */
  async readTab(tabId, opts = {}) {
    if (!this.hasCapability('read')) throw new Error(this.connected ? 'The connected extension predates Tab Fetch — reload it at chrome://extensions' : 'Browser extension not connected');
    const msg = await this.#request({ type: 'read', tabId, ...opts }, config.browserSearch.timeoutMs);
    if (!msg.page || typeof msg.page.html !== 'string') throw new Error('Extension returned no page content');
    return { ...msg.page, ms: msg.ms, tab: msg.tab || null };
  }
}

const bridge = new BrowserBridge();
export default bridge;
