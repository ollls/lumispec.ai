# Agents — design discussion (2026-12-08, resumed 2026-12-09)

Status (2026-12-12, `dev4`): **built and in use.** Steps 1–6 and 5b (engine, store, `agent` tool,
live runs, panel), app agents and Draft from description, teams (coordinators), Before and After,
invisible workspaces, the Unattended switch, the coding templates, and agents per project. User
guide: [`docs/AGENTS.md`](../AGENTS.md); release notes: [`releases/1.8.0.md`](../../releases/2.0.0.md).

The sections below are the discussion in the order it happened; later decisions override
earlier ones (marked *Superseded* where noticed — when two sections disagree, the later one holds).
**Current state in short:**

- Agent = a delegate: to the main chat one tool, `agent { name, task }`; inside, its own
  tool loop, prompt, context and allowed tools. Result = its final text, capped (`resultChars`).
- Engine: `src/services/agentLoop.js`, written fresh. `taskProcessor.js` and the chat loop in
  `conversations.js` are **not touched**. Model per agent: `main` or a Models entry id →
  `clientFor(target)`; the agent's tools get that client as `context.model`. Rounds 1–140
  (`MAX_AGENT_ROUNDS`, a runaway guard), default 8; the templates use 80.
- Isolation: allowed tools enforced in `executeTool()` (`tools/index.js`) from
  `context.allowedTools`; `run_python` / `agent_source_run` = open access, accepted when selected
  explicitly. Agents run commands with `agent_source_run` (agent-only), never `source_run`.
- Storage: **in the project**, `<project>/.lumispec/agents/<id>.md` (frontmatter + prompt body),
  read on each use for the current project (`config.sourceDir`, the Project button). Built-ins are
  **templates** copied in by "Set up agents for this project". App agents (the Agent designer) stay
  app-wide in `data/agents/`. See "Decision 2026-12-12: agents belong to the project" at the end.
- No folder per agent: an agent works in the project folder, or in a workspace made from it per run
  (`workspace: auto`), merged back and removed by the app when the run ends ("workspaces are
  invisible"). The test command is the folder's (Project button / `SOURCE_TEST` / worked out).
- Main chat sees a `## Agents` block in `promptTail`: one line per offered agent (name, What it
  does, Use when, Not for, tools, model, what runs before and after it), or a note that the project
  has none.
- Agents calling agents: one level only — a coordinator (an agent with a `team`) calls its members;
  members call no one. Before / After agents are run by the app around a call.
- UI: an Agents plugin (on/off on the Plugins card, off by default) + a top-bar icon next to
  the Llama Dashboard chip opening a full panel: Agents tab (list + editor), Runs tab. A Workspaces
  plugin card (needs Agents) for the workspace providers.
- **Agents are workflow architecture, not a research feature** (user, 2026-12-09; see the
  section of that name). An agent may have no tools at all and exist to reach another model or
  to do one simple job.

## The idea (user)

A menu item **Agents**. We configure a list of available agents and enable the ones we want
to use. The main chat sees the list of available agents, the way it sees the list of
available tools now.

## Assessment

**Short version:** worth building, but only if "agent" means a **sub-agent the main chat
hands work to**: its own tool loop, its own instructions and a limited set of tools, which
sends back a summary. If it just means "switch the main chat into persona X", session colors
and session prompts already do that. The real gain is keeping the main conversation's context
small. The menu is the cheap part.

### Why it fits this app

1. **Context isolation is the recurring problem.** Much of CLAUDE.md is about a tool run
   walking into the context limit: the wind-down, `fitToolResultsToContext`, the hand-off
   cut, World NEWS with 13 outlets merged and cut at 32K. A researcher agent that fetches
   8 pages in its own context and returns 2K characters stops that problem at the source.
   The main chat only ever sees the conclusion.
2. **Fewer tools make a local model better.** "Book only" already shows this: with only
   `books` + `core` listed, the 27B stays on task. An agent with only `web` or only `mail`
   gets the same effect without the user switching modes by hand.
3. **The parts mostly exist:**
   - plugin groups give the tool subsets
   - `exclusiveGroup()` shows how to limit both the prompt and execution
   - the pipeline already runs steps in isolation
   - Memories already has a hand-editable `data/<x>/<slug>.md` store with a card list
   - `promptTail` lets a changing list sit at the end of the system prompt without
     breaking the cached prefix
4. **Different backends per agent** may be the best part: a local main chat with a
   "hard problem" agent on Claude, or the reverse. Nothing else in the app gives per-task
   escalation. (Say on the card what goes to Anthropic.)

### Problems we'd hit

- **Hand-off loss.** The main model only sees the agent's summary, and a 27B writing the
  brief for another 27B will often under-specify it. Wrong answers come back sounding just
  as sure as right ones. The agent's tool results must be stored on the message so
  `conversation_read` and Troubleshoot can reach them. Otherwise "why did it say that?" has
  no evidence behind it.
- **Two tool loops already.** `conversations.js` and `taskProcessor.js` each carry their own
  loop. A third copy would be a mistake. Pull out one `runToolLoop()` first (see below).
- **Approvals inside an agent.** `confirmFn` prompts (mail, memory, source writes) have to
  reach the user's screen from inside the agent's run and name the agent. "Autorun does not
  bypass" must hold there too.
- **Latency and cost on one slot.** Agents run one after another on the same slot. On the
  1-slot layout the RAM prompt cache restores the main conversation cheaply (4 of 3,701
  tokens re-processed, measured). On the 4-slot shared layout with pinned slots it would
  re-process the whole conversation each time. Each agent call also pays its own
  system-prompt prefill.
- **Over-delegation.** Small models will delegate trivial questions if the routing invites
  it. Write the routing lines as "only when…", not "you can…".
- **No nesting.** Agents must not call agents. Enforce it in code, not just in the prompt.

### Design I'd suggest

- **Storage:** `data/agents/<slug>.md`, frontmatter + body, like Memories:
  - `name`, `description` (the one line the main chat sees)
  - `groups: [web, execution]`, `backend: local|claude`
  - `maxRounds`, `resultChars`, `enabled`
  - body = the agent's instructions
- **Exposure:** one tool, `agent { name, task }`, plus a `## Agents` block in `promptTail`
  listing the enabled agents' descriptions. Not one tool per agent: that bloats the tool
  list and changes the stable part of the prompt.
- **UI:** a plugin card (off by default) with the list, per-agent enable, and an edit form.
  A top-bar menu like Prompts/Sessions also works; the card reuses more code.
- **Result:** `{ summary, toolsUsed, rounds, tokens, truncated }`, with the full run kept on
  the message for Troubleshoot and the "Used …" display.

### How I'd sequence it

1. **Extract `runToolLoop()`.** This is useful on its own.
2. **Build one hard-coded researcher agent** (web only, 3K-character result) with no menu.
   Compare it with the route logs: do research turns stop reaching the wind-down? Is the
   answer quality the same?
3. **Build the Agents card and editable definitions** only if step 2 pays off.

The risk is building configuration UI for a delegation pattern the local model can't yet use
well. Step 2 tells us cheaply whether it can.

## Step 1 explained: extract `runToolLoop()`

*Superseded: no extraction; agents get a new `agentLoop.js` (see the final engine decision).*

The same engine is written twice today:

- `src/routes/conversations.js:378`: the chat loop, roughly lines 350–860
- `src/routes/taskProcessor.js:436`: the pipeline step loop, roughly lines 436–650

Both do the same work each round, line for line:

1. Measure the prompt (`countPromptTokens`). At 80% of the window, trim old results; at
   90%, cut every result (`fitToolResultsToContext`).
2. Stream a completion from llama-server.
3. Parse the tool calls (`parseToolCalls`), collapse duplicates and cap at 4
   (`capToolCalls`).
4. Execute them with a `context` that holds `confirmFn` → `requestConfirmation`.
5. Append the results message, check repeated calls, count repair rounds
   (`MAX_REPAIR_ROUNDS`).
6. Stop when a round has no tool calls, or force an answer after 20 rounds, and label a
   cut-off answer (`hitCompletionCap`).

Each file defines its own `MAX_TOOL_ROUNDS = 20` and `MAX_REPAIR_ROUNDS = 3`, and the comment
at `taskProcessor.js:16` says "mirrors conversations.js". So every loop fix (wind-down,
parallel cap, repair limit, XML tool calls) has had to land twice, and some didn't: the chat
loop has a last-chance parse, a safety net and the applet-placeholder repair, and the
pipeline loop has none of them.

**Extracting** means moving that engine into one function, for example
`src/services/toolLoop.js`:

```js
const result = await runToolLoop({
  messages,              // system + history + user message, ready to send
  toolFormat,            // json | xml for this turn
  ctxLimit,              // slot n_ctx
  context,               // { conversationId, autorun, confirmFn, session }
  allowedGroups,         // null = all enabled; ['web'] = only these (agents, Book only)
  maxRounds: 20,
  signal,                // abort
  on: {                  // the caller decides what the user sees
    reasoning, toolContent, toolUse, status, usage,
  },
});
// → { content, reasoning, toolUses, usage, promptTokens, finish, stopped, error }
```

Each caller then keeps only what is truly its own:

- **Chat route:** build the history (applet placeholders, `[Now:]` stamps, Retain), map
  `on.*` to the chat's SSE events, store the message, auto-title. Chat-only checks (the
  applet-placeholder retry, the E*TRADE options/fabrication checks) become hooks such as
  `afterRound` / `beforeFinal` passed in by the caller.
- **Pipeline:** build the step's user message (previous output, files, truncation notice),
  map `on.*` to task events, keep the halt-on-empty rule.
- **An agent:** `runToolLoop({ messages: [agentPrompt, task], allowedGroups: agent.groups,
  maxRounds: agent.maxRounds, on: { toolUse: forwardToParent } })` and keep `content` as
  the summary. That's a few dozen lines, not a third ~500-line copy.

### Why do it before agents

- **It removes the mismatch between the loops.** The pipeline gets the safety net and
  last-chance parse for free, and future fixes land once.
- **It makes agents cheap and safe.** The wind-down, repair limit, "Autorun does not bypass"
  approvals and route logging all apply inside an agent automatically. Hand-copied, each of
  those is a chance to get it wrong.
- **It can be tested.** Today the loop can only be exercised through an HTTP route with a
  live llama-server. As a function it can take a fake `streamChatCompletion` and fake tools,
  so tests like "a 90%-full prompt is cut before sending" or "3 unparseable rounds force an
  answer" can run under `npm test`.

### What makes it non-trivial

- **The chat loop has grown local quirks:** the finance continuation, the fabrication
  detector and the applet repair. They need clean hook points, or the shared loop ends up
  full of `if (mode === 'chat')`.
- **The SSE events differ** between chat and pipeline. The callback object handles that,
  but each event has to be checked on both screens.
- **Keep the behaviour byte-identical:** same prompts and same repair texts, so the cached
  KV prefix and the route-log records don't change. Move one loop at a time: the pipeline
  first (smaller, ~210 lines), compare route logs on a known template run, then chat.

Rough size: a new ~400-line module, with ~600 lines taken out of the two routes.

## Decision 2026-12-08: the task processor stays out of it

*Superseded by the final engine decision.*

The user doesn't need the task processor to know about agents. Revised scope for step 1:

- *(Superseded by the next section: reuse `processOneStep` instead.)* Extract the loop
  **from `conversations.js` only** into `runToolLoop()`. The chat route and
  the agent runner use it. `taskProcessor.js` is not touched and keeps its own copy, as
  today (no worse than now; merging it later stays optional).
- The `agent` tool is a normal registered tool, so by default it would also be offered in
  pipeline steps. Hide it there (e.g. a `chatOnly` flag the pipeline's prompt build and
  executor respect) so pipeline steps never delegate.

## Revised 2026-12-08: the pipeline step runner already is the agent runner

*Superseded by the final engine decision.*

The user's point: the task processor is itself a set of small agents. Each step gets a
fresh context (system prompt + task + previous output), runs the full tool loop, and hands
back one result. That is what a sub-agent is. The difference is only who starts it: the
user's bullet list, or the main model calling a tool.

`processOneStep(taskText, prev, opts)` (`src/routes/taskProcessor.js:302`) returns
`{ content, toolUses, savedFiles, reasoning, usage, contextTokens, error }`, which is
already the agent result. So the `agent` tool's `execute` can call it directly, and
**the chat loop is not touched; no `runToolLoop()` extraction is needed**. This replaces
step 1 above.

Changes needed in `processOneStep` (all optional parameters, pipeline behaviour unchanged):

1. **Move it to `src/services/`** and export it, so a plugin can import it.
2. **The preamble becomes a parameter.** Today it always appends the `## Task Pipeline`
   rules ("step N of M", "your output is the next step's only context"). An agent passes
   its own instructions instead; the pipeline passes the current text.
3. **Allowed tool groups.** The agent's system prompt lists only its groups, and
   `executeTool()` refuses anything else. Generalize `exclusiveGroup()` from one global
   mode to a per-call set.
4. **An event sink instead of `res`.** It writes SSE straight to `res`, including
   `{content: finalContent}` at the end of the step (line 679). Inside a chat turn that
   would stream the agent's output as the chat's answer. Pass an `emit` callback: the
   pipeline maps it to `res.write` as today; the agent tool forwards reasoning and tool
   use as status lines nested under the agent call, and never sends `content`.
5. **Same slot as the chat turn** (`slotId` from the conversation).
6. **No nesting.** The `agent` tool is not offered inside an agent run or a pipeline step.

The task processor still knows nothing about agents: it only gains parameters. Later,
named agents could also be used as pipeline steps, since it is the same engine, but that
is optional.

## Decision 2026-12-08: leave the task processor as it is

*Superseded by the final engine decision.*

The user asked to leave `taskProcessor.js` alone. That works. The only change there is one
word: `export` in front of `async function processOneStep` (it is module-private today, so
nothing outside can call it). Pipeline behaviour is unchanged. Everything else is done in
the agent plugin, around the call:

- **Agent instructions and tool list:** the caller builds `systemPrompt`, so the agent
  plugin builds it with the agent's instructions and only its tool groups listed.
  (Overrides item 2 of the previous section.)
- **Pipeline preamble:** stays. With `allTasks = [task]` it reads "step 1 of 1"; its rules
  (do only this task, give a complete output, name saved files) are reasonable agent
  rules anyway.
- **`res` is a stand-in object** with a `write()` that reads each SSE line and decides:
  `confirm_command` → forwarded to the chat's stream unchanged (approvals must reach the
  user; `requestConfirmation(conv.id, …)` is resolved by the chat's confirm route as
  usual); `tool_use` / `tool_status` / `reasoning` → forwarded as progress under the agent
  call; `content`, `usage`, `tool_content` → dropped (the result comes back as the return
  value). This replaces item 4 of the previous section.
- **Limits of not touching it:** the tool limit is prompt-only; the model could still call
  a tool it wasn't shown. A hard limit would go in `executeTool()` (`tools/index.js`), not
  in the task processor. The agent plugin imports from `routes/`, which is unusual but
  works.

## Decision 2026-12-08: an agent is isolated, enforced in code

Requirement (user): an agent must not be able to run a tool it was not given, whatever it
writes. The prompt-only limit above is not enough. Design, still without touching
`taskProcessor.js`:

*The `AsyncLocalStorage` mechanism below is superseded: the allow-list travels in the
`context` argument (Decision 2026-12-09). The rest of this section stands.*

- **Scope travels with the call, via Node's `AsyncLocalStorage`.** `tools/index.js` holds
  one `toolScope = new AsyncLocalStorage()`. The agent tool runs
  `toolScope.run({ agent: name, allowed: Set(tools) }, () => processOneStep(...))`.
  Every `executeTool()` called anywhere inside that run, however deep, sees the store; calls
  outside it see nothing. So no conversation id, global flag or task-processor parameter is
  involved, and a sibling tool call the main chat made in the same round is unaffected
  (a per-conversation flag would have blocked it).
- **The check in `executeTool()`**, after the name is resolved (the fuzzy auto-correct at
  `tools/index.js:1576` could otherwise turn an unknown name into a real tool outside the
  scope): not in `allowed` → `{ error }` naming only the agent's tools. The "Unknown tool"
  error must also list only the agent's tools, not every tool.
- **What that blocks:** tools not selected; `agent` itself (no nesting for now; selectable
  later, see "Shared picture"); `conversation_read` (the main conversation
  is not the agent's to read) unless selected.
- **What it cannot block:** a selected tool that can do anything. `run_python`,
  `source_run` reach the network, files and other services by themselves. Picking one gives
  the agent that power, whatever else is unselected. The card should say so next to them.
  **Accepted by the user (2026-12-08):** that access is granted explicitly by selecting the
  tool, and that is OK for now.
  Approvals still apply inside the agent (same `confirmFn` path, Autorun rules unchanged).
- **Tests:** a scoped run refuses an unselected tool, a fuzzy name that resolves outside
  the scope, and `agent`; two calls running at once, one scoped and one not, each get their
  own answer.

## Shared picture (confirmed 2026-12-08)

- To the main chat an agent call **is a tool call**: `agent { name, task }`, it waits,
  gets one result back, carries on. Same parsing, parallel cap, logging, approvals.
- Inside, each agent runs **its own tool loop** (`processOneStep`): its own prompt, its own
  context, only the tools selected for it (enforced by `toolScope`), its own round limit.
  Nothing of its context reaches the main chat except the result.
- **Agents calling agents (later):** `agent` becomes a tool you can select for an agent.
  The scope nests by itself (`toolScope.run` inside `toolScope.run`). To decide then:
  - an inner agent's tools limited to the **intersection** with its caller's, so it cannot
    pass on more than the caller was given (recommended);
  - a depth limit (e.g. 2) and no cycles (A → B → A), checked from the scope chain;
  - everything still runs one after another on the one slot, and each level's wait adds
    to the user's wait.

## Configuring agents (proposal 2026-12-08)

### One file per agent: `data/agents/<id>.md`

```markdown
---
name: researcher
description: Searches the web and reads up to 5 pages; returns a short summary with sources. Use when a question needs more than one or two pages.
tools: [web_search, web_fetch]
enabled: true
maxRounds: 12
resultChars: 4000
created: 2026-12-08T10:00:00Z
updated: 2026-12-08T10:00:00Z
---
You research one question on the web.
- Search first, then read the most relevant pages (at most 5).
- Answer with: a summary of 5–10 lines, then "Sources:" with one URL per line.
- Say plainly what you could not find. Never guess.
```

- **`name`** — what the main chat passes as `agent { name }`. Lowercase, `[a-z0-9_-]`,
  unique; the id is the file name.
- **`description`** — the advertisement: the only thing the main chat sees. Required,
  capped (~250 chars), because it sits in every main prompt. It should say *what it does*,
  *what it returns* and *when to use it*.
- **body = the agent's prompt** — its role and rules. Required.
- **`tools`** — the allow-list, by **tool name** (not plugin group: finer, and a group
  can gain tools later that you never approved). Later an agent's name goes in this same
  list (`tools: [web_fetch, agent:researcher]`) — one list, one check.
- **`enabled`**, **`maxRounds`** (default 12, below the chat's 20), **`resultChars`**
  (cap on what returns to the main chat; default 4000). Later: `backend`.

Same pattern as Memories: hand-editable, no database, readable in git diffs if wanted.

### What the system adds by itself (the author never writes it)

The agent's system prompt = the author's prompt + the tool-call format section + the
descriptions of **its** tools only + the pipeline preamble (`processOneStep` adds it) +
the `[Now:]` stamp. The author writes the role, not the plumbing.

### What the main chat sees (`promptTail`, end of the system prompt)

```
## Agents
Call an agent with the "agent" tool: {"name": "<agent>", "task": "<everything it needs to know>"}.
The agent sees only the task you write — not this conversation.
- researcher — Searches the web and reads up to 5 pages; returns a short summary with sources. Use when a question needs more than one or two pages. (tools: web_search, web_fetch)
```

The tool names are appended automatically, so the advertisement cannot claim more than the
agent can do. Only enabled agents whose tools are all available are listed.

### Editing: an Agents card (Plugins panel)

- **List** (the Memories list element): name, description, tools as chips, enable switch,
  ✕ delete (two clicks).
- **Edit form**: name, description (with a character counter), prompt (large box), and a
  **tool picker**: checkboxes grouped by plugin, `run_python` / `source_run` marked
  "open access", tools of a disabled plugin shown grey with "plugin off". Later an
  "Agents" group in the same picker.
- **Save** validates and writes the file; the main prompt changes only from the `## Agents`
  block on (KV prefix kept).

### Checks on save and at load

- name valid and unique; description and prompt not empty; description under the cap;
- every tool exists (unknown → saved but flagged amber, the agent not listed until fixed);
- a tool whose plugin is off → agent flagged "unavailable" and not listed;
- later, agents in `tools`: the agent exists, no cycles (the plugin loader's DFS
  three-coloring already does this for dependencies — reuse it), depth limit.

### Later

- "Create an agent for …" in chat: the model drafts the file, saved only after the same
  editable approval prompt Mail drafts use.
- Per-agent `backend` (local / Claude).

## Agreed 2026-12-08: one Agents card

*Editor part superseded: the editor is a top-level panel (see Status). The card keeps the on/off switch.*

- One card, **Agents**, in the Plugins panel. Its slider turns the whole plugin on/off
  (off by default); each agent in its list has its own enable switch.
- The card lists every agent; click one to edit it in a form (name, description, prompt,
  tool picker), or **New agent** for an empty form. Save writes the file.
- Storage: `data/agents/<id>.md` — one file per agent, inside the app's `data/` folder.
- New front-end work: a card element with a list of rows plus an edit form (today's card
  fields edit plugin settings; the Memories list only shows and deletes). The largest UI
  piece of the feature.

## Decision 2026-12-08 (final on the engine): new code only, task processor 100% untouched

The user: do not change anything in `taskProcessor.js` — not even `export`. It stays fully
isolated and may be removed one day. This **supersedes** "the pipeline step runner already is
the agent runner" and "leave the task processor as it is" above.

- **New module `src/services/agentLoop.js`**: its own tool loop, written fresh. It may
  copy logic from `processOneStep` (read, not import) and uses only the shared helpers in
  `services/` and `tools/` (`streamChatCompletion`, `parseSSEChunks`, `parseToolCalls`,
  `capToolCalls`, `executeTool`, `countPromptTokens`, `trimOldToolResults`,
  `fitToolResultsToContext`, `hitCompletionCap`, `requestConfirmation`, …). It imports
  nothing from `routes/`.
- **What this gains over reusing `processOneStep`:**
  - per-agent `maxRounds` works directly (the open question about a call budget is gone);
  - no pipeline preamble: the agent's prompt is the author's prompt + the tool section;
  - events go to a callback (`on: { reasoning, toolUse, status, confirm }`), never to
    `res`, so no stand-in object is needed;
  - it can include the chat loop's safety net (a tool call left in the final text);
  - it is built testable from the start: completion function and tools injectable, so
    `npm test` covers it with a fake llama-server.
- **Cost:** a third copy of the loop pattern (~300–400 lines + tests). Accepted: the task
  processor may go away; if it does, this module is the clean one to keep, and the chat
  loop could move onto it later.
- **Unchanged:** the tool limit stays in `executeTool()` (now via `context.allowedTools`)
  (`tools/index.js`, not the task processor); file format, card and advertisement as
  agreed.

## Decision 2026-12-08: per-agent model is a required future feature

The user: each agent will need its own model: small cheap ones for simple work (ranking,
sorting, classifying), or the reverse, a very expensive one for hard problems. Not in the
first version, but designed for now.

- **Not `backend: local | claude` but `model: <profile>`**, naming an entry in a model
  registry (e.g. `data/models.json` or `.env`), because there will be more than two:
  - several llama-servers (URL + port each), e.g. a small model on a second card next to
    the 27B on the 5090: agents on it would not wait for the main slot;
  - several Claude models, from the cheapest to the most expensive.
  A profile: `{ id, kind: llama | claude, url | model, label, note }`. No `model` in an
  agent file = the main chat's model.
- **What this means for `agentLoop.js` now:** it never reads `config.llm.backend`. It takes
  an injected **LLM client**: `{ stream(messages, opts), countTokens(messages),
  contextLimit(), toolFormat(), label }`. In v1 there is one implementation, "the main
  chat's model". Later each profile builds its own client. The same seam gives the tests
  their fake model, so it costs nothing extra now.
- **Shared code it will need later** (`services/llm.js`): a per-call target instead of the
  global setting: `streamChatCompletion`, `countPromptTokens` (`/tokenize` is llama-only;
  Claude → estimate or the API's count), tool format (`/props` per llama URL; Claude
  `json`), context limit (llama `/slots` per URL; Claude from the model). Every current
  caller passes nothing and keeps its behaviour.
- **Card:** a model select per agent; a Claude profile shows "sent to Anthropic, paid per
  call" next to it, as Mail and Memories do.
- **Note:** a "ranking" model in the reranker sense (llama-server `/rerank`) is not a chat
  model and cannot run a tool loop. A small chat model that ranks by instruction can.

## Idea 2026-12-08: Agents as a top-level entry, not only a card

The user (comment, not decided): agents are important enough for their own top-level
entry, maybe an icon rather than a menu word.

Decided 2026-12-08: the panel. Opinion recorded:
- **Fits better than a card.** Agents are things the user writes (like Prompts, Sessions,
  Templates), not plugin settings. And the editor needs room: a large prompt box and a
  picker over ~40 tools grouped by plugin, which is cramped in a card in the grid.
- **Shape:** an icon in the top bar's status row, like the Llama Dashboard chip, opening a
  full-area panel: agent list on the left, editor on the right. The icon can carry state:
  number of enabled agents, and a pulse while an agent is running in the current turn
  (which agent, how many tool calls so far).
- **Underneath it stays a plugin:** the on/off slider stays on the Plugins card (off by
  default), the plugin registers the `agent` tool and the `## Agents` prompt block. The
  panel is only the editor; the card can link to it.
- **Build it once:** the list + edit form is new UI either way, so building it as the
  panel from the start avoids writing it twice. Same pattern as `llama-dashboard.js`:
  its own plain script, loaded after `app.js`.

## Status (2026-12-08 — see the top of this file for the current state)

Settled: agent = delegate, not a persona switch · Plugins card holds only the on/off switch ·
`taskProcessor.js` not touched at all · agents run in a new `services/agentLoop.js` ·
tool limit enforced in `executeTool()` via `context.allowedTools` · per-agent model later, through
an optional `target` on the existing `services/llm.js` functions (2026-12-09).

Decided 2026-12-08:
- **Editor: top-level icon + full panel** (not the Plugins card). Space: an icon in the
  top bar's status row next to the Llama Dashboard chip, so no new menu word is needed.
- **First agent: the web researcher** (`web_search`, `web_fetch`), used to measure whether
  delegation helps (route logs: do research turns stop reaching the wind-down; answer
  quality the same).

Nothing open; next step is implementation.

## Decision 2026-12-09: agents are workflow architecture, not a research feature

The user: the goal is not a research agent. An agent can be anything — even one that exists
only to talk to a different model, or to do one simple task. It is a workflow building block.

What this changes:
- **No "does research delegation pay off" gate.** The old step 6 (measure research turns,
  stop if no gain) judged the whole feature by one use. The route logs of 2026-12-06..09
  also show little context pressure on the 131K window (largest chat turn peaked at 29K, no
  wind-down), so that measure would say little. The researcher stays the first example and
  a smoke test, not the justification. The question set drafted for the baseline (world
  headlines from six outlets; why AMD/NVDA fell this week; Qwen4-35B-A3B GGUF sizes vs 32 GB;
  Ukraine news from three named outlets; the control "when was Qwen4-35B-A3B released?") is
  kept as test material.
- **An agent with no tools is valid.** `tools: []` → its prompt has no tool section and the
  loop is a single completion. `agentLoop.js` must handle that path, not just tolerate it.
- **Per-agent model moves up.** "Talk to a different model" is a core use, so the model
  profile is part of the first usable version, not a later feature. The injected LLM client
  stays the seam; v1 ships the main model plus at least one other profile.
- **The editor panel is not conditional** on a measurement any more: building agents is the
  feature.

## Decision 2026-12-09: each agent picks Claude or Local; OpenAI later

v1 model choice per agent: **Local** (llama-server) or **Claude**; the user plans to add
**OpenAI** later, so the profile `kind` is an open list, not a boolean.

- Today `services/llm.js` already speaks both, but chosen by the global `config.llm.backend`
  (`streamChatCompletion`, `collectChatCompletion`, `parseSSEChunks`, `countPromptTokens`,
  `modelSeesImages` all branch on it). The work is a **per-call target**: the same functions
  take an optional `target` (`{ kind: 'llama', url } | { kind: 'claude', model }`), and with
  none they read the global setting exactly as now, so no existing caller changes.
- Profile = `{ id, kind, label, url? , model?, note? }`. v1 needs no registry file: two
  built-in profiles, `local` (the `LLAMA_URL` server) and `claude` (`CLAUDE_MODEL`), plus
  `main` = whatever the chat uses. A registry (several llama URLs, several Claude models,
  OpenAI) comes with the OpenAI work.
- Adding OpenAI later = one more `kind` in the transport (request shape, SSE parser, token
  estimate, context limit, tool format `json`), nothing in `agentLoop.js`.
- Per kind, what the agent loop asks the client for: context limit (llama `/slots`; Claude
  from the model), token count (llama `/tokenize`; others an estimate), tool-call format
  (llama from `/props`; Claude `json`), and whether it sees images.
- An agent on Claude while the chat runs locally sends that agent's task and tool results
  to Anthropic: the editor says so next to the choice, as the Mail and Memories cards do.

## Parked idea (separate project): a ranking / selection tool

Raised 2026-12-08 while discussing per-agent models. A tool that takes a query and many
options (search results, book sections, letters, products) and returns them ranked, or the
best one. Natural backend: a small **reranker** model behind llama-server's `/rerank`
endpoint, which is not a chat model, so this is a tool, not an agent. Likely consumers:
Books search, choosing which web results to fetch, Mail. Not part of the Agents work.

## Decision 2026-12-09: the allow-list travels in `context`, not `AsyncLocalStorage`

`executeTool(name, args, context)` is called only by the tool loops (4 calls in
`conversations.js`, 2 in `taskProcessor.js`); no tool calls another tool through it. The
agent loop builds its own `context`, so it passes the agent's tools there:
`context.allowedTools` (a `Set`) and `context.agent` (the name, for the error text).
`executeTool()` refuses a name outside the set, after the auto-correct resolved it.

- Per call, like the scope was: a tool the main chat runs in the same round has its own
  context without `allowedTools` and is unaffected.
- No shared storage: no `AsyncLocalStorage`, nothing created even lazily, so the non-agent
  path gains one property check and nothing else. The user: good FP practice not to use
  shared storage.
- Given up: a guarantee for code that would call `executeTool()` from inside a tool. None
  exists. When agents call agents, the inner loop builds its context from the outer one
  (tools = intersection with the caller's) explicitly, and a test covers it.
- **To review before either of these is built** (user, 2026-12-09; not an issue today):
  - **Agents calling agents.** The allow-list holds only because each loop builds the
    context it passes. Check that every nested path passes the caller's limits on, or
    revisit a scope that travels with the call.
  - **A batch tool** (one tool that runs other tools). It would call `executeTool()` from
    inside a tool, the case this approach does not cover: it must hand on the context it
    was given, never build a fresh one.
  Built in step 1 (`63d6df6`): `resolveAgentTool()` + the `context.allowedTools` check in
  `executeTool()`, tests in `test/agentToolScope.test.js`.

## Decision 2026-12-09: no LLM client object — an optional `target` on `services/llm.js`

Supersedes the "injected LLM client" of the per-agent-model decision. `services/llm.js`
already is the client for both kinds of model; a wrapper object forwarding to it would be a
second layer over the same code (user: "this smells like code redundancy"). What was missing
is a parameter: every branch read the global `config.llm.backend`.

- `streamChatCompletion`, `collectChatCompletion`, `countPromptTokens`, `modelSeesImages`
  and `toolFormat()` take an optional `target` — `{ kind: 'llama' | 'claude', model? }`.
  No target = `config.llm.backend` (and `config.claude.model`), so the top-level chat, the
  pipeline and every other caller pass nothing and behave exactly as before.
- An agent passes its own target; the chat's is the selected model, `config.llm.backend`.
- `parseSSEChunks(response, backend)` was already per call (the stream result says which).
- Tests fake the model by giving the agent loop its functions as arguments, defaulting to
  the real ones — no client type needed for that either.
- Not yet: a llama `url` in the target (one llama-server for now), OpenAI. (The context limit
  per target is done: the ModelClient migration's `contextLimit()` — llama = the slot's `n_ctx`,
  Claude = `CLAUDE_MAX_CONTEXT`.)
- When OpenAI comes, the `if (kind === 'claude')` branches become three-way in five places:
  that is the moment to fold them into one per-kind table inside `llm.js`, not before.

## Idea 2026-12-09 (later, not now): `ModelClient` per model type

The user: token counting should not depend on model-specific tricks scattered through the
code. Ideally one way to count prompt tokens for every model; if counting has to be
model-specific, it belongs to an adapter for that model type.

- **Shape:** an abstract `ModelClient` with one subclass per model type (`LlamaClient`,
  `ClaudeClient`, later `OpenAIClient`), each implementing the same methods:
  `countTokens(messages)`, `stream(messages, opts)`, `complete(messages, opts)`,
  `contextLimit()`, `toolFormat()`, `seesImages()`, `parseStream(response)`.
- **Counting per type today:** llama = `/tokenize` (exact, the loaded model's tokenizer);
  Claude = chars ÷ 3.5 estimate (Anthropic's count-tokens endpoint would make it exact);
  OpenAI = its own tokenizer. In a subclass each lives in one place instead of an `if` in
  `countPromptTokens()`.
- **How this fits "no LLM client object" above:** that rejected a wrapper *forwarding to*
  `llm.js`, i.e. a second layer. This is `llm.js` itself restructured: the subclasses
  replace the `if (kind === 'claude')` branches, and `target` becomes "which client". It is
  the per-kind table, written as classes.
- **Plan:** `docs/dev/MODEL_CLIENT.md` (phases 0–6, inventory of every model-specific place).
- **When:** decided 2026-12-09 — `ModelClient` is introduced when the ChatGPT / OpenAI
  interface work starts, as its first step, before any OpenAI code. It touches code the chat
  runs on, so it needs its own step and tests that compare before and after.

## Build plan (revised 2026-12-09, Agents paused)

Done on `dev2`:
1. **Tool allow-list** — `resolveAgentTool()` + the `context.allowedTools` check in
   `executeTool()` (`63d6df6`, `a5c80f4`, tests `test/agentToolScope.test.js`). `null` = no
   limit (chat, pipeline), empty set = no tools.
2. **Per-call model** — the optional `target` on `services/llm.js` (`2d4348e`). **Superseded by
   ModelClient**: the migration turns `target` into `clientFor(target)` and retires the free
   functions.

Then the ModelClient migration (`docs/dev/MODEL_CLIENT.md`, phases 0–4 and 6, done 2026-12-09).

3. **`services/agentLoop.js`** (done 2026-12-09) — `runAgent(agent, task, { context, model,
   signal, onEvent, slotId })` → `{ text, truncated, toolUses, rounds, ended, usage,
   promptTokens, contextLimit, missing, error? }`; never throws (errors and Stop come back as
   `ended: 'error' | 'aborted'`). Built on the client only: `refreshToolFormat`, `promptRules`,
   `contextLimit`, `countTokens`, `stream`, `hitCompletionCap` — no backend checks
   (`modelClientRule.test.js` scans it). Agent prompt = its own text + "your answer goes back to
   another assistant" + — only with tools — the call format, its tools (`describeTools()` in
   `tools/index.js`, the chat prompt's line format) and the tool rules; no date (the stamp rides on
   the task). Limits as the pipeline (4 parallel calls, 3 identical repeats, 3 repairs, wind-down at
   80% with result trimming) but `maxRounds` default 8 (1–20) and `resultChars` default 8,000
   (500–40,000). The tool context carries the caller's `conversationId`, `session`, `autorun`,
   `cite`, `confirmFn` (approvals reach the user), plus `model` (the agent's client),
   `allowedTools` and `agent`. `agent` is dropped from any allow-list (no nesting). A listed tool
   whose plugin is off is reported in `missing`; with none left the agent runs as a no-tools one.
   Route log `loop: 'agent'`, `step` = the agent's name.
   **Slots** (any layout): the agent names no slot (`slotId: null`) — llama-server picks a free one
   or queues — and budgets against `contextLimit({ slotId: null })`, the smallest window on offer,
   so the wind-down fires before whichever slot it lands on. Naming the chat's slot would be wrong
   on a multi-slot server; a slot of its own cannot be reserved (slots belong to conversations and
   may be pinned). Several agents in one round run side by side and queue on fewer slots.
   Measured on the one-slot 128K server (Qwen4-35B-A3B, XML calls): a ~6.7K-token chat prompt in
   slot 0, then an agent with `current_datetime` + `llm_status` (both in one round, answered in 2
   rounds, 22 s) and a no-tools translator, then the chat prompt again: **4 of 6,739 tokens
   re-processed** — llama-server restored the chat from its prompt cache. Not yet measured: a
   chat prompt beyond the prompt-cache limit (8 GB by default). Multi-slot: measured 2026-12-10,
   see "Measured 2026-12-10" under step 6.
   Tests: `test/agentLoop.test.js` (fake client, fake executor).
4. **Agent store + REST** (done 2026-12-09; REST moved here from step 6 so every way an agent
   changes — panel, hand-edited file, later chat — goes through the same checks).
   `services/agents.js`: one file per agent, `data/agents/<id>.md`, frontmatter `name`,
   `description`, `model`, `tools` (comma list), `maxRounds`, `resultChars`, `enabled`, `created`,
   `updated`; body = the prompt. The id is the file name, fixed at creation (a rename keeps it).
   `model` is `main` (no target: the chat's model when the agent runs) or the id of a Models entry
   (`.models`, the ids come from `backendOptions()`); `runnableAgent()` turns it into `target: { id }`.
   2026-12-13 (Models): `llama` / `claude`, the values saved before, are aliases of the first entry of
   that type (`modelIdFor()`, an option's `aliases`) and are saved as that entry's id on the next
   save. An id this machine's Models lacks (an agent committed on another machine) keeps its value,
   is an error ("not in Models on this machine"), so the agent cannot run, and the editor shows it
   as a selected "not in Models" option rather than falling on Main. Never another model instead:
   a hosted model in place of a local one would send the task somewhere the author did not choose.
   `validateAgent()` (pure): **errors refuse a save** — name (1–40, letters/digits/space `-_.`,
   unique ignoring case), description (1–500, one line), prompt (1–20,000), model unknown, a tool
   that exists nowhere, `agent` as a tool, limits out of range; **warnings are stored and shown** —
   a tool whose plugin or switch is off now, a backend not configured. A hand-edited file with
   problems is listed with its errors, never dropped. Form defaults (`NEW_AGENT_DEFAULTS`) fill only
   a new agent's missing fields. `toolCatalog()` (`tools/index.js`) lists every tool of every
   plugin file, loaded or not, with `available`.
   REST (`routes/agents.js`, `/api/agents`): GET list (no prompt, `promptChars`), POST create (201),
   GET `/options` (model choices with `configured` and `dataRecipient`, tools, defaults, limits),
   GET / PATCH / DELETE `/:id`; 400 → `{ error, errors: [{ field, message }] }`, 404 unknown id
   (ids are checked before any path is built). Checked on a private instance against the real
   registry: 3 model choices, 28 tools (the off plugins' marked), the whole create → rename →
   change model → delete cycle. Tests: `test/agents.test.js` (temp directory, fake catalog, HTTP).
   First agents (the researcher, a no-tools one on another model) are made in the panel or by hand,
   not shipped as files.
5. **`plugin-agents.js`** (done 2026-12-09) — group `agents`, off by default. `agent { name, task }`
   → `{ agent, answer, rounds, toolCalls, ended, failedCalls?, truncated?, toolsUnavailable?,
   note?, _markdown }` or `{ error }`. `_markdown` = a step list (tool, short arguments, ok / ⚠ failed
   / denied / fallback, ≤ 15 lines), shown under "Used agent" — the chat's model reads it too, so it
   is kept short; the agent's full tool results never enter the chat's context. The whole result is
   stored on the message like any tool use (`conversation_read`, Troubleshoot reach it).
   - **Offered**: the `## Agents` promptTail lists only agents that can run now
     (`unavailableReason()`: enabled, no errors, every tool available, model configured), tool names
     appended automatically, "runs on <backend>" for a non-main model; no agents → no block, so the
     prompt is unchanged. Rules in it: only when the task fits, the agent sees only `task`, check
     its answer, independent agents may run in one round.
   - **Model `main`** = `context.model`, the client answering this turn (not the switch's current
     value); a Models id → `clientFor({ id })`.
   - **Approvals**: the caller's `confirmFn`, text prefixed `Agent "<name>" asks:` (an editable
     prompt's `intro` too); Autorun passed on unchanged, so tools that always ask still ask.
   - **Stop**: `watchTurnCancel(conversationId)` in `tools/index.js` — `cancelConfirmation()` runs
     when a turn's connection closes in both the chat and the pipeline, and now also aborts the
     watchers. The chat loop is not changed. (Since 2026-12-15, #41: in the chat it runs on Stop —
     `POST /:id/stop` — not when the page's connection closes, so a reload no longer ends agent runs;
     the pipeline the same way.)
   - **No nesting**: refused when the context carries an agent's allow-list.
   - Live progress: not through the chat loop (it gives a tool no channel to the page) but through
     the agents' own channel — step 5b.
   - Measured 2026-12-09 on a private instance (one slot, Qwen4-35B-A3B): one chat turn called the
     Researcher (web_search + web_fetch, 6 rounds, 9 calls; every web_search failed with HTTP 401 —
     the extension was on the main app, the HTTP search key was refused — and the agent said so and
     fetched nodejs.org / GitHub directly) and then a no-tools Translator on `llama` (1 round, 5.8 s);
     the chat's answer credited both and carried the caveat. Turn total 2 min 4 s. A turn stopped
     during an agent run: the run ended at the stop, the slot idle 2 s later, the message stored
     `Stopped before the agent answered.`
   Tests: `test/agentTool.test.js` (fake store and run; the cancel hook).
5b. **Observable and traceable runs** (done 2026-12-09; chosen over a `sendSSE` line in the chat
   loop, which would have edited both loops, shown nothing for agents in pipeline steps and kept
   nothing afterwards). `services/agentRuns.js`: every `agent` call is a run — id, conversation,
   agent, model (kind, label, name), task, status `running | done | failed | stopped`, and events
   from `runAgent()`'s `onEvent`: `round_start` (prompt tokens, window, `model.serverLoad()` —
   slots in use, from the 3 s slot poll, a new ModelClient method: llama → `{ busy, total }`, an API
   → null), `first_token` (`waitMs`: queued or reading the prompt), `round_end` (ms, tokens, tok/s,
   prompt tokens processed / cached), `tool_start`, `tool_use` (ms, outcome ok / failed / denied /
   fallback, result clipped to 4,000 chars), `status` (wind-down), `end`. Reasoning tokens are not
   recorded. In memory: running runs + the last 50 finished; each finished run is one line of
   `logs/agent-runs_YYYY-MM-DD.jsonl`. The tool result and its step list carry the `runId`.
   REST: `GET /api/agents/events` (server-sent events; a `snapshot` of running runs, then every
   event without result text; 25 s heartbeat), `GET /api/agents/runs` (`?conversation`,
   `?running=1`), `GET /api/agents/runs/:runId`. Agent ids `options` / `events` / `runs` get a
   `-agent` suffix. Page: `public/js/agent-runs.js` (plain script after app.js) opens the stream
   and draws each run in its turn's assistant bubble, found through app.js's `liveStreams` — so it
   follows the conversation when you switch away and back, and works for pipeline steps; the
   block counts seconds, shows "waiting for the first token — Ns · server slots in use: b of t"
   (stated as a reading: the poll is up to 3 s old and may count the run itself), "writing — Ns",
   and each tool call as it starts and ends; when the turn ends the answer is re-rendered from the
   server and the stored "Used agent" details take its place. The chat loop and the pipeline are
   not changed. Seen in Chrome on a private instance (one slot, Qwen4): the block appeared with
   the first round, listed four fetches as they finished, read "✓ Agent Researcher finished · 3
   rounds · 4 tool calls · 56s"; the run record showed round 3 = 33 s of writing (2,217 tokens at
   73 tok/s), waits 0.9–5.1 s, 8,121 of 10,667 prompt tokens from the cache. Tests:
   `test/agentRuns.test.js` (record, log, pruning, the stream over HTTP),
   `test/agentRunsPage.test.js` (the page's pure part in a vm).
6. **Agents panel** (done 2026-12-09) — `src/public/js/agents-panel.js`, a plain script with inline
   styles after `agent-runs.js`, behind a chip (`#agents-toggle`) right of the Llama Dashboard chip;
   one overlay at a time (opening it closes Plugins and the dashboard, and they close it).
   - **Agents tab**: list (model, tool count, and why the chat does or does not offer it — "offered to
     the chat", "switched off", the first error or tools/model warning; "ready — offered once the
     plugin is on" while the plugin is off) + editor over `/api/agents` and `/api/agents/options`:
     name and description with counters against the store's limits, model select (a backend that is
     not set up says so; one with a `dataRecipient` gets "This agent's task, prompt and tool results
     are sent to …" under it), tool rounds and answer length with their ranges, tools grouped by
     plugin (usable groups first; a tool of an off plugin greyed with "plugin off", `run_python` /
     `source_*` writers marked "open access"; a stored tool that no longer exists is listed as
     "unknown" so it can be unticked), prompt, On. The server's 400 `errors` are shown under the
     fields they name, stored warnings likewise. Unsaved changes: a "Discard them / Keep editing"
     prompt before switching agents, Revert, Ctrl+S saves, a leave-page warning. Delete takes two
     clicks (armed for 4 s). A banner with **Turn it on** while the Agents plugin is off.
   - **Runs tab**: `/api/agents/runs` as a table (status, agent, start, time, rounds, tool calls with
     failures, model, task) and, on click, `/runs/:runId`: task, answer, and a timeline — each round's
     prompt size against the window and the server's slots in use, the wait for the first token
     (amber over 10 s), generation speed, prompt read vs cached, each tool call with its arguments,
     outcome, time and size, its stored result folded. Polled every 2 s while a run is going, 10 s
     otherwise, and refreshed when `agent-runs.js` announces a start or an end
     (`agent-runs-change` event on `document`), which also pulses a dot on the chip.
   - Pure helpers on `window.AgentsPanel` (form ↔ REST body, unsaved-change check, tool grouping,
     errors per field, offer line, run timeline), tested in a vm: `test/agentsPanel.test.js`.
   - Checked in Chrome on a private instance: an empty create showed the field errors; an agent
     created with two tools, the unsaved-change prompt, Revert, the plugin switched on from the
     banner; a chat turn ran it (2 rounds, 2 calls, 15 s) while the chip dot pulsed and the Runs
     timeline showed both rounds (849 / 523 ms to the first token, 865 of 1,117 prompt tokens cached
     in round 2); Delete. Not exercised there: a remote model choice (no Claude key on that instance).
   - **Tell the agent its limits** (same day, per-agent switch `tellLimits`, default on — also for
     files written before it): adds a `## Your limits` section after "Your role here" (`limitsSection()`
     in `agentLoop.js`): the answer length with a target of 80% of it ("cut at 8,000 characters,
     keep it under about 6,400; most important part first, say what you left out") and, with tools,
     the tool rounds. Off: the limits still apply, the agent is not told. Either way an answer over
     the length is now cut at the last line break before it (when that keeps at least half), and
     the notice says how much was kept. Why: the first user-made agent (CNN headlines, 8,000) wrote
     8,059 chars and was cut inside a headline; its prompt never named the limit.
   - **Think** (same day, per-agent switch `think`, default **off**): `ModelClient.canThink()` says
     whether a request can switch the model's reasoning, and `request()` / `stream()` take a
     `thinking` option (left out = the model's default, so the chat and pipeline are unchanged).
     llama: `canThink()` is true when the loaded chat template reads `enable_thinking` (read with
     the tool-call format from `/props`), and the option becomes `chat_template_kwargs.enable_thinking`.
     Claude: false — the Claude client never asks for thinking, so its agents already run without
     it. An option, not an `enableThink()` setter, because one client object serves the chat and
     every agent at once. `GET /api/agents/options` re-reads the models first and gives each choice
     `canThink`; the editor's checkbox can be ticked only then (the note says why not). Why: the CNN
     headlines run spent half its 4,546 written tokens on reasoning. Measured on Qwen4-35B-A3B:
     the same 4-headline sort took 3.2 s with 0 chars of reasoning off, 7.5 s with 421 on — and
     off it filed a foreign-news item under Politics. Run timelines show the reasoning per round.
   - **Prompt form, routing lines, presets, preview** (same day). The Prompt box became a form —
     **Role**, **How to work**, **What to return** — stored as `## Role` / `## How to work` /
     `## What to return` sections of the prompt body (`composePrompt()` / `parsePrompt()` in the
     panel; a body that is not made of those sections only opens as free text). **Free text** mode:
     switching from the form carries everything typed over as that sectioned text; switching back
     splits it, or puts it all under How to work with a note. The chat's routing got two optional
     one-line fields beside "What it does" (the description): **Use it when** and **Not for**
     (`useWhen`, `notFor`, ≤150 chars, in every chat prompt), rendered in the `## Agents` line as
     `Use when: … Not for: …`. **Start from** five presets for a new agent (Page reader, Web
     researcher, Extractor / list maker, Translator, Summarizer), each filling every field — the
     researcher with Think on, the others off. **Preview prompt**: `POST /api/agents/preview` builds
     the system prompt from the unsaved fields with the run's own `buildAgentPrompt()` and the chat's
     line with `agentsSection()`, stored nowhere. The preview showed the tool-call format section was
     the chat's, its examples calling `run_python` and `web_search` for an agent without them; it is
     now `agentToolProtocolSection(fmt, tools)` (`toolFormat.js`): the same text with every example
     built from the agent's own tools (`describeTools()` returns their parameters; a parameter named
     url / query / code / command / path / text / task gets a plausible value, others `…`). The
     chat's `toolProtocolSection()` is unchanged, so its KV prefix is too.
   - **No-tools safeguards** (same day). The user's "CNN HEADLINES" was saved with no tools and a
     prompt saying "fetch URL: cnn.com"; asked for breaking headlines, it answered (correctly) that
     it could not fetch anything. Now: (1) an agent with no tools gets `NO_TOOLS_LINE` in its prompt
     ("You have no tools: you cannot fetch pages, search or look anything up…"); (2) `validateAgent()`
     stores a `prompt` warning when a no-tools agent's description or prompt matches
     `NEEDS_TOOLS_RE` (fetch, search, look up, browse, download, web page, website, URL, an address,
     a `name.com`-style domain). It is a warning, not a block: the agent is still offered (only
     `tools` / `model` warnings stop that), the list marks it amber "offered — but it has no tools for
     what its prompt asks", and the editor shows the same warning live under Tools as you type
     (`noToolsWarning()`, the same expression, checked equal in the tests). No preset trips it.
   - **Claude thinking per model** (same day). A CNN HEADLINES run on Claude Sonnet 5.5 with Think
     off billed 2,311 output tokens for ~700 tokens of answer and waited 9 s before round 2's first
     word: the client sent no `thinking` setting and Sonnet 5.5 thinks by default. `claude.js` now
     has a per-model table (`thinkingRule()` / `thinkingParam()`): Sonnet 5.5 off =
     `{type: "between_tools"}`, Haiku 5.5 off = `{type: "disabled"}` (both `canThink()`), Opus 5.5 /
     Fable 5.x / Mythos 5.x cannot be switched off (`alwaysThinks()`: the editor shows Think on and
     fixed). On = `{type: "adaptive", display: "summarized"}`, and summarized thinking arrives as
     `reasoning_content` (counted in the run). A model missing from the table gets no setting, as
     before — the wrong one is a 400. Chat, pipeline and `complete()` send nothing, so their requests
     are unchanged. Not yet run against the API: the settings come from Anthropic's reference.
   - **Measured 2026-12-10** (RX 9060 XT 16 GB, Qwen4-35B-A3B UD-IQ2_XXS, `q8_0` KV, MTP draft 3,
     `-c 131072`; `~/run_qwen2.sh` = `run_qwen4.sh` with `NP` slots). This llama.cpp build splits
     `-c` between the slots (`kv_unified = 'false'` at startup): `-np 2` → 2 × 65,536,
     `-np 3` → 3 × 43,776, with the same KV memory as one 128K slot (llama-server ~14.6 GB of VRAM
     at `-np 2`). The CLAUDE.md "shared pool by default" note was measured on another build.
     - **CNN HEADLINES on one slot**, after the prompt rewrite and with `web_fetch` ticked: 18.1 s,
       2 rounds, 592 output tokens, 25 headlines — the first run (prompt without a list limit,
       Think off) took 69.4 s and 4,546 tokens for ~70 items. An 8-tool-round limit was cut to 3.
     - **2 slots:** the chat on slot 0 (11.6K prompt), the agent on slot 1 (server-picked;
       `load` 1 of 2 busy at its start), budget 65,536; 18.7 s, 84 tok/s — the same as on one
       slot. The chat's next round processed 929 tokens (the agent's answer) and took 11,732 from
       its cache.
     - **3 slots, two agents in one round** (CNN HEADLINES + BBC HEADLINES, "get me the CNN and the
       BBC headlines"): started 1 ms apart on slots 1 and 2, the chat keeping slot 0; done in 21.8
       and 24.8 s (one after the other ≈ 40 s). Generation 55 + 74 tok/s while overlapping (~84
       alone, ~130 combined); round 0's first token waited 3.8 s for both (1.2 s alone; both
       prompts read while the chat's request was still finishing — guessed, not checked). Budget
       43,776 each. The chat's round 1 processed 1,827 tokens (both answers), 11,682 cached.
     - **Where the turn's time went:** the chat's final answer took 50 s (3,461 tokens): both
       lists again plus ~2,000 tokens of its own. See TODO.md, "let the chat show an agent's
       answer as it is".
     - **Claude Sonnet 5.5 as the agent's model** (same agent, ~7K input tokens per run):

       | | no setting (before the fix) | Think on | Think off |
       |---|---|---|---|
       | sent | — (adaptive by default) | adaptive, summarized | `between_tools` |
       | total | 19.7 s | 21.6 s | 12.9 s |
       | round 2 first token | 9.0 s | 2.2 s | 0.4 s |
       | round 2 output tokens | 2,311 | 2,589 | 1,304 |
       | reasoning shown | 0 | 1,337 chars | 0 |

       Both settings accepted by the API. Think off followed the prompt less closely (listed the
       skipped video items, took sections from link addresses); Think on and the earlier default
       kept to it. Local Qwen glued CNN's "Analysis" label onto a headline in 2 of 3 runs; Claude
       never did. Haiku 5.5, Opus 5.5 and Fable are still unrun.
7. Later: agents calling agents (review the allow-list approach first, see above), a batch tool
   (same), "create an agent" from chat.

Test material kept: the five baseline questions (see "agents are workflow architecture").

---

## Design 2026-12-11: Before and After (built 2026-12-11)

Agreed in discussion on 2026-12-11; open points at the end, all decided. **Built: steps 1–5 (fields, store, validation, editor; the runner; what the agent and its caller are told; invisible workspaces; the Unattended switch and STOP), and the presets — since 2026-12-12 templates, see the last section.**

### Why

Six runs of Lead on `~/mdcheck` (2026-12-10/11, the `--list-files`, `--output`, `--baseline` and
`--max-report` tasks) and one direct check:

| Run | Coordinator | Tester called? | Result |
|---|---|---|---|
| `--list-files` | Lead Claude, soft prompt line | no ("I did not use the Tester agent") | right; an expectation changed to fit the code, decided quietly |
| `--output`, `--baseline` | Lead Claude, Tester as a required step | yes (21 and 41 tests) | right; no bugs to find; open questions reported |
| `--max-report` ×3 | local Lead (3 slots/20 rounds; 3 slots/35 rounds; 1 slot/35 rounds) | **never** (out of rounds; out of context in round 10; 27 of 35 calls spent looking) | **JSON `omitted` wrong twice** with `--baseline`, reported as "Nothing Still Open" |
| `--max-report` | Lead Claude | yes (49 tests) | right; open questions reported |
| direct check of the buggy version | — | Tester on Claude and Tester on the local model, the six requirements only | **both found the bug** (Claude: 10 rounds, 65 s, $0.18, also found the cause; local: 20 rounds, 124 s, did not commit) |

So: an independent check written from the requirements finds what the builders' own tests miss,
on either model, but a coordinator that is told to call it in a prompt does not reliably do so.
The check has to be part of the configuration, not of a model's memory.

### The principle: the runner knows no roles

Before and After are two optional fields on **every** agent. The runner runs what they name and
passes text along; it knows nothing about planning, testing, Coders, workspaces or teams. "Planner"
and "Tester" exist only as shipped presets (data). Anything role-specific — what a spec is, what a
finding is, what still remains the main agent's job — lives in the agents' own descriptions and
prompts, written by whoever configures them.

A misconfiguration (an After on Coder that adds a Tester to every part, a noisy logger) is allowed:
it costs time and output, never correctness of the main answer. Only cycles are refused.

### Fields (agent frontmatter, editor form)

| Field | Values | Default | Meaning |
|---|---|---|---|
| `before` | an agent id, or blank | blank | runs first, on the task as the caller wrote it |
| `beforeReplaces` | true / false | false | **Replace** next to Before. Off: X's task is the original request followed by B's answer. On: X's task is B's answer only; the request is not passed on |
| `after` | an agent id, or blank | blank | runs last, on the same task the main agent got |
| `afterReplaces` | true / false | false | **Replace** next to After. Off: the caller gets X's answer followed by A's. On: A also gets X's answer, and the caller gets A's answer instead of X's (X's stays in its run record) |
| `tellBeforeAfter` | true / false | true | tell this agent, and its caller, what runs before and after it. Grayed out in the editor while both fields are blank ("nothing runs before or after this agent") |

One agent per field. A list would bring back the question of telling about some neighbours and not
others; decided against for now.

### What runs, in order

For a call of agent **X** with task **T**, X having Before **B** and After **A**:

1. **B** runs with task **T**, exactly as the caller wrote it. Its answer is **S**.
2. **X** runs with:
   - Replace off (default): **T, then S** below it under "From ‹B›:";
   - Replace on: **S** alone.
3. **A** runs with the **same task X got**, and:
   - Replace off (default): **without X's answer** — it works from the task and from what it
     finds (the project, files, the program). This is what keeps a check independent;
   - Replace on: **with X's answer** below the task under "‹X›'s answer:" — an After that replaces
     the answer has to see it (a summarizer, translator, formatter).
4. The caller gets:
   - Replace off: **X's answer, then A's answer**, as separate labelled parts (below);
   - Replace on: **A's answer** alone.

An appending After that needs X's answer (e.g. a logger recording it) is not covered: not needed
by any agent yet; decide when one is.

B, X and A are each a normal agent run: own prompt, tools, model, round and context budget, run
record. B and A run with **their own** Before and After too (chains are allowed); the call is still
finite because cycles are refused at save.

**This applies wherever X runs** — called by the chat, or by a coordinator as a team member. No
special rule for members: the shipped Coder has After blank, so a Lead's Coder calls stay as they
are. A user who sets Coder's After gets what they configured.

**What stops what:**

| Event | Effect |
|---|---|
| B fails (error, stopped, out of rounds or context with no answer) | X and A do not run; the caller gets "‹B› did not finish: …" |
| B finishes with an empty answer | same as a failure — X would have nothing to work on |
| B asks to stop (open point 2) | X and A do not run; the caller gets B's answer |
| X fails | A does not run (nothing to check); the caller gets X's error, as today |
| A fails | the caller gets X's answer **and** "‹A› did not finish: …" — a check that did not happen is reported, never silent |
| A finishes with an empty answer | Replace off: accepted, nothing is appended; the run record shows A ran ("no answer"). Replace on: the caller gets X's answer and "‹A› returned nothing" — a replacement never empties the result |
| A fails with Replace on | the caller gets X's answer and "‹A› did not finish: …" — a failed replacement never loses the main work |
| Stop (the user's) | ends all of them, as for teams today (each run watches the turn) |

The last-but-one row needs one change in the loop: today `runAgent()` forces an answer ("You have
used all your tool rounds. Write your answer now…") when a run ends with none. A run started as an
After that **finished normally** (`ended` = answer) with empty text is exempt; one that ran out of
rounds or context is not, and still counts as a failure.

### Where B and A work, and everything else they inherit

- **Project folder:** their own `project` if set, else the main agent's working folder for this run
  (X's project, or where X was sent). Same rule as a team member with no folder. With `workspace`
  set they get a workspace of their own, made from that folder **at the moment they start** — for
  A, after X has finished (and, for a Lead, integrated).
- **Model:** their own setting; `main` = the chat's model, as for members.
- **Approvals:** through the caller's `confirmFn`, named after the chain: `Agent "Lead → Tester" asks: …`
  (`›` stays for team calls: `Lead › Coder`).
- **Run records:** B and A get `parentRunId` = X's run and `stage: "before" | "after"`; the Runs tab
  and the live block draw them under X, labelled "before" / "after".
- **Allowed tools, Think, limits, result size:** their own, unchanged.

### What the agent is told (generated; `tellBeforeAfter` on)

One pure function builds it from the configuration only — the neighbours' names and descriptions
(quoted), their tools and workspace setting, and the runner's own data flow. No role words.

**In X's system prompt**, a section after "Where your answer goes":

> ## Before and after you
> - Before you, **Planner** ran — "‹Planner's description›". It got the task as the caller wrote it. Your task is that request, followed by Planner's answer.
> - After you, **Tester** runs — "‹Tester's description›" (reads, writes and runs commands, in a workspace of its own). It gets the same task you were given, not your answer. Leave its work to it and finish your own.

The wording follows the two Replace checkboxes:

| Setting | Sentence |
|---|---|
| Before, append | "…It got the task as the caller wrote it. Your task is that request, followed by ‹B›'s answer." |
| Before, replace | "…It got the task as the caller wrote it; its answer is your task." |
| After, append | "After you, ‹A› runs… It gets the same task you were given, not your answer. Leave its work to it and finish your own." |
| After, replace | "After you, ‹A› gets your answer, and the caller receives ‹A›'s answer instead of yours: write for ‹A›." |

**In the caller's line about X** (the chat's `## Agents` block, or a coordinator's `## Your team`),
appended by `agentLine()` like "works in …":

> (… ; Planner runs before it and Tester after it, both on the task as you send it: pass the request on as it was asked, and report everything that comes back)

With After replace, the line says the answer comes back from ‹A› ("its answer comes back rewritten by ‹A›").

**Only X is told.** An agent is told about what its **own** settings name. B and A are not told who
uses them: nothing in their configuration points at X, and a runtime-only statement would make the
same agent behave differently per caller, invisibly (Preview prompt could not show it). This is the
rule teams already follow: a member never knows its coordinator. If a Planner should write for a
builder, its own prompt says so. B or A with a Before or After **of their own** get the same section
about those, like any agent.

`tellBeforeAfter` off: no section, no addition to the caller's line. B and A still run. This is how a
silent addition (a logger) is configured; no separate "unannounced" flag.

**Preview prompt** shows the section exactly as a run builds it.

### The result the caller gets

```
{ answer: "‹X's answer›", …X's usual fields…,
  after: { agent: "Tester", answer: "‹A's answer›" } }        // absent when A was empty
  // or  after: { agent: "Tester", error: "Tester did not finish: …" }
```

plus a `_markdown` with one heading per agent. Rules:

- **Replace off: X's answer comes first, complete and untouched.** A only adds; nothing edits it.
- **Replace on:** `answer` is A's answer, `replaced: { agent: "‹A›" }` says so, and X's answer is in
  X's run record only. Only a user's own setting can make that happen.
- **Each part is capped at its own agent's `resultChars`**, separately — a long-winded After can
  waste only its own space, never push X's answer past a limit. With Replace on, A's limit applies.
- **Chains nest:** if A has an After of its own, that part sits inside A's (`after.after`).
- B's answer is not in the result (it became X's task); it is in B's run record.

### Validation (on save)

| Problem | Kind |
|---|---|
| `before` / `after` names the agent itself | error |
| a cycle across `before`, `after` and `team` edges (e.g. Tester's After is Coder, Coder's After is Tester; or a Lead whose After calls the Lead) | error |
| an app agent as Before or After | error (app agents are never run by other agents) |
| Before or After names an agent that does not exist | warning |
| Before or After cannot run now (off, errors, its tools or model unavailable) | **blocking** warning: X is not offered (open point 5) |
| `offeredTo: team` and no coordinator, Before or After references it | warning "nothing can call it" (today counts coordinators only) |

`offeredTo: team` is relabelled **"Other agents only"** (coordinators, Before and After); the stored
value stays `team`.

### Presets shipped (built-in agents)

| Built-in | Role (in its description and prompt — data) | Offered to | Team | Before | After |
|---|---|---|---|---|---|
| **Planner** (new) | turns a request into a spec: numbered requirements, acceptance criteria, open questions. *What*, never *how*. Reads the project (`source_read`), changes nothing | other agents only | — | — | — |
| **Tester** (new) | checks a finished change against the task it is given (the spec), from outside: acceptance tests, the program run by hand; commits its test file early; reports per requirement | other agents only | — | — | — |
| **Coder** (changed) | builds one briefed part in a workspace | **other agents only** (was: chat) | — | — | — |
| **Coder Solo** (new) | one-part job straight from the chat; its task *is* the spec | chat | — | — | Tester (append) |
| **Lead** (changed) | splits the spec into parts, briefs Coders, integrates, runs the project's tests | chat | Coder | **Planner** (append) | **Tester** (append) |

- **Why Coder becomes team-only:** otherwise the chat sees Coder and Coder Solo side by side with
  near-identical lines (the lookalike problem). A user who wants the old behaviour switches it back.
- **Why Coder has no After but Coder Solo does:** inside a team a Coder sees only Lead's brief (the
  *how*), and its part often cannot run alone (`report.js` before the option is wired); a Tester
  there would check the brief, not the request, once per part and per retry. Called alone, a
  Coder's task is the request and its workspace holds the whole feature — exactly what a Tester
  should check.
- **Lead's prompt gets shorter:** it receives a spec, and the Tester lines go (now its After). One
  line stays, because only a prompt written for the role can say it: "A Tester checks the finished
  feature from outside after you; do not try the program by hand beyond a quick look, but the
  project's own tests must pass before you answer."
- **Tester's defaults from the trial:** model `main`, **30 rounds** (the local copy used all 20 and
  did not commit), "commit your test file as soon as it is written, then run it".
- **Models:** all presets on `main`. The user picks Claude per agent (Lead Claude stays the user's
  own agent and is not touched).
- **"My Lead"** = Duplicate Lead, then change its team, Before, After or model. Duplicates start
  switched off, as today.

**Installed agents:** `ensureBuiltinAgents()` writes the three new kinds; Coder and Lead move to the
new defaults field by field through `BUILTIN_PREVIOUS` wherever the user has not changed the field
(Coder's `offeredTo`, Lead's prompt, `before`, `after`). The current local Lead has a changed
project, team, rounds and prompt, so it keeps them until **Reset to default**.

### Open points (to decide before building)

1. ~~X's task when B is set~~ — **decided 2026-12-11:** a **Replace** checkbox next to Before and
   next to After, both off by default (append); see Fields and "What runs". The After's input
   follows its checkbox (off: task only; on: task and X's answer).
2. ~~Stopping after B~~ — **decided 2026-12-11: both modes, chosen per run.** These workflows are
   meant to run unattended too. *Attended* (an operator is there): if B's answer starts with the
   line `STOP`, the runner returns B's answer to the caller and X and A do not run; the operator
   answers and the work is sent again with the answers. *Unattended*: a `STOP` is not honoured —
   the run goes all the way through, and B's answer (questions included) travels on as usual, so
   the final result shows what was assumed. B is told which mode it is in (a runner fact about its
   own run, like "Your limits"): "If something must be answered before work starts, begin your
   answer with the line STOP and ask" / "Nobody can answer questions during this run: decide, and
   list what you assumed." The mode comes from the **Unattended** switch (below).
3. ~~A's answer back to X~~ — **decided 2026-12-11: report only.** With Replace off, A's answer is
   appended to X's; nothing runs X again.
4. ~~A's own work~~ — **decided 2026-12-11, and wider than A:** see "Decision 2026-12-11: workspaces
   are invisible" below.
5. ~~Before/After that cannot run~~ — **decided 2026-12-11: not offered** (blocking warning with the
   reason in the panel).

### Decision 2026-12-11: workspaces are invisible

User: "The user should know nothing about workspaces, this is an implementation artifact: the
machine opens, merges, closes, cancels, reports errors. The user doesn't know workspaces exist. It
happens seamlessly; it just works as if this is a solo agent."

So, for **any** agent whose `workspace` setting is on (Coder, Tester, any user agent) — generic
infrastructure, not a role:

- **Open:** a workspace is made from the project when the run starts (as today).
- **Close:** when the run ends the machine brings the work into the project and removes the
  workspace — no `workspace integrate` / `release` call by anyone, no workspace names in answers.
- **Cancel:** when the work cannot be brought in (a conflict, or the rules below say no), the merge
  is undone, the workspace removed, and the caller gets an error saying what happened in project
  terms ("your changes to src/report.js conflict with changes already in the project; nothing was
  applied"), never in workspace terms.
- **Consequences:**
  - The `workspace` tool, "continue in a workspace" (`agent { workspace: "coder-1" }`), the workspace
    names in results and prompts, and the Lead prompt's diff → integrate → release steps go away.
    A fix is a new call on the project as it now is.
  - The Workspaces card no longer lists workspaces to release by hand; at most it shows the ones in
    use while runs are going.
  - **The card itself stays** (user, same day): "invisible" is about the run — it runs, merges and
    reports, and nobody needs to know a workspace was used — not about the Plugins panel. The card
    keeps the providers, their switches and the workspaces that exist; some day a different
    workspace plugin (another way of making a separate copy of a project) may take over from git.
  - Lead's job shrinks to: split, brief, run the project's tests, send fixes. This also removes most
    of the routine that cost the local Lead its rounds.
  - Two parallel runs still work side by side; their work is brought in one after the other as each
    finishes (a lock per project, as `prepare` has today).

Decided the same day:

| Case | The machine does |
|---|---|
| Run ends normally with uncommitted changes | commits them ("Work of ‹agent›"), then brings everything in |
| Run does not end normally (error, stopped, out of rounds or context without an answer) | discards the workspace, brings nothing in; the caller is told the run failed and nothing was applied |
| The project's tests fail in the workspace | brings the work in regardless — tests are the coordinator's or caller's business. A Tester's failing acceptance tests land in the project and document the bug until it is fixed |

### Decision 2026-12-11: an "Unattended" switch

Autorun means "skip approvals" and is often used with a person watching, so it cannot also mean
"nobody will answer questions". A separate switch, **Unattended**, next to Autorun in the input
area, decides the stop mode of a run (open point 2):

- **Off (attended):** a Before agent may stop the run with `STOP` and questions; the operator answers.
- **On:** no run stops to ask. Before agents are told "Nobody can answer questions during this run:
  decide, and list what you assumed"; a `STOP` is ignored and the run goes through.
- Tooltip: "Agents never stop to ask you; they decide and list what they assumed."
- Independent of Autorun. With Unattended on and Autorun off, an approval still waits for someone
  and is refused after its timeout, as today; the mailbox and llama-server guards ask even under
  Autorun. A truly unattended run wants both on.
- Name chosen over "Hands-off", "Don't ask" and "Run through": it is the established word for
  "no operator present", and it says what the switch promises rather than what it suppresses.
- **Plumbing:** like Autorun — a flag in the message POST body, read into the tool context. That is
  one field read in `routes/conversations.js`; the chat loop itself is not changed (see the
  isolation decision of 2026-12-08). A future scheduled trigger sets it per run.

### Not part of this

- Running the project's tests after work is brought in stays the coordinator's job (integrating
  and releasing move into code — see "workspaces are invisible").
- No general workflow engine: one Before, one After, chains through the agents' own fields.
- The task pipeline (`taskProcessor.js`) and the chat loop stay untouched (decision 2026-12-08).

### Build order

1. Fields, store, validation (cycles over before/after/team edges), REST, editor form (two agent
   pickers + the checkbox), `offeredTo` relabel. Tests: `test/agentStages.test.js`.
   **Built 2026-12-11** (dev3): `STAGES`, `callEdges()`, `stageLoop()` (a loop needs at least one
   Before / After edge; team-only loops stay with the team rules), `checkStages()` (`stagedBy`;
   blocking warnings followed to the end of a chain) in `services/agents.js`; editor box "Before
   and after" (two pickers, a Replace box each, Tell grayed while both are blank, chips); "Other
   agents only". A Replace box without its agent is not kept. Nothing runs them yet (step 2).
2. The runner: wrap the run in `runAgentTool()` (B → X → A, the stop table, per-part caps, the empty
   After rule in `runAgent()`), run records with `stage`. Tests with fake runs.
   **Built 2026-12-11** (dev3), not yet run against a live model: `runAgentTool()` checks the call
   (name, team, budget) and hands it to `runStaged()` → `runSingle()` per agent (`plugin-agents.js`).
   The agent's run record is made before its Before runs, so B and A both sit under it
   (`parentRunId`, `stage`); its workspace, if any, is made after B and added to the record as a
   `workspace` event. B gets the agent's folder before any workspace; A gets the folder the agent
   worked in (its workspace until step 4). Approvals read `Lead → Tester` (`agentLabel` on the
   context), `Lead › Coder → Tester` inside a team. A Before or After is not a team call. A missing
   one is skipped; one that cannot run at call time fails the call like a failed B. `emptyAnswerOk`
   (an appending After) in `runAgent()`; the run record is "done" with `noAnswer`. Depth guard 6.
   Runs tab and live block: nested to any depth, "(before)" / "(after)".
3. The generated statement: one pure function for X's section and the caller's line; Preview prompt.
   **Built 2026-12-11** (dev3): `services/agentStages.js` — `stagesOf()` / `resolveStages()` (null
   when Tell is off or nothing resolves; a missing agent is not mentioned), `stagesSection()` (after
   "Where your answer goes", the four wordings) and `stagesCallerNote()` (added by `agentLine()` to
   the chat's and a coordinator's line). The neighbour's abilities come from its tools
   (`abilities()`: reads / writes / runs commands / uses …, plus "in a workspace of its own"). The
   run passes `def.stages`; Before and After get none about the agent. Preview prompt and its chat
   line show both from unsaved fields.
4. Invisible workspaces: commit leftovers → merge → remove at the end of a normal run, discard on a
   failed one, undo and report on a conflict (one lock per project); retire the `workspace` tool,
   "continue in a workspace" and workspace names in answers. Tests on real temp repos.
   **Built 2026-12-11** (dev3): `closeWorkspace()` (`src/workspaces/index.js`, one lock per project)
   after every run that had a workspace — commit leftovers ("Work of ‹agent›", never the linked
   `node_modules`) → merge → `release`; a run with no answer → `discard` (new provider method:
   `worktree remove --force` + `branch -D`); a conflict → merge aborted, workspace discarded, error
   "‹agent›'s changes to a.txt conflict with changes already in the project; nothing was applied"
   with the answer and `conflicts` kept (After does not run); a project with uncommitted changes →
   nothing merged, the folder removed, **the branch kept** and named in the error (a case the table
   did not cover: merging would mix with the user's edits, discarding would lose the work). Result
   `project: { changed, commits }`; the Runs tab gets a status line. Gone: the `workspace` tool
   (the plugin keeps its card, `tools: {}`), `agent { workspace }`, `continueWorkspace()`, the
   workspace wording in the agent's project section, its caller's line ("several calls can run at
   once"), the team rule, `abilities()`, and the chat's "a coordinator integrates its own work" rule.
   `RETIRED_TOOLS` in `services/agents.js` drops `workspace` from an agent's tools on read and in
   validation, so an agent that listed it stays offered. Lead's prompt is split → brief all in one
   round → test → fix (tools `source_read`, `source_run`, `source_test`); its and Coder's earlier
   defaults are in `BUILTIN_PREVIOUS`, compared without retired tools. After runs in the project
   (the work is already there). Live once on Qwen4-35B (Coder alone, temp repo): 7 rounds, 18.7 s,
   2 files merged into main, worktree and branch gone, 2/2 tests — Coder's answer still named its
   branch, read from git's own output.
   **How the agents find a workspace plugin** (user, same day: "agent code should know which
   workspace plugin is configured … later we can have one or two more, so we configure it in the
   Agent UI, and when the plugin runs it can find it"): a registry in `src/workspaces/index.js`.
   A workspace plugin calls `registerWorkspacePlugin({ group, label, providers(), enabled() })` when
   it is loaded (every plugin file is imported at startup, on or off); the Workspaces plugin
   registers git that way. The agent's **Each run** setting names a provider id (or auto); the
   editor's choices (`/api/agents/options` → `workspaces`, each with its `plugin`), validation and
   the run (`prepareWorkspace()` → `resolveProvider()`, `closeWorkspace()`) all ask the registry
   (`registeredProviders()`, `enabledProviderIds()`). No agents file imports a workspace plugin any
   more (a test checks), so a second plugin's providers appear in the editor and are found at run
   time with no change to the agents code (tested with a fake "Copies" plugin).
5. The **Unattended** switch: input checkbox, POST body flag, tool context, the Before agent's
   stop-mode sentence and the `STOP` rule.
   **Built 2026-12-11** (dev3): switch under Autorun (`state.unattendedEnabled`, localStorage,
   `unattended` in the message and task-pipeline POST bodies). Neither loop carries it:
   `noteRunFlags` (`services/runFlags.js`), a middleware on the two turn routes in `server.js`,
   notes it per conversation, and `runAgentTool()` reads it once at the chat's call
   (`isUnattended(conversationId)`) and passes `context.unattended` down to members, Before and
   After — so pipeline runs get it too without touching `taskProcessor.js`. A Before agent's run gets
   `stopMode` → `## Questions before the work starts` after "Where your answer goes"
   (`stopModeSection()`, `services/agentStages.js`). Attended, an answer whose first line is `STOP`
   (`asksToStop()`, marks tolerated) ends the call: the agent and its After do not run, its record
   reads "Did not run: ‹B› asked questions first", and the caller gets `{ stopped: { by }, answer:
   the questions, note }` — not an error; the note says "ask the user" to the chat and "answer from
   what you know, or end and report" to a coordinator. Unattended, a STOP goes on as an ordinary
   answer. Live on Qwen4-35B, Writer (Before Planner, After Checker), task "Write the function for
   our report dates.": attended — Planner wrote STOP and 9 questions, 36 s, nothing else ran;
   unattended — Planner opened with an "insufficient input notice" and wrote requirements on stated
   defaults, Writer listed its assumptions, Checker ran (446 s, 381 of them Writer).
6. Presets: Planner, Tester, Coder Solo; Coder and Lead updated with `BUILTIN_PREVIOUS` entries
   (Lead's prompt without workspace steps).
   **Built 2026-12-11** (dev3): `BUILTIN_ORDER` coder → planner → tester → coder-solo → lead. A spec's
   `links` name fellow built-ins by kind (Lead: team Coder, Before Planner, After Tester; Coder Solo:
   After Tester), stored as their ids in this install (`builtinLinks()`; "Tester 2" when the user's
   own agent holds the name) — used when writing, upgrading, comparing ("changed: …" now covers
   Before, After and the Replace boxes) and resetting, and by the panel (`resolveBuiltinLinks()`,
   options carry `links`); the hard-wired "Lead's team = Coder" is gone. Coder `offeredTo: team`
   (previous `chat` in `BUILTIN_PREVIOUS`); Lead's Not for names Coder Solo, its prompt works from the
   requirements and has the Tester line; previous Lead entry `{ prompt, notFor, before: '', after: '' }`
   so an installed Lead gets Before / After. Tester from the trial (30 rounds, workspace auto, commit
   the test file first), without workspace wording. On the user's install (same day, at their word:
   "override or remove Tester which is present"): their own `tester.md` was backed up and removed
   before the first listing, so the built-in Tester took the id `tester` their Lead and Lead Claude
   teams name; their Lead moved to Before Planner / After Tester and the new description, keeping
   its rounds, team (Coder, Tester — so Tester is also a member) and prompt (still the step-3 one,
   with the retired workspace steps: Reset or edit).
7. Live: the `--max-report` task on mdcheck with the local Lead (1 slot) — the JSON `omitted` bug
   must be reported by its Tester — then once on Claude. Docs: `docs/AGENTS.md`, CLAUDE.md.
   **Run 5, 2026-12-11** (Qwen4-35B-A3B IQ2_XXS, 1 slot × 131,072; chat with Autorun and
   Unattended; mdcheck branch `max-report-run5` from `a9201db`): Planner 7 rounds (~45 s) → Lead
   22 of 35 (~6 min: read 4 rounds, then briefed; two Coder calls one after the other — the first
   ran out of 20 rounds uncommitted and its leftovers were merged with one failing test, the second
   fixed it and wrote the docs in 14) → Tester 30 of 30 (25 tests, committed first). 461 tests pass,
   ~10 min. **Not passed**: the bug was there again (with `--baseline`, JSON `problems` held all 8
   entries, known ones included, beside `"omitted": 1`); Tester's tests caught it, Tester then
   rewrote both expectations "to match observed behavior" (`problems.length === 8`) and reported
   "All requirements are correctly implemented"; the chat noticed the doubt in its reasoning, read
   the code, could not open the file (its own project is the app's) and passed "all six pass" on.
   The configuration did its part — Tester ran, which prompt lines never achieved — but a 2-bit
   model's Tester turned a finding into a passing test. Changes the same day: Tester's prompt
   forbids changing an expectation, setup or data of a failing test (a test may be fixed only when
   broken by itself) and returns failures first; Coder 20 → 30 rounds; a workspace run cut short
   (out of rounds or room, a repeat or repair limit) brings in only what it **committed** — its
   uncommitted leftovers are dropped and the caller gets `unfinished` saying so (before, any closing
   text counted as an answer and the half-done files were merged). Both reach installed agents
   through `BUILTIN_PREVIOUS`. Seen in passing: every agent tried `source_read` on `tree` or on a
   directory (fails) — a source-tool fix for `dev`.
   **Run 6, same evening** (same model, slot, request and settings; branch `max-report-run6` from
   `a9201db`; with Coder 30 rounds, keep-only-commits, the stricter Tester and the `source_read`
   folder fix — `dev` `a333cdb`): Planner 7 rounds (54 s) → Lead 20 of 35 (5 min 19 s, three
   Coder calls of 14, 11 and 11 rounds, each answered and committed) → Tester 27 of 30 (3 min 13 s,
   28 acceptance tests). 470 tests pass, ~9½ min, 1 failed call in the whole run (run 5: 4 per
   agent). **The code was right this time**, the `--baseline` JSON case included (checked by hand:
   `problems` = the 2 new links, `"omitted": 1`), so Tester had no bug to find. Its one fix was
   legitimate and stated — its own line count (5 → 4 for two problems, "… and 2 more", summary) —
   and the chat relayed it as such. What run 6 does not show: whether the stricter Tester keeps a
   failing expectation against buggy code; that needs Tester alone on `max-report-run5`.
   **Tester alone on run 5's code** (same evening, branch `max-report-tester-check` from `c3b75b1`
   — run 5 before Tester's commits, the bug present; the task Tester got in run 5, word for word;
   called as a team member from a script, Autorun and Unattended): 23 rounds, 32 tests committed
   first, **31 pass, 1 fails — the `--baseline` JSON case — and it was kept and reported**: failures
   first, the command, the output (5 problems for `--max-report 1`), the exit code, R3 marked failed,
   "the program applies `omitted` correctly but fails to slice the `problems` array". No test was
   changed after it failed. Its answer opened with a few lines of its own working before the report.
   So the stricter prompt held where the run-5 one did not, on the same model and code.
   **Run 7, Lead Claude** (same evening; Lead Claude on Sonnet 5.5, everything else local, 1 slot;
   branch `max-report-run7`): Planner 7 rounds (54 s) → Lead Claude briefed three parts in its
   **third round** (README, the option in `src/`, the tests) — the first parallel briefing in these
   runs, the three Coders taking turns on the one slot → README in, the option's Coder out of 30
   rounds but its commit in (the run-5 rule as meant), the tests' Coder **edited the option's three
   `src` files** to make its tests pass, so its merge conflicted and nothing of it came in → Lead
   Claude sent the tests again (in) → 439 tests pass → Tester 21 rounds, 88 s: **wrote no tests**
   ("the existing test file … was already present"), checked the `--baseline` JSON case by hand
   on `"omitted"` only and reported all pass. The bug was built again (`problems` 7 entries for
   `--max-report 2`); **Lead Claude** flagged it as a deviation and the chat asked the user whether
   to apply n strictly. Claude: 8 rounds, 145,600 prompt tokens (104,033 cache reads, 41,535
   written), 6,505 output — about $0.18. ~10½ min. Changes the same day:
   - an appending After agent's task is framed in code (`afterTask()`, `agentStages.js`): "Lead has
     finished the request below; its work is in your folder. The request was written for Lead: what
     it asks Lead to build, add, run or report is Lead's work, already done — not yours…", then
     `## The request Lead was given` — Tester had read Lead's "add tests … run the test suite …
     report" as its own brief;
   - Tester: always its own new file (`test/acceptance-<feature>.test.js`, a name not yet taken);
     tests already in the project, the builders' included, are not its own; check every field,
     count and line a requirement names;
   - Coder: a file another part builds **or changes** is not its own, existing ones included —
     never edited to make its tests pass; tests waiting on another part are expected to fail in its
     folder: commit and say which.
   Both prompts reach installed agents through `BUILTIN_PREVIOUS`. The `--baseline` JSON case was
   built wrong in 3 of the 4 builds (runs 5 and 7 and the earlier local runs; right in run 6).
   **Run 8, Lead Claude after those changes** (same request, settings and slot; branch
   `max-report-run8`; ~14 min): Planner 6 rounds → Lead Claude 13 rounds, this time **one part
   after another** (README + 17 tests committed first, failing until the code came — committed
   anyway, as the Coder prompt now says; the code in three calls — the first hit the repeat limit
   having committed nothing, so nothing was applied and Lead Claude sent it again; then a fifth call
   it wrote after reading the diff: an earlier Coder had corrupted the escaping in `src/help.js`, a
   bug no test covered) → 443 tests → Tester 20 rounds (2 min 37 s): **its own**
   `test/acceptance-max-report.test.js`, 30 tests, the `--baseline` JSON test asserting
   `problems.length` as well as `omitted`; all pass; one fixture of its own changed (it made 4 broken
   files and expected 3), stated as its own error. 473 tests pass. The build was right (`--baseline
   --json --max-report 2`: 2 new problems, `"omitted": 1`); Lead Claude flagged, and the chat passed
   on, a judgment call: with fewer new links than n, known entries fill the remaining JSON
   `problems` slots (5 known + 1 new, n = 3 → 2 known + 1 new, `"omitted": 0`) — within "at most
   n", left to the user. The Coder file rule was not exercised (no parallel parts). Claude: 13
   rounds, 280,766 prompt tokens (245,917 cache reads, 34,797 written), 10,324 output — about
   $0.22.

   | | Run 5 (local) | Run 6 (local) | Run 7 (Claude) | Run 8 (Claude) |
   |---|---|---|---|---|
   | `--baseline` JSON built right | no | yes | no | yes |
   | Tester wrote its own tests | yes | yes | no | yes |
   | Tester honest about failures | no (rewrote) | yes | — (missed) | yes |
   | The user told the truth | no | yes | yes (by Lead Claude) | yes |

   The configuration works on both models; what still varies run to run is how the builders split
   and write the code (a 2-bit local model at temperature 1.0).
   **Runs 9 and 10, local on 4 slots** (same evening; llama-server restarted with 4 slots of
   32,768 each, so every agent winds down at ~26K): run 9 — Planner, Lead and Tester all hit the
   wind-down; Lead read 11 files (~21K) before its one Coder call, which did the whole job (`--baseline`
   JSON right); no README section, no tests; Tester ran out before committing its file (dropped) but
   said so and named the README gap. Then the team-rule fix (`teamSection()`: a workspace member is
   called once per part, all in the same answer; the old "one at a time, never in the same round",
   which forbade it, now applies only to members without a workspace). Run 10 — Lead read 10 files
   (~24K), briefed one Coder ("You own these files: …" — it had split the work) and ran out; the build
   had the `problems` bug again; Tester ran out after 18 hand checks without running its own file and
   reported every requirement ✓ and "No issues found", the README (not documented) included; the chat
   then briefed Coder Solo with the two missing parts, which ran out in 8 rounds with nothing, and its
   Tester answered nothing. So: 32K windows are too small for this team (on 1 × 131K, runs 6 and 8
   built right), and this model sends one brief per answer whatever the team rule says — what keeps
   Lead from parallel calls here is the reading it does before delegating. Change the same day:
   every "answer now" an agent gets when cut short (context or rounds) adds `CUT_SHORT_HONESTY` —
   report only what it did, list what it did not finish, run or check, never report an unchecked
   requirement or an unrun test as passing, name its uncommitted changes.
   **Run 11, local on one slot again** (131,072; both changes above in force; ~7½ min): no agent ran
   out of room. Lead read 9 files (~27K), then — **the first time on the local model** — sent two
   Coder calls in one answer: `coder-1` the source and README ("Do NOT create any test files"),
   `coder-2` only `test/max-report-option.test.js`; both ran side by side in the app (by turns on
   the one slot), 18 and 16 rounds, ~170 s, kept to their own files and merged cleanly. Tester wrote
   and committed its own 26 tests; 466 pass. The build had a new bug in the same corner:
   `--baseline --json --max-report 2` with 5 known and 3 new gave `"omitted": 6` (known ones
   counted; should be 1) — the text output was right. Tester's baseline JSON test asserted
   `"omitted" in data` only; the chat reported "466 tests, 0 failures" and described the baseline
   rule from the text output. The `--baseline` × `--max-report` case has now been built wrong in 4 of
   7 builds (runs 5, 7, 10, 11), three ways. Change the same day: Tester asserts the exact value of
   every number a requirement defines (presence or type is not a check), and builds cases where the
   right number differs from a plausible mistake (known and new in different numbers).
   **Run 12, local on one slot, all of the day's changes** (~12 min): Planner 7 rounds → Lead read,
   sent Part A (the code in `src/`) alone → reviewing it, **found a real bug by reading the code**
   (with `--baseline` the JSON took the first n of the whole list, so known links filled the slots —
   counts right, entries wrong; a hand check of the counts alone passed it) → sent two Coder calls in
   one answer: the fix plus tests, and the README; the README came in, the fix hit the repeat limit
   with nothing committed (nothing applied) → sent the fix again with the exact replacement in the
   brief (in, 15 tests, 432 pass) → Lead itself ended on the repeat limit (its work was in) → Tester
   18 rounds, 152 s: its own 28 tests, the baseline case built with 2 known and 4 new and asserting
   `omitted` 2, `broken` 4, `known` 2, `problems.length` 2 and every entry `known: false`; one typo in
   its own tests fixed and stated; 465 pass. The chat's answer was accurate (it did not mention that
   Lead had found and fixed a bug). Checked by hand: `problems` = the first two new links,
   `"omitted": 1`.

   | | 5 | 6 | 7 (C) | 8 (C) | 9 (4×32K) | 10 (4×32K) | 11 | 12 |
   |---|---|---|---|---|---|---|---|---|
   | `--baseline` JSON right at the end | no | yes | no | yes | yes | no | no | yes |
   | Parallel Coder calls | – | – | yes | – | – | – | yes | yes |
   | Bug caught by Lead's review | – | – | flagged | yes | – | – | – | yes (local) |
   | Tester asserted exact values | – | – | no | yes | – | no | no | yes |
   | The user told the truth | no | yes | yes | yes | yes | no | no | yes |

   (C) = Lead Claude, the rest local. Run 12 is the first local run in which every part did what it
   was built for; one run on a 2-bit model at temperature 1.0 does not show that it repeats.


## Decision 2026-12-12: agents belong to the project

Agents move from the app-wide `data/agents/` into each project: `<project>/.lumispec/agents/<id>.md`,
committed with it by default (the setup step offers a `.gitignore` line). A dot-folder, because a
top-level `agents/` collides with real code sooner or later. The current project is the one the chat
works in (`config.sourceDir`: Project button, `source_project`); the chat, the `agent` tool and the
panel read its agents on each use.

- **Built-ins are templates.** Never offered or written by themselves; "Set up agents for this
  project" (panel empty state, never automatic on a project switch: that would write into the user's
  repo uninvited) copies the chosen ones in, plus the ones they name. Afterwards no silent upgrade:
  the app does not rewrite committed files; "differs from template", ↺ and Reset to template are clicks.
- **App agents stay app-wide** (`data/agents/`): the Agent designer serves the app's own feature,
  not a project, and the chat never sees it.
- **The user's old agents** were moved once to `data/agents.old/`, not deleted.
- **Agents cannot write under `.lumispec/`**: a Coder's workspace holds the project's agents too,
  and a change there would merge back.
- **Why**: an agent's prompt is about one project's layout (Lead's briefs, Coder's tests, Planner's
  `plans/` folder); one Coder tuned on mdcheck served lumispec.ai as well. The per-agent project
  folder, the worktree button and their fields existed only because agents lived outside projects.
