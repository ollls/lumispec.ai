# Agents

An **agent** is an assistant of your own that the chat can hand one job to: it has its own
instructions, its own short list of tools and its own model, does the job in a context of its own,
and gives back only its answer. The chat then uses that answer in its reply.

Typical uses:

- **Keep the chat small.** A "headlines" or "research" agent reads long pages in its own context
  and returns a 2,000-character list. The chat never carries the pages.
- **Fewer tools, better focus.** A small local model given only `web_fetch` and one clear job stays
  on task better than one choosing from thirty tools.
- **Another model for one job.** A local chat with one agent on Claude for hard questions, or a
  Claude chat with a free local agent for bulk work.
- **Work in parallel.** On a llama-server with several slots, two agents asked in one round run at
  the same time.
- **Get software built: autonomous agents.** *Planner* writes the spec, then a *Lead* agent splits the work, has
  copies of *Coder* build the parts side by side and runs the tests, and the built-in *Tester*
  checks the result against the request (see **Templates** and **The Tester** below).

### Autonomous agents, or collaborative coding

There are two ways to build software with Lumispec, and you can mix them in one project:

- **Collaborative coding**: you drive, one step at a time, and look at each result before the next.
  A step can be **one agent for one job** (ask Planner for a spec and read it, then ask Coder Solo
  to build it; ask Project to update PROJECT.md), **direct coding** with the chat (it reads,
  proposes, shows each change as a diff and runs the tests), or **questions** (to the chat or to
  Explainer). You're in the loop on every step, and the work is done when you say so. Guidelines:
  [`COLLABORATIVE.md`](COLLABORATIVE.md).
- **Autonomous agents**, with this plugin. You give the request once, and the agents carry it to a
  verdict: *Planner* writes the spec, *Lead* has *Coders* build the parts, the built-in *Tester*
  checks every numbered requirement, and the app, not a model, decides **DONE** or **NOT DONE**.
  On DONE *Closer* settles the tests and docs and *Project* updates PROJECT.md. You come in at the
  start, at the verdict, and for any approval Autorun doesn't cover. When a job stops NOT DONE it
  stays **open** for the project, and **Continue** picks it up (see **The Tester** below).

Autonomous doesn't mean unchecked. Agents ask for approval the same way the chat does
(**Unattended** only stops their questions, it never approves). Each coding agent works in its own
copy of the project, and the Tester can't read the code it judges.

Collaborative coding suits exploring, design questions, Q/A, and changes you want to shape as they go.
Autonomous agents suit well-described features and programs, longer jobs, and work you can leave
running.

How agents work underneath, and how to write agents for any kind of work: [`AGENTS_ARCHITECTURE.md`](AGENTS_ARCHITECTURE.md). How a request travels between agents, step by step: [`AGENT_WORKFLOWS.md`](AGENT_WORKFLOWS.md). Design notes, decisions and measurements: [`dev/AGENTS_DESIGN.md`](dev/AGENTS_DESIGN.md).

---

## Turning it on

1. **Plugins** → **Agents** → switch it on (off by default). While it is off the Agents icon is
   hidden and the chat cannot call agents; the agents you made are kept.
   Switching it on also switches **Workspaces** on, so agents get their own copy each run. You can
   turn Workspaces off afterwards: Agents stays on, and agents set to a workspace work in the
   project folder instead (the editor says so under *Each run*).
2. Open the **Agents panel**: the agents icon in the top bar, right after the Plugins icon (which
   follows Models). The icon shows only while the Agents plugin is on.

## Agents belong to a project

Each project has its own agents, saved inside it in **`.lumispec/agents/`** — one file per agent —
and committed with it like any other file (unless you keep them out of git). The Agents panel
shows the project the chat is working in (the **Project** button) and that project's agents; switch
project and you see, and the chat uses, that project's agents.

**A new project has none.** The panel then offers **Set up agents for this project**: tick the
templates you want — *Planner*, *Lead*, *Coder*, *Coder Solo*, *Closer*, *Project*, *Explainer* (each
brings the ones it works with: Lead brings Coder, Closer and Project; Planner brings Lead and so the
rest; Coder Solo brings Closer and Project) — and, if you like,
**Keep them out of git** (adds `.lumispec/agents/` to the project's `.gitignore`).

With the Workspaces plugin on, the setup box also has **Prepare the project** (ticked): the app makes
the folder a git repository if it is not one, and commits the agent files (with **Keep them out of
git**, the `.gitignore` line) — nothing else. If the folder already holds files of yours that are not
committed, they are listed under it with **Commit my other files too** (unticked): the Tester checks
committed work only, so commit them one way or the other before the first run — but look first that
none holds a password or key, and that build output is in `.gitignore`. If git does not know your
name yet, the panel shows the two `git config` commands to run once.

Without the plugin, nothing is committed for you. Agents that work side by side need a git
repository with at least one commit; without one they work in the project folder, one after another.
In a terminal, in the project folder:

1. `git init` (if the folder is not a repository yet)
2. Set up the agents in the panel
3. `git add .lumispec && git commit -m "Agents"` (with **Keep them out of git**:
   `git add .gitignore && git commit -m "Agents"`)

Do step 3 before the first run: while `.lumispec/` (or `.gitignore`) has changes git has not
committed, the Tester gives every check NO VERDICT. With the plugin on, the panel names them in
yellow above the project's agents, with **Commit them for me**. From then on the agents are the project's: change
them as you like; **Reset to template** puts one back, the ↺ chips put back one field, **Delete**
removes it. Templates change with the app; your project's copies do not change by themselves.

Agents cannot change `.lumispec` themselves; you, or the chat when you ask, can. The **Agent
designer** (behind *Draft from description*) belongs to the app, not to a project.

Agents made before this change were moved to `data/agents.old/` in the app's folder; copy one into a
project's `.lumispec/agents/` to use it there.

## Making an agent

Click **New agent**, or start from a **preset**: *Page reader*, *Web researcher*,
*Extractor / list maker*, *Translator*, *Summarizer*. A preset fills every field; change what you
like and **Create agent**.

| Field | What it is for |
|---|---|
| **Name** | How you and the chat refer to it (≤ 40 characters). |
| **What it does** | One or two sentences. **The chat reads this** to decide when to call the agent (≤ 500). |
| **Use it when** / **Not for** | Short lists of request types (≤ 150 each). Also read by the chat; they keep it from calling the agent for the wrong thing. |
| **Model** | *Main* follows whatever model the chat uses; otherwise one of your models from the **Models** menu, by name — a local llama-server, or a Claude model (its task, prompt and tool results go to Anthropic). An agent shared in a project names a model that may not exist on another machine: the panel shows it as "not in Models", and adding a model with that id in Models (or picking another) fixes it. |
| **Tool rounds** | How many times it may call tools before it must answer (1–140, default 8; the templates use 80). |
| **Answer length** | The most the chat gets back (500–40,000 characters, default 8,000). A longer answer is cut at the last full line, and the chat is told. |
| **Tell the agent its limits** | On (default): its prompt states the rounds and answer length, so it plans its calls and keeps its answer short enough. Off: the limits still apply, it just is not told. |
| **Think** | Lets the model reason before it answers: slower, better at planning several calls. Off suits fetching, extracting and reformatting. Greyed out when the model cannot switch it (see below). |
| **Unattended** | Off (default): the agent may stop to ask you questions when something must be answered before it can go on (see **Questions** below). On: it never asks — it decides and lists what it assumed. The Coder templates have it on. |
| **Tools** | Tick what it may use. Tools of plugins that are off are folded away. "Open access" tools (`run_python`, `agent_source_run`) can do anything your account can. Agents run shell commands with `agent_source_run`, never `source_run` (an agent file that lists `source_run` is read as `agent_source_run`). |
| **Prompt** | Its own instructions, in three boxes — **Role**, **How to work**, **What to return** — or as **Free text** (switching keeps what you typed). |

Every limit — these fields, the chat's own, and the fixed guards — with what happens when it is reached and what the agent and its caller are told: [Limits](AGENTS_ARCHITECTURE.md#limits).

**Preview prompt** shows exactly what the agent will read (its prompt plus the app's own sections)
and the line the chat sees, before you save.

Every field carries small marks for where it goes: **Chat** (the line the chat reads), **Agent**
(the agent's own prompt), **Enforced** (applied by the app, never text). A dashed mark means "not
right now"; hover or tab to a mark for details.

### Draft from description

Instead of filling the fields yourself, describe the agent under **New agent** ("reads my bank's
rates page and returns today's mortgage rates as a table") and click **Draft from description**.
The **Agent designer** writes a first version of every field into the form. Nothing is saved: read
it, change anything, then **Create agent**. Two rules it cannot break: it only picks tools that
are on right now (a tool whose plugin is off does not exist for it — turn the plugin on first if
the agent needs it), and it never ticks an "open access" tool for you — it names them, and you decide.

The Agent designer is an **app agent**, listed under *App agents* in the panel: an agent the app's
own features run, never offered to the chat. Open it to change its model (Main by default — a
stronger model writes better drafts), Think, or its prompt (your house style for new agents).
**Reset to default** brings back the shipped version on Main; deleting its file does the same the
next time the panel opens.

### What the chat sees, and what the agent sees

- **The chat sees one line per agent:** its name, *What it does*, *Use it when*, *Not for*, its
  tools, and its model if it is not Main. Nothing else — never the agent's prompt. So anything the
  chat should know about the agent belongs in those fields.
- **The agent sees only the task the chat writes** (plus the date and time). Not your conversation,
  not earlier results, not your files. The chat is told to put everything the agent needs into the
  task. To compare two answers, for example, the chat has to copy both into it.

### Asking for an agent

You do not have to name it: the chat calls an agent when your request fits its description. Naming
it ("use the CNN HEADLINES agent") always works. Several agents can be called in one round when
their jobs are independent ("get me the CNN and the BBC headlines").

The chat still decides for itself what is simple enough to do on its own, and a small local model
often does the work itself: reads the code, edits files, commits — and then no Tester checks it.

### Agents only: the chat only delegates

**Plugins → Agents → Agents only** — or the **Agents only** slider beside the message box, the same
setting (shown while the Agents plugin is on; it holds for every conversation until switched again) —
makes every request go through an agent. While it is on, the
chat's only tool is `agent` (the current time, LLM status, reading this conversation and Memories
stay): it picks the agent, writes its task, waits, and reports the answer. When your items are
done and the agent's answer shows it, it reports and stops; it calls an agent again only for a
failure or contradiction it can name. It cannot read files, run commands, edit or search the web itself, and if it
tries, the call is refused. The agents keep all their own tools.

- It is one switch for the whole app, not per conversation, and takes effect on the next message.
- It narrows the chat only while the project has an agent the chat can call; with none, the chat
  keeps its tools, and the card says so.
- A question about the code needs an agent too. Set up an agent for each kind of request you make:
  Planner for new work, Lead for fixes and follow-ups, **Coder Solo** for one-file jobs (otherwise
  they go to Lead), and an agent with only `source_read` for questions.
- **Follow-up agent rounds per message** (Agents card, default 2): after its first round of agent
  calls for your message, the chat may start this many more; then the `agent` tool refuses and the
  chat must answer you with what was done, what is left, and what it would run next. Agents called
  together in one round count once, and an agent's own team calls (Lead's Coders) do not count.
  Your next message starts the count over. This applies with Agents only off too.
- Books' **Book only** narrows the chat the same way: only one can be in effect, so turn one off
  (both cards warn when both are on).

### Teams: an agent that leads other agents

Tick agents under **Team** and the agent becomes a **coordinator**: it gets your request from the
chat, splits it, hands each part to a member with its own brief, checks what comes back and answers
the chat with what the team did. For example *Lead* (on Claude) with *Coder*.

- **One level only.** Members cannot call anyone — not each other, not the coordinator — and an
  agent in someone's team cannot have a team of its own. The coordinator passes results between them.
- **Team calls per run**: 6 unless you set another number (1–100) under the Team list; each call is
  one member's whole run. Leave room for fixes after the parts are built — Lead's template has 30.
  Up to 8 members.
- **Offered to: Its coordinators only** keeps a member out of the chat's list, so the chat cannot
  skip the coordinator and brief the Coder itself. The list shows it as "team only — called by Lead".
- A member that cannot run (switched off, a tool off) is left out of the team; with none left the
  coordinator is not offered.
- Approvals read *Agent "Lead › Coder" asks…*. In the live block and the Runs tab a member's run sits
  under its coordinator's. Stop ends them all.
- **Main** for a member still means the chat's model, not the coordinator's.

### Where agents work: the project folder

An agent has no folder of its own. Every agent works in the project the chat works in — the folder
the **Project** button sets — or, with a workspace (below), in a copy of it made for that run.
`source_test` runs that folder's test command, also set on the **Project** button (else
`SOURCE_TEST` for the `.env` folder, else one worked out from the folder: `npm test`, pytest or
unittest, cargo, go, make). In an agent's run, a `source_test` on a folder that has not changed since
the same command last ran (same commit, same changed and new files) is not run again: the agent gets
that run's result back, marked "not run again". The chat is told the project folder, and told never to write folders,
`cd` or "working directory" into a task.

Inside its folder an agent commits on the branch the folder is on. It cannot create or switch
branches, make or remove worktrees, run `git init`, point git at another folder (`-C`), `cd` out of
its folder (except to `/tmp`), or change anything under `.lumispec` — through `source_git`,
`agent_source_run` or the file tools. Nor can it stop processes by name, pattern or port (`pkill`,
`killall`, `kill $(pgrep …)`, `xargs kill`, `fuser -k`): only by a PID it started, or `pkill -f` with
a path inside its own folder — in the abc1 run agents ran `pkill -f test`, which could have stopped
this app or llama-server. These are checks on the command text, not a sandbox.

What an agent leaves running — a server started in the background, by a command or by its tests —
is stopped when its run ends, and so is anything still running from its workspace when that
closes. The run's result names what was stopped. A server lives across one run's commands, never past
the run: the next agent starts its own.

Compiled programs and object files an agent adds (recognized by their contents: ELF, Mach-O, PE,
Java classes, WebAssembly, static libraries) are left out of its work before it is brought into the project, and its result
names them. A binary the project already tracks is left alone. Add a `.gitignore` for build output.

### Duplicate

**Duplicate** (at the bottom of the editor) makes a copy of the saved agent — same settings and
prompt — called "<name> copy", **switched off**. Change it, then switch it on.

How the chat chooses: it never reads an agent's prompt. It picks from one line per agent — the
**name, What it does, Use when, Not for**. A copy with the same line as its original gives the chat
two agents it cannot tell apart, which is why a copy starts off, and why the list warns ("the chat
cannot tell it from …") when two agents that are on share the same What it does or Use when. Give
the copy a line of its own — e.g. Use when "I ask for a quick prototype" — or switch the original
off if the copy replaces it. Duplicating an agent made from a template is the way to make your own
variant while keeping the template's version as it is; the copy is plain (no template mark, no
Reset to template).

### Templates: Planner, Lead, Coder Solo, and their helpers

The app ships seven **templates**. They are never offered to the chat by themselves: **Set up agents
for this project** (or **Add from templates** in a project that has some agents) copies the ones you
tick into the project.

| Template | Does | The chat can call it |
|---|---|---|
| **Planner** | for new work in several parts: turns the request into numbered, testable requirements — each with a *Check:* line saying how it will be shown to hold — writes them to `plans/<name>.md` in the project and commits it at once, ending with facts about the code the request touches; answers with that path and one line per requirement. Writes no code. May stop and ask you first (see **Questions**). **Lead** runs after it, with the request and Planner's answer. Brings Lead, Coder, Closer and Project with it | yes — for new work |
| **Lead** | splits the work into parts, briefs copies of Coder in one round, runs the tests, sends fixes. Changes no files itself (tools: `source_read`, `source_test`). Reads Planner's spec when there is one; copies the request's rules into every brief word for word; before answering, names the test for each acceptance criterion and greps the changed files for stubs; every claim in its answer names its evidence or says *not checked*. Asked again after a Stop, it checks what the project already has and sends only what is missing — so **to continue a stopped build, send the request again**. **Checked by Tester**, *Closing:* Closer, **Project** after it (on DONE). Brings Coder, Closer and Project with it | yes — for a fix or follow-up to work already built; after Planner for new work |
| **Coder Solo** | a one-part coding job straight from the request: code and tests, run and committed. Unattended. **Checked by Tester**, *Closing:* Closer, **Project** after it (on DONE). Brings Closer and Project with it | yes |
| **Coder** | builds one part Lead briefs it on, runs its own test file and commits; runs a command its brief names (another compiler, a build) with `agent_source_run`, never tries the program by hand. Unattended. Each run in a workspace of its own | no — Lead calls it |
| **Closer** | a **☐ Closer**: runs only after the Tester's **DONE** on Lead's or Coder Solo's work. Settles the Tester's branch — brings in only the tests that add to the project's own (wired into the test command, `.gitignore` for their build output), runs the suite once — and the app deletes the Tester's branches after it. Then documents what was built: `docs/<name>.md` (named like the spec in `plans/`), written from the code and the program's own `--help`, ending with *Differences from the spec* and *Pitfalls found*; the README links to it, and the spec gets *Status: built — documented in docs/<name>.md*. Unattended; a workspace of its own | no — runs from a checked agent's *Closing* |
| **Project** (was *Wiki*; file `wiki.md`) | keeps **PROJECT.md** up to date, building it from `wiki/`, which it brings up to date first: indexes the markdown files that are new or changed since their entry, removes entries whose file is gone; then brings **PROJECT.md** up to date (see below), indexes it last, commits — or answers "Wiki up to date". Works in the project folder (no workspace: in a copy every file looks new, and it would rebuild everything). Without Project, nothing runs after the closing; with the Wiki plugin off it is set up anyway (the setup dialog says so) and skipped with one line, *Project skipped: the Wiki Index plugin is off* — the rest of the chain is not affected. The Agents panel shows it before a run: an amber bulb on its entry, a ⚠ on Lead's and Coder Solo's | yes — "update PROJECT.md", "build the wiki", also with Agents only on; and after Lead and Coder Solo, on DONE |
| **Explainer** | answers questions about the project — how something works, where it is, what calls what — from its code and docs, starting from PROJECT.md when there is one, each fact with its `file:line`. Reads only (`source_read`): changes nothing. No workspace | yes — questions, also with Agents only on (where the chat must hand every request to an agent) |

**PROJECT.md — the project's briefing**: every agent that can read files gets the whole of
`PROJECT.md` (at the project's root) in its prompt, the way CLAUDE.md reaches Claude Code: what the
project is, its build/test/run **Commands** (copied from the build file and README, never invented),
**Where things are**, the **Rules** that break the project when ignored, **Conventions**, and **Docs
by topic**, plus **Open discrepancies** — where two files disagree on a fact, both places named, until they agree. Project writes and corrects it on every run, from the project itself; Closer's as-built
document has a *Pitfalls found* section — what the build ran into — and Project carries the lasting ones
into Rules. A section **Notes (by hand)** is yours: Project copies it unchanged, so a rule you add there
stays. The page is as long as the project needs. Up to 6,000 characters agents get it whole; past
that they get its opening, **Commands** and **Rules** as written, and every other section as its
heading with its line number — they read a section from the page when their work needs it. Nothing
in that outline is written by a model, so it is never out of date and never drops a rule. Project
indexes PROJECT.md again only when the page changed.

**A reminder when PROJECT.md falls behind**: Project runs by itself only after a checked agent's
DONE. After work outside that chain (coding with the chat, a Coder without the Tester), the Agents
panel shows *PROJECT.md: N commits since it was last updated* from 3 commits on, with **Update it**,
which asks the chat to call Project (or *No PROJECT.md yet* with **Create it**). There is no switch:
the line shows only when the project has a Project agent and the Workspaces plugin is on, and it goes
away once Project commits PROJECT.md.

**PROJECT.md is the agents' way in; `wiki/` is Project's working material**: agents are not told to
search `wiki/` (until 2026-12-16 they were, and seldom did). PROJECT.md is always in their prompt,
and its **Docs by topic** names each document with what it covers, so an agent goes from the page
straight to the document. The overviews in `wiki/` are what Project writes Docs by topic from, and how
it knows which documents changed since its last run; the chat's wiki plugin still uses them too.
Together with Closer's `docs/<name>.md` this closes the loop: code and its document → Project indexes
it and updates PROJECT.md → the next Planner and Lead read what was really built.
The wiki indexes the project's own markdown only: `.lumispec/` (the agents' prompt files) is skipped,
like `node_modules/` and build folders, with git or without.

So new work goes **Planner → Lead (with its Coders) → Tester → Closer → Project**; a fix to built work goes
**Lead → Tester → Closer → Project**; a small job goes **Coder Solo → Tester → Closer → Project**. Closer
and Project run only on the Tester's DONE; on NOT DONE the chain stops and the chat gets the hint. A question goes to **Explainer**. You do not have to name an agent: the chat picks
by what each one is for.

All run on **Main** with Think off and up to 80 tool rounds (Explainer 40). An agent made from a template is
marked with a hammer-and-wrench icon and is the project's: edit it, lower its rounds, delete it.
The editor lists the fields that differ from the template as small **↺** buttons — click one to put
that field back, then Save — and **Reset to template** puts everything back at once (your On switch
stays). **Show the template** shows the original. A newer app version does not change your project's
copies by itself: when a template has changed since an agent was written, its card says **template
updated — open to update**, and the editor names what is behind (fields you never changed) and any
template it now works with that the project lacks (Lead → Closer). **Update from template** takes the
new version and adds what is missing — your own changes stay, unlike Reset. Commit the project's
`.lumispec/agents` files afterwards: an agent's work is not brought into a project with uncommitted
changes.

To use them: turn on **Agents** and **Workspaces** (so the copies of Coder work side by side), point
the **Project** button at the project you want built (a git repository with at least one commit),
set up the agents there, and ask the chat for what you want built.

### The Tester: one built-in check

The **Tester** is not a template and not a file in your project: it is built into the app, the same
for every project, and cannot be edited or copied — so its verdict means the same everywhere. It is
listed under *App agents* as **Tester · built in**, with a page that says what it does.

**Checked by Tester** is a box on an agent whose work changes the project (Lead and Coder Solo come
with it ticked). After that agent answers, the Tester checks its work:

1. **The requirements, numbered.** From the spec its task names (`plans/<name>.md`: R1, R2, … with
   their *Check:* lines, as Planner writes them), or, with no spec, numbered from the request. Once
   set, the list is fixed: a requirement cannot drop out, and one nothing checked is *untested*.
2. **Blind.** It reads what a user sees — the README, `--help`, the docs, the spec, the build file,
   the project's unchanged tests — but not the source files the change wrote or the builder's new
   tests: it tests what was asked, not what was built. So a checked agent is told to describe what
   it built in the README and `--help`.
3. **One command per requirement.** It writes its own tests in new files and gives, per
   requirement, a command that checks it. The app runs each command (one approval for the batch
   when Autorun is off; a time limit per command): **exit code 0 is a pass**. A failure is run once
   more; passing the second time is *flaky*, not a pass. A test changed after it failed and then
   passing counts as not passed — and is your call: the chat shows you the change and asks which is
   right, instead of sending an agent after it. A requirement that already passed before the change is flagged — on DONE too, the chat is told which, so you hear of a check that may test nothing new.
4. **The verdict, by the app:** **DONE** only when every requirement passes; anything else is **NOT
   DONE**. **No verdict** only when nothing could be checked (uncommitted changes in the project
   folder, no workspace) — with why, and with a hint for the chat: tell you the reason, then call
   the agent again with the original request, which the hint carries. A checked agent in a project
   with no commit yet (or no git repository) is not started at all: the chat is told to ask you
   for the first commit.

What follows:

- **DONE** — the agent's **Closing** runs (an agent marked **☐ Closer**: the Closer template, or
  your own), then its **After**. The Tester's tests are on a branch `report/tester-…`; the closer
  brings in what adds to the project's tests, and the app deletes the Tester's branches after it.
  Tests from earlier checks that a fixer merged to run them are decided on the same way.
  *Closing: None* leaves the branch for you to merge.
- **NOT DONE** — the chain stops: no closing, no After. The caller (the chat, or Lead for a team
  member) gets the verdict and a **hint**: each failing requirement with its command and output, and
  what to do — merge the Tester's branch, make those commands exit 0, never change the tests. Pass
  it on as it is: the next call fixes, and the Tester checks again, re-running the earlier failures — with its own tests from that check, so a test of the same name written by the fixer does not count.

**An open check stays open** until a check passes it or you drop it — across a restart, a new
conversation, or a switch to another project and back. While the current project has one:

- the **Agents panel** shows it above the project's agents: *⚠ Open: Coder Solo · NOT DONE · 3
  failing (R8, R11, R12)* with **Continue** and **Dismiss**;
- the reply where it stopped has **Continue — call Coder Solo again** under its summary;
- **Continue** sends the chat a message that calls that agent again with the Tester's hint as it is
  (a new message, so the agents get their full rounds again); typing *continue* works too — the
  chat is told of the open check;
- **every later check in the project re-runs its failures**, whichever agent is checked, so a check
  of another agent cannot end DONE while they still fail;
- **Dismiss** drops it (the Tester's branch stays).

In the editor, ticking *Checked by Tester* shows **Closing** (the project's closers, plus *None*)
and changes what **After** means: it runs only on DONE, after the closing — the editor says so next
to it. A closer has a generated contract in its prompt (how to settle the branch), works in a
workspace of its own and is offered to other agents only. The Tester's **model**, **rounds** (60)
and **time limit per command** (60 s) are on the **Agents** card in Plugins, under *Tester*, for the
whole app. It needs a git repository: it compares the work with the commit it started from.

In the reply's summary and the Runs tab the check is a run of its own, *(check)* under the agent,
with DONE / NOT DONE beside it; its detail has a row per requirement and, on NOT DONE, the hint in
full. The closing is *(closing)*.

### Workspaces: copies of one agent working at the same time

Instead of two coders taking turns in one folder, make **one** Coder and set **Each run** to
**gets a workspace of its own — auto** (the Coder, Planner, Closer and Coder Solo templates come set
that way). Every time it is called, the app makes a
workspace for that run from the project folder before the run starts — on git, a worktree
`<project>-coder-1` on branch `agent/coder-1`, the next run `coder-2`, and so on — so a coordinator can
call Coder twice in one round and both copies work at once. A copy starts from the project as of
its last commit.

**With the Workspaces plugin off** (or no git), an agent set to *auto* works in the project folder
instead, like one set to *works in the project folder*: its runs take turns, a run cut short leaves
what it wrote in the project, and **Report only cannot apply** — the agent's files go into the project
like any agent's (no branch). The Tester needs a workspace: without one its check gives no verdict.
The editor says so under **Each run**,
so it is your choice; the result says *worked in the project folder (…)*.

**When a run ends, the app finishes the job by itself** — nobody lists, merges or removes anything:

- The run ended with an answer: whatever it left uncommitted is committed ("Work of Coder"), the work
  is merged into the branch your project is on, and the workspace (folder and branch) is removed.
  The caller is told which files changed in the project.
- The run failed, was stopped, or ran out of rounds or room without an answer: the workspace is
  removed and nothing is applied.
- Its changes conflict with changes already in the project: the merge is undone (the project is
  never left half-merged) and the workspace folder removed, but the work is kept on its branch
  (`agent/coder-4`). The caller is told which files conflicted and which branch holds the work, with
  the agent's answer: Lead then has one Coder merge that branch and settle the conflicts, instead of
  building the part again. You can also merge it yourself (`git merge agent/coder-4`).
- Your project has uncommitted changes in a file the run changed too (or the merge would not be
  clean next to them): nothing is merged. The work is kept on its branch (`agent/coder-1`) and the
  caller is told; commit your changes, then merge that branch yourself. Uncommitted changes in other
  files do not block the merge and are left as they were.

Several runs that finish together are brought in one after the other. A fix is simply a new call:
it starts from the project with the earlier work already in it. The agent and the chat are never
told about workspaces — the agent sees the folder it works in, the chat what changed in the
project. The Runs tab shows where each run worked and what came of it.

**Plugins → Workspaces** shows the workspace providers — how a workspace is made and merged — with
a switch each, and the current project's workspaces that exist now (normally only those of runs
still going; the ✕ removes a leftover one whose work is merged). A kept branch that you have since
merged is deleted by itself when the next workspace of that project is made. Git worktrees is the first; "auto" picks the first provider
switched on that fits the folder (git needs a repository with at least one commit). When none fits,
the runs of that agent take turns in the project folder. The Workspaces
plugin needs Agents (turning it on turns Agents on).

## Questions, and runs nobody will answer

Any agent may stop to ask you questions when something must be answered before it can go on —
wherever it sits: called by the chat, a Before or After agent, or a member of a team. It begins its
answer with `STOP` and its questions, and a dialog shows them (*Agent "Planner" has questions before
it goes on*):

- **Send answers**: the agent gets your answers and goes on with its work.
- **Skip — decide yourself**: the agent decides each question itself, lists what it assumed in its
  answer, and goes on.

Either way only that agent paused: the chain of Before, After and team members goes on as it is set
up. Nothing is cancelled by a question — to end a run, use **Stop**. An agent asks at most 3 times in
one run, and never in its last round.

An agent never asks when:

- its own **Unattended** box is ticked (the Coder templates have it on), or
- the **Unattended** switch under Autorun is on: nobody will answer during this turn, so every agent
  is told to decide and list what it assumed.

Unattended does not approve anything: an approval still waits for you unless Autorun is on too, and
the mailbox and llama-server checks ask even then. A run nobody watches wants both switches on.

## Watching and stopping a run

- **While it runs**, the reply shows a live block: the agent, its model, the round, how long it has
  waited for a free slot, and each tool call with its outcome.
- **Afterwards**, a summary stays under the reply: every agent run of the turn as a tree (Before,
  the members a coordinator called, the Tester's check with its verdict, the closing, After) with rounds, time, failed calls and what a workspace
  brought into the project; a line opens that run in the Runs tab. *Used agent* lists its tool
  calls. The answer itself reaches you through the chat's reply.
- **Runs tab** in the Agents panel: recent runs (also those of earlier days, read back from the
  run logs), newest first, with a timeline per run — rounds,
  waits, tokens, speed, each tool call and its result. A dot on the panel icon shows an agent
  is running.
- **Timeline tab** in the Agents panel: the conversation open in the chat, all its agent runs as
  one timeline in time order, indented by who called whom — each brief (▶, click for the whole
  text), each test and its result, each commit, refused and timed-out commands, what came into the
  project, and how each run ended (■, click for the answer). It stays current while open. The
  Supervisor reads the same timeline (`GET /api/agents/timeline?conversation=ID`).
- **Approvals** an agent's tools ask for (mail, memories, source writes) appear in the chat as
  usual, prefixed with the agent's name. Autorun does not skip the ones it never skips.
- **Stop** ends the agent's run together with the turn.
- Every finished run is also written to `logs/agent-runs_YYYY-MM-DD.jsonl`.

## The Supervisor: "What's new" since you last looked

**Agents panel → Supervisor** (the tab next to Timeline: the review next to the facts it reviews)
shows the Supervisor of the conversation open in the chat. A look that runs keeps going while you
switch tabs or close the panel. **⧉** opens it in its own window — one per conversation, to keep
beside the chat or on another screen; both show the same reports.

- **What's new**: one click, one look. The Supervisor — an app agent — reads what happened since
  its last answer (the first time: since the conversation began): the chat's messages, every agent
  run, its brief, rounds, tool calls and tests, the commits and branches in the project. It answers
  in a fixed shape: **Now**, **What happened**, **Going well**, **Worth a look**, **Evidence**.
- **No memory between clicks**: each click looks only at its own period. Every answer stays in the
  tab (and the window), oldest at the top, with its period and the commands it ran — scroll back
  after the run, or reopen the window after a restart (`data/supervisor/<conversation>.json`).
- **Commands run without asking**, whatever the chat's Autorun; each one shows in the window as
  one short line while it runs (✓, or ✗ with exit code / refused / timed out; hover for the whole
  command), folded under "N commands" once the report is there. Their output is not shown (it is
  kept in the history file). What Autorun never skips (stopping llama-server, the mailbox) is refused —
  there is nobody to ask. It is told to read only, but its run tool is the agents' `source_run`
  with their guards, **not a sandbox**: a read-only tool is planned.
- **Its model is yours to pick**: it has none until you choose one under **Agents → App agents →
  Supervisor**, and keeps it across restarts. A cloud model (Claude) receives what it reads —
  briefs, code excerpts, test output — with every click; the local model shares llama-server with
  running agents, so a click waits for a free slot. Up to 20 rounds per click.
- **Its prompt is yours to change** there too — what to look for and the shape of the answer.
  *Reset to default* brings back the shipped one.
- **Clear** (a second click confirms) removes the reports from the window and its history file; the
  next *What's new* still starts where the last report ended, not at the conversation's start.
- **Stop** (or closing the window) ends a look; nothing is saved and the next click covers the same
  period. A look that ends without an answer is not saved either.

## Think, per model

| Model | Think box |
|---|---|
| Local llama.cpp model whose chat template has a thinking switch (Qwen3.8, Qwen4) | works both ways |
| Claude Sonnet 5.5, Haiku 5.5 | works both ways |
| Claude Opus 5.5, Fable, Mythos | shown on and fixed: these models always think |
| Any other model | greyed out: the model's own default applies |

Measured with a headlines agent on Claude Sonnet 5.5: Think off 12.9 s and 1,304 output tokens,
Think on 21.6 s and 2,589 — but Think on followed the agent's rules more closely. On the local
model Think off was the right choice for the same job (18 s against 69 s for the first,
unpolished version).

## Slots: running agents next to the chat

An agent run on llama-server takes whatever slot is free; the app never names one, and the agent
plans with the smallest slot window on offer.

- **One slot** (most setups): the agent runs after the chat's request, in the same slot.
  llama-server keeps the chat's conversation in its prompt cache meanwhile, so the chat continues
  without reading its prompt again.
- **Two slots:** the agent gets the second slot; the chat's slot and its cache stay untouched.
- **Three or more:** several agents run at the same time. Two headline agents asked in one round
  finished in 25 s instead of about 40, each a little slower than alone.

On some llama.cpp builds `--parallel N` splits `--ctx-size` between the slots (`kv_unified =
'false'` in the startup log): three slots of a 128K window are 43K each, for the chat too. Check
the log, and see [the slot layouts](MODELS.md#slot-layout-one-large-window-or-four-slots).

## Safeguards

- **No tools ticked, but the prompt says "fetch" or names a site?** The editor warns under Tools as
  you type, and the list marks the agent amber. It is a warning, not a block: an agent with no
  tools (a translator, a rewriter) is fine. Such an agent is also told in its prompt that it has
  no tools, so it never claims to have looked anything up.
- **An agent whose tool's plugin is off, or whose model is not set up,** is not offered to the
  chat; the list says why.
- **One level of agents calling agents**: only a coordinator calls agents, and only its own team;
  members call no one. Before and After agents are run by the app, not called.
- **A project with no agents** is said so to the chat, which tells you instead of doing the
  agent's work in its name; switching to such a project shows a note.
- **Tool-call examples in an agent's prompt** use only its own tools.

## Files

Each agent is a markdown file in its project, `.lumispec/agents/<id>.md` (the Agent designer: `data/agents/` in the app): settings in the frontmatter, the prompt as
the body. You can edit it by hand; the app reads it on each use. A file with a mistake is listed
with the error and not offered to the chat until it is fixed.

## Good to know

- **The chat writes the agent's answer out again** to show it to you. For a plain list that costs
  time (50 s for two 25-headline lists in one test). See `TODO.md` for the planned fixes.
- **The chat copies, it does not refer.** Material the agent needs travels inside the task text.
  Passing earlier results by reference is planned (`TODO.md`).
- **An agent with `conversation_read` ticked** can read earlier answers' tool results of the same
  conversation — a deliberate exception to "sees only its task".
- Local agents' quality follows the model: a small quantized model may bend a rule (e.g. keep a
  page label inside a headline) where Claude does not. Tighten *How to work* when you see it.
