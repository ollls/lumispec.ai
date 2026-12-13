# Environment variables

> Developer reference moved out of CLAUDE.md on 2026-12-13. Detail, history and measurements; CLAUDE.md keeps only the rules and pointers.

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
- `CLAUDE_PROMPT_CACHE` — `0` turns off Anthropic prompt caching on the Claude backend (default on). `withPromptCache()` (`services/models/claude.js`, applied in `ClaudeClient.body()`, so chat, pipeline, agents and `complete()` all get it) puts two breakpoints on every request: a top-level `cache_control` (the whole prompt, which the next tool-loop round begins with) and one on the system prompt (shared by every turn of a chat and every run of an agent; a new turn never shares the previous turn's last block, since tool rounds are not replayed). A cache read costs a tenth of the input price, a write 1.25x. `claudeUsage()` keeps `prompt_tokens` = the whole prompt (`input_tokens` alone is only the uncached tail) and adds `cache: { read, written }`. Measured 2026-12-11 on Sonnet 5.5 through `ClaudeClient`: three rounds of a simulated loop read 0 / 3,060 / 6,097 of 3,064 / 6,101 / 9,138 prompt tokens (the third streamed); with the top-level breakpoint alone, three questions over one 6.8K system prompt never read it. Why: a Lead run on Claude billed 137K input tokens over 10 rounds for a prompt that ended at 21K. Tests: `test/claudePromptCache.test.js`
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

- `TERMINAL` — terminal program `/api/terminal` opens in the project folder (empty = the button answers 400)
- `ROUTE_LOG` — `1` writes per-round records to `logs/routes_YYYY-MM-DD.jsonl` (see Output monitoring in TOOLS.md)
- `TEMPLATE_AUTO_REVIEW` — `0` turns off the background LLM review on template save
- `CLAUDE_API_KEY` / `CLAUDE_MODEL` — Claude backend (default model `claude-sonnet-5-5`)
- `CHROME_PATH` — Chrome/Chromium for the Puppeteer fetch tier of `plugin-web.js`
- `LLM_BACKEND` — `llama` (default) or `claude`: the backend at startup
