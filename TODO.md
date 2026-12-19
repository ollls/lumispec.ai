# TODO

## Isolate applets from the app

Added 2026-11-14.

**Problem.** Applet iframes are created with `sandbox="allow-scripts allow-same-origin"`
(`src/public/js/app.js`, `createAppletIframe()`). With both flags on a `srcdoc` iframe the applet
runs with the app's own origin, so its script can:

- call every API route the page can: approve a pending command (`/api/conversations/:id/confirm`),
  toggle plugins, use the E*TRADE routes while connected;
- read any local file through `/api/file?path=…`;
- reach into the parent page (`window.parent.document`) and remove its own sandbox attribute.

Applet code is written by the model, and the model reads web pages, so an instruction injected into
a fetched page can end up as script with full access to the app. The README lists "Sandboxed
iframes" under Safety defaults, which overstates what this gives.

**Why it is this way.** `allow-same-origin` was added so applets can `fetch('/files/…')` for their
data (commit `eb126e1`).

**Fix.** Drop `allow-same-origin`, so the iframe gets an opaque origin, and open only what applets
need to that origin:

- [ ] Send a CORS header (`Access-Control-Allow-Origin: *`, GET only) on `/files/*` and `/lib/*`,
      and on nothing else.
- [ ] Do the same for `GET /api/files?match=…`: the template review tells templates to discover
      their data files with it (`REVIEW_SYSTEM_PROMPT` in `src/services/templateReview.js`).
- [ ] Decide what to do about `/api/file?path=…`. The applet prompt tells the model to use it for
      local images. An `<img>` still loads it cross-origin, but it serves any absolute path, so
      consider limiting it to image types or to chosen directories.
- [ ] Set `iframe.sandbox = 'allow-scripts'` and check what else relied on the shared origin:
      the resize `postMessage`, the applet diagnostics script (`APPLET_DIAG_SCRIPT`), the
      Chart.js fit plugin (`applet-fit.js`), and the Troubleshoot report, which reads the
      iframe's document from the parent (rendered height, visible text, canvas count) and would
      have to get those by `postMessage` instead.
- [ ] Run every saved template and a few fresh applets (svg, chartjs, html with a `/files/` fetch)
      and confirm they still load their data and resize.
- [ ] Update the README's Safety defaults line and the Security note in `CLAUDE.md` to say what the
      sandbox does and does not isolate.

**Wording corrected 2026-11-14.** The README's Safety defaults and the Security note in
`CLAUDE.md` now say applets run with the app's origin and are not isolated. The last checkbox above
is for rewriting those lines again once the fix lands.

## First request after an app start re-reads the whole prompt

Added 2026-11-21.

**Seen.** In a freshly started app, the second turn of the first conversation reused nothing from
llama-server's KV cache: 7,287 of 7,287 prompt tokens were read again (`cacheN: 0` in the Llama
Dashboard's speed record). The next conversation's turns each re-read 81 to 90 tokens, and the
same three-turn pattern sent straight to llama-server reuses the cache normally, so the server is
not the cause.

**Likely cause, not confirmed.** The system prompt differs between the first and the second
request after a start. Several plugins build their prompt section from a cache and refresh it in
the background (`cachedResearchLimits()` in the web plugins, the Books and Tab Fetch caches), so
the first build can use defaults and the second the saved values.

**Cost.** About two seconds, once per app start, on a 7K-token prompt.

- [ ] Diff the system prompt of the first and second request after a start.
- [ ] If it differs: warm those caches in `loadPlugins()` before the server starts listening.

## Llama Dashboard on macOS and Windows

Added 2026-11-21, decided the same day: **keep it simple.** Off Linux the dashboard probes
nothing on the machine (not even `nvidia-smi` on Windows) and shows only what llama-server
reports itself: Server, Model and Speed, plus Updates when `LLAMA_CPP_DIR` names a checkout. The
same rule applies everywhere: a card with nothing to show is left out, and one line under the
cards says what the full panel needs (Linux, an NVIDIA card, llama-server on the same machine).

Simulated by starting the app with `process.platform` set to `darwin` and `win32`; not run on a
real Mac or Windows machine.

Only if someone asks for more:

- [ ] macOS: process, launch command and uptime through `ps`, which would also locate the
      checkout for Updates without `LLAMA_CPP_DIR`.
- [ ] Windows: the same through PowerShell (`Get-CimInstance Win32_Process`), and `nvidia-smi`
      for the GPU card. Needs someone who can run it.

## Notes editor for templates

Added 2026-11-22.

**Problem.** A template's notes (the author's instructions to the assistant: which files to build,
which symbols to fetch, what never to change) can only be created by putting an HTML comment at the
top of the markup before saving, or by calling `PATCH /api/templates/:id` by hand. The Templates
menu shows them (☰ with a tooltip, `renderTemplates` area of `src/public/js/app.js`) but cannot
add or change them, and the only user-facing mention is one line in the README's v1.5.4 summary.
Of the 10 saved templates one has notes (CHPY), the one written on purpose.

**Fix.** The route already accepts `notes` (an empty string clears them), so this is frontend plus
docs:

- [ ] Show ☰ on every template row (dimmed when there are no notes) and open a small editor on
      click: a textarea with the current notes, Save and Cancel, Escape cancels.
- [ ] Save through `PATCH /api/templates/:id` with `{ notes }` and refresh the row.
- [ ] Say in the editor what notes are for in one line: instructions the assistant reads with the
      template and does not copy into the applet.
- [ ] Describe notes in the user docs (README's Templates section), including the leading-comment
      convention and `template_save` writing them back.

## Agents: pass material to an agent by reference

Added 2026-12-10 (`dev2`, Agents — see `docs/dev/AGENTS_DESIGN.md`).

**Problem.** An agent's only input is the `task` text the chat writes (`agent { name, task }`;
`runAgent()` sends the agent's prompt plus that one user message). To give an agent material the
chat already has — two answers to compare, a fetched page, an earlier tool result — the chat must
write it all out again inside `task`:

- it costs generation time: the material is produced again token by token (two 1,500-token answers
  ≈ 40 s at ~80 tok/s) before the agent even starts;
- the chat may shorten or paraphrase while copying, so the agent works on the chat's version, not
  the original — more likely with a small model;
- a long text in a tool-call argument is where call syntax breaks most often.

**Design it together with `conversation_read`.** The two are complementary ways to get the same
conversation's material to an agent, and must share one model of "what can be referred to":

- `conversation_read` (core tool, `src/services/conversationRead.js`) already works for an agent
  that has it ticked: its tool calls carry the chat's `conversationId`, so it can *pull* earlier
  turns' tool results, applets and reasoning by `message` / `tool` index, verbatim, at the cost of
  one tool round. It cannot see the turn in progress (its placeholder is skipped) and cannot read
  an answer's own text.
- The reference mechanism below would let the app *push* material into the agent's task — the
  current turn's results included — with no round spent.

Decide both together: one numbering and one reference form for messages and tool results (the
chat must not juggle two), which side handles earlier turns vs the current one, whether
`conversation_read` gains `what: "answer"` (needed for "pick the better of answers 3 and 5"), and
how the `## Agents` section tells the chat which to use. An agent with `conversation_read` is no
longer "sees only its task" — that stays a per-agent choice, stated in the editor.

**Idea.** Let the task point at stored material, and have the app put the text in:

- [ ] Decide the reference form, e.g. `{"name": "Judge", "task": "…", "attach": [3, 5]}` with the
      numbers of this turn's tool results (the numbering `conversation_read` already uses), or
      `"attach": ["message:4"]` for an earlier answer.
- [ ] In `runAgentTool()` (`src/tools/plugin-agents.js`), resolve each reference from the turn's
      tool results / stored messages and append it to the agent's user message under its own
      heading ("Attached 1 — web_fetch https://…"), word for word; refuse an unknown reference with
      the list of valid ones.
- [ ] Count attachments against the agent's context budget before the run starts, and cut each to a
      stated size with a note (as tool results are) rather than letting the first round overflow.
- [ ] The tool loop must expose the current turn's tool results to `runAgentTool()` without changing
      the chat loop's behaviour (Agents stay isolated from `conversations.js` / `taskProcessor.js`:
      read what is already in the tool `context`, or add a read-only accessor).
- [ ] Tell the chat in the `## Agents` section how to attach, and record attachments in the run
      record (which reference, how many characters) so the Runs tab shows what the agent was given.

## Agents: let the chat show an agent's answer as it is

Added 2026-12-10 (`dev2`, Agents — see `docs/dev/AGENTS_DESIGN.md`).

**Problem.** An agent's answer reaches the user only through the chat's final answer, so the chat
generates it again. Measured on 2026-12-10, 3 slots, local Qwen: CNN HEADLINES and BBC HEADLINES ran
in parallel in 25 s and returned ~1,400 tokens of headlines; the chat's final answer was 3,461
tokens and took 50 s — the two lists copied plus ~2,000 tokens of its own formatting and comment.
Copying can also reword, drop or merge lines.

This is right when the chat really works with the text (compares sources, finds duplicates,
answers a question from it); it is waste when the user asked for the agent's output itself.

**Option 1 — one sentence per agent (no code).** The chat reads only an agent's routing line
(`What it does` / `Use it when` / `Not for`), never its prompt, so the sentence goes in
`What it does`, and it must name the condition — a bare "show it as it is" risks a small model
pasting both lists and skipping the requested comparison, or doing both:

> When the user asked only for the headlines, show its list as it is, without rewording or
> commentary; when they asked for more (compare, find duplicates, summarize), work from the list
> instead.

Saves the chat's extras (~2,000 tokens in the test), not the copying (~1,400 tokens, ~20 s); a
request the model may not follow. Costs ~30 tokens per agent in every chat's `## Agents` block.

**Option 2 — the app shows the answer.** The `agent` tool result carries the answer for the page;
the bubble shows it open, the chat is told the user already sees it and writes a line or two
around it. Removes the copying entirely.

- [ ] A per-agent choice ("show its answer to the user as it is"): for agents whose answer is only
      material for the chat, showing it is noise.
- [ ] Store the shown text with the reply, so printing, Obsidian export and later turns ("tell me
      more about headline 7") still have it — tool results are not replayed in history.
- [ ] Say in the `## Agents` block, for those agents only, that the user already sees the answer;
      the chat still works from it when the request asks for more than the list.
- [ ] Decide together with the reference entry above: both are about not re-typing an agent's text.

## Agents: an edit returns the file as it is now, instead of "read it again"

Added 2026-12-12 (dev4). Not urgent: run 31 passed as is; decide if edit-heavy runs keep coming out slow.

**Problem.** After an agent's own successful `source_edit` / `source_write`, `shrinkStaleCopies()`
(`src/services/agentLoop.js`) replaces every earlier copy of that file in its context with "changed
later in this run — read it again", and puts nothing in their place. The agent then spends rounds
finding its place again. mdcheck run 31, Coder 1 (local Qwen4-35B, 77 of 80 rounds, 460 s): 13 reads
of README.md (324 lines, 14 KB) around 5 edits — one whole read cut by the room trim, then bursts of
3–5 windowed reads (`offset` / `limit` 30–80 lines) after each edit to find the next spot, one edit
written from memory that failed (#56), and three windows at the end to check its work. `src/cli.js`
and `src/help.js` went the same way. Nobody else touched the files: its own edit made its own copy
stale.

**Idea (B).** A successful edit or write by an agent returns the whole file as it is now (≤ 15,000
chars, numbered lines), and the older copies are shrunk as today — one current copy, always the
newest thing in context, so the room trim (oldest first) leaves it alone. Larger file: the region
around the change plus a note that the rest needs a read. Agents only (a flag the agent loop sets);
the chat's `source_edit` unchanged. Not chosen: rewriting the old read in place (A) — the history
would show text the agent only wrote later, and a small model may redo an edit it thinks is missing.

**What it buys.** Not tokens: the file is processed once either way (~4K tokens for README, 1–2 s of
prompt processing). It saves the *generation* of each read call — on that run ~6 s a round, ~20
rounds, about 2 of 7½ minutes (~25%) on edit-heavy local work; little on Claude, nothing on tests.
Cost: a copy processed even when unused (last edit before a commit), and one more branch in the edit
result and in the stale-copy code.

**Against.** The user's preference for a few simple rules over more logic; rounds are only a number
(ceiling now 140). Cheaper alternatives if it is ever wanted:
- [ ] edit result shows ~10 lines around the change with their new line numbers (helps the final
      check and the next edit nearby, not a second spot 100 lines away);
- [ ] `source_edit { edits: [{ old_string, new_string }, …] }`, all or nothing — fewer edit rounds;
- [ ] Lead's template: docs (README, help) are a part of their own when they need more than a line or
      two (run 31: Coder 1 got code + help + README and used 77 rounds, Coder 2 only tests, 24).

## web_fetch cannot read PDFs

Added 2026-12-15.

**Problem.** `web_fetch` reads no PDF by any route, so the model reaches for `run_python`, and on
sites behind a bot check it gets nothing at all. Two cases on 2026-12-15, both in the Shasta County
conversation (`89757877…`, `logs/tools_2026-12-15.log`):

- **CF-055 form** (`shasta.courts.ca.gov/system/files/local-forms/cf055.pdf`, 19:57 UTC): the hidden
  tab returned 0 chars, the HTTP fallback answered "That address returned a binary file … web_fetch
  cannot read it" (`plainTextResult()` in `src/tools/plugin-web.js`). The model downloaded it with
  `urllib` and read it with `pdftotext` — that worked only because this site does not block scripts
  and `poppler-utils` happens to be installed.
- **Sheriff's Records Request** (`shastacounty.gov/media/25706`, 21:23–21:27 UTC): hidden tab 0 chars,
  HTTP fallback "binary file" (and `/media/25731` got Cloudflare's "Just a moment…"), `run_python`
  got **403 Forbidden** for both. The user then opened the PDF in their own tab; `web_fetch { tab }`
  read 0 chars and said *"has no readable text … is it still loading, or a blank page?"* — the page
  had loaded; the message is wrong for a PDF.

**Why.** Chrome shows a PDF in its built-in viewer. The page's DOM is only a stylesheet link to
`chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/pdf_embedder.css` and an empty `<body>`
(`logs/browser-debug/fetch-thin-2026-12-15T21-27-52-575Z.html`); the text is drawn by the viewer,
outside the page, so `extractPage` in `extension/background.js` has nothing to read. This holds for
every PDF opened in Chrome. The server has no PDF parser (`package.json`: no PDF library), and a
site behind Cloudflare refuses the server's own requests (no browser cookies or clearance), so on
such sites the user's browser is the only thing that can get the file.

**Ways to solve it** (A is the proposal; the others are recorded with why they rank lower):

- **A. Extension fetches the file inside the tab, server extracts the text.** In the hidden tab or the
  user's tab, when `document.contentType === 'application/pdf'` (or the DOM is the viewer shell
  above), run `fetch(location.href)` in that tab: same origin, the user's cookies and Cloudflare
  clearance, like a click by the user. Send the bytes (base64, capped, e.g. 20 MB) with the page
  result; the server parses them. Works for hidden fetches and Tab Fetch reads without the HTTP
  fallback, so the "never swap the user's session for a cookie-less re-fetch" rule holds. Needs an
  extension version bump and a reload at `chrome://extensions`; the bridge must check the new
  capability and say "reload the extension" when it is missing.
- **B. Server-side PDF text for addresses it can download itself.** Where the HTTP tier gets the bytes
  (CF-055: the site allows it), parse them instead of returning `BINARY_URL_ERROR`. Cheap, and
  covers sites without a bot check even with the extension off. Complements A, does not replace it
  (403 on `shastacounty.gov`).
- **C. Parser choice** (for A and B):
  - `unpdf` (npm, wraps Mozilla pdf.js): installs with `npm install`, same on Linux / macOS /
    Windows, a few MB in `node_modules`, layout of columns rougher than poppler. **Preferred** —
    keeps the app installable with `npm install` alone.
  - `pdfjs-dist` directly: same engine, more code of our own.
  - `pdftotext` (`poppler-utils`, system package): best layout (`-layout`), fast, already on this
    machine, but outside npm — every user must `apt install poppler-utils` / `brew install poppler`,
    and `web_fetch` must say so when it is missing.
- **D. Scanned PDFs** (no text layer; the court's fee schedule `filingfees.pdf` is 17 image pages —
  the model tried `pdftoppm` + `tesseract`, not installed, 3 calls wasted). Do not OCR by default
  (`tesseract-ocr` ≈ 30 MB + language data). Return a clear result instead: "scanned PDF, N pages,
  no text layer — open it in the browser"; the page count tells the model to stop trying.
- **E. `chrome.downloads` into a folder the server reads.** Rejected: needs the `downloads`
  permission, leaves files in the user's Downloads (the FRED CSV problem of 2026-11-29 — see the
  "An address that is a file is not opened in Chrome" note in `docs/dev/TOOLS.md`), and is slower.
- **F. Read the Chrome PDF viewer's own text.** Rejected: the viewer is another extension's page;
  an extension cannot script it, and there is no API for its text.
- **G. Prompt only** (tell the model "PDFs: ask the user to download it"). Not a fix; at most the
  message for when A is unavailable.

**Steps for A + B + C (unpdf) + D:**

- [ ] `extension/background.js`: detect a PDF page; `fetch(location.href)` in the page world; return
      `{ pdf: { base64, bytes, truncated } }` with the page; new capability `pdf`; bump version.
- [ ] `src/services/pdfText.js` (pure): bytes → `{ text, pages, scanned }` with `unpdf`; cap by
      `web.fetchMaxChars`; `scanned` when pages > 0 and text is near empty. Test with a small
      fixture PDF (text) and an image-only one.
- [ ] `plugin-browser.js` `renderFetched()` / `readUserTab()`: a page carrying `pdf` → text result,
      `_tier` "extension (PDF, N pages)", `format: 'PDF text'`; an old extension → a note asking for
      a reload instead of "is it still loading?".
- [ ] `plugin-web.js`: the HTTP tier parses a PDF body (magic `%PDF-`) instead of the binary-file
      error; `fileKindOfUrl()` already treats `.pdf` as a page.
- [ ] Fix the misleading "is it still loading, or a blank page?" message when the DOM is the PDF
      viewer shell, even before A lands.
- [ ] Re-run the two cases above (CF-055 over HTTP; `shastacounty.gov/media/25706` in a hidden tab
      and in an open tab) and check that no `run_python` follows.
- [ ] Docs: `docs/dev/PLUGINS.md` (Browser Search / Tab Fetch), `docs/dev/TOOLS.md` (`web_fetch`
      row), `extension/README.md`; dependency line in README.
