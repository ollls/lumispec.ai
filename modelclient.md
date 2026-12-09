# ModelClient — migration plan

Status: planned, not started. Decided 2026-12-09: `ModelClient` is the **first step of the
ChatGPT / OpenAI interface work**, before any OpenAI code is written. Until then the Agents work
uses the optional `target` on `services/llm.js` (AGENTS.MD, "no LLM client object — an optional
`target`").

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
  async stream(messages, { slotId, signal })   // → async iterator of normalized chunks
  async complete(messages, { slotId, signal, maxTokens, temperature })  // → { content, usage }
  async countTokens(messages)             // → prompt size in tokens
  contextLimit({ slotId })                // → window in tokens
  async toolFormat({ refresh })           // → 'json' | 'xml'
  async seesImages()                      // → boolean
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
- `config.llm.backend` is read in exactly two places: `clientFor()` (which client is selected)
  and the switch route that sets it.
- A new model type is added by writing a subclass. If adding it would need an `if` anywhere
  else, the missing piece is a method on `ModelClient`.
- **Enforced by a test** (phase 3 on): `test/modelClientRule.test.js` scans `src/` outside
  `services/models/` for `config.llm.backend` (except `clientFor()` and the switch route) and
  for comparisons with a kind name (`=== 'claude'`, `'llama'`, `'openai'`, `kind ===`,
  `backend ===`) and fails, naming the file and line.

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
| `routes/taskProcessor.js` | the same set for the pipeline (**not to be edited for Agents**; this migration may touch it only through the free functions, which keep their signatures) |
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

### Phase 0 — pin today's behaviour (tests only)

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

### Phase 1 — classes inside `llm.js`, free functions delegate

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

### Phase 2 — format, vision and window move into the client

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

- `LLM_BACKENDS` / `pingBackend()` in `routes/health.js` → `client.configured()`,
  `client.ping()`, `client.label`, over the registered clients (`allClients()`), so the
  `if (id === 'claude')` in `pingBackend()` goes away.
- `POST /api/health/llm` still sets `config.llm.backend`; `clientFor()` follows it.

### Phase 5 — `OpenAIClient` (the OpenAI work proper)

- `stream()` / `complete()` against the Chat Completions API (the app's chunk format is
  already OpenAI's), `countTokens()` with OpenAI's tokenizer or an estimate, `contextLimit()`
  per model, `toolFormat()` = `json` (prompt-based protocol, as for Claude), `promptRules()`
  if the model drifts into its native function-call syntax, `remote = true`.
- Config: `OPENAI_API_KEY`, `OPENAI_MODEL`, `OPENAI_MAX_TOKENS`, `OPENAI_MAX_CONTEXT`.
- Appears in the health switch and as an agent model choice with no other code change.

### Phase 6 — later: callers hold a client directly; free functions retired

Later, callers hold a client directly (`const model = clientFor(agent.target);
model.stream(...)`). The agent loop could start this way. The free functions could then be
retired once nothing uses them.

- **Agent loop first**: `services/agentLoop.js` takes `model = clientFor(agent.target)` and
  calls `model.stream()`, `model.countTokens()`, `model.contextLimit()`,
  `model.toolFormat()`. Its tests pass a fake object with the same methods.
- **Then the simple callers**: titles, compact, refine, decompose, Books, wiki, template
  review → `clientFor().complete(...)`.
- **Then the loops**: the chat loop, and the pipeline only if it still exists and the user
  agrees to touch it (it was kept isolated for Agents).
- **Retire** `streamChatCompletion`, `collectChatCompletion`, `countPromptTokens`,
  `modelSeesImages`, `parseSSEChunks`, `resolveTarget` when `grep` finds no caller.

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
