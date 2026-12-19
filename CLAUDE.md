# LLM Workbench (Lumispec)

Multi-conversation chat UI over a local llama-server (or the Claude API), with a prompt-based tool
loop, plugins, applets, a task pipeline and agents. Express v5, Node ES modules, vanilla JS frontend
(no bundler, no framework, no TypeScript), Tailwind v4 CLI. Conversations live in memory; pinned ones
in `data/pinned/`.

## Commands
- `npm run dev` — dev server with `--watch` (a source edit restarts it and ends running turns; if a
  change does not take, touch `src/server.js`)
- `npm test` — `node --test` suites in `test/`; no server or llama needed. Run after every change
- `npm run css:build` — rebuild Tailwind after adding classes (`llama-dashboard.js` uses inline styles)
- `npm run check:engines` — live Browser Search engine check through the Chrome extension; **run
  before a release** (`-- --save` refreshes `test/fixtures/engines/`)

## Where things are
- `src/server.js` entry · `src/config.js` all `.env` config (`.env` is required)
- `src/routes/` — `conversations.js` (chat tool loop, SSE), `taskProcessor.js` (pipeline loop)
- `src/tools/index.js` — plugin loader, registry, executor, tool-call parser, system prompt assembly
- `src/tools/plugin-*.js` — one plugin per tool group, auto-discovered (new plugin = new file, nothing else)
- `src/services/models/` — model clients (`ModelClient.js`, `llama.js`, `claude.js`); `clientFor()`
- `src/services/` — everything else, mostly pure and tested · `src/workspaces/` — agent workspaces (git worktrees)
- `src/public/js/app.js` — the whole frontend; side panels are plain scripts loaded after it
- `extension/` — Browser Search Chrome extension (MV3)

## Reference docs — read the one you need before working in that area
| Topic | File |
|---|---|
| llama-server launch flags, slots, KV/VRAM numbers, Xid crash history | `docs/dev/LLM_SERVER.md` |
| Annotated file tree | `docs/dev/STRUCTURE.md` |
| HTTP routes, SSE event types | `docs/dev/API.md` |
| Every `.env` variable | `docs/dev/ENV.md` |
| Tool-call format, plugin interface & config, tool groups, loop safety, context budget, tool list | `docs/dev/TOOLS.md` |
| Agents, Mail, Memories, Books, Amazon Cart, Browser Search / Tab Fetch | `docs/dev/PLUGINS.md` |
| Applets, toggles (Autorun/Think/Retain/Precision), pipeline, Taskmaster, sessions, Troubleshoot, Print, Llama Dashboard, templates, Obsidian, UI | `docs/dev/APP_FEATURES.md` |
| Cross-cutting details and conventions | `docs/dev/ARCHITECTURE.md` |
| Agents design + measurements · model client design | `docs/dev/AGENTS_DESIGN.md` · `docs/dev/MODEL_CLIENT.md` |
| User guides per feature | `docs/*.md`, `docs/HELP.md`, `README.md` |

## Rules that are easy to break
- **Never branch on model kind** (`if (kind === 'claude')`) outside `src/services/models/`: add a
  method on the client. Tools use `context.model` (the turn's client), not `clientFor()`.
- **Agents are isolated**: do not touch `taskProcessor.js` or the chat loop in `conversations.js`
  for agent features.
- **The Tester is the only role in code** (`src/services/tester/`, called from `runStaged`): no other
  role logic in the runner, and no Tester protocol written into templates — what agents are told of
  it is generated (`tester/texts.js`) from *Checked by Tester* / ☐ Closer.
- **KV-cache prefix stability**: the system prompt must stay byte-identical between turns. No date/time
  in it (a `[Now: …]` stamp is appended to user messages as sent, never stored). Content that changes
  goes in a plugin `promptTail`. When changing prompt text, keep default output byte-identical unless
  the change is intended (`test/systemPromptSnapshot.test.js`).
- **Context budget** comes from the live slot's `n_ctx` (`model.contextLimit()`); loops wind down at
  80%. A llama entry's `maxContext` (`.models`) is only a fallback and must not exceed `--ctx-size`.
- **Models and API keys live in `.models`** (`src/services/models/store.js`), not `.env`: read them
  through `clientFor()` / `modelStore()`. No route or listing returns a key's value (only the masked
  hint); a key never goes into `process.env`; an entry's URL change drops its key unless retyped.
  A key is sent only to its `sentTo` destinations (`secrets.getFor()`, never `get()` in a client).
- **The server is local-only** (`services/localGuard.js`, mounted first in `server.js`): binds `HOST`
  (127.0.0.1), refuses non-loopback `Host` and cross-site changes. Mount new routes after it.
- **Approvals Autorun never bypasses**: `source_project`, mail drafts/trash/undo, memory save/forget,
  Amazon add, tab reads, stopping llama-server, reaching the mailbox outside the `mail` tool. Any new
  outward-facing or destructive action goes through `context.confirmFn`.
- **Never send/buy/delete for good**: mail has no send action; Amazon has no checkout; mail clean-up
  only moves to Trash. Keep it that way.
- Page-only result keys (`_markdown`, `_diff`, `_images`, `_rateMap`, `_modelImages`, …) are stripped
  before the model sees a result; results are capped at 50,000 chars, command output at 8K/4K.
- Plugins: `defaults: { enabled: false }` for anything new; card fields must be declared in `defaults`.
- llama-server stability: change one launch flag at a time and watch `journalctl -t kernel | grep Xid`.

## Conventions
- ES modules everywhere; pure logic in `src/services/*` with a `test/<name>.test.js`.
- CSV/Markdown table helpers (`csvEscape`, `toCsv`, `toMd`) live in `plugin-etrade.js` — reuse them.
- Shared state stays inside its plugin (e.g. `fileEditLocks` in `plugin-source.js`).
- Docs: when a feature changes, update its section in `docs/dev/` (with the date and the *why*), not
  this file. Add here only a rule that, broken, would cause a bug.
