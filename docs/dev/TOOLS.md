# Tool system: call format, plugins, safety, context budget

> Developer reference moved out of CLAUDE.md on 2026-12-13. Detail, history and measurements; CLAUDE.md keeps only the rules and pointers.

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

**Plugin Configuration**: Every group except the always-on `core` and `execution` can be hot-loaded/unloaded at runtime via the Plugins panel in the UI. Config persisted to `data/plugins.json` (gitignored, auto-created). Always-on plugins (`core`, `execution`) are not shown in the config UI. Each plugin exports optional `label` and `description` fields for the UI. `GET /api/plugins` lists configurable groups with tool names, descriptions, and dependency relationships. `POST /api/plugins/:group/toggle` hot-loads/unloads a plugin and persists the change.

**Plugin Dependencies**: Plugins can declare cross-group dependencies via an optional `dependencies: ['groupA', 'groupB']` field. Dependencies cascade **in both directions**:
- **At startup** (`loadPlugins()`): the dependency closure of all enabled plugins is computed and missing deps are auto-enabled in `data/plugins.json` so the system always converges to a consistent state.
- **On enable** (`updatePluginConfig`): enabling a plugin transitively enables all declared deps. Response includes `cascadedOn: [...]` listing newly-enabled groups so the UI can surface them in a toast.
- **On disable** (`updatePluginConfig`): disabling a plugin transitively disables all currently-enabled plugins that depend on it. Response includes `cascadedOff: [...]` listing newly-disabled groups. The toast discloses what was disabled and tells the user to re-enable the dependent (not the dependency) if they want both restored.

**One-way companions** (2026-12-14): `alsoEnables: ['groupA']` switches those groups on when the plugin goes from off to on (with their own dependencies), reported in `cascadedOn` ("Also enabled with it"). Unlike `dependencies`, nothing cascades back: switching a companion off leaves the plugin on, and switching the plugin on again does not override that choice. Decided by `companionsToEnable()` (pure, `test/pluginCompanions.test.js`). Agents declares `alsoEnables: ['workspaces']`: agents should get a workspace by default, but work without one (in the project folder) when the user turns Workspaces off.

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
  exclusive: () => false,                         // optional sync predicate: while true only this group's tools plus `core` are listed in the system prompt and executable (Books' "Book only", Agents' "Agents only"). Only the chat's calls are withheld: a call with `context.allowedTools` (an agent's) is bounded by its own list (`withheldByExclusive()`, 2026-12-13 — before, agents lost their tools under Book only while their prompts still listed them). The first enabled group whose hook is true wins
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
| `travel` | plugin-travel.js | `hotel`, `travel`, `booking` | off by default (2026-12-15: needs a LiteAPI key in .env first) | — |
| `finance` | plugin-etrade.js | `etrade_account` | `etrade.isAuthenticated()`; off by default (2026-12-15: needs keys and a sign-in first) | — |
| `wiki` | plugin-wiki.js | `wiki_scan`, `wiki_index`, `wiki_remove` | `config.sourceDir` set | `source` |
| `browser` | plugin-browser.js | `web_search`, `web_fetch`, `browser_tabs` (via Chrome extension) | off by default; supersedes `web` | — |
| `amazon` | plugin-amazon.js | `amazon_cart` | off by default | `browser` |
| `obsidian` | plugin-obsidian.js | `obsidian_export` | off by default | — |
| `books` | plugin-books.js | `book_library`, `book_read` | off by default | — |
| `memory` | plugin-memory.js | `memory` | off by default | — |
| `mail` | plugin-mail.js | `mail` | off by default | — |
| `agents` | plugin-agents.js | `agent` | off by default | — |
| `workspaces` | plugin-workspaces.js | — (card only) | off by default | `agents` |

`isToolGroupEnabled(name)` exported for runtime checks in `conversations.js`.


## Tool-loop safety mechanisms

Safety mechanisms:
- Max tool rounds per chat turn: `CHAT_MAX_TOOL_ROUNDS` in `.env` (default 20, 1–100; 2026-12-13). Agents use their own **Tool rounds**
- Max 3 identical tool call repeats (same name+args signature), then tool is disabled. In an agent run, a write that worked resets the counts of test, run and git calls, and a cut-short run with uncommitted writes first gets commit-only rounds (docs/dev/PLUGINS.md, 2026-12-13)
- Max 4 parallel tool calls per round. `capToolCalls()` first collapses identical calls (same name + arguments), then keeps the first 4; `droppedCallsNote()` names every dropped call in that round's results message so the model can re-issue it. Added 2026-11-04 after Claude Sonnet fired 11 calls in one round and 7 vanished unannounced
- **A tool call cut off by the per-answer limit** (finish `length`: llama's `n_predict`, Claude's `max_tokens`) is not a format error. In an agent run (2026-12-13, `agentLoop.js`): routes reason `truncated-call`, the message is `truncatedCallMessage()` (`toolFormat.js`: it was too long, nothing ran, write a large file in parts with `source_write` then `source_edit`), and only the start of the cut-off answer stays in the history (`truncatedCallStub()`). It still counts toward `MAX_REPAIR_ROUNDS`. Why: in abc1, Planner on Claude wrote a whole spec in one `source_write`, hit `max_tokens` 18,192 mid-file and was told its `<invoke>` syntax "does not execute here". The chat loop still gives the format message.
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
- **Stopping llama-server always asks** (`services/llamaGuard.js`): `source_run` and `run_python` look for a kill of the server the app talks to — `pkill` / `killall` / `kill` / `systemctl stop|restart` / `fuser -k` / `os.kill` on a line naming llama, the pid of any llama-server process on the machine or the port of any llama-server in Models or running (`llamaServerIdentity()`; since 2026-12-13 every llama-server, not only the watched one — an agent may run on a second server while the chat is on the first), or a pid lookup on one line and a kill on another — in the command, in up to 5 script files the command runs (`scriptsNamedIn()` over `executedFiles()`: after an interpreter or wrapper — `node x.js`, `sudo timeout 60 python3 x.py`, `source env.sh` — as the command itself, `./run.sh`, or everything when something is piped into an interpreter; a file only read, `cat package.json`, is not scanned — 2026-12-10 it asked for mailbox approval because package.json lists `imapflow`), or in the Python source. A hit goes through `context.confirmFn` with a warning naming the line and file; **Autorun does not bypass it**; denied → `LLAMA_STOP_DENIED` tells the model to hand the script to the user. Text recognition, not a sandbox. A line in the Code Execution prompt says the same and sends GPU-exclusive or longer-than-2-minute work to the user. 2026-11-28: asked for tok/s of the models on disk, the model wrote `bench_all.sh` (pkill llama-server → llama-bench × 9 → restart), ran it under Autorun, and the turn ended in "fetch failed" with the server down for ~7 minutes. Tests: `test/llamaGuard.test.js`
- **Reaching the mailbox outside the mail tool always asks** (`services/mailGuard.js`, 2026-11-29): `source_run` and `run_python` look for `MAIL_PASSWORD`, an IMAP / SMTP / POP library (`imapflow`, `imaplib`, `smtplib`, `nodemailer`, …), a mail host (`imap.` / `smtp.` / `pop.` + domain, not after `http(s)://` — Pop!_OS's `/etc/os-release` names `https://pop.system76.com`, and a `cat` of it asked for mailbox approval on 2026-12-08) or the app's own mail modules (`mailCredentials`, `readAccount(`, `services/mail.js`, `services/mailTidy.js`) in the command, in up to 5 script files it runs (`scriptsNamedIn()`, same rule), or in the Python source. A hit goes through `context.confirmFn` with a warning naming the line; **Autorun does not bypass it**; denied → `MAILBOX_DENIED` (use the `mail` tool; say plainly what it cannot do). A `## Mail` prompt line says the same. Text recognition, not a sandbox: a script that reads `.env` whole and builds the host name from pieces passes. Why: asked "can you look at the picture?" about an attachment the tool lists by name only, the model under Autorun wrote 13 node commands in 3 minutes that read the app password out of `.env` and signed in to `imap.gmail.com` themselves (All Mail opened read-write — `mailboxOpen(path, true)` is not the read-only form), then a script in `/tmp`; none fetched anything, because the fetch query was passed as a string. The password value is in no log. The turn ended when a source edit restarted the app. Running the project's own mail tests by file name (`node --test test/mail.test.js`) also asks while this guard is in place; `npm test` does not. Tests: `test/mailGuard.test.js`
- **Tool timeouts end the process tree** (`services/shellRun.js`): `source_run`, `source_test` and `run_python` run in their own process group and the 120 s limit signals the group (SIGTERM, SIGKILL after 2 s; exit code 124, `timedOut: true`). `exec`'s timeout killed only the `sh -c` wrapper — that benchmark ran on for minutes after its tool call had "timed out". A command that leaves a background job returns 1 s after it exits instead of waiting for the job's pipes; SIGTERM / SIGINT of the app end what tools started (`killActive()`). `source_git` still uses `exec` (30 s). Tests: `test/shellRun.test.js`
- **llama-server down reads as such**: `describeLlamaFetchError()` (`services/models/llama.js`) turns Node's bare "fetch failed" on a completion request into "llama-server is not reachable at URL (reason, code). Start it again and resend."; aborts pass through
- **An address that is a file is not opened in Chrome** (2026-11-29, `plugin-web.js`): `fileKindOfUrl(url)` reads the path's extension — `data` (csv, tsv, json, xml, txt, md, yaml, …), `binary` (archives, Office files, installers, media) or null (a page; `.pdf` counts as a page, Chrome displays it). `web_fetch` on both transports answers a `binary` address with `BINARY_URL_ERROR` and loads nothing; a `data` address is fetched with one plain HTTP request, never through the Browser Search extension (`_tier` says "a data file: fetched directly") and never the Puppeteer tier. In the HTTP tier, a body that is not markup (`looksLikeHtml()`) is returned as it is by `plainTextResult()` — up to the fetch cap, with `chars`, `lines`, `truncated` — instead of going through the page extractor. Why: asked for market data, the model fetched FRED's `fredgraph.csv?id=…` four times; each time Chrome **downloaded** the file into the user's Downloads folder (four CSVs), the hidden tab never finished loading (20–25 s), and the HTTP fallback ran the CSV through the HTML extractor and returned empty content, so the model turned to `run_python`. Measured after the change: the same address in 243 ms with its 14 rows, nothing downloaded. A download address with no telling extension still goes to Chrome. Tests: `test/dataFileFetch.test.js`
- Tool result ceiling: `executeTool()` caps every serialized result at `MAX_TOOL_RESULT_CHARS` (50,000; `capToolResult()` in `services/toolResultLimits.js` returns `{ _truncated, originalChars, head, note }`), so no single call can carry more than ~12K tokens into the prompt. The ceiling applies to what the model reads: `serializeToolResult()` sets the page-only keys aside (`UI_ONLY_KEYS`: `_diff`, `_images`, `_rateMap`, `_citeWarnings`, `_modelImages`), caps the rest and puts them back at the top level, where both loops' strip finds them. 2026-11-30: a `source_write` of a 33K file returned 58,885 chars, nearly all `_diff`; capped whole, the diff sat inside `head`, 45,000 chars of it went to the model (prompt 51.7K → 76.7K tokens in one round, 300 short of the wind-down) and the page lost the diff preview. 2026-11-08: a `tree` of ~/llama.cpp (7,087 paths, 428K chars) made the next request 131K tokens and llama-server answered 400
- **Command output cut** (`clipOutput()` in `services/toolResultLimits.js`): `source_run`, `source_test`, `source_git` and `run_python` hand the model at most `OUTPUT_MAX_CHARS` (8,000) of stdout and `STDERR_MAX_CHARS` (4,000) of stderr — one pair of constants for all four tools. Short output passes unchanged (`tagLineCount()` still adds `[N lines total]`); longer output keeps the start (~20%), the lines of the cut part that look like failures or errors (`not ok`, `FAIL`, `✖`, `…Error`, `panicked`, pytest `E`, TAP `error:` / `expected:` / `actual:` / `location:`; ~30%) and the end, with a marker naming the lines left out and the real totals. 2026-12-12 (mdcheck run 18): `npm test` printed 99,076 chars, the tools kept the first 8,000 with no notice, and Lead Claude saw neither `# fail 1` nor the failing test. Tests: `test/clipOutput.test.js`
- Context budget: `MAX_TOOL_ROUNDS` (`CHAT_MAX_TOOL_ROUNDS` in `.env`, default 20) bounds rounds, this bounds tokens — see **Context Budget** below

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
the entry's `maxContext` (`.models`) is only the fallback when slots are unreachable; on Claude its `maxContext`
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
| `source_read` | Read app's own source code: tree (list files; optional `path` = one subdirectory; over 300 files → top-level layout with counts + first 300 paths, `summarizeTree()`), read (file contents in whole lines, 15K chars per call; a longer file comes back with `fromLine` / `toLine` and a note naming the `offset` for the next part — `readSlice()` in `services/toolResultLimits.js`, optional `offset` / `limit` in lines, `startLine` / `endLine` accepted as the names the model guesses), grep (search, 50 matches; optional `path` = only that file, whatever its extension, or that directory — `grepScope()`). 2026-11-30: a 20K file was cut with a bare `...[truncated]`, the model asked for the rest with three parameters that did not exist and got the same first 15,000 chars nine times (~4.7K tokens each), and `grep { path: "Blank.md" }` searched 301 files. Scoped to SOURCE_DIR. **`.env` files** (`isSecretFile()` in `services/secretFiles.js`: `.env`, `.env.*`, `*.env`, `.envrc`; not `.env.example` and the like) are returned with every value replaced by `<hidden>` — names and comments kept — and grep searches their redacted text in JS, so a pattern cannot print or probe a value. 2026-11-28: a plain `read` of `.env` put six keys into a stored tool result. `source_run` / `run_python` can still open the file (approval prompt or Autorun). **`.models`** (2026-12-13; the Models menu's file) is a secret file too: `redactModels()` hides every string value except the settings (`id`, `name`, `kind`, `url`, `model`, `secret`, `sentTo`, …) and anything key-shaped, on the text, so a half-edited file is hidden as well and grep line numbers hold. `source_write` / `source_edit` / `source_delete` (and a template written to that name) refuse `.models`: an edit under Autorun could add an address to a key's `sentTo`; models change in the Models menu |
| `source_write` | Write/create source files. Path-escape protected, confirmation required. Scoped to SOURCE_DIR |
| `source_edit` | Targeted edits: exact string replacement with uniqueness check, whitespace fallback, diff preview, file locking. Scoped to SOURCE_DIR |
| `source_delete` | Delete source files (e.g. during refactors). Confirmation required. Scoped to SOURCE_DIR |
| `source_git` | Git commands with safety tiers: read-only (no confirm), local writes (confirm/autorun), remote (always confirm), destructive (blocked). cwd=SOURCE_DIR |
| `source_run` | Run shell commands in source project dir (e.g. python3 script.py, npm run build). Confirmation/autorun, 120s timeout |
| `source_test` | Run the folder's test command (Project button → `SOURCE_TEST` → detected), optional `path` = one test file. No confirmation, `TOOL_TIMEOUT_SEC` timeout |
| `source_project` | Switch source tools to a different project directory. Always requires confirmation. Actions: switch, reset, status |
| `etrade_account` | E*TRADE: accounts, portfolio, transactions, orders, alerts, quotes, option chains/expiry, symbol lookup |
| `hotel` | LiteAPI: hotel search, details, rates, reviews, semantic search |
| `travel` | LiteAPI: weather, places, countries, cities, IATA codes, price index |
| `booking` | LiteAPI: prebook, book, list bookings, booking details, cancel |
| `amazon_cart` | Amazon in the user's own Chrome, and the only way Amazon pages are loaded while the plugin is on: `search` (products with ASIN, price, rating, delivery, picture address), `product` (one item: price, seller, features, picture addresses), `view` (the cart), `add` (one item by ASIN or product address, quantity 1–10; always asks for approval; reports the cart afterwards). No checkout, buy or remove action exists |
| `mail` | Mail (clean-up actions `scan`, `overview`, `senders`, `preview`, `trash`, `undo` behind their own card switch, for the inbox or with `where: "archive"` for archived mail — machine-sent letters to Trash in approved batches, never deleted for good): `draft` (to?, cc?, bcc?, subject, body, replyTo?) saves a plain-text letter to the account's Drafts folder after the user approves the full text; with the card's reading switch on also `list`, `search` (Gmail syntax), `read` (one letter's text, attachment names), `folders`; `status`. No send, move, flag or delete action exists |
| `agent` | Agents: hands one task to one of the current project's agents (its own prompt, tools and model, `.lumispec/agents/`) and returns its answer plus a step list. Only agents that can run now are offered (`## Agents` block). The agent sees only `task`. See docs/dev/AGENTS_DESIGN.md |
| `memory` | Memories: list, read, save (new or replace by name) and forget the facts the user asked to keep; save/forget always ask for approval; optional session color only on request |
| `book_library` | Books: list the library, open/close a book, add a folder as a book (confirmation), start/stop/report background indexing, remove a book's index (confirmation) |
| `book_read` | Books: `search` (ranked sections with excerpts), `read` (one section's text, ≤16K chars, with previous/next), `contents` (table of contents) — the open book only |
| `wiki_scan` | Walks both source markdown tree and `wiki/` tree, returns unified view: `fileEntries` (with compressed/stale flags via `last_updated:` frontmatter), `noteEntries`/`lensEntries` (reserved `_`-prefixed subdirs), `orphans`, `nextBatch` (capped at 20), and `hasMore` boolean. Recognizes `_notes/`, `_lens/<color>/`, `_conv/`, `_web/` as reserved non-file-derived areas. |
| `wiki_index` | Indexes a single markdown file: reads source, asks LLM to produce a YAML-frontmatter + paragraph + key-topics summary, plugin enforces correct `source: file:<path>` URI and `last_updated:` ISO timestamp via `enforceFrontmatterFields()`, writes to `wiki/<same-relative-path>`. Refuses paths colliding with reserved subdirs. `force: true` rebuilds existing entries. |
| `wiki_remove` | Removes an orphaned wiki entry — only one `wiki_scan` lists under `orphans` (anything else is refused), and the folders it leaves empty (never `wiki/` itself). No git needed, no approval: the entry is the index's own generated file and its source is gone (2026-12-15; before, the Wiki agent used `git rm`, so without git orphans stayed). |

Tools can be toggled on/off at runtime via `/api/tools/:name/toggle`. Plugin groups can be hot-loaded/unloaded via the Plugins config panel (`/api/plugins/:group/toggle`).

