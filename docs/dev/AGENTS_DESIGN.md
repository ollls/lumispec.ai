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


## Design 2026-12-18: the Tester, one sealed role (built 2026-12-18, steps 1–16, live check done; all decisions taken)

**Decision:** the Tester stops being a preset (prompt + settings anyone can edit) and becomes one
role built into the app — code and prompt, sealed and shipped. It is the one exception to "the runner
knows no roles" (above, Before and After), and it stays the only one. Other agents learn of it
automatically; an agent opts in with one checkbox, **Checked by Tester**.

### Why

- **Verification must not depend on prompt quality.** Every Tester failure so far was a rule the
  prompt stated and the model did not keep: run 5's 2-bit Tester rewrote a failing expectation and
  reported "all requirements correctly implemented"; runb02's tests returned early and counted as
  passes (#43); Tester debugged with gdb and sanitizer builds instead of reporting (#51). Each fix
  was another prompt line.
- **The verdict is a fixed rule, yet it is made by a model.** Closer decides DONE / NOT DONE "from
  Tester's answer alone": any failing or untested row is NOT DONE. A rule that mechanical belongs in
  code, where it cannot be argued away or worded differently.
- **The protocol is spread over four settings on two agents and one convention** (Tester's Report
  only, workspace, `after: closer`, Replace on; Closer's first word). Nothing in Closer's file says
  it decides; a prompt edit that changes its first line stops the settling silently. People did not
  follow it (discussion 2026-12-18).
- **An independent check works on either model** (the `--max-report` direct check: Claude and the
  local model both found the bug from the requirements alone) — it is worth making the one part we
  rely on.

### The interface: all anyone outside sees

**In:** the task the checked agent got (the request, or a spec named in it: `plans/<name>.md`); the
folder with the change in it (the checked agent's, after its work is brought in); the test command —
the project's `testCommand`, else what `source_test` detects, **optional** (decision 4: without one
the row checks are plain commands).

**Out** (the result's `check` field, and its text for the caller):

```
check: {
  verdict: "done" | "not-done" | "no-verdict",
  why:     "…",                      // no-verdict only: no test command, the model gave no checks, …
  rows:    [{ req: "R1", text: "…", command: "…", result: "pass"|"fail"|"untested"|"flaky",
              exit, output, flags: ["changed-after-fail", "passes-before"] }],
  unclear: ["…"],                    // questions about what was asked — the one free-text part
  branch:  "report/tester-<time>",   // its tests, for the fix to merge; absent when none
  hint:    "…"                       // NOT DONE: the fix instructions (below), ready to pass on
}
```

Its only settings: **model**, **rounds** and **time limit per check** (60 s), on the **Agents
card** (Plugins panel), app-wide (decisions 5 and 11). No prompt, tools, workspace, Before/After or Replace: they are the role.

### Inside: phases run by code; the model writes the tests

1. **Rows first, in code.** A spec named in the task → its requirement numbers (R1, R2, …, Planner's
   format) with their text and *Check:* lines. No spec → a short first model step numbers the
   requirements in the request, and the code stores the list. From then on the rows are fixed: a
   requirement cannot drop out, and one without a result is *untested* by construction.
2. **Blind, in code.** The code knows the change (the diff from the base commit the checked agent
   started on). The Tester's read tool refuses the changed source files and the builder's new or
   changed test files — "you test what was asked, not what was built" (decision 8). The README,
   `--help`, docs, the spec, the build file and the project's unchanged tests stay readable. Today
   this is a prompt line.
3. **Tests and one check command per row (model).** The model writes its test file (named the
   project's way, as today) and gives, for each row, the command that checks it:
   `node --test test/acceptance-x.test.js --test-name-pattern "R3"`, `pytest -k R3`, a shell
   command. **A row passes when the code runs its command and gets exit code 0** — no parsing of a
   test runner's output, no trusting a table the model writes; exit codes work for every language.
   A model that cannot isolate a row gives the whole file's command: those rows pass or fail
   together. The code commits the test file; the model does not have to remember.
4. **Runs, in code.** The code runs every row's command (the time limit per check — decision 11;
   `$LUMISPEC_PORT_BASE` as today), after one approval for the batch when Autorun is off (decision
   10). On a re-check after a fix, the previous check's failing row commands run too, as they were
   (decision 9). A failure is run once more: pass the second time → *flaky*, not pass. A command that
   cannot start (missing tool, no build) is *fail* with why — never *untested*. The model sees the
   results and may fix a test that is broken by itself (typo, wrong path), then the rows run again.
5. **Integrity, in code.** Once a row has failed, the code watches its test file: an edit after the
   failure is allowed (a broken test may be fixed) but recorded, and a row that failed, had its test
   changed, then passed carries the flag **changed-after-fail** and counts as not passed (decision 1
   below: NOT DONE). Run 5's rewritten expectation is caught here, not forbidden in a prompt.
6. **Strength (decision 2: v1, a flag).** The row commands run once on the base commit too: a row
   that passes before the change checks nothing new → flag **passes-before**; one that passed before
   and fails now is a **regression**. A flag, not a fail: a refactor is meant to pass before and after.
7. **Verdict, in code:** **DONE** only when every row is *pass* with no blocking flag; anything else
   is **NOT DONE**. **No verdict** only when nothing could be checked at all (no test command and no
   row command ran) — and then it says why.
8. **A run cut short still answers.** Out of rounds or context: the code runs the row commands that
   exist; rows without one are *untested*; the verdict is NOT DONE — never a missing answer.
9. **The hint, assembled in code** (NOT DONE): each failing or flagged row — the requirement's text,
   the command, the output's tail, the exit code; each untested row with why; the model's *Unclear*
   questions; then the fix instructions (below).

The Tester's files stay on `report/tester-<time>`, never brought in — today's Report only, now part
of the role (the newest 3 kept). On DONE the branch goes to the checked agent's closer (below), and
the app deletes the report branches after it; with *Closing: None* it is left for the user ("its
tests are on branch …, not in the project: yours to merge"); on NOT DONE it stays for the fix.

### The checkbox on other agents: Checked by Tester

There is one Tester, so the field names no agent: a checkbox on the agent whose work is checked —
Lead, Coder Solo, any user agent with a workspace or a project to change. Stored `checked: true`.

**Why a field and not `after: tester`:**
1. **The sealed Tester holds no configuration.** Which agent settles the work is the project's
   choice: it is chosen on the checked agent (*Closing*, below), not on the Tester.
2. **What follows the check has one meaning.** For a checked agent the runner runs: the agent →
   the Tester → **on DONE** its closer → its `after`. On NOT DONE the chain stops and the caller
   gets the verdict and the hint. Today Closer runs on both and has to tell which path it is on.
3. **A place for the fix loop, later.** The runner knows the builder, so "repeat once on NOT DONE"
   can sit next to the checkbox (*fix rounds: 1*) with no cycle in the links. Not in v1: the chat's
   follow-up round is the loop for now, and the hint makes it reliable enough to measure first. (Decided 2026-12-18, open decision 6: the caller's repeat is the loop.)

The chain, as the panel shows it on one line:

```
Lead  [✓ Checked by Tester, Closing: Closer]  after: Project
  Lead builds → Tester checks → DONE: Closer settles and documents → Project
                              → NOT DONE: back to the caller, with the hint
```

**In the editor** (decided 2026-12-18): ticking *Checked by Tester* shows the *Closing* dropdown
under it, and changes what the **After** field means — the editor says so next to it: "Runs after
the Tester's check and the closing, only on DONE; on NOT DONE the chain stops here and the caller
gets the Tester's hint." Its chips (run / chat) say the same, and Preview prompt shows the checked
agent's Tester section. Unticking the box hides *Closing* and removes the message and the
condition: After is an ordinary After again, run on every answer. The values are not touched either
way — only their meaning, shown where they are set.

### Closing: the Closer type (decided 2026-12-18)

The Tester and its closer go together, so the closer is chosen with the check — but it is not
sealed: only what decides (the Tester) is carved in stone; what follows a DONE is the project's.

- **☐ Closer, a checkbox on any agent** (stored `closer: true`). Ticking it:
  - adds a **generated contract** to its prompt, written by the runner like the Tester's texts: it
    runs after the Tester's DONE and gets the rows, the branch and its files; its work starts with
    settling the branch (bring in what adds to the project's tests, wire it into the test command);
    the runner deletes the report branches after it. A user's own closer gets the protocol right
    without writing it;
  - fixes what a closer needs — a **workspace** (it merges the Tester's branch) and **Offered to:
    other agents only** (the chat never calls a closer) — shown greyed out with the reason, not as
    settings of their own. No other closer-specific settings so far: the box marks the type and
    brings the contract;
  - **warns** when the agent is named in an ordinary After: "a closer runs from *Checked by
    Tester*, not as an After".
- **Closing, a dropdown on a checked agent** — only agents marked Closer, plus **None** (on DONE the
  Tester's branch is left for the user). Default: the project's Closer when there is exactly one;
  with several, the editor asks for a choice before saving. A closing agent later unmarked or
  deleted → a save warning on the checked agent, and at run time the same as None.
- **The built-in Closer is a template with the box ticked** — set up into the project with the
  others, editable, "Reset to template" as today. Another closer: Duplicate it (the copy keeps the
  box; duplicates start switched off) or tick the box on a new agent.
- **The check and the closing stay two runs**: the check is blind, the closing sighted (it reads the code
  for the as-built doc and compares tests) — bundled in configuration, never in one prompt.

Why: the old pair was four settings on two agents and a convention; a user could not tell that
Closer belonged to Tester. Now the pair is set in one place (the checked agent), the closer's role
is a visible checkbox with its contract, and the two earlier open points go away — a closer
somewhere it gets no verdict is the ordinary-After warning, and DONE with no closer is *None*.

### What other agents are told (generated, never hand-written)

| Who | What | Where |
|---|---|---|
| The checked agent | "The Tester checks your work after you, from the request alone, against its numbered requirements. It reads only what a user sees — the README, `--help`, docs — so describe what you built there. Do not try the program by hand beyond a quick look; leave the project's tests passing." | a section in its system prompt, like "Before and after you" |
| Its caller (the chat, a coordinator) | "(…; checked by the Tester: its answer comes with DONE or NOT DONE — on NOT DONE, pass the hint on as it is)" | its line in `## Agents` / `## Your team` (`agentLine()`) |
| The fixer (whoever is called with the hint) | "Merge branch ‹report/tester-…› first (source_git merge …): it holds the failing tests. Then each of these commands must exit 0: ‹the failing rows' commands›. Fix the program, never these tests." | **inside the hint itself** — any agent can be the fixer; no prompt needs a line about report branches |
| The closer (Closing) | "The Tester's verdict: DONE (every requirement passed: ‹rows›). Its tests are on branch ‹…› (‹files›)." | its task; the standing contract in its prompt (Closer type, above) |
| Planner | nothing new: its numbered requirements with *Check:* lines already become the rows; a spec without numbers is numbered by the Tester | — |

The "describe what you built in the README / `--help`" line is the one piece of new information the
Tester's existence creates: a blind Tester learns the program only from there.

### What goes away

- **Tester as a template**: `tester.md`, its prompt, Report only on it, its `after: closer` and
  Replace.
- **No migration** (decided 2026-12-18): no project uses the old agents, and a new project copies
  the templates fresh. The templates are replaced outright — no `BUILTIN_PREVIOUS` entries for
  these changes, no handling of an installed `tester.md` or of old Lead / Coder Solo / Closer files.
- **Lead's prompt**: the line "A Tester checks the finished feature from outside after you…" and the
  `report/…` branch line (the hint carries both). Coder / Coder Solo: "the Tester tries it after
  you" (the generated section says it when it is true).
- **Closer's prompt**: "decide first, from the Tester's answer alone", the NOT DONE path, the
  DONE / NOT DONE first line, and the branch-settling protocol (the Closer type's generated contract
  carries it). Closer runs on DONE only and keeps curation, the as-built doc and the spec's status
  line. Its template gets *Closer* ticked, and its `after: wiki` moves to the checked agents (Lead,
  Coder Solo: `after: wiki`, *Closing: Closer*).
- **Runner code** for the old protocol: reading Closer's first word (`reportVerdict()`,
  `settleReport()`), the branch line given to "a Replace After of a Report only agent", and the
  NOT DONE note (`reportNote()`): the hint carries what it said. A "call ‹X› again with the failure
  list" addition to that note was written the same day and reverted — no runs on the old chain were
  planned before this is built, so the hint is where it goes.
- **Report only** stays as a generic setting for user agents (a report kept on a branch); it no
  longer carries a verdict. Decided 2026-12-18: kept, because "keep the work aside for review, never
  merge it" is a general need (an auditor's samples, a proposed patch) and the code exists and is
  tested — though no built-in uses it once the Tester template goes. Its tooltip becomes plain, with
  no trace of the old Tester → Closer protocol: "its work is kept on a branch report/<agent>-<time>
  for you to look at or merge; nothing brings it in; the newest 3 are kept". Plus the two gaps found
  the same day: a reason when the box is greyed out ("needs a workspace: set Each run to auto"), and
  that a run that commits nothing leaves no branch. **May be dropped later** to make the editor
  simpler: if no one uses it, remove the checkbox and keep the mechanism inside the Tester only.

### Where the code lives

`src/services/tester/` — the phases, the verdict, the hint: pure where it can be, the model and the
commands passed in, tested with a scripted fake model and real git repos (as
`test/workspaces.test.js` does). `plugin-agents.js` gains one step in `runStaged`: after a checked
agent, call the Tester; on DONE run `after`. The generic runner stays role-free apart from that call.
Not the chat loop, not `taskProcessor.js`.

### Open decisions

1. ~~**changed-after-fail**: NOT DONE, or DONE with the flag shown?~~ **Decided 2026-12-18: NOT
   DONE.** A row that failed, had its test edited, then passed counts as not passed. The code cannot
   tell a broken test (a typo, a wrong path: `./mdchek`, exit 127) from a gamed one (run 5:
   `problems.length === 2` changed to `=== 8` "to match observed behavior") — both are "failed →
   edited → passed"; the difference is judgement. **Why NOT DONE:** a gamed test is the worst outcome
   there is — a wrong program reported DONE — while a false NOT DONE costs one round, and is bounded:
   every Tester run writes fresh tests from the requirements, so a row that only had a typo passes
   cleanly next time. DONE with a flag was rejected: a flag on a DONE is easy to pass over (run 5's
   chat relayed "all six pass" despite its doubts). **The hint, for these rows:** the original check
   and its failing output, the diff of the test change, the new passing output — and a different
   instruction for the fixer: not "make this command exit 0" but "this row passed only after its
   test was changed (diff below): check which is right — if the program is wrong, fix it; if the
   original test was wrong, say so in your answer" (the fixer may never change the Tester's tests, so
   without it a fixer would be stuck on a test that was at fault). **Tracking, in code:** the test
   file is committed before the first run; when a row fails, its file's state is recorded; a later
   pass after the file changed sets the flag and keeps the diff. Nothing is asked of the model.
   **Changed 2026-12-18 (live check, with the user): such rows go to the user, not a fixer.** In
   the rerun on Claude both of the last rows were the Tester's own broken tests, rightly repaired
   (R14 `node --test tests/`, impossible on Node 22; R3 expecting no finding for `// TODO:`), and
   the chat sent builders after them — two wasted rounds, and advice to work on a test artifact.
   The rule stands (NOT DONE), but the hint no longer gives these rows to the fixer: each is shown
   with its change as "the user's call", and a *For the user* part says not to send an agent but to
   show the user each change and ask which is right — the original test (the program must change)
   or the changed one (that requirement is met). When they are the only rows left, the hint has no
   fix instructions and no next call; mixed with real failures, the fixer gets the failures and the
   user the changed rows. (The user chose this over counting a repair as a flagged pass.)
   **Possible softening, not in v1:** an edit after a failure that is plainly the test's own — exit
   126 / 127 (not executable, command not found) — could be allowed without the flag; anything
   finer (a test file that does not load) means reading each runner's output, against the exit-code
   design. Add the 126/127 rule only if false NOT DONEs turn out common.
2. ~~**passes-before** in v1, or later?~~ **Decided 2026-12-18: v1, a flag only.** After the
   normal run the code runs every row's command once more against the project as it was before the
   change — the commit the checked agent started from (the runner made its workspace from it): a
   temporary checkout of that commit, the Tester's test files copied in, the program built if
   needed. Per row: fail before / pass after — the check catches the change (the good case, as
   SWE-bench's fail-to-pass); pass / pass — **passes-before**: the requirement was already true, or
   the check is too loose; fail / fail — an ordinary failure; pass before / fail after — a
   **regression**, named in the hint. A build that fails on the old commit makes every row "fail
   before": fine. **A flag, not a failure:** "existing options keep working", a refactor, or work
   already done legitimately pass before, so passes-before is shown in the rows and the hint but does
   not stop DONE (unlike changed-after-fail, decision 1). Why in v1: it is the cheap guard for
   decision 4's plain commands — a too-loose `grep` is caught without anyone reading it — and the
   only way to tell a check that checks nothing from one that passes. **Changed 2026-12-18 (live
   check, with the user):** on DONE the flag was only a word in the rows, and the chat's reply did not
   mention three rows that passed with no program — the caller's `check` now carries `caution`, a
   sentence naming them, and the verdict line adds "· N also passed before the change (…)"; still a
   flag, DONE stands. Cost: a second build and run
   of the row commands. On a fix run (the builder called again after NOT DONE) "before" already
   holds the feature, so nearly every row would pass before — **settled by decision 9**: there the
   flag is reported only for the rows that failed in the previous check.
3. ~~**Closer on NOT DONE**~~ **Decided 2026-12-18: skipped.** Closer runs only on DONE; on NOT
   DONE the chain stops at the Tester and the caller gets the verdict and the hint. Why: on NOT DONE
   Closer has nothing to curate or document, and the hint already carries the failures, the branch
   and the next call — running a model only to write "Status: not done — …" into the spec costs a
   run for one line. Consequences: nothing marks the spec on NOT DONE, and Closer's prompt loses its
   NOT DONE path entirely (What goes away, above). A spec that an earlier run marked "Status: built"
   keeps that line through a later follow-up's NOT DONE until the next DONE rewrites it — accepted;
   the run record and the hint are where the current state is.
4. ~~**Checked by Tester with no test command**~~ **Decided 2026-12-18: plain commands.** A
   project with no test runner (no `testCommand`, nothing `source_test` detects — a fresh project,
   a C program with no `make test`, shell scripts) is checked anyway: the verdict is the exit code of
   each row's command, so a runner is not needed for it — it only decides how the checks are
   written. With one, the Tester writes tests in the project's framework; without, plain commands or
   small scripts it writes (`./prog --help | grep -q -- '--max-report'`,
   `test/acceptance/r5-baseline-json.sh`), run the same way: exit 0 pass, else fail with output and
   exit code. So the test command is optional in the Tester's input, and the checkbox needs no save
   warning for it. A compiled program is built by a setup command or the first row; a failed build
   fails every row with why (NOT DONE). On DONE, Closer decides whether the scripts come in; with no
   test command to wire them into, it may leave them on the branch and say so. **No verdict** only
   when no row command could run at all. Why not refuse ("no-verdict: no test command"): the
   Tester would be useless exactly where nobody set up tests. Cost: plain checks are weaker (a
   `grep` easily too loose); *passes-before* (decision 2) flags a check that already matched before
   the change.
5. ~~**The Tester's model**~~ **Decided 2026-12-18: the Agents card, app-wide.** The Tester has
   no agent file, so its settings — model (`main` by default), rounds, and the time limit per check
   (decision 11) — sit together on the Agents card in the Plugins panel, under a "Tester" heading,
   next to *Follow-up agent rounds per message*. App-wide, not per project:
   the Tester is part of the app, and one sealed role should behave the same everywhere.
6. ~~**Fix rounds** next to the checkbox: after measuring how often the chat repeats on NOT DONE.~~
   **Decided 2026-12-18: the caller deals with NOT DONE, no fix rounds.** The runner stops at NOT
   DONE and hands back the verdict and the hint ("Next: call ‹agent› again with this hint as it
   is"); the chat repeats within its follow-up rounds (Agents card, default 2), a coordinator within
   its team calls. Why: it is how v1 is built, it keeps the runner's part to one check per call, and
   each repeat stays visible to the user as a call of its own. Revisit only if the live check shows
   the chat does not pass the hint on as it is or does not repeat; then a field on the checked
   agent, default 1, stopping on DONE, no verdict, the Tester's questions, or no progress.
7. **Decided 2026-12-18: Coder Solo is checked, Coder is not.** The built-in **Coder Solo** has
   *Checked by Tester* on (its task is the request, and its workspace holds the whole feature —
   what a Tester should check). The built-in **Coder** stays unchecked: inside Lead's team its task
   is Lead's brief, not the request, so a Tester would check the brief (and confirm a misread one),
   its part often cannot run alone (NOT DONE for a part not yet in), and it would run once per part
   and per retry, its hint landing on Lead's team calls. Lead is checked once, on the integrated
   feature. A user's own team agent may still be checked; the editor then notes "inside a team this
   checks each part against the coordinator's brief, not the request, once per call" — for parts
   that truly stand alone (a parser, a library function).
8. **Decided 2026-12-18: what the Tester is blind to.** Refused: the change's source files **and
   the builder's new or changed test files** — reading those would anchor the Tester on the
   builder's expectations, the very misreading an independent check exists to catch. Readable: the
   README, docs and `--help` (it must learn the program from them), the spec, the build file, and
   the project's unchanged tests (for its conventions). "Changed" = in the diff from the commit the
   checked agent started on.
9. **Decided 2026-12-18: a re-check re-runs the previous failures.** After a fix (the fixer merged
   the report branch, so the failing tests are in the project), the next check runs the previous
   check's failing row commands as they were, besides its fresh tests and rows: it shows directly
   that the fix fixed what failed. They are reported as their own rows ("R3, earlier check"). This
   also settles the passes-before noise of decision 2 on a fix run: there the flag is reported only
   for the previously failing rows. **Changed 2026-12-18 (live check, with the user):** "as they
   were" now covers the files too. The fixer need not merge — in the live run it did not, and a
   Coder wrote its own test under the Tester's file name, so the earlier row ran the fixer's test
   and passed. The earlier commands now run in a temporary checkout of the Tester's workspace with
   the previous check's own files put back from git (the ledger keeps their blob ids), over
   whatever the project has at those paths; a file that cannot be put back leaves those checks not
   run (*untested*, so NOT DONE), never passed. Test: `testerCheck` (fails without the fix).
10. **Decided 2026-12-18: one approval per batch.** The row commands are run by code, outside
    `agent_source_run`. With Autorun off, one approval lists them all ("Tester will run these N
    commands: …") rather than one per command; with Autorun on, none — as for any agent's commands.
11. **Decided 2026-12-18: a time limit per check, on the Agents card.** Each row command (and the
    setup/build command) runs with a time limit, **60 s** by default, set on the Agents card with
    the Tester's model and rounds ("Time limit per check, seconds"). A command that runs over is
    stopped (its process group, as the workspace close does) and the row is *fail*, "timed out after
    60 s". Why a setting: a slow build or a server test may need more; a check that hangs (a server
    never stopped, a program waiting for input) must not stall the run. It applies to the rows only
    — the Tester's own tool calls keep the run tool's limits.

### Build plan (2026-12-18)

Five phases. A and B add code beside the old chain and change no behaviour; the old chain keeps
working until D switches the templates. Every step ends with `npm test` green; one commit per step
on dev4 (Phase A may land as one).

**Phase A — the Tester service alone (`src/services/tester/`, no UI)**

1. **Running checks** (`runChecks.js`): a list of `{row, command}` run in a folder with the time limit
   (default 60 s) through `runShell()` (the run's process groups, the ports env, clipped output). A
   failure runs once more — a second-time pass is *flaky*. Exit 0 = pass; a timeout = fail ("timed out
   after 60 s"); 126 / 127 = fail with why. **Guards** (CLAUDE.md): the same refusals and always-ask
   cases as `source_run` — stopping llama-server and reaching the mailbox always ask, even with
   Autorun; broad kills, `.lumispec/` writes and leaving the folder are refused — moved out of
   `plugin-source.js` into one shared guard both use. One approval per batch when Autorun is off
   (decision 10). Tests: real shell commands — pass, fail, timeout, 127, flaky, a guard refusal.
   **Built 2026-12-18:** `services/tester/runChecks.js` and `services/agentCommandGuard.js` — the
   agent command checks moved out of `plugin-source.js` (re-exported there), plus
   `agentCommandCheck()`, which `source_run` now uses for its own order (refusals → pip redirect →
   always-ask → Autorun / approval). A timed-out check is not run again. Tests:
   `test/testerRunChecks.test.js`.
2. **Requirement rows** (`rows.js`, pure): finds "Spec: plans/x.md" in the task and reads R-numbers
   and their *Check:* lines in Planner's format; with no spec, validates the rows the model declares
   (unique ids, text). Tests: real Planner specs from the mdcheck runs, odd formatting.
   **Built 2026-12-18:** `services/tester/rows.js`. Reads the three forms Planner has written —
   `### R1 — Title` headings (mdcheck, with acceptance-criteria lists; runb02, with R1.1 tables:
   the sub-criteria stay in their row's text), `**R1.** Text` paragraphs under section headings
   (runb01), and list items — stopping at Assumed / Open questions / Where it touches the code
   (numbered or not), ignoring code blocks and R-numbers in prose; the first of a duplicate wins.
   A spec named but missing, outside the project or with nothing numbered falls back to declared
   rows, with the reason kept for the report. Declared rows: R1, R2, … unless the model gives its
   own distinct numbers; at most 60. Tests: `test/testerRows.test.js` on the three real specs
   (`test/fixtures/tester/`).
3. **The ledger and the verdict** (`ledger.js`, pure): every check round's result per row and the
   test file's state at each failure; each row's final state — pass, fail, untested, flaky,
   changed-after-fail, passes-before, regression, earlier-check; the verdict rule. Tests include run
   5's case (failed → expectation edited → passed = NOT DONE).
   **Built 2026-12-18:** `services/tester/ledger.js`, plain data and pure functions (stored as JSON
   for decision 9). It rests on one fact: **the program does not change during the Tester's run**, so
   a row that failed and later passes passed because its test files or its command changed →
   *changed-after-fail*; if neither changed, the program's own behaviour varied → *flaky*. A row's
   result is its last round's; a blocked or denied check is *untested* with the reason. **A flaky
   row is NOT DONE** (decided while building: a result that varies by itself hides a race or a
   leak — the hint says so). passes-before / regression compare the same command only. No verdict
   when nothing was declared or no command ran, with the reason. Tests: `test/testerLedger.test.js`.
4. **The hint and the report** (`hint.js`, pure): from rows and ledger — the `check` object, the hint
   text (fixer instructions; the different one for changed-after-fail rows), the run-record markdown.
   Tests: the exact text per kind of row.
   **Built 2026-12-18:** `services/tester/hint.js`. The hint lists every row that did not pass —
   requirement text when it says more than the title, the command, exit code and output; for
   changed-after-fail the first failure, the test's diff (from the orchestrator) and the pass, with
   "check which is right … do not change the tests", and such rows stay out of the must-exit-0 list;
   for flaky "a race, shared state or an unset value"; regression and passes-before named — then the
   user's questions and "## To fix" (merge the branch, the commands that must exit 0, "fix the program,
   never these tests", "call ‹owner› again with this hint as it is"). Outputs for the first 8 rows,
   command and exit code past them. No hint on DONE or no verdict. Tests: `test/testerHint.test.js`.
5. **Blind reads** (`blind.js`): changed files = the diff base..HEAD; refused = source and the builder's
   test files; allowed = README, docs, markdown, the spec, build files, unchanged tests. Wraps the
   Tester's calls: `source_read` read refused on a refused file, grep lines from refused files dropped,
   tree allowed; an `agent_source_run` command naming a refused path refused. No `source_git` for the
   Tester (the code commits). **Writes:** the Tester may create files and change the ones it
   created, never a file that existed when its run began — the ledger's changed-after-fail rule
   rests on the program staying fixed (found while building step 3). Tests: a real repo with a
   change.
   **Built 2026-12-18:** `services/tester/blind.js`. Refused = every changed file except docs and
   markdown, README / LICENSE / CHANGELOG, `plans/`, `docs/` and build files (Makefile, package.json,
   CMakeLists.txt, Cargo.toml, `*.mk` …). Its own tools are checked before they run (read, a grep
   inside a refused file, writes); grep results lose the refused files' lines, with a note. Shell
   commands: a reading command (cat, sed, grep, cp, an interpreter given `-c` / `-e` code …) naming
   a refused file by path or name, a recursive grep, `rg` / `ag`, and git's history commands (show,
   diff, log, blame …) are refused; running the program by its path is not reading it. **Writes are
   enforced, not only checked:** `preexistingChanges()` reads `git status` so the orchestrator can
   undo what a shell command changed in a pre-existing file before each commit (step 6). Tests:
   `test/testerBlind.test.js` on a real repo.
6. **The orchestrator** (`index.js`, `check({…})`). **Spike first:** the Tester's two tools —
   *declare requirements* (no spec) and *run my checks* (the code commits the test file, runs the
   checks and returns results, so the model can fix a broken test and call again) — through
   `runAgent()`'s `describe` / `execute` options, not the plugin registry; fallback a hidden agent-only
   tool group. Flow: a report-only workspace from the project after the builder's work → the model
   with the sealed prompt → if cut short, the declared checks run anyway → passes-before (a temporary
   checkout of the workspace's `base`, test files copied in) → the previous failures (decision 9) →
   close, branch kept. The last check per project and checked agent in a small JSON under
   `data/tester/` (for decision 9 only). Tests: a scripted fake model drives the whole flow on real
   repos — DONE, NOT DONE, changed-after-fail, cut short, passes-before, re-check.
   **Built 2026-12-18:** `services/tester/index.js` (`check()`), `prompt.js`, `store.js`. **Spike:
   passed** — the real `runAgent()` carries the two virtual tools (`tester_requirements` only when
   there is no spec, `tester_checks`) through its `describe` / `execute` options; `agentLoop.js` is
   unchanged and no fallback group was needed. Details found while building:
   - **Near names are resolved before the blind check** (`blind.js` `resolveName`): `executeTool`
     auto-corrects "read" → `source_read` and "source_run" → `agent_source_run` by substring, which
     would otherwise have slipped past the policy.
   - Each `tester_checks` call: changes to the project's own files are undone (`git checkout HEAD`),
     the Tester's files committed, then setup (optional; if it fails, every check fails naming it),
     then the checks. The model is told what was undone. The snapshot leaves out binaries (`git
     ls-files --eol` `i/-text`): a build rebuilds them, and that is not a changed test.
   - Rows can be redeclared until the first `tester_checks`, then they are fixed.
   - The run ends with tests changed since the last call (a fix it did not re-run, or cut short) →
     the code runs the last checks once more. A run that never called `tester_checks` runs nothing:
     its rows are untested (no verdict if no rows ran).
   - passes-before and the earlier failures reuse the user's approvals of this run (`runChecks`
     `preApproved`): the same commands are not asked twice; the always-ask ones still ask.
   - The Tester's workspace is its own (`auto` provider, agentId `tester`), from the project as it is
     after the builder's work; `base` is the commit the builder started on, given by the runner (step 8).
   Tests: `test/testerCheck.test.js` (7) — a scripted model on real repos: blind read refused, a shell
   edit of the program undone, a bent test caught, passes-before, branch kept with only its files,
   the project untouched, re-check with the earlier failure → DONE and the closer's task, declaring
   rows, cut short, no base; plus the spike through the real agent loop with a fake model client.

**Phase B — configuration and wiring**

7. **Fields and validation** (`agents.js`): `checked`, `closing` (a closer's id or `none`), `closer` —
   parse, save, defaults. Errors: Closing names a non-closer; a closer that is checked; a cycle through
   Closing. Warnings: a closer in an ordinary After; a checked agent in a non-git project ("no
   verdict: not a git repository"); a checked team member (the per-part note); several closers and no
   choice. A closer always has a workspace and *other agents only*; "nothing can call it" counts
   Closing. Tests: `test/agents.test.js`.
   **Built 2026-12-18:** `checked: true`, `closing: <id>|none`, `closer: true` — stored only when set,
   so an ordinary agent's file is as before; in `runnableAgent()`, Duplicate (a copy keeps Closer)
   and Update. `closingOf(a, all)` is the one rule for which closer runs: the named one while it is
   still a Closer; blank → the only Closer; none, several and no choice, gone or unmarked → null (the
   branch is left for the user). It is also a call edge, so a loop through Closing is refused like
   one through After (the default closer counts). **Changed from the list above:** Closing naming a
   non-closer is a *warning*, not an error, as the design's Closer section says for a closer later
   unmarked or deleted — the editor offers only closers, so only a later change or a hand edit gets
   there, and refusing the checked agent's save for it would be wrong. **Added:** *Checked* with
   *Report only* is an error (its work never reaches the project, so the Tester would check the
   project without it); an app agent can be neither. A closer's workspace (off → auto; a provider
   chosen stays) and *other agents only* are set on save, not refused. The git warning comes from
   `envAt()` (the project of a `.lumispec/agents` folder has `.git`, a worktree's file too). The
   Closer's "nothing can call it" and `unavailableReason()` count Closing (`closingFor`).
   Found while testing: a new agent has no id yet, so a blank Closing matched it as "its own".
8. **Runner** (`plugin-agents.js` `runStaged`): the base commit recorded before the checked agent runs
   (its workspace's `base`, or the folder's HEAD); after it, the Tester service; DONE → the closer
   (task from the service) → report branches deleted → `after`; NOT DONE → the result with `check` and
   the hint, no closer or `after`. Run records: "(check)" and "(closing)" under the agent; approvals
   "Lead → Tester". Unchecked agents unchanged. Tests: fake service results through `runAgentTool`
   (`test/workspaces.test.js`, `test/agentStages.test.js`).
   **Built 2026-12-18:** `checkAndClose()` in `plugin-agents.js`, called from `runStaged` after a
   checked agent that did not fail (cut short still counts: the Tester reports what it finds). The
   base is the project folder's HEAD read just before the agent runs (the same commit its workspace
   is made from). The check has its own run record (agent Tester, `stage: 'check'`, under the agent),
   its leftover processes stopped after it, and approvals "Agent "Lead → Tester" asks: …". Its model,
   rounds and time limit come from `d.tester.settings()` — the plugin config's `testerModel`,
   `testerRounds`, `testerTimeLimit`, defaults until the card group exists (step 10). NOT DONE **and
   no verdict** stop the chain (After runs on DONE only). DONE: `closingOf()` → the closer as a stage
   part (`stage: 'closing'`, with its own Before / After), then `dropReports` on the Tester's branch;
   with no closer, `check.note` names the branch for the user. A closer that fails or answers nothing
   leaves the branch and is reported in `closing.error`; After still runs (the work passed). The old
   report protocol (`settleReport`) is untouched until step 14. **Added to `check()`:** a project with
   uncommitted changes gives no verdict (the Tester's workspace is made from HEAD, so the work would
   be missing and judged absent), and each checked agent's checks have their own workspace id
   (`tester-<owner>` → `report/tester-lead-<time>`), so a DONE for Lead deletes Lead's report
   branches only, never one a pending hint for Coder Solo still names. Tests:
   `test/agentChecked.test.js` (7).
9. **Generated texts**: the checked agent's section (`buildAgentPrompt`), the caller's line
   (`agentLine()`), the closer's contract and task; Preview prompt. `test/systemPromptSnapshot.test.js`
   unchanged (the chat's own prompt does not change). Tests: `agentStages`, `agentLoop`.
   **Built 2026-12-18:** `services/tester/texts.js` — `checkedSection()`, `checkedCallerNote()`,
   `closerContract()`. `normalizeAgent()` carries `checked`, `closer` and `inFolder` (no workspace);
   `buildAgentPrompt()` adds the sections after "Before and after you" (a no-tools agent too), so a
   run and Preview prompt show the same text. Beyond the table: an agent in the project folder is
   told to commit before it answers (the check refuses uncommitted work, step 8), and a checked
   agent with an After is told that After runs only when every requirement passes. The closer's
   contract carries the branch-settling steps of today's Closer prompt in general form (merge, keep
   what adds, wire in, run the suite, undo if it breaks, never the program or expected values); the
   template's own copy of them goes in step 13. Its task is `closerTask()` (step 4). The chat's
   snapshot is unchanged. Tests: `test/testerTexts.test.js`.
10. **Agents card**: a Tester group — model (select from the models store, `main` default), rounds,
    time limit per check — declared in the card's defaults.
    **Built 2026-12-18:** `testerModel` (`main`), `testerRounds` (60, 5–140), `testerTimeLimit` (60 s,
    5–600) in the Agents plugin's `defaults`; the card's one disclosure row (`more`) is **Tester**, its
    summary the settings in one line ("Main (the chat's model) · 60 rounds · 60 s per check"), the
    three fields behind it. The model list is Models' entries, an unconfigured one marked "(not set
    up)"; the field's note says a cloud model receives what the Tester reads and the checks' output.
    `testerSettingsOf()` is the one reader (the runner's `d.tester.settings()`): numbers clamped, a
    model since removed from Models falls back to main. Checked against a live server's
    `/api/plugins`. Tests: `test/agentChecked.test.js`, `test/agentsOnly.test.js`.

**Phase C — what people see**

11. **Editor** (`agents-panel.js`): the two checkboxes, Closing (closers + None), the After note and
    chips while ticked, the closer's greyed fields with reasons, the team-member note, a read-only
    "Tester (built in)" entry pointing to the card, Report only's plain tooltip with the disabled
    reason and the no-branch line. `npm run css:build` if new classes. Tests: `agentsPanel`.
    **Built 2026-12-18:** a **Tester** box above Before and after — *Checked by Tester* (with its
    chips), *Closing* while ticked, *Closer*; each greys the other out with the reason (a closer is
    not checked). `closingChoices()`: the only Closer is the blank default ("Closer — the project's
    only Closer"); with several, blank is "— pick a Closer —", a warning shows live and **Save is
    held** with an error under Closing until one (or None) is picked; with none, blank reads None; a
    value no longer a Closer stays listed, marked. While checked: the After note
    (`CHECKED_AFTER_NOTE`, amber), the team-member note, and a live warning for Report only together
    with it. A Closer: Each run shows auto, locked, and Offered to locked on other agents only, each
    with its reason (the server sets them on save, step 7). Report only has a plain tooltip — "a
    general setting that may be dropped later: for checking work, use Checked by Tester" — and, when
    disabled, why (no workspace). The list gets a read-only **Tester · built in** entry at the top
    of App agents (always shown now): a page saying what it does, the project's checked agents with
    their Closing (`testerOverview()`), the Closers, and that its settings are on the Agents card. No
    new classes. Checked in a browser on a temporary server with an unsaved New agent form (the box,
    the Closing choices, the After note, the closer's locks), and the Tester entry and its page
    (runb02's agents). Tests: `test/agentsPanel.test.js`.
12. **Runs tab and live block** (`agent-runs.js`): the check's rows and verdict, "(check)" /
    "(closing)", the hint in full on NOT DONE. Tests: `agentRunsPage`.
    **Built 2026-12-18:** the runner puts the caller's `check` object on the check's run record
    (`record.check`, with `checkSummary()`'s one line: "NOT DONE · 2 of 3 requirements pass · 1
    earlier failure still failing"), so it is in the run log too, and emits a `verdict` event. Live
    block: the verdict as a line under the check's head (✓ green on DONE, ✗ amber otherwise). Turn
    summary: "check: Tester · … · DONE · 3 of 3 requirements pass", a NOT DONE in amber; under the
    agent the order is its members, then check, closing, After. Runs tab: DONE / NOT DONE beside the
    check's row, stage tooltips for check and closing, and in its detail a **Verdict** section — the
    line, a table (Req, Requirement, Check, Result in words with flags), the unclear points, the
    branch, and on NOT DONE the **hint in full** as the caller got it. Not checked in a browser:
    there is no check run until the live check (step 16). Tests: `agentRunsPage`, `agentsPanel`,
    `agentChecked`, `testerHint`.

**Phase D — switch over**

13. **Templates** (`builtinAgents.js`, replaced outright, no migration): the Tester template goes; Lead
    and Coder Solo get *Checked by Tester*, *Closing: Closer*, `after: wiki`; Closer gets *Closer* and
    loses `after`; prompts trimmed (Lead's Tester and report-branch lines, Coder / Coder Solo's "the
    Tester tries it after you", Closer's verdict and protocol lines); links gain a "closing" kind; the
    Tester's history entries go; the setup dialog's wording. Tests: `builtinAgents`, `projectAgents`.
    **Built 2026-12-18:** `BUILTIN_ORDER` has no `tester`; Lead and Coder Solo carry `checked: true`
    and links `{ after: 'wiki', closing: 'closer' }` (Lead keeps `team: ['coder']`); Closer carries
    `closer: true` and no links. `LINK_FIELDS`, `builtinLinks()`, `builtinKindsWith()` and the panel's
    `resolveBuiltinLinks()` know `closing`, so setting up Lead or Coder Solo brings Closer with it, and
    a user's own "Closer" pushes the built-in to `closer-2` with the links following it.
    `BUILTIN_FIELDS` (server and panel) add `checked`, `closer`, `closing`: unticking Checked by Tester
    or changing Closing shows ↺ and reverts. Prompts: Coder / Coder Solo lose "the Tester tries it
    after you" (the generated section says it); Lead loses its Tester line and the report-branch
    merge line, which became one general line — a merge or fix its task asks for, the Tester's hint
    included, is a Coder's work, since Lead changes nothing itself. Closer's prompt keeps only its
    own work (docs/<name>.md with Differences and Pitfalls, the README link, the spec's "Status:
    built" line, a clean tree); the verdict, NOT DONE path and branch-settling steps are gone: the
    verdict is the Tester's, and settling comes from the generated contract. **History dropped**
    (no migration, as decided): `BUILTIN_PREVIOUS` keeps Planner and Project only; every PREV
    constant of Coder, Coder Solo, Lead, Tester and Closer went, with the migration tests that used
    them. One fix beside it: a checked *coordinator* working in the project folder (Lead) is no
    longer told to commit — it writes nothing, its members' work arrives committed
    (`buildAgentPrompt` passes `inFolder` only when there is no team). Setup dialog: a checked
    template says "Checked by the Tester."; a note says the Tester is built into the app, not a
    template, and which templates it checks; the git note adds that without a repository the
    Tester gives no verdict (`projectAgentsStatus` templates carry `checked`). A Lead set up in a
    folder that is not a git repository has one warning, the git one: expected. Tests:
    `builtinAgents` (presets, links, the user's own Closer, Closer's prompt), `projectAgents`
    (setup set, update from template with Project and a missing Closer), `agentsPanel` (closing
    link, checked/closing revert), `agentFolders` (test file naming now from the sealed prompt).
14. **The old protocol removed**: `reportVerdict()`, `settleReport()`, the NOT DONE note, the branch
    line for "a Replace After of a Report only agent"; the generic Report only note stays; the old
    Closer DONE / NOT DONE tests replaced.
    **Built 2026-12-18:** `services/reportVerdict.js` is gone; what stays of it is the generic note,
    now `services/reportNote.js` → `reportNote(agentName, branch)` ("NOT in the project … Bringing
    them in is the user's decision"), which a Report only agent's caller still gets on
    `result.kept.note`. In `runStaged`: `settleReport()` and its call are gone, so an After with
    Replace on is never read as a verdict and never deletes branches (only `checkAndClose` does, on
    the Tester's DONE); the two lines its task got after a Report only agent's answer — "files on
    branch report/…" and "files already in the project … where your instructions say to merge" —
    are gone, so a Replace After gets the agent's answer only (and the cut-short line, #47);
    `result.after` no longer carries `settled`. The NOT DONE note went with `reportNote`'s verdict
    argument. Tests: `reportVerdict.test.js` → `reportNote.test.js`; in `workspaces.test.js` the
    Closer DONE and NOT DONE tests became one — a Replace After answering "DONE" settles nothing,
    the branch stays (binaries still left out of it), the caller gets the note; in
    `agentStages.test.js` the no-workspace test checks that the After gets no files line.

**Phase E — finish**

15. **Docs**: `docs/AGENTS.md`, `docs/dev/PLUGINS.md`, `docs/dev/STRUCTURE.md`, `docs/dev/API.md` if
    run records or SSE events change, this section marked built; possibly one CLAUDE.md rule ("the
    Tester is the only role in code, `services/tester/`: no role logic elsewhere in the runner").
    **Built 2026-12-18:** `docs/AGENTS.md` — the setup list and what each template brings, the
    template table (seven: no Tester row; Lead and Coder Solo *Checked by Tester*, *Closing:* Closer,
    Project after on DONE; Closer as a ☐ Closer), the chains with "on NOT DONE the chain stops", a new
    section **The Tester: one built-in check** (the four steps, DONE / NOT DONE / no verdict, the
    editor, the Agents card settings, the Runs tab), Workspaces off (Report only, and the Tester's
    no verdict), the turn summary. `docs/AGENTS_ARCHITECTURE.md` — "the runner knows no roles — with
    one exception", the shipped chain, a section *The Tester: the one role in code*, what the caller
    is told (`check`, `closing`), the code table. `docs/dev/PLUGINS.md` — an entry *The sealed
    Tester* (files, fields, validation, runner, result, settings, panel, why, tests) and dated notes
    on the superseded entries (Templates, Report only, Closer, #38, No workspace). `docs/dev/API.md`
    — the `verdict` event and the run record's `stage` / `check`. `docs/dev/STRUCTURE.md` — the
    tester/ folder no longer "being built". `README.md` — the Agents line. **CLAUDE.md** gets the
    rule, because breaking it re-creates the bug this design removes (a protocol in prompts that a
    template edit breaks silently): "The Tester is the only role in code … no Tester protocol
    written into templates — what agents are told of it is generated." This section's heading says
    built, live check pending. (Now: steps 1–16, live check done — step 16.)
16. **Live**: run 5's buggy code (mdcheck branch `max-report-tester-check`) → NOT DONE with the
    `--baseline` JSON row failing, on Claude and the local model; one DONE on run 6's code. Needs
    llama-server: only at the user's word.
    **Changed 2026-12-18 (with the user):** in a fresh project, `~/nuevo_tester` — todo-scan, a Node
    CLI with no dependencies — built by the agents themselves, on Claude first. **Run A** (v1, the chat
    chose Coder Solo): Coder Solo → Tester → Closer → Project in about 2 min; the Tester declared
    R1–R9 (no spec), wrote `test/cli-check.test.js`, one `node --test --test-name-pattern "Rn"`
    command per row → **DONE · 9 of 9**; a blind refusal (`head` of the builder's test) worked; one
    `tester_checks` call used the key `requirement` for `id` and was redone; Closer brought the test
    in, wrote `docs/todo-scan.md`, the report branch was deleted (only `main` left); Project wrote
    PROJECT.md. **Found:** a pass with no test run — `node --test --test-name-pattern "R99" file.js`
    matches nothing and exits 0, the file reported as one passing test. Harmless in run A (every
    test was named "Rn …"), but a misnamed test would pass. **Fixed** (decided with the user): in
    `runChecks`, exit 0 whose output shows no test ran is a fail, *no test ran* (`noTestRan()`:
    Node's TAP and spec reporters — every top-level entry a test file's path, or "tests 0"; `go
    test`'s "no tests to run"; `cargo test`'s only "running 0 tests"), not run again, marked
    `noTest`; the ledger does not count such a fail as an earlier failure, so fixing the pattern is
    not *changed-after-fail*. The one place the output is read, and it can only turn a pass into a
    fail. pytest's exit 5 gets its reason. Tests run the real `node --test` (without
    `NODE_TEST_CONTEXT`, as in the app).
    **Run B** (the `--baseline` follow-up; the chat chose Lead, which sent two Coders): Lead's work
    came in, then the check gave **no verdict** — "No workspace could be made for the Tester: it has
    no project folder". Lead has no workspace and the chat's context no `projectDir`: `base` was read
    with the `config.sourceDir` fallback, but the folder handed to the check (`x.folder`, from
    `runSingle`) had none, and `dropReports` would have used the same empty folder. Run A did not
    show it: Coder Solo has a workspace, whose source folder is set. **Fixed:** `runStaged` gives
    `checkAndClose` `x.folder || checkFrom` — the folder `base` was read from. Test:
    `agentChecked` (fails without the fix).
    **Run B again** (the project reset to run A's end, the server restarted with both fixes). First
    attempt, Agents only off: the chat did the work itself with its own source tools — no agent, so
    no check (the known gap the user guide names); stopped and discarded. With **Agents only** on:
    Lead (two Coders in parallel) → Tester → Closer → Project, 3 min. The Tester declared R1–R11
    and wrote one shell script, `bash test/acceptance/baseline.sh Rn` per row, each case with exact
    expected output — the duplicate case, a summary with different known and new counts, `--max`
    on new findings only, the exact error messages — and an unknown row fails → **DONE · 11 of
    11**. Checked by hand from the deleted branch's commit: all 11 pass now, all 11 fail on the
    commit before `--baseline`, `R99` fails. Closer left the script out (the project's tests cover
    the same cases) and added two bad-baseline cases; the report branch was deleted; Project
    refreshed PROJECT.md. The chat's reply named the check, the Closer's choice and what was not
    tested. **Not yet seen live:** a NOT DONE and the chat repeating with the hint (Claude built
    it right both times).
    **Run A on the local model** (Qwen4-35B-A3B UD-IQ2_XXS, llama-server `-np 3`, ~43K a slot; the
    project reset to the *Agents* commit, Claude's runs kept on branch `claude-run`): Coder Solo →
    Tester → Closer → Project, 7 min 41 s. **DONE · 16 of 16**, and right: by hand the program
    meets every point asked (lowercase `todo` and `TODOS` not matched, `.git`/`node_modules`
    skipped, `--max` at the boundary, the four errors). Blind reads refused twice, as meant; one
    `tester_checks` given as a map `{R1: cmd}` and redone after the error (Claude's slip in run A
    was the key `requirement`: one retry each). The rows are **weaker than Claude's**: R3–R14 are
    real (`--test-name-pattern 'Rn'`, each selecting tests; all fail on the commit before but R6),
    but R1 and R16 run a whole file / the whole suite, and **R2** (`… --help | head -1`: the exit
    code is `head`'s, so it passes with no program) and **R15** (`grep -c` on a README that
    already named the tool) check nothing. **passes-before caught all three loose ones** (R2, R6,
    R15) — but as a flag it did not stop DONE, and on DONE the chat is told only the count, so the
    reply did not mention them (by design: decision 2 shows the flag in the rows and the hint).
    **Changed after it (with the user):** on DONE the caller gets `caution` naming those rows, and
    the verdict line counts them (decision 2's note); `tester_checks` takes the shapes the two
    models sent — the key `requirement`, a map `{"R1": "cmd"}`, either as a JSON string.
    **Run A, Tester on Claude, the rest local** (the user's split, to avoid weak tests; the
    project reset to the *Agents* commit, the local run kept on `local-run`): the chat chose
    Planner (a spec) → Lead as its After → Coders, 19 min in all. **The first NOT DONE seen live:**
    check 1, NOT DONE · 13 of 14 — every behaviour row passed, R13 (README) failed: its example
    shows one TODO and one FIXME line under the summary "2 TODO, 1 FIXME in 3 files" — a real
    mistake, which the builders' own tests missed. **The chat repeated with the hint** (Lead, then
    Coder Solo; checks 2 and 3 NOT DONE on README points, each real), then stopped at the
    follow-up limit (3) and told the user what still fails and what the fix is. Right.
    **Found — the hole in decision 9:** the hint said to merge the Tester's branch; Lead did not,
    and a Coder wrote its **own** `test/verify-requirements.test.js` — the Tester's file name, with
    a weaker R13. Check 2 ran the earlier R13 command in the project as it was, so it ran the
    builder's file: **R13 "passed" on the fixer's own test.** "Run again as they were" holds only
    for the command, not the files it runs. The ledger keeps each Tester file as a blob hash, so
    the earlier files can be put back — **fixed** (decision 9's note). Three `report/tester-*` branches stay after the NOT DONEs (as
    meant: the fix may merge them; no closer ran to drop them).
    **Rerun after the fix** (same split; the project reset to *Agents*, the previous run kept on
    `split-run-1`, the stored NOT DONE records set aside so the first check is not a re-check):
    Planner → Lead → Coders, 23 min, three checks, all NOT DONE, then the follow-up limit. **The fix
    held live:** after check 1 failed R1 (no executable bit), a Coder again wrote its own
    `tests/spec-verify.test.js` under the Tester's name; check 2 ran the earlier R1 with the
    Tester's file put back — *still failing*, as it should. Claude's checks were strong (exact
    expectations, edge inputs). **Found — changed-after-fail on the Tester's own mistakes:** the
    last NOT DONE was two rows whose tests the Tester corrected, and both corrections were right —
    R14 `node --test tests/` cannot pass on Node 22 (a directory is taken as a module:
    MODULE_NOT_FOUND), so it switched to `npm test`; R3 expected no finding for `// TODO:`, which the
    request makes a finding (empty text). Decision 1 counts any such row as not passed, so the
    chain spent two builder rounds on them, and the chat's last advice was to make the project
    pass `node --test tests/` — work on a test artifact. Lead also ran out of context once (43K
    slot). Open: how a Tester's correction of its own broken test can count without reopening run
    5's hole (bending an expectation to pass). — Settled with the user: such rows go to the user
    (decision 1's note).
    **Third split run** (after the *For the user* change; project reset, the previous run on
    `split-run-2`, stored records set aside): Planner → Lead → two Coders → Tester → Closer →
    Project, 10 min. **DONE · 18 of 18 on the first check**; the program is right by hand (every
    output, error and edge case, `// TODO:` a finding with empty text). R17 (no dependencies)
    passed before too — true before the build — and the caution reached the chat's result and the
    run line, but **the chat's reply left it out**. **Missed:** the README example again shows two
    findings under "3 TODO, 1 FIXME in 2 files"; this time the Tester's README row did not test
    that examples agree with the program (last run's did) — the Tester's thoroughness varies run to
    run, even on Claude. The *For the user* path did not come up (no test changed after a fail).
    `dropReports` after the closing also removed Lead's three report branches left by the earlier
    run.
    **Built 2026-12-18 (closed with the user):** eight live runs of todo-scan in `~/nuevo_tester` —
    Claude (run A, run B ×2), the local model (run A), and three with the user's split, **the Tester
    on Claude and every other agent local** (set on the Agents card; the local model's checks were
    too loose — a `| head` that passes with no program, a `grep` of text already there). The chain
    ran end to end in each; NOT DONE came up live, the chat repeated with the hint and stopped at
    the follow-up limit; DONE handed over to Closer and Project. **What it fixed in the app:**
    a check that ran no test is a fail, not a pass (`noTestRan`); the check gets the project folder
    for an agent with no workspace; the earlier failures re-run with the Tester's own files, put
    back from git (a fixer's same-named test passed one); a row that passed only after the Tester
    changed its test is the user's call, not a fixer's (decision 1 stands); on DONE, rows that also
    passed before the change are named to the caller (`caution`); `tester_checks` takes the shapes
    models send. **Left as it is, on purpose:** the Tester's thoroughness varies from run to run,
    even on Claude (a README example that does not add up was caught once and missed once) — no
    situational prompt rule for it; the chat may leave the caution out of its reply (the run line
    shows it); the *For the user* path has not come up live (covered by tests). **Seen, a setting:**
    Lead ran out of room once on a 43K slot (`-np 3`); `-np 1` gives 128K at the cost of parallel
    Coders. Not run: the original plan's mdcheck branches (the fresh project replaced them, with
    the user).

**Known while planning:**
- **Blindness through the shell is best effort.** `source_read` is enforced fully; `agent_source_run`
  stays (build, `--help`), and a command can reach a file a path check misses (`cat $(ls src)`).
  Commands naming a refused path are refused and every command is recorded; not watertight — accepted.
- **Checked by Tester needs git** (diff, report branch, passes-before) — in line with workspaces.
- **Autorun never bypasses** the always-ask cases in the Tester's checks either (step 1's shared guard).
- **The step 6 spike** is the one technical unknown; its fallback is ready.
