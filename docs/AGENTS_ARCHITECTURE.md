# Lumispec Agents: the architecture

Lumispec's agents are a general way to build assistants out of plain files: one markdown file per
agent, no code. The app, not the model, enforces what each agent may do. The coding team that ships
with the app (Planner, Lead, Coder, Coder Solo, Closer, Project) is one use of it. A news desk, a research
team or a mail assistant are built the same way.

This document explains the design and how to write agents for any kind of work. For using the
Agents panel day to day, see [`AGENTS.md`](AGENTS.md); for design decisions and measurements, see
[`dev/AGENTS_DESIGN.md`](dev/AGENTS_DESIGN.md).

---

## In one minute

- **An agent is a file**, `.lumispec/agents/<id>.md`: settings in the frontmatter, instructions as
  the body. It lives in the project, is committed with it, and can be edited by hand.
- **An agent works in a context of its own.** It sees only the task it is handed; the caller gets
  back only its answer. Long pages and tool output never reach the chat.
- **The app enforces, the prompt describes.** The tools an agent may call, the agents it may call,
  what runs before and after it, how many rounds it gets and how long its answer may be are all
  checked by the app. Its instructions only explain them.
- **Workflows are configuration.** *Teams* (a coordinator and its members), *Before* and *After*
  (agents the app runs around a call) and *Agents only* (the chat only delegates) combine into
  pipelines without a line of code.
- **Isolation is optional.** With *Workspaces* on, each run can get its own copy of the project
  (a git worktree), merged back when the run ends.
- **The runner knows no roles — with one exception.** Nothing in the engine knows what a "planner"
  or a "lead" is; roles exist only in the files you write. The exception is the **Tester**, built into
  the app: verification must not depend on how a prompt is worded, so its steps and its verdict are
  code (`src/services/tester/`). An agent opts in with one box, *Checked by Tester*.

---

## The parts

```mermaid
flowchart LR
    U([You]) --> C[Chat]
    C -- "task" --> X
    subgraph call["One agent call, run by the app"]
        direction LR
        B["Before agent<br/>(optional)"] --> X["Agent<br/>own prompt · own tools · own model"]
        X --> A["After agent<br/>(optional)"]
        X -. "team call<br/>(coordinators only)" .-> M["Member agents"]
    end
    A -- "answer" --> C
    X -- "answer" --> C
    X <-- "tools, checked against<br/>its allow-list" --> T[(Tools)]
    X -. "approvals" .-> U
```

| Part | What it is |
|---|---|
| **Chat** | Your conversation. It sees one line per agent — name, *What it does*, *Use it when*, *Not for* — and decides whom to call. It never sees an agent's prompt. |
| **Agent** | A prompt, an allow-list of tools, a model, and limits. Runs its own tool loop in a context of its own. |
| **Task** | The only input an agent gets (plus the date and time). The caller must write everything the agent needs into it. |
| **Answer** | The only output. Capped at the agent's answer length; a longer one is cut at a line and the caller is told. |
| **Team** | The agents a *coordinator* may call. Members call no one. |
| **Before / After** | Agents the app runs around a call, whether or not the model would have thought of it. |
| **Workspace** | An optional copy of the project for one run, made and merged back by a provider (git worktrees today). |
| **App agents** | Agents the app's own features run (the Agent designer behind *Draft from description*, the Supervisor). Never offered to the chat. |

---

## What the app enforces, and what the prompt only says

The prompt is advice: a model can misread it. Everything below is checked in code, whatever the
model writes.

| Rule | How it is held |
|---|---|
| **Tools** | An agent's call to a tool outside its list is refused before anything runs, and the refusal names only the agent's own tools. A tool whose plugin is off does not exist for the agent. An agent with no tools can run nothing. |
| **Who may call whom** | Only a coordinator calls agents, and only its own team. One level deep: a member cannot have a team of its own. |
| **Before and After** | Run by the app around every call of the agent. The model cannot skip them, and cannot call them itself. |
| **No loops** | A cycle through Before, After or team links (an After that calls back the agent it follows) is an error: the panel will not save it, and a file edited by hand with one is listed with the error and not offered to the chat. An app agent is never a Before or After. |
| **Limits** | Tool rounds and answer length are hard limits: the run winds down at the round limit, and the answer is cut at its length. *Tell the agent its limits* only decides whether the agent is told. |
| **Approvals** | An agent's tools ask you the same way the chat's do, labelled with the agent's name (*Agent "Lead › Coder" asks…*). **Unattended** stops an agent's questions; it never approves anything. What Autorun never skips (the mailbox, stopping llama-server), an agent never skips either. |
| **Offered to the chat** | An agent that is switched off, whose model is not set up, or whose tool's plugin is off is not offered to the chat. The panel says why. |
| **Agents only** | While on, the chat's own tools are withheld: its calls to them are refused, and every request goes through an agent. The agents keep their tools. |
| **Where an agent works** | An agent works in the project folder, or in its workspace. It cannot switch branches, point git elsewhere, change its own agent files under `.lumispec`, or stop processes it did not start. These are checks on command text, not a sandbox. |

This split is what lets a small local model run a multi-agent workflow safely. The model only has
to do its own job well; it is never trusted to keep the structure together.

---

## Composing a workflow

How one request travels through these, hop by hop: [`AGENT_WORKFLOWS.md`](AGENT_WORKFLOWS.md).

Four ways to combine agents, all set in the agent's settings.

### 1. One agent, called by the chat

The chat calls an agent when a request fits its description, or when you name it. Several
independent agents can be called in one round; on a llama-server with several slots they run at
the same time.

### 2. A team: a coordinator and its members

Tick agents under **Team** and the agent becomes a **coordinator**. It splits the request, briefs
each member, checks what comes back and answers for the result. **Team calls per run** caps how many
member runs it may start. Set a member's **Offered to** to *Its coordinators only*, so the chat
cannot go around the coordinator.

### 3. Before and After: a fixed chain around a call

Each agent has two optional neighbours, and a **Replace** switch for each:

| | Replace off (append) | Replace on |
|---|---|---|
| **Before B** | The agent gets the original task, followed by B's answer. Use it to add context: look up facts, load the user's preferences. | The agent's task is B's answer only. Use it to rewrite the request: turn a vague request into a spec. |
| **After A** | A gets the same task, not the answer. The caller gets both answers. Use it for an independent second job, such as a check made from the request alone. | A gets the agent's answer, and the caller gets **A's answer instead**. Use it as a gate: review, rewrite, or settle the result. |

Chains nest: a Before or After agent can have neighbours of its own. With **Tell** on (the
default), each agent is told who runs around it, in words built from the neighbours' own names,
descriptions and tools. It then writes for its After agent instead of for the chat.

The shipped coding team is this mechanism plus the built-in check: Planner's After is Lead (Replace
on), so Lead gets the request with Planner's answer, which names the spec, and the chat gets Lead's
answer instead of Planner's. Lead is *Checked by Tester*: after it, the Tester checks the
work against the numbered requirements; on **DONE** Lead's *Closing* (Closer, an agent marked
☐ Closer) settles the Tester's tests and documents the build, then Lead's After (Project) runs; on
**NOT DONE** the chain stops and the caller gets the verdict and a hint for the fix.

### The Tester: the one role in code

The Tester has no file and no prompt to edit — only its model, rounds and time limit per command,
on the Agents card. What it does is the same in every project, so its verdict can be relied on:
the requirements come from the spec's R-numbers (or are numbered from the request) and are then
fixed; it reads blind (not the change's source or the builder's tests); a requirement passes when
the command given for it exits 0, run by the app, not reported by the model; a test edited after
it failed does not count as a pass. See [`AGENTS.md`](AGENTS.md#the-tester-one-built-in-check) for
what the user sees, and `dev/AGENTS_DESIGN.md` ("Design 2026-12-18") for why.

What other agents learn of it is generated from the boxes, never hand-written: a checked agent gets
a section saying the Tester follows and reads what a user sees; its caller's line says its answer
comes with DONE or NOT DONE; a closer gets a standing contract. Everything else stays configuration.

### 4. Agents only: the chat as a router

**Agents only** turns the chat into a dispatcher: it picks the agent, writes the task, waits, and
reports. Every piece of work then goes through an agent whose tools and chain you configured.
**Follow-up agent rounds per message** (default 2) stops it from starting round after round of
checks by itself.

### Workspaces, when the work changes files

For agents that change a project, **Each run → gets a workspace of its own** gives every run its own
copy (on git: a worktree on its own branch). Two copies of one agent can then work at the same time.
When the run ends, the app commits what was left, merges it back, and removes the copy. A **Report
only** agent's work is kept on a branch instead of merged, for you to look at or merge (the newest
3 kept); nothing reads a verdict from it. Agents that only read, fetch or answer
need none of this: leave **Each run** on *works in the project folder*.

---

## Writing agents for any kind of work

Agents live in a project, so a non-coding team needs a folder too. Any folder works as the
project: a notes folder, a research folder. Point the **Project** button at it. A git repository
is needed only for workspaces.

Three teams, written as files. Each loads in the app with no errors; drop them into a folder's
`.lumispec/agents/` to try them.

### A morning briefing: an After that replaces

`Headlines` reads the front pages; the app then hands its list to `Briefing editor`, whose answer
reaches the chat **instead of** the raw list. The editor has no tools at all, so it cannot fetch
anything new: it can only edit what it was given.

```markdown
---
name: Headlines
description: Reads the front pages of the news sites it is given and lists their main stories, one line each, with the link.
useWhen: the user asks for today's news, headlines or a briefing
notFor: questions about one story in depth; anything that is not news
model: main
tools: web_fetch, current_datetime
maxRounds: 12
resultChars: 6000
think: false
unattended: true
workspace: off
after: briefing-editor
afterReplaces: true
---

## Role
A news reader. You read front pages, never articles.

## How to work
- Fetch each site's front page once with web_fetch.
- Take the stories as the page ranks them; skip ads, live tickers and sections.

## What to return
- One line per story: the site, the headline as written, the link. At most 15 per site.
```

```markdown
---
name: Briefing editor
description: Turns a list of headlines into a short morning briefing grouped by topic.
useWhen: a headline list must become a briefing
notFor: finding news (it has no tools)
model: main
tools:
maxRounds: 2
resultChars: 3000
think: false
unattended: true
offeredTo: team
workspace: off
---

## Role
An editor. You write only from the list you are given.

## How to work
- Group the stories by topic; merge the same story from several sites into one line that names them all.
- Keep each story's link.

## What to return
- At most 10 lines under 3–5 topic headings, the most important first. Nothing that is not in the list.
```

### A research desk: a coordinator and a reader

`Research lead` may search but not read pages; `Source reader` may read one page but not search.
Each tool limit is enforced, so the lead has to delegate the reading, and each page is read in a
context of its own. The lead thinks; the reader does not need to.

```markdown
---
name: Research lead
description: Answers a research question from several sources: has the source reader read each one, compares what they say, and answers with the evidence.
useWhen: a question needs several sources read and compared
notFor: a single fact (ask the chat); news headlines (ask Headlines)
model: main
tools: web_search
maxRounds: 20
resultChars: 8000
think: true
unattended: false
workspace: off
team: source-reader
teamCalls: 6
---

## Role
A research lead. You decide what to read; the source reader reads it.

## How to work
- Search, pick at most 5 sources that disagree or add something, and brief the source reader on each: the URL and exactly what to extract.
- Compare what comes back. Where sources disagree, say so; do not pick a side without evidence.

## What to return
- The answer in a paragraph, then one line per source: what it says, and its link.
```

```markdown
---
name: Source reader
description: Reads one web page and extracts exactly what its brief asks for, with quotes.
useWhen: one page must be read for specific facts
notFor: searching; judging between sources
model: main
tools: web_fetch
maxRounds: 4
resultChars: 3000
think: false
unattended: true
offeredTo: team
workspace: off
---

## Role
A careful reader of one page.

## What to return
- What the brief asked for, each fact with a short quote from the page. "Not on the page" when it is not.
```

### A mail assistant: the user stays in charge

`Reply drafter` may use only `mail` and `memory`. Saving a draft always asks you first, even under
Autorun, and the Mail plugin has no send action at all. **Unattended** is off, so when a reply needs
a decision only you can make, the agent stops and asks.

```markdown
---
name: Reply drafter
description: Reads a mail thread and saves a draft reply in the user's own voice. Never sends: the user reviews and sends it.
useWhen: the user asks for a reply to a mail to be drafted
notFor: sending mail; cleaning up the inbox
model: main
tools: mail, memory
maxRounds: 8
resultChars: 2000
think: false
unattended: false
workspace: off
---

## Role
The user's assistant for mail replies.

## How to work
- Read the thread with mail. Read the user's memories for how they sign and address people.
- If the reply needs a decision only the user can make (a date, a price, yes or no), stop and ask.

## What to return
- One line: the draft was saved, to whom, its subject.
```

### Checklist for a good agent

1. **One job.** If *What it does* needs "and" twice, it is two agents.
2. **The fewest tools that do the job.** Each tool left out is a mistake the agent cannot make. An
   agent with none (an editor, a translator) is often the most reliable of all.
3. **Write the routing lines for the chat.** *What it does*, *Use it when* and *Not for* are all the
   chat reads. *Not for* is what stops it calling the wrong agent.
4. **Say what to return, exactly.** The answer is all the caller gets, and is capped: ask for the
   shape you need (one line per item, a table, a verdict first).
5. **Put fixed steps in the structure, not in the prompt.** A check that must always happen is an
   After agent, not a sentence asking the agent to check its work.
6. **Pick the model per job.** A small local model with Think off for fetching and reformatting; a
   stronger model, or Think on, for a coordinator that plans.
7. **Unattended when nobody is there to answer**; off when the agent may need your decision.
8. **Use Preview prompt** in the editor to see exactly what the agent will read, then test on a
   real request and read its run in the **Timeline**.

You can also describe the agent in one sentence and let **Draft from description** write the first
version of every field. It picks only tools that are switched on, and never ticks one with open
access for you.

---

## Seeing what happened

Every run is recorded: rounds, waits for a free slot, tokens, each tool call and its result, each
brief and answer. The **Runs** tab lists runs; the **Timeline** shows one conversation's runs as a
tree, indented by who called whom; the **Supervisor** reads it all and reports what is worth a
look. Runs are also written to `logs/agent-runs_YYYY-MM-DD.jsonl`.

---

## Limits

Every run is bounded, so a confused model cannot loop or grow forever. The limits follow three
rules:

1. **The app holds the limit; the model is only told about it.** A limit is never left to the
   model to respect.
2. **Reaching a limit ends the work gracefully.** The agent is made to answer with what it has and
   to say what it did not finish. Then the caller is told the run was cut short.
3. **The limits you will want to change are settings.** The rest are fixed in code, as guards
   against runaway runs.

### Per agent: set in the editor or the agent's file

| Limit | Default | Range | When it is reached |
|---|---|---|---|
| **Tool rounds** (`maxRounds`) | 8 (templates: 80; Explainer 40) | 1–140 | One last round without tools: the agent must answer now, honestly about what it did not finish. A coding agent first commits what it changed. |
| **Answer length** (`resultChars`) | 8,000 characters | 500–40,000 | The answer is cut at the last full line, with a note to the caller: how much was kept out of how much. |
| **Team calls per run** (`teamCalls`) | 6 (Lead: 30) | 1–100 | A further call to a member is refused: "write your answer now from what the team has reported". |
| **Tell the agent its limits** (`tellLimits`) | on | on / off | Not a limit: it decides whether the prompt states the answer length and the rounds. The limits apply either way. |

Fixed per-agent bounds, checked when the file is saved: at most **8 members** in a team, **30 tools**,
a **20,000-character** prompt, a name of **40** characters, *What it does* **500**, *Use it when* and
*Not for* **150** each. Teams are **one level** deep.

### Per message: what the chat may do

| Limit | Default | Where to change it | When it is reached |
|---|---|---|---|
| **Chat tool rounds** | 20 | `CHAT_MAX_TOOL_ROUNDS` in `.env` (1–100) | The chat must answer with what it has. |
| **Follow-up agent rounds** | 2 | Plugins → Agents card (0–10) | After the first round of agent calls for your message, the chat may start this many more. Then the `agent` tool refuses, and the chat must tell you what was done, what is left and what it would run next. Agents called together in one round count once. A coordinator's team calls and Before/After runs are not counted. Your next message starts again. |

### Inside every run: fixed in code

These apply to the chat, the task pipeline and every agent alike. They catch a model that is stuck.

| Limit | Value | What happens |
|---|---|---|
| Calls in one round | 4 | Further calls in the same answer do not run; the model is told which were dropped. Also caps how many agents the chat starts in one round. |
| Same call, same arguments | 3 times | The tool is switched off for the rest of the run, and the model is told why. A team member's answer resets the count, so a coordinator may test again after each fix. |
| Unreadable tool calls in a row | 3 | The run stops trying to use tools and answers. |
| Context: room | 65% of the window | An agent's oldest file reads (of files not changed since) are cut down, keeping the 3 newest whole. |
| Context: wind-down | 80% of the window | Older tool results are trimmed and the next round is the last: answer now. The window is the live slot's `n_ctx`; an agent plans with the smallest slot on offer. |
| Questions to you (`STOP`) | 3 per run, never in the last round | Past that, the agent decides itself and lists what it assumed. |
| Commit before the end | 3 rounds | A run cut short with uncommitted changes gets up to 3 rounds to commit them. |
| Before/After nesting | 6 deep | A guard only: loops are refused when the file is saved. |
| One tool result | 50,000 characters | Cut, with a note. Larger results are shortened before they reach the model. |
| One file read | 15,000 characters | Long files are read in parts. |
| Command output | 8,000 (stdout) / 4,000 (stderr) characters | The end and the failures are kept. |
| Command time | 120 s | `TOOL_TIMEOUT_SEC` in `.env` (10–600). The whole process tree is stopped. |
| Ports for one run's servers | a block of 100 | Each run gets its own block, so parallel runs do not collide. |
| One answer's length in tokens | per model | Set in the **Models** menu (llama: 24,576 by default; Claude: its max tokens). A cut answer says so. |
| PROJECT.md | 6,000 characters | Cut at a line; the agent is told to read the rest. |

The task pipeline has two of its own: **20 tool rounds** per step (fixed), and **32,000
characters** of the previous step's result passed on (`MAX_PREV_RESULT_CHARS` in `.env`).

### What the agent is told

| Always | Only with *Tell the agent its limits* |
|---|---|
| *Rounds left: N* after every round of tool results | Its answer length, and to aim for about 80% of it |
| Its team calls, in the *Your team* section | Its round budget, and to plan its calls to fit |
| *This is your LAST round* when the context is nearly full or the rounds are used up | |
| To report honestly what it did not finish when a run is cut short | |
| Who runs before and after it (with *Tell* on Before/After) | |

### What the caller is told

- **Answer cut:** the note in the answer — how many characters were kept, out of how many.
- **Run cut short** (rounds, room, a repeated call, unreadable calls): a sentence says why and asks
  for the rest as a new call ("Reader ran out of room before finishing: its answer may be
  incomplete…"). With a workspace it also names what came into the project and what was dropped.
  The result's `ended` field carries the reason too. An After agent is always told that the run
  before it ended early.
- **Before agent failed:** the agent and its After do not run; the caller gets "‹Before› did not finish".
- **Checked by Tester:** the result carries `check` — the verdict, a row per requirement and, on NOT
  DONE, the hint to pass on as it is; the closing's outcome is under `closing`. NOT DONE or no
  verdict stops the chain: no closing, no After.
- **Team or follow-up limit:** the refusal itself, with what to do instead.

---

## Known gaps

- **The chat writes an agent's answer out again** to show it to you, which costs time on long lists.
  Material travels by copy, not by reference. Both are on the to-do list.
- **The checks on commands are on their text, not a sandbox.** A tool with open access
  (`run_python`, `agent_source_run`) can do anything your account can; the editor marks them.
- **Quality follows the model.** A small quantized model may bend a rule that Claude keeps. Tighten
  *How to work*, or move the rule into the structure (a tool left out, an After agent).
- **One level of teams.** A coordinator's members cannot coordinate. Deeper work is a chain of
  Before and After agents instead.
- **The limits** are listed in full in [Limits](#limits) above.

---

## Where it lives in the code

| Area | File |
|---|---|
| Agent files: read, validate, write | `src/services/agents.js` |
| One run: prompt assembly, tool loop, limits | `src/services/agentLoop.js` |
| Before / After: what each agent is told | `src/services/agentStages.js` |
| The Tester: rows, blind reads, checks, verdict, hint, texts for other agents | `src/services/tester/` |
| The `agent` tool, teams, the chain runner, Agents only | `src/tools/plugin-agents.js` |
| Tool allow-lists, checked before a tool runs | `src/tools/index.js` |
| Run records and timeline | `src/services/agentRuns.js` |
| Workspaces and their providers | `src/workspaces/`, `src/tools/plugin-workspaces.js` |
| The shipped templates | `src/services/builtinAgents.js` |
