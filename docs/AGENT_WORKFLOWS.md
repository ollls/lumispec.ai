# How work travels between agents

This document follows one request through the agents: who runs next, what each one is handed, what
stops the chain, what is kept between messages, and where you come in. It describes what the app
does today (2.0.1, 2026-12-20), read from the runner (`src/tools/plugin-agents.js`, `runStaged()`).
For the parts themselves see [`AGENTS_ARCHITECTURE.md`](AGENTS_ARCHITECTURE.md); for the user guide
[`AGENTS.md`](AGENTS.md).

---

## The idea: between a loop and a graph

There are two common ways to build with agents:

- **The agentic loop.** One model, a set of tools, and a loop: think, call a tool, read the result,
  repeat until it answers. Simple, and the model decides everything, including what comes next.
  Small models drift: they skip the check, forget the docs, stop early, or wander.
- **The graph.** A workflow engine with nodes and edges, conditions and state machines. Reliable,
  but the workflow is now a program: someone has to design it, read it and debug it.

Lumispec sits between them. **Every agent is an ordinary agentic loop**: its own prompt, its own
short list of tools, its own model, its own context. **Between the loops there is a small, fixed set
of edges**, each one a field on the agent, that the app walks by itself:

| Edge | Set by | Who decides it runs |
|---|---|---|
| **Call**: the chat hands a task to an agent | the agent's description (*What it does*, *Use it when*, *Not for*) | the chat's model |
| **Team call**: a coordinator hands a task to a member | the coordinator's **Team** | the coordinator's model, within its team and its budget |
| **Before**: an agent runs ahead of this one | **Before** (+ *Replace*) | the app, on every call |
| **After**: an agent runs behind this one | **After** (+ *Replace*) | the app, on every call that gets that far |
| **Check**: the Tester judges the work | **Checked by Tester** | the app; the verdict is the app's, from exit codes |
| **Closing**: an agent settles a DONE | **Closing** (an agent marked ☐ Closer) | the app, on DONE only |
| **Continue**: the job is picked up again | the open check, kept per project | you (a button, or "continue") |

That is the whole vocabulary. There are no user-written conditions and no loops between agents: the
one conditional edge, DONE or NOT DONE, is decided in code. A person can read a workflow from the
agents' settings, because each edge is one field with one meaning.

---

## One call, step by step

What happens when the chat (or a coordinator) calls an agent **X**:

```mermaid
flowchart TD
    T([task]) --> B{Before set?}
    B -- yes --> RB[Before agent runs on the task]
    RB -- failed / empty --> STOP1([caller gets: Before did not finish · X does not run])
    RB -- answer --> X
    B -- no --> X[X runs: its own loop, in the project or its workspace]
    X -- error --> STOP2([caller gets X's error · nothing after runs])
    X --> W[workspace closed: X's work brought into the project]
    W --> C{Checked by Tester?}
    C -- no --> A
    C -- yes --> TE[Tester checks against the numbered requirements]
    TE -- NOT DONE / no verdict --> STOP3([caller gets the verdict and the hint · open check kept · nothing after runs])
    TE -- DONE --> CL{Closing set?}
    CL -- yes --> RC[Closer settles the Tester's tests and the docs]
    RC --> DR[app deletes the Tester's branches]
    DR --> A
    CL -- no --> A{After set?}
    A -- yes --> RA[After agent runs]
    A -- no --> OUT([caller gets X's answer])
    RA --> OUT2([caller gets X's answer + After's, or After's alone with Replace])
```

In order:

1. **Before** (if set) runs on the task as written. If it fails or answers nothing, X does not run.
2. **X runs.** If it works in a workspace, the copy is made first from the project. When X ends, the
   app stops the processes it left running, closes the workspace and **brings its work into the
   project**: all of it if X answered; only what X committed if it was cut short; nothing if it
   failed.
3. **Check** (if X is *Checked by Tester*). The Tester works in a workspace of its own, made from
   the project with X's work in it, and tells X's change apart by the commit X started from. It
   reads only what a user sees, writes its own tests and gives one command per
   requirement. The app runs the commands; exit 0 is a pass. It also reruns the project's **open
   failures** from earlier checks.
   - **DONE**: go on to Closing.
   - **NOT DONE**: the chain stops. The caller gets the verdict and the **hint** (failing commands,
     the branch with the Tester's tests, the original request). The check stays **open** for the
     project.
   - **No verdict** (nothing could be checked: uncommitted changes in the project folder, the
     Tester's model refused before every requirement had a check): the chain stops too. The caller
     gets a hint: the reason, "call X again with this hint as it is" once it is cleared, and the
     original request. A project with no commit (or no repository) never gets this far: X is not
     started. Nor does one that already has uncommitted changes when X is called (2026-12-26): the
     call comes back at once with the files.
4. **Closing** (on DONE, if set). The Closer settles the Tester's tests (keeps what adds coverage,
   wires it in, removes the rest, including tests from earlier checks a fixer merged) and documents
   the build. Then the app deletes the Tester's branches for X. If the Closer fails, the branches are
   kept and the chain goes on.
5. **After** (if set). It runs in the project X worked on, with X's work already in it.
6. **The answer** goes back to the caller: X's answer, plus the verdict, the closing and After's
   answer, or After's answer alone with *Replace*.

Each Before, Closer and After is itself an ordinary call: it can have its own Before and After.

---

## What each agent is handed

An agent sees nothing but its task. The app writes each hop's task:

| Agent | Its task |
|---|---|
| **Before** | the task as the caller wrote it |
| **X**, Before with *Replace* off | the task, then "From ‹Before›:" and Before's answer |
| **X**, Before with *Replace* on | Before's answer alone (Before rewrote the request) |
| **Tester** | X's task; when that task is a NOT DONE hint, the original request inside it |
| **Closer** | the verdict (DONE, the requirements), the spec if any, the Tester's branch and its files, and the earlier checks' tests already in the project |
| **After**, *Replace* off | "‹X› has finished the request below; its work is in your folder", then X's task: an independent job on the same request |
| **After**, *Replace* on | X's task, then X's answer: After works on the answer, and its answer replaces X's |
| **A member** (team call) | what its coordinator wrote |

If X stopped early (out of rounds, out of room), its After is told so: "its work may be incomplete".
With **Tell** on (the default), every agent is also told who runs around it, so it writes for its
After instead of for the chat.

---

## What stops the chain

| What happens | What runs after it | What the caller gets |
|---|---|---|
| Before fails or answers nothing | nothing | "‹Before› did not finish", X did not run |
| X fails | nothing | X's error |
| Tester: NOT DONE | nothing (no Closing, no After) | the verdict and the hint; the check stays open |
| Checked X, project has no commit | nothing — X does not start | why, and that the first commit is the user's |
| Tester: no verdict | nothing | why nothing could be judged, and a hint carrying the original request |
| Closer fails | After still runs | the closing failure; the Tester's branch is kept |
| After fails | — | X's answer, and After's failure |
| After answers nothing, *Replace* off | — | X's answer (accepted) |
| After answers nothing, *Replace* on | — | X's own answer, with a note |
| After needs a plugin that is off | skipped, one line | X's answer, "‹After› skipped: the … plugin is off" |
| An agent asks questions (STOP) | that agent pauses for your answers; the chain waits | — |

---

## Where each agent works

- **Folder.** An agent works in the current project, or in a **workspace**: a git worktree of its
  own, on its own branch, merged back when the run ends. Two copies of one agent can then work side
  by side. Before, Closer and After run in the folder X worked in, with X's work already there.
- **Report only.** An agent's work is kept on a branch instead of merged (the newest 3 kept); the
  Tester's own work is always report only.
- **Test command.** Each run knows the project's test command (set on the Project button, or found
  in the project); a workspace copy takes its project's command. The Tester runs its own commands,
  not this one.
- **Plugins.** An agent's tools belong to plugins. With a plugin off, an agent that needs it is not
  offered to the chat; as an After, it is skipped with one line; as a Before or a member it cannot
  run, and the caller is told.

---

## Bounds: why the graph stays small

| Bound | Value |
|---|---|
| Cycles through Before, After, Closing or Team | refused at save; a hand-edited file with one is not offered |
| Before / After nesting | 6 deep at most |
| Teams | one level: a member has no team of its own |
| Team calls per coordinator run | 6 by default (the agent's *Team calls per run*, up to 100) |
| Tool rounds per agent | the agent's own limit (1–140); the run winds down at the end |
| Agent rounds per user message (the chat) | the first round plus 2 follow-ups by default (Agents card, 0–10) |
| Tester | its own rounds (60) and a time limit per command (60 s), on the Agents card |
| Answer length per agent | the agent's own limit; longer answers are cut at a line, and the caller told |

The bounds are what keep a small local model safe in a multi-agent workflow: it only has to do its
own job; it is never trusted to hold the structure together.

---

## Between messages: what is kept

A chat turn ends; the work does not have to. These outlive the turn, the conversation and a restart:

- **The project itself.** Every agent's work is committed in the project. The next agent starts from
  it.
- **PROJECT.md**, the project's briefing. Every agent that reads files gets it in full before it
  starts (the chat too, with its PROJECT.md toggle on). The Project agent keeps it current after
  each DONE; the Agents panel reminds you when it falls behind.
- **The open check.** A NOT DONE stays open for the project (in the app's data, `data/tester/`),
  until a check passes its failures or you dismiss it:
  - every later check in the project reruns those failures, whichever agent is checked;
  - the Agents panel shows it with **Continue** and **Dismiss**, and the reply where it stopped has
    **Continue**;
  - the chat is told of it, so typing "continue" works too.
- **The Tester's branches** (`report/tester-…`), with its tests, until a DONE's Closer settles them.

Continue is the one edge that crosses messages, and it is yours: the app never restarts a job by
itself.

---

## Where you come in

| Moment | What you do |
|---|---|
| Before anything runs | write the request; choose which agent, or let the chat choose |
| An approval | allow or deny a command, a write, a mail draft… (Autorun skips most; never the outward-facing ones) |
| An agent's questions (STOP) | answer, or let it decide and list what it assumed (Unattended: nobody is asked) |
| The verdict | DONE: read the caution line, the closing, the docs. NOT DONE: Continue, Dismiss, or change the request |
| A test changed after it failed | decide which is right: the program or the test |
| Between steps (collaborative coding) | look at what came back, then decide the next step |

The same edges serve both ways of working:

- **Autonomous agents**: you give the request once, and the edges carry it to a verdict (Planner →
  Lead → Tester → Closer → Project).
- **Collaborative coding**: you take one step at a time, calling one agent, coding with the chat or
  asking questions, and look at each result before the next. Checked agents still get the Tester,
  and DONE still brings Closer and Project. See [`COLLABORATIVE.md`](COLLABORATIVE.md).

---

## Worked example: the shipped coding team

```mermaid
flowchart LR
    U([request]) --> P[Planner<br/>writes plans/‹name›.md]
    P -- "After, Replace on:<br/>request + Planner's answer" --> L[Lead]
    L -. "team calls" .-> C1[Coder]
    L -. "team calls" .-> C2[Coder]
    L --> T{Tester}
    T -- NOT DONE --> H([hint to the chat · open check · Continue])
    T -- DONE --> CL[Closer<br/>tests and docs]
    CL --> PR[Project<br/>PROJECT.md and wiki]
    PR --> ANS([answer to the chat])
```

- **Planner** writes the spec to `plans/‹name›.md`. Its **After** is **Lead** with *Replace* on: Lead
  gets the request followed by Planner's answer (which names the spec), and the chat gets Lead's
  answer instead of Planner's.
- **Lead** is a coordinator: it splits the spec and has **Coders** build the parts side by side, each
  in its own workspace.
- **Lead** is *Checked by Tester*: the Tester checks the merged work against the spec's R-numbers.
- On **DONE**, Lead's **Closing** is **Closer**, then Lead's **After** is **Project**.
- On **NOT DONE**, the chain stops at the verdict: the chat gets the hint and usually calls Lead
  again with it, within its follow-up rounds (the chat's choice, not the app's); past them, the check
  stays open for **Continue**.
- **Coder Solo** is the same chain for smaller work, without a team: Coder Solo → Tester → Closer →
  Project.

Nothing in this example is code except the Tester: the rest is fields on five agent files, which you
can change, extend or replace.

---

## What is deliberately not there

- **No conditions you write.** An edge always runs when its agent gets that far. The one branch,
  DONE or NOT DONE, is the Tester's, and it is decided by exit codes in code, not by a prompt.
- **No loops between agents.** A fix after NOT DONE is a new call, made by the chat (within its
  follow-up rounds) or by you (Continue), never by the chain itself.
- **No shared state but the project.** Agents hand each other text (tasks and answers) and files
  (commits). There is no hidden blackboard to debug.
- **No roles in the runner** except the Tester. "Planner" or "Lead" are prompts and fields; the
  engine runs what the fields name.

Each of these keeps the workflow readable by the person who runs it.
