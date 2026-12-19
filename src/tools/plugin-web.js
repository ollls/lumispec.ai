import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { openCollapsed } from '../services/collapsedSections.js';
import TurndownService from 'turndown';
import config from '../config.js';
import { readPluginConfig } from './index.js';

// ── Lazy-loaded optional deps ───────────────────────
let _gotScraping;
async function getGotScraping() {
  if (!_gotScraping) {
    _gotScraping = (await import('got-scraping')).gotScraping;
  }
  return _gotScraping;
}

import { execSync } from 'child_process';

let _browser;
let _browserPromise;   // in-flight launch, shared by concurrent callers
let _idleTimer;
let _activePages = 0;
const BROWSER_IDLE_MS = 5 * 60 * 1000;

function findChrome() {
  if (config.chromePath) return config.chromePath;
  for (const cmd of ['google-chrome-stable', 'google-chrome', 'chromium-browser', 'chromium']) {
    try {
      const p = execSync(`which ${cmd}`, { encoding: 'utf-8' }).trim();
      if (p) return p;
    } catch {}
  }
  return undefined;
}

// Close the shared browser once it has been idle — otherwise a single
// browser-mode fetch leaves headless Chrome resident for the server's lifetime.
function armIdleTimer() {
  clearTimeout(_idleTimer);
  _idleTimer = setTimeout(closeIdleBrowser, BROWSER_IDLE_MS);
  _idleTimer.unref?.();
}

async function closeIdleBrowser() {
  if (_activePages > 0) return armIdleTimer();   // still in use, check again later
  const browser = _browser;
  _browser = undefined;
  _browserPromise = undefined;
  if (browser?.connected) {
    await browser.close().catch(err => console.warn(`[web_fetch] browser close failed: ${err.message}`));
  }
}

async function getBrowser() {
  if (_browser?.connected) {
    armIdleTimer();
    return _browser;
  }
  if (_browser) {           // cached instance died — drop it and relaunch
    _browser = undefined;
    _browserPromise = undefined;
  }
  // Tool calls run up to MAX_PARALLEL_TOOLS at a time, so concurrent fetches can
  // reach this together. Share the in-flight launch instead of each starting Chrome
  // and orphaning every instance but the last.
  if (_browserPromise) return _browserPromise;

  _browserPromise = (async () => {
    const puppeteerExtra = (await import('puppeteer-extra')).default;
    const StealthPlugin = (await import('puppeteer-extra-plugin-stealth')).default;
    puppeteerExtra.use(StealthPlugin());
    const executablePath = findChrome();
    if (!executablePath) throw new Error('No Chrome/Chromium found. Set CHROME_PATH env var or install google-chrome.');
    const browser = await puppeteerExtra.launch({
      executablePath,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
      // page.content() issues Runtime.callFunctionOn, which has no timeout of its
      // own and otherwise inherits puppeteer's 180s default — pages that keep the
      // renderer busy (politico.com) stalled a fetch for over three minutes.
      protocolTimeout: 30000,
    });
    browser.once('disconnected', () => {
      if (_browser === browser) {
        _browser = undefined;
        _browserPromise = undefined;
      }
    });
    return browser;
  })();

  try {
    _browser = await _browserPromise;
  } catch (err) {
    _browserPromise = undefined;   // failed launch must not be cached
    throw err;
  }
  armIdleTimer();
  return _browser;
}

// ── Web config from plugins.json ────────────────────
const DEFAULTS = { mode: 'auto', engines: ['keiro'] };

async function getWebConfig() {
  const cfg = await readPluginConfig();
  const saved = cfg.web || {};
  return {
    mode: saved.mode || DEFAULTS.mode,
    engines: saved.engines || DEFAULTS.engines,
  };
}

// ── Search engine backends ───────────────────────────
async function searchTavily(query) {
  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${config.tavily.apiKey}`,
    },
    body: JSON.stringify({ query, max_results: 5 }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const body = await res.text();
    console.warn(`[web_search] Tavily returned ${res.status}: ${body}`);
    return { error: `Search failed (HTTP ${res.status})`, results: [] };
  }
  const data = await res.json();
  return { results: (data.results || []).map(r => ({ title: r.title, url: r.url, description: r.content || '' })) };
}

async function searchKeiro(query) {
  const res = await fetch(`${config.keiro.baseUrl}/search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiKey: config.keiro.apiKey, query }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const body = await res.text();
    console.warn(`[web_search] Keiro returned ${res.status}: ${body}`);
    return { error: `Search failed (HTTP ${res.status})`, results: [] };
  }
  const data = await res.json();
  // Keiro returns hits at top-level `results`; the older envelope nested them under `data.search_results`.
  const results = data.results || data.data?.search_results || [];
  return { results: results.slice(0, 5).map(r => ({ title: r.title || '', url: r.url || '', description: r.snippet || '' })) };
}

async function ddgScrape(query) {
  const gotScraping = await getGotScraping();
  const res = await gotScraping({
    url: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
    headerGeneratorOptions: { browsers: ['chrome'], operatingSystems: ['linux'], devices: ['desktop'] },
    timeout: { request: 15000 },
    followRedirect: true,
  });
  return parseDdgHtml(res.body, 5);
}

/** Parse DuckDuckGo's HTML endpoint (html.duckduckgo.com/html). Shared with plugin-browser.js. */
export function parseDdgHtml(html, limit = 8) {
  const { document } = parseHTML(html);
  const results = [];
  for (const el of document.querySelectorAll('.result')) {
    const anchor = el.querySelector('.result__a');
    const snippet = el.querySelector('.result__snippet');
    if (!anchor) continue;
    const href = anchor.getAttribute('href') || '';
    const match = href.match(/uddg=([^&]+)/);
    let finalUrl = match ? decodeURIComponent(match[1]) : href;
    if (finalUrl.startsWith('//')) finalUrl = 'https:' + finalUrl;
    if (!/^https?:\/\//.test(finalUrl)) continue;
    results.push({
      title: anchor.textContent?.trim() || '',
      url: finalUrl,
      description: snippet?.textContent?.trim() || '',
    });
    if (results.length >= limit) break;
  }
  return results;
}

async function searchDDG(query) {
  let results = await ddgScrape(query);
  // DDG's HTML endpoint returns nothing for quoted phrases, which the LLM writes out
  // of Google habit. Retry unquoted only when the alternative is an empty result set,
  // so a quoted search that does work is never silently broadened.
  if (!results.length && query.includes('"')) {
    const unquoted = query.replace(/"/g, ' ').replace(/\s+/g, ' ').trim();
    if (unquoted) {
      console.warn(`[web_search] DDG empty for quoted query, retrying without quotes: ${unquoted}`);
      results = await ddgScrape(unquoted);
    }
  }
  if (!results.length) {
    console.warn('[web_search] DDG returned no parseable results (layout change or blocked)');
    return { error: 'No results parsed (DDG may have changed layout or blocked)', results: [] };
  }
  return { results };
}

const SEARCH_BACKENDS = {
  tavily: { fn: searchTavily, label: 'Tavily' },
  keiro: { fn: searchKeiro, label: 'Keiro' },
  duckduckgo: { fn: searchDDG, label: 'DuckDuckGo' },
};

// ── Fetch helpers ───────────────────────────────────
async function fetchRegular(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; LLM-Workbench/1.0)' },
    redirect: 'follow',
    signal: AbortSignal.timeout(10000),
  });
  return await res.text();
}

async function fetchStealth(url) {
  const gotScraping = await getGotScraping();
  const res = await gotScraping({
    url,
    headerGeneratorOptions: { browsers: ['chrome'], operatingSystems: ['linux'], devices: ['desktop'] },
    timeout: { request: 15000 },
    followRedirect: true,
  });
  return res.body;
}

const FETCHERS = { regular: fetchRegular, stealth: fetchStealth, browser: fetchBrowser };

// "enable JS" is the common phrasing in the wild — "enable javascript" alone misses it.
const JS_WALL = /(enable js\b|enable javascript|just a moment|checking your browser|verify you are human|attention required)/i;
const MIN_USEFUL_CHARS = 200;

// ── Addresses that are files, not pages ──
// 2026-11-29: the model fetched FRED's `fredgraph.csv?id=SP500…` four times. Through the Browser
// Search extension each one made Chrome DOWNLOAD the file (four CSVs appeared in ~/Downloads) and
// the hidden tab never finished loading — 20–25 s each — and the HTTP fallback then ran the CSV
// through the HTML extractor and returned empty content. It ended up fetching with run_python.

const DATA_EXT = new Set(['csv', 'tsv', 'json', 'jsonl', 'ndjson', 'geojson', 'xml', 'rss', 'atom', 'txt', 'text', 'md', 'markdown', 'yaml', 'yml', 'log', 'ini', 'toml']);
const BINARY_EXT = new Set(['zip', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'tar', 'xls', 'xlsx', 'xlsm', 'doc', 'docx', 'ppt', 'pptx', 'odt', 'ods', 'parquet', 'feather', 'sqlite', 'db', 'exe', 'msi', 'dmg', 'pkg', 'deb', 'rpm', 'apk', 'iso', 'bin', 'mp3', 'mp4', 'mkv', 'mov', 'avi', 'wav', 'flac', 'lha', 'lzh']);

/** 'data' (text a tool can read as it is), 'binary' (a download nothing here can read) or null (a page), from the address alone. */
export function fileKindOfUrl(url) {
  let path = '';
  try { path = new URL(url).pathname; } catch { return null; }
  const m = /\.([a-z0-9]{1,8})$/i.exec(path);
  if (!m) return null;
  const ext = m[1].toLowerCase();
  return DATA_EXT.has(ext) ? 'data' : BINARY_EXT.has(ext) ? 'binary' : null;
}

/** True when the text is markup; a CSV, JSON or plain-text body is not. */
export function looksLikeHtml(text) {
  return /<(?:!doctype\s+html|html|head|body|div|span|p|a|table|script|meta|title|h[1-6])[\s>]/i.test(String(text || '').slice(0, 4000));
}

/** A body that is not markup, handed over as it is (up to the fetch cap) instead of through the page extractor. */
export function plainTextResult(url, text, { maxChars, tier, view = 'article' } = {}) {
  const body = String(text || '').replace(/\r\n?/g, '\n');
  if (/[\u0000-\u0008\u000e-\u001f]/.test(body.slice(0, 2000))) {
    return { url, error: 'That address returned a binary file, not a page or text. web_fetch cannot read it.', _tier: tier };
  }
  const lines = body.split('\n').length;
  return {
    url, title: '', content: body.slice(0, maxChars), ...(view === 'text' ? { view: 'text' } : {}), _tier: tier,
    format: 'plain text (not a web page): returned as it is',
    chars: body.length, lines,
    ...(body.length > maxChars ? { truncated: true, note: `Only the first ${maxChars} of ${body.length} characters are shown. For the whole file, download and parse it with run_python.` } : {}),
  };
}

async function fetchTier(tier, url, view = 'article') {
  const fetcher = FETCHERS[tier] || fetchRegular;
  const html = await fetcher(url);
  const maxChars = await getFetchMaxChars();
  if (!looksLikeHtml(html) && String(html || '').trim()) return plainTextResult(url, html, { maxChars, tier, view });
  if (view === 'text') {
    const { document } = parseHTML(html);
    const title = (document.querySelector('title')?.textContent || '').trim();
    return {
      url, title, content: visibleText(html, maxChars), view: 'text', _tier: tier,
      note: 'Visible text approximated from the markup (HTTP fetch, no layout engine): hidden elements may be included. The Browser Search extension returns the true on-screen text.',
    };
  }
  const { markdown, title } = htmlToMarkdown(html, url, { maxChars });
  return { url, title, content: markdown, _tier: tier };
}

function looksBlocked({ content }) {
  return content.length < MIN_USEFUL_CHARS || JS_WALL.test(content.slice(0, 500));
}

// Output is Readability -> Turndown -> truncated text, so these never reach the LLM.
const BLOCKED_RESOURCES = new Set(['image', 'media', 'font']);

async function fetchBrowser(url) {
  const browser = await getBrowser();
  const page = await browser.newPage();
  _activePages++;
  try {
    await page.setRequestInterception(true);
    page.on('request', req => {
      const handler = BLOCKED_RESOURCES.has(req.resourceType()) ? req.abort() : req.continue();
      handler.catch(() => {});   // request may already be handled/gone
    });
    try {
      // domcontentloaded + a short settle: networkidle2 stalls the full 15s on
      // ad/analytics-heavy pages for markup we already have.
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
      await page.waitForNetworkIdle({ idleTime: 500, timeout: 3000 }).catch(() => {});
    } catch (navErr) {
      // Fall back to whatever loaded rather than failing the fetch outright
      if (navErr.name === 'TimeoutError') {
        console.warn(`[web_fetch] navigation timeout for ${url}, using partial content`);
      } else {
        throw navErr;
      }
    }
    return await page.content();
  } finally {
    _activePages--;
    await page.close().catch(() => {});
    armIdleTimer();
  }
}

/**
 * Visible text approximated from markup, one line per block, capped. The HTTP tier's version of
 * view: "text" — no layout engine, so hidden elements cannot be told apart and may be included.
 */
export function visibleText(html, cap = FETCH_MAX_CHARS) {
  try {
    const broken = (html || '').replace(/<\/(p|div|li|tr|h[1-6]|section|article|header|footer|td|th|dd|dt|blockquote|pre|label)>|<br\s*\/?>/gi, '$&\n');
    const { document } = parseHTML(broken);
    for (const el of document.querySelectorAll('script, style, noscript, template, svg')) el.remove();
    return renderedText(document.body?.textContent || document.documentElement?.textContent || '', cap);
  } catch { return ''; }
}

/**
 * Normalize rendered text (Chrome's innerText, or the approximation above) for the model: one
 * trimmed line per visual row, table cells joined with " · ", blank lines and consecutive
 * repeats dropped, capped with the usual marker.
 */
export function renderedText(text, cap = FETCH_MAX_CHARS) {
  const out = [];
  let len = 0;
  let prev = null;
  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.split('\t').map(c => c.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' · ')
      .replace(/(?:\s*·\s*){2,}/g, ' · ')        // empty cells in a grid row leave runs of separators
      .replace(/^(?:\s*·\s*)+|(?:\s*·\s*)+$/g, '')
      .trim();
    if (!line || line === prev) continue;
    if (len + line.length > cap) { out.push('[...truncated]'); break; }
    out.push(line); len += line.length + 1; prev = line;
  }
  return out.join('\n');
}

// Index pages (homepages, section fronts, date archives) defeat Readability: every headline is a
// paragraph wrapped in a link, and Readability prunes link-dense blocks as "related links", so it
// returns the story summaries with every headline missing (NYT homepage 2026-10-31: 0 of 91
// headlines kept; Guardian /world/<date>: 0 of 30). The detector measures that loss directly: a
// page counts as an index when headline-length link text is at least 20% of its text, under 30%
// of those links survive in Readability's output, AND Readability kept under 70% of the page text.
// Index pages measured 3-46% kept (a summary-rich front with no chrome reaches 60%); article pages
// measured 2-6% link text with 76-94% kept; the homepages Readability handles well
// (BBC, Guardian front, HN) kept 51-96% of their links. The share bound was 0.3 at first, and
// Reuters sat on it: 0.31 on a light render, 0.24 once more summaries had loaded (0 of 90
// headlines kept either way), so the same page flipped between the two renderings run to run.
// Content handed to the model per fetch. 4000 since the March refactor. Configurable since
// 2026-10-31, when a news-digest pipeline lost a headline per source to the cut: the saved value
// lives on this group's card ("Max chars per fetched page") and the Browser Search card edits the
// same entry; getFetchMaxChars() is what both fetch paths read. The default stays 4000: in chat
// every fetch result sits in the prompt until the old-tool-result trim, so a bigger cap reaches
// the context wind-down sooner; pipeline steps are isolated and can afford more.
export const FETCH_MAX_CHARS = 4000;
export const FETCH_MAX_CHARS_RANGE = [1000, 50000];
let cardFetchMaxChars = FETCH_MAX_CHARS; // refreshed by beforeCard() for the (sync) card descriptor

/** The configured per-fetch cap, clamped; the default when nothing is saved. */
export async function getFetchMaxChars() {
  const cfg = await readPluginConfig();
  const n = Number(cfg.web?.fetchMaxChars);
  if (!Number.isFinite(n)) return FETCH_MAX_CHARS;
  return Math.min(FETCH_MAX_CHARS_RANGE[1], Math.max(FETCH_MAX_CHARS_RANGE[0], Math.round(n)));
}

/** Field descriptor for the cap, shared by the web and browser cards (`group` targets the stored entry). */
export function fetchMaxCharsField(value) {
  return {
    key: 'fetchMaxChars', group: 'web', value, label: 'Max chars per fetched page', type: 'number',
    min: FETCH_MAX_CHARS_RANGE[0], max: FETCH_MAX_CHARS_RANGE[1], step: 500,
    note: '≈1 token per 4 chars, kept in context for the rest of the chat. Raise it for pipelines (steps are isolated); keep it modest for long chats. Shared by Web Search & Fetch and Browser Search.',
  };
}

// Per-question call budget the model is *told* in the Web Research prompt section. Nothing in the
// tool loop enforces it (that loop bounds rounds, parallel calls, repeats and prompt tokens); the
// model reads the sentence and narrates it back as "I have a budget of 3 web_fetch calls". It was
// a fixed 3 + 3 from the monolithic tools.js until 2026-11-04. Stored once under `web` like the
// fetch cap and shown on both cards: the cost it bounds is context spend (count × fetch cap), the
// same on either transport, only one of the two prompts is live at a time (supersession), and
// the HTTP fallback crosses plugins mid-call. 0 drops that half of the sentence; both 0 drop it.
export const RESEARCH_LIMITS = { maxSearchesPerQuestion: 3, maxFetchesPerQuestion: 3 };
export const RESEARCH_LIMIT_RANGE = [0, 10];
let cardResearchLimits = { ...RESEARCH_LIMITS }; // refreshed by beforeCard() / the run functions for the (sync) prompt + descriptors

/** Clamp a saved `web` entry (or anything) to the two limits. Pure. */
export function clampResearchLimits(raw) {
  const out = {};
  for (const k of Object.keys(RESEARCH_LIMITS)) {
    const n = Number(raw?.[k]);
    out[k] = Number.isFinite(n)
      ? Math.min(RESEARCH_LIMIT_RANGE[1], Math.max(RESEARCH_LIMIT_RANGE[0], Math.round(n)))
      : RESEARCH_LIMITS[k];
  }
  return out;
}

/** The saved limits, clamped; also refreshes the cache the sync prompt builders read. */
export async function getResearchLimits() {
  const cfg = await readPluginConfig();
  cardResearchLimits = clampResearchLimits(cfg.web);
  return cardResearchLimits;
}
/** Last-read limits for the sync `prompt()` builders of both web plugins. */
export function cachedResearchLimits() { return cardResearchLimits; }

/** The prompt sentence for the limits; '' when both are 0. Pure. */
export function researchLimitLine({ maxSearchesPerQuestion: s, maxFetchesPerQuestion: f } = RESEARCH_LIMITS) {
  const parts = [];
  if (s > 0) parts.push(`${s} web_search call${s === 1 ? '' : 's'}`);
  if (f > 0) parts.push(`${f} web_fetch call${f === 1 ? '' : 's'}`);
  if (!parts.length) return '';
  return `\n- Maximum ${parts.join(' and ')} per user question. If you still lack information after that, answer with what you have and tell the user what you could not retrieve.`;
}

/** Field descriptors for the two limits, shared by both cards (`group: 'web'` targets the stored entry). */
export function researchLimitFields(limits = cardResearchLimits) {
  const common = { group: 'web', type: 'number', min: RESEARCH_LIMIT_RANGE[0], max: RESEARCH_LIMIT_RANGE[1], step: 1 };
  return [
    { ...common, key: 'maxSearchesPerQuestion', value: limits.maxSearchesPerQuestion, label: 'Max searches per question',
      note: 'What the model is told it may spend per question; not enforced by the tool loop. 0 removes the limit from the prompt.' },
    { ...common, key: 'maxFetchesPerQuestion', value: limits.maxFetchesPerQuestion, label: 'Max fetches per question',
      note: 'Each fetch keeps up to "Max chars per fetched page" in context (≈ count × cap ÷ 4 tokens). 0 removes the limit from the prompt. Pipeline steps are isolated and can afford more.' },
  ];
}
const INDEX_MIN_LINK_CHARS = 25;   // shorter anchors are nav, bylines, "Read more"
const INDEX_MIN_LINK_SHARE = 0.2;
const INDEX_MAX_LINKS_KEPT = 0.3;
const INDEX_MAX_TEXT_KEPT = 0.7;   // guards short articles with big related-link rails
const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();

// A page that says it is one story: Open Graph `og:type` article (what the Browser Search
// extension's pages keep: it removes every <script>), `article:published_time`, or — on the HTTP
// tier — JSON-LD typed Article / NewsArticle / BlogPosting / …. Read before scripts are removed.
const ARTICLE_LD_RE = /"@type"\s*:\s*(?:\[[^\]]*)?"(?:\w*Article|BlogPosting|Report)"/;
function declaresArticle(document) {
  const meta = (prop) => document.querySelector(`meta[property="${prop}"], meta[name="${prop}"]`);
  if (/article/i.test(meta('og:type')?.getAttribute('content') || '')) return true;
  if (meta('article:published_time')) return true;
  return [...document.querySelectorAll('script[type="application/ld+json"]')].some(s => ARTICLE_LD_RE.test(s.textContent || ''));
}

/**
 * Readability over the page's own content region only (<main>, else the one <article>). A news
 * page whose menus and rails hold far more text than the story can make Readability pick the
 * wrong block or nothing (AP, 2026-12-09: a 288-item menu and 344 headline links around a 7K
 * story; whole page → nothing, <main> → the story). Null when there is no such region.
 */
function readContentRegion(html) {
  const { document } = parseHTML(html);
  document.querySelectorAll('template, script, style, noscript').forEach(el => el.remove());
  openCollapsed(document);
  const articles = document.querySelectorAll('article');
  const region = document.querySelector('main') || (articles.length === 1 ? articles[0] : null);
  if (!region || !document.body) return null;
  document.body.innerHTML = region.outerHTML;
  return new Readability(document).parse();
}
const REGION_MIN_CHARS = 500;   // what the region read must reach to replace the whole-page one

/** Headline-length link texts of a document and their share of its text. Call before Readability (it mutates). */
function longLinks(document) {
  const total = norm(document.documentElement?.textContent).length;
  const texts = new Set();
  let inLinks = 0;
  for (const a of document.querySelectorAll('a[href]')) {
    const t = norm(a.textContent);
    if (t.length >= INDEX_MIN_LINK_CHARS) { inLinks += t.length; texts.add(t); }
  }
  return { texts: [...texts], share: total ? inLinks / total : 0 };
}

/**
 * Render an index page as one line per linked story: headline, URL, and the summary that follows
 * it in the markup when there is one. Chrome-free and site-agnostic: it only looks at anchors with
 * headline-length text and the next text block beside them.
 */
function renderLinkIndex(html, baseUrl) {
  const { document } = parseHTML(html);
  for (const sel of ['script', 'style', 'noscript', 'template', 'nav', 'footer', 'header']) {
    document.querySelectorAll(sel).forEach(el => el.remove());
  }
  const seen = new Set();
  const lines = [];
  for (const a of document.querySelectorAll('a[href]')) {
    const text = norm(a.textContent);
    if (text.length < INDEX_MIN_LINK_CHARS) continue;
    let href;
    try { href = new URL(a.getAttribute('href'), baseUrl).href; } catch { continue; }
    if (!/^https?:/i.test(href) || seen.has(href) || seen.has(text)) continue;
    seen.add(href); seen.add(text);
    let summary = '';
    for (let el = a, i = 0; el && i < 4; el = el.parentElement, i++) {
      const sib = el.nextElementSibling;
      if (!sib || sib.querySelector('a, h1, h2, h3, h4')) continue;
      const t = norm(sib.textContent);
      if (t.length >= 30 && t.length <= 400 && t !== text) { summary = t; break; }
    }
    lines.push(`- [${text}](${href})${summary ? ` — ${summary}` : ''}`);
  }
  return lines;
}

export function htmlToMarkdown(html, baseUrl = 'http://localhost/', { maxChars = FETCH_MAX_CHARS } = {}) {
  const { document } = parseHTML(html);
  const isArticle = declaresArticle(document);
  const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
  turndown.remove(['script', 'style', 'noscript']);

  // <template> contents are inert markup, but linkedom reports them as text, so Readability
  // can score one template as the whole page and Turndown then renders it as nothing. The NYT
  // homepage carries a 100K-char interactive this way (2026-10-31: 0 chars from a page with
  // 130K chars of body text). Drop them before anything scores the page.
  document.querySelectorAll('template, script, style, noscript').forEach(el => el.remove());
  // Accordion panels and closed <details> are content the page shows on a click; Readability
  // drops anything marked hidden, so open them first (services/collapsedSections.js).
  openCollapsed(document);
  const pageTitle = norm(document.querySelector('title')?.textContent);
  const totalText = norm(document.documentElement?.textContent).length;
  const links = longLinks(document);

  let article = new Readability(document).parse();
  // A declared article is read from its content region when that yields a story: the whole-page
  // read can land on a rail, a menu or nothing.
  if (isArticle) {
    const focused = readContentRegion(html);
    if (focused?.content && norm(focused.textContent).length >= REGION_MIN_CHARS) article = focused;
  }

  let markdown = '', title = '';
  if (article && article.content) {
    const kept = norm(article.textContent);
    const linksKept = links.texts.length ? links.texts.filter(t => kept.includes(t.slice(0, 30))).length / links.texts.length : 1;
    const textKept = totalText ? kept.length / totalText : 1;
    // Never for a page that declares itself one article: AP's story pages carry ~340 headline
    // links (49% of the text) around a story that is 13% of it, and were rendered as
    // "Index page: 75 linked stories" — the model then said AP had blocked the fetch (2026-12-09).
    if (!isArticle && links.share >= INDEX_MIN_LINK_SHARE && linksKept < INDEX_MAX_LINKS_KEPT && textKept < INDEX_MAX_TEXT_KEPT) {
      const lines = renderLinkIndex(html, baseUrl);
      if (lines.length >= 5) {
        markdown = `${pageTitle ? `# ${pageTitle}\n\n` : ''}Index page: ${lines.length} linked stories.\n\n${lines.join('\n')}`;
        title = pageTitle;
      }
    }
    if (!markdown) {
      markdown = turndown.turndown(article.content);
      title = article.title;
    }
  }
  // Readability found nothing, or picked something Turndown cannot render: read the whole body.
  if (!markdown.trim()) {
    const { document: doc2 } = parseHTML(html);
    for (const sel of ['script', 'style', 'noscript', 'template', 'nav', 'footer', 'header', 'aside']) {
      doc2.querySelectorAll(sel).forEach(el => el.remove());
    }
    openCollapsed(doc2);
    markdown = turndown.turndown(doc2.toString());
    title = title || doc2.querySelector('title')?.textContent || '';
  }

  if (markdown.length > maxChars) {
    markdown = markdown.slice(0, maxChars) + '\n\n[...truncated]';
  }
  return { markdown, title };
}

// ── Reusable entry points ────────────────────────────
// The Browser Search plugin (plugin-browser.js) calls these as its fallback when the
// extension is offline, so they must not depend on this group being registered.

/** Search with the saved engine selection; merges and dedupes when several are on. */
export async function runWebSearch(query) {
  getResearchLimits().catch(() => {});
  const { engines } = await getWebConfig();
  const active = engines.filter(e => !!SEARCH_BACKENDS[e]);

  if (active.length === 0) {
    return { error: 'No search engines configured or available', results: [] };
  }

  if (active.length === 1) {
    const backend = SEARCH_BACKENDS[active[0]];
    const res = await backend.fn(query).catch(e => {
      console.warn(`[web_search] ${backend.label} error: ${e.message}`);
      return { error: e.message, results: [] };
    });
    return { ...res, sources: backend.label };
  }

  // Multiple engines — run in parallel, merge and deduplicate
  const results = await Promise.all(
    active.map(e => {
      const backend = SEARCH_BACKENDS[e];
      return backend.fn(query)
        .then(r => ({ ...r, engine: backend.label }))
        .catch(err => {
          console.warn(`[web_search] ${backend.label} error: ${err.message}`);
          return { error: err.message, results: [], engine: backend.label };
        });
    })
  );

  const succeeded = results.filter(r => r.results.length > 0);
  const sources = succeeded.length > 0
    ? succeeded.map(r => r.engine).join(' + ')
    : results.map(r => `${r.engine} failed`).join(', ');

  const seen = new Set();
  const merged = [];
  for (const r of results.flatMap(r => r.results)) {
    if (!seen.has(r.url)) {
      seen.add(r.url);
      merged.push(r);
    }
  }
  return { results: merged.slice(0, 8), sources };
}

/** Fetch a page with the saved fetch mode (auto = stealth, then browser if blocked). */
export const BINARY_URL_ERROR = 'That address is a file download (an archive, a spreadsheet, a program or media), not a page. web_fetch does not download files; if the data is needed, fetch and parse it with run_python.';

export async function runWebFetch(url, { view = 'article' } = {}) {
  getResearchLimits().catch(() => {});
  const kind = fileKindOfUrl(url);
  if (kind === 'binary') return { url, error: BINARY_URL_ERROR };
  const { mode } = await getWebConfig();
  // A data file needs no browser: one plain request, never the Chrome tier (it would download it)
  if (kind === 'data') return fetchTier(mode === 'regular' ? 'regular' : 'stealth', url, view);
  if (mode !== 'auto') return fetchTier(mode, url, view);

  // Tier A — one HTTP request, no JS. Serves the large majority of pages.
  let cheap = null;
  try {
    cheap = await fetchTier('stealth', url, view);
    if (!looksBlocked(cheap)) return cheap;
  } catch (err) {
    console.warn(`[web_fetch] stealth tier failed for ${url}: ${err.message}`);
  }

  // Tier B — real browser. Only for pages that need JS or refused tier A.
  let rich;
  try {
    rich = await fetchTier('browser', url, view);
  } catch (err) {
    console.warn(`[web_fetch] browser tier failed for ${url}: ${err.message}`);
    if (cheap) return cheap;
    throw err;
  }
  // Hard-blocked sites answer Chrome with an empty shell, which is worse than
  // the challenge page tier A got — keep whichever actually carries content.
  if (cheap && rich.content.length < cheap.content.length) return cheap;
  return rich;
}

export default {
  group: 'web',
  label: 'Web Search & Fetch',
  description: 'Web search and page fetching with configurable engines and fetch modes.',
  defaults: { enabled: true, mode: 'stealth', engines: ['keiro'], fetchMaxChars: FETCH_MAX_CHARS, ...RESEARCH_LIMITS },
  // Rendered by the Plugins panel as a mode dropdown + engine checkboxes
  beforeCard: async () => { cardFetchMaxChars = await getFetchMaxChars(); await getResearchLimits(); },
  configUi: () => ({
    fields: [fetchMaxCharsField(cardFetchMaxChars), ...researchLimitFields()],
    modes: ['auto', 'regular', 'stealth', 'browser'],
    availableEngines: [
      { id: 'tavily', label: 'Tavily', available: !!config.tavily.apiKey },
      { id: 'keiro', label: 'Keiro', available: !!config.keiro.apiKey },
      { id: 'duckduckgo', label: 'DuckDuckGo', available: true },
    ],
  }),
  routing: [
    '- Web questions, current events, news → use "web_search" then "web_fetch"',
  ],
  prompt: () => (getResearchLimits().catch(() => {}), `## Web Research
- After web_search, try web_fetch on the most relevant result URL to get full details. If web_fetch fails (Cloudflare block, login wall, "enable JavaScript", empty content), use the search snippet descriptions directly — they often contain the data you need.
- Do NOT retry the same blocked site via proxy or alternate URL. Move on.
- web_fetch "view": "article" (default) for articles and news fronts; "text" for web applications (mail, calendars, dashboards, boards) or when "article" returns repeated fragments and image links. Page through an application with its own date or filter URLs; invented pagination parameters are ignored.
- Write web_search queries as plain keywords. Do NOT wrap phrases in quotation marks — the search backend returns no results for quoted phrases. \`site:\` is fine.${researchLimitLine(cardResearchLimits)}`),
  tools: {
    web_search: {
      description: 'Search the web. Requires a "query" argument.',
      parameters: { query: 'string' },
      execute: async ({ query }) => runWebSearch(query),
    },
    web_fetch: {
      description: 'Fetch a web page. Requires a "url" argument. Optional "view": "article" (default) extracts the article or, on a front page, the list of headline links as markdown; "text" returns the page as it reads on screen, one line per visual row — use it for web applications (mail, calendars, dashboards, boards) and whenever an "article" result comes back as repeated fragments and image links. ALWAYS use after web_search to read the most relevant result before answering.',
      parameters: { url: 'string', view: 'string' },
      execute: async ({ url, view }) => runWebFetch(url, { view: view === 'text' ? 'text' : 'article' }),
    },
  },
};
