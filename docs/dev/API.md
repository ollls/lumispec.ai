# HTTP API and SSE events

> Developer reference moved out of CLAUDE.md on 2026-12-13. Detail, history and measurements; CLAUDE.md keeps only the rules and pointers.

## API Routes
| Route | Method | Description |
|---|---|---|
| `/api/conversations` | GET | List conversation summaries |
| `/api/conversations` | POST | Create conversation |
| `/api/conversations/:id` | GET | Get conversation with messages; `running` (a turn in flight), `runningSince` (ms) and `runningKind` (`chat` / `tasks`) |
| `/api/conversations/:id` | PATCH | Update title (trimmed, one line, 120 chars; 400 when empty) |
| `/api/conversations/:id` | DELETE | Delete conversation + release slot |
| `/api/conversations/:id/messages` | POST | Send message, streams SSE response. The turn outlives the request (closing it only stops watching); 409 while a turn runs |
| `/api/conversations/:id/stream` | GET | The turn in flight as SSE: its events so far, the approvals waiting, then live, then `[DONE]`; 204 when none runs |
| `/api/conversations/:id/stop` | POST | Stop the turn in flight (its approvals and agent runs too) → `{ ok, stopped }` |
| `/api/conversations/:id/pin` | POST | Pin conversation (persist to disk) |
| `/api/conversations/:id/unpin` | POST | Unpin conversation (remove from disk) |
| `/api/conversations/:id/obsidian` | POST | Save conversation to the Obsidian vault (manual, pinned or not); body `{ color? }`; 400 plugin off, 409 no vault |
| `/api/conversations/:id/confirm` | POST | Approve/deny a pending confirmation (`{ approved, values?, revise? }`) |
| `/api/conversations/:id/refine` | POST | LLM-powered prompt refinement from reasoning trace |
| `/api/conversations/:id/decompose` | POST | Taskmaster: LLM decomposes prompt into task list |
| `/api/conversations/:id/tasks` | POST | Execute task pipeline (SSE streaming). Like `/messages` since 2026-12-15: the run outlives the request, `/stream` and `/stop` serve it, a review waiting is replayed; 409 while a turn runs |
| `/api/conversations/:id/task-review` | POST | Continue or retry a paused pipeline step |
| `/api/slots` | GET | Slot status enriched with conversation mapping |
| `/api/slots/pin` | POST | Pin conversation to slot |
| `/api/slots/unpin` | POST | Unpin conversation from slot |
| `/api/health` | GET | llama-server health proxy |
| `/api/health/internet` | GET | Internet connectivity check (1.1.1.1) |
| `/api/health/search` | GET/POST | Search engine availability check / switch engine |
| `/api/health/liteapi` | GET | LiteAPI key validation |
| `/api/health/browser-engines` | POST | Live check of the Browser Search engines through the extension (opens hidden tabs); body `{ engines?, query?, pages? }` → one row per engine with `status` ok / drift / blocked / empty / unreachable |
| `/api/agents` | GET/POST | List agents (no prompt; `errors` / `warnings` per agent) / create one (missing fields take the form defaults; 400 with `errors: [{ field, message }]`) |
| `/api/agents/options` | GET | Agent editor data: model choices (`main` + every backend, `configured`, `dataRecipient`), every tool of every plugin with `available`, defaults, limits |
| `/api/agents/preview` | POST | What an agent will see, from unsaved editor fields: its system prompt as a run builds it and the line the chat reads (`{ prompt, chars, chatLine, missing, errors }`); nothing stored |
| `/api/agents/draft` | POST | Draft from description: runs the Agent designer (an app agent) on `{ description }` → `{ draft, dropped, suggested, errors, warnings, runId, by }`; nothing stored |
| `/api/supervisor/:conversationId` | GET | The Supervisor window's state: `{ conversation, supervisor: { id, name, model, modelLabel, maxRounds, problem }, entries, busy, next: { from, to, first } }`; 409 while the Agents plugin is off |
| `/api/supervisor/:conversationId/entries` | DELETE | Clear: the answers removed, the last one's end kept as `lastTo` (the next period starts there); 409 while a look runs |
| `/api/supervisor/:conversationId/whats-new` | POST | One "What's new": runs the Supervisor app agent on the period since the last answer and streams SSE `start` / `round` / `command` / `output` / `entry` (saved) / `error`; 409 when one is running for that conversation or it has no model; closing the request stops it, nothing saved |
| `/api/agents/events` | GET | Server-sent events: every agent run's progress live (a `snapshot` of running runs first). A sealed Tester's check run (stage `check`) also sends `verdict` with its one-line summary (2026-12-18) |
| `/api/models` | GET | The Models menu (`.models`, 2026-12-13): `{ models, keys, kinds, status }`. Each model shows its known fields only, `destination`, `keyHint` (masked), `keyUsable`, `configured`, `active`; `keys` are `{ name, hint, added, sentTo, usedBy }`. **No answer carries a key's value** |
| `/api/models` | POST | Add: `{ model: { kind, name?, id?, …settings, secret? }, apiKey?, keyName? }` → 201 `{ model }` (`id`: one an agent asks for, else made from the name; 409 if taken). `secret` names a stored key — refused (400) unless that key was given for this model's destination (`sentTo`); a typed `apiKey` is stored (or reused if the same value) and gets this destination |
| `/api/models/:id` | PATCH | Change name/settings (id and type are fixed) → `{ model, keyDetached }`: a new address drops the key unless it is typed again |
| `/api/models/:id` | DELETE | → `{ orphanedKey }` (a key no model uses now; kept until removed). 409 for the model in use |
| `/api/models/:id/activate` | POST | Use this model (same as the LLM menu) → `{ backend, label }` |
| `/api/models/test` | POST | `{ id?, model?, apiKey? }`: settings not saved yet (over a saved model's, if `id`) → `{ ok, model, models, error }` (`models` = what the server/account offers: llama `/v1/models`, Anthropic `GET /v1/models`). Nothing is written; a stored key is sent only to its own destinations |
| `/api/models/keys/:name` | PUT/DELETE | A new value for a stored key (keeps `sentTo`) → `{ key }` / remove a key no model uses (409 if in use) |
| `/api/agents/runs` | GET | Recent agent runs, newest first (`?conversation=ID`, `?running=1`); `/runs/:runId` one run with its events and clipped tool results. `stage` is `before` / `after` / `check` / `closing`; a check run carries `check` (verdict, rows, unclear, branch, hint, `text`; on DONE `caution` names the rows that also passed before the change) |
| `/api/agents/timeline` | GET | `?conversation=ID` (`&days=YYYY-MM-DD,…`, default the days since it began): its agent runs as one timeline (#20) → `{ conversation, runs, entries: [{ at, runId, agent, depth, kind, text, detail? }], text }`; `at` is ISO UTC, and in `text` every time is marked `Z` with a `── date (UTC) ──` line where a day starts; kinds start / test / commit / refused / timeout / brought / end / running |
| `/api/agents/:id/duplicate` | POST | A copy of the agent: same settings and prompt, "<name> copy", switched off (never a built-in or app agent) → 201 the copy |
| `/api/agents/project` | GET | The current project, its agents folder (`.lumispec/agents`), whether it exists and is a git repo, how many agents, the templates, and `prep`: what the folder still needs before agents run, from the workspace provider that prepares projects (`{ provider, repo, hasCommit, pending, others, ready }`; null when none is on). `projectMd` (2026-12-20): `{ agent, tracked, since }` — the project's Project agent and the commits since PROJECT.md last changed (provider `fileAge()`); null with no Project agent or no provider |
| `/api/agents/open` | GET | The current project's open check (`services/tester/open.js`): its newest Tester check that is NOT DONE, not dismissed and not closed by a later check → `{ open: { owner, at, failing: [{ req, command?, earlier? }], branch, request, forUser?, message } \| null }`; `message` is what the Continue buttons send — "call <agent> again with this hint", or, with `forUser` (every row that did not pass is the user's to settle: a check broken by itself, or one that passed only after its test changed), "do not call <agent>" |
| `/api/agents/claims` | POST | `{ answers: [{ i, text, agentCalled }] }` (stored chat answers; `agentCalled`: the turn used the `agent` tool) → `{ answers: [{ i, unknownCommits, agents, lines }] }` for those that claim what no record backs (`services/answerClaims.js`): a commit id in backticks that is no commit in the current project, "<Agent> did the work" in a turn that called none; `lines` is what the page draws under the answer |
| `/api/agents/open/dismiss` | POST | Drop the open check: the stored check is marked `dismissed` (the report branch stays) → `{ dismissed: { owner, at } }`; 404 when none |
| `/api/agents/prepare` | POST | "Prepare the project": `{ includeOthers? }` → the provider's `git init` if needed and a commit of setup's own files (`.lumispec`, `.gitignore`), or everything with `includeOthers` → `{ initialized, committed, files, others }`; 400 `{ error }` (no provider on, no git identity, …) |
| `/api/agents/setup` | POST | "Set up agents for this project": body `{ kinds?, gitignore?, prepare?, includeOthers? }` — the chosen templates plus the ones they name, never over an agent of that kind; `gitignore` adds `.lumispec/agents/` to the project's .gitignore; nothing committed unless `prepare` (then as `/prepare`; its result or error in `prepared`) → 201 `{ root, written, skipped, added, gitignored, prepared, agents }` |
| `/api/agents/:id/reset` | POST | Reset to template: every template field of an agent made from one back; its On switch kept |
| `/api/agents/:id` | GET/PATCH/DELETE | One agent in full / change any fields (renaming keeps the file) / remove its file (an agent made from a template too; an app agent is written again from its default: `{ reset: true, agent }`) |
| `/api/llama/dashboard` | GET | Llama Dashboard data: server, process, slots, GPU, Xid events, speed, checkout, updates, alerts |
| `/api/llama/check-updates` | POST | Ask GitHub again how far the llama.cpp checkout is behind (at most once a minute), awaited |
| `/api/llama/speed/reset` | POST | Clear the recorded per-answer speed samples |
| `/api/etrade/status` | GET | E*TRADE auth status |
| `/api/etrade/auth` | GET/POST | Start/complete OAuth flow |
| `/api/etrade/disconnect` | POST | Clear E*TRADE tokens |
| `/api/prompts` | GET/POST | List/create prompts (titles auto-generated by LLM) |
| `/api/prompts/:id` | PATCH/DELETE | Update/delete prompt |
| `/api/prompts/reorder` | PUT | Reorder prompts |
| `/api/sessions` | GET/POST | List/upsert session prompts (one per color, LLM titles) |
| `/api/sessions/:id` | PATCH/DELETE | Update title/text / delete session prompt |
| `/api/sessions/reorder` | PUT | Reorder sessions |
| `/api/templates` | GET/POST | List / save template (POST returns at once with `review.status: 'pending'`; the LLM review runs in the background — `review: false` in the body skips it) |
| `/api/templates/:id` | GET/PATCH/DELETE | Full template incl. `review` state (polled after save) / update name / delete |
| `/api/templates/:id/optimize` | POST | Run the LLM review again on demand (⚡ button), awaited |
| `/api/templates/reorder` | PUT | Reorder templates |
| `/files/*` | GET | Serve project directory files (SOURCE_DIR) |
| `/api/config` | GET | Public config (location) |
| `/api/tool-image/:file` | GET | A picture a tool handed to the chat (Mail's `picture`): memory only, random token, 404 after two hours or a restart |
| `/api/plugins` | GET | List configurable plugin groups |
| `/api/plugins/:group/toggle` | POST | Hot-load/unload a plugin group |
| `/api/plugins/:group/list/delete` | POST | Delete one row of a plugin's card list, body `{ id }` (Memories: forget that memory) |
| `/api/plugins/:group/action/:id` | POST | Run a plugin card helper button (e.g. `browser` → `open-extensions`, `open-folder`) |
| `/api/tools` | GET | List tools with enabled status |
| `/api/tools/:name/toggle` | POST | Enable/disable a tool |
| `/api/tasks` | GET/POST | List/create tasks (saved task lists) |
| `/api/tasks/:id` | PATCH/DELETE | Update/delete task |
| `/api/tasks/reorder` | PUT | Reorder tasks |


Errors from `/api/models`: 400 bad input, 404 no such model/key, 409 the model in use, a key in use, or a
`.models` the app cannot read in full (fix it by hand; writes are refused so nothing is lost).
Why `sentTo`: applets run on the app's origin and can call these routes; without it, an entry pointing
at any address could name the stored Anthropic key and receive it.

## SSE Event Types
The `/api/conversations/:id/messages` endpoint (and `/stream`, for a page that attaches to a running turn — #41, 2026-12-15, `services/liveTurns.js`) streams these SSE events. On `/stream` the earlier events come merged: consecutive `reasoning` / `tool_content` deltas as one event, only the latest `tool_status`, and past 4 MB of kept events no progress text; `confirm_command` only for approvals still waiting:
- `{reasoning}` — reasoning/thinking tokens (Qwen3 `reasoning_content`)
- `{tool_content}` — streamed content during tool rounds (user sees progress)
- `{tool_use}` — completed tool call with name and result
- `{tool_status}` — status message for slow operations (e.g. booking)
- `{confirm_command}` — action awaiting user approval (source_run, run_python, mail, memory, …)
- `{content}` — final answer content
- `{usage}` — token usage stats
- `{error}` — error message
- `[DONE]` — stream complete


## Routes not in the table above (found in code 2026-12-13)
| Route | Method | Description |
|---|---|---|
| `/api/plugins/status` | GET | Plugin card live status |
| `/api/files` | GET | List project files (`?match=` keyword, case-insensitive) |
| `/api/file` | GET | Read a file by `?path=` |
| `/api/yahoo` | GET | Yahoo price history proxy (`?symbol=| `/api/yahoo` | GET | Yahoo quote proxy |range=`) |
| `/api/config/project-test` | POST | Set the test command of a project folder (Project button) |
| `/api/config/source-dir` | POST | Switch the project folder (Project button) |
| `/api/terminal` | POST | Open the `TERMINAL` (.env) in the project folder |
