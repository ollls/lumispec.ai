// Lumispec Browser Search — MV3 service worker.
//
// The extension is deliberately engine-agnostic. It does ONE thing for the server: open a
// URL in a hidden (inactive) tab of the user's real browser, wait for it to render, return
// the live DOM's HTML plus a few generic hints (text length, bot-wall flag), close the tab.
// Which URL to open (DuckDuckGo, Google, Bing, …) and how to parse the result page is the
// server's business (src/tools/plugin-browser.js), so adding or fixing a search engine never
// requires reloading this extension.
//
// Protocol (JSON text frames over one WebSocket):
//   ext → srv  { type: 'hello', version, capabilities: ['fetch', 'tabs', 'read', 'resolve', 'act', 'navigate'], ua }
//   srv → ext  { type: 'fetch', id, url, maxChars?, settleMs?, retryDelays?, openTabs?, reuseTabId?, navigateTabId?, resolveLinks?, actions? }
//   ext → srv  { type: 'result', id, page: { title, url, html, htmlChars, text, textSource, textChars, domChars, wall, wallText?, truncated, reads }, ms, openTabs?, tab?, reused? }
//     html is the live DOM minus script/style/noscript/template/svg (the server discards those
//     anyway, and on Gmail / NYT they were 75-100% of the bytes); htmlChars is the raw size.
//     text is document.body.innerText — the page as laid out on screen, hidden elements excluded,
//     one line per visual row — which backs web_fetch's view: "text" (web apps such as mail or
//     dashboards, whose markup is mostly machinery and hidden labels).
//     resolveLinks: { selector, limit? } — before the DOM is serialized, find out where each
//     matching same-site link leads and write it on the link as data-resolved-href (see
//     resolveLinks() below); the page then carries links: { asked, resolved, ms }.
//     actions: [{ require: selector } | { select: selector, value } | { click: selector }] — steps
//     the server wants performed on the page it asked for, in the extension's OWN hidden tab, once
//     it has rendered (see runActions() below). The page returned is the one on screen afterwards
//     and carries actions: { asked, done, error? }. Never accepted together with reuseTabId:
//     nothing is ever clicked or changed in a tab the user opened.
//   srv → ext  { type: 'tabs', id }
//   ext → srv  { type: 'result', id, tabs: [{ id, windowId, active, current, title, url, lastAccessed, discarded }] }
//   srv → ext  { type: 'read', id, tabId, maxChars? }
//   ext → srv  { type: 'result', id, page: { …same as fetch… }, tab: { id, windowId, active, current, title, url, lastAccessed }, ms }
//   ext → srv  { type: 'error', id, message }
//   srv → ext  { type: 'ping', id }   →   ext → srv  { type: 'pong', id }
//
// Tab Fetch (docs/TAB_FETCH.md): `tabs` lists the user's own open tabs and `read` reads one of
// them in place — the user prepares the page (login, filters, scrolling), the model reads it.
// Reading never navigates, reloads, activates or closes a tab. The extension's own transient
// tabs are never listed or readable. `fetch { openTabs: true }` additionally reports the user's
// open tabs on the requested host, and `fetch { reuseTabId }` reads that tab instead of opening
// a hidden one; whether to do either is the server's policy (card toggles), not the extension's.

const DEFAULTS = {
  serverUrl: 'ws://localhost:3000/ws/browser',
  token: '',
  enabled: true,
};

const PAGE_LOAD_TIMEOUT_MS = 20000;         // hard cap on waiting for the tab
const LOAD_PROBE_AFTER_MS = 4000;           // after this, accept an "interactive" page with real text
const LOAD_PROBE_EVERY_MS = 1500;
const FETCH_SETTLE_MS = 800;                // let client-rendered pages paint after "complete"
const FETCH_RETRY_DELAYS_MS = [3000, 4000]; // extra waits while the page is still thin or a bot wall
const FETCH_MIN_TEXT_CHARS = 200;           // below this the page is "thin": nothing has rendered yet
// A page past the thin line is read until its visible text stops growing. Server-rendered pages
// settle on the first probe (~0.6 s); progressive apps (Gmail paints its chrome first and the
// message list seconds later — 444 chars accepted as final on 2026-10-31) keep the loop alive.
const FETCH_STABLE_PROBE_MS = 600;          // gap between two text-length reads
const FETCH_STABLE_MAX_MS = 6000;           // give up waiting for stability after this
const FETCH_STABLE_MIN_GROWTH = 40;         // chars; smaller changes (clocks, counters) count as settled
const FETCH_MIN_VISIBLE_SHARE = 0.1;        // below this share of DOM text on screen, the page is still painting
const FETCH_MAX_CHARS_DEFAULT = 4_000_000;  // applies to the stripped HTML, so only content can hit it
const FETCH_TEXT_MAX_CHARS = 400_000;       // cap on the rendered innerText sent alongside
const RESOLVE_LINKS_MAX = 20;                // links resolved per page, whatever the server asks
const RESOLVE_LINKS_TIMEOUT_MS = 5000;      // per page, all links in parallel (0.14 s measured for 8)
const ACTIONS_MAX = 6;                       // steps per page, whatever the server asks
const ACTION_EFFECT_MS = 700;               // after the steps: time for a click to start a navigation
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 30000;

// ── Hidden-tab page loading ─────────────────────────

// Runs inside the page: is the document usable even if the load event never fires? Also the cheap
// probe for the stability loop (text length + wall flag, no HTML serialization).
function probeReady(minChars) {
  try {
    // Readable DOM text: body textContent minus script/style/noscript/template contents, which
    // are text to the DOM but never to the screen (Reuters carries ~1.2M chars of inline JSON).
    function domTextChars() {
      const body = document.body;
      if (!body) return 0;
      let dead = 0;
      for (const el of body.querySelectorAll('script, style, noscript, template')) dead += (el.textContent || '').length;
      return Math.max(0, (body.textContent || '').replace(/\s+/g, ' ').trim().length - dead);
    }
    // On-screen text without relying on layout: walks the DOM and drops subtrees whose computed
    // style hides them (display none, visibility hidden, aria-hidden). innerText only returns
    // text that has layout, and in an inactive tab Chrome skips layout for virtualized lists —
    // Gmail's inbox reported 593 chars of innerText against 24K chars of readable DOM text.
    // Blocks become lines, table/grid cells are joined with " · ".
    function visibleTextWalk(max) {
      const BLOCK = /^(block|flex|grid|table|table-row|table-row-group|table-header-group|table-footer-group|table-caption|list-item|flow-root)$/;
      const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'HEAD', 'IFRAME', 'CANVAS', 'VIDEO', 'AUDIO']);
      const ROW_MAX = 240; // a row is one visual line; Gmail's snippet cell holds far more text than it shows
      const out = [];
      let line = '';
      let total = 0;
      let inRow = false;
      const flush = () => {
        let t = line.replace(/\s+/g, ' ').replace(/( · )+/g, ' · ').replace(/^ · | · $/g, '').trim();
        if (inRow && t.length > ROW_MAX) t = t.slice(0, ROW_MAX - 1) + '…';
        if (t) { out.push(t); total += t.length + 1; }
        line = '';
      };
      const walk = (node) => {
        if (total > max) return;
        if (node.nodeType === 3) { line += node.data; return; }
        if (node.nodeType !== 1 || SKIP.has(node.tagName) || node.getAttribute('aria-hidden') === 'true') return;
        const cs = getComputedStyle(node);
        if (cs.display === 'none' || cs.visibility === 'hidden') return;
        const d = cs.display;
        const role = node.getAttribute('role');
        // A leaf row (no rows nested inside — layout tables such as Hacker News nest them) is one
        // visual line: inner blocks and cells join with " · " instead of breaking.
        const row = !inRow && (d === 'table-row' || role === 'row') && !node.querySelector('tr, [role="row"]');
        const block = node.tagName === 'BR' || BLOCK.test(d);
        const cell = d === 'table-cell' || role === 'gridcell' || role === 'cell' || role === 'columnheader';
        if (row) { flush(); inRow = true; }
        else if (block) { if (inRow) { if (line.trim()) line += ' · '; } else flush(); }
        else if (cell && line.trim()) line += ' · ';
        if (node.tagName !== 'BR') for (const c of node.childNodes) walk(c);
        if (row) { flush(); inRow = false; }
        else if (block && !inRow) flush();
      };
      if (document.body) walk(document.body);
      flush();
      return out.join('\n').slice(0, max);
    }
    let text = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
    // DOM text that is not on screen yet (visibility: hidden, display: none). Gmail keeps its
    // loading shell at ~450 visible chars for several seconds while the inbox rows already sit
    // in the DOM hidden, so "visible text stopped growing" alone settles on the shell.
    const domChars = domTextChars();
    let walked = false;
    if (domChars > 0 && text.length < domChars * 0.1) {
      // innerText may be starved of layout rather than the page unrendered: measure by style.
      text = visibleTextWalk(400000).replace(/\s+/g, ' ').trim();
      walked = true;
    }
    const WALL = /(enable js\b|enable javascript|disable any ad ?blocker|just a moment|checking your browser|verify (that )?you are (a )?human|attention required|access denied|are you a robot|unusual traffic|press and hold)/i;
    const wall = text.length < 1500 && WALL.test(text.slice(0, 2000));
    return { readyState: document.readyState, textChars: text.length, domChars, walked, wall, usable: document.readyState !== 'loading' && text.length >= minChars };
  } catch (e) {
    // Runs inside the page: a thrown error would surface as "returned nothing" (an undefined
    // result), so report it as data instead.
    return { error: `page probe failed: ${(e && e.message) || e}` };
  }
}

/**
 * Resolve when the tab reports status "complete" — or, after LOAD_PROBE_AFTER_MS, as soon as the
 * document is past "loading" and has real text. Pages with never-ending trackers, video or
 * long-polling never reach "complete" (newsroom.amd.com sat for 20 s with the article fully
 * rendered). Rejects only if the hard cap passes with nothing usable.
 */
function waitForTabLoad(tabId, timeoutMs, minChars) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); clearInterval(prober); chrome.tabs.onUpdated.removeListener(onUpdated); fn(v); };
    const timer = setTimeout(async () => {
      // Last chance: take whatever the DOM holds now if it is usable.
      try {
        const [{ result } = {}] = await chrome.scripting.executeScript({ target: { tabId }, func: probeReady, args: [minChars] });
        if (result?.usable) return finish(resolve, 'timeout-usable');
      } catch {}
      finish(reject, new Error(`Page did not finish loading within ${timeoutMs / 1000}s`));
    }, timeoutMs);
    function onUpdated(id, info) {
      if (id === tabId && info.status === 'complete') finish(resolve, 'complete');
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
    let elapsed = 0;
    const prober = setInterval(async () => {
      elapsed += LOAD_PROBE_EVERY_MS;
      if (elapsed < LOAD_PROBE_AFTER_MS || done) return;
      try {
        const [{ result } = {}] = await chrome.scripting.executeScript({ target: { tabId }, func: probeReady, args: [minChars] });
        if (result?.usable) finish(resolve, 'interactive');
      } catch { /* page not scriptable yet (still navigating) — keep waiting */ }
    }, LOAD_PROBE_EVERY_MS);
  });
}

let tabChain = Promise.resolve();

// Tabs this extension created and will close. Never listed, never readable as a user tab.
const ownTabs = new Set();

/** Serialized: one hidden tab at a time keeps us under site rate limits. */
function serialized(fn) {
  const p = tabChain.then(fn, fn);
  tabChain = p.catch(() => {});
  return p;
}

// Runs INSIDE the loaded page (chrome.scripting.executeScript), so it must be self-contained.
// Returns the live DOM after scripts ran, plus generic hints so the caller can tell a
// bot-challenge shell ("Please enable JS…", "Just a moment…") from a real page.
function extractPage(maxChars, textMaxChars) {
  try {
    // Readable DOM text: body textContent minus script/style/noscript/template contents, which
    // are text to the DOM but never to the screen (Reuters carries ~1.2M chars of inline JSON).
    function domTextChars() {
      const body = document.body;
      if (!body) return 0;
      let dead = 0;
      for (const el of body.querySelectorAll('script, style, noscript, template')) dead += (el.textContent || '').length;
      return Math.max(0, (body.textContent || '').replace(/\s+/g, ' ').trim().length - dead);
    }
    // On-screen text without relying on layout: walks the DOM and drops subtrees whose computed
    // style hides them (display none, visibility hidden, aria-hidden). innerText only returns
    // text that has layout, and in an inactive tab Chrome skips layout for virtualized lists —
    // Gmail's inbox reported 593 chars of innerText against 24K chars of readable DOM text.
    // Blocks become lines, table/grid cells are joined with " · ".
    function visibleTextWalk(max) {
      const BLOCK = /^(block|flex|grid|table|table-row|table-row-group|table-header-group|table-footer-group|table-caption|list-item|flow-root)$/;
      const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'HEAD', 'IFRAME', 'CANVAS', 'VIDEO', 'AUDIO']);
      const ROW_MAX = 240; // a row is one visual line; Gmail's snippet cell holds far more text than it shows
      const out = [];
      let line = '';
      let total = 0;
      let inRow = false;
      const flush = () => {
        let t = line.replace(/\s+/g, ' ').replace(/( · )+/g, ' · ').replace(/^ · | · $/g, '').trim();
        if (inRow && t.length > ROW_MAX) t = t.slice(0, ROW_MAX - 1) + '…';
        if (t) { out.push(t); total += t.length + 1; }
        line = '';
      };
      const walk = (node) => {
        if (total > max) return;
        if (node.nodeType === 3) { line += node.data; return; }
        if (node.nodeType !== 1 || SKIP.has(node.tagName) || node.getAttribute('aria-hidden') === 'true') return;
        const cs = getComputedStyle(node);
        if (cs.display === 'none' || cs.visibility === 'hidden') return;
        const d = cs.display;
        const role = node.getAttribute('role');
        // A leaf row (no rows nested inside — layout tables such as Hacker News nest them) is one
        // visual line: inner blocks and cells join with " · " instead of breaking.
        const row = !inRow && (d === 'table-row' || role === 'row') && !node.querySelector('tr, [role="row"]');
        const block = node.tagName === 'BR' || BLOCK.test(d);
        const cell = d === 'table-cell' || role === 'gridcell' || role === 'cell' || role === 'columnheader';
        if (row) { flush(); inRow = true; }
        else if (block) { if (inRow) { if (line.trim()) line += ' · '; } else flush(); }
        else if (cell && line.trim()) line += ' · ';
        if (node.tagName !== 'BR') for (const c of node.childNodes) walk(c);
        if (row) { flush(); inRow = false; }
        else if (block && !inRow) flush();
      };
      if (document.body) walk(document.body);
      flush();
      return out.join('\n').slice(0, max);
    }
    const root = document.documentElement;
    if (!root) return { error: 'Page has no document' };
    const htmlChars = root.outerHTML.length;
    // Serialize a copy without the markup the server deletes before reading: inline scripts
    // (preloaded JSON state), stylesheets, noscript, inert templates and icon SVGs. Gmail's head
    // holds ~1.9M chars of CSS and the old cap fell inside it, so the body never left Chrome.
    const clone = root.cloneNode(true);
    for (const el of clone.querySelectorAll('script, style, noscript, template, svg')) el.remove();
    const html = clone.outerHTML;
    let rendered = document.body?.innerText || '';   // layout text: hidden elements excluded, newlines per visual row
    let text = rendered.replace(/\s+/g, ' ').trim();
    const domChars = domTextChars();
    let textSource = 'innerText';
    if (domChars > 0 && text.length < domChars * 0.1) {
      rendered = visibleTextWalk(textMaxChars);
      text = rendered.replace(/\s+/g, ' ').trim();
      textSource = 'styleWalk';
    }
    const head = text.slice(0, 2000);
    const WALL = /(enable js\b|enable javascript|disable any ad ?blocker|just a moment|checking your browser|verify (that )?you are (a )?human|attention required|access denied|are you a robot|unusual traffic|press and hold)/i;
    const wall = text.length < 1500 && WALL.test(head);
    return {
      title: document.title || '',
      url: location.href,
      html: html.length > maxChars ? html.slice(0, maxChars) : html,
      htmlChars,
      truncated: html.length > maxChars,
      text: rendered.length > textMaxChars ? rendered.slice(0, textMaxChars) : rendered,
      textChars: text.length,
      domChars,
      textSource,
      textSnippet: head.slice(0, 300),
      wall,
      wallText: wall ? head.slice(0, 160) : undefined,
    };
  } catch (e) {
    return { error: `page script failed: ${(e && e.message) || e}` }; // see probeReady
  }
}

/**
 * Runs INSIDE the loaded page, in the page's own world. Some sites replace a link's address with
 * a same-site redirect page that works the destination out in script and then navigates to it
 * (Brave Search since 2026-11-22: every result is /go/v1#<encrypted token>, the address is nowhere
 * in the DOM). For each link matching `selector` whose href is on the page's own origin, this
 * loads the href in an off-screen iframe, waits for the frame to start navigating to another
 * origin, records that address, CANCELS the navigation (the destination site is never contacted)
 * and writes the address on the link as data-resolved-href. Links that already point off-site are
 * left alone. Generic: which links to resolve is the server's choice.
 *
 * Relies on the frame's `load` event (not timers, which Chrome throttles to 1/s in an inactive
 * tab) and on the Navigation API (Chrome 102+). Measured on Brave: 8 links in ~140 ms, 24 of 24.
 */
function resolveLinks(selector, limit, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    let links = [];
    try {
      links = [...document.querySelectorAll(selector)].filter((a) => {
        try { return new URL(a.href, location.href).origin === location.origin; } catch { return false; }
      }).slice(0, limit);
    } catch (e) {
      return resolve({ asked: 0, resolved: 0, ms: 0, error: `bad selector: ${(e && e.message) || e}` });
    }
    if (links.length === 0) return resolve({ asked: 0, resolved: 0, ms: 0 });
    let pending = links.length;
    let resolved = 0;
    const frames = [];
    let finished = false;
    const finishAll = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      for (const f of frames) f.remove();
      resolve({ asked: links.length, resolved, ms: Date.now() - started });
    };
    const timer = setTimeout(finishAll, timeoutMs);
    for (const a of links) {
      const f = document.createElement('iframe');
      f.setAttribute('aria-hidden', 'true');
      f.style.cssText = 'position:fixed;left:-9999px;top:0;width:10px;height:10px;visibility:hidden;border:0';
      let done = false;
      const settle = (url) => {
        if (done) return;
        done = true;
        if (url) { a.setAttribute('data-resolved-href', url); resolved++; }
        f.remove();
        if (--pending === 0) finishAll();
      };
      f.addEventListener('load', () => {
        try {
          const w = f.contentWindow;
          if (!w || w.location.href === 'about:blank') return;
          if (!w.navigation) return settle(null);
          w.navigation.addEventListener('navigate', (e) => {
            let dest;
            try { dest = new URL(e.destination.url); } catch { return; }
            if (dest.origin === location.origin || !/^https?:$/.test(dest.protocol)) return;
            try { e.preventDefault(); } catch {}
            settle(dest.href);
          });
        } catch {
          settle(null); // the frame left for another origin before it could be watched
        }
      });
      frames.push(f);
      f.src = a.href;
      document.body.appendChild(f);
    }
  });
}

/**
 * Runs INSIDE the loaded page. Performs the steps the server listed, in order, and stops at the
 * first one that cannot be done — a missing element is an error, never a guess:
 *   { require: selector }        the element must exist
 *   { select: selector, value }  choose that option of a <select> (it must exist) and fire change
 *   { click: selector }          click the element (it must exist and not be disabled)
 * Selectors come from the server's own tables (the model never writes one), and this only ever
 * runs in a hidden tab this extension opened.
 */
function runActions(steps) {
  const out = { asked: steps.length, done: 0 };
  try {
    for (const step of steps) {
      const selector = step.require || step.select || step.click;
      const el = typeof selector === 'string' && selector ? document.querySelector(selector) : null;
      if (!el) { out.error = `step ${out.done + 1}: nothing matches ${selector}`; return out; }
      if (step.select) {
        const value = String(step.value);
        if (el.tagName !== 'SELECT' || ![...el.options].some(o => o.value === value)) { out.error = `step ${out.done + 1}: ${selector} has no option "${value}"`; return out; }
        el.value = value;
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (step.click) {
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') { out.error = `step ${out.done + 1}: ${selector} is disabled`; return out; }
        el.click();
      }
      out.done++;
    }
    return out;
  } catch (e) {
    out.error = `step ${out.done + 1} failed: ${(e && e.message) || e}`;
    return out;
  }
}

/**
 * Wait for a loaded page to hold its real content: settle, then re-probe while it is a bot wall
 * or thin (retryDelays), then until the visible text stops growing. Returns the number of reads
 * and the last probe.
 */
async function settleProbe(run, { how, settleMs, retryDelays }) {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  // A page accepted before "complete" is still rendering; keep the settle wait in that case.
  await sleep(how === 'complete' ? settleMs : Math.max(settleMs, 500));
  let probe = await run(probeReady, FETCH_MIN_TEXT_CHARS);
  let reads = 1;
  const retries = [...retryDelays];
  let stableBudget = FETCH_STABLE_MAX_MS;
  for (;;) {
    if (probe.wall || probe.textChars < FETCH_MIN_TEXT_CHARS) {
      const delay = retries.shift();
      if (delay === undefined) break;             // thin/walled and out of retries: return as is
      await sleep(delay);
    } else {
      if (stableBudget <= 0) break;
      await sleep(FETCH_STABLE_PROBE_MS);
      stableBudget -= FETCH_STABLE_PROBE_MS;
    }
    const next = await run(probeReady, FETCH_MIN_TEXT_CHARS);
    reads++;
    // Most of the DOM still hidden means the app is mid-paint: keep probing within the budget.
    const stillPainting = next.domChars > 0 && next.textChars < next.domChars * FETCH_MIN_VISIBLE_SHARE;
    const settled = !next.wall && next.textChars >= FETCH_MIN_TEXT_CHARS && !stillPainting
      && Math.abs(next.textChars - probe.textChars) < Math.max(FETCH_STABLE_MIN_GROWTH, next.textChars * 0.02)
      && probe.textChars >= FETCH_MIN_TEXT_CHARS;  // the previous read must also have been a real page
    probe = next;
    if (settled) break;
  }
  return { reads, probe };
}

/**
 * Open `url` in an inactive tab, wait for load + settleMs, then:
 *   - while the page is thin (under FETCH_MIN_TEXT_CHARS of text) or a bot wall, wait each delay
 *     in retryDelays and probe again (same tab — no second load);
 *   - once it has real text, probe every FETCH_STABLE_PROBE_MS until the visible text stops
 *     growing (or FETCH_STABLE_MAX_MS passes), so progressively rendered apps are read after
 *     their content arrives, not after their chrome;
 *   - with `resolveLinks`, resolve the redirect links the server named (see resolveLinks());
 *   - with `actions`, perform the server's steps (see runActions()), then wait for the navigation
 *     or in-page update a click caused;
 *   - then serialize the DOM once. Returns the last read even if never accepted.
 */
function runFetch(url, { maxChars = FETCH_MAX_CHARS_DEFAULT, settleMs = FETCH_SETTLE_MS, retryDelays = FETCH_RETRY_DELAYS_MS, resolveLinks: resolveSpec = null, actions = null } = {}) {
  return serialized(async () => {
    if (!/^https?:\/\//i.test(url || '')) throw new Error(`Invalid URL: ${url}`);
    const started = Date.now();
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const tab = await chrome.tabs.create({ url, active: false });
    ownTabs.add(tab.id);
    const run = async (func, ...args) => {
      const [{ result } = {}] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func, args });
      if (!result) throw new Error('Page script returned nothing');
      if (result.error) throw new Error(result.error);
      return result;
    };
    try {
      const how = await waitForTabLoad(tab.id, PAGE_LOAD_TIMEOUT_MS, FETCH_MIN_TEXT_CHARS);
      const { reads, probe } = await settleProbe(run, { how, settleMs, retryDelays });
      let links = null;
      if (resolveSpec && !probe.wall) {
        // Page world: the frames' Navigation API objects are the page's own. A failure here costs
        // the resolved addresses, never the page.
        try {
          const limit = Math.max(1, Math.min(RESOLVE_LINKS_MAX, Number(resolveSpec.limit) || RESOLVE_LINKS_MAX));
          const [{ result } = {}] = await chrome.scripting.executeScript({
            target: { tabId: tab.id }, world: 'MAIN', func: resolveLinks,
            args: [resolveSpec.selector, limit, RESOLVE_LINKS_TIMEOUT_MS],
          });
          links = result || { asked: 0, resolved: 0, ms: 0, error: 'link resolver returned nothing' };
        } catch (e) {
          links = { asked: 0, resolved: 0, ms: 0, error: e.message };
        }
      }
      let acted = null;
      if (actions && actions.length) {
        if (probe.wall) {
          acted = { asked: actions.length, done: 0, error: 'the page is a bot check, nothing was clicked' };
        } else {
          try {
            const [{ result } = {}] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: runActions, args: [actions.slice(0, ACTIONS_MAX)] });
            acted = result || { asked: actions.length, done: null, error: 'the page left before the steps reported back' };
          } catch (e) {
            // A click that navigates at once can take the frame away under the script.
            acted = { asked: actions.length, done: null, error: `the steps did not report back (${e.message})` };
          }
          // A click either navigates (form submit) or updates the page in place. Give it a moment
          // to start, wait for a navigation to finish, then let the result paint.
          await sleep(ACTION_EFFECT_MS);
          try {
            const now = await chrome.tabs.get(tab.id);
            if (now.status === 'loading') await waitForTabLoad(tab.id, PAGE_LOAD_TIMEOUT_MS, FETCH_MIN_TEXT_CHARS);
          } catch { /* read whatever the tab holds */ }
          await sleep(Math.max(settleMs, 800));
        }
      }
      const page = await run(extractPage, maxChars, FETCH_TEXT_MAX_CHARS);
      page.reads = reads;
      if (links) page.links = links;
      if (acted) page.actions = acted;
      return { page, ms: Date.now() - started };
    } finally {
      ownTabs.delete(tab.id);
      chrome.tabs.remove(tab.id).catch(() => {});
    }
  });
}

// ── The user's own tabs ─────────────────────────────

const isWebUrl = (u) => /^https?:\/\//i.test(u || '');

/** The user's open web tabs, this extension's own excluded. `current` = active tab of the focused window. */
async function listTabs() {
  const all = await chrome.tabs.query({});
  let currentId = null;
  try {
    const [cur] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    currentId = cur?.id ?? null;
  } catch {}
  return all
    .filter(t => Number.isFinite(t.id) && !ownTabs.has(t.id) && isWebUrl(t.url) && !t.incognito)
    .map(t => ({
      id: t.id,
      windowId: t.windowId,
      active: !!t.active,
      current: t.id === currentId,
      title: t.title || '',
      url: t.url || '',
      lastAccessed: Number.isFinite(t.lastAccessed) ? Math.round(t.lastAccessed) : null, // Chrome 121+
      discarded: !!t.discarded,
    }));
}

function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } }

/** The user's open tabs on the same host as `url` (own tabs excluded). */
async function openTabsOnHost(url) {
  const host = hostOf(url);
  if (!host) return [];
  return (await listTabs()).filter(t => hostOf(t.url) === host);
}

/**
 * Read one of the user's tabs in place: no navigation, no reload, no activation, no close.
 * The tab is in whatever state the user left it — that is the point.
 */
function readTab(tabId, { maxChars = FETCH_MAX_CHARS_DEFAULT } = {}) {
  return serialized(async () => {
    const started = Date.now();
    if (!Number.isFinite(tabId)) throw new Error('Invalid tab id');
    if (ownTabs.has(tabId)) throw new Error('That tab belongs to the extension, not the user');
    let tab;
    try { tab = await chrome.tabs.get(tabId); } catch { throw new Error('tab closed'); }
    if (!isWebUrl(tab.url)) throw new Error('That tab is not a web page (chrome:// or extension page)');
    if (tab.incognito) throw new Error('Incognito tabs are not read');
    if (tab.discarded) throw new Error('That tab was suspended by Chrome (memory saver) — click it once to reload it, then retry');
    const [{ result } = {}] = await chrome.scripting.executeScript({ target: { tabId }, func: extractPage, args: [maxChars, FETCH_TEXT_MAX_CHARS] });
    if (!result) throw new Error('Page script returned nothing');
    if (result.error) throw new Error(result.error);
    result.reads = 1;
    let current = false;
    try { const [cur] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }); current = cur?.id === tabId; } catch {}
    return {
      page: result,
      tab: { id: tab.id, windowId: tab.windowId, active: !!tab.active, current, title: tab.title || '', url: tab.url || '', lastAccessed: Number.isFinite(tab.lastAccessed) ? Math.round(tab.lastAccessed) : null },
      ms: Date.now() - started,
    };
  });
}

/** A navigation in one tab: resolves once the tab reports "complete" after it started loading. */
function waitForNavigation(tabId, timeoutMs) {
  let cancel = () => {};
  const done = new Promise((resolve, reject) => {
    let loading = false;
    const stop = () => { clearTimeout(timer); chrome.tabs.onUpdated.removeListener(onUpdated); };
    // A page that never reaches "complete" (trackers, long-polling) is read as it stands.
    const timer = setTimeout(() => { stop(); loading ? resolve('timeout') : reject(new Error(`The tab did not start loading within ${timeoutMs / 1000}s`)); }, timeoutMs);
    function onUpdated(id, info) {
      if (id !== tabId) return;
      if (info.status === 'loading') loading = true;
      else if (info.status === 'complete' && loading) { stop(); resolve('complete'); }
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
    cancel = stop;
  });
  return { done, cancel };
}

/**
 * Load `url` in one of the user's tabs and read it: the tab is not activated, moved or closed,
 * and the user sees the page change. Only within the site the tab is already on — the server
 * cannot send a tab somewhere else — and never with actions (nothing is clicked in a user tab).
 */
function navigateTab(tabId, url, { maxChars = FETCH_MAX_CHARS_DEFAULT, settleMs = FETCH_SETTLE_MS, retryDelays = FETCH_RETRY_DELAYS_MS } = {}) {
  return serialized(async () => {
    const started = Date.now();
    if (!/^https?:\/\//i.test(url || '')) throw new Error(`Invalid URL: ${url}`);
    if (!Number.isFinite(tabId)) throw new Error('Invalid tab id');
    if (ownTabs.has(tabId)) throw new Error('That tab belongs to the extension, not the user');
    let tab;
    try { tab = await chrome.tabs.get(tabId); } catch { throw new Error('tab closed'); }
    if (!isWebUrl(tab.url)) throw new Error('That tab is not a web page (chrome:// or extension page)');
    if (tab.incognito) throw new Error('Incognito tabs are not used');
    if (!hostOf(url) || hostOf(tab.url) !== hostOf(url)) throw new Error(`That tab is on ${hostOf(tab.url) || 'another page'}, not ${hostOf(url)} — a tab is only loaded within the site it is on`);
    const run = async (func, ...args) => {
      const [{ result } = {}] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
      if (!result) throw new Error('Page script returned nothing');
      if (result.error) throw new Error(result.error);
      return result;
    };
    // Listen before asking: the "loading" event can arrive before tabs.update() resolves.
    const nav = waitForNavigation(tabId, PAGE_LOAD_TIMEOUT_MS);
    try { await chrome.tabs.update(tabId, { url }); } catch (e) { nav.cancel(); nav.done.catch(() => {}); throw e; }
    const how = await nav.done;
    const { reads } = await settleProbe(run, { how, settleMs, retryDelays });
    const page = await run(extractPage, maxChars, FETCH_TEXT_MAX_CHARS);
    page.reads = reads;
    let now = tab, current = false;
    try { now = await chrome.tabs.get(tabId); } catch {}
    try { const [cur] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }); current = cur?.id === tabId; } catch {}
    return {
      page,
      tab: { id: tabId, windowId: now.windowId, active: !!now.active, current, title: now.title || '', url: now.url || '', lastAccessed: Number.isFinite(now.lastAccessed) ? Math.round(now.lastAccessed) : null },
      ms: Date.now() - started,
    };
  });
}

// ── WebSocket client ────────────────────────────────

let ws = null;
let wsState = 'disconnected'; // disconnected | connecting | connected
let lastError = '';
let reconnectDelay = RECONNECT_MIN_MS;
let reconnectTimer = null;
let connecting = false; // guards the async gap in connect() against concurrent callers

async function getSettings() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULTS));
  return { ...DEFAULTS, ...stored };
}

function setState(state, err = '') {
  wsState = state;
  lastError = err;
  chrome.action.setBadgeText({ text: state === 'connected' ? '' : '!' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: state === 'connected' ? '#16a34a' : '#b45309' }).catch(() => {});
}

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

async function connect() {
  clearTimeout(reconnectTimer);
  if (connecting) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  // connect() is triggered from several places at once on a worker start (top-level call,
  // onInstalled / onStartup, the keepalive alarm). The flag keeps two callers from both
  // passing the readyState check during the settings await and opening two sockets.
  connecting = true;
  let sock;
  try {
    const { serverUrl, token, enabled } = await getSettings();
    if (!enabled) { setState('disconnected', 'Disabled in popup'); return; }

    let url;
    try {
      url = new URL(serverUrl);
      if (token) url.searchParams.set('token', token);
    } catch {
      setState('disconnected', `Invalid server URL: ${serverUrl}`);
      return;
    }

    setState('connecting');
    try {
      sock = new WebSocket(url.toString());
    } catch (e) {
      setState('disconnected', e.message);
      scheduleReconnect();
      return;
    }
    ws = sock;
  } finally {
    connecting = false;
  }

  // Every handler checks it still owns the live socket: a stale socket's close must not
  // clobber `ws` or trigger a reconnect.
  sock.onopen = () => {
    if (ws !== sock) return;
    reconnectDelay = RECONNECT_MIN_MS;
    setState('connected');
    send({
      type: 'hello',
      version: chrome.runtime.getManifest().version,
      capabilities: ['fetch', 'tabs', 'read', 'resolve', 'act', 'navigate'],
      ua: navigator.userAgent,
    });
  };
  sock.onmessage = (ev) => { if (ws === sock) handleServerMessage(ev.data); };
  sock.onerror = () => { if (ws === sock) lastError = 'Connection failed'; };
  sock.onclose = (ev) => {
    if (ws !== sock) return; // superseded socket — ignore
    ws = null;
    setState('disconnected', lastError || `Closed (${ev.code})`);
    scheduleReconnect();
  };
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
}

function disconnect() {
  clearTimeout(reconnectTimer);
  if (ws) { try { ws.close(1000, 'user'); } catch {} }
  ws = null;
  setState('disconnected', 'Disabled in popup');
}

async function handleServerMessage(raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch { return; }
  switch (msg.type) {
    case 'ping':
      send({ type: 'pong', id: msg.id });
      return;
    case 'fetch': {
      try {
        const opts = {};
        if (Number.isFinite(msg.maxChars)) opts.maxChars = msg.maxChars;
        if (Number.isFinite(msg.settleMs)) opts.settleMs = msg.settleMs;
        if (Array.isArray(msg.retryDelays)) opts.retryDelays = msg.retryDelays;
        if (msg.resolveLinks && typeof msg.resolveLinks.selector === 'string' && msg.resolveLinks.selector) opts.resolveLinks = msg.resolveLinks;
        const actions = Array.isArray(msg.actions) ? msg.actions.filter(a => a && typeof a === 'object') : [];
        if (actions.length) {
          // Steps run only in a hidden tab of our own — never in one the user opened.
          if (Number.isFinite(msg.reuseTabId) || Number.isFinite(msg.navigateTabId)) throw new Error('Actions are never performed in a tab you opened');
          opts.actions = actions;
        }
        if (Number.isFinite(msg.navigateTabId)) {
          // The user asked for this site's pages to load in a tab they opened, not a hidden one.
          const { page, tab, ms } = await navigateTab(msg.navigateTabId, msg.url, opts);
          send({ type: 'result', id: msg.id, page, ms, tab, navigated: true });
          return;
        }
        if (Number.isFinite(msg.reuseTabId)) {
          // The server found the address already open in a user tab: read it in place.
          const { page, tab, ms } = await readTab(msg.reuseTabId, opts);
          send({ type: 'result', id: msg.id, page, ms, tab, reused: true });
          return;
        }
        const reply = { type: 'result', id: msg.id };
        if (msg.openTabs === true) { try { reply.openTabs = await openTabsOnHost(msg.url); } catch { reply.openTabs = []; } }
        const { page, ms } = await runFetch(msg.url, opts);
        send({ ...reply, page, ms });
      } catch (e) {
        send({ type: 'error', id: msg.id, message: e.message });
      }
      return;
    }
    case 'tabs': {
      try {
        send({ type: 'result', id: msg.id, tabs: await listTabs() });
      } catch (e) {
        send({ type: 'error', id: msg.id, message: e.message });
      }
      return;
    }
    case 'read': {
      try {
        const opts = {};
        if (Number.isFinite(msg.maxChars)) opts.maxChars = msg.maxChars;
        const { page, tab, ms } = await readTab(msg.tabId, opts);
        send({ type: 'result', id: msg.id, page, tab, ms });
      } catch (e) {
        send({ type: 'error', id: msg.id, message: e.message });
      }
      return;
    }
    default:
      send({ type: 'error', id: msg.id, message: `Unknown message type "${msg.type}"` });
  }
}

// ── Popup API ───────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  (async () => {
    switch (msg.type) {
      case 'status': {
        const settings = await getSettings();
        reply({ state: wsState, lastError, settings, version: chrome.runtime.getManifest().version });
        return;
      }
      case 'saveSettings':
        await chrome.storage.local.set(msg.settings);
        disconnect();
        if (msg.settings.enabled !== false) await connect();
        reply({ ok: true });
        return;
      case 'reconnect':
        if (ws) { try { ws.close(); } catch {} ws = null; }
        reconnectDelay = RECONNECT_MIN_MS;
        await connect();
        reply({ ok: true });
        return;
      case 'tabs':
        try {
          const tabs = await listTabs();
          reply({ ok: true, tabs: tabs.map(t => ({ id: t.id, title: t.title, url: t.url, current: t.current, discarded: t.discarded })) });
        } catch (e) {
          reply({ error: e.message });
        }
        return;
      case 'readCurrent':
        try {
          const tabs = await listTabs();
          const cur = tabs.find(t => t.current);
          if (!cur) { reply({ error: 'No current web tab (the focused tab is a chrome:// page or the popup itself)' }); return; }
          const { page, tab, ms } = await readTab(cur.id);
          reply({ ok: true, ms, title: tab.title, url: tab.url, textChars: page.textChars, domChars: page.domChars, textSource: page.textSource, htmlChars: page.htmlChars, sentChars: page.html.length, textSnippet: page.textSnippet });
        } catch (e) {
          reply({ error: e.message });
        }
        return;
      case 'test':
        try {
          const { page, ms } = await runFetch(msg.url);
          // Popup only needs the hints, not a megabyte of HTML
          reply({ ok: true, ms, title: page.title, url: page.url, textChars: page.textChars, wall: page.wall, wallText: page.wallText, textSnippet: page.textSnippet, htmlChars: page.htmlChars, sentChars: page.html.length, reads: page.reads });
        } catch (e) {
          reply({ error: e.message });
        }
        return;
      default:
        reply({ error: `Unknown popup message "${msg.type}"` });
    }
  })();
  return true; // async reply
});

// ── Lifecycle ───────────────────────────────────────
// MV3 workers are suspended when idle. An open WebSocket keeps the worker alive on
// Chrome 116+; the alarm is the safety net that re-establishes the socket after the worker
// has been killed and restarted.

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
  connect();
});
chrome.runtime.onStartup.addListener(connect);
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'keepalive') connect();
});
connect();
