# lumispec.ai

> A local-first AI workbench. Chat with your own LLM, point it at your codebase, your portfolio, the web, your mail — and let it, or a team of agents, do the work end to end.

<p align="center">
  <img src="screenshot-dashboard.png" alt="Lumispec showing the World News Dashboard applet built from eight outlets fetched through Browser Search">
  <br><sub>A task pipeline fetches eight outlets through Browser Search (<code>web_fetch</code> in a hidden tab of your own Chrome), and the model renders all 115 stories as an inline HTML applet with source badges, topic tags and filter chips.</sub>
</p>

Connect any [llama.cpp](https://github.com/ggerganov/llama.cpp)-compatible model — or Claude — and get a full chat UI with web search, Python, code editing, interactive visualizations, a task pipeline and agents. It runs on your hardware: no telemetry, no per-token bill unless you choose Claude.

**Latest: [v2.0.5](releases/2.0.5.md)** · [v2.0.4](releases/2.0.4.md) · [v2.0.3](releases/2.0.3.md) · [v2.0.2](releases/2.0.2.md) · [v2.0.1](releases/2.0.1.md) · [v2.0.0](releases/2.0.0.md) · [All versions](CHANGELOG.md)

---

## 🆕 What's new in 2.0.5

A small fix release for **autonomous agents** (see [Two ways to build](#-two-ways-to-build-with-you-or-autonomous)), from the first run of the coding team on Lumispec's own repository.

- **An agent's commit can no longer break `node_modules`.** The `node_modules` link of an agent's working copy, when the agent commits it, is taken out before its work is merged; merged, it used to replace the project's `node_modules` with a link to itself.
- **A checked agent does not start on uncommitted changes.** The Tester gives no verdict on a project with anything uncommitted; you are now told before the run, with the files, instead of after it.
- **Using the app no longer changes tracked files.** Prompts, templates, sessions and tasks start as copies of `defaults/` and are no longer in git. **Upgrading:** copy them aside before `git pull` — see [Upgrade](releases/2.0.5.md#upgrade).

## 🆕 What's new in 2.0.4

A second fix release for **autonomous agents** (see [Two ways to build](#-two-ways-to-build-with-you-or-autonomous)), from end-to-end runs of the whole coding team.

- **Your words reach every agent.** Your message goes into the agent's task word for word, beside the chat's wording of it, and the Tester checks against what you wrote. A spec's *Assumed* cannot override what the request states.
- **Questions and cautions reach you.** The Tester's questions and cautions are listed on the page under its report, and a spec's own reading of your words becomes a question to you.
- **Fewer false verdicts, less wasted work.** Dropping `set -e` from a check script no longer blocks DONE, Lead builds straight after the Planner, and a Coder does not bend a test around another part's fault.

## 🆕 What's new in 2.0.3

A fix release for **autonomous agents** (see [Two ways to build](#-two-ways-to-build-with-you-or-autonomous)), from end-to-end runs of the coding team.

- **NOT DONE means the program, not the check.** A check only bash understands, a test runner that is not installed or a time-out no longer sends an agent to "fix the program": a broken check goes to you with its reason.
- **The chat cannot report agent work nobody did.** An answer that says an agent did the work in a turn that called none is sent back to the model before you see it, and the page marks a commit id that does not exist.
- **Agents waste fewer rounds.** `source_test` finds `make test`, a failed run is run again after a shell command, and a small edit no longer forces a re-read of the file.

## 🆕 What's new in 2.0.2

First tools for **collaborative coding**, where you and the chat work step by step (see [Two ways to build](#-two-ways-to-build-with-you-or-autonomous)).

- **PROJECT.md in the chat.** A slider under the prompt box, shown when the project has a PROJECT.md, gives the chat the project's briefing. It counts as read: asked how to build or run the project, the chat answers from it without reading files. Off, nothing changes.
- **PROJECT.md reminder.** The Agents panel tells you when the briefing has fallen behind the code (*4 commits since it was last updated* · **Update it**).
- **Guides:** [`docs/COLLABORATIVE.md`](docs/COLLABORATIVE.md) for coding with the chat, [`docs/AGENT_WORKFLOWS.md`](docs/AGENT_WORKFLOWS.md) for how work travels between agents.

## 🆕 What's new in 2.0.1

A fix release for **autonomous agents** (see [Two ways to build](#-two-ways-to-build-with-you-or-autonomous)), from end-to-end runs on fresh projects.

- **An unfinished job can be picked up again.** When the Tester says NOT DONE, the check stays open for the project across a restart, a new conversation or a switch to another project and back. The Agents panel shows it (*⚠ Open: Coder Solo · NOT DONE · 3 failing*) with **Continue** and **Dismiss**, the reply where it stopped has a Continue button, and typing *continue* works too.
- **No hollow DONE.** Every later check in the project re-runs the open failures, whichever agent is checked, until they pass.
- **The Tester holds its ground across re-checks.** It keeps the requirements of the first check and your original request, instead of re-declaring them from the last hint. If its model refuses partway, you get *no verdict*, not a false NOT DONE.
- **Its tests don't pile up.** On DONE, Closer decides on the Tester's tests that a fixer merged to run them, not only the newest ones. Python bytecode (`__pycache__`) is never brought into a project.
- **Prepare the project.** Setting up agents in a new folder can also `git init` and commit the agent files, so the first run doesn't end in *no verdict*. Uncommitted agent files are flagged, with *Commit them for me*.
- **Fewer lost tool calls** from local models. Wrapped, nested, mixed-syntax and unclosed calls are repaired: 52 of the 55 lost rounds in the logs now run, one of them a 15,000-character file write. Channel-framed models (Muse Glimmer) no longer drop a call whose header ends early.

## 🆕 What's new in 2.0

- **Agents** *(off by default)*. Assistants of your own that the chat hands one job to — each with its own instructions, tools and model, working in a context of its own and giving back only its answer. A project keeps its agents in `.lumispec/agents/`, committed with it. Ready-made templates build software as a team: **Planner** writes the spec, **Lead** has several **Coders** build the parts side by side in their own git worktrees, the built-in **Tester** checks the result against the request — DONE or NOT DONE, decided by the app from each requirement's check — **Closer** settles it and documents what was built, **Project** keeps PROJECT.md current, and **Explainer** answers questions. Not only for code: agents are plain files, and the app — not the model — enforces their tools, their team and the chain around them. How it works and how to write your own: [`docs/AGENTS_ARCHITECTURE.md`](docs/AGENTS_ARCHITECTURE.md) · Guide: [`docs/AGENTS.md`](docs/AGENTS.md).
- **PROJECT.md** — a briefing every agent reads in full before it starts: commands, where things are, rules, conventions, docs by topic and open discrepancies between documents. The Project agent writes and corrects it from the project itself; your own notes in it are kept.
- **Models menu.** Any number of llama-servers and Claude models, each tested and switched from one panel. API keys live in `.models` (readable only by you, ignored by git), are never shown again, and go only to the address they were typed for. On the first start the model settings in `.env` move there by themselves.
- **A turn survives a page reload.** A chat answer or a task list keeps running on the server when you reload or close the page; come back and it carries on where it is, with any question still waiting for you. **Stop** stops it.
- **Local only by default.** The server listens on 127.0.0.1 and refuses requests from other websites in your browser. `HOST=0.0.0.0` opens it to your network.
- **Qwen4, Muse Glimmer and AMD.** Each model is asked for tool calls in the syntax it was trained on, read from its chat template (not its name), so Qwen4, Qwen3-Coder and channel-framed models such as Muse Glimmer 1.5 work; the Llama Dashboard shows AMD cards with ROCm.

Upgrading from 1.x: see [Upgrade](releases/2.0.0.md#upgrade) in the release notes.

---

## ✨ What it does

- **Chat with tools.** The model searches the web (Tavily, Keiro, DuckDuckGo, or **Browser Search** in a hidden tab of your own Chrome), fetches pages, runs Python, and reads, edits, tests and commits code in a project you point it at — every change shown as a diff first.
- **Applets.** Charts, SVG and HTML apps rendered right in the answer; save one as a template and reuse it.
- **Task pipeline and TaskMaster.** Write a bullet list (or let TaskMaster write it) and each step runs in turn with bounded context; pause for review between steps.
- **Plugins** you switch on as you need them: Mail (drafts that are never sent, reading, clean-up), Memories, Books (chat with a folder or a PDF), Obsidian export, E\*TRADE, travel, Amazon Cart, Wiki, Agents.
- **Precision mode** for numbers: every calculation goes through Python, never the model's head.
- **Sessions and pins.** Colored session types with their own start prompts, pinned chats that survive restarts.
- **Llama Dashboard.** The server behind it: GPU, VRAM, speed, slots, stability.

---

## 🤝 Two ways to build: with you, or autonomous

Lumispec builds software in two ways. They can be mixed in the same project.

| | **Collaborative coding** — you drive, step by step | **Autonomous agents** — the Agents plugin |
|---|---|---|
| **How it works** | You take one step at a time and look at the result before the next: ask one agent for one job (Planner for a spec, Project for PROJECT.md), code directly with the chat (it reads, proposes, shows each change as a diff, runs the tests), or ask questions. You steer, correct and approve. | You give the request once. **Planner** writes the spec, **Lead** has **Coders** build the parts in their own git worktrees, the built-in **Tester** checks every requirement and the app decides DONE or NOT DONE, **Closer** settles the tests and docs, **Project** keeps PROJECT.md current. |
| **You are** | in the loop on every step | at the start and at the verdict — plus any approval Autorun doesn't cover |
| **Good for** | exploring, design questions, fixes you want to see made, anything you want to shape as it goes | well-described features and programs, longer jobs, work you can leave running |
| **When it stops short** | you say what next | the check stays **open** for the project: **Continue** sends the fixer back with the Tester's hint; every later check re-runs the open failures |
| **Done means** | you're satisfied | every numbered requirement's check exits 0, judged by the app, not the model |

Autonomous doesn't mean unchecked. Agents ask for approval like the chat does (**Unattended** stops their questions, it never approves). Each coding agent works in a copy of the project, and the Tester can't read the code it judges. Guides: [`docs/COLLABORATIVE.md`](docs/COLLABORATIVE.md) (step by step, with guidelines gathered from real runs) · [`docs/AGENTS.md`](docs/AGENTS.md).

---

## 🚀 Quick start

```bash
# 1. Clone and install
git clone git@github.com:ollls/lumispec.ai.git
cd lumispec.ai
npm install
npm run css:build              # build Tailwind once

# 2. Configure
cp .env.example .env           # everything in it is optional; models are set in the app

# 3. Start your LLM server (separate terminal — see docs/MODELS.md)
./llama.cpp/build/bin/llama-server \
  -hf unsloth/Qwen3.8-27B-GGUF:Q6_K_XL \
  --n-gpu-layers 99 --ctx-size 114688 --parallel 1 --flash-attn on --jinja \
  --cache-type-k q8_0 --cache-type-v q8_0 \
  --spec-default --spec-type draft-mtp \
  --port 8080

# 4. Run the workbench
npm start                      # → http://localhost:3000, then open Models (see below)
```

**Requirements:** Node.js 20+, and a llama.cpp server or a Claude API key. For fast local inference an NVIDIA GPU, or AMD with ROCm. Developed daily on an RTX 5090 with Qwen3.8-27B (Q6) and one 112K window; smaller GPUs work with an 8B model and a smaller `--ctx-size`.

**Choosing a model, one window or several slots, the full launch scripts and what each flag does:** [`docs/MODELS.md`](docs/MODELS.md).

### 🔑 First start: models and API keys

Models are not set in `.env`. Open the app and click the **Models** icon in the top bar (three stacked layers):

- **llama.cpp** is there already, pointing at `http://localhost:8080`. If your llama-server listens elsewhere, change **Address**, press **Test** (it should answer with the model's name), then **Save**.
- **Claude**: **+ Claude**, paste your API key from the [Claude Console](https://platform.claude.com/), press **Test** — it lists the models your key can use; click one to pick it — then **Save**. **Use this model** (or the LLM menu) switches the app to it.
- **More of either**: a second llama-server on another port or machine, or Claude Opus next to Sonnet — **+ llama.cpp** / **+ Claude** again. A second Claude model reuses the stored key: choose it under **API key**.

Everything is saved in `.models` in the app folder: a JSON file only your user can read, ignored by git. Keys are typed once and never shown again — only their last four characters. A key is sent only to the address it was typed for: change a model's address and the key comes off until you type it again, so nothing (an applet, a tool) can quietly redirect it elsewhere. The assistant's file tools show `.models` with the keys hidden and cannot change it (a shell command it runs could still read it, and asks you first unless Autorun is on). You can edit `.models` by hand (the app re-reads it); if it cannot be read in full, the Models panel says why and saves nothing until it is fixed.

**Upgrading from an older version:** on the first start, `LLAMA_URL`, `LLAMA_MAX_CONTEXT`, `LLAMA_MAX_COMPLETION_TOKENS`, `CLAUDE_API_KEY`, `CLAUDE_MODEL`, `CLAUDE_MAX_TOKENS`, `CLAUDE_MAX_CONTEXT`, `CLAUDE_PROMPT_CACHE` and `LLM_BACKEND` move from `.env` into `.models` (the terminal says which), and those lines are removed from `.env`. Nothing else in `.env` changes. Your other keys (search, mail) still live in `.env`: make it readable by you only with `chmod 600 .env`.

---

## 🎬 First steps in the UI

1. **Pick a session** — click one of the colored `+` buttons in the top bar. Each color is a session type; you can save a per-color "session prompt" that auto-submits on every new chat of that color (e.g. *"You are my daily briefing assistant"*).
2. **Type or paste** a question. The assistant routes to the right tools automatically.
3. **Try a multi-step task** — click the bullet-list icon, type a few lines starting with `-`, hit `Ctrl+Enter`. Indent with `Tab` to make sibling-isolated subtasks.
4. **Try Taskmaster** — check the **Taskmaster** box, type a complex prompt normally, and the LLM rewrites it as a bullet list before running.
5. **Try an applet** — ask for *"a Chart.js bar chart of [some data]"* and it'll render inline.
6. **Pin important chats** — the 📌 button on a conversation persists it across restarts.

More in [`docs/HELP.md`](docs/HELP.md), including the `{$date}`-style macros for saved prompts.

---

## ⚙️ Configuration

Models and their keys are set in the **Models** menu. Everything else is optional and goes in `.env` — see the annotated [`.env.example`](.env.example). Each plugin is switched on in **Plugins**; those that need a key or a sign-in start off.

| To add | Set in `.env` | Guide |
|---|---|---|
| Code tools on a project | `SOURCE_DIR`, `SOURCE_TEST` (or the **Project** button) | [`docs/HELP.md`](docs/HELP.md) |
| Python environment | `PYTHON_VENV` | [`docs/HELP.md`](docs/HELP.md) |
| Web search | `TAVILY_API_KEY` and/or `KEIRO_API_KEY` (DuckDuckGo needs none) | [`docs/WEB_RESEARCH.md`](docs/WEB_RESEARCH.md) |
| Browser Search (your own Chrome) | nothing — load the extension from the Plugins card | [`extension/README.md`](extension/README.md) · [`docs/WEB_RESEARCH.md`](docs/WEB_RESEARCH.md#setting-up-browser-search) |
| Mail | the Mail card (an app password) | [`docs/MAIL.md`](docs/MAIL.md) |
| Books, Memories | nothing | [`docs/BOOKS.md`](docs/BOOKS.md) · [`docs/MEMORY.md`](docs/MEMORY.md) |
| Obsidian export | nothing (`OBSIDIAN_VAULT` for a plain folder) | [`docs/OBSIDIAN.md`](docs/OBSIDIAN.md) |
| E\*TRADE | `ETRADE_CONSUMER_KEY`, `ETRADE_CONSUMER_SECRET`, `ETRADE_SANDBOX` | [`docs/FINANCIAL_RULES.md`](docs/FINANCIAL_RULES.md) |
| Hotels and travel | `LITEAPI_KEY` | [`docs/travel.md`](docs/travel.md) |
| Agents | nothing — Plugins → Agents | [`docs/AGENTS.md`](docs/AGENTS.md) |

---

## 📚 Documentation

| Guide | What it covers |
|---|---|
| [`docs/HELP.md`](docs/HELP.md) | Using the app: sessions, toggles, prompts and macros, the top bar |
| [`docs/MODELS.md`](docs/MODELS.md) | Choosing and running a model; slots, launch scripts, flags |
| [`docs/AGENT_WORKFLOWS.md`](docs/AGENT_WORKFLOWS.md) | **How work travels between agents**: Before, After, the Tester's check, Closing, Continue — what each agent is handed, what stops the chain, what is kept between messages |
| [`docs/AGENTS_ARCHITECTURE.md`](docs/AGENTS_ARCHITECTURE.md) | **The agents' architecture**, and writing agents for any kind of work |
| [`docs/COLLABORATIVE.md`](docs/COLLABORATIVE.md) | **Collaborative coding**: driving agents, direct coding and Q/A step by step — manual guidelines |
| [`docs/AGENTS.md`](docs/AGENTS.md) | Agents: templates, teams, workspaces, PROJECT.md, runs, safeguards |
| [`docs/TASKMASTER.md`](docs/TASKMASTER.md) | TaskMaster and the task pipeline |
| [`docs/APPLET.md`](docs/APPLET.md) · [`docs/TEMPLATES.md`](docs/TEMPLATES.md) | Applets and applet templates |
| [`docs/WEB_RESEARCH.md`](docs/WEB_RESEARCH.md) | Search engines, fetching, Browser Search set-up and upkeep |
| [`docs/TAB_FETCH.md`](docs/TAB_FETCH.md) | Letting the assistant read a tab you have open |
| [`docs/MAIL.md`](docs/MAIL.md) | Mail: drafts, reading, clean-up, what it can never do |
| [`docs/BOOKS.md`](docs/BOOKS.md) · [`docs/MEMORY.md`](docs/MEMORY.md) | Books; Memories |
| [`docs/WIKI_KNOWLEDGE.md`](docs/WIKI_KNOWLEDGE.md) · [`docs/WIKI.md`](docs/WIKI.md) | The wiki index of your docs |
| [`docs/OBSIDIAN.md`](docs/OBSIDIAN.md) | Obsidian export |
| [`docs/AMAZON_CART.md`](docs/AMAZON_CART.md) | Amazon Cart *(experimental)* |
| [`docs/TROUBLESHOOT.md`](docs/TROUBLESHOOT.md) | Revising an answer against its own evidence |
| [`docs/RETAIN.md`](docs/RETAIN.md) · [`docs/KNOWLEDGE_HARDENING.md`](docs/KNOWLEDGE_HARDENING.md) | Retain; Cite mode |
| [`docs/PLUGIN.md`](docs/PLUGIN.md) | Writing a plugin |
| [`CHANGELOG.md`](CHANGELOG.md) | Every version, with its release notes |

Developer reference: [`CLAUDE.md`](CLAUDE.md) and [`docs/dev/`](docs/dev/). Older design notes: [`docs/archive/`](docs/archive/).

---

## 🛡️ Safety defaults

- **Confirmation required** for `run_python`, `source_run`, and any source-tool write (override with the **Autorun** checkbox per session)
- **Always ask, even with Autorun**: a command or script that would stop llama-server or reach the mailbox outside the Mail plugin, saving a mail draft, moving mail to Trash, saving or forgetting a memory, adding to the Amazon cart, reading one of your open tabs (unless switched off on the card)
- **Always confirm** for `git push`, `git pull`, `git fetch`, and `source_project` switching — even with Autorun on
- **Always blocked**: `git reset --hard`, `git push --force`, `git clean -f`, `git rebase`
- **Agents** ask for approval the same way the chat does: **Unattended** only stops an agent's questions, it never approves anything, and what Autorun never skips an agent never skips either. A coding agent works in a git worktree of its own, brought back into the project when its run ends; broad `kill` commands are refused
- **Applets run in iframes, but are not isolated from the app.** They use `sandbox="allow-scripts allow-same-origin allow-modals"` so they can load data from `/files/` (and print); with both flags an applet's script has the app's own origin and can call the same local API the page can. Treat an applet as code the assistant wrote and you chose to run, the same as `run_python`. Proper isolation is planned (see `TODO.md`)
- **Local only**: the server listens on 127.0.0.1, refuses requests addressed to any other name (DNS rebinding) and changes sent from other websites' pages, and its Browser Search socket accepts only the extension. There is no login: `HOST=0.0.0.0` opens it to anyone who can reach the port
- **API keys** live in `.models` (mode 600, git-ignored), are never shown or returned by the app after you type them, go only to the address they were typed for, are hidden from the assistant's file tools and are masked in the server's log
- **Fabrication detector** built into the finance plugin — refuses to present option Greeks or strike data without first calling the real E\*TRADE chain endpoint

---

## 🧑‍💻 Development

```bash
npm run dev            # auto-reload server (--watch)
npm run css:watch      # rebuild Tailwind on change (separate terminal)
npm test               # the test suite; no server or model needed
npm run check:engines  # live check of the Browser Search engines (Chrome with the extension)
```

Node.js, Express 5, Tailwind CSS 4, vanilla JS frontend. No bundler, no framework, ES modules throughout.

---

## License

ISC
