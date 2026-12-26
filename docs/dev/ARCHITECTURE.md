# Key architecture details and conventions

> Developer reference moved out of CLAUDE.md on 2026-12-13. Detail, history and measurements; CLAUDE.md keeps only the rules and pointers.

## Key Architecture Details
- `.env` file is **required** — config.js exits if missing
- Project directory (`SOURCE_DIR`) served at `/files/` path (dynamic, follows `source_project` switches)
- llama-server sends `timings` (not OpenAI `usage`) — backend normalizes to `usage` format
- Tool results sent to LLM as `user` role messages: `Tool "name" result: {json}`
- Large tool results: auto-saved to file, only summary sent to LLM context (markdown tables truncated to 30 rows)
- Image data (`_images`), rate maps (`_rateMap`), and diff previews (`_diff`) stripped from LLM context but sent to frontend via SSE
- Vision: images sent as base64 `image_url` parts in OpenAI multipart format
- Template `[template: name]` expansion (`src/services/templateExpansion.js`, pure, tested in `test/templateExpansion.test.js`) tells the LLM to fetch fresh data first, update all dates/values, keep layout intact — and, when the template names its own data sources, to fetch **every** one of them: the per-question web_search/web_fetch budget (see **Research limits**) does not apply to a template's sources. Added 2026-11-04 after the model, refreshing the eight-outlet World NEWS template, deliberated between fetching three outlets and substituting searches for front pages
- **Template notes** (`tpl.notes`): the author's instructions to the assistant — which files to build, which symbols to fetch, what never to change — are written as HTML comments ahead of the markup (after an optional doctype). `splitTemplateNotes()` (`templateExpansion.js`, pure) lifts them off on every save (`createTemplate`/`updateTemplate`) and once on load for older records (`load()` rewrites `templates.json`), so `html` holds only what the model copies and the review rewrites. `templateInstruction()` shows the notes **outside** the code fence under "Template notes — … do not copy them into the applet"; with no notes the text is byte-identical to before. `PATCH /api/templates/:id` takes `notes` (empty string clears); new `html` with a leading comment replaces them, review output (markup only) leaves them alone. `template_save` writes them back as the leading comment (`renderTemplateFile()`), so a file round-trips. The Templates menu shows ☰ with the notes as tooltip. The LLM review receives them as context only (`reviewUserMessage(html, issues, notes)`: a "Template notes … must NOT appear in your output" block ahead of the audit), `contractIssues(html, notes)` in the audit flags a file the notes name that the HTML never references (by name or match keyword) and a promised `header:` column it never mentions, and a model that echoes the notes as a leading comment has them stripped before the guard (`splitTemplateNotes`), so `changed` compares markup with markup. Added 2026-11-07: the CHPY template's 1,761-char comment was copied into every applet (13.1K chars verbatim at temperature 1.0), and one stray `)` in a regex literal made the whole script a SyntaxError — the applet sat on "Loading…" with no data and no error
- Conversations auto-titled from the first visible user message **as typed** (`autoTitle()` in `routes/conversations.js`: first sentence, 120 chars; a message that is only `[template: X]` tags becomes `Template: X`); hidden session init prompts skipped. The pre-expansion text is used — the expanded message starts with the template instruction block, and every template run used to be titled "Use this saved HTML applet…" (2026-11-07)
- **Date/time is never in the system prompt.** `getDatetimeStamp(date)` (`src/tools/index.js`) renders a
  `[Now: ...]` line that is appended to every user message *as sent to the LLM*, never stored. Every
  stored message carries `sentAt` (set in `addMessage`), and the history rebuild re-derives each user
  message's stamp from it, so earlier turns are byte-identical across requests. The system prompt is
  therefore stable between turns and llama-server's KV cache prefix holds: measured 6,393 processed
  prompt tokens on a cold slot, then ~80 per turn with Retain on (only the new question). A clock in the
  system prompt used to force a full re-prefill on every turn. Messages without `sentAt` (older pinned
  conversations) are sent as stored. The pipeline stamps each step's user message at step time.
- Prompts/sessions titled by LLM via separate non-streaming completion (defensive prompt with triple-backtick wrapping, HTML stripping, error/refusal detection)
- Weather tool auto-adjusts `startDate` to tomorrow if today or earlier (LiteAPI requirement)
- Search engine switchable at runtime via POST `/api/health/search`
- Applet HTML in assistant messages stripped from LLM history context (replaced with the `appletPlaceholder(type)` line), kept in stored messages for frontend re-rendering
- Tool commands (`source_run`, `source_test`, `run_python`) run through `runShell()` (`services/shellRun.js`), never `execSync`
- Applet bubble width: `contentSpan` appended to bubble BEFORE `renderFormattedContent()` so parent traversal works for `max-w-[85%]` removal
- **Live data is not tracked; it starts from `defaults/`** (2026-12-26). `data/prompts.json`, `templates.json`, `sessions.json` and `tasks.json` used to be tracked by git and rewritten by the running app, so using the app left the project with uncommitted changes: with Lumispec as its own project, a Tester check of Lead's 13-minute run ended in no verdict after 6 ms over `data/sessions.json` (the Tester checks committed work and refuses a project with anything uncommitted). Now the shipped content is in `defaults/` (tracked) and `data/` holds only the live copies (ignored): `seedDataDefaults()` (`src/services/dataDefaults.js`, called first in `server.js`) copies a default into `data/` when the file is missing, and never replaces one that is there — an emptied list stays empty. To change what a new install starts with, edit `defaults/`. **Upgrading a clone**: git removes the four tracked files from `data/` on the pull (the next start puts the shipped ones back); a clone that changed them is refused by git until they are copied aside, then copied back after the pull. **Switching to a branch from before this change** makes git write its tracked copies over the live files without asking (an ignored file is not protected): copy `data/*.json` aside first. Tests: `test/dataDefaults.test.js`.
- `docs/HELP.md` — user-facing guide in plain language (no technical internals)

## Conventions
- ES modules (`import`/`export`) throughout
- No TypeScript, no bundler, no framework on frontend
- Tool results use `_markdown` key for rich display, `_autoSaved` for large results
- Reusable tabular helpers live in plugin-etrade.js — import and reuse in any plugin that needs CSV or Markdown table output:
  - `csvEscape(v)` — proper CSV value escaping (commas, quotes, newlines)
  - `toCsv(headers, rows)` — builds CSV string from headers array + 2D rows array
  - `toMd(title, headers, rows)` — builds GitHub-flavored Markdown table with title, pipe-escaping
  - Formatter map pattern (`formatters`/`mdFormatters` dicts) — clean dispatch for dual-format output
- E*TRADE data formatted with shared helpers (`formatExpiry`, `formatStrike`, `portfolioToCsv`, `transactionsToCsv`) — all in plugin-etrade.js
- Shared state stays in its plugin: `fileEditLocks` in plugin-source.js, `lastRateMap`/`lastPrebookId` in plugin-travel.js
