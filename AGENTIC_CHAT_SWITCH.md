# Agentic chat switch ("Agents only")

Status: **steps 1–4 and 6 built** (2026-12-13, dev4), with the proposed answers to decisions 1–3 (app-wide switch; the chat keeps its tools while no agent is offered; a warning on both cards). Step 5 (Reader template) is not built: decision 4 is still open. **2026-12-14:** a stop rule in the Agents only line and a limit of follow-up agent rounds per message (card field, default 2) — the abc1 chat kept starting verification rounds by itself; see `docs/dev/PLUGINS.md` and #28 in `Improving_the_agents_Lumispec.md`.

## Why

In the abc run (C key/value server, local Qwen4, Planner → Lead → Coders → Tester) the chain worked,
but the follow-ups did not go through it: asked to fix the build and the tests, the main chat read the
whole project, edited seven files, deleted a test file and committed — itself. The fixes were good,
but no Coder committed them through a workspace and Tester never checked them. The chat's Agents
block says "call one only when the task fits its description; answer simple questions yourself", and
a chat with the project in its context judges most follow-ups simple.

The user wants a way to **force the workflow**: the main chat only picks an agent, writes its task,
waits, and reports the answer; when it needs more, it calls an agent again. It never does the work
itself.

## Proposal

An **Agents only** switch on the Agents plugin card. While it is on, the main chat's only tool is
`agent` (plus the always-offered `core` and Memories tools). Enforced in two places, as Books' "Book
only" already is:

1. **The system prompt** lists only the offered tools (`getSystemPrompt()` → `exclusiveGroup()`).
2. **The executor refuses** any other tool the chat writes anyway (`executeTool()` → "Tool X is
   withheld while Agents is in exclusive mode").

Plus one rule in the Agents block, so the model knows why its tools are gone and what to do instead.

Approvals, STOP questions, Before/After chains, teams, workspaces and the Runs tab are unchanged: an
agent run is the same run whoever starts it.

## What exists already (checked 2026-12-13)

| Piece | Where | Notes |
|---|---|---|
| Exclusive mode hook | `src/tools/index.js:362` (`exclusive` on a plugin), `exclusiveGroup()` :891, `groupOffered()` :899, `toolOffered()` :903 | A sync predicate; the first enabled group whose hook returns true wins |
| Prompt filtering | `getSystemPrompt()` :1056–1062 | Groups and tool lines filtered by `groupOffered` / `toolOffered` |
| Executor enforcement | `executeTool()` :1702–1706 | Refuses a tool not offered, with the list of offered ones |
| Always offered | `core` group (`current_datetime`, `llm_status`, `conversation_read`); `alwaysOffered: true` (Memories) | Stay available in exclusive mode |
| Precedent | `plugin-books.js`: `bookOnly` card field (:275), `exclusive: () => !!(cache.cfg.bookOnly && activeBook())` (:262), cached config (`refresh()` :34) | Same pattern to copy |
| Agents block | `plugin-agents.js` `agentsSection()` :152, `promptTail` :181 | A promptTail: changing it does not disturb the cached system-prompt prefix |
| Agents plugin config | `defaults: { enabled: false }` :169, no `configUi` yet | Card fields must be declared in `defaults` (CLAUDE.md) |

### Found while checking: exclusive mode also blocks agents' own tools (a bug today)

`executeTool()` runs the exclusive check for **every** call, including an agent's (`context.allowedTools`
set). So under Books' "Book only", an agent's `source_read`, `web_fetch`… are refused. Under
"Agents only" it would be fatal: every agent would lose every tool. `describeTools()` (the agent's
prompt) does not filter by exclusive mode, so the agent is told about tools it then cannot use.

**Fix (step 1):** skip the exclusive check when `context.allowedTools` is set: an agent's own tool
list is its guard (`resolveAgentTool()` already enforces it). Exclusive mode narrows the *chat*, not
the agents the chat calls. This is in the executor in `tools/index.js`, not the chat loop.

## Design

### The switch

- Agents card field `agentsOnly` (boolean, default **false**), declared in `defaults`:
  `defaults: { enabled: false, agentsOnly: false }`.
- Label **Agents only**; note: *"The chat does no work itself: it hands every request to an agent and
  reports the answer. Its other tools are withheld (the current time, LLM status and Memories stay)."*
- Card status adds `· Agents only` while on, as Books adds `· Book only`.
- `exclusive: () => !!(cfg.agentsOnly && offeredCount() > 0)`. While **no agent can be offered** (no
  project, no agents, all off), the mode does not narrow anything: a chat with no tools and no agents
  would be useless. The card says so ("Agents only is on, but no agent is offered: the chat keeps its
  tools").
  **Open:** or narrow anyway and let the chat say "no agents"? The current proposal does not narrow.

### Sync config

`exclusive()` and `promptTail` are synchronous. Copy Books' pattern: a module `cache.cfg`, filled by
`refresh()` at load and by `configChanged()` / `beforeCard`, so the hook reads a value, never a file.

### The prompt rule

`agentsSection()` gets an `agentsOnly` option. While on, the "Call one only when the task fits its
description; answer simple questions yourself." line becomes:

> - Agents only is on: you do no work yourself. Hand every request to the agent whose description
>   fits — new work, fixes, follow-ups, questions about the project — write its task, and report its
>   answer. When you need more, call an agent again. With no agent that fits, say so and ask the user.

It is in the promptTail, so the system prompt's prefix stays byte-identical. Turning the switch on or
off changes the tool list in the prompt body, one re-read of the prompt, the same as switching any
plugin. `test/systemPromptSnapshot.test.js` must stay green with the switch off (default output
byte-identical).

### App-wide, not per conversation

**Decision proposed: app-wide (a card switch).** A per-conversation switch like Autorun would arrive in
the request body and have to be applied in the chat loop in `routes/conversations.js`. CLAUDE.md:
agent features stay out of the chat loop. The exclusive hook needs no chat-loop change.
**Open:** if per-conversation is wanted later, it is a chat feature ("a conversation's tool scope"),
designed on its own, not part of Agents.

### Conflicts

- **Book only and Agents only both on:** `exclusiveGroup()` takes the first match in group order, so
  one wins silently. Show a warning on both cards ("Book only is also on: <winner> takes effect").
  **Open:** or make them exclusive (turning one on turns the other off)?
- **The task pipeline** (`taskProcessor.js`) also uses `executeTool`. Under exclusive mode its steps
  are narrowed too, as under Book only today. Not changed by this work; noted in the docs.

### What the chat can still do

- `agent` — every request goes through an agent.
- `current_datetime`, `llm_status`, `conversation_read` (core), Memories (`alwaysOffered`).
- Answer from the conversation itself (what an agent reported, what the user said) — no tool needed.

What it can no longer do: read files, grep, run tests or commands, edit, commit, search the web,
Python, mail… — unless an agent does it.

### A home for questions: a Reader template (proposed)

With Agents only, "what does dispatcher.c do?" or "where is the port set?" needs an agent. None of
today's templates fits: Planner writes specs, Lead and Coder change code, Tester tests.

**Reader** (new template, `reader`):
- tools: `source_read` only; model Main; Think off; maxRounds 30; workspace off (reads the project as it
  is); offered to the chat; Unattended off.
- useWhen: *questions about the project's code: what something does, where it is, how parts connect*.
- notFor: *changing code (ask Lead or Coder Solo); new work (ask Planner)*.
- Prompt: read only what the question needs, quote file:line for every claim, say what was not found;
  return a short answer with references.
- Not brought by any other template; ticked on its own in **Set up agents**.

**Open:** add Reader to the templates, or leave questions unanswered in Agents only mode?

Also worth noting in the docs: with no **Coder Solo**, a one-file fix goes to Lead (a team call for a
one-line change). Recommend Coder Solo for projects that use Agents only.

## Plan

Each step: its tests, `npm test` green, committed on its own.

1. **Agents keep their tools under exclusive mode** (`tools/index.js` `executeTool()`): skip the
   exclusive check when `context.allowedTools` is set. Test: with a fake exclusive group on, a call
   with `allowedTools` runs; the same call from the chat is refused. Fixes Book only for agents too.
   Doc: `docs/dev/TOOLS.md` (plugin interface, `exclusive`), dated, with the why.
2. **The switch** (`plugin-agents.js`): `defaults.agentsOnly`, cached config (`refresh()`,
   `configChanged()`), `configUi()` with the field, `exclusive()` hook (not while nothing is offered),
   `cardStatus` tag and the "no agent offered" note. Tests: hook true/false by config and by offered
   count; card fields declared in defaults.
3. **The prompt rule** (`agentsSection(…, { agentsOnly })`): the replacement line. Tests: the line
   present only when on; `systemPromptSnapshot` unchanged when off; the prompt with the switch on lists
   `agent` and the core tools only; executor refuses `source_read` from the chat with the "withheld"
   error.
4. **Book only / Agents only warning** on both cards. Test: both on → both warn, naming the winner.
5. **Reader template** (if chosen): `builtinAgents.js` (`BUILTINS.reader`, `BUILTIN_ORDER`), the setup
   list, tests in `builtinAgents.test.js` / `projectAgents.test.js` (valid, offered to the chat, brings
   no one, tools `source_read` only).
6. **Docs**: user guide `docs/AGENTS.md` (a section "Agents only: the chat only delegates", what stays,
   when to use it, Reader and Coder Solo recommended), `docs/HELP.md` line, `docs/dev/PLUGINS.md`
   (design + the why: the abc run), `releases/1.8.0.md`.

## How to test it live

In `~/abc1` (or a copy) with Agents only on:

1. "Add a /stats endpoint that returns the number of keys" → expect Lead (follow-up to built work),
   then Tester; the chat makes no `source_*` call itself (routes log: chat rounds have only `agent`).
2. "What does dispatcher.c do?" → expect Reader (or, without it, the chat saying no agent fits).
3. "Fix the failing test" → Lead → Coder → Tester, never the chat.
4. Turn it off → the chat's tools come back on the next turn.
5. Books: open a book with Book only on → an agent called by the chat still uses its own tools (step 1).

Check in `logs/tools_YYYY-MM-DD.log` that every non-`agent` call in the turn comes from an agent run
(tagged with the agent's name), and in `logs/routes_…jsonl` that the chat's rounds call only `agent`.

## Open decisions (for the user)

1. App-wide card switch (proposed) vs per conversation (a separate chat feature).
2. With no agent offered: keep the chat's tools (proposed) or narrow anyway.
3. Book only + Agents only: warn (proposed) or make them mutually exclusive.
4. Reader template: add (proposed) or not.
