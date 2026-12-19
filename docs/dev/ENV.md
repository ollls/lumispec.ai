# Environment variables

> Developer reference moved out of CLAUDE.md on 2026-12-13. Detail, history and measurements; CLAUDE.md keeps only the rules and pointers.

## Environment Variables (via .env, required)
- `PORT` — server port (default: 3000)
- `HOST` — address the server listens on (default `127.0.0.1`, added 2026-12-13). Loopback only: other machines cannot connect, and requests whose `Host` is not a loopback name are refused (a website that points its own name at 127.0.0.1 — DNS rebinding — cannot read the app). `HOST=0.0.0.0` opens it to the network and turns that check off; the server prints a warning, since there is no login and anyone who reaches the port can run commands and use the keys in `.models`. In every case a request that changes something (not GET/HEAD/OPTIONS) from another site's page is refused (`Origin` / `Sec-Fetch-Site`), and the browser bridge accepts only an extension origin. Code: `src/services/localGuard.js`; tests: `test/localGuard.test.js`.
- `TOOL_CALL_FORMAT` — last resort: `auto` (default), `json`, `xml` or `channels` (channel framing with the `json` prompt). Used **only while no chat template has been read** (a server without `/props`, a GGUF without a template); a template, once read, always wins. Until 2026-12-19 it overrode the template; changed because the template is what the model was trained on, and a stale `.env` value silently broke a newly loaded model. See **Tool Call Format**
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
- `CHAT_MAX_TOOL_ROUNDS` — the chat's tool rounds in one turn (default 20, whole rounds clamped to 1–100 by `clampChatRounds()` in `services/chatLimits.js`; added 2026-12-13). Read at start, so a change needs a restart. Only the chat: agents have their own **Tool rounds**, the task pipeline its own limit. Why: in the abc run the chat ran out of its 20 rounds while fixing and testing code itself, with a fix applied but not checked. Each round costs time and context; about 40 suits coding work
- `TOOL_TIMEOUT_SEC` — seconds one `source_run` / `source_test` / `run_python` call may run before it and everything it started are ended (default 120, clamped 10–600 by `clampToolTimeout()` in `services/shellRun.js`). `config.toolTimeoutSec`; the timeout messages and the Code Execution prompt line ("longer than 2 minutes", `describeTimeout()`) read the same value, so at the default the prompt is unchanged. `source_git` keeps its own 30 s
- (Not `.env`: set by the app.) `LUMISPEC_PORT_BASE`, `LUMISPEC_PORT_COUNT` — in the environment of every command an agent run starts: the first port of a block of 100 (from 20000) that no other running agent has, for a server its tests start (2026-12-14, #18; `services/shellRun.js`). Unset outside agent runs.
- `BROWSER_SEARCH_TOKEN` — optional shared secret the Browser Search Chrome extension must send as `?token=` on `/ws/browser`
- `BROWSER_SEARCH_TIMEOUT_MS` — how long `web_search`/`web_fetch` wait for the extension before falling back (default: 25000)
- `BROWSER_SEARCH_BROWSER` — optional executable the Browser Search card's "Open chrome://extensions" button launches (default: first of google-chrome, chromium, brave-browser, microsoft-edge on PATH)
- `MAIL_USER` / `MAIL_PASSWORD` — the Mail card's account: written by the card, not by hand (address and Google app password); read from the file on each use, never from `process.env`
- `OBSIDIAN_VAULT` — optional vault path for Obsidian export; overrides the card's vault pick and the registry lookup (vault on a share, or a machine without Obsidian)

- `TERMINAL` — terminal program `/api/terminal` opens in the project folder (empty = the button answers 400)
- `ROUTE_LOG` — `1` writes per-round records to `logs/routes_YYYY-MM-DD.jsonl` (see Output monitoring in TOOLS.md)
- `TEMPLATE_AUTO_REVIEW` — `0` turns off the background LLM review on template save
- `CHROME_PATH` — Chrome/Chromium for the Puppeteer fetch tier of `plugin-web.js`

## Models (`.models`, not `.env`)

Since 2026-12-13 the models are entries in **`.models`** (JSON, app folder, mode 0600, gitignored),
edited in the Models menu or by hand (re-read when the file changes; no restart). Why: `.env` held one
model per type, so a second llama-server or Sonnet next to Opus could not be configured.
Code: `src/services/models/store.js` (file, validation, migration), `secretStore.js` (keys),
`current.js` (the app's store; `llamaServer()`, the server the slot monitor / dashboard / stop guard
watch: the llama-server in use, else the first one), `index.js` (`clientFor()`). Tests:
`test/modelStore.test.js`; other tests install models with `test/helpers/models.js`, never a file.

```json
{ "version": 1, "active": "llama",
  "models": [ { "id": "llama", "name": "llama.cpp", "kind": "llama", "url": "http://localhost:8080", "maxCompletionTokens": 24576, "maxContext": 131072, "secret": null },
              { "id": "claude", "name": "Claude", "kind": "claude", "model": "claude-sonnet-5-5", "maxTokens": 8192, "maxContext": 200000, "promptCache": true, "secret": "anthropic" } ],
  "secrets": { "anthropic": { "value": "sk-ant-…", "added": "2026-12-13", "sentTo": ["https://api.anthropic.com"] } } }
```

- **Migration**: at the first start without `.models`, `LLAMA_URL`, `LLAMA_MAX_CONTEXT`,
  `LLAMA_MAX_COMPLETION_TOKENS`, `CLAUDE_API_KEY`, `CLAUDE_MODEL`, `CLAUDE_MAX_TOKENS`,
  `CLAUDE_MAX_CONTEXT`, `CLAUDE_PROMPT_CACHE` and `LLM_BACKEND` become entries `llama` / `claude`
  (the ids agents used) and the active model; `.models` is written first, then those lines are
  removed from `.env` (checked: every other variable unchanged) and from `process.env`. Without any
  of them and without `.models`: one unsaved entry, llama-server on `http://localhost:8080`.
- **Ids** are fixed (agents name them in committed files); `name` is what menus show. A target
  `{ id }` that Models lacks is an error, never another model. `{ kind }` (the old agent values)
  resolves to the entry with that id, else the first of that type.
- **Keys**: entries name a key in `secrets`; a key is stored once and shared (Sonnet and Opus).
  Never in `process.env` (tool subprocesses inherit it), never in a listing (masked `sk-ant-…a1b2`).
  A key goes only to the destinations it was typed for (`sentTo`, origins; 2026-12-13): an entry may
  name a stored key only if it sends to one of them, and clients read it with `secrets.getFor(name,
  destination)`, checked again at send time. Why: applets share the app's origin and can call
  `/api/models`; without it, a llama entry at any address naming `anthropic` would receive the key.
  Typing the value adds the destination; an entry whose `url` changes loses its key unless typed
  again; a per-call `{ url }` override drops it too. A key pasted into the file by hand gets the
  destinations of the entries that name it. A llama entry's key goes as `Authorization: Bearer`.
  Routes: `/api/models` (`docs/dev/API.md`).
- **A file the app cannot read in full** (bad JSON, an unknown type, a bad value) is shown as far as it
  can be read and never written over: saving is refused until it is fixed by hand.
- llama fields: `url`; `maxCompletionTokens` — per-answer cap on generated tokens (reasoning + content)
  sent as `max_tokens` on every streaming completion (default 24576 — a 16K reasoning budget plus an
  8K answer; `0` disables). Without it one answer could run to the context wall: on 2026-11-07 a round
  generated ~30K tokens over 3.5 minutes before its first tool call. A round that hits the cap
  finishes with `"length"`; the client's `hitCompletionCap(usage)` tells both loops to label the cut
  "per-answer limit" instead of "context limit", naming the model's own setting (Claude's `max_tokens`
  stop arrives as `"length"` too — before 2026-12-09 a Claude answer cut there ended with no notice);
  `maxContext` — fallback window (default 131072), used only when `/slots` is unreachable or for a
  server the slot monitor does not watch; keep it at or below llama-server's `--ctx-size` — a value
  above the true window makes the tool loop skip its wind-down.
- Claude fields: `model`; `maxTokens` (default 8192); `maxContext` — the context budget (default
  200000): both tool loops wind down at 80% of it. Below the models' own window (1M on current ones)
  on purpose: it bounds what one long tool run sends, and pays for, per round; `promptCache` (default
  true) — `withPromptCache()` (`services/models/claude.js`, applied in `ClaudeClient.body()`, so chat,
  pipeline, agents and `complete()` all get it) puts two breakpoints on every request: a top-level
  `cache_control` (the whole prompt, which the next tool-loop round begins with) and one on the system
  prompt (shared by every turn of a chat and every run of an agent; a new turn never shares the previous
  turn's last block, since tool rounds are not replayed). A cache read costs a tenth of the input price,
  a write 1.25x. `claudeUsage()` keeps `prompt_tokens` = the whole prompt and adds `cache: { read, written }`.
  Measured 2026-12-11 on Sonnet 5.5: three rounds of a simulated loop read 0 / 3,060 / 6,097 of 3,064 /
  6,101 / 9,138 prompt tokens; with the top-level breakpoint alone, three questions over one 6.8K system
  prompt never read it. Why: a Lead run on Claude billed 137K input tokens over 10 rounds for a prompt
  that ended at 21K. Tests: `test/claudePromptCache.test.js`
