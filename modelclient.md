# ModelClient — migration plan

Status: phases 0–4 and 6 (and 1b) done 2026-12-09; phase 5 (OpenAI client) not started. Since
2026-12-13 the models and their keys come from `.models` (the Models menu), not `.env`: see
[Models store](#models-store-models-2026-12-13) — the `LLAMA_*` / `CLAUDE_*` names below are history.

Decided 2026-12-09 (user): the Agents work is
paused after its step 1, and ModelClient is built **now, before Agents resumes** — not with the
OpenAI work as first planned — and with **no compromises**: abstract the model away as far as
it goes, so that when Agents resumes the client is everywhere and the agent loop is written on
it from the start. The OpenAI subclass itself still comes later (phase 5); everything else in
this plan, phase 6 included, is in scope now.

## Start here (new session)

- **Branch:** `dev2` (Agents step 1 and the `target` parameter are there; ModelClient replaces
  the latter). `dev` = the next minor release, untouched by this work. ModelClient work goes on `dev2` too (decided, below).
- **What exists now** (commit `2d4348e`): `services/llm.js` has `resolveTarget(target)` and an
  optional `target` (`{ kind: 'llama' | 'claude', model? }`) on `streamChatCompletion`,
  `collectChatCompletion`, `countPromptTokens`, `modelSeesImages`; `toolFormat(target)` in
  `services/toolFormat.js`. Tests: `test/llmTarget.test.js`. Nothing calls them with a target
  yet: `target` becomes the input of `clientFor()` and `resolveTarget()` folds into it.
- **Agents step 1** (`63d6df6`, `a5c80f4`): `resolveAgentTool()` + the
  `context.allowedTools` check in `executeTool()`. Model-independent; ModelClient does not touch it.
- **Rule:** "never ask which model it is — call the method" (below). It is the point of the
  whole migration.
- **Tests:** `npm test` — 431 passing at the start, 459 after phase 0, 468 after phase 1, 470 after 1b, 475 after phase 2, 479 after phase 3, 481 after phase 4, 481 after phase 6. No server or llama needed.
- **Live checks** need the app (`npm run dev`, port 3000) and llama-server (port 8080, currently
  Qwen4-35B-A3B, tool format `xml`). Claude needs a Claude entry with a key in the Models menu;
  the model is switched at runtime with `POST /api/health/llm { backend: <entry id> }` or
  `POST /api/models/<id>/activate`.
- **Dev-server quirk:** every source edit restarts the app, and the old process waits up to
  90 s for open connections; the Browser Search extension's WebSocket keeps it waiting the full
  90 s. The app is unreachable for that time after each edit — not a crash.
- **Work method:** one phase per commit, `npm test` green, a live check per phase (see Risks).

### Decisions taken at the start (2026-12-09)

1. **`routes/taskProcessor.js` is migrated like every other caller.** Its no-touch rule covered
   only the Agents work, not this migration (user, 2026-12-09). Phase 6 moves its calls onto the
   client and the free functions are retired with no delegate kept for it.
2. **Branch: `dev2`.** Agents step 1 there is non-intrusive (an optional scope that can be null),
   so nothing on it gets in the way of this work or of rolling it back.

## Goal

One object per model type that knows everything specific to that type: how to send a prompt,
read the stream, count tokens, how large its window is, which tool-call syntax it was trained
on, whether it reads images, whether it is configured and reachable, and what the user should
be told about it (data leaving the machine). Everything else in the app asks the client and
never checks a backend name.

```js
class ModelClient {                       // abstract
  kind                                    // 'llama' | 'claude' | 'openai'
  label                                   // "llama.cpp · Qwen4-35B-A3B", "Claude · claude-sonnet-5-5"
  remote                                  // true when prompts leave the machine (used by dataNote())
  async stream(messages, { slotId, signal, thinking })   // → async iterator of normalized chunks; thinking true/false only where canThink(), left out = the model's default
  async complete(messages, { slotId, signal, maxTokens, temperature })  // → { content, usage }
  async countTokens(messages)             // → prompt size in tokens
  contextLimit({ slotId })                // → window in tokens
  async toolFormat({ refresh })           // → 'json' | 'xml'
  async seesImages()                      // → boolean
  canThink()                              // → can a request switch its reasoning on/off (llama: template reads enable_thinking; Claude: per-model table in claude.js — Sonnet 5.5, Haiku 5.5). Added for Agents, 2026-12-09
  alwaysThinks()                          // → thinks whatever is asked (Claude Opus 5.5, Fable 5.x, Mythos 5.x); the editor shows Think on and fixed. 2026-12-10
  configured()                            // → boolean (keys / URL present)
  async ping()                            // → boolean (reachable now)
  promptRules()                           // → extra Tool rules lines for this type ('' for most)
  dataNote()                              // → '' local; ' · sent to Anthropic with each request' etc.
  async serverInfo()                      // → the Llama Dashboard's server data; null for hosted APIs
}
class LlamaClient extends ModelClient {}  // llama-server, one per URL
class ClaudeClient extends ModelClient {} // Anthropic Messages API, one per model
class OpenAIClient extends ModelClient {} // added in the OpenAI work, after this migration

clientFor(target)   // target { kind, model?, url? }; none = the model the user selected
```

The token-counting point that started this (user, 2026-12-09): one way to count prompt tokens
for every model; where counting has to be model-specific, it lives in that model type's
`countTokens()`, not in an `if` inside a shared function.

## Rule: never ask which model it is — call the method

Decided 2026-12-09 (user). After the migration **no code outside `services/models/` asks what
kind of model it is talking to** and branches on the answer. Every difference between model
types is a method of the client, and the caller calls it:

```js
// never
if (client.kind === 'claude') rules += INVOKE_RULE;
if (config.llm.backend !== 'llama') return estimate;

// always
rules += client.promptRules();
return client.countTokens(messages);
```

- `kind` and `label` exist for **display and logging only** (route log, Obsidian note, the
  backend switch's list). They are never compared.
- `config.llm.backend` is read and written only in `services/models/index.js`: `clientFor()`
  (which client is selected) and `selectBackend()` (the switch, called by `POST /api/health/llm`).
- A new model type is added by writing a subclass. If adding it would need an `if` anywhere
  else, the missing piece is a method on `ModelClient`.
- **Enforced by a test** (phase 3 on): `test/modelClientRule.test.js` scans `src/` outside
  `services/models/` for `config.llm.backend`, `config.claude`, and comparisons / `case` /
  `includes` with a kind name or a `backend` value, and fails naming the file and line. It has
  no exceptions since phase 4.

## Where model-specific knowledge lives today

### `services/llm.js` (439 lines)

| Function | Specific to the model type |
|---|---|
| `streamChatCompletion(messages, { slotId, signal, target })` | request shape, URL, headers, `id_slot`, `max_tokens` cap; Claude: system split, role merge, vision conversion |
| `collectChatCompletion(...)` | same, non-streaming; llama: `enable_thinking: false`, `recordTimings`; usage normalization |
| `parseSSEChunks(response, backend)` | two stream formats; Claude events are converted to OpenAI-style `choices[0].delta` chunks |
| `countPromptTokens(messages, { target })` | llama `/tokenize` (exact); Claude chars ÷ 3.5 estimate |
| `modelSeesImages({ target })` | llama `/props` `modalities.vision` (cached 1 min); Claude yes |
| `describeLlamaFetchError()`, `llamaFetch()` | llama connection errors in words |
| `hitCompletionCap(usage)` | reads `LLAMA_MAX_COMPLETION_TOKENS` — llama's cap, applied to every backend |
| `trimOldToolResults()` | not model-specific: stays a free function |

### Elsewhere

| Place | What it decides |
|---|---|
| `services/toolFormat.js` `toolFormat(target)`, `toolFormatInfo()`, `refreshToolFormat()`, `noteProps()` | json / xml from llama's chat template (`/props`), forced by `TOOL_CALL_FORMAT`, Claude json. Module-level `detected` cache. `refreshToolFormat()` does not take a target yet |
| `services/slots.js` `getSlotContextSize(slotId)` | the window: llama `/slots` `n_ctx`, fallback `LLAMA_MAX_CONTEXT`. Used for Claude too (a quirk) |
| `routes/health.js` `LLM_BACKENDS`, `pingBackend()`, `POST /api/health/llm` | labels, `configured()`, a ping per type, and the **runtime switch** (`config.llm.backend = backend`) |
| `tools/index.js:1026` | the "do not use `<invoke>`" Tool rule, Claude only |
| `plugin-memory.js:159`, `plugin-mail.js:808` | "sent to Anthropic" notes on the cards |
| `services/routeLog.js:150` | `backend` field of route-log records |
| `services/obsidian.js:441` | model name in exported notes |
| `services/llamaDashboard.js:658/679`, `public/js/llama-dashboard.js:249` | dashboard: what is shown when the backend is not llama |
| `config.js` | `llama.*`, `claude.{apiKey, model, maxTokens}`, `llm.backend` |

### Callers of the free functions

| Caller | Uses |
|---|---|
| `routes/conversations.js` (chat loop, compact, refine, decompose) | `streamChatCompletion`, `parseSSEChunks`, `collectChatCompletion` ×3, `countPromptTokens` ×2 (+ as `fitToolResultsToContext`'s `count`), `hitCompletionCap`, `refreshToolFormat`, `getSlotContextSize`, `recordTimings` |
| `routes/taskProcessor.js` | the same set for the pipeline (not edited for Agents; this migration moves it onto the client in phase 6, decided 2026-12-09) |
| `routes/prompts.js`, `sessions.js`, `tasks.js`, `compacts.js`, `templates.js` (`templateReview`) | `collectChatCompletion` (titles, review) |
| `tools/plugin-books.js`, `plugin-wiki.js` | `collectChatCompletion` (index entries) |
| `tools/plugin-mail.js` | `modelSeesImages` (injected as `deps.modelSeesImages` in tests) |
| `tools/index.js` `getSystemPrompt()` | `toolFormat()` as the default |
| `server.js` | `refreshToolFormat({ force: true })` at startup |
| `services/agentLoop.js` (Agents, step 3) | will use the free functions with a `target` until this migration |

Tests touching these: `test/llmTarget.test.js`, `test/toolFormat.test.js`,
`test/completionCap.test.js`, `test/mailPicture.test.js`, `test/llamaGuard.test.js`.

## Rules for the migration

- **Behaviour byte-identical** for every existing caller: same request bodies, same prompt
  text (the llama KV prefix must not change), same route-log records, same errors.
- **No caller changes in phases 1–4.** The free functions keep their names and signatures
  and become one-line delegates.
- **The runtime switch keeps working.** `clientFor()` with no target reads
  `config.llm.backend` at call time, never at import time, so `POST /api/health/llm` still
  switches the chat between llama and Claude without a restart.
- **Per-server state lives in the client instance.** The `/props` reading (tool format,
  vision) and the `/slots` window belong to one llama-server; with several URLs each
  `LlamaClient` has its own. `clientFor()` caches instances by `kind + url/model`.
- **One phase per commit**, each with `npm test` green and a live check in the app.

## Phases

### Phase 0 — pin today's behaviour (tests only) — **done 2026-12-09**

Done as `test/llmCharacterization.test.js` (24 tests) and `test/systemPromptSnapshot.test.js`
(base system prompt for llama·json, llama·xml, claude·json, byte for byte, in
`test/fixtures/system-prompt/`; `UPDATE_SNAPSHOTS=1` rewrites them). 459 tests passing.
Pins marked "quirk" recorded four oddities; they were settled on 2026-12-09 right after
phase 1 (see "Phase 1b" below).

Planned scope:

Characterization tests that later phases must keep passing, with `fetch` stubbed:
- the exact request body and URL each function sends, per kind (stream and collect; slot,
  `max_tokens`, `enable_thinking`, temperature; Claude system split, role merge, vision
  conversion, `reasoning_content` dropped);
- `parseSSEChunks` over recorded llama and Claude streams (from fixtures) → the same chunk
  sequence, including the final usage/timings chunk;
- `countPromptTokens` with `/tokenize` answering, failing, and returning no `tokens`;
- `modelSeesImages` and `toolFormat` caches (one request a minute, unreachable keeps the
  last reading);
- `describeLlamaFetchError` wording.
`test/llmTarget.test.js` already covers the target routing.

### Phase 1 — classes inside `llm.js`, free functions delegate — **done 2026-12-09**

Done: `services/models/` — `ModelClient.js` (abstract; `promptText()` / `estimateTokens()`
shared by every type), `llama.js` (`LlamaClient`, `describeLlamaFetchError()`), `claude.js`
(`ClaudeClient`), `index.js` (`resolveTarget()`, `clientFor()`, instances cached by
`llama <url>` / `claude <model>`; any kind but `claude` is llama, as before). Bodies moved
unchanged. The client's streaming pair is `request()` (→ raw Response) + `chunks(response)`,
with `stream()` = both; `streamChatCompletion` returns `{ response, backend: client.kind }`
and `parseSSEChunks(response, backend)` = `clientFor({ kind: backend || 'llama' }).chunks()`
until phase 6. The `/props` vision cache now lives per `LlamaClient` (one per server URL).
`client.hitCompletionCap(usage)` uses the client's own cap; the free function keeps llama's
(pinned quirk). `llm.js` is 63 lines of delegates plus `trimOldToolResults()`. Tests:
`test/modelClient.test.js` (9). Live check on a private instance (port 3099, Qwen4-35B-A3B,
xml): llama chat turn with `current_datetime` (reasoning, usage with speed and context),
a two-step pipeline (chained 2026 → 2036), decompose; Claude chat turn with the same tool and
decompose; backend switched to Claude and back with `POST /api/health/llm`, no restart.

Planned scope:

- Add `ModelClient`, `LlamaClient`, `ClaudeClient` (new `services/models/` folder:
  `ModelClient.js`, `llama.js`, `claude.js`, `index.js` with `clientFor()`), moving the
  existing branch bodies into methods unchanged.
- `clientFor(target)`: `resolveTarget()` → cached instance. No target = selected backend.
- Free functions become delegates:
  ```js
  export const streamChatCompletion = (messages, { target, ...o } = {}) => clientFor(target).stream(messages, o);
  export const countPromptTokens   = (messages, { target } = {})      => clientFor(target).countTokens(messages);
  ```
- **`stream()` returns the parsed chunk iterator**, so the `{ response, backend }` →
  `parseSSEChunks(response, backend)` round trip disappears inside the client. For callers
  that still use the old pair, `streamChatCompletion` keeps returning `{ response, backend }`
  and `parseSSEChunks` keeps working until phase 6 moves them.
- The normalized chunk format stays what the loops read today: OpenAI chat-completions
  deltas (`choices[0].delta.content / reasoning_content`, `finish_reason`, `timings` /
  `usage`). Claude already converts to it; OpenAI will be native.
- `hitCompletionCap(usage, cap)`: the cap becomes the client's (`client.maxCompletionTokens`;
  llama = `LLAMA_MAX_COMPLETION_TOKENS`, Claude = `CLAUDE_MAX_TOKENS`). The free function
  keeps its default for existing callers.

### Phase 1b — Claude stream and error fixes — **done 2026-12-09**

The phase 0 quirks, settled with the user after phase 1, plus a gap found while checking them:
- **The Claude stream now carries a `finish_reason`.** It never did: `message_delta`'s
  `stop_reason` was dropped, so an answer cut at `CLAUDE_MAX_TOKENS` ended mid-word with no
  notice. `finishReasonOf()` maps `max_tokens` → `length`, `end_turn` / `stop_sequence` →
  `stop`, `refusal` → `content_filter`, anything else as is; the `message_delta` chunk is
  `{ choices: [{ delta: {}, finish_reason }], usage }`.
- **The loops' "cut off at the per-answer limit" notice asks the client**:
  `clientFor().hitCompletionCap()`, `.maxCompletionTokens`, `.maxCompletionTokensSetting`
  (`LLAMA_MAX_COMPLETION_TOKENS` / `CLAUDE_MAX_TOKENS`). The free `hitCompletionCap()` keeps its
  llama default and is no longer used by the loops (retired in phase 6).
- **Claude network errors in words** (`describeClaudeFetchError()`): "Claude API is not
  reachable at api.anthropic.com (…, CODE). Check the internet connection and resend." The code →
  reason table is shared (`networkFailure()` in `ModelClient.js`); llama's wording is unchanged.
- **The Claude stream reader reads a last event with no blank line after it**, like llama's.
- **`temperature` is still never sent to Claude — on purpose.** Current Claude models reject it
  (Opus 5.5 always; Sonnet 5.5 and Haiku 5.5 for any non-default value; every model from API
  version `2026-10-21`), so sending the 0.1–0.3 that Books, wiki and decompose ask for would turn
  those calls into 400s. The pin is kept and relabelled.
Live: `CLAUDE_MAX_TOKENS=60` → the notice naming `CLAUDE_MAX_TOKENS`; `LLAMA_MAX_COMPLETION_TOKENS=400`
→ the llama notice, unchanged; a normal Claude tool turn unaffected. 470 tests.

### Phase 2 — format, vision and window move into the client

**Done 2026-12-09.** `LlamaClient` owns the `/props` reading per server URL: `noteProps()`,
`readProps()`, `toolFormat()`, `refreshToolFormat()`, `toolFormatInfo()`, `seesImages()`, and the
model name (`label` = `llama.cpp · <file name>` once read; the alias is often the path).
`formatFromTemplate()` / `forcedFormat()` / `TOOL_FORMATS` moved to `models/llama.js` and are
re-exported by `toolFormat.js`, which keeps only text builders plus delegates (`toolFormat(target)`,
`refreshToolFormat()`, `toolFormatInfo()` → the selected client; `noteProps()` → the configured
llama server's client). Base class: `toolFormat()` = json, `contextLimit()` abstract.
`contextLimit({ slotId })`: llama = `slots.getSlotContextSize()` for the configured server
(`LLAMA_MAX_CONTEXT` for another URL until slots are tracked per server), Claude =
`CLAUDE_MAX_CONTEXT` (default 200,000, kept below the models' 1M as a cost bound). Both loops now
read `clientFor().contextLimit({ slotId })`. One behaviour detail: a `/props` read by the dashboard
now also refreshes the vision answer (it only set the format before). Prompt snapshots unchanged.
Live (route log): llama rounds measured against 131,072 (the slot), Claude rounds against 200,000;
format `xml` from the template at startup and on the dashboard; pipeline chained 2026 → 2036.
475 tests.

Planned scope:

- `LlamaClient` owns the `/props` cache: `toolFormat({ refresh })`, `seesImages()`, the model
  name and the chat template, read in one request (today `noteProps()` shares one reading
  between `toolFormat.js`, `modelSeesImages()` and the dashboard).
- `toolFormat.js` keeps only the **text** it builds from a format (protocol section, repair
  and reminder messages, `formatFromTemplate()`): pure functions of `'json' | 'xml'`.
  `toolFormat()`, `refreshToolFormat()`, `toolFormatInfo()` become delegates to the selected
  client, so `getSystemPrompt()`, `server.js` and the dashboard are unchanged.
- `contextLimit({ slotId })`: llama = the slot's `n_ctx` (from `slots.js`), Claude = a
  configured window (new `CLAUDE_MAX_CONTEXT`, default 200000). Fixes the quirk that the
  chat on Claude budgets against llama's slot. `slots.getSlotContextSize()` stays for the
  slot panel.
- `TOOL_CALL_FORMAT` stays a global override for local models.

### Phase 3 — properties replace backend checks outside `llm.js`

**Done 2026-12-09.** Scanned all of `src/` (frontend included) before changing anything; the
sites and what replaced them:

| Site | Now |
|---|---|
| `tools/index.js` `<invoke>` rule | `getSystemPrompt({ model = clientFor() })` → `model.promptRules()` (array of lines, each rendered `\n- line`); `toolFormat` defaults to `model.toolFormat()`. Snapshots byte-identical |
| `plugin-memory.js` card status, `plugin-mail.js` card status **and its `readMail` field note** (a third site the first grep cut off) | `clientFor().dataRecipient` (`null` local, `'Anthropic'`). Chosen over a `dataNote()` string because the three places phrase it differently; the client says *who*, each card its sentence |
| `routeLog.js` `backend` | `logRouteDecision({ model = clientFor() })` → `backend: model.kind`, new field `model: model.model` |
| `obsidian.js` `getModelName()` (own `/props` fetch) | `clientFor().modelName()`; llama reuses its `/props` reading and shows the file name (this server's alias is its full path, which went into the frontmatter before) |
| `llamaDashboard.js` `backend` + `runtimeSummary(…, { claudeModel })`, `plugin-core` reading `config.claude.model` | `answeringOf(client)` → `answering: { kind, label, model, remote, recipient, local }` on the dashboard; `local` = `client.serverUrl === config.llama.baseUrl`, an address comparison. `runtimeSummary()` reads it (no `claudeModel`); a non-local llama (an agent's server) gets its own note |
| `public/js/llama-dashboard.js` `d.backend !== 'llama'` | `d.answering && !d.answering.local` |

Instead of the planned `serverInfo()` the client gained `serverUrl` (llama: its URL, hosted: null):
the dashboard stays the llama-server's page, and what it needs is whether that server is the one
answering. New client members: `dataRecipient`, `serverUrl`, `promptRules()`, `modelName()`.

**The rule's test**, `test/modelClientRule.test.js`: scans `src/` outside `services/models/` and
`public/lib/` for `config.llm.backend` (allowed only in `routes/health.js`), any `config.claude`
read, comparisons / `case` / `includes|startsWith|endsWith` with `claude|llama|openai`, regex tests
naming `claude|anthropic|openai`, and comparisons of a `backend` value; comment lines are skipped.
It self-tests its patterns on known-bad and known-good lines, and fails on an allowance that no
longer matches anything. Pending allowance: `routes/health.js` `claude-config` + `kind-compare`
(phase 4). Proven by planting `clientFor().kind === 'claude'` in `plugin-memory.js` (caught, named
file:line). Not caught by design: a lookup table keyed by kind (`{ claude: …, llama: … }[kind]`).

Live (private instance): dashboard `answering` on llama (`local: true`) and Claude (`local: false`,
recipient Anthropic); mail and memory cards add the Anthropic note only on Claude; `llm_status`
names the answering model on both; route log rows carry `model`. 479 tests.

Planned scope:

| Today | After |
|---|---|
| `tools/index.js:1026` `config.llm.backend === 'claude'` → `<invoke>` rule | `client.promptRules()` |
| `plugin-memory.js:159`, `plugin-mail.js:808` "sent to Anthropic" | `client.dataNote()` |
| `routeLog.js:150` `backend` | `client.kind` (+ `model`) written as data, per round — agent rounds logged under their own model |
| `obsidian.js:441` model name | `client.label` |
| `llamaDashboard.js` `backend` | `clientFor().serverInfo()`: null → the panel shows what it shows today for a non-llama backend |
| `public/js/llama-dashboard.js:249` `d.backend !== 'llama'` | the server sends `serverInfo` or `null`; the page tests for the data, not a kind name |

`getSystemPrompt()` takes the client (default: selected) for `toolFormat` and `promptRules`,
so an agent's prompt is built for its own model.

This phase ends with the rule's test (see "Rule: never ask which model it is") passing.

### Phase 4 — health route and the backend switch

**Done 2026-12-09.** Clients gained `backendLabel` (the switch's short name: "llama.cpp", "Claude"),
`configured()` and `ping()` (never throws; llama `/health` 3 s; Claude the empty 1-token request,
only 401/403 mean no — as before). `models/index.js` holds the list of selectable backends
(`BACKENDS`, `backendOptions()`) and the switch itself, `selectBackend(id)` → `{ backend, label }`
or `{ error, status: 400 }` — so, going one step past the plan, **`config.llm.backend` is now read
and written only in `services/models/index.js`**, and `routes/health.js` knows no backend names.
The route's response shapes are unchanged (GET `{ ok, backend, backends: [{ id, label, configured,
active }] }`, POST `{ backend, label }` / 400 `{ error }`); a POST without a body now answers 400
instead of throwing. The rule test's allowance list is empty. Live: GET on both backends, switch
both ways, unknown and empty backend → 400, real Claude ping ok. 481 tests.

Planned scope:

- `LLM_BACKENDS` / `pingBackend()` in `routes/health.js` → `client.configured()`,
  `client.ping()`, `client.label`, over the registered clients (`allClients()`), so the
  `if (id === 'claude')` in `pingBackend()` goes away.
- `POST /api/health/llm` still sets `config.llm.backend`; `clientFor()` follows it.

### Phase 5 — `OpenAIClient` (the OpenAI work proper)

- `stream()` / `complete()` against the Chat Completions API (the app's chunk format is
  already OpenAI's), `countTokens()` with OpenAI's tokenizer or an estimate, `contextLimit()`
  per model, `toolFormat()` = `json` (prompt-based protocol, as for Claude), `promptRules()`
  if the model drifts into its native function-call syntax, `remote = true`.
- Config (since 2026-12-13): a `KINDS.openai` entry in `models/store.js` — `defaultName`,
  `secretName`, `destination` (the API origin the key may go to), `fields` with defaults
  (`model`, `maxTokens`, `maxContext`) — and `CLIENTS.openai` in `models/index.js`. Not `.env`.
- Appears in the Models panel (+ OpenAI, its fields drawn from the defaults), the LLM menu, the
  health switch and as an agent model choice with no other code change.

### Phase 6 — callers hold a client directly; free functions retired (in scope now)

**Done 2026-12-09.** `services/llm.js` is deleted and `toolFormat.js` builds text only.
- **One client per turn / run**: the chat loop and the pipeline call `clientFor()` once, at the
  start, and use that client for format, prompt (`getSystemPrompt({ model })`), stream, token
  count, window, cap notice and route log. The pipeline passes it to every step like `fmt`.
- **Tools get it too**: the tool context carries `model`. `llm_status` describes it (found live:
  with the backend switched to Claude during a llama turn, `llm_status` in that turn said Claude
  answered — it read the selection), mail's `picture` asks it whether it sees images, `wiki_index`
  summarizes with it. `getDashboard({ model })` defaults to the selection (the dashboard page).
- **Single requests** (titles, compact, refine, decompose, template review, Books indexing):
  `clientFor().complete()` at the call — one request, nothing to split.
- `trimOldToolResults()` moved to `toolResultLimits.js` beside `fitToolResultsToContext()`;
  `describeLlamaFetchError()` is imported from `models/llama.js`; startup and the dashboard call
  the clients directly.
- Tests: the characterization tests keep their assertions word for word through
  `test/helpers/selectedModel.js` (the old calls spelled on the clients); the free
  `hitCompletionCap()` test is gone with the function (the client's is in `completionCap.test.js`);
  new: mail asks the tool context's model.
- Live (private instance): a backend switch after the first tool round left all three rounds of
  that turn on llama (route log), and its `llm_status` said llama; a pipeline and a decompose ran
  on Claude afterwards; startup logged the format. 481 tests.

Planned scope:

Later, callers hold a client directly (`const model = clientFor(agent.target);
model.stream(...)`). The agent loop could start this way. The free functions could then be
retired once nothing uses them.

- **Agent loop**: does not exist yet. When Agents resumes, `services/agentLoop.js` is written on
  the client from the start: `model = clientFor(agent.target)`, then `model.stream()`,
  `model.countTokens()`, `model.contextLimit()`, `model.toolFormat()`, `model.promptRules()`.
  Its tests pass a fake object with the same methods.
- **First the simple callers**: titles, compact, refine, decompose, Books, wiki, template
  review → `clientFor().complete(...)`.
- **Then the loops**: the chat loop, then the pipeline (`taskProcessor.js` included, decided 2026-12-09).
- **Retire** `streamChatCompletion`, `collectChatCompletion`, `countPromptTokens`,
  `modelSeesImages`, `parseSSEChunks`, `resolveTarget` when `grep` finds no caller.

## Models store (`.models`, 2026-12-13)

Why: `.env` held one model per type, so a second llama-server or Opus next to Sonnet could not
be set up. User reference: README → First start; files and rules: `docs/dev/ENV.md` → Models;
routes: `docs/dev/API.md` (`/api/models`); panel: `docs/dev/APP_FEATURES.md` → Models panel.

- **Data**: `{ version, active, models: [{ id, name, kind, …fields, secret }], secrets: { name:
  { value, added, sentTo } } }`. `store.js` (`ModelStore`: read on change, atomic 0600 write,
  validation, `.env` migration), `secretStore.js` (`SecretStore`, masking, scrubbing),
  `current.js` (the app's store; `llamaServer()`, the watched llama-server; `scrubKeys()`).
- **Ids** are fixed (agents name them in committed files); `name` is free. Migrated entries are
  `llama` / `claude`, so old agent values still resolve.
- **`clientFor(target)`**: none → the active entry; `'id'` / `{ id }` → that entry (unknown = error);
  `{ kind }` → the entry with that id, else the first of that type, else the type's defaults with
  no key; `{ url }` / `{ model }` overrides (another URL drops the key). Cached by the entry's JSON,
  so an edit gives a new client; the key is read per request.
- **Keys go only to their destinations**: a client reads its key with
  `secrets.getFor(name, destinationOf(entry))`, which answers null unless the key's `sentTo` holds
  that origin. The store refuses an entry naming a key for another destination, and drops an
  entry's key when its address changes, unless the key is typed again (which adds the origin).
  Why: applets share the app's origin and can call `/api/models`.
- **New client methods**: `availableModels()` (llama `/v1/models`; Claude `GET /v1/models`, paged by
  `after_id`), used by the panel's Test; `headers()` (Bearer for llama-server's `--api-key`,
  `x-api-key` for Claude); `watched` on `LlamaClient` (is this the server slots/dashboard follow).
- Tests: `test/modelStore.test.js`, `test/modelsRoutes.test.js`, `test/slots.test.js`,
  `test/llamaDashboardWatch.test.js`; other tests set up models with `test/helpers/models.js`.

## Risks

- **KV prefix.** Any change to prompt text for local models forces a full re-read of the
  prompt in every conversation. Phases 2–3 move code that builds prompt text: Phase 0's
  tests must cover the whole system prompt for both formats, byte for byte.
- **Streams.** A wrong chunk conversion shows up only in a live turn (lost reasoning, a
  missing usage line, the speed label at 0). Live check per phase: a chat turn with tools on
  llama and on Claude, a pipeline run, a title generation.
- **Runtime switch.** A client cached at import time would ignore the backend switch.
- **The rule eroding.** A quick `if (kind === …)` is always the shortest fix; the rule's test
  is what keeps it from coming back.
- **Two llama-servers later.** The dashboard, the slot panel and slot pinning assume one;
  per-URL clients make a second server possible for agents, not visible on the dashboard.

## Size

Phase 0: tests only. Phases 1–4: ~450 lines moved into `services/models/`, `llm.js` and
`toolFormat.js` shrinking to delegates and text builders, ~10 lines changed outside them.
Phase 5: one new subclass (~200 lines) and its tests. Phase 6: gradual, per caller.
