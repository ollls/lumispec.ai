# Project structure (annotated)

> Developer reference moved out of CLAUDE.md on 2026-12-13. Detail, history and measurements; CLAUDE.md keeps only the rules and pointers.

## Project Structure
```
src/
  config.js                # Centralized config from .env (port, llama URL, search, etrade, liteapi, python, location, sourceDir, sourceTest)
  server.js                # Express server, entry point, calls loadPlugins() before listen, starts slot polling
  tools/
    index.js               # Core: plugin loader, registry, executor, parser, logging, confirmation, system prompt assembly, precision rules, plugin config
    plugin-core.js         # current_datetime, llm_status, conversation_read
    plugin-web.js          # web_search, web_fetch + Tavily/Keiro search backends
    plugin-execution.js    # run_python
    plugin-source.js       # source_read/write/edit/delete/git/run/test/project, template_save + file locks, diff helpers
    plugin-travel.js       # hotel, travel, booking + rate map cache, guest profile persistence
    plugin-etrade.js       # etrade_account + CSV/Markdown formatters, summarize helpers
    plugin-browser.js      # web_search/web_fetch via the Chrome extension bridge; owns the engine table (URLs + linkedom parsers); supersedes 'web'
    plugin-amazon.js       # Amazon Cart: amazon_cart (search, product, view, add) through the extension; pictures from the page, one page at a time, stops on Amazon's refusal page; every add confirmed, never buys (off by default)
    plugin-books.js        # Books: book_library, book_read; library card, background indexer, "Book only" exclusive mode (off by default)
    plugin-obsidian.js     # Obsidian export card + obsidian_export tool; manual Save to Obsidian only (off by default)
    plugin-mail.js         # Mail: `mail` tool — draft (always confirmed, never sent), and behind a card switch list / search / read / folders / reply drafts, read-only on the mailbox; card with a write-only app-password field (off by default)
    plugin-workspaces.js   # Workspaces: card listing the workspace providers (switch each) and the workspaces that exist now (✕ removes a leftover merged one); no tool — runs' workspaces are closed by the machine (`closeWorkspace()`) — depends on `agents`, off by default
    plugin-agents.js       # Agents: `agent { name, task }` hands a task to a stored agent (services/agents.js) run by services/agentLoop.js; `## Agents` promptTail; approvals named after the agent; Stop ends the run (off by default)
    plugin-memory.js       # Memories: `memory` tool (list/read/save/forget, always confirmed), card, promptTail block (off by default)
  workspaces/
    index.js               # Workspace providers: provider modules (finds provider-*.js), plugin registry (registerWorkspacePlugin, registeredProviders, enabledProviderIds), resolveProvider(choice, folder), listWorkspaces(), findWorkspace(), closeWorkspace() (end of a run: commit leftovers → merge → remove; discard on failure; one lock per project)
    provider-git.js        # Git worktrees: prepare (<repo>-<agent>-<n>, branch agent/<agent>-<n>), list, diff, integrate (merge; conflict → --abort, the branch kept), release (worktree remove + branch -d, only when merged and clean); commit (leftovers, not node_modules), discard (worktree remove --force + branch -D, branch kept on request)
  routes/
    conversations.js       # CRUD + POST /:id/messages (SSE streaming), confirm/deny commands, refine endpoint
    tasks.js               # Task pipeline CRUD + reorder
    taskProcessor.js       # Task pipeline execution engine (context chaining, subtask merging, SSE events)
    slots.js               # Slot status, pin/unpin endpoints
    health.js              # Health checks: llama, internet, search engines (keiro/tavily), liteapi
    etrade.js              # E*TRADE OAuth flow (status, auth start, auth complete, disconnect)
    prompts.js             # Prompt library CRUD + reorder + LLM-generated titles
    sessions.js            # Session prompts CRUD (upsert by color, reorder, PATCH title, LLM-generated titles)
    tools.js               # List tools, toggle enable/disable (individual tool level)
    templates.js           # Template CRUD, background LLM review on save, on-demand review endpoint
    agents.js              # Agents store REST: list (the current project's agents + the app agents) / create / get / patch / delete, reset to template, project status, setup from templates, GET /options
    llama.js               # Llama Dashboard: GET /dashboard, POST /check-updates, POST /speed/reset
  services/
    conversations.js       # Conversation store (Map-based, pinned convs persisted to data/pinned/)
    models/                # Model clients (docs/dev/MODEL_CLIENT.md): ModelClient.js (abstract), llama.js, claude.js, index.js (clientFor, backend switch). Callers hold a client: `clientFor()` once per turn / run / request
    tools.js               # Backward-compat barrel (re-exports from ../tools/index.js)
    slots.js               # Slot monitor (polling, assignment, pin/unpin, per-slot n_ctx lookup)
    llamaDashboard.js      # Llama Dashboard: server/process/GPU/Xid/updates collectors, per-answer speed recorder (pure parsers tested)
    agentLoop.js           # Agents (docs/dev/AGENTS_DESIGN.md), step 3: runAgent() — one agent's own prompt, tool allow-list, model client and tool loop; names no slot (server picks), budgets on the smallest window
    projectAgents.js       # Agents: where a project's agents live (<project>/.lumispec/agents), how many, the "no agents yet" note (fs only)
    agentDesigner.js       # App agent "designer": Draft from description — default agent, task, answer parsing and checks (pure, tested)
    builtinAgents.js       # Built-in agents = templates (Coder, Planner, Tester, Coder Solo, Lead): defaults, hints, links, builtinChanges() — pure
    agents.js              # Agents (docs/dev/AGENTS_DESIGN.md), the store — the current project's .lumispec/agents/<id>.md (app agents: data/agents/), validateAgent(), setupProjectAgents(), retireAppWideAgents(), runnableAgent() → runAgent()
    answerClaims.js        # what a chat answer claims that no record backs: a commit id that is no commit, "<Agent> did the work" with no agent call (POST /api/agents/claims; drawn under the answer)
    userMessage.js         # the user's own message, added word for word to the task of an agent the chat calls (withUserMessage(), called from plugin-agents.js)
    agentRuns.js           # Agents step 5b: a record per agent run (rounds, waits, tokens, tool calls with outcomes and timing), live event bus, logs/agent-runs_YYYY-MM-DD.jsonl
    browserBridge.js       # WebSocket endpoint /ws/browser for the Chrome extension (search/fetch requests, heartbeat, token)
    pdfToMarkdown.js       # Books: runs scripts/pdf_to_md.py (PyMuPDF) with page progress
    books.js               # Books library (data/books/<id>/), section splitting, index entries, search/read (pure parts tested)
    mail.js                # Mail: provider table (Gmail), address parsing, RFC 5322 message text, Drafts lookup, error wording, saveDraft()/testConnection() over imapflow (pure parts tested)
    mailTidy.js            # Mail clean-up: keep / remove / review rule over senders and headers, inbox scan, one-step sender filters, move to Trash in batches, operations log and undo (pure parts tested)
    mailCredentials.js     # Mail: MAIL_USER / MAIL_PASSWORD written into the app's .env by the card (only those two lines touched), never in plugins.json
    memory.js              # Memories storage (data/memory/<slug>.md), color visibility, the "## Memories" prompt block (sync, pure parts tested)
    llamaGuard.js          # recognises commands / scripts / Python that would stop llama-server (pure parts tested)
    projects.js            # Project button state: data/projects.json — the current folder (restored at startup) and a test command per folder; testFor() picks set → SOURCE_TEST (.env folder) → detected
    testCommand.js         # detectTestCommand(dir): npm / make test / pytest or unittest / cargo / go, worked out from the folder (pure parts tested)
    runFlags.js            # Flags of a turn the loops do not carry (Unattended): noteRunFlags middleware on the two turn routes, isUnattended(conversationId)
    shellRun.js            # runShell(): tool commands in their own process group, timeout ends the whole tree
    agentCommandGuard.js   # what an agent's shell command may not do (git branches, cd out, writes outside its folder, sudo, kills by name, .lumispec writes) and what always asks (llama-server stop, mailbox): agentCommandCheck(), shared by source_run and the Tester's checks (tested)
    tester/                # the sealed Tester, the one role in code (docs/dev/AGENTS_DESIGN.md, "Design 2026-12-18")
      runChecks.js         # runs the per-requirement check commands: guard, one approval per batch, time limit, flaky re-run; exit 0 = pass (tested)
      ledger.js            # every check round per row (test files as committed, outcomes), each row's final state — pass, fail, flaky, untested, changed-after-fail, passes-before / regression flags, earlier-check rows — and the verdict (pure, plain JSON, tested)
      index.js             # check(): the sealed Tester from the checked agent's work to a verdict — rows, a report-only workspace, the model with two virtual tools (tester_requirements, tester_checks) through runAgent's describe/execute, undo of changes to the project's files, a last round, passes-before on base, the previous failures, branch kept, stored (tested on real repos)
      prompt.js            # the Tester's sealed prompt, its task text and the two virtual tools' definitions
      texts.js             # what other agents are told: a checked agent's section, its caller's note, a closer's contract
      store.js             # the last check per project and checked agent, data/tester/<hash>.json (decision 9)
      blind.js             # the Tester is blind to the change: refuses reading its source and the builder's tests (docs, spec, build files stay readable), filters grep, refuses shell commands that read them or git history, never writes a file that existed before its run; preexistingChanges() finds what a command changed, to undo (tested)
      hint.js              # what the Tester gives back, from the ledger: the check object, the NOT DONE hint (evidence per row, questions, self-contained fix instructions, the next call), the report table, the closer's task (pure, tested)
      rows.js              # the requirement rows: R-numbers from the spec the task names (### R1 headings, **R1.** paragraphs, list items; R1.1 sub-criteria stay text), else the rows the model declares (pure, tested)
    toolFormat.js          # tool-call syntax the prompt asks for (json | xml) from the model's chat template; prompt section, repair/reminder texts (pure parts tested)
    secretFiles.js         # .env / .models detection + value redaction for source_read (pure, tested)
    localGuard.js          # loopback Host + cross-site Origin checks, extension-only WebSocket (pure, tested)
    logScrub.js            # console wrapper: stored API keys masked in every log line
    frontmatter.js         # parseFrontmatter / enforceFrontmatterFields, shared by wiki and Books
    obsidian.js            # Obsidian export: vault registry lookup, pure renderNote(), atomic exportConversation()
    dataDefaults.js        # seedDataDefaults(): a data/ file missing at startup is copied from defaults/ (never replaced) — pure, tested
    prompts.js             # Prompt library persistence (data/prompts.json)
    sessions.js            # Session prompts persistence (data/sessions.json), upsert by color
    etrade.js              # E*TRADE OAuth 1.0a client + API wrapper
    liteapi.js             # LiteAPI hotel/travel client
    templates.js           # Template persistence + reorder + update (+ per-template `review` state)
    templateReview.js      # LLM review of saved templates: audit, prompt, output guard, orchestration (pure, tested)
    tasks.js               # Task pipeline persistence (data/tasks.json)
  views/index.html         # Main chat UI (full-width top bar, sidebar, slot panel)
  public/js/app.js         # Client-side: conversations, streaming, slots, images, applets, prompts, sessions UI
  public/js/llama-dashboard.js # Llama Dashboard panel (plain script, inline styles, loaded after app.js)
  public/js/agent-runs.js  # Agents' live progress: listens to /api/agents/events and draws each running agent in its turn's bubble (plain script after app.js, window.AgentRuns)
  public/js/agents-panel.js # Agents panel (icon after the Models icon): Agents tab = list + editor over /api/agents, Runs tab = recent runs and one run's timeline (plain script after agent-runs.js, window.AgentsPanel)
  public/supervisor.html + public/js/supervisor.js # The Supervisor (SupervisorView): the Agents panel's Supervisor tab and its ⧉ pop-out window — "What's new", each command live, the answers kept (/api/supervisor)
  public/js/print.js       # Markdown printer: Print button on answers (hidden-frame print of the re-rendered markdown); plain script, window.Printer
  public/print.html        # /print.html?file=NAME — prints a markdown file of the project directory, a local file or pasted text
  public/js/troubleshoot.js # Troubleshoot prompt builder for any answer (turn report + conversation_read call); plain script, window.Troubleshoot
  public/css/              # Tailwind input/output
  public/lib/chart.min.js  # Chart.js v4 static bundle (served at /lib/chart.min.js)
extension/                 # Lumispec Browser Search Chrome extension (MV3, load unpacked) — see extension/README.md
defaults/                  # Shipped starting content: prompts.json, templates.json, sessions.json, tasks.json — copied into data/ at startup when missing (services/dataDefaults.js)
data/                      # Runtime data dir, gitignored but for TASK_PIPELINE.md / TASKMASTER.md: saved files, prompts.json, templates.json, sessions.json, tasks.json (served at /files/)
  plugins.json             # Plugin enable/disable config (auto-created on first toggle, gitignored)
  pinned/                  # Pinned conversation JSON files (<id>.json)
  agents/                  # The app agents only (the Agent designer), one markdown file each; a project's own agents are in <project>/.lumispec/agents/ (frontmatter: name, description, useWhen, notFor, model, tools, maxRounds, resultChars, tellLimits, think, enabled, team?, offeredTo?, workspace?, before?, after?, app?, builtin?, created, updated; body = its prompt); gitignored
  agents.old/              # The app-wide agents from before 2026-12-12, moved here once at startup (never deleted)
  memory/                  # One markdown file per memory (frontmatter: name, color?, created, updated, description?); gitignored
  books/<id>/              # One directory per book: book.json + index/ (LLM-written section summaries); gitignored
logs/                      # Tool call logs (tools_YYYY-MM-DD.log)
test/                      # node --test suites (npm test); obsidian.test.js covers the exporter
```


### Files not described above (found 2026-12-13)
- `src/routes/plugins.js` — `/api/plugins` routes (list, toggle, status, card action, list delete)
- `src/tools/plugin-wiki.js` — `wiki_scan`, `wiki_index`
- `src/services/`: `applets.js` (APPLET_RE, placeholder), `chainQuote.js`, `conversationRead.js`, `editMatch.js`, `mailGuard.js`, `pipelineContext.js`, `pythonEnv.js`, `routeLog.js`, `templateExpansion.js`, `toolImages.js`, `toolResultLimits.js`, `agentStages.js`, `reportNote.js` (the Report only note; was reportVerdict.js until 2026-12-18)
- `src/public/js/applet-fit.js` — applet height cap / Chart.js fit plugin
- `scripts/` — `check-engines.mjs`, `engine-fixture.mjs`, `output-fixes.mjs`, `analyze-logs.mjs`, `analyze-prompt.mjs`, `pdf_to_md.py`
