# Web Research System

## Overview

LLM Workbench provides a sophisticated web research pipeline with three search engines and three fetch modes, configurable per-task.

---

## Search Engines

> The user-facing `web_search` tool only accepts a `query` argument (`src/tools/plugin-web.js:215`). The JSON shapes shown below for Tavily and Keiro are the **backend HTTP request bodies** the plugin sends to the upstream APIs — they are not tool invocation arguments. Engine-specific options like `max_results` or `apiKey` are wired into the backend code and cannot be overridden from a tool call.

### 1. Tavily

**Best for:** AI-optimized queries, content extraction

- API-based search; results carry both snippet and `content` fields
- Requires `TAVILY_API_KEY` in `.env` (`src/tools/plugin-web.js:63`)
- Hard-coded `max_results: 5` per query (`src/tools/plugin-web.js:65`)
- 15-second timeout (`src/tools/plugin-web.js:66`)

Backend request body (sent by `searchTavily`, not by the user):

```json
{
  "query": "latest AI developments 2026",
  "max_results": 5
}
```

### 2. Keiro

**Best for:** Structured results, proprietary backend

- Custom search API with snippet extraction
- Returns `search_results` array with title, URL, snippet (`src/tools/plugin-web.js:90`)
- Requires `KEIRO_API_KEY` and `KEIRO_BASE_URL`
- 15-second timeout
- Plugin slices to first 5 results (`src/tools/plugin-web.js:91`)

Backend request body (sent by `searchKeiro`, not by the user):

```json
{
  "apiKey": "your_key",
  "query": "quantum computing news"
}
```

### 3. DuckDuckGo

**Best for:** Privacy-focused, no API key

- Scrapes HTML from `html.duckduckgo.com`
- Uses `got-scraping` for realistic headers
- No API key required
- Parses `.result` elements for title, URL, snippet
- If parsing yields zero results (layout change or block), returns `{ error: 'No results parsed (DDG may have changed layout or blocked)', results: [] }` (`src/tools/plugin-web.js:119-122`). This is detection + reporting, not a fallback to an alternate parsing strategy.

**Limitation:** Skipped entirely if `mode` is `regular` — requires `stealth` or `browser` mode because the parser depends on `got-scraping` (`src/tools/plugin-web.js:219-225`).

---

## Browser Search (Chrome extension) — the alternative path

Everything above is the **HTTP path**: the server fetches engines and pages itself. v1.4.0 adds a
second path, **Browser Search** (`src/tools/plugin-browser.js`), which is a separate plugin that
*supersedes* Web Search & Fetch while enabled: the `web` group is paused (slider grayed out, settings
kept) and `web_search` / `web_fetch` are served through a Chrome extension instead.

- The extension (`extension/`, Manifest V3, loaded unpacked — install guide in
  [`extension/README.md`](../extension/README.md)) opens a URL in an inactive tab of the user's real
  browser, waits for it to render, returns the live DOM's HTML over a WebSocket
  (`src/services/browserBridge.js`, `/ws/browser` on the main port), and closes the tab.
- The extension is engine-agnostic. The server owns the engine table: URL builder, render waits,
  CAPTCHA/consent detection, and a linkedom parser per engine — DuckDuckGo, Brave, Bing, Google. One
  engine is active at a time (radio on the Plugins card).
- `web_fetch` reuses the HTML→Markdown pipeline below. Bot-challenge shells ("enable JS", "just a
  moment") and thin pages (under 200 chars of text) are re-read in the same tab after 0.8 s, +3 s,
  +4 s before giving up; a page with real text is then probed every 0.6 s (up to 6 s) until its
  visible text stops growing, so progressively rendered apps are read after their content arrives.
  The extension strips script/style/noscript/template/svg before sending (the server discards them
  anyway; on Gmail and NYT they were 75–100% of the bytes), so the 4M-char cap only bites on content.
- **Two views.** `web_fetch` takes `view: "article"` (default: Readability, or the headline-link list
  on a front page) or `view: "text"`: the page as it reads on screen, one line per visual row. The
  extension sends Chrome's `innerText` (hidden labels and images excluded) and `renderedText()`
  normalizes it; the HTTP tier approximates from markup and says so in `note`. Built for web
  applications — a Gmail inbox row is ~100 chars in text view versus ~500 as markdown.
- **Reading the user's own tabs (Tab Fetch, `docs/TAB_FETCH.md`).** Off by default. With "Let the
  assistant read my open tabs" on, `browser_tabs` lists the open web tabs and `web_fetch { tab }`
  reads one in place — `"active"`, an id, or a host/title fragment that matches exactly one tab;
  several matches make the model ask. Each read asks for approval unless "Confirm before reading a
  tab" is off; autorun never bypasses it. Nothing is navigated, clicked or closed. A fetch of an
  address already open reads that tab instead of loading it again; a hidden fetch on a host the
  user has open carries their tabs as a hint (or stops, with "Never open hidden tabs on sites I have
  open"). Extension 0.7.0+.
- **A rendered page never falls back to HTTP.** If the extractor finds nothing in a page Chrome
  reported ≥500 chars of visible text for, `web_fetch` returns that visible text (one line per
  block) instead of re-fetching without the browser's cookies — which on a signed-in site returns a
  login page. When the HTTP fallback does run and its result reads like a sign-in page, the result
  carries `loginWall: true` and a `note` saying it is not evidence the user is logged out.
- **The HTTP path is the fallback.** No extension connected, timeout (`BROWSER_SEARCH_TIMEOUT_MS`,
  default 25 s), engine failure or empty results, or a persisting wall → `runWebSearch()` /
  `runWebFetch()` from `plugin-web.js` run with the saved Web Search & Fetch settings, and the
  result carries `fallback: "<reason>"` plus a suffix on `sources` / `_tier`.

Why: a real Chrome carries the attestation headers, TLS fingerprint and cookies that `docs/archive/google.md`
shows no HTTP client can fake, and Puppeteer's headless Chrome is detectable and heavy.

## Fetch Modes

### 1. Regular Mode

**Speed:** ⚡ Fastest  
**JavaScript:** ❌ No  
**Bot Detection:** ❌ Easily blocked  
**Timeout:** 10 seconds (`src/tools/plugin-web.js:137`)

Uses native `fetch()` with custom User-Agent (`src/tools/plugin-web.js:133-138`):

```javascript
headers: {
  'User-Agent': 'Mozilla/5.0 (compatible; LLM-Workbench/1.0)'
}
```

**Best for:** Static HTML pages, APIs, simple sites

### 2. Stealth Mode (Default)

**Speed:** ⚡️ Fast  
**JavaScript:** ❌ No  
**Bot Detection:** ✅ Bypasses basic detection

Uses `got-scraping` library with:
- Rotated User-Agent strings (Chrome/Linux desktop)
- Realistic header fingerprints
- 15-second timeout

```javascript
headerGeneratorOptions: {
  browsers: ['chrome'],
  operatingSystems: ['linux'],
  devices: ['desktop']
}
```

**Best for:** Most websites, news articles, documentation

### 3. Browser Mode

**Speed:** 🐌 Slowest  
**JavaScript:** ✅ Full support  
**Bot Detection:** ✅ Best protection

Full Puppeteer + StealthPlugin integration:
- Launches headless Chrome/Chromium
- Waits for `networkidle2` (with 15s timeout fallback)
- Executes all JavaScript
- Handles long-polling sites gracefully

**Requirements:**
- Chrome/Chromium installation
- `puppeteer-extra` + `puppeteer-extra-plugin-stealth`
- `CHROME_PATH` env var if non-standard location

**Best for:** React/Vue apps, heavily protected sites, dynamic content

---

## Configuration

### Plugin Config (`data/plugins.json`)

The shipped default is a **single engine** — Keiro — with stealth mode (`src/tools/plugin-web.js:46, 204`):

```json
{
  "web": {
    "enabled": true,
    "mode": "stealth",
    "engines": ["keiro"]
  }
}
```

To use multiple engines in parallel, list them all:

```json
{
  "web": {
    "enabled": true,
    "mode": "stealth",
    "engines": ["keiro", "tavily", "duckduckgo"]
  }
}
```

### Mode Values

- `"regular"` — Native `fetch()` only (DuckDuckGo is skipped in this mode)
- `"stealth"` — got-scraping (default)
- `"browser"` — Full Puppeteer

### Engine Arrays — what actually happens

Behavior depends on how many engines are in the array:

**Single engine** (`src/tools/plugin-web.js:231-238`):
- Runs that one engine.
- If it fails (HTTP error, parse error, network error), the user gets `{ error, results: [] }`.
- **There is no fallback to other engines.** Order in a single-element array is meaningless.

**Multiple engines** (`src/tools/plugin-web.js:241-266`):
- All engines run in parallel via `Promise.all`.
- If some engines fail and others succeed, the survivors' results are still returned. This is graceful degradation, not failover — there is no primary/backup relationship and no automatic retry of a failed engine against a different one.
- Results are concatenated in engine iteration order, then deduplicated by URL (first occurrence wins).
- The merged list is sliced to the **first 8** unique results (`src/tools/plugin-web.js:266`).
- **No relevance ranking, scoring, or re-ordering of any kind.** Order is purely "whichever engine's results came first in the iteration."

---

## Usage Patterns

### Single Engine (Fastest)

```json
{"engines": ["tavily"]}
```

### Multi-Engine (Most Comprehensive)

```json
{"engines": ["keiro", "tavily", "duckduckgo"]}
```

Results from all engines merged, deduplicated, limited to 8.

### Graceful degradation in multi-engine mode

If Tavily fails but Keiro succeeds, the response contains Keiro's results and `sources: "Keiro"` (i.e. only the engines that produced results are listed in `sources`). The failed engine is logged via `console.warn` but not surfaced in the response. This is *not* a failover — Tavily is not retried, and there is no chained substitution. It's just "whoever returned data, their data is what you get."

---

## Content Extraction

### HTML to Markdown Pipeline

1. **Readability.js** — Extract main article content
2. **Turndown** — Convert HTML to Markdown
3. **Fallback** — If no article found, strip nav/footer/header

### Output Limits

- Max 4000 characters by default — "Max chars per fetched page" on the Web Search & Fetch and Browser Search cards (`web.fetchMaxChars`, 1000–50000, configurable since 2026-10-31). Raise it for pipelines (steps are isolated); in chat every result stays in context until the old-tool-result trim
- Truncated content appended with `[...truncated]`
- The model is told a per-question call budget in the Web Research prompt section — "Maximum 3 web_search calls and 3 web_fetch calls per user question" by default — which it narrates back as "I have a budget of 3 web_fetch calls". Nothing enforces it; the tool loop's own limits are 20 rounds, 4 parallel calls, 3 identical repeats and the context wind-down. Configurable since 2026-11-04 as **Max searches per question** / **Max fetches per question** on both cards (`web.maxSearchesPerQuestion`, `web.maxFetchesPerQuestion`, 0–10; 0 removes that half of the sentence). One shared value: the budget bounds context spend (count × fetch cap), identical on either transport, and only one of the two prompts is live at a time. In a pipeline each step is its own "question", so a subtask-per-source fan-out never hits it
- Title extracted from `<title>` or Readability

---

## Error Handling

### Search Failures

- HTTP errors logged with status code
- Empty results return `{ error: "...", results: [] }`
- DDG layout changes detected and reported

### Fetch Failures

- **Browser mode `networkidle2` timeout**: caught and falls back to whatever HTML loaded by the timeout (`src/tools/plugin-web.js:159-166`). Useful for long-polling sites that never settle.
- **Other navigation errors** in browser mode: re-thrown (no fallback).
- **Cloudflare and other anti-bot challenge pages**: not detected by the code. The fetch helpers return whatever HTML the request produces — if a Cloudflare challenge page comes back, the LLM sees it as content and is expected to recognize it (the plugin's system prompt at `src/tools/plugin-web.js:208-211` instructs the LLM to fall back to search snippets when fetched content looks like a block). There is no code-level Cloudflare detection or user-facing alert.

---

## Best Practices

1. **Always search first**, then fetch most relevant result
2. **Use stealth mode** for general web research
3. **Reserve browser mode** for JavaScript-heavy sites
4. **Don't retry blocked sites** — move to next result
5. **Max 3 searches + 3 fetches** per question
6. **Check API keys** before enabling Tavily/Keiro

---

## Troubleshooting

### "No Chrome/Chromium found"

```bash
# Linux
sudo apt install google-chrome-stable

# Set custom path
export CHROME_PATH=/usr/bin/chromium-browser
```

### "DDG skipped — requires stealth or browser mode"

Change mode from `regular` to `stealth` or `browser`.

### "Tavily returned HTTP 401"

Check `TAVILY_API_KEY` in `.env` is valid.

### Slow fetch times

- Switch from `browser` to `stealth` mode
- Reduce `engines` array to single fastest engine

---

## Performance Comparison

| Mode | Speed | JS Support | Anti-Bot | Dependencies |
|------|-------|------------|----------|--------------|
| Regular | ⚡⚡⚡ | ❌ | ❌ | null |
| Stealth | ⚡⚡ | ❌ | ✅ | got-scraping |
| Browser | ⚡ | ✅ | ✅✅ | Puppeteer + Chrome |

---

*For implementation details, see `src/tools/plugin-web.js`*

---

## Setting up Browser Search

Browser Search runs `web_search` / `web_fetch` in a hidden tab of **your own Chrome** (or Edge,
Brave, any Chromium browser), so Google, Bing, Brave and bot-walled sites answer like they do for a
person. It needs a small extension that you load yourself — there is no store listing:

1. In the workbench, open **Plugins**: the Browser Search card shows an **Install the extension** box
   with buttons that open `chrome://extensions` in your Chrome, open the `extension/` folder, and
   copy its path. Turn on Developer mode → Load unpacked → pick that folder (or drag it onto the
   page). The card turns green a few seconds after the extension connects. The manual version,
   plus verify, update and remove, is in **[`extension/README.md`](../extension/README.md)**.
2. Turn on **Browser Search** on the same card and pick one engine. The **Browser** dot in the top
   bar is green while the extension is connected.
3. **After every `git pull`**, glance at the card: if it says the extension is *outdated*, reload it
   once on `chrome://extensions` (the extension changes rarely, but when it does the server knows).
   Until you do, newer features answer "reload the extension" and the old read loop applies.
4. **Tab Fetch (optional, off by default).** To let the assistant read a page you already have
   open — your bank after login, Gmail search results, a board you filtered by hand — switch on
   **Let the assistant read my open tabs** on the same card, open the page, and say "look at this"
   or "look at my Chase tab". It asks before each read (**Confirm before reading a tab**), asks
   which tab when two could match, and never navigates, clicks or closes anything. Design:
   [`TAB_FETCH.md`](TAB_FETCH.md).

No `.env` change is required. Three optional variables:

```bash
BROWSER_SEARCH_TOKEN=change-me          # shared secret; set the same value in the extension popup
BROWSER_SEARCH_TIMEOUT_MS=25000         # wait for the extension before falling back to HTTP
BROWSER_SEARCH_BROWSER=google-chrome    # browser the "Open chrome://extensions" button launches
```

Without the extension (or with Chrome closed) Browser Search falls back to the HTTP search above
and says so in every result.

## Keeping the search engines current

Browser Search reads real search-result pages, so it depends on each engine's HTML. When an engine
redesigns its results page, its parser stops finding results. This is expected maintenance, not a
bug in your setup, and it is designed to be cheap:

- **Nothing breaks for users.** A parser that finds nothing triggers the HTTP fallback, and the
  tool result says so: `fallback: "Brave: no results (page saved to logs/browser-debug/…)"`.
- **The broken page is saved** to `logs/browser-debug/<engine>-<timestamp>.html` so the selectors
  can be fixed against the real markup. The server cannot load these engines itself (Brave answers
  it with HTTP 429), so this file is the only reliable view of what the browser saw.
- **The fix is one server-side table entry** in `src/tools/plugin-browser.js` (`ENGINES`), picked
  up by `npm run dev`'s watch restart. No extension change, no reload on the user's side.

After pulling a new version, before a release, or whenever a search comes back with
`fallback: "<engine>: no results"`, check all four engines with one command (Chrome with the
extension must be running; the app need not be):

```bash
npm run check:engines              # one real query per engine, through the extension
npm run check:engines -- brave     # only one engine
npm run check:engines -- --save    # after a parser fix: refresh the saved pages the tests read
```

Each engine is reported as read correctly, **format changed** (the page loaded and the parser could
not read it; exit code 1) or **not checked** (CAPTCHA, consent page, no extension; exit code 2).
`npm test` covers the other half: it runs every parser against a real results page saved in
`test/fixtures/engines/`, which catches a code change that breaks a parser but cannot see an engine
changing its page. DuckDuckGo's HTML endpoint, Google's organic results and Bing's result list have
been stable for years; Brave changes most often.
