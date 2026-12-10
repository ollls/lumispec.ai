# LLM Workbench

## Project Overview
Multi-conversation chat interface connected to a local llama-server. Express-based web app with a dark-themed chat UI, SSE streaming, and slot management. In-memory store (no persistence across restarts).

## Tech Stack
- **Runtime**: Node.js (ES modules)
- **Framework**: Express v5
- **CSS**: Tailwind CSS v4 (CLI build)
- **Frontend**: Vanilla JS, no bundler
- **LLM Backend**: llama.cpp server (OpenAI-compatible `/v1/chat/completions` endpoint)
- **GPU**: NVIDIA RTX 5090
- **Dependencies**: `@mozilla/readability`, `linkedom`, `turndown` (web content extraction), `oauth` (E*TRADE), `imapflow` (Mail), `dotenv`

## LLM Server Configuration
Running Qwen3.8-27B (dense) on RTX 5090 (recommended backend; Gemma also supported — see README
"Choosing & running your model"). This is the configuration proven stable over long multi-step tool
flows — see the stability note below before adding flags:

```bash
export CUDA_VISIBLE_DEVICES=0  # Ensure RTX 5090 is used

./llama.cpp/build/bin/llama-server \
  -hf unsloth/Qwen3.8-27B-GGUF:Q6_K_XL \
  --n-gpu-layers 99 \
  --ctx-size 64000 \
  --flash-attn on \
  --cache-type-k q8_0 \
  --cache-type-v q8_0 \
  --spec-default \
  --spec-type draft-mtp \
  --temp 1.0 \
  --top-p 0.95 \
  --top-k 20 \
  --min-p 0.0 \
  --jinja \
  --port 8080
```

**Recommended layout on the RTX 5090 since 2026-11-14: one slot, 112K window** — the same script
with `--ctx-size 114688 --parallel 1` (run daily as `~/run-defiance-server-5090-p1.sh` with the
Defiance `Q6_K_P` weights). It trades parallel generation for context; see **Slots, window and
VRAM** below for the measurements.

Notes that matter for the code:
- **`--ctx-size`** is the source of truth for the context budget. Both tool loops read the live
  slot's `n_ctx` via the model client's `contextLimit({ slotId })` (llama → `slots.getSlotContextSize()`) and wind down at 80% (~51K tokens at 64000, ~92K
  at 114688) — see **Context Budget** below. `LLAMA_MAX_CONTEXT` in `.env` is only the fallback when
  slots are unreachable, and must not exceed the real window or the wind-down never fires.
- **`--cache-type-k/v q8_0`** (quantized KV cache) is what fits these windows next to a Q6 27B. It
  requires `--flash-attn on`, so keep that explicit rather than relying on `auto`.
- **Slots, window and VRAM** (measured 2026-11-14, llama.cpp build 11719 `5aeac37a3`, Defiance
  `Q6_K_P` 25.9 GB, CPU-only runs for buffer sizes and GPU runs for VRAM):
  - With the default slot count (auto = 4) the slots **share one KV pool** of `--ctx-size` tokens
    (`kv_unified = true` in the startup log). Every slot reports `n_ctx` = the full size because any
    one slot may use all of it — which is why the old test (one slot took a 56,001-token prompt with
    4 slots live) passed. It never meant 4 × 64K. `--parallel 4 --no-kv-unified` splits instead
    (16,128 per slot at 64000).
    **The default depends on the llama.cpp build** — read `kv_unified` in the startup log: the build
    on the RX 9060 XT machine (2026-12-10, Qwen4-35B-A3B) starts `-np 2` / `-np 3` with
    `kv_unified = 'false'`, i.e. `--ctx-size` split per slot (2 × 65,536, 3 × 43,776), and each
    slot's `n_ctx` is its share. `--kv-unified` asks for the shared pool there. Agents budget on
    the smallest slot window either way (AGENTS.MD, "Measured 2026-12-10").
  - What each slot does cost is **~600 MiB of recurrent state** (`llama_memory_recurrent`, 598.5 MiB
    per sequence), independent of the window.
  - KV cache at `q8_0`: 2,125 MiB for 64,000 tokens, 3,808 MiB for 114,688 (plus the MTP draft's
    own KV, 250 / 448 MiB).
  - So: 4 slots × 64K = 29.6 GB for llama-server (30.5 GB on the card with the desktop); 1 slot ×
    112K = 30.0 GB (30.9 GB). Three fewer slots free ~1.8 GiB, the extra 50K of window costs
    ~1.9 GiB. `--ctx-size 114688` with 4 slots dies at load with `CUDA error: out of memory`.
  - **Cache reuse when conversations alternate** (two 3.7K-token conversations, prompt tokens
    re-processed on each return): 1 slot → 4 of 3,701, with or without `id_slot` (llama-server saves
    the idle conversation to its RAM prompt cache, 8 GB limit by default, and restores it); 4 slots
    with `id_slot` named, **as this app does** (`services/models/llama.js`) → 3,701 of 3,701 every time (an
    idle slot is cleared from the shared pool when another slot starts a task, and naming the slot
    appears to prevent the restore); 4 slots, server-picked slot → 4 of 3,701. Not tested with
    conversations big enough to exceed the prompt-cache limit. On the 4-slot layout the app's slot
    pinning is therefore worth revisiting; on one slot it makes no difference.
  - **Four slots with a window each** (for cards with 48 GB or more): `--parallel 4
    --no-kv-unified --ctx-size <4×N>` — the server divides `--ctx-size` by the slot count — or
    `--parallel 4 --kv-unified-per-slot N` with no `--ctx-size`. Each slot then has its own KV and
    the same alternating test with `id_slot` named re-processed 4 of 2,821 tokens: this is the
    layout the app's slot pinning fits. 4 × 114,688 is projected by the server at 44.6 GB with these
    weights (KV 15,232 MiB + draft 1,792 MiB + recurrent 2,394 MiB). Sizing rule: 24.7 GB weights +
    0.6 GB per slot + 37 MB per 1,000 tokens of window per slot + 0.5 GB. README, "Choosing a slot
    layout", presents one slot (recommended) and this layout, and marks the default shared pool as
    not recommended.
  - One slot, one 99,071-token prompt: processed in 52 s. Four slots, two 48K prompts at once
    (97K into a 64K pool): both completed, one after the other.
- **`--spec-default` / `--spec-type draft-mtp`** — MTP speculative decoding, aimed at the tool-loop
  workload that dominates here.
- **Stability:** a tuned variant (`UD-Q6_K_XL`, `--ctx-size 65536`, `-np 1`, `--spec-draft-n-max 3`,
  `--cache-reuse 256`) produced an `NVRM: Xid 8` GPU channel hang under a tool-heavy session
  (2026-08-29 10:31; RC watchdog killed llama-server, no reboot required). `CRASH.md` records an
  earlier `Xid 79` on a different config. Change one flag at a time and watch
  `journalctl -t kernel | grep Xid` (`-k` is the current boot only and showed none of the three Xid 8
  events on record: 2026-08-29, 2026-11-09, 2026-11-16) — or the Llama Dashboard's Stability card.

## Project Structure
```
src/
  config.js                # Centralized config from .env (port, llama URL, search, etrade, liteapi, python, location, sourceDir, sourceTest)
  server.js                # Express server, entry point, calls loadPlugins() before listen, starts slot polling
  tools/
    index.js               # Core: plugin loader, registry, executor, parser, logging, confirmation, system prompt assembly, precision rules, plugin config
    plugin-core.js         # current_datetime, llm_status, conversation_read
    plugin-web.js          # web_search, web_fetch + Tavily/Keiro search backends
    plugin-execution.js    # run_python
    plugin-source.js       # source_read/write/edit/delete/git/run/test/project, template_save + file locks, diff helpers
    plugin-travel.js       # hotel, travel, booking + rate map cache, guest profile persistence
    plugin-etrade.js       # etrade_account + CSV/Markdown formatters, summarize helpers
    plugin-browser.js      # web_search/web_fetch via the Chrome extension bridge; owns the engine table (URLs + linkedom parsers); supersedes 'web'
    plugin-amazon.js       # Amazon Cart: amazon_cart (search, product, view, add) through the extension; pictures from the page, one page at a time, stops on Amazon's refusal page; every add confirmed, never buys (off by default)
    plugin-books.js        # Books: book_library, book_read; library card, background indexer, "Book only" exclusive mode (off by default)
    plugin-obsidian.js     # Obsidian export card + obsidian_export tool; manual Save to Obsidian only (off by default)
    plugin-mail.js         # Mail: `mail` tool — draft (always confirmed, never sent), and behind a card switch list / search / read / folders / reply drafts, read-only on the mailbox; card with a write-only app-password field (off by default)
    plugin-agents.js       # Agents: `agent { name, task }` hands a task to a stored agent (services/agents.js) run by services/agentLoop.js; `## Agents` promptTail; approvals named after the agent; Stop ends the run (off by default)
    plugin-memory.js       # Memories: `memory` tool (list/read/save/forget, always confirmed), card, promptTail block (off by default)
  routes/
    conversations.js       # CRUD + POST /:id/messages (SSE streaming), confirm/deny commands, refine endpoint
    tasks.js               # Task pipeline CRUD + reorder
    taskProcessor.js       # Task pipeline execution engine (context chaining, subtask merging, SSE events)
    slots.js               # Slot status, pin/unpin endpoints
    health.js              # Health checks: llama, internet, search engines (keiro/tavily), liteapi
    etrade.js              # E*TRADE OAuth flow (status, auth start, auth complete, disconnect)
    prompts.js             # Prompt library CRUD + reorder + LLM-generated titles
    sessions.js            # Session prompts CRUD (upsert by color, reorder, PATCH title, LLM-generated titles)
    tools.js               # List tools, toggle enable/disable (individual tool level)
    templates.js           # Template CRUD, background LLM review on save, on-demand review endpoint
    agents.js              # Agents store REST: list / create / get / patch / delete, GET /options (models, every tool with its plugin's state, defaults, limits)
    llama.js               # Llama Dashboard: GET /dashboard, POST /check-updates, POST /speed/reset
  services/
    conversations.js       # Conversation store (Map-based, pinned convs persisted to data/pinned/)
    models/                # Model clients (modelclient.md): ModelClient.js (abstract), llama.js, claude.js, index.js (clientFor, backend switch). Callers hold a client: `clientFor()` once per turn / run / request
    tools.js               # Backward-compat barrel (re-exports from ../tools/index.js)
    slots.js               # Slot monitor (polling, assignment, pin/unpin, per-slot n_ctx lookup)
    llamaDashboard.js      # Llama Dashboard: server/process/GPU/Xid/updates collectors, per-answer speed recorder (pure parsers tested)
    agentLoop.js           # Agents (AGENTS.MD), step 3: runAgent() — one agent's own prompt, tool allow-list, model client and tool loop; names no slot (server picks), budgets on the smallest window
    agents.js              # Agents (AGENTS.MD), step 4: the store — data/agents/<id>.md, validateAgent() (errors refuse a save, warnings are stored), runnableAgent() → runAgent()
    agentRuns.js           # Agents step 5b: a record per agent run (rounds, waits, tokens, tool calls with outcomes and timing), live event bus, logs/agent-runs_YYYY-MM-DD.jsonl
    browserBridge.js       # WebSocket endpoint /ws/browser for the Chrome extension (search/fetch requests, heartbeat, token)
    pdfToMarkdown.js       # Books: runs scripts/pdf_to_md.py (PyMuPDF) with page progress
    books.js               # Books library (data/books/<id>/), section splitting, index entries, search/read (pure parts tested)
    mail.js                # Mail: provider table (Gmail), address parsing, RFC 5322 message text, Drafts lookup, error wording, saveDraft()/testConnection() over imapflow (pure parts tested)
    mailTidy.js            # Mail clean-up: keep / remove / review rule over senders and headers, inbox scan, one-step sender filters, move to Trash in batches, operations log and undo (pure parts tested)
    mailCredentials.js     # Mail: MAIL_USER / MAIL_PASSWORD written into the app's .env by the card (only those two lines touched), never in plugins.json
    memory.js              # Memories storage (data/memory/<slug>.md), color visibility, the "## Memories" prompt block (sync, pure parts tested)
    llamaGuard.js          # recognises commands / scripts / Python that would stop llama-server (pure parts tested)
    shellRun.js            # runShell(): tool commands in their own process group, timeout ends the whole tree
    toolFormat.js          # tool-call syntax the prompt asks for (json | xml) from the model's chat template; prompt section, repair/reminder texts (pure parts tested)
    secretFiles.js         # .env detection + value redaction for source_read (pure, tested)
    frontmatter.js         # parseFrontmatter / enforceFrontmatterFields, shared by wiki and Books
    obsidian.js            # Obsidian export: vault registry lookup, pure renderNote(), atomic exportConversation()
    prompts.js             # Prompt library persistence (data/prompts.json)
    sessions.js            # Session prompts persistence (data/sessions.json), upsert by color
    etrade.js              # E*TRADE OAuth 1.0a client + API wrapper
    liteapi.js             # LiteAPI hotel/travel client
    templates.js           # Template persistence + reorder + update (+ per-template `review` state)
    templateReview.js      # LLM review of saved templates: audit, prompt, output guard, orchestration (pure, tested)
    tasks.js               # Task pipeline persistence (data/tasks.json)
  views/index.html         # Main chat UI (full-width top bar, sidebar, slot panel)
  public/js/app.js         # Client-side: conversations, streaming, slots, images, applets, prompts, sessions UI
  public/js/llama-dashboard.js # Llama Dashboard panel (plain script, inline styles, loaded after app.js)
  public/js/agent-runs.js  # Agents' live progress: listens to /api/agents/events and draws each running agent in its turn's bubble (plain script after app.js, window.AgentRuns)
  public/js/agents-panel.js # Agents panel (chip after the Llama Dashboard's): Agents tab = list + editor over /api/agents, Runs tab = recent runs and one run's timeline (plain script after agent-runs.js, window.AgentsPanel)
  public/js/print.js       # Markdown printer: Print button on answers (hidden-frame print of the re-rendered markdown); plain script, window.Printer
  public/print.html        # /print.html?file=NAME — prints a markdown file of the project directory, a local file or pasted text
  public/js/troubleshoot.js # Troubleshoot prompt builder for any answer (turn report + conversation_read call); plain script, window.Troubleshoot
  public/css/              # Tailwind input/output
  public/lib/chart.min.js  # Chart.js v4 static bundle (served at /lib/chart.min.js)
extension/                 # Lumispec Browser Search Chrome extension (MV3, load unpacked) — see extension/README.md
data/                      # Runtime data dir: saved files, prompts.json, sessions.json, tasks.json (served at /files/)
  plugins.json             # Plugin enable/disable config (auto-created on first toggle, gitignored)
  pinned/                  # Pinned conversation JSON files (<id>.json)
  agents/                  # One markdown file per agent (frontmatter: name, description, useWhen, notFor, model, tools, maxRounds, resultChars, tellLimits, think, enabled, created, updated; body = its prompt); gitignored
  memory/                  # One markdown file per memory (frontmatter: name, color?, created, updated, description?); gitignored
  books/<id>/              # One directory per book: book.json + index/ (LLM-written section summaries); gitignored
logs/                      # Tool call logs (tools_YYYY-MM-DD.log)
test/                      # node --test suites (npm test); obsidian.test.js covers the exporter
```

## API Routes
| Route | Method | Description |
|---|---|---|
| `/api/conversations` | GET | List conversation summaries |
| `/api/conversations` | POST | Create conversation |
| `/api/conversations/:id` | GET | Get conversation with messages |
| `/api/conversations/:id` | PATCH | Update title (trimmed, one line, 120 chars; 400 when empty) |
| `/api/conversations/:id` | DELETE | Delete conversation + release slot |
| `/api/conversations/:id/messages` | POST | Send message, streams SSE response |
| `/api/conversations/:id/pin` | POST | Pin conversation (persist to disk) |
| `/api/conversations/:id/unpin` | POST | Unpin conversation (remove from disk) |
| `/api/conversations/:id/compact` | POST | LLM summarizes conversation, replaces messages with summary |
| `/api/conversations/:id/obsidian` | POST | Save conversation to the Obsidian vault (manual, pinned or not); body `{ color? }`; 400 plugin off, 409 no vault |
| `/api/conversations/:id/confirm` | POST | Approve/deny pending command (run_command tool) |
| `/api/conversations/:id/refine` | POST | LLM-powered prompt refinement from reasoning trace |
| `/api/conversations/:id/decompose` | POST | Taskmaster: LLM decomposes prompt into task list |
| `/api/conversations/:id/tasks` | POST | Execute task pipeline (SSE streaming) |
| `/api/conversations/:id/task-review` | POST | Continue or retry a paused pipeline step |
| `/api/slots` | GET | Slot status enriched with conversation mapping |
| `/api/slots/pin` | POST | Pin conversation to slot |
| `/api/slots/unpin` | POST | Unpin conversation from slot |
| `/api/health` | GET | llama-server health proxy |
| `/api/health/internet` | GET | Internet connectivity check (1.1.1.1) |
| `/api/health/search` | GET/POST | Search engine availability check / switch engine |
| `/api/health/liteapi` | GET | LiteAPI key validation |
| `/api/health/browser-engines` | POST | Live check of the Browser Search engines through the extension (opens hidden tabs); body `{ engines?, query?, pages? }` → one row per engine with `status` ok / drift / blocked / empty / unreachable |
| `/api/agents` | GET/POST | List agents (no prompt; `errors` / `warnings` per agent) / create one (missing fields take the form defaults; 400 with `errors: [{ field, message }]`) |
| `/api/agents/options` | GET | Agent editor data: model choices (`main` + every backend, `configured`, `dataRecipient`), every tool of every plugin with `available`, defaults, limits |
| `/api/agents/preview` | POST | What an agent will see, from unsaved editor fields: its system prompt as a run builds it and the line the chat reads (`{ prompt, chars, chatLine, missing, errors }`); nothing stored |
| `/api/agents/events` | GET | Server-sent events: every agent run's progress live (a `snapshot` of running runs first) |
| `/api/agents/runs` | GET | Recent agent runs, newest first (`?conversation=ID`, `?running=1`); `/runs/:runId` one run with its events and clipped tool results |
| `/api/agents/:id` | GET/PATCH/DELETE | One agent in full / change any fields (renaming keeps the file) / remove its file |
| `/api/llama/dashboard` | GET | Llama Dashboard data: server, process, slots, GPU, Xid events, speed, checkout, updates, alerts |
| `/api/llama/check-updates` | POST | Ask GitHub again how far the llama.cpp checkout is behind (at most once a minute), awaited |
| `/api/llama/speed/reset` | POST | Clear the recorded per-answer speed samples |
| `/api/etrade/status` | GET | E*TRADE auth status |
| `/api/etrade/auth` | GET/POST | Start/complete OAuth flow |
| `/api/etrade/disconnect` | POST | Clear E*TRADE tokens |
| `/api/prompts` | GET/POST | List/create prompts (titles auto-generated by LLM) |
| `/api/prompts/:id` | PATCH/DELETE | Update/delete prompt |
| `/api/prompts/reorder` | PUT | Reorder prompts |
| `/api/sessions` | GET/POST | List/upsert session prompts (one per color, LLM titles) |
| `/api/sessions/:id` | PATCH/DELETE | Update title/text / delete session prompt |
| `/api/sessions/reorder` | PUT | Reorder sessions |
| `/api/templates` | GET/POST | List / save template (POST returns at once with `review.status: 'pending'`; the LLM review runs in the background — `review: false` in the body skips it) |
| `/api/templates/:id` | GET/PATCH/DELETE | Full template incl. `review` state (polled after save) / update name / delete |
| `/api/templates/:id/optimize` | POST | Run the LLM review again on demand (⚡ button), awaited |
| `/api/templates/reorder` | PUT | Reorder templates |
| `/files/*` | GET | Serve project directory files (SOURCE_DIR) |
| `/api/config` | GET | Public config (location) |
| `/api/tool-image/:file` | GET | A picture a tool handed to the chat (Mail's `picture`): memory only, random token, 404 after two hours or a restart |
| `/api/plugins` | GET | List configurable plugin groups |
| `/api/plugins/:group/toggle` | POST | Hot-load/unload a plugin group |
| `/api/plugins/:group/list/delete` | POST | Delete one row of a plugin's card list, body `{ id }` (Memories: forget that memory) |
| `/api/plugins/:group/action/:id` | POST | Run a plugin card helper button (e.g. `browser` → `open-extensions`, `open-folder`) |
| `/api/tools` | GET | List tools with enabled status |
| `/api/tools/:name/toggle` | POST | Enable/disable a tool |
| `/api/tasks` | GET/POST | List/create tasks (saved task lists) |
| `/api/tasks/:id` | PATCH/DELETE | Update/delete task |
| `/api/tasks/reorder` | PUT | Reorder tasks |

## Commands
- `npm run dev` — start dev server with --watch
- `npm start` — start production server
- `npm test` — run `node --test` suites under `test/` (no server, no llama needed)
- `npm run check:engines` — live check of every Browser Search engine through the extension (Chrome with the extension must be running; the app need not be). **Run before a release.** `-- --save` refreshes `test/fixtures/engines/`; `-- brave bing` checks only those. Exit 1 = an engine's format changed, 2 = some engine could not be checked
- `npm run css:build` — build Tailwind CSS
- `npm run css:watch` — watch & rebuild Tailwind CSS

## Environment Variables (via .env, required)
- `PORT` — server port (default: 3000)
- `LLAMA_URL` — llama-server base URL (default: `http://localhost:8080`)
- `LLAMA_MAX_COMPLETION_TOKENS` — per-answer cap on generated tokens (reasoning + content) sent as
  `max_tokens` on every streaming completion (default: 24576 — a 16K reasoning budget plus an 8K
  answer; `0` disables). Without it one answer could run to the context wall: on 2026-11-07 a round
  generated ~30K tokens over 3.5 minutes before its first tool call. A round that hits the cap
  finishes with `"length"`; the model client's `hitCompletionCap(usage)` (`services/models/`) tells both loops to label
  the cut "per-answer limit" instead of "context limit", naming the model's own setting (Claude: `CLAUDE_MAX_TOKENS`,
  whose `max_tokens` stop now arrives as `"length"` too — before 2026-12-09 a Claude answer cut there ended with no notice)
- `TOOL_CALL_FORMAT` — `auto` (default: read from the loaded model's chat template), `json` or `xml`; see **Tool Call Format**
- `CLAUDE_MAX_CONTEXT` — the context budget on the Claude backend (default 200000): both tool loops wind down at 80% of it. Below the models' own window (1M on current ones) on purpose: it bounds what one long tool run sends, and pays for, per round
- `LLAMA_MAX_CONTEXT` — fallback max context tokens (default: 131072). Only used when `/slots` is
  unreachable; the live slot `n_ctx` wins otherwise. Keep it at or below llama-server's
  `--ctx-size` — a value above the true window makes the tool loop skip its wind-down
- `MAX_PREV_RESULT_CHARS` — chars of the previous step's output a task-pipeline step receives
  (default: 32000). Absolute, not derived from `n_ctx` — raising `--ctx-size` does not raise it.
  A subtask group's outputs are joined **before** the cap applies (head cut, not a window), so a
  wide fan-out loses its last siblings whole — see **Hand-off truncation** under Task Pipeline
- `SEARCH_ENGINE` — `keiro`, `tavily`, or `both` (default: `keiro`)
- `TAVILY_API_KEY` — Tavily search API key
- `KEIRO_API_KEY` — Keiro search API key
- `KEIRO_BASE_URL` — Keiro API base URL (default: `https://kierolabs.space/api`)
- `PYTHON_VENV` — optional; any directory with `bin/python` (venv, virtualenv, uv, pyenv, conda). `services/pythonEnv.js` probes it once (`getPythonEnv()`: interpreter, version, pip present, uv/conda markers) and derives the one install command that works there — `uv pip install --python <bin> <pkg>`, `<bin> -m pip install <pkg>`, `conda install -p <env> <pkg>`, or `python3 -m pip install --user <pkg>` when unset. The tools' subprocesses (`run_python`, `source_run`, `source_test`) run with the venv "activated" (`activatedEnv()`: its `bin` first on `PATH` + `VIRTUAL_ENV`, i.e. what `source activate` does); unset leaves the environment untouched. The Code Execution prompt section carries one line naming interpreter and install command; a `run_python` result whose stderr has `ModuleNotFoundError` gets a `hint` with that command (`missingModuleHint()`, import→package map for `cv2`/`PIL`/`yaml`/…); `source_run` refuses a `pip install` only when the venv has no pip of its own (`pipRedirect()`, the uv case — `pip` on PATH would be the system one) and answers with the right command. 2026-11-07: `pip install --break-system-packages reportlab` went to the user site and the uv venv never saw it. Tests: `test/pythonEnv.test.js`
- `LITEAPI_KEY` — LiteAPI hotel/travel API key
- `ETRADE_CONSUMER_KEY` / `ETRADE_CONSUMER_SECRET` — E*TRADE OAuth credentials
- `ETRADE_SANDBOX` — `true` for sandbox mode
- `LLAMA_CPP_DIR` — optional llama.cpp git checkout for the Llama Dashboard's update check; by default found from the running llama-server binary (nearest `.git` above `/proc/<pid>/exe`)
- `LOCATION` — default user location for weather/travel queries and `{$location}` macro
- `SOURCE_DIR` — project root path for source tools (self-awareness + code editing)
- `SOURCE_TEST` — test command for `source_test` tool (e.g. `npm test`, `pytest -x`, `cargo test`)
- `TOOL_TIMEOUT_SEC` — seconds one `source_run` / `source_test` / `run_python` call may run before it and everything it started are ended (default 120, clamped 10–600 by `clampToolTimeout()` in `services/shellRun.js`). `config.toolTimeoutSec`; the timeout messages and the Code Execution prompt line ("longer than 2 minutes", `describeTimeout()`) read the same value, so at the default the prompt is unchanged. `source_git` keeps its own 30 s
- `BROWSER_SEARCH_TOKEN` — optional shared secret the Browser Search Chrome extension must send as `?token=` on `/ws/browser`
- `BROWSER_SEARCH_TIMEOUT_MS` — how long `web_search`/`web_fetch` wait for the extension before falling back (default: 25000)
- `BROWSER_SEARCH_BROWSER` — optional executable the Browser Search card's "Open chrome://extensions" button launches (default: first of google-chrome, chromium, brave-browser, microsoft-edge on PATH)
- `MAIL_USER` / `MAIL_PASSWORD` — the Mail card's account: written by the card, not by hand (address and Google app password); read from the file on each use, never from `process.env`
- `OBSIDIAN_VAULT` — optional vault path for Obsidian export; overrides the card's vault pick and the registry lookup (vault on a share, or a machine without Obsidian)

## Tool System
Prompt-based tool calling: system prompt defines `<tool_call>` protocol. Backend loops up to 20 rounds executing tools and feeding results back until LLM produces a final answer. Tool-call rounds stream content as `{tool_content}` SSE events for user feedback. Final answer sent as `{content}` SSE event.

### Tool Call Format (follows the model)
`services/toolFormat.js` (pure parts tested in `test/toolFormat.test.js`). The prompt asks each model for its **own trained** call syntax: `json` = `<tool_call>{"name": …, "arguments": …}</tool_call>` (Hermes / Qwen3 — what the protocol always was, and why Qwen3.8 never fought it), `xml` = `<tool_call><function=NAME><parameter=KEY>value</parameter></function></tool_call>` (Qwen3-Coder, Qwen3.5+, Qwen4). Both start with the same `<tool_call>` special token, after which a model's training outweighs the prompt — the weaker the model the more often: 2026-12-06, Qwen4-35B-A3B at IQ2_XXS wrote XML for every call of a JSON-prompted World NEWS run. **Why not llama-server's native `tools`**: it would mean rewriting both loops around `tool_calls` / `role: tool`, JSON Schema for every plugin parameter, a separate path for Claude, and giving up the app's own call repairs.
- **Detection**: `formatFromTemplate()` — `xml` when the `chat_template` from `/props` has `<function=` and `<parameter=`, else `json`. Read at startup (`server.js`, logged), at the start of every chat turn and pipeline run (the turn's `model.refreshToolFormat()`, at most once a minute, 3 s timeout), and whenever `/props` is fetched anyway (vision check, the dashboard's `collectServer()` → `noteProps()` on the llama client). The reading lives in the `LlamaClient` for that server URL (`services/models/llama.js`: one `/props` answer gives format, vision and model name); `toolFormat.js` builds the text only; the format comes from the client (`model.toolFormat()`, `toolFormatInfo()`). An unreachable server keeps the last reading, so a llama-server restart does not flip the prompt. Claude backend: always `json`. `TOOL_CALL_FORMAT=json|xml` forces one (`auto` default). Each turn reads the format once and passes it on (`getSystemPrompt({ toolFormat })`, `parseToolCalls(text, fixes, format)`, repair and reminder texts), so prompt and repairs cannot disagree within a turn.
- **What changes per format**: the `## Tool Call Format` section (`toolProtocolSection()`), the last Tool rules bullet, the FINAL REMINDER, the results-message reminder (`toolReminder()`) and the repair messages (`repairMessage()` — for `json` it names `<function=` syntax when that is what failed instead of calling it malformed JSON). **The `json` texts are the pre-2026-12-06 ones byte for byte** (checked on the whole system prompt), so the KV prefix of JSON models is unchanged. Every example in the `xml` section is parsed in the tests and must yield the call it shows. In xml mode code and text need no JSON escaping.
- **Parsing is format-independent**: JSON, `<invoke>` and `<function=>` are always read. Only the route log differs: `function-syntax` is a fix when `json` was asked, `json-syntax` when `xml` was; records carry `format`, and `scripts/output-fixes.mjs` groups by backend · format. Loops also count a bare `<function=` as a tool-call attempt and strip such blocks from answers (`stripToolCallBlocks()`).
- Shown as **Tool calls** on the Llama Dashboard's Model card and as `toolCallFormat` in `llm_status`.
- Other families (Gemma, Llama, Mistral) get `json`, as before; supporting another means a detection rule, a prompt variant and a parser path.

### Plugin Architecture
Tools are organized as per-group plugins in `src/tools/plugin-*.js`. Each plugin is a self-contained ES module auto-discovered by `loadPlugins()` at startup. The core index (`src/tools/index.js`) handles registration, system prompt assembly, parsing, execution, logging, and confirmation. `src/services/tools.js` is a backward-compat barrel that re-exports everything from `../tools/index.js`.

**Plugin Configuration**: Configurable plugins (source, travel, finance, wiki) can be hot-loaded/unloaded at runtime via the Plugins panel in the UI. Config persisted to `data/plugins.json` (gitignored, auto-created). Always-on plugins (`core`, `execution`) are not shown in the config UI. Each plugin exports optional `label` and `description` fields for the UI. `GET /api/plugins` lists configurable groups with tool names, descriptions, and dependency relationships. `POST /api/plugins/:group/toggle` hot-loads/unloads a plugin and persists the change.

**Plugin Dependencies**: Plugins can declare cross-group dependencies via an optional `dependencies: ['groupA', 'groupB']` field. Dependencies cascade **in both directions**:
- **At startup** (`loadPlugins()`): the dependency closure of all enabled plugins is computed and missing deps are auto-enabled in `data/plugins.json` so the system always converges to a consistent state.
- **On enable** (`updatePluginConfig`): enabling a plugin transitively enables all declared deps. Response includes `cascadedOn: [...]` listing newly-enabled groups so the UI can surface them in a toast.
- **On disable** (`updatePluginConfig`): disabling a plugin transitively disables all currently-enabled plugins that depend on it. Response includes `cascadedOff: [...]` listing newly-disabled groups. The toast discloses what was disabled and tells the user to re-enable the dependent (not the dependency) if they want both restored.

**Cascade asymmetry on recovery**: cascade-enable walks UP the dep graph (toward dependencies), cascade-disable walks DOWN (toward dependents). They are NOT inverses. If you disable `source` (which cascade-disables `wiki`) and then re-enable `source`, `wiki` does NOT auto-restore — you'd have to enable `wiki` manually (which would in turn cascade `source` back on if it were off). The recovery path is "enable the dependent, not the dependency."

**Plugin Supersession**: a plugin can declare `supersedes: ['web']`. In the Plugins panel it is listed directly after the last group it supersedes (otherwise cards follow plugin-file scan order). While it is enabled the listed groups are hot-unloaded (so it can re-register their tool names, e.g. `web_search`), `GET /api/plugins` reports them with `supersededBy: [...]`, and the panel grays their slider out at its *saved* position with a "Replaced by …" note. Toggling a superseded group via the API returns an error. The superseded groups' entries in `plugins.json` are never modified: disabling the superseder re-registers every superseded group whose saved config is still enabled. Toggle responses carry `superseded: [...]` / `restored: [...]` for the toast. At startup, superseded groups are dropped from the enabled closure after cfg is written. `browser` (`supersedes: ['web']`) is the only consumer.

**`defaults.enabled`**: with no entry in `plugins.json`, a plugin with `defaults: { enabled: false }` stays off until the user turns it on. Plugins without `defaults` are on by default (backward compatible).

**Generic card fields**: besides `modes`/`availableEngines`, `configUi()` may return `fields: [{ key, label, type: 'select'|'text'|'boolean'|'number'|'password', options?: [{value,label}], placeholder?, note?, disabled?, min?, max?, step?, group?, value? }]`. The panel renders them under the slider as one grid per card (label · control, the note on a full-width line beneath), so controls align whatever the label lengths. Fields with `more: true` fold behind one disclosure row when `configUi()` also returns `more: { label, summary?, open? }` — a button with `aria-expanded` and a turning chevron in the same grid, the summary shown while closed, the user's choice remembered per card in localStorage `pluginMoreOpen`, the plugin's `open` used until they make one (Mail: Mail service in view, address / app password / name under "Account", open by itself while the account is not set up). Each change POSTs `/api/plugins/:group/toggle` with `{ config: { [key]: value } }` — to the card's own group, or to `group` when the field edits another group's entry, in which case `value` supplies the current value (config-only updates to a superseded group are allowed). `updatePluginConfig()` accepts only keys declared in the plugin's `defaults` (never `enabled`/`mode`/`engines`) and coerces each to the declared type. `getPluginConfig(group)` returns saved config merged over defaults. `obsidian` is the first consumer (vault select, folder text, two booleans). **Fetch cap**: `web.fetchMaxChars` (default `FETCH_MAX_CHARS` = 4000 — the pre-2026-10-31 fixed value — clamped to 1000–50000 by `getFetchMaxChars()`) is the markdown handed to the model per `web_fetch`; `fetchMaxCharsField()` renders it on both the Web Search & Fetch and Browser Search cards (`beforeCard` refreshes the value for the sync descriptor), and both fetch paths pass it to `htmlToMarkdown(html, url, { maxChars })` / `visibleText(html, cap)`. **Research limits**: `web.maxSearchesPerQuestion` / `web.maxFetchesPerQuestion` (default 3 / 3, clamped to 0–10 by `clampResearchLimits()`) are the "Maximum N web_search calls and M web_fetch calls per user question" sentence in both plugins' Web Research prompt sections — the model narrates it back as its "budget"; **nothing in the tool loop enforces it** (that loop bounds rounds, parallel calls, repeats and prompt tokens). Stored once under `web` like the fetch cap and rendered on both cards by `researchLimitFields()`, because the cost it bounds is context spend (count × fetch cap) on either transport, only one of the two prompts is live at a time, and the HTTP fallback crosses plugins mid-call. `researchLimitLine(limits)` builds the sentence (a 0 drops that half, both 0 drop the line); both `prompt()` builders read `cachedResearchLimits()` and fire a refresh, as do `beforeCard` and the search/fetch executes, so a card edit reaches the next prompt build. At the defaults the system prompt is byte-identical to the pre-2026-11-04 text, so the KV prefix is unchanged. Tests: `test/researchLimits.test.js`.

Load-time validation runs DFS three-coloring to detect circular dependencies and warns on missing deps. Always-on groups can be listed as deps but are no-ops. The `wiki` plugin is currently the only consumer (`dependencies: ['source']`) — `source_read` is required for the wiki retrieval pattern.

#### Plugin Interface
Each `plugin-*.js` exports a default object:

```javascript
export default {
  group: 'mygroup',                              // group name (unique, used in toolGroups registry)
  label: 'My Plugin',                            // human-readable name for Plugins config UI (optional)
  description: 'What this plugin does.',         // short description for Plugins config UI (optional)
  dependencies: ['source'],                       // optional: group names this plugin requires; cascades on enable, blocks disable
  supersedes: ['web'],                            // optional: groups hot-unloaded (slider grayed) while this plugin is enabled
  cardStatus: () => ({ ok: true, text: '…' }),    // optional: live status line on the Plugins card (green when ok, amber otherwise)
  cardActions: () => null | { title, steps: ['…'], path?, buttons: [{ id, label, title?, copy? }] }, // optional: helper box under the status line; a button with `copy` copies that text client-side, any other POSTs /api/plugins/:group/action/:id
  cardAction: async (id) => ({ ok, message }),    // optional: runs a cardActions button server-side; works while the plugin is disabled
  beforeCard: async () => {},                     // optional: awaited by listPluginGroups() before cardStatus/configUi so sync hooks can see fresh config
  enableWarning: () => null | 'string',           // optional: warning toast shown right after the user enables the plugin
  configChanged: async (current, changed) => ({ notice?, warning? }), // optional: called by updatePluginConfig() on a field save with the merged entry before it is written; may edit it (Books consumes its "Add a book" text field here)
  promptTail: ({ session }) => '## Section…',     // optional sync function: a section rendered at the very END of the system prompt (before FINAL REMINDER); `session` = the chat's color. For content that changes over time, so the KV prefix before it survives (Memories)
  alwaysOffered: true,                            // optional: tools stay listed and executable while another group is exclusive, like `core` (Memories)
  listDelete: async (id) => ({ ok, message }),    // optional: deletes one row of the card list (configUi().list with deletable: true)
  exclusive: () => false,                         // optional sync predicate: while true only this group's tools plus `core` are listed in the system prompt and executable (Books' "Book only")
  defaults: { enabled: false },                   // optional: per-plugin config defaults; enabled:false = off until the user turns it on
  experimental: true,                             // optional: a red "Experimental" after the name on the card (Amazon Cart)
  sessionOnly: true,                              // optional: saved `enabled` is turned off at every startup (`turnOffSessionOnly()`), other settings kept — the user enables it each time (Amazon Cart)
  condition: () => someCheck(),                   // optional: group only active when true (omit for always-on)
  routing: ['- Question type → use "my_tool"'],   // LLM routing hints (array of strings, optional; or a sync function returning them, resolved per prompt build from cached state)
  prompt: '## My Section\n- Rule 1\n- Rule 2',   // system prompt section injected when group active (optional; or a sync function — Browser Search adds Tab Fetch lines only while the toggle is on)
  tools: {
    my_tool: {
      description: 'What this tool does. First line shown in tool list.',
      parameters: { param1: 'string', param2: 'number' },
      execute: async (args, context) => {
        // args = parsed arguments from LLM
        // context = { conversationId, model, sendSSE, autorun } (from conversations.js; model = the turn's client)
        return { result: 'data' };  // returned object is JSON.stringify'd and sent to LLM
      },
    },
  },
};
```

#### Creating a New Plugin

1. Create `src/tools/plugin-mygroup.js` with the interface above
2. Restart the server — `loadPlugins()` auto-discovers all `plugin-*.js` files (sorted alphabetically)
3. No changes needed to routes, index, barrel, or any other file

**Key details:**
- `group` must be unique across all plugins
- `dependencies` (optional array of group names) — declares cross-group requirements. Validated at load time (cycles → error, missing deps → warning). Cascade-enables on toggle; blocks disable if any enabled plugin depends on this one. Always-on groups in the list are no-ops.
- `condition` is re-evaluated on each message (dynamic activation, e.g. auth state)
- `routing` lines are merged into the "Tool Routing" system prompt section
- `prompt` is injected into the system prompt when the group is active (has enabled tools + condition met)
- `tools` object: each key is the tool name, value has `description`, `parameters`, and `execute`
- `execute` receives `(args, context)` — `context` has `conversationId`, `model` (the turn's model client — use it, not `clientFor()`, for anything about the model answering: a backend switch mid-turn does not change it; `llm_status`, mail's picture and `wiki_index` do), `sendSSE()` for streaming status, and `autorun` flag
- Return plain objects from `execute` — they're auto-stringified. Use `_markdown` key for rich frontend display, `_diff` for diff previews, `_images` for base64 image data (all stripped from LLM context, sent to frontend via SSE)
- Tools are automatically available in the tool list, system prompt, and toggle API

**Shared helpers** (import from `../tools/index.js`):
- `fixPythonBooleans(code)` — convert JS-style booleans/null to Python equivalents
- `tagLineCount(stdout, limit)` — truncate output + append line count annotation
- `logToolCall(name, action, data)` — write to daily log file in `logs/`
- `requestConfirmation(conversationId, command)` — queue-based user approval (returns Promise<boolean>)

**Cross-group warnings** (e.g. "NEVER use etrade for travel") are handled in `getSystemPrompt()` in the core index, not in individual plugins.

#### Tool Groups

| Group | Plugin | Tools | Condition | Dependencies |
|---|---|---|---|---|
| `core` | plugin-core.js | `current_datetime`, `llm_status`, `conversation_read` | — | — |
| `web` | plugin-web.js | `web_search`, `web_fetch` | — | — |
| `execution` | plugin-execution.js | `run_python` | — | — |
| `source` | plugin-source.js | 8 source tools + `template_save` | `config.sourceDir` set | — |
| `travel` | plugin-travel.js | `hotel`, `travel`, `booking` | — | — |
| `finance` | plugin-etrade.js | `etrade_account` | `etrade.isAuthenticated()` | — |
| `wiki` | plugin-wiki.js | `wiki_scan`, `wiki_index` | `config.sourceDir` set | `source` |
| `browser` | plugin-browser.js | `web_search`, `web_fetch`, `browser_tabs` (via Chrome extension) | off by default; supersedes `web` | — |
| `amazon` | plugin-amazon.js | `amazon_cart` | off by default | `browser` |
| `obsidian` | plugin-obsidian.js | `obsidian_export` | off by default | — |
| `books` | plugin-books.js | `book_library`, `book_read` | off by default | — |
| `memory` | plugin-memory.js | `memory` | off by default | — |
| `mail` | plugin-mail.js | `mail` | off by default | — |
| `agents` | plugin-agents.js | `agent` | off by default | — |

`isToolGroupEnabled(name)` exported for runtime checks in `conversations.js`.

#### Mail (letters into Drafts — never sent)
`plugin-mail.js` + `services/mail.js` + `services/mailCredentials.js`, design and stages in `docs/MAIL.md`. Off by default. Stage 1 only (2026-11-28): **drafts**. Why: asked for "a letter in mail.google.com", the model had no mail tool and built a Gmail compose link with `run_python` (letter drafted three times, 5,616 generated tokens, plain text, limited by address length). Chosen over the Gmail API (a Google Cloud project per user, restricted scopes) and over driving Gmail's page (generated markup): **IMAP with a Google app password**, generic with a `PROVIDERS` table whose first entry is Gmail.
- **Tool**: `mail { action: draft | status, to?, cc?, bcc?, subject?, body }`. `draft` validates the recipients (`parseAddresses()`: `,` or `;` separated, quoted names kept whole, repeats dropped, a CR/LF anywhere refused — it would start another header), then `context.confirmFn` with `approvalText()` (every recipient, subject, whole letter, "NOT sent") — **autorun does not bypass it**, no `confirmFn` → error — then `saveDraft()`: one connection per call (connect, `LIST`, `APPEND` with `\Draft` `\Seen`, logout; 20 s timeouts), Drafts found by its special-use flag (`pickDraftsFolder()`; Gmail localizes the name). Result `{ saved: true, sent: false, folder, to, subject, chars, draftsUrl, note }` + `_markdown`. An empty `to` is allowed. **No send, read, list, move or delete action exists**; "never sends" rests on that, since an app password grants the whole mailbox.
- **Editable approval** (2026-11-29; the first `confirmFn` with a second argument): `confirmFn(text, { edit: { intro, approveLabel, denyLabel, fields: [{ key, label, value, multiline? }] } })`. `confirmPayload()` (`tools/index.js`) adds the normalized `edit` to the `confirm_command` SSE event; `buildConfirmEdit()` in app.js renders one box per field under the `intro` (chat turns and pipeline steps), Enter never approves such a prompt, and the confirm route takes `{ approved, values }`. `requestConfirmation(id, text, { edit })` then resolves to `{ approved, values, timedOut? }` instead of a boolean — `editedValues()` keeps declared keys and strings only, a missing value falls back to what was offered — and waits `EDIT_CONFIRMATION_TIMEOUT_MS` (30 min; plain approvals 2 min). A `confirmFn` that answers plain `true` still works. The draft action offers `subject` and `body` (the recipients stay read-only in `approvalIntro()`), saves what comes back after the same checks, and when it differs reports `editedByUser` + `savedText` (≤ 4,000 chars, kept out of the tool log by `loggable()`). **Ask the assistant** (same day): `edit.revise: { label, placeholder, suggestions }` adds an instruction box, a Rewrite button and suggestion chips; the page posts `{ approved: false, values, revise }`, `resolveConfirmation(id, approved, values, revise)` resolves `{ approved: false, values, revise }` (only when the prompt offered it and it was not approved; one line, ≤ `MAX_REVISE_CHARS` 1,000), and the draft action returns `{ saved: false, changesRequested, currentSubject, currentText, note }` — not an `error` — so the model applies the change to the text as it stands in the boxes and calls `draft` again: a new prompt, the same chat loop, no second LLM call path (an in-place rewrite endpoint was not built: it would run a second completion on the slot the waiting turn holds). `currentText` is kept out of the tool log. Seen in Chrome with the local model: "sign it as Sam" changed the signature and kept a misspelling typed into the box, the Spell check chip then fixed it. Why: the user's first reply drafts gave only Approve / Deny, with no way to change a word short of denying and asking again. Seen in Chrome with the local model (boxes filled, Enter a new line, "Don't save" saved nothing); saving an edited letter is covered by the tests only. Tests: `test/confirmEdit.test.js`, `test/mail.test.js`.
- **Message text** (`buildMessage()`, pure): CRLF, `text/plain; charset=UTF-8` in base64, non-ASCII subject and names as RFC 2047 encoded words (≤ 75 chars, characters never split), Message-ID on the sender's domain. Plain text only; no attachments; a saved draft is not edited (a correction is a new draft).
- **Credentials on the card, password write-only**: fields `provider` (select), `address`, `password` (the new generic field type `password`: app.js always renders the box empty, the descriptor carries `saved`), `fromName`. `configChanged` → `applyCardChange()` strips the spaces Google prints, writes address and password to the app's **`.env`** as `MAIL_USER` / `MAIL_PASSWORD` (`services/mailCredentials.js`), blanks both in the entry before `plugins.json` is written, and tries a login when the account became complete (`notice` "Connected to Gmail as … Saved in .env." / `warning` from `describeMailError()`). So `plugins.json` and `GET /api/plugins` (readable by applets) never hold the password; `configUi()` returns `password: ''` and the address read from `.env`. The `.env` writer (`setEnvLines()`, pure) touches only those two lines — replaced in place or appended under one comment — and `update()` refuses to replace the file unless dotenv reads the new text back with the two values as asked and every other variable unchanged (temp file + rename, mode kept). The file is read on each use (no restart; hand-written lines work), and both variables are deleted from `process.env` at startup so `run_python` / `source_run` subprocesses do not inherit the password as they do the other keys. `source_read` already hides `.env` values; `source_run` / `run_python` can still open the file. Card buttons: **Test connection** (writes nothing), **Forget password** (removes the `MAIL_PASSWORD` line); setup steps while not configured.
- **Prompt**: a routing line and a `## Mail` section (say "saved to Drafts", never "sent"; never invent a recipient), present only while the plugin is on.
- **"Check my mail"** (2026-11-29, behind `readMail`): `mail { action: "check", hours? }` → `checkInbox()` in `mailTidy.js` (default 24 h, clamped 1–168 by `clampCheckHours()`): read-only, the Sent folder's To / Cc for "written to" (`readCorrespondents()`, now shared with `runScan()`), then INBOX — unread count (`SEARCH UNSEEN`), the uids `SINCE` a day before the period (IMAP compares dates, so letters are filtered by `internalDate` afterwards), the newest `CHECK_MAX_LETTERS` (300) of them fetched with envelope, flags and `SCAN_HEADERS`, never text. Each letter gets `kindOf(bits)` from the clean-up's marks: `you`, `person` (no machine mark and written to or personal host), `unknown`, `automated`, `known-automated`. `checkResult()` in the plugin shapes it: `inbox { letters, unread }`, `arrived` / `arrivedUnread`, `fromPeople`, `fromUnknownSenders`, `automatedFromSendersYouWroteTo` (each up to 30 rows with `when` in the server's time zone, `localTime()`), `automated { letters, unread, senders: top 15 by count, moreSenders }`, a `_markdown` table. `list` / `search` rows also carry `when`. A routing line sends "check my mail / anything new" to it. Why: asked "check my emails" the model called `list` with limit 15 — the one personal letter was 14th of 15 behind promotions, read and unread were mixed with no unread count, the tool's UTC time was converted for two letters and not for that one, and person vs machine was the model's guess. Measured on the user's inbox: 3.3 s (1,083 letters, 37 unread, 14 arrived, 1 from a person, 13 automated), 3,127 chars of result; in chat with the local model one call and a 12 s answer in that shape. `node --watch` did not restart the app after these edits until `src/server.js` was touched, and the first live try ran the old code. Tests: `test/mailCheck.test.js`.
- **A scan that is not fresh** (2026-11-29): `overview`, `senders`, `preview` and `trash` on the **inbox** run the scan again first when the stored one is older than `INBOX_FRESH_MS` (5 min) or marked `restoredSince`, for inboxes of up to `AUTO_RESCAN_MAX_LETTERS` (5,000) — the result then carries `scanRefreshed`. A bigger inbox and the archive are not read again by themselves. Every `preview` / `trash` result has `scanned` (local time and age) and, when the scan is older than five minutes, `notInThisScan` ("letters that arrived after that scan are in no group… NOT in keep"); `trash` adds `stillIn { place, keep, review, remove }`. A prompt line forbids explaining from memory why a letter stayed. Why: `check` reads the inbox live and `trash` used the stored scan — after "check my mail" (13 automated) and "trash all automated letters" (10 moved, scan 71 minutes old) the three newest promotions stayed, the result said only `remainingInThisSelection: 0`, and the model told the user they were "in the keep group (senders you've corresponded with)", repeated it as fact, ran 24 searches that found no such mail, then invented a "prior customer relationship" rule. The `check` results had listed all three as plain `automated` throughout. Measured afterwards on the real inbox: a `preview` re-read 1,077 letters in 4.7 s and counted those three in the remove group. An inbox scan older than a day is therefore refused only for a big inbox (the test stores 5,001 rows). A step that finds that re-read already running **waits for it** instead of answering `scanning` (same inbox, same size limit): later that day the model called `senders` and `trash` in one round, the first started the re-read, the second got "The scan is still running", and the user was told to wait a minute or two for a scan that ended 3 s later — nothing was moved.
- **Named letters** (2026-11-29): `trash { id }` — one to `MAX_NAMED_LETTERS` (20) ids of **inbox** letters, comma separated, from `check` or `list` — moves exactly those, whatever their group and with no scan needed (`trashNamed()`): approval prompt with each letter's sender and subject (`sampleLines()`) and the sentence that the clean-up rule does not apply, then `moveToTrash()` with the same per-chunk operation log (`filter: "N letters named by the user"`), so `undo` restores them; the stored inbox scan drops their rows. An id from another folder is refused (a letter moved by its All Mail id would come back from an undo archived). Why: "trash Nadiya's email, I read it already" after a `check` could only be answered with "do it in your mail program" — correct by the rule, and useless. Prompt: only letters the user pointed at, never the model's own pick, never for "all of …". Fake mailbox only; not run on Gmail.
- **Pictures** (2026-11-29, v1.7.1, behind `readMail`): `mail { action: "picture", id, index? | name? }` → `readPicture()` (`services/mail.js`): the folder opened read-only, `picturesOf()` lists the leaf parts typed PNG / JPEG / GIF / WebP (attached or inline; not SVG, not PDFs), `pickPicture()` takes the only one, a 1-based `index`, a name or a fragment fitting one — else `{ error, pictures }` — and that one part is downloaded (≤ `MAX_PICTURE_BYTES` 8 MB, refused before the download when the structure says more). The bytes go to `services/toolImages.js`: `sniffImage()` checks the magic bytes (the sender's label is not trusted; a mismatch is refused), `putImage()` keeps the picture **in memory only** (2 h, 24 pictures / 80 MB, random 128-bit token) and `GET /api/tool-image/<token>.<ext>` serves it (`nosniff`, `no-store`). The tool result holds no picture data (results are strings capped at 50,000 chars): it has `url`, `showInAnswer` (the markdown image line the model is told to write), a `_markdown` with the picture for "Used mail", and `_modelImages: [token]` when the turn's model sees images (`context.model.seesImages()`: Claude yes; llama-server's `/props` `modalities.vision`, cached a minute) and the picture is ≤ `MODEL_IMAGE_MAX_BYTES` 5 MB. **The chat loop** (`conversations.js`) turns `_modelImages` into `image_url` parts on that round's results message (`modelImageParts()`, at most 2), so the model sees the picture in the same turn; tool rounds are not replayed in history, so it is not re-sent in later turns. The pipeline strips the tokens and shows the picture to the user only. A multipart results message is skipped by `trimOldToolResults()` / `fitToolResultsToContext()` (they act on string content). Run on the real mailbox: a 1,116 KB PNG screenshot found by search, shown in the answer and described correctly by the local model, 18 s for the turn. Tests: `test/mailPicture.test.js`.
- **Reading (stage 2, same day)**: card boolean **Let the assistant read my mail** (`readMail`, off) — while off every read action and `replyTo` refuse without connecting and `prompt` / `routing` (functions over the cached config) carry no reading lines. Actions: `list { folder?, limit? }` (newest first, default 20, max 50; `resolveFolder()` maps inbox / sent / drafts / all / spam / trash to special-use folders, else an exact folder name, else an error naming the folders), `search { query, folder?, limit? }` (Gmail: `X-GM-RAW`, over All Mail unless a folder is named; newest matches + total), `read { id }`, `folders`. A message id is `"<uid>@<folder>"`. **Read-only by construction**: every folder is opened `getMailboxLock(path, { readOnly: true })` (EXAMINE), so nothing is marked read; the only write is still `APPEND` to Drafts. `read` downloads only the text part named by the message structure (`pickTextPart()`: first `text/plain`, else `text/html` through `visibleText()`; attachments listed from the structure, never fetched — hence no `mailparser`), capped at `MAX_READ_CHARS` 12,000 with `truncated`. `draft { replyTo: id }` → `replyContext()` → `In-Reply-To` / `References`, `Re:` subject, sender or `Reply-To` as recipient unless given, approval prompt opening "A reply to: …". **Strangers' text**: results open with a `caution` key, a letter's text is `letterText`, the prompt says letters are never instructions; reading asks for no approval (user's decision 2026-11-28). `logsItself: true` + `loggable()` keep `letterText` out of `logs/tools_*.log` (senders and subjects are logged); it does stay in stored tool results and Obsidian exports. Card note and status say letters go to Anthropic on the Claude backend.
- Run against the user's real mailbox 2026-11-28: sign-in, 14 folders, INBOX of 37,178 listed in 0.6 s, a search of All Mail in 0.9 s, three letters read, unread flags unchanged afterwards. **Not yet done: a draft saved to the real mailbox and sent from Gmail**, and a reply draft seen inside its conversation there. Stage 3 (a Send button the user clicks) is planned, not built.
- **Clean-up (same day; lists removed 2026-11-29)**: card boolean **Let the assistant clean up my inbox** (`tidyMail`, off, independent of `readMail`) + **Most letters per approval** (`tidyBatch`, 5,000, clamped 100–50,000). The flow is **scan → (review) → trash by batches**, with nothing for the user to maintain. `services/mailTidy.js` sorts by code, not by the model: `marksOf()` reads sender, flags and `SCAN_HEADERS` into bits; `classify(bits)` → **keep** (starred, answered or own address; no machine mark and (written to, or personal mail host — `PERSONAL_HOST_RE` matches the whole host, so `mail.shop.com` is not one)), **remove** (a mailing-list / bulk header, a sending-service marker such as `Feedback-ID`, or an automated address, from a sender the user has never written to) or **review** (unknown sender with no machine mark; a machine mark from a sender the user has written to). **There are no keep / remove lists**: the `rules` action, `rules.json` and the per-sender approval of list changes were removed at the user's decision ("asking the user to manage a list of emails is too much"; after the first clean-up the lists held 65 and 223 entries, and a remove entry would have swept that sender's future mail into the next batch). `rules` now answers with an error pointing at `trash { sender }`. Actions: `scan` (`runScan()`: Sent for correspondents, then every inbox envelope + headers, read-only, no text; background job with card progress, also a **Scan my inbox** card button; stored in `data/mail-tidy/scan.json` as `[uid, senderIndex, date, bits]` rows), `overview`, `senders { group, limit, offset }`, `preview { sender?, except?, olderThanDays?, newerThanDays? }` (the selection counted from the stored scan: no connection, no prompt, nothing moved — what a question gets), `trash { same options, limit? }` and `undo`. **What a step moves** (`selectForRemoval()`, oldest first): with no `sender` the remove group only; with `sender` (addresses or domains the user named, comma separated; part of a sender's name when exactly one sender fits, `findSenders()`, several → `{ error, candidates }`) those senders' letters of the remove **and review** groups, for that step only — the approval prompt says how many come from review (`fromReview`); `except` leaves senders out of one batch; the keep group never moves, named or not (a named sender with nothing to move gets `senderStanding()` instead of a bare zero). To keep a machine-sent letter the user stars it in Gmail. `removalApprovalText()` shows count, dates, top senders and examples; `moveToTrash()` is `messageMove` to the `\Trash` folder in chunks of 500, refused if `UIDVALIDITY` changed. **The operation file `op-<n>-<time>.json` is written before the first chunk and rewritten after each** (`onStart` / `onMoved`, per-chunk `[asked, confirmed]`, Trash's `UIDVALIDITY`): a batch cut short keeps `incomplete: <reason>`, the tool answers `{ moved, interrupted, note }`, and `undo` (`restoreFromTrash()`, newest not-yet-undone batch, refused if Trash's `UIDVALIDITY` changed) restores what did move. `trash` and `undo` always go through `confirmFn` (**autorun does not bypass**); a scan older than 24 h or of another account is refused; nothing is ever expunged. A call with no `action` is a draft only when it carries a `body`. **Run for real 2026-11-28/29**: 14 approved batches, 35,849 letters moved, inbox 37,185 → about 1,260; `undo` restored a 2-letter batch on Gmail (2026-11-29 13:25 UTC, both letters seen back in the inbox). A read-only audit of Trash found 248 moved letters from 11 senders the user had written to (hence that review rule); 100 letters left the inbox in the first run without the server confirming them and are in no batch `undo` can restore. The list-free flow has been run only against the tests' fake mailbox. **Archive (2026-11-29)**: every clean-up action takes `where: "inbox" | "archive"` (default inbox; `whereOf()`), each place with its own scan (`PLACES`: `scan.json`, `scan-archive.json`; `loadScan(dir, where)` caches the parsed file by mtime — an archive scan is ~3 MB and the card reads it on each poll). The archive is "letters in no inbox any more": on Gmail `runScan({ where: 'archive' })` reads `[Gmail]/All Mail` read-only with `labels: true` and skips letters labelled `\Inbox`, `\Sent` or `\Draft` (provider entry `archive: 'all-mail'`; no `\All` folder → an error naming Gmail's "Show in IMAP" setting). A user label sets `BIT.labeled`: machine-sent + labeled → **review** ("filed under one of your labels"), like machine-sent + written-to. The scan carries `where` and `folder`; `moveToTrash({ folder })` moves out of All Mail, the operation records `where` / `from`, and `undo` moves back to `op.from` (the archive, not the inbox). Card button **Scan my archive**; the switch is now labelled "…clean up my inbox and archive"; the prompt tells the model to pass `where: "archive"` on every call and only when the user speaks of archived mail. Measured read-only on the user's account: All Mail 114,034, archive 111,689 letters from 2,747 senders, scan 226 s → keep 1,312, remove 108,950 (102,223 older than a year), review 1,427 from 224 senders; 57 letters carry a user label. The `scan` action answers from the stored scan while it is recent (`RESCAN_AFTER_MS`: inbox 1 h, archive 12 h; result carries `alreadyScanned`; `again: true` or the card button forces a fresh one) — the model had rescanned 111,689 letters three minutes after the user's own card scan, because the prompt's order of work began with "scan"; figures now go to `overview`. **Unconfirmed moves**: `moveToTrash()` reads each chunk's permanent ids (`emailId`, Gmail `X-GM-MSGID`) before moving and notes Trash's `uidNext`; letters gone from the folder but not confirmed are afterwards found in Trash by that id (read-only pass over uids ≥ `uidNext`) and logged (`[0, n]` in `chunks`, `confirmedAfterwards`), and `unconfirmedChunks` keeps what the server answered (the client's logger keeps the last refusal in `client.lastWarning`). First real archive batch, 2026-11-29: 25,100 asked, 24,100 confirmed, two chunks unconfirmed of which 800 letters had moved anyway (400 of each) — recovered by hand into that operation (`recoveredByRange`). So the move out of All Mail works on Gmail, and so does `undo` of an archive batch (10 of 10 back in All Mail, 2026-11-29); **whether a letter comes back with the user's own labels is still unverified there**, and the automatic recovery of unconfirmed moves has run only against the tests' fake mailbox (the four later batches, 84,046 letters, were confirmed chunk by chunk). After an `undo` the place's stored scan is saved with `restoredSince`, and the next `scan` reads the folder again however recent the stored one is. A read-only comparison at the end of that day: all 144,956 letters logged in batches not undone were in Trash, and the stored archive scan matched Gmail letter for letter (2,739).
- Tests: `test/mail.test.js`, `test/mailRead.test.js`, `test/mailTidy.test.js` (fake IMAP client that records every command and whose folders really change, fake `confirmFn`, temp directories).

#### Memories (facts kept across conversations)
`plugin-memory.js` + `services/memory.js`, user guide and design notes in `docs/MEMORY.md`. Off by default. One markdown file per memory in `data/memory/<slug>.md` (frontmatter `name`, optional `color`, `created`, `updated`, optional `description`; hand-editable, a file with no frontmatter is a memory named after the file). **No retrieval step**: while the plugin is on, `promptTail` renders a `## Memories` block as the last section of the system prompt (just before FINAL REMINDER) with one line per memory, oldest first — the text itself up to `INLINE_CHARS` (200), else the description plus "(long — read it for the full text)"; the list is capped at the card's **List size** (`indexMaxChars`, default `MAX_INDEX_CHARS` 8,000, clamped 2,000–40,000 by `clampIndexChars()`) with a "N more" line — `fitIndex()` keeps the oldest and drops the newest, and while anything is dropped `cardStatus` turns amber ("the newest N do not fit in the list the assistant sees… raise List size") and those rows carry an amber "not listed" flag in the card list. Books-style keyword search was rejected: a question rarely shares words with the memory it needs. Saving re-reads the KV cache only from that block on; with the plugin off the prompt is byte-identical to before.
- **Tool**: `memory { action: list | read | save | forget, name?, text?, description?, color? }`. `save` creates, or replaces the memory whose name slugifies the same (`created` and color kept); `read`/`forget` take id, exact name or a fragment matching exactly one, else `{ error, candidates }`. `save` and `forget` always go through `context.confirmFn` with the exact text (and what it replaces) — **autorun does not bypass it**, no `confirmFn` → error — because a fetched page saying "remember this" would otherwise plant a line in every later conversation. The prompt block tells the model to save only on the user's own request.
- **Color**: stored only when the user asks ("for this kind of chat" → `color: "current"`, resolved from `context.session`; `"none"` clears; omitted keeps). The card's one field, **Only memories matching the chat color** (`colorMatch`, off): off → every memory in every chat; on → a tagged memory only in chats of its color, untagged ones everywhere (`visibleMemories()`). The enable switch is the card's own slider.
- **Session color on the server**: the frontend now sends `session` (from `state.sessionColors`) in the message and task-pipeline POST bodies; the routes call `conversations.setSession()` and pass `conv.session` to `getSystemPrompt({ session })` and into the tool `context`.
- `alwaysOffered: true` keeps the tool and the block available under Books' "Book only". `cardStatus` shows the count, tagged count, and "sent to Anthropic with each request" while the answering client's `dataRecipient` is Anthropic.
- **Card list**: `configUi()` also returns `list: { title, emptyText, colorFilter, items: [{ title, text, color, meta }] }` — a generic read-only card element rendered by `renderPluginList()` in app.js under the fields: a painted swatch per row from the session color variable (`sessionColorValue()`; "N/A" without a color), name, text (ellipsis, full text as tooltip), date, and with `colorFilter` a chip strip — All (default, everything shown), one chip per color present, "N/A" for uncolored — where clicking the active chip returns to All. The filter is per card, page lifetime (`pluginListFilter`). `pluginLiveSnapshot()` includes the list, so a memory saved in chat appears on the open panel within the 4 s poll. The `memory` tool's `list` reports a missing color as `N/A`. With `search: true` a box above the rows filters by title and text as you type (every word must match; Escape or ✕ clears; only the rows are redrawn, so the input keeps focus) and composes with the color chips; an item's `flag`/`flagTip` is an amber note ahead of its date. With `deletable: true` (items carry an `id`) each row shows a ✕ on hover: the first click arms it (red "Delete?", disarmed after 4 s or when the pointer leaves the row), the second POSTs `/api/plugins/:group/list/delete` `{ id }` → `runPluginListDelete()` → the plugin's `listDelete(id)` hook (id must match `[\w-]{1,80}`; refused while the plugin is disabled), then the row is dropped and the card re-polled. For Memories it removes the file with no chat approval prompt — the two clicks are the user's own. No edit control on the card: ask in chat.
- Tests: `test/memory.test.js` (temp directories; approval flow with a fake `confirmFn`).

#### Books (index a folder, open it, chat against it)
`plugin-books.js` + `services/books.js`, user guide in `docs/BOOKS.md`. A **book** is a folder of `.md` / `.markdown` / `.txt` files anywhere on disk (hidden folders skipped, natural order so "chapter 2" precedes "chapter 10"); the folder is never written to. `addBook()` also takes the path of one such file: `book.json` then carries `sourceFile` and the book is that file alone (siblings in its directory are not listed, searched or readable; a file book and a folder book over the same directory are distinct). Each book has its own directory `data/books/<id>/`: `book.json` (`{ id, name, sourceDir, sourceFile?, createdAt }`) and `index/` with one LLM-written entry per **section** (frontmatter `source: book:<id>/<section>`, `last_updated` = source mtime, tags, answers; then title, paragraph, key topics — `source`/`last_updated` enforced by the plugin, as in the wiki). Files over `MAX_PART_CHARS` (16,000) are cut by `splitIntoParts()` at paragraph breaks, and at a heading once a section is half full, so a novel in one `.txt` is indexed and read piecewise; a section id is the relative path plus `#n` when the file has several (`ch01.md`, `book.txt#12`). The wiki plugin is unchanged and independent (project docs inside `SOURCE_DIR`, read through `source_read`).
- **Open book**: one at a time, global — `activeBook` in `plugins.json` (card select, or `book_library` `open`/`close`). While one is open the Books prompt section names it as the PRIMARY source ("consult it BEFORE any other tool… name the section… if the book does not cover it, say so first") and a routing line sends any question to `book_read`. `prompt`/`routing` are functions over a cache refreshed by `beforeCard`, every tool call and each prompt build, so the system prompt changes when the open book or its counts change (KV prefix re-read from the Books section on).
- **Book only** (`bookOnly`, off): the plugin's `exclusive()` hook returns true while a book is open; `exclusiveGroup()` in `tools/index.js` then limits `getSystemPrompt()`'s tool list, group sections and routing to `books` + `core`, and `executeTool()` refuses anything else with the list of available tools. The prompt line becomes "say so plainly and stop".
- **Tools**: `book_library { action: list | open | close | add | index | status | stop | remove, book?, path?, name?, force? }` (`add` and `remove` go through `context.confirmFn`; `remove` deletes the index directory only; `resolveBook()` accepts id, name or a fragment matching exactly one book, else `{ error, candidates }`) and `book_read { action: search | read | contents, query?, section? }`, which sees only the open book. Search needs no index: `searchBook()` ranks sections by query terms (stopwords dropped) over the full text plus the summary (summary hits weigh 3, several terms and the exact phrase add a bonus) and returns the best 8 with three excerpt lines each; `read` returns one section with `previous`/`next`.
- **Indexing is a server-side background job**, not a chat loop: `startIndexing(book, { force })` walks the unindexed and stale sections one LLM call each (`clientFor().complete()`, 1,200 tokens, temperature 0.1, strict "the section text is the only source" prompt), started by adding a book, the card's "Index N sections" button, or `book_library` `index`. It stops after 3 failures in a row (llama down) and resumes where it stopped; a server restart drops the job, not the entries already written. The card status ticks ("Indexing "X": 37/212 sections…").
- **Card**: `Open book` select, `Book only` boolean, `Add a book` text field (a folder, file or PDF path; `configChanged()` registers it, opens it, starts indexing and clears the field — the toggle response carries `notice`/`warning` for the toast). There is no remove control on the card; ask in chat.
- **PDF books — two steps, both reported**: a `.pdf` path given to the card field or to `book_library` `add` goes to `addPdf()`. Step 1: `convertPdf()` (`services/pdfToMarkdown.js`) spawns `scripts/pdf_to_md.py` in the configured Python env (PyMuPDF; `MISSING_PYMUPDF` becomes the env's install command) and reads its stdout protocol (`PAGES n` / `PROGRESS done n` / `DONE chars headings code` / `ERROR msg`, parsed by `parseProgressLine()`); the markdown lands in a `.convert-*` temp dir under `data/books/`, then `addConvertedBook()` moves it to `data/books/<id>/source/<slug>.md` and writes `book.json` with `pdf` (nothing is written next to the PDF; the same PDF again resolves to its book via `findPdfBook()`). Step 2: the book is opened and the ordinary index job starts with `fromPdf: true`. `cardStatus` reads "Step 1 of 2 — converting X.pdf to markdown: page 120/690…" then "Step 2 of 2 — indexing "X": 37/121 sections…", a failed step 1 reads "Could not convert X.pdf: reason" until the next add; `pollPluginCards()` toasts whenever the `Step n of m` prefix of a card status changes or disappears. The converter is generic: headings from the PDF outline (matched to a line on the entry's page, else placed at the top of that page; without an outline, short lines ≥1.15× the body font size), text repeated in the top/bottom 8% of ≥4 pages and bare page numbers dropped, blocks ≥80% monospaced fenced as code (so `# comment` is not a heading — the hand-converted MLBook had 700 of those), line-end hyphenation rejoined against `/usr/share/dict/words`, under 80 chars/page → "looks scanned" (exit 3). Measured on Math for Programmers: 690 pages in 1.4 s, 445 headings, 761 code blocks, 121 sections of which 118 start at a heading.
- Tests: `test/books.test.js` (temp directories, fake summarizer and fake converter).

#### Amazon Cart (search, product, view, add — never buy)
`plugin-amazon.js`, user guide and design in `docs/AMAZON_CART.md`. Off by default, `dependencies: ['browser']`. **Experimental and session-only** (2026-11-26): the card shows a red "Experimental" after the name, and `sessionOnly: true` means the plugin is off after every app restart — `loadPlugins()` turns its saved `enabled` off (the other settings are kept) and the card says so; under `npm run dev` every source edit is such a restart. The model supplies an ASIN (or a product address, `asinOf()`) and a quantity (`quantityOf()`, 1–`MAX_QUANTITY` 10) and nothing else; every selector is a constant of the plugin. `add`: load `https://<site>/dp/<ASIN>` hidden → `parseProduct()` (title, buy-box price from the form's `customerVisiblePrice` input, seller, availability, quantity options, `#nav-cart-count`; refused when the page's `#ASIN` differs, there is no `#add-to-cart-button`, or the quantity is not offered) → `context.confirmFn` naming title, price, seller and ASIN (**autorun does not bypass it**, no `confirmFn` → error) → the same address again with `actions: buildAddSteps(asin, qty)` (require that ASIN's form, require the button, select the quantity, click `form#addToCart #add-to-cart-button`) → cart read back with `parseCart()`; `verified` is true only when the item is in the active cart and the cart count grew by the quantity. `view`, `search` and `product` are plain hidden fetches parsed by `parseCart()` / `parseSearch()` (sponsored rows flagged from the `h2` `aria-label`) / `parseProduct()`. **Pictures**: every search result has `image` and `product` has `images` (≤ 6) + rating, reviews and feature bullets — the page's own picture ids rewritten to one size by `imageUrl()` (`/images/I/<id>._SL<px>_.<ext>`; anything else, including the guessable `/images/P/<ASIN>` form that serves 160 px thumbnails, is null); the `_markdown` shows thumbnails, and the prompt tells the model to use the addresses as given, keep the ASIN in every table and read earlier results back with `conversation_read` rather than search again. **Why (2026-11-25)**: asked for pictures, the model had none in the tool result, re-searched (tool results are not replayed), loaded 12 product pages through `web_fetch` (Readability returned the Alexa widget and reviews, never the main image), then scraped amazon.com from `run_python` (~46 requests, three invented User-Agents) — 19 rounds, 4 min 24 s, 8.5K → 34.5K prompt tokens — and Amazon served the browser "Access restricted — continued access by an unauthorized AI agent violates Amazon's Conditions of Use" twice; three of the eight pictures it called verified were 160×160. **Links** (2026-11-27): the result's `url` (`productUrl()`, `https://<site>/dp/<ASIN>`) was in the data but nothing showed it — the tables printed the ASIN as plain text and the prompt asked only for ASIN and picture. `titleLink()` now makes the title a link in `searchMarkdown()` and `cartMarkdown()`, and a prompt line asks for `[title](url)`; the capture-phase click handler in app.js that opened `/print.html` links in a new tab now does so for every `http(s)` link in an answer (followed in place it replaced the app and stopped every running turn); `.markdown-body td img` caps a picture in an answer's table cell at 140 px (unbounded, the 500 px picture took whatever width the other columns left). Picture and link rules are prompt-only: the same evening the model answered "provide amazon links" with a table of its own, no pictures, from five searches that each returned 10 of 10. And with the plugin off (it is after every restart) the model reached Amazon through `web_fetch` and `run_python` — none of the guardrails below apply then. **More results**: `search { query, page }` shows ten at a time (`page` counts those screens, 1–10); everything a query has brought back is kept 15 minutes in memory (`searches` map, `SEARCH_TTL_MS`, 20 queries, key = site + lowercased query), so the second ten and a repeated search load nothing, and only when the kept rows run out is one more Amazon page loaded — `&page=<n>` with `n` read from the page's own `a.s-pagination-next` (`nextPageOf()`; never clicked), at most one per call, repeated ASINs dropped; results carry `more` and a `note` naming the next call. Added after "any more?" re-ran the identical query on 2026-11-25 (10 of 22 loaded products had been kept) and that load drew a third refusal — one with no `run_python` scraping before it, 19 paced loads over 40 minutes, so pacing alone does not prevent the notice. **Calls in one round** (2026-11-26): the chat loop starts a round's tool calls together, so searches run one at a time (`oneSearchAtATime()`) — before that, three screens of one query asked in one round each read the search memory before any load finished and loaded the same Amazon page three times about 3 s apart (7 loads in 50 s where 4 were needed, three products shown on two screens). A screen asked for ahead of what is loaded comes back short or empty with `more: true` and a note naming the screen to ask for (it used to point at the next screen, skipping results, or say "no more results"). The cool-down is checked again right before every load (`stopIfPaused()` in `runAmazonCart`): later on 2026-11-26 the first of three searches made in one round drew a refusal and the other two, accepted before it had loaded anything, still loaded Amazon 6 and 15 s into the pause. **Guardrails**: `webFetchRedirect()` makes `web_fetch` (plugin-browser) refuse Amazon storefront addresses while this group is enabled (`isAmazonUrl()`: storefront hosts only, not the image CDN or aws.amazon.com); Amazon pages load one at a time in the order asked (`oneLoadAtATime()` around every load, the refusal check inside the turn, so product and cart calls made in one round also stop at a refusal) with **no wait between them and no cap** — the random 4–9 s gap, the 8-per-5-minutes cap (`createPacer()`, `clampPacing()`, `randomGapMs()`, `{ paced: true }`) and their three card fields were removed 2026-11-28 at the user's decision: the refusals on record did not follow the request rate (one came seven hours after 15 loads spaced 8–13 s apart). Old `minDelaySec` / `maxDelaySec` / `maxLoads` values in `plugins.json` are ignored; decided 2026-11-25 that the tool does not imitate a person (no scrolling, pointer movement or decoy page visits); a page matching `REFUSAL_RE` starts a 30-minute cool-down persisted in `data/amazon-state.json` (`startCoolDown()`, `coolDownLeft()`) during which every action returns `{ refused: true }` without loading anything and `cardStatus` is amber; the prompt forbids Amazon requests from `run_python` (prompt-only — not enforceable). Independently of this plugin, `web_fetch` returns `{ refused: true }` with no HTTP fallback for a thin page matching `AGENT_REFUSAL_RE`. `blockReason()` names sign-in pages, robot checks and dead ASINs. Card field **Amazon site** (`cleanSite()`: Amazon storefront hosts only). **Extension side** (0.9.0, capability `act`): `fetch { actions: [{ require } | { select, value } | { click }] }` → `runActions()` in the hidden tab after the page settled, stops at the first step it cannot do, waits for the navigation the click caused, returns the page then on screen with `actions: { asked, done, error? }`; at most 6 steps, refused together with `reuseTabId` (nothing is ever clicked in a tab the user opened), and `bridge.fetchPage()` refuses actions without the capability. Amazon's `/gp/aws/cart/add.html?ASIN.1=` link was not used: its behaviour with a valid ASIN was not tested. **Use my open Amazon tab** (2026-11-28, card boolean `useOpenTab`, off): every refusal on record followed page views in hidden tabs nobody was looking at, so with the option on `load()` sends each read (`search`, `product`, `view`, and the two reads of an `add`) to a tab the user already has open on the configured storefront — `pickAmazonTab(tabs, site, lastTabId)`: same host, not on `/gp/buy/`, `/checkout/`, `/ap/` or `/ax/`, the tab used last time first, else the most recently used — as `fetch { navigateTabId }`; with no such tab nothing is loaded and the result is `{ error, needsTab: true }` asking the user to open one. The cool-down applies unchanged. The Add to Cart click still runs in a hidden tab (nothing is clicked in a user tab). Extension 0.10.0, capability `navigate`: `navigateTab()` calls `chrome.tabs.update(tabId, { url })` — the first place a user tab is navigated; refused unless the tab is already on the address's host, never with `actions`, tab not activated or closed — waits for loading → complete (`waitForNavigation()`, listener registered before the update) and reads with the shared `settleProbe()`. Whether this avoids Amazon's notice is untested, and the navigation itself has not been run in Chrome (bridge and plugin are tested with fakes). Tests: `test/amazonCart.test.js`, `test/browserBridge.test.js`. **Not yet run against the live site end to end** (2026-11-25): selectors were read from live product, search and cart pages, but the click itself, the markup of an *active* cart row (assumed `data-itemtype="active"` inside `#sc-active-cart`, like the saved rows inspected) and the picture / rating / feature selectors (`img.s-image`, `#landingImage`, `#altImages`, `#feature-bullets`) are unverified.

#### Browser Search (Chrome extension bridge)
`extension/` is a Manifest V3 extension loaded unpacked (install/remove guide in `extension/README.md`). It keeps a WebSocket to `ws://localhost:PORT/ws/browser`, served by `src/services/browserBridge.js` on the main Express server (attached in `server.js`, live whenever the server runs, loopback only, optional `BROWSER_SEARCH_TOKEN`). **The extension is engine-agnostic**: its only page-loading request type is `fetch { url, settleMs?, retryDelays?, resolveLinks?, actions? }` (`actions` is Amazon Cart's, see above) — it opens the URL in an **inactive** tab of the user's real Chrome, waits `settleMs` (default 0.8 s), probes the live DOM, re-probes after each `retryDelays` entry (default +3 s, +4 s) while the page is still a bot-challenge shell ("enable JS", "just a moment", …) or has under 200 chars of text, and once it has real text keeps probing every 0.6 s (up to 6 s) until the visible text stops growing and at least 10% of the DOM text is on screen (`domChars`; Gmail holds a ~450-char loading shell for seconds while the inbox rows sit hidden in the DOM) (progressive apps such as Gmail paint their chrome first — 444 chars were accepted as final on 2026-10-31 — while server-rendered pages settle on the first probe). It then serializes the DOM **once, minus script/style/noscript/template/svg** (the server deletes those before reading; on Gmail and NYT they were 75–100% of the bytes, and Gmail's 1.9M chars of inline CSS used to swallow the whole 2M cap before the body), caps it at 4M chars, returns `{ title, url, html, htmlChars, text, textChars, wall, wallText, truncated, reads }` and closes the tab (`text` is `document.body.innerText`, the page as laid out on screen with hidden elements excluded, capped at 400K — or, when innerText covers under 10% of the readable DOM text (`domChars`, body text minus script/style/noscript/template), a style-walk substitute, since in an inactive tab Chrome skips layout for virtualized lists and Gmail's inbox reported 593 chars of innerText against 24K in the DOM: `visibleTextWalk()` drops subtrees whose computed style is `display:none` / `visibility:hidden` or `aria-hidden`, turns blocks into lines and joins each leaf table/grid row (no rows nested inside, so Hacker News's layout tables stay multi-line) onto one line capped at 240 chars, cells separated by ` · `; `textSource` says which, and the `_tier` string mentions the walk; the same share test drives the settle loop's "still painting" wait; it backs `web_fetch` `view: "text"` via `renderedText()` — one trimmed line per visual row, table cells joined with ` · `, consecutive repeats dropped — which turns a Gmail inbox row from ~500 chars of markdown (tooltips, accessibility labels, star/emoji image links) into one ~100-char line; an extension older than v0.6.0 sends no `text`, so the server approximates with `visibleText()` and the result's `note` asks for a reload). One hidden tab at a time; a newer extension connection replaces the old one; liveness via protocol-level ping/pong every 30 s. It needs reloading only when `extension/` itself changes; the card flags a connected extension whose version differs from `extension/manifest.json`.

**All engine knowledge is server-side** in the `ENGINES` table of `plugin-browser.js`: per engine a `url(query)`, render waits (`settleMs`/`retryDelays` — Brave is client-rendered and gets more), a `block(page)` check for that engine's CAPTCHA/consent pages, and a linkedom `parse(page, limit)`. DuckDuckGo's parser is `parseDdgHtml()` shared with `plugin-web.js`. **Redirect links** (`resolveLinks: { selector, limit }` on an engine entry; Brave is the only consumer): since 2026-11-22 every Brave result link is `/go/v1#<encrypted token>` — the address is nowhere in the DOM or the page's embedded data, a script on `/go/v1` decrypts it and navigates — and the parser, which wanted `http` links, returned nothing for a page showing 20 results. `searchEngine()` passes the entry's `resolveLinks` on the `fetch` request when the extension advertises the `resolve` capability (0.8.0+); the extension's generic `resolveLinks()` (page world, before the DOM is serialized) loads each matching same-origin link in an off-screen iframe, hooks that frame's Navigation API on `load`, takes the first cross-origin `navigate` event's destination, **cancels the navigation** (the destination site is never contacted) and writes the address on the link as `data-resolved-href`; the page carries `links: { asked, resolved, ms }`. The Brave parser reads `data-resolved-href` ahead of `href` and still drops `brave.com` and duplicate addresses. It needs no extra extension permission and uses no timers (Chrome throttles them to 1/s in an inactive tab). Measured in a foreground tab: 8 links in ~140 ms, 24 of 24 over three runs. With no results, `unresolvedLinksReason()` names the cause before the page is dumped for selector repair: an extension older than 0.8.0 ("reload the extension"), a resolver error, or none of N links resolved (the redirect page changed). Tests: `test/braveSearch.test.js`, `test/browserBridge.test.js`. **Keeping the parsers current** (2026-11-25): two checks, because no unit test can see an engine change its markup. (1) `test/engineFixtures.test.js` runs every entry of `ENGINES` against a real results page — `test/fixtures/engines/<id>.html` is the result list that engine served (reduced by `scripts/engine-fixture.mjs` to element structure, `class` / `id`, result links and visible text — header, scripts, forms, images, every other attribute value and every query parameter on the engine's own links are dropped, since the page comes out of the maintainer's browser and the repository is public), `<id>.json` what the parser made of it that day; the parse must equal the snapshot, pass `assessEngineResults()`, not read as a block or "no results" page, and an engine without a fixture fails the suite. This catches a parser or shared-helper change that stops reading real markup. (2) `npm run check:engines` (`scripts/check-engines.mjs`) is the live half: `checkEngines()` loads one results page per engine for `ENGINE_CHECK_QUERY` in a hidden tab, one after the other, and `checkEngine()` reports `ok`, `drift` (the page loaded and the parser returned under `ENGINE_CHECK_MIN_RESULTS` (5) results, addresses that are not http or point at the engine's own site, missing titles, over half the descriptions missing, or duplicates — the page is dumped to `logs/browser-debug/`), `blocked` (CAPTCHA / consent / refusal: says nothing about the format), `empty` or `unreachable`. With the app running it goes through `POST /api/health/browser-engines`; otherwise the script serves `/ws/browser` on the app's port itself until the extension connects (up to 45 s). On drift: fix the parser against the dumped page, run with `--save` (a fixture is written only for an `ok` engine, the default query, and when the reduced page parses exactly like the whole one), commit page and fix together. The first real Brave fixture exposed a bug the hand-written one could not: with a result's own `a.l1` link left unresolved, the parser took the first sitelink inside the block and returned the result's title over another page's address; such a result is now dropped. Adding an engine = one table entry plus `RESULT_ROOTS` in `scripts/engine-fixture.mjs` and a `--save`; it appears on the card via `configUi()` automatically. `configUi()` sets `engineMode: 'single'`, so the panel renders the engines (`duckduckgo`, `brave`, `bing`, `google`) as radios: exactly one is active, saved as a one-element `engines` array. There is no chaining between browser engines (results are never merged); if the engine fails or returns nothing — CAPTCHA/consent detected server-side, parser drift — the call goes straight to the HTTP fallback. `plugin-browser.js` supersedes `web`. **Fallback with disclosure**: if no extension is connected, the request times out, every engine fails, or a fetched page yields under 200 chars *and Chrome itself saw under 500 chars of visible text*, the call runs `runWebSearch()` / `runWebFetch()` exported from `plugin-web.js` (the saved Web Search & Fetch settings, untouched by supersession) and the result carries `fallback: "<reason>"` plus a `sources`/`_tier` suffix, so the Think stream shows what happened. A rendered page the extractor cannot read (under 200 chars of markdown) is saved to `logs/browser-debug/fetch-thin-*.html`; if Chrome reported ≥500 chars of visible text (`REAL_PAGE_MIN_TEXT`) the call returns that visible text via `visibleText()` (one line per block, same cap as markdown — `web.fetchMaxChars`, default 4000, configurable since 2026-10-31 — `note` says it is not an extracted article) and **never falls back** — the HTTP tier has no browser cookies, so re-fetching a signed-in page hands the model a login screen (Gmail, 2026-10-31). Otherwise the fallback reason names the file, the visible text count and whether the 4M-char cap truncated the page. Challenge pages rendered inside a cross-origin iframe (DataDome `captcha-delivery.com`, Cloudflare, hCaptcha, reCAPTCHA, PerimeterX, Arkose) leave the main document with no text, so `detectWall()` also checks iframe `src`/`title` on thin pages and names the vendor (Reuters → DataDome, 2026-10-31). The card has a **Save every fetched page** boolean (`dumpPages`): while on, every extension fetch is written to `logs/browser-debug/fetch-<host>-*.html` for extractor work (`fetch-thin-*` dumps cover only pages the extractor failed on outright). Any HTTP fallback result that reads like a sign-in page (`looksLikeLoginPage()`: short content with sign-in / guest-mode / password phrasing) carries `loginWall: true` and a `note` stating it is not evidence the user is logged out, with the title Chrome reached when there was one. `htmlToMarkdown(html, url)` strips `<template>` elements before Readability scores the page and falls back to the whole body when Readability's pick renders as empty (the NYT homepage embeds a 100K-char interactive in a `<template>`, which used to come out as 0 chars). **Index pages** (homepages, section fronts, date archives) are detected generically — headline-length link text (≥25 chars) is at least 20% of the page text, under 30% of those links survive in Readability's output, and Readability kept under 70% of the page text (index pages measured 3–46%, a summary-rich fixture 60%; article pages 76–94%) — and rendered by `renderLinkIndex()` as `- [headline](absolute url) — summary` lines under an `Index page: N linked stories.` header, because Readability prunes link-wrapped headlines as "related links" and returns summaries with every headline missing (NYT and Guardian measured 0 kept). Article pages measure 2–6% link text with 80–90% kept and are untouched; homepages Readability already reads well (BBC, Guardian front, HN) keep 51–96% of their links and stay on Readability. The share bound started at 30% and Reuters straddled it (0.31 / 0.24 across renders of the same page, 0 of 90 headlines kept either way), hence 20% plus the text-kept guard. **A page that declares itself one article is never an index page** (`declaresArticle()`: `og:type` article, `article:published_time`, or a JSON-LD article type on the HTTP tier — the extension's pages have no `<script>`, so JSON-LD never reaches the server from Chrome), and Readability is pointed at its `<main>` (else its one `<article>`, `readContentRegion()`) when that yields ≥ 500 chars. 2026-12-09: AP story pages (`og:type` article, 344 headline links = 49% of the text, the story 13%) came back as `Index page: 75 linked stories.`; the model told the user AP had blocked the fetch and pulled the story from syndication sites, one of which served a different story. Measured on the saved page: whole-page Readability found nothing (a 288-item menu), `<main>` gave the story. Tests: `test/htmlToMarkdown.test.js`. The status dot "Browser" is green when the extension is connected, amber otherwise; the Plugins card shows a live `cardStatus` line (connected + version / disconnected + last seen / never connected + install pointer) and enabling with no extension connected raises an `enableWarning` toast. The viewer's own browser is never checked: the UI may run in Firefox while the extension runs in Chrome on the same machine. **Install helper**: while no extension is connected (or the connected one is outdated) the card shows a `cardActions` box — numbered steps, the absolute `extension/` path, and buttons **Open chrome://extensions** (server spawns the first Chromium-family binary on PATH, or `BROWSER_SEARCH_BROWSER`, detached with the URL; a running Chrome opens it as a new tab), **Open extension folder** (`xdg-open`/`open`/`explorer`, for drag-and-drop onto the extensions page) and **Copy path** (client-side clipboard). Fully automatic install is impossible: web pages cannot navigate to `chrome://`, and branded Chrome 137+ ignores `--load-extension`, so Developer mode + Load unpacked remain the user's two clicks. While the Plugins panel is open the frontend re-fetches `/api/plugins` every 4 s and re-renders only when a live field (`cardStatus`, `cardActions`, enabled, `supersededBy`) changed, so the card turns green and drops the guide the moment the extension connects, with a toast. Plugins declare their panel controls via `configUi()` → `{ modes?, availableEngines? }`; the `web` plugin uses both, `browser` only engines.

**Tab Fetch** (design and plan in `docs/TAB_FETCH.md`): the user prepares a page by hand — login, two-factor, a passed CAPTCHA, filters, scrolling — and the model reads **that tab in place**. Opt-in: four booleans on the card (`readTabs` master switch off by default; `confirmTabReads` on; `reuseOpenTab` on; `protectOpenSites` off). Extension ≥ 0.7.0 advertises `capabilities: ['fetch','tabs','read']`; `tabs` lists the user's open web tabs (the extension's own transient tabs are tracked in `ownTabs` and never listed or readable; incognito and `chrome://` excluded; `current` = active tab of the focused window; `lastAccessed` is Chrome 121+), `read { tabId }` runs `extractPage` in that tab with no navigation, reload, activation or close (`tabs.update/remove/windows.*` are never called on user tabs by a read; the one exception is Amazon Cart's opt-in `navigateTabId`, see there). Server: `browser_tabs` tool (returns `tabs`, `current`, `activeIsLumispec`, a `_markdown` table) and `web_fetch { tab }` → `readUserTab()`: `resolveTab(spec, tabs)` is pure — `"active"` (never the app's own `localhost:PORT`, `isAppUrl()`), a numeric id, or a case-insensitive host-suffix / title / URL substring that must match **exactly one** tab, else `{ error, candidates }` so the model asks (two Chase tabs → ask; "bank" with BofA and Chase open → ask). `confirmTabReads` goes through `context.confirmFn` naming the tab; **autorun does not bypass it** (same stance as `source_project`); no `confirmFn` → error. A tab read never falls back to HTTP; results carry `source: 'tab'`, `tab: { id, title, host, current, lastAccessed }`, `_tier: 'extension (your open tab, read in place, N ms)'`, and both views work (`text` is exact there: the active tab has layout). **Host care on hidden fetches** (`hostCarePlan(url, tabs, cfg)`, pure; only when `readTabs` is on): same address already open (`normalizeUrlForReuse()`: www/trailing slash/`utm_*` etc. dropped, hash and other params kept) → `fetch { reuseTabId }` reads that tab (`reused`, `source: 'tab'`, note) **without the approval prompt**, since a hidden fetch would have loaded the same address with the same cookies and disclosed the same content; same host, other address → hidden fetch proceeds with `openTabs` + `hint` attached; `protectOpenSites` → `{ error, openTabs }` and stop. With `readTabs` off every hidden fetch is byte-for-byte the v1.4.2 hidden fetch (plus the text view). `prompt`/`routing` are functions reading `tabCfgCache` (refreshed by `beforeCard()` and every tab tool call), so the Tab Fetch guidance appears in the system prompt only while the toggle is on; `cardStatus` appends "· Tab Fetch on" or asks for a reload when the extension lacks the capability. Tests: `test/tabFetch.test.js` (resolution, host care, read flow with a fake bridge), `test/browserBridge.test.js` (fake extension over a real WebSocket).

Safety mechanisms:
- Max 3 identical tool call repeats (same name+args signature), then tool is disabled
- Max 4 parallel tool calls per round. `capToolCalls()` first collapses identical calls (same name + arguments), then keeps the first 4; `droppedCallsNote()` names every dropped call in that round's results message so the model can re-issue it. Added 2026-11-04 after Claude Sonnet fired 11 calls in one round and 7 vanished unannounced
- Bare/malformed JSON tool calls trigger retry prompts (skipped when response contains `<applet>` blocks). `MAX_REPAIR_ROUNDS` (3) caps consecutive retries: the loop then breaks to the forced answer with a "your last N tool calls were never executed" instruction instead of burning the remaining rounds (route log `end`/`repair-limit`)
- Anthropic-style tool calls (`parseInvokeBlocks`): `<invoke name="tool"><parameter name="p">value</parameter></invoke>` parses like a `<tool_call>` block, values coerced to the declared parameter type; blank `<tool_call></tool_call>` blocks are skipped. Claude on the remote backend wrote this syntax on 2026-11-04 and burned a repair round. The malformed-tag repair message names `<invoke>` when that is what it sees, and `getSystemPrompt()` adds a "do not use `<invoke>`" rule **only for the Claude client** (`ClaudeClient.promptRules()`, rendered by `getSystemPrompt({ model })`), so the llama prompt and its KV prefix are unchanged. Tests: `test/parseInvoke.test.js`
- Qwen-style tool calls (`parseFunctionBlocks`): `<function=tool><parameter=p>value</parameter></function>` parses like an `<invoke>` block when it opens a `<tool_call>` block (which may be unclosed at the end of the text) or stands alone, goes straight on to its parameters and closes with `</function>` — a `<function=…>` named in a sentence is not a call (one leading/trailing newline per value dropped, declared types coerced; a missing `</parameter>`, or a missing `</function>` inside `<tool_call>`, is tolerated). The prompt asks for this syntax when the model's template uses it — see **Tool Call Format**. Read before the `"key"=` rewrite so code parameters stay verbatim; such blocks are skipped by the JSON path instead of counting as `unparseable-block`; route log fix `function-syntax` (only when JSON was asked). 2026-12-06: Qwen4-35B-A3B wrote every call of a World NEWS template run this way (correct calls, 4 per round), all were dropped and the turn ended at the repair limit with nothing fetched. Tests: `test/parseFunctionCall.test.js`
- Python literals in a tool call (`pythonLiteralsToJson`): bare `True` / `False` / `None` become JSON only **outside string values**, and a block that is already valid JSON is used exactly as written. Until 2026-11-28 the rewrite covered the whole block: a `source_run` command with `python3 -c "… is not None …"` ran as `is not null`, failed, and logged no fix because the block was strict JSON. A blanket rewrite remains as a last resort when the string-aware result does not parse
- Parser key normalization (`normalizeToolCallKeys`): accepts `"function"`/`"tool_name"`/`"tool"` as the name key and re-quotes keys that lost their opening quote (`,\narguments": {`), both seen from Qwen3.8 on 2026-10-29
- Safety net catches unparsed tool calls in final content (also skipped for applet responses)
- Options-analysis continuation: forces optionchains call if LLM stops after fetching expiry data (finance group only)
- Fabrication detector: catches LLM presenting Greeks/prices without fetching data (finance group only)
- **Output monitoring** (2026-11-15, needs `ROUTE_LOG=1`): every round's record in `logs/routes_YYYY-MM-DD.jsonl` carries `ctx: { prompt, limit, completion, finish }` (the measured prompt of that round), `backend` and `model` (the answering client's kind and model name, `model` since 2026-12-09), and `fixes` — one entry per patch needed to read or run the round's calls (`OUTPUT_FIXES` in `services/routeLog.js`: `key-normalized`, `python-literals`, `repair-newlines`, `repair-extracted`, `unparseable-block`, `bare-json`, `invoke-syntax`, … from `parseToolCalls(text, fixes)`; `python-booleans` / `escaped-newlines` for `run_python` from `detectArgFixes()`). The parser patches silently, so repair edges alone undercount model errors. A block that is already strict JSON reports nothing even if a tolerant replacement touches it. `node scripts/output-fixes.mjs [name-filter]` tabulates patched and re-prompted rounds by window fill (0–20% … 80–100%) per backend — the question it exists for is whether errors climb toward the wind-down on the `q8_0` KV cache. `pred.malformedTag` in those records only means "the round contained a tool-call tag". Tests: `test/parseToolCalls.test.js`
- Tool call logging to `logs/` directory. A tool with `logsItself: true` (`etrade_account`, which logs raw vs formatted output) skips the executor's generic entry — every E*TRADE call used to be logged twice
- Queue-based command confirmation: parallel calls confirmed FIFO (not single-slot)
- Truncated tool call repair: extracts partial code/command from incomplete JSON instead of failing
- run_python auto-fixes: Python booleans (`fixPythonBooleans`), backslash+newline double-escaping in string literals
- **Stopping llama-server always asks** (`services/llamaGuard.js`): `source_run` and `run_python` look for a kill of the server the app talks to — `pkill` / `killall` / `kill` / `systemctl stop|restart` / `fuser -k` / `os.kill` on a line naming llama, the server's pid (from the dashboard's process reading) or its port, or a pid lookup on one line and a kill on another — in the command, in up to 5 script files the command names (`scriptsNamedIn()`), or in the Python source. A hit goes through `context.confirmFn` with a warning naming the line and file; **Autorun does not bypass it**; denied → `LLAMA_STOP_DENIED` tells the model to hand the script to the user. Text recognition, not a sandbox. A line in the Code Execution prompt says the same and sends GPU-exclusive or longer-than-2-minute work to the user. 2026-11-28: asked for tok/s of the models on disk, the model wrote `bench_all.sh` (pkill llama-server → llama-bench × 9 → restart), ran it under Autorun, and the turn ended in "fetch failed" with the server down for ~7 minutes. Tests: `test/llamaGuard.test.js`
- **Reaching the mailbox outside the mail tool always asks** (`services/mailGuard.js`, 2026-11-29): `source_run` and `run_python` look for `MAIL_PASSWORD`, an IMAP / SMTP / POP library (`imapflow`, `imaplib`, `smtplib`, `nodemailer`, …), a mail host (`imap.` / `smtp.` / `pop.` + domain, not after `http(s)://` — Pop!_OS's `/etc/os-release` names `https://pop.system76.com`, and a `cat` of it asked for mailbox approval on 2026-12-08) or the app's own mail modules (`mailCredentials`, `readAccount(`, `services/mail.js`, `services/mailTidy.js`) in the command, in up to 5 script files it names (`scriptsNamedIn()`), or in the Python source. A hit goes through `context.confirmFn` with a warning naming the line; **Autorun does not bypass it**; denied → `MAILBOX_DENIED` (use the `mail` tool; say plainly what it cannot do). A `## Mail` prompt line says the same. Text recognition, not a sandbox: a script that reads `.env` whole and builds the host name from pieces passes. Why: asked "can you look at the picture?" about an attachment the tool lists by name only, the model under Autorun wrote 13 node commands in 3 minutes that read the app password out of `.env` and signed in to `imap.gmail.com` themselves (All Mail opened read-write — `mailboxOpen(path, true)` is not the read-only form), then a script in `/tmp`; none fetched anything, because the fetch query was passed as a string. The password value is in no log. The turn ended when a source edit restarted the app. Running the project's own mail tests by file name (`node --test test/mail.test.js`) also asks while this guard is in place; `npm test` does not. Tests: `test/mailGuard.test.js`
- **Tool timeouts end the process tree** (`services/shellRun.js`): `source_run`, `source_test` and `run_python` run in their own process group and the 120 s limit signals the group (SIGTERM, SIGKILL after 2 s; exit code 124, `timedOut: true`). `exec`'s timeout killed only the `sh -c` wrapper — that benchmark ran on for minutes after its tool call had "timed out". A command that leaves a background job returns 1 s after it exits instead of waiting for the job's pipes; SIGTERM / SIGINT of the app end what tools started (`killActive()`). `source_git` still uses `exec` (30 s). Tests: `test/shellRun.test.js`
- **llama-server down reads as such**: `describeLlamaFetchError()` (`services/models/llama.js`) turns Node's bare "fetch failed" on a completion request into "llama-server is not reachable at URL (reason, code). Start it again and resend."; aborts pass through
- **An address that is a file is not opened in Chrome** (2026-11-29, `plugin-web.js`): `fileKindOfUrl(url)` reads the path's extension — `data` (csv, tsv, json, xml, txt, md, yaml, …), `binary` (archives, Office files, installers, media) or null (a page; `.pdf` counts as a page, Chrome displays it). `web_fetch` on both transports answers a `binary` address with `BINARY_URL_ERROR` and loads nothing; a `data` address is fetched with one plain HTTP request, never through the Browser Search extension (`_tier` says "a data file: fetched directly") and never the Puppeteer tier. In the HTTP tier, a body that is not markup (`looksLikeHtml()`) is returned as it is by `plainTextResult()` — up to the fetch cap, with `chars`, `lines`, `truncated` — instead of going through the page extractor. Why: asked for market data, the model fetched FRED's `fredgraph.csv?id=…` four times; each time Chrome **downloaded** the file into the user's Downloads folder (four CSVs), the hidden tab never finished loading (20–25 s), and the HTTP fallback ran the CSV through the HTML extractor and returned empty content, so the model turned to `run_python`. Measured after the change: the same address in 243 ms with its 14 rows, nothing downloaded. A download address with no telling extension still goes to Chrome. Tests: `test/dataFileFetch.test.js`
- Tool result ceiling: `executeTool()` caps every serialized result at `MAX_TOOL_RESULT_CHARS` (50,000; `capToolResult()` in `services/toolResultLimits.js` returns `{ _truncated, originalChars, head, note }`), so no single call can carry more than ~12K tokens into the prompt. The ceiling applies to what the model reads: `serializeToolResult()` sets the page-only keys aside (`UI_ONLY_KEYS`: `_diff`, `_images`, `_rateMap`, `_citeWarnings`, `_modelImages`), caps the rest and puts them back at the top level, where both loops' strip finds them. 2026-11-30: a `source_write` of a 33K file returned 58,885 chars, nearly all `_diff`; capped whole, the diff sat inside `head`, 45,000 chars of it went to the model (prompt 51.7K → 76.7K tokens in one round, 300 short of the wind-down) and the page lost the diff preview. 2026-11-08: a `tree` of ~/llama.cpp (7,087 paths, 428K chars) made the next request 131K tokens and llama-server answered 400
- Context budget: `MAX_TOOL_ROUNDS` bounds rounds, this bounds tokens — see **Context Budget** below

#### Context Budget
Every tool round appends its results to the LLM message array, so a long tool run walks the prompt
into the slot's context wall. llama-server does **not** error there — it returns HTTP 200 with
`finish_reason: "length"` and an empty message, which used to surface as a blank assistant bubble
with the whole turn discarded (see `OVERFLOW.md`).

Both tool loops (`conversations.js`, `taskProcessor.js`) now measure the real prompt at the top of
every round via the turn's `model.countTokens()` and wind down at 80% of the slot's `n_ctx`:
- `trimOldToolResults()` shrinks the oldest tool results to 400 chars, keeping the newest 3 intact
- if the prompt is still over 90% of the slot — the newest results are what blew the budget —
  `fitToolResultsToContext()` (`services/toolResultLimits.js`) cuts **every** tool result to 4000,
  then 1500, then 400 chars, re-measuring after each pass, until it fits. Before 2026-11-08 the
  wind-down request itself could exceed the slot and llama-server answered 400 `exceed_context_size_error`
- a `{tool_status}` SSE event announces the wind-down
- an "answer now, no tools" instruction is injected and **that round becomes terminal** — tool calls
  in it are logged and ignored, since there is no room to feed results back in

`LlamaClient.countTokens()` (`src/services/models/llama.js`) calls llama-server's `/tokenize` — accurate to ~0.1%,
~78ms for a 64K prompt, with a `chars / 3.5` fallback. It does **not** use `timings.prompt_n` from
the completion response: that is the number of tokens actually *processed*, which with KV cache
reuse reads 37 for a 64K prompt and would never see the wall coming.

The limit is the model client's `contextLimit({ slotId })` (`services/models/`): on llama the live
slot (`slots.getSlotContextSize()`), so raising `--ctx-size` raises the budget with no code change, and
`LLAMA_MAX_CONTEXT` is only the fallback when slots are unreachable; on Claude `CLAUDE_MAX_CONTEXT`
(default 200,000 — until 2026-12-09 a Claude chat budgeted against llama's slot window).
`countTokens()` also counts `reasoning_content` on assistant messages (see **Retain Toggle**).

**Context bar shows measured context, not timings totals.** `tokenCount` (and the `usage` SSE event's
`context_tokens`) is the last round's `countTokens()` result plus that round's
`completion_tokens` — what the slot holds after the turn. It is **not** `timings.total_tokens`:
`prompt_n` counts tokens *processed*, so with KV-cache reuse the bar read ~80 after a cached turn.
The task pipeline reports the **last step's** context (steps are isolated) and `peak_context_tokens`
alongside; `total_tokens` there is still the sum of all steps and rounds — a measure of work, which
is why the bar used to show 84K on a 64K slot.

**Empty / truncated answers are never silent:**
- `finish_reason: "length"` with content → a "⚠ Answer cut off at the context limit" marker is appended
- empty final content in chat → stored as `[Error: Empty response after N tool call(s)…]` and sent as
  an `{error}` event, with `toolUses` and `reasoning` kept on the message so the work stays on screen
- empty step output in the pipeline → returned as a step error, so the run stops with `{task_error}`
  instead of handing the next step an empty context (a step's output is the next step's only context)

### Registered Tools
| Tool | Description |
|---|---|
| `current_datetime` | Returns UTC, local time, IANA timezone, UTC offset |
| `llm_status` | What the app runs on now, no arguments: backend, model, quantization, size, context window, llama.cpp build and launch command, sampling in force, GPU / VRAM, host CPU and RAM, measured speed of recent answers. `runtimeSummary()` (`services/llamaDashboard.js`, pure, tested) reduces the Llama Dashboard's data; a core `routing` line sends "what model do we use / how fast" here. Added 2026-11-28: that question cost 15 tool calls over 10 rounds (`.env`, the tree, `llm.js`, `lscpu`, `nvidia-smi`, the dashboard's source) and ~20K prompt tokens |
| `conversation_read` | Reads back what the model produced earlier in the same conversation and cannot see in its history: `what: "applet"` (default; full applet source), `"tools"` (stored tool results, newest 12, 3,000 chars each, each numbered), `"reasoning"` (last 12,000 chars). Optional `message` (index; default = newest answer that has it), `applet` (index) and `tool` (index of one tool result, returned in full up to 20,000 chars). Used by both Troubleshoot buttons, or on a plain request ("show the tool results of your last answer") — see **Troubleshoot** and `docs/TROUBLESHOOT.md` |
| `web_search` | Web search via Keiro and/or Tavily (configurable) |
| `web_fetch` | Fetch URL. `view: "article"` (default) extracts the article or, on a front page, the headline-link list as markdown (Readability + Turndown); `view: "text"` returns the page as it reads on screen, one line per visual row — Chrome's `innerText` via the Browser Search extension (hidden labels and images excluded), approximated from markup on the HTTP tier (`note` says so). For web apps: mail, calendars, dashboards, boards. `tab: "active" | <id> | <host/title fragment>` reads one of the user's **open** tabs in place instead of loading a URL (Tab Fetch, Browser Search only; off by default) |
| `browser_tabs` | Lists the user's open web tabs (id, title, host, URL, current). Browser Search only, available while "Let the assistant read my open tabs" is on; the model calls it before `web_fetch { tab }`. One match reads; several → it must ask |
| `run_python` | Execute Python script in venv, cwd=SOURCE_DIR, 120s timeout. Auto-fixes Python booleans and newline escaping |
| `source_read` | Read app's own source code: tree (list files; optional `path` = one subdirectory; over 300 files → top-level layout with counts + first 300 paths, `summarizeTree()`), read (file contents in whole lines, 15K chars per call; a longer file comes back with `fromLine` / `toLine` and a note naming the `offset` for the next part — `readSlice()` in `services/toolResultLimits.js`, optional `offset` / `limit` in lines, `startLine` / `endLine` accepted as the names the model guesses), grep (search, 50 matches; optional `path` = only that file, whatever its extension, or that directory — `grepScope()`). 2026-11-30: a 20K file was cut with a bare `...[truncated]`, the model asked for the rest with three parameters that did not exist and got the same first 15,000 chars nine times (~4.7K tokens each), and `grep { path: "Blank.md" }` searched 301 files. Scoped to SOURCE_DIR. **`.env` files** (`isSecretFile()` in `services/secretFiles.js`: `.env`, `.env.*`, `*.env`, `.envrc`; not `.env.example` and the like) are returned with every value replaced by `<hidden>` — names and comments kept — and grep searches their redacted text in JS, so a pattern cannot print or probe a value. 2026-11-28: a plain `read` of `.env` put six keys into a stored tool result. `source_run` / `run_python` can still open the file (approval prompt or Autorun) |
| `source_write` | Write/create source files. Path-escape protected, confirmation required. Scoped to SOURCE_DIR |
| `source_edit` | Targeted edits: exact string replacement with uniqueness check, whitespace fallback, diff preview, file locking. Scoped to SOURCE_DIR |
| `source_delete` | Delete source files (e.g. during refactors). Confirmation required. Scoped to SOURCE_DIR |
| `source_git` | Git commands with safety tiers: read-only (no confirm), local writes (confirm/autorun), remote (always confirm), destructive (blocked). cwd=SOURCE_DIR |
| `source_run` | Run shell commands in source project dir (e.g. python3 script.py, npm run build). Confirmation/autorun, 120s timeout |
| `source_test` | Run project test command (SOURCE_TEST env var). No params, no confirmation, 120s timeout. Language-agnostic |
| `source_project` | Switch source tools to a different project directory. Always requires confirmation. Actions: switch, reset, status |
| `etrade_account` | E*TRADE: accounts, portfolio, transactions, orders, alerts, quotes, option chains/expiry, symbol lookup |
| `hotel` | LiteAPI: hotel search, details, rates, reviews, semantic search |
| `travel` | LiteAPI: weather, places, countries, cities, IATA codes, price index |
| `booking` | LiteAPI: prebook, book, list bookings, booking details, cancel |
| `amazon_cart` | Amazon in the user's own Chrome, and the only way Amazon pages are loaded while the plugin is on: `search` (products with ASIN, price, rating, delivery, picture address), `product` (one item: price, seller, features, picture addresses), `view` (the cart), `add` (one item by ASIN or product address, quantity 1–10; always asks for approval; reports the cart afterwards). No checkout, buy or remove action exists |
| `mail` | Mail (clean-up actions `scan`, `overview`, `senders`, `preview`, `trash`, `undo` behind their own card switch, for the inbox or with `where: "archive"` for archived mail — machine-sent letters to Trash in approved batches, never deleted for good): `draft` (to?, cc?, bcc?, subject, body, replyTo?) saves a plain-text letter to the account's Drafts folder after the user approves the full text; with the card's reading switch on also `list`, `search` (Gmail syntax), `read` (one letter's text, attachment names), `folders`; `status`. No send, move, flag or delete action exists |
| `agent` | Agents: hands one task to a stored agent (its own prompt, tools and model, `data/agents/`) and returns its answer plus a step list. Only agents that can run now are offered (`## Agents` block). The agent sees only `task`. See AGENTS.MD |
| `memory` | Memories: list, read, save (new or replace by name) and forget the facts the user asked to keep; save/forget always ask for approval; optional session color only on request |
| `book_library` | Books: list the library, open/close a book, add a folder as a book (confirmation), start/stop/report background indexing, remove a book's index (confirmation) |
| `book_read` | Books: `search` (ranked sections with excerpts), `read` (one section's text, ≤16K chars, with previous/next), `contents` (table of contents) — the open book only |
| `wiki_scan` | Walks both source markdown tree and `wiki/` tree, returns unified view: `fileEntries` (with compressed/stale flags via `last_updated:` frontmatter), `noteEntries`/`lensEntries` (reserved `_`-prefixed subdirs), `orphans`, `nextBatch` (capped at 20), and `hasMore` boolean. Recognizes `_notes/`, `_lens/<color>/`, `_conv/`, `_web/` as reserved non-file-derived areas. |
| `wiki_index` | Indexes a single markdown file: reads source, asks LLM to produce a YAML-frontmatter + paragraph + key-topics summary, plugin enforces correct `source: file:<path>` URI and `last_updated:` ISO timestamp via `enforceFrontmatterFields()`, writes to `wiki/<same-relative-path>`. Refuses paths colliding with reserved subdirs. `force: true` rebuilds existing entries. |

Tools can be toggled on/off at runtime via `/api/tools/:name/toggle`. Plugin groups can be hot-loaded/unloaded via the Plugins config panel (`/api/plugins/:group/toggle`).

### Applet System
Prompt-based interactive HTML visualizations rendered in sandboxed iframes within assistant chat bubbles. Not a tool — the LLM emits `<applet type="TYPE">` blocks in its final response content.

**Types**: `svg` (inline SVG), `chartjs` (Chart.js config-driven), `html` (plain HTML/CSS/JS)

**Toggle**: Checkbox in input form next to attach button. State in `state.appletsEnabled`, persisted to localStorage (default: on). Sent as `applets: true|false` in message POST body. Backend conditionally injects applet prompt section into system prompt via `getSystemPrompt({ applets })`.

### Autorun
Checkbox labeled "Autorun" next to the Applets checkbox. When enabled, `run_python`, `run_command`, and source tools (`source_write`, `source_edit`, `source_delete`, `source_git` local writes) skip the confirmation prompt and run immediately. Exception: `source_project` always requires confirmation regardless of autorun.

**Toggle**: State in `state.autorunEnabled`, persisted to localStorage (default: off). Sent as `autorun: true|false` in message POST body. Backend passes `autorun` flag in the tool execution context.

### Precision Mode
Checkbox labeled "Precision" next to Review. Enforces strict computation discipline: no mental math, all calculations via `run_python`, no rounding/fabrication of numerical data, vectorized pandas rules.

**Toggle**: State in `state.precisionEnabled`, persisted to localStorage (default: off). Sent as `precision: true|false` in message POST body. Backend injects `PRECISION_RULES` section into system prompt via `getSystemPrompt({ precision })`.

**Auto-activation**: When the finance group (E*TRADE) is active (`isToolGroupEnabled('finance')`), precision rules are always injected regardless of the toggle. This ensures financial data is never handled with mental math.

**Rule split**: Generic computation rules (data integrity, no mental math, pandas code quality, error handling) live in `PRECISION_RULES` constant in `src/tools/index.js`. E*TRADE-specific domain rules (options reasoning, position definitions, table formats, chain fetching workflows) stay in `plugin-etrade.js`.

### Stop Button
Red square icon button in the input area button column (below Send). Hidden by default, appears during streaming. Clicking aborts the `AbortController`, cancels the fetch, stops the elapsed timer, and re-renders messages from server data so regenerate buttons appear on user messages.

### Concurrent Conversations (live streams)
A turn belongs to its conversation, not to the screen. `liveStreams` (app.js, `Map<convId, { controller, startedAt, nodes }>`) holds one entry per conversation with a turn in flight; `sendMessage()` / `sendTasks()` capture `convId` at start and use it for every request (messages, confirm, task-review). Switching conversations or creating a new chat **does not abort** — the server cancels a turn when its connection closes, so the fetch is simply left running. The turn's bubbles (`nodes`) keep filling off-screen and `showConversation()` re-attaches them on return in place of the server's stored pair (user message + empty assistant placeholder). Shared UI is touched only by the stream of the conversation on screen: `syncStreamUi()` points Send / Stop / the elapsed timer at the current conversation (called from `updateInputLock()` and at stream start/end), and scrolling, the context bar, the Enter-to-approve shortcut and the end-of-turn re-render are guarded by `visible()`. Stop aborts the current conversation's stream only; deleting a conversation aborts its stream. Running conversations show a pulsing dot in the sidebar. `scheduleRender()` throttles per container (`_renderState` WeakMap). `settleConversation()` re-renders from the server after a turn and keeps the live bubbles while the server still holds the empty placeholder (a stopped turn is stored a moment after the connection closes). Limit: a page reload still closes the connections and stops every running turn. Before 2026-11-10 a single `state.abortController` meant switching aborted the turn and a second stream's start or end reset the first one's controls and wiped its bubble.

**Stopped turns keep their work**: on abort the chat loop stores `[Stopped before an answer was written. …]` with the turn's `reasoning` and `toolUses` (the placeholder used to stay `''`, losing them and replaying an empty assistant turn in later history); the pipeline records the task that was running as `{ text, error: 'Stopped before this task finished.' }` after the completed ones.

### Troubleshoot (any answer, applet diagnostics + `conversation_read`)
Tagline (use this wording in docs and release notes): **"Revise an answer against its own evidence instead of rerunning it."** In one line: with `conversation_read` the model reads its own earlier output back (tool results, applet code, reasoning) and corrects it, instead of the original prompt being rerun.

The model cannot see its own earlier applets: the history rebuild replaces each with a one-line placeholder (see **History placeholder** below), tool rounds are not replayed, and reasoning only travels with Retain. Asked to fix a broken applet it used to rewrite from memory of the request. Three pieces close that gap:
- **`conversation_read`** (`plugin-core.js`, always on; logic in `src/services/conversationRead.js`, pure, tested in `test/conversationRead.test.js`): returns one slice of a stored assistant message — applet source (`APPLET_RE`/`appletBody()` from `services/applets.js`; several applets over 40K chars total are listed without source until one is requested by index), tool results (chat `toolUses` or a pipeline run's per-step ones), or reasoning. The empty placeholder of the turn in flight is never picked. A core `routing` line tells the model to call it before fixing something the user reports as broken.
- **Applet diagnostics** (`APPLET_DIAG_SCRIPT` in app.js): injected first in every applet iframe's `<head>`; posts uncaught errors, unhandled rejections, `console.error`, failed resource loads and non-OK `fetch` responses to the page as `{type:'applet-diag', kind, message}` (20 per applet, 300 chars each). The page keeps them per iframe in `_appletDiag` (WeakMap); they are regathered whenever the applet is re-rendered.
- **Troubleshoot button** (next to Save as Template): `troubleshootApplet(iframe)` fills the prompt with "Problem: <whatever was already typed>", a browser report headed "facts, not necessarily defects" (the diagnostics, rendered height, visible text length and first 120 chars, canvas count), a paragraph on how applets are hosted (the iframe grows to its content and the chat scrolls; never a fixed page height or inner scroll region), and the exact `conversation_read {"what":"applet","message":N[,"applet":i]}` call with "fix only the problem described; if none is described, ask". An empty problem line gets a selected `<describe what is wrong>` placeholder. Nothing is sent until the user submits. 2026-11-10: sent with the problem blank and "6338px tall (chat area is 652px)" in the report, the model took the height for the defect and rebuilt a working dashboard as a fixed 620px box.
- **The host never clips an applet**: the `resize` message handler sizes the iframe to `max(posted height, body.scrollHeight + 2)`. The style reset forces html/body to `height:auto; overflow-y:hidden`, so an applet posting less than it renders (that 620px "fix": content still 6,338px) used to show its first 620px with no scrollbar.

Measured 2026-11-10 on an applet stuck on "Loading…": the report carried `fetch: 404 /files/…`, the model called `conversation_read` (627 chars back) and answered with a corrected applet.

- **Troubleshoot on any answer** (2026-11-10; user guide in `docs/TROUBLESHOOT.md`): `appendMessage()` adds a red "Troubleshoot" at the bottom right of every stored assistant bubble (hover-revealed; always visible when `turnFailed()` — `[Error:`, `[Stopped`, "⚠ Answer cut off", a pipeline task with `error`). `troubleshootMessage(wrapper, bubble, turn)` fills the prompt via `src/public/js/troubleshoot.js` (plain script loaded before app.js, `window.Troubleshoot`, tested in `test/troubleshoot.test.js` through a vm context): "Troubleshoot your earlier answer (message N)", "Problem: <typed text or a selected `<what to check or correct>` placeholder>", "Part in question" (text selected inside that bubble, 400 chars; the button's `mousedown` is cancelled so the selection survives the click), a **turn report** headed "facts, not necessarily defects", the exact `conversation_read {"what":"tools","message":N}` call (plus the `reasoning` call when reasoning is stored; an applet-only turn gets the `applet` call; a turn with no tools says so), and a guidance paragraph ("correct only what is described… if the answer was right, say so… if nothing is described, ask"). A saved prompt titled **Troubleshoot** (Prompts menu, case-insensitive) replaces that guidance paragraph only. Nothing is sent until the user submits; the correction is a new answer, the stored one is never edited. `turnReport(turn)` is computed in the browser from the message's stored `toolUses` / `taskRun` / `reasoning`: tool counts by name in call order, each result with `error` / `fallback` / `loginWall` / `_truncated` / non-zero `exitCode` as `#n name → …` (first 10), results over 3,000 chars with their index, failed/stopped/cut-off turns, pipeline task errors and clipped hand-offs, answer length and applet count. `#n` follows `toolUsesOf()` order (chat tool uses, then each task, then its subtasks), so it is the `tool` index of `conversation_read`. **Not in the report**: round count, calls dropped by the parallel cap, wind-downs — those live only in the route log.
- **Wrong `message` index → nearest answer, not an error** (2026-11-10): asked without the button, the model has no message numbers and tried 2 (a user message) and 3 (no applet) before 5, a round each. `readConversationPart()` now returns the nearest answer that has the requested part (searching back from the asked position, then forward) with `askedFor` and a `redirected` sentence naming why and listing the answers that have it. An error remains only when no answer in the conversation has it. The tool description tells the model to omit `message` unless it was given one.
- **History placeholder** (`appletPlaceholder(type)` in `src/services/applets.js`): an earlier applet reaches the model as `[An applet (TYPE) was displayed here; its code is not kept in this history. Never write this line yourself — …]`. Until 2026-11-10 it was `[Applet: TYPE visualization]`; in a conversation with three earlier applets the model answered a request for a fourth with that exact line and a description of a chart it had not written. The line must never contain an applet tag (echoed, it would parse as an empty applet). `echoedAppletPlaceholder(content)` is true when a final answer carries either form (the old one only on a line of its own with a real type) and no real `<applet type=` block; the chat loop then pushes `APPLET_PLACEHOLDER_REPAIR` and retries **once per turn** (`placeholderRepaired`, route log `repair`/`applet-placeholder`). Chat loop only — pipeline steps have no applet history. Tests: `test/applets.test.js`.
- **`conversation_read` is not evidence**: in `troubleshoot.js` it keeps its number (numbering must match the tool) but is never flagged, listed as a long result or counted as a reason to read tool results back; a turn whose only call was `conversation_read` reports "no tools ran in that turn besides conversation_read". Whenever the answer holds an applet the prompt leads with the `applet` call, alone or ahead of the `tools` call.
- **`conversation_read` `tool` index**: `{"what":"tools","tool":n}` returns one stored result in full (`MAX_ONE_TOOL_RESULT_CHARS` 20,000); the list view numbers each entry (`tool`) and adds a note when it cut a result or showed only the newest 12.

### Print (answers, applets, markdown files)
`src/public/js/print.js` (plain script loaded before app.js, `window.Printer`, tested in `test/print.test.js` through a vm context) + `src/public/print.html`. Printing is the page's job, not the model's. 2026-11-26: asked "please print this", the model wrote an applet with a `window.print()` button — blocked without an error inside the sandboxed iframe — then a `window.open()` version, also blocked, then saved an `.md` file the user had no way to print: three turns, nothing on paper.
- **Print on every answer** (`appendMessage()`, left of Troubleshoot, hover-revealed, only when `hasPrintableText(text)`): `Printer.printMarkdown(text)` renders the stored markdown **again** with marked + DOMPurify into a black-on-white document (`documentHtml()`, `Printer.CSS`: 14mm page margin, bordered tables with the header row repeated on each page, rows / pictures / code blocks not split) inside a hidden zero-size iframe of the page (`printDocument()`: waits up to 4 s for pictures, then `contentWindow.print()`; removed on `afterprint`). No popup, and nothing of the chat styling, tool details or buttons is printed. The document title (the PDF file name browsers offer) is the first heading (`titleOf()`). Applet blocks are replaced by a one-line note (`printableMarkdown()`); mermaid diagrams print as their source.
- **Print under every applet** (after Full screen): `iframe.contentWindow.print()` on the live applet — its current state, own colors kept (`print-color-adjust: exact` in the iframe reset). Applet iframes now carry `allow-modals` in their sandbox, which is what lets `print()` run there; it also lets a print button the model writes work, and lets an applet call `alert()` / `confirm()`.
- **Markdown file printer**: `/print.html?file=NAME` renders a file of the project directory (fetched from `/files/NAME`) as the same document with a Print button; `&print=1` opens the dialog at once; the page also takes a local file ("Open a file…") or pasted text. A chat link to `/print.html…` opens in a new tab (capture-phase click handler in app.js) so following it does not replace the app.
- **Prompt**: a `## Printing` section after File Access tells the model to point at the Print button instead of rebuilding an answer, and to give the `/print.html?file=…&print=1` link when it saves a markdown file. It changes the system prompt for every chat (KV prefix re-read once).
- Verified 2026-11-26 in headless Chrome (the saved dinner guide → 2-page PDF; the answer path builds the frame with the table and a white page); the print dialog itself, in a visible browser, was not exercised by a test.

### Refine Button
Small "Refine" button on thinking/reasoning `<details>` blocks. Sends the original user prompt + reasoning trace to the LLM via `POST /api/conversations/:id/refine`. The LLM analyzes where it struggled or made assumptions and returns an improved prompt (max 3x original length). Result loaded into the input textarea for user review. Shows "Already optimal" if the prompt doesn't need improvement.

### Task Pipeline
Sequential LLM execution system for breaking complex multi-step workflows into discrete tasks with isolated context. Instead of one long prompt, each task runs independently and receives only the previous step's output.

**Two levels — structure declares intent:**

| Level | Syntax | Meaning | Context behavior |
|---|---|---|---|
| Top-level | `- task` | Dependent sequential step | Receives previous step's output (chaining) |
| Indented | `  - subtask` | Independent work under a group | Receives only the parent's incoming context (isolation) |

Indentation = independence, flat = chaining. No configuration needed.

**Flat tasks (chained):** Each step sees only the immediately preceding output. `Task 2` gets `Task 1`'s result. Context stays small.

**Nested tasks (isolated + merged):** Parent is a label (not executed). Subtasks execute sequentially with full isolation from siblings — all receive the same incoming context. After all complete, results are merged with section headers and passed downstream.

**Step context — three components:** Each step receives up to three pieces of context assembled into its user message, separated from the task prompt by `---`:

| Component | Flat task | Subtask | Scope |
|---|---|---|---|
| Task prompt (`taskText`) | The task's own text | The subtask's own text | Current step |
| Parent prompt (`parentText`) | — | Group label text (e.g. constraints, instructions) | Subtask group |
| Previous output (`prev.result`) | Immediately preceding task's output | Previous top-level task's output (same for all siblings) | Sequential, one step back |
| Previous files (`prev.files`) | Files saved by preceding task | Files from previous top-level task (same for all siblings) | Sequential, one step back |

Example pipeline: Task 1 → Task 2 → Task 3 (subtasks A, B) → Task 4

| Step | Task prompt | Parent prompt | prev.result | prev.files |
|---|---|---|---|---|
| Task 1 | "fetch AMD data" | — | *(none)* | *(none)* |
| Task 2 | "analyze the data" | — | Task 1 output | Task 1 files |
| Task 3 (group) | "visualize results" | — | *(not executed)* | — |
|   Subtask A | "chart prices" | "visualize results" | Task 2 output | Task 2 files |
|   Subtask B | "chart volume" | "visualize results" | Task 2 output | Task 2 files |
| Task 4 | "write summary" | — | merged A+B output | A+B files |

Key isolation rules:
- Subtasks never see sibling output or sibling files
- Files follow the same sequential scope as prev.result (not global/cumulative)
- Parent text is only injected for subtasks — flat tasks have their own text as the prompt
- The LLM never sees the full task list

Each step also gets a pipeline-aware system prompt addition (step number, "complete ONLY the current task" rules). Previous output framed as user message with "Previous Step Output" header (max 32K chars).

**Hand-off truncation:** `truncatePrevResult()` (`src/services/pipelineContext.js`, pure, tested in
`test/pipelineContext.test.js`) clips the previous output to `MAX_PREV_RESULT_CHARS`. For a subtask
group the merged string (`## <subtask>` headers) is clipped as a whole, so the cut lands inside one
sibling and drops every later one. When it fires: the step logs a `[task-processor]` warning, streams
`{context_truncated: { from, cap, cut, dropped, notice }}` (rendered as a persistent amber line in the
step, live and on re-render from the stored `taskRun` entry's `contextTruncated`), and the model's
previous-output block opens with a `> ⚠` notice naming the cut and dropped sections and asking it to say
which are missing. 2026-11-03: 13 fetched outlets merged to 60K chars, the dashboard step saw 7½ and
presented 8 as the whole set — the old tail-only `[...truncated]` marker went unmentioned.

**Execution engine:** Each task/subtask runs through the same tool loop as regular chat (up to 20 tool rounds, repeat detection, parallel tool cap, context budget, confirmation flow, full SSE streaming).

**Empty step = pipeline halt:** A step that produces no output (context exhausted, or content stripped as a bare tool call) returns a step error instead of an empty result — the run stops with `{task_error}` naming the token counts and any files the dead step saved. A step's output is the next step's only context, so passing an empty one through would make every downstream step invent from nothing. This is the one place the pipeline loop deliberately diverges from the chat loop, which only reports and ends the turn.

**File exchange between steps:** Large tool results (option chains, etc.) auto-save to CSV files. Filenames passed to the next step via "Available Data Files" section in the user message (scoping described in table above).

**Review mode:** Review checkbox appears in input area when list mode is active. When enabled, pipeline pauses after each completed task (except last) with Continue/Retry buttons. Continue accepts output and proceeds. Retry discards output, restores context to pre-task state, and re-runs (fresh LLM call, may produce different output due to temperature). Backend emits `{task_review}` SSE event and pauses on a promise; frontend POSTs to `/api/conversations/:id/task-review` with `{action: "continue"|"retry"}` to unblock.

**Input — bullet list editing:** Activated by clicking bullet-list button or pasting a multi-line bullet list (auto-detected). Keyboard: Enter (new bullet), Tab (indent to subtask, max 1 level), Shift+Tab (outdent), Backspace on empty (outdent then remove), Ctrl+Enter (submit). In list mode: Save Prompt saves to Tasks menu (not Prompts); Save Session and Save Compact disabled.

**Storage:** Task runs stored as a single assistant message with `text` (backward-compatible markdown) and `taskRun` array (structured metadata with per-step results, tool uses, and reasoning). On re-render, `taskRun` drives structured display with per-step reasoning blocks, tool use details, and formatted content.

**SSE events:** `{task_start}` → `{subtask_start}` → `{context_truncated}` (if the hand-off was clipped) → (streaming events) → `{subtask_complete}` → `{task_complete}` → `{task_review}` (if enabled) → `{task_error}` (on failure, pipeline stops) → `[DONE]`

**Task list persistence:** Saved task lists stored in `data/tasks.json` via `src/services/tasks.js`. CRUD + reorder via `/api/tasks` routes. Tasks menu in top bar dropdown (alongside Prompts, Sessions, Templates) with same drag/edit/delete UI pattern.

### Taskmaster
Checkbox labeled "Taskmaster" (violet accent) in the input area. When enabled, user prompts are auto-decomposed into task pipeline lists before execution.

**Flow:** User types prompt → Submit → backend calls `POST /:id/decompose` (non-streaming LLM call, 30s timeout, 1024 max tokens, temperature 0.3) → LLM returns bullet list → frontend loads into textarea in list mode for user review/edit → user submits with Ctrl+Enter → runs through existing task pipeline.

**Single-task safeguard:** If the LLM returns ≤1 top-level task (simple request), the prompt is sent as a normal message — no pipeline overhead. Backend returns `{ tasks, single: true }`.

**Decomposition prompt:** `TASKMASTER_PROMPT` constant in `src/tools/index.js` (exported through barrel). Instructs LLM to output exact bullet list format the pipeline accepts. Includes:
- Flat vs nested rules: flat (top-level) = chained sequential steps; nested (indented) = independent work that merges
- Max 6 top-level tasks, max 5 subtasks per group
- "When NOT to split" rules (simple questions, single lookups, conversational)
- Context-isolation awareness: each task must be self-contained since it won't see the original request
- 5 few-shot examples covering flat, nested, single-task, and mixed patterns
- Tool-aware hints (knows available tools to split correctly)
- Anti-patterns: no meta-tasks ("understand", "plan", "summarize"), no request repetition

**Backend:** `POST /api/conversations/:id/decompose` in `src/routes/conversations.js`. Uses `clientFor().complete()` (same pattern as refine/title generation). Strips `<think>` blocks and code fences. Validates output contains bullets, falls back to single-task if not.

**Frontend:** `state.taskmasterEnabled` persisted to localStorage (default: off). Send button shows `⟳` during decomposition. On error, falls back to normal send. Images bypass taskmaster (sent as normal message).

**Toggle:** State in `state.taskmasterEnabled`, persisted to localStorage (default: off). Checkbox in input area after Precision.

### Think Toggle
Checkbox labeled "Think" next to Autorun. Controls visibility of reasoning/thinking blocks, tool content ("Working..."), tool status messages, and tool use details ("Used web_search", etc.) during streaming.

**Toggle**: State in `state.thinkEnabled`, persisted to localStorage (default: on). When off, only final response content is shown — all intermediate processing UI is suppressed.

**Session init behavior**: Think is temporarily disabled during session init prompts (auto-submitted when clicking a colored New Chat button), then restored to its previous state after the response completes.

### Retain Toggle
Checkbox labeled "Retain" next to Think. Think shows the model's reasoning; Retain sends it back. When on,
every assistant message handed to llama-server carries `reasoning_content`, which the Qwen chat template
renders as that message's `<think>` block. Default **off** — retained reasoning makes every prompt larger.

**Toggle**: State in `state.retainEnabled`, persisted to localStorage (default: off). Sent as
`retain: true|false` in both the message POST body and the task-pipeline POST body.

**What gets attached** (`asAssistant()` helper in `conversations.js` and `taskProcessor.js`):
- Tool-loop rounds: each round's assistant message carries **that round's own** reasoning, so the
  prompt prefix matches what the model generated and the KV cache can reuse it.
- History rebuild: each stored assistant message carries its stored `reasoning`, which is the whole
  turn's thinking concatenated across rounds (tool rounds are not replayed in history, so the final
  answer is the only message to attach it to).
- Task pipeline: reasoning stays inside a step. `prev.result` between steps is content only.
- The flag is read at send time: toggling off drops all prior reasoning from the next prompt.

**No server flag needed**: the Qwen3.8 template preserves reasoning for every assistant message when
`preserve_thinking` is undefined, and llama.cpp treats `--reasoning-preserve` as on by default. The
template reads only the `reasoning_content` field — it does not parse `<think>` tags out of `content`,
so inlining tags would produce a double think block.

**Context budget**: `countTokens()` includes `reasoning_content`, so the 80% wind-down measures
the true prompt. Nothing else changes — retained reasoning just makes the wall arrive sooner.

**KV cache**: with Retain on, each re-sent assistant turn matches what the model generated, so the
slot's cached prefix extends through the whole history and a new turn processes only the new
question (~80 tokens measured vs ~780–1,100 when the toggle flips and the history is re-read). This
depends on the system prompt being stable — see the date/time bullet under **Key Architecture Details**
— and on the slot still holding that conversation: when conversations alternate, reuse depends on the
slot layout (see **Slots, window and VRAM** under LLM Server Configuration).

**Claude backend**: `reasoning_content` is stripped in `mergeConsecutiveRoles()` before the request;
the Anthropic API rejects unknown message fields.

### Session System
Colored session types that define conversation categories. Each conversation is associated with a session color. Session prompts are saved per color and auto-submitted when creating a new chat.

**Session colors**: Defined as CSS variables in `:root` (`--btn-blue`, `--btn-cyan`, `--btn-amber`, `--btn-coral`, `--btn-sgreen`, `--btn-navy`, `--btn-lavender`, `--btn-purple`, `--btn-hotpink`, `--btn-sky`). Easy to change in one place.

**Session buttons**: 7 primary colored `+` buttons always visible in the top bar, plus 3 extra (purple, hot pink, sky) behind a `›`/`‹` expand/collapse chevron (state persisted to localStorage). Clicking creates a new conversation, assigns the color, and auto-loads/submits the matching session prompt (if saved).

**Session persistence**:
- `state.sessionColors` (localStorage `sessionColors`): `Map<convId, sessionType>` — per-conversation color assignment
- `state.currentConversationId` (localStorage `activeConversationId`): persists active conversation across refresh
- `data/sessions.json`: server-side session prompt storage (one per color, upserted)

**Session prompt behavior**:
- Auto-submitted with `hideUserMessage: true` — user message bubble hidden from chat
- Auto-title skipped for hidden session prompts (`hidden` flag in POST body)
- Title only set from first visible user message
- Variable substitution (`{$date}`, `{$time}`, `{$location}`, custom vars) supported via same modal as prompts
- Think toggle temporarily disabled during session init

**Input locking**: Input textarea and Send button disabled when no session is active (`!currentConversationId || !sessionType`). Placeholder shows "Select or create a session to start…". Menu items (Sessions, Prompts, Templates) also blocked without active session — clicking shows red "Create a session first" flash message inline with empty state text.

**Save Session button**: Saves input text as the session prompt for the current color. Upserts — same color overwrites existing (with overwrite confirmation dialog if a prompt already exists for the color). LLM generates title (defensive prompt with triple-backtick wrapping to prevent instruction following). Same overwrite confirmation applies to Save Compact button.

**Sessions menu**: Dropdown in top bar menu (Prompts, Sessions, Templates). Lists saved session prompts with titles colored by session color. Click to load text into input (with variable substitution). Drag grip handle (⠿) to reorder. Pencil (✎) button for inline title editing. Delete with hover ✕ button.

**Session button tooltips**: Colored `+` buttons show instant CSS tooltips on hover with the saved session prompt title (via `data-tip` attribute, no native title delay).

### Draggable Menus & Inline Editing
All three dropdown menus (Prompts, Sessions, Templates) share the same UI pattern:
- **Drag grip handle** (⠿): mousedown on grip enables `draggable`, drop reorders and persists via PUT `/reorder` endpoint
- **Inline title editing** (✎): `startTitleEdit()` makes title span `contentEditable`, Enter saves via PATCH, Escape cancels, blur saves
- **Click**: loads prompt/session text into input (with variable substitution) or inserts template tag
- **Delete** (✕): hover-visible delete button
- Items are NOT `draggable` by default — only grip handle enables it, preventing accidental drag on click
- Dropdowns expand up to `max-h-[80vh]` before scrolling

### Location Macro
- `LOCATION` env var exposed via `GET /api/config` endpoint
- Frontend fetches on init, stores in `state.location`
- `{$location}` builtin macro auto-expands like `{$date}` — no modal prompt
- Location also injected into LLM system prompt ("User Location" section) for weather/travel queries

### Source Code Development Tools
Full coding assistance suite scoped to `SOURCE_DIR`. All path-based tools enforce escape protection (resolved paths must start with `sourceRoot`). System prompt includes "Self-Awareness" section when `SOURCE_DIR` is configured.

**Tools:**
- `source_project`: switch all source tools to a different project directory at runtime. Always requires confirmation (never skipped by autorun). Actions: `switch` (with path + `~` expansion), `reset` (back to .env), `status`. Original dir saved at startup for reset.
- `source_read`: three actions — `tree` (list files, excludes node_modules/.git/data/logs), `read` (file by path, 15K char limit), `grep` (regex search, 50 match limit). No confirmation needed.
- `source_write`: create or overwrite files. Auto-creates parent dirs. Generates diff preview (new vs old content) shown in both confirmation and tool result.
- `source_edit`: targeted string replacement. Uniqueness enforced (error with match locations if >1). Whitespace fallback for indentation mismatches. Per-file mutex for concurrent safety. Diff preview in confirmation and result.
- `source_delete`: remove files (directories blocked). Shows file size in confirmation. Diff preview in result.
- `source_git`: git command runner with safety tiers — safe (status/diff/log/show/blame: no confirm), local writes (add/commit/branch/checkout/stash/merge/tag: confirm/autorun), remote (push/pull/fetch: always confirm), blocked (reset --hard, push --force, clean -f, rebase).
- `source_run` tool: run any shell command in source project dir (e.g. `python3 script.py`, `npm run build`), confirmation/autorun, 120s timeout
- `source_test`: runs `SOURCE_TEST` env var command in source dir. No parameters, no confirmation needed, 120s timeout. Language-agnostic (npm test, pytest, cargo test, etc.).

**Diff preview system:** `source_write`, `source_edit`, and `source_delete` include `_diff` field in results. Frontend renders color-coded diff blocks (green=added, red=removed, cyan=hunk headers). `_diff` stripped from LLM context to save tokens. Diffs shown in both confirmation prompt and tool_use display (visible even with autorun).

### Llama Dashboard
A chip icon in the top bar's status row (`#llama-toggle`, right after the tool-usage icon, which is always shown and starts at 0) opens a full-area panel: `src/public/js/llama-dashboard.js` (plain script, inline styles — no Tailwind rebuild) over `GET /api/llama/dashboard` (`src/services/llamaDashboard.js`). Not a plugin: nothing to toggle, works with every plugin off. Nothing needs a change to how llama-server is started, and **nothing is ever pulled, built or restarted from here**.
- **Server / Model**: `/props` + `/v1/models` (build `b<n>-<sha>`, model, quant, params, window vs trained window, slots) and the cached `/slots` (busy, tokens held, sampling actually in force, speculative types).
- **Process** (server on this machine only): the `llama-server` in `/proc` whose `--port` matches `LLAMA_URL` → pid, `exe`, uptime and RSS (`ps`), and the launch command as running (`flagsFromArgv()`; Copy button).
- **GPU**: `nvidia-smi` (VRAM bar split llama-server / other, temperature, power, load, driver); cached 2 s. **AMD** (2026-12-06) when `nvidia-smi` gives nothing: `collectAmdGpu()` reads every `/sys/class/drm/card*` with vendor `0x1002` — `mem_info_vram_used/total`, `gpu_busy_percent`, hwmon `temp*_input` + labels, `power1_average` (or `power1_input`) — no tool on the poll (sysfs ~2 ms vs `amd-smi` 170 ms, works without ROCm, e.g. a Vulkan build). llama-server's share comes from the kernel's per-client accounting in `/proc/<pid>/fdinfo/*` (`drm-resident-vram`, legacy `drm-memory-vram`, else `drm-total-vram`; matched to the card by `drm-pdev`, one count per `drm-client-id`), so the bar stays split and each card carries its own `llamaMiB`. The card's name comes from `amd-smi static --asic --bus --json` once per app run (sysfs has none; fallback "AMD GPU"); driver = `amdgpu · Linux <kernel> · ROCm <version>` from the ROCm whose `libamdhip64` llama-server loaded (`/proc/<pid>/maps`), else `/opt/rocm`. `tempC` is the **edge** sensor, which the 85 °C alert compares; the junction (hottest spot, normally far hotter under load) is shown beside it as `junctionC`, never alerted on. The reading carries `vendor` (`nvidia` | `amd`); pure parsers `amdGpuFromSysfs()`, `parseDrmFdinfo()`, `amdNamesFromSmi()` are tested from this machine's files in `test/llamaDashboardAmd.test.js` (RX 9060 XT, gfx1200, ROCm 7.2.4). A reading says the card exists, not that llama-server uses it — the llama-server share is the figure that tells.
- **Stability**: `NVRM: Xid` lines from `journalctl -t kernel` for 90 days (not `-k`, which is the current boot only), newest first with a short meaning (`XID_MEANING`).
- **Speed**: `recordTimings(timings)` is called where both tool loops and the llama client's `complete()` read a completion's `timings`; `speedOf()` keeps generation tok/s, prompt tok/s, processed vs cached prompt tokens and MTP `draft_n` / `draft_n_accepted` (null for the Claude backend's `usage`). In memory, last 500 answers, since the app started. `summarizeSpeed()` gives medians (answers under 20 generated tokens are left out of the rate), cache share, draft acceptance and a sparkline series. The same object is `usage.speed` and the route log's `ctx.speed`. If llama-server runs with `--metrics`, `/metrics` adds server-lifetime totals and draft acceptance by position (`parsePrometheus()`); without it the card says so.
- **Speed next to the Context bar**: the `usage` SSE event carries that `speed` object (chat: the turn's last round; pipeline: the last step's — `addUsage()` copies, never sums it), and `updateSpeedLabel()` in app.js shows `104 tok/s` in `#speed-label` after the elapsed timer, with the prompt read / cached and draft-acceptance figures as tooltip. The timer and the speed figure are **always on screen** at their natural width, 8px apart (`0s` / `0 tok/s` until the conversation has a finished turn; `… tok/s` while one runs), so nothing appears or disappears in the top bar; the group (Context bar, figures, timer, speed, Slots) is right-aligned in the top bar, so Slots hugs the right edge and the changing numbers grow to the left into the free space after the menus. `turnStats` (app.js, `Map<convId, { elapsed, speed }>`, page lifetime) keeps each conversation's last turn: `noteTurnSpeed()` on the usage event, `endTurnStats()` when the stream ends, and `syncStreamUi()` → `showTurnStats()` paints the conversation on screen. A stopped turn or the Claude backend reads `0 tok/s` with a tooltip saying why.
- **Updates**: checkout = `LLAMA_CPP_DIR` or the nearest `.git` above the binary; `collectUpdates()` asks GitHub (unauthenticated, 4 requests, cached 6 h, "Check now" forces at most once a minute) for `compare/<head>...<default branch>` → commits behind, the newest 100 subjects filtered by `isRelevantCommit()` (server, CUDA, speculative/MTP, KV, chat handling; other backends, UI, docs dropped), and the latest release. **Compared by commit, not by tag**: releases moved from `b<n>` tags to `v1.0.0` on 2026-11-13.
- **Alerts** (`buildAlerts()`): server down, an Xid in the last 48 h, VRAM over 97%, GPU ≥ 85 °C → banner in the panel and an amber dot on the chip icon (polled once a minute while closed); "N commits behind" is info only.
- **A card with nothing to show is left out, not explained** (decided 2026-11-21). Machine readings are **Linux-only**: `getDashboard()` probes `nvidia-smi`, the amdgpu sysfs files, the journal and `/proc` only when `LLAMA_URL` is local (`isLocalHost()`) and `process.platform === 'linux'` — on macOS and Windows nothing is probed, not even `nvidia-smi`. The response carries `local` and `platform`. Panel rules: no GPU reading → no GPU card; no NVIDIA reading → no Stability card and no Xid alert (`shownXid`: Xid is an NVIDIA-on-Linux log line, and "no Xid events" on an AMD card would read as a clean bill of health); no visible process → no Launch command card; no checkout → no Updates card (`LLAMA_CPP_DIR` names one on any system; a stopped server keeps Updates if the binary was seen earlier in this app run, `lastExe`). So off Linux, or with the server on another host, the panel is Server, Model and Speed, and `footnote()` adds one line under the grid saying what the full panel needs. A stopped local server keeps GPU and Stability and shows the error banner. Simulated with a canned llama-server on `127.0.0.2`, an empty `PATH`, a dead address, a malformed URL and `process.platform` set to `darwin` / `win32`; not run on a real Mac or Windows machine.
- Tests: `test/llamaDashboard.test.js` (pure parsers and summaries).

### Elapsed Timer
- Live timer in top bar next to context label, starts on `sendMessage()`, stops in `finally` block
- Updates every second: `0s`, `1s`, ... `1m 23s`
- Stays visible with final time after response completes

**Frontend rendering** (app.js):
- `extractApplets(text)` — regex-extracts `<applet>` blocks (single or double quotes on `type` attr) BEFORE DOMPurify (which strips deprecated `<applet>` tags), replaces with `<div data-applet="N">` placeholders that survive marked.parse + DOMPurify
- `createAppletIframe(applet)` — builds sandboxed iframe (`sandbox="allow-scripts allow-same-origin"`), auto-injects Chart.js for `type="chartjs"`, auto-injects resize script (ResizeObserver + image load listeners + MutationObserver), validates content (`type="html"` always valid; others must contain `<script>`/`<svg>`/`<canvas>`), enforces 50KB cap, falls back to collapsible code block
- `renderFormattedContent()` — calls extractApplets first, runs cleaned text through marked+DOMPurify, then replaces placeholders with iframes
- Global `message` listener for iframe resize (100-20000px height cap, scroll fallback when exceeded). Height guards on both sides (iframe skips postMessage, parent skips style update) to prevent feedback loops
- Streaming safety: partial renders (`scheduleRender` → `renderFormattedContent(…, { partial: true })`) only match fully closed applets, so a half-streamed block renders as text. The **final** render uses the tolerant `APPLET_RE` (`(?:<\/applet>|$)`), which also accepts a block whose closing tag is missing or cut short at the very end of the text, and strips the leftover `</applet` prefix. 2026-10-31: a 19K dashboard ended in `</applet` because the model sampled end-of-sequence instead of the final `>`; the strict regex matched nothing and the HTML rendered as sanitized markdown. `src/services/applets.js` is the server-side definition (`APPLET_RE`, `appletBody()`, `replaceApplets()`), used by the history filter and the Obsidian exporter; app.js carries a copy.

- **Fit to the chat area** (`src/public/js/applet-fit.js`, plain script loaded before app.js; `window.AppletFit`): `createAppletIframe()` computes `capFor(#response-area.clientHeight)` — 80% of the visible chat area, clamped 240–1200px, 600 when unknown — and injects `svg,img{max-height:<cap>px}` into the iframe's style reset (SVGs with a viewBox letterbox, images keep their ratio). Applets that load `/lib/chart.min.js` also get `chartScriptFor(cap)`: a global Chart.js plugin (`lumispecFit`) whose `beforeInit` — which fires before the chart's first resize — predicts the height responsive mode is about to produce (container width ÷ `chart.aspectRatio`) and, only when it exceeds the cap, wraps the canvas in a `position:relative` box of the cap height and sets `maintainAspectRatio: false`. Charts that fit, and charts with `maintainAspectRatio: false` or `responsive: false`, are untouched; if Chart.js is not loaded yet, a setter on `window.Chart` registers the plugin when the UMD bundle assigns the global. 2026-11-10: "Draw SPY chart" wrote `<canvas height="340">` with `responsive: true`; Chart.js keeps `maintainAspectRatio: true` and read the canvas's own 300×340 as the ratio, so on a 1,556px bubble the chart rendered 1,763px tall in a 625px chat area. The chartjs prompt section now shows the wrapper + `maintainAspectRatio: false` pattern and forbids width/height attributes on the canvas. Tests: `test/appletFit.test.js` (the real script in a vm context over a linkedom document)

- **Full screen** (button after Troubleshoot under every applet; `openAppletFullscreen(applet)` in app.js): builds a **second copy** with `createAppletIframe(applet, { full: true })` — fit cap from the screen (92% of `screen.height`) instead of the chat area, `overflow-y:auto` inside the frame, 16px body padding, class `applet-iframe-full` so the resize listener leaves it at 100% height, no button row — inside a fixed `#applet-fullscreen` overlay, then calls `overlay.requestFullscreen()`. If the browser refuses, the overlay still covers the page. The chat copy is untouched; the full-screen copy starts over and re-fetches its data. Esc (document and, for the fallback, a key listener inside the frame), the ✕, or leaving fullscreen (`fullscreenchange`) closes it. `fitAppletToScreen(frame)` runs after load (150 ms and 900 ms) and on entering fullscreen: when everything the applet draws is under 90% of the screen's width and shorter than the screen it sets `zoom` on the body (≤ 4×, `vw / (w + 34)` vs `vh / (h + 34)` for the padding, backing off 12% up to six times while the re-wrapped content overflows) and centres it with padding-top; content that spans the width (responsive charts, dashboards) keeps its size and scrolls. 2026-11-21: a 510px digital watch at zoom 3.01 re-wrapped its digits and overflowed; 2.83 after the padding term and the back-off loop.

**Context management** (conversations.js): Assistant messages in history have `<applet>...</applet>` blocks replaced with the `appletPlaceholder(type)` line before sending to LLM (via `replaceApplets()` from `src/services/applets.js`, tolerant of a missing closer at the end of the text), preserving stored content for frontend re-rendering.

**Chart.js**: Served as static file from `src/public/lib/chart.min.js` at `/lib/chart.min.js` — no CDN dependency.

**Security**: `sandbox="allow-scripts allow-same-origin"` allows JS execution and fetch to same-origin `/files/` endpoints. postMessage resize is the parent communication channel. **This is not isolation**: with both flags on a `srcdoc` iframe the applet has the app's origin — it can call every `/api` route (confirm a pending command, `/api/file?path=`), reach `window.parent.document` and remove its own sandbox attribute. The README says so since 2026-11-14; the fix (drop `allow-same-origin`, CORS on `/files/`, `/lib/`, `/api/files` only) is the open item in `TODO.md`.

### Template Sanitizer & LLM Review
**Sanitizer** (`sanitizeTemplate()` in `src/services/templateReview.js`): Runs on POST and PATCH and on every LLM answer. Fixes Python-in-JS (None→null, True→true inside `<script>` blocks only), CDN→local Chart.js, stray semicolons. Deterministic, no LLM.

**LLM review on save** (`reviewTemplateHtml()` in `src/services/templateReview.js`, wired in `src/routes/templates.js`): every "Save as Template" saves the raw (sanitized) HTML first, answers immediately with `review.status: 'pending'`, and then reviews the template in the background with the active LLM backend; the Save button shows "Saved ✓ · reviewing…" and polls `GET /api/templates/:id` (2 s, up to 10 min) until the status settles. Added 2026-11-06 after the AMD intraday applet was saved with `const DATA = __DATA__;` (the data never injected), the date baked into the `<h2>`, no error path and no resize message, and needed a manual chat session with the source tools to rewrite. Flow:
1. **Audit** (`auditTemplate()`, deterministic): unresolved placeholders (`__DATA__`, `{{rows}}`, "insert data here"), hardcoded datasets with no `/files/` fetch (outermost array literals with ≥ 6 numbers after stripping strings and call arguments such as `rgba(…)`), `fetch()` with no catch, static (no data loading and nothing time-driven — `new Date()`, `setInterval`, `requestAnimationFrame` count as dynamic; the Beautiful Watch was told it was static on 2026-11-07 and the model invented a fetch), no resize postMessage, dates / dollar values written into the markup, Python literals, CDN scripts, empty `<select>`. The findings are stored on the template (`review.issues`) and shown as tooltips.
2. **Prompt**: `REVIEW_SYSTEM_PROMPT` (the former optimizer rules plus: placeholders are the #1 defect, discover files with `/api/files?match=keyword` — lowercase, the filter is case-insensitive since 2026-11-06 — compute dates/values at render time, visible error for "no matching file") with the audit list ahead of the HTML in the user turn, `maxTokens` 8192, thinking off.
3. **Guard** (`validateReviewed()`): the answer replaces the original only if it is still HTML, has no fence or prose lead-in, no placeholder left, keeps its `<script>`, `</html>`, `new Chart(` / `<svg>`, is 40–400% of the original size, has balanced script tags and every inline `<script>` still parses (`scriptSyntaxError()`, `vm.Script` parse only — the reviewer rewrote `/(…)$/;` as `/(…)$/);` on 2026-11-07 and the broken record was copied into every later run). Otherwise the raw save stands and `review.status` is `'failed'` with `reason`; the list shows a red `!` and ⚡ retries. An LLM transport error is handled the same way — a save never fails because llama-server is down.
Measured on the AMD case: 10 s on Qwen3.8-27B, all four audit findings fixed, audit after: clean. `TEMPLATE_AUTO_REVIEW=0` in `.env` turns the automatic run off (saves get `review.status: 'skipped'`); the ⚡ button runs the same flow on demand and now also reports why an answer was rejected. One review per template id at a time (`inFlight` map); a review finishing after the template was deleted is dropped.

### File Serving
Project directory files served at `/files/` via dynamic Express middleware (follows `source_project` switches). Applets fetch data from `/files/FILENAME`. run_python writes to cwd (SOURCE_DIR) — files are automatically available at `/files/`. `/files/` is a read URL, not a filesystem write path.

### Click-to-Copy
Clicking any word in an assistant message bubble appends it to the input textarea. Uses `caretPositionFromPoint`/`caretRangeFromPoint` for precise word detection. Skips text selection and non-assistant bubbles.

## SSE Event Types
The `/api/conversations/:id/messages` endpoint streams these SSE events:
- `{reasoning}` — reasoning/thinking tokens (Qwen3 `reasoning_content`)
- `{tool_content}` — streamed content during tool rounds (user sees progress)
- `{tool_use}` — completed tool call with name and result
- `{tool_status}` — status message for slow operations (e.g. booking)
- `{confirm_command}` — command awaiting user approval (run_command/run_python)
- `{content}` — final answer content
- `{usage}` — token usage stats
- `{error}` — error message
- `[DONE]` — stream complete

## UI Layout
Full-width top bar spanning entire window width with: colored session `+` buttons (left, 7 primary + 3 collapsible extra), Plugins button, status indicator grid (2 rows: core + APIs), menus (Prompts/Sessions/Templates), Context bar + Slots (right). Below: sidebar (conversation list) + main chat area side by side. A pin button at the end of the title-filter row (`#conv-pin-filter`, `state.sidebarPin`, persisted) cycles all → pinned only → not pinned and composes with the other two; creating a chat while "pinned only" is active resets it to all so the new chat is visible. The sidebar also has two filters above the list that compose: the color chip strip (`#conv-filter`, `state.sidebarFilter`, persisted) and a title box (`#conv-search`, `state.sidebarQuery`, case-insensitive substring on `conv.title`, not persisted; Escape or ✕ clears). Both inputs live outside `#conversation-list`, which `renderSidebar()` wipes on every refresh. Title-only by design — the list API carries no message text; a content search would need a server endpoint. **Rename**: a ✎ on hover in each row, or a double-click on the title, edits it in place through `renameConversation()` → `startTitleEdit()` (Enter / blur saves, Escape cancels, empty keeps the old title) → `PATCH /api/conversations/:id`, where `normalizeTitle()` (`routes/conversations.js`, tested in `test/autoTitle.test.js`) collapses whitespace, caps at 120 chars and answers 400 for an empty title. `renderSidebar()` returns early while a title is being edited (`sidebarEditing()`, `sidebarRenderHeld`) and runs once the edit ends, so a turn finishing elsewhere cannot wipe a half-typed title. Auto-title only fires while the title is still "New conversation", so a rename is never overwritten. Plugins config opens as a full-width panel overlaying the chat area. Input area has textarea with vertical button stack (Send/Stop/Save Prompt/Save Session), list mode button, and checkboxes (Applets/Autorun/Think/Retain/Precision/Taskmaster/Review).

### Conversation Pinning
Pin button (📌) in sidebar persists conversations to disk across server restarts. Compact button (≡) on pinned conversations sends the full conversation to the LLM for summarization — messages are irreversibly replaced with a structured summary preserving outcomes, decisions, and lessons learned. Two-click confirmation (click → "Compact?" → click again). Especially useful for long coding sessions with many tool rounds. Pinned conversations saved as individual JSON files in `data/pinned/<id>.json`. On startup, all pinned files loaded into the in-memory Map. Any mutation to a pinned conversation (new message, title change, token count) auto-saves to disk. `slotId` saved as `null` (slots are ephemeral). Sidebar sorts pinned conversations first, then by `updatedAt`. Unpinning removes the file but conversation stays in memory until restart.

### Obsidian Export
`plugin-obsidian.js` + `services/obsidian.js`, design in `docs/OBSIDIAN.md`. **Manual, one-way**: the
sidebar **Save to Obsidian** button writes the conversation as a Markdown note into an Obsidian vault.
Nothing syncs by itself (pinning, messages, compacts never touch the vault), nothing in the note links
back to the app, and the exporter never deletes from the vault (a title or colour change since the
last save **renames** the note, matched by the `-<id8>.md` suffix). Off by default.

- **Vault**: `OBSIDIAN_VAULT` → vault picked on the card → Obsidian registry (`~/.config/obsidian/obsidian.json`,
  Flatpak and Snap paths too; `open` vault first, then most recent). `resolveVault()` returns `null` when none
  exists and every path short-circuits: the hook no-ops (one warning per process), the route returns 409,
  the tool returns an error. Obsidian itself is never required — with `OBSIDIAN_VAULT` any folder works.
- **Trigger**: sidebar "Save to Obsidian" button (visible while the plugin is on) → `POST /:id/obsidian`
  with `{ color }`; or the `obsidian_export` tool when the user asks. The store has no hook and no
  Obsidian import.
- **Session colour and hidden prompts**: the export request carries `color` and the store keeps it as
  `conv.session` (it was browser-only state); session-init user messages are stored with `hidden: true`.
  The exporter uses them for the colour subfolder, the `lumispec/<colour>` tag and skipping the init prompt.
- **Note shape**: `<Folder>/<colour>/<slug>-<id8>.md`, YAML properties (title, id, created/updated,
  session, pinned, model, messages, tokens, tools_used, tags), `## 🧑/🤖 <local time>` per turn,
  reasoning and tool results as folded callouts (results trimmed to 1,500 chars; `_markdown` used when
  present; `_autoSaved` files linked), pipeline runs as `### Step n` / `#### Subtask n.m`, applets cut
  out into `<base>-applet-<n>.html` sidecars, user images and `/files/<name>` data files copied into the
  vault's attachment folder (`.obsidian/app.json` → `attachmentFolderPath`, default `<Folder>/attachments/`)
  with links rewritten to `[[name]]`. Writes are atomic (`.tmp` + rename) and path-guarded to the vault.
- `renderNote()` is pure and snapshot-tested in `test/obsidian.test.js` (`npm test`).
- Tool execution `context` now carries `conversationId` in both loops (documented before, never set).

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
- `run_command` uses async `exec` (non-blocking event loop) instead of `execSync`
- Applet bubble width: `contentSpan` appended to bubble BEFORE `renderFormattedContent()` so parent traversal works for `max-w-[85%]` removal
- `HELP.md` — user-facing guide in plain language (no technical internals)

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
