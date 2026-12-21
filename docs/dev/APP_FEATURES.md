# App features (UI, toggles, pipeline, dashboard, templates, export)

> Developer reference moved out of CLAUDE.md on 2026-12-13. Detail, history and measurements; CLAUDE.md keeps only the rules and pointers.

### Applet System
Prompt-based interactive HTML visualizations rendered in sandboxed iframes within assistant chat bubbles. Not a tool — the LLM emits `<applet type="TYPE">` blocks in its final response content.

**Types**: `svg` (inline SVG), `chartjs` (Chart.js config-driven), `html` (plain HTML/CSS/JS)

**Toggle**: Checkbox in input form next to attach button. State in `state.appletsEnabled`, persisted to localStorage (default: on). Sent as `applets: true|false` in message POST body. Backend conditionally injects applet prompt section into system prompt via `getSystemPrompt({ applets })`.

### Agents only (slider)
Slider beside the message box, between Unattended and Think (2026-12-14, `public/js/agents-only-toggle.js`). Not a per-turn flag like the others: it reads and writes the Agents plugin's `agentsOnly` (`POST /api/plugins/agents/toggle { config: { agentsOnly } }`, saved in `data/plugins.json`), the same setting as the Agents card. Hidden while the Agents plugin is off; read again on focus and after a click in the Plugins panel. Why: switching it meant opening Plugins every time.

### Autorun
Checkbox labeled "Autorun" next to the Applets checkbox. When enabled, `run_python`, `source_run`, and source tools (`source_write`, `source_edit`, `source_delete`, `source_git` local writes) skip the confirmation prompt and run immediately. Exception: `source_project` always requires confirmation regardless of autorun.

**Toggle**: State in `state.autorunEnabled`, persisted to localStorage (default: off). Sent as `autorun: true|false` in message POST body. Backend passes `autorun` flag in the tool execution context.

### Precision Mode
Checkbox labeled "Precision" next to Review. Enforces strict computation discipline: no mental math, all calculations via `run_python`, no rounding/fabrication of numerical data, vectorized pandas rules.

**Toggle**: State in `state.precisionEnabled`, persisted to localStorage (default: off). Sent as `precision: true|false` in message POST body. Backend injects `PRECISION_RULES` section into system prompt via `getSystemPrompt({ precision })`.

**Auto-activation**: When the finance group (E*TRADE) is active (`isToolGroupEnabled('finance')`), precision rules are always injected regardless of the toggle. This ensures financial data is never handled with mental math.

**Rule split**: Generic computation rules (data integrity, no mental math, pandas code quality, error handling) live in `PRECISION_RULES` constant in `src/tools/index.js`. E*TRADE-specific domain rules (options reasoning, position definitions, table formats, chain fetching workflows) stay in `plugin-etrade.js`.

### PROJECT.md toggle (2026-12-20)
Slider "PROJECT.md" after Cite, shown only while the current project has a `PROJECT.md` (`/api/config` → `project.projectMd`, set in `showProject()`, so it follows a project switch; a page created later shows after the next switch or reload). On: `POST /messages` sends `projectMd: true` and `getSystemPrompt({ projectMd })` adds `chatProjectPageSection()` (`services/projectPage.js`) — the same page and outline agents get (whole up to 6,000 characters, past it the opening, Commands and Rules as written and the other sections by heading and line) — just before the plugins' tail sections, so everything before it stays byte-identical (KV prefix); off, or no page, the prompt is unchanged. `state.projectMdEnabled` in localStorage (default off); the chat only — the pipeline's `sendTasks` does not send it. The PROJECT.md helpers moved from `agentLoop.js` to `services/projectPage.js` (re-exported, agents' prompt unchanged). Why: only agents got PROJECT.md; in collaborative coding the chat — the one the user works with most — never saw the project's briefing unless it chose to read it. Opt-in because it costs up to ~6,000 characters on every turn, coding or not. Tests: `test/projectPageChat.test.js`. **2026-12-21:** the section now says the page *counts as read* — answer project questions (what it is, build, run, test, layout, rules) from it, read code for what it does not cover and before claims about behaviour, which Cite still makes cite. Why: in the first live test, with Cite on, the model had the page but reread README.md to "confirm" it, because Cite's rule 4 names files read with source_read as the only source of truth. The chat's route-log lines now carry `flags: { cite, projectMd }` (`services/routeLog.js`), since the prompt itself is not logged.

### Stop Button
Red square icon button in the input area button column (below Send). Hidden by default, appears during streaming. Clicking aborts the `AbortController`, cancels the fetch, stops the elapsed timer, and re-renders messages from server data so regenerate buttons appear on user messages.

### Concurrent Conversations (live streams)
A turn belongs to its conversation, not to the screen. `liveStreams` (app.js, `Map<convId, { controller, startedAt, nodes }>`) holds one entry per conversation with a turn in flight; `sendMessage()` / `sendTasks()` capture `convId` at start and use it for every request (messages, confirm, task-review). Switching conversations or creating a new chat **does not abort** — the server cancels a turn when its connection closes, so the fetch is simply left running. The turn's bubbles (`nodes`) keep filling off-screen and `showConversation()` re-attaches them on return in place of the server's stored pair (user message + empty assistant placeholder). Shared UI is touched only by the stream of the conversation on screen: `syncStreamUi()` points Send / Stop / the elapsed timer at the current conversation (called from `updateInputLock()` and at stream start/end), and scrolling, the context bar, the Enter-to-approve shortcut and the end-of-turn re-render are guarded by `visible()`. Stop aborts the current conversation's stream only; deleting a conversation aborts its stream. Running conversations show a pulsing dot in the sidebar. `scheduleRender()` throttles per container (`_renderState` WeakMap). `settleConversation()` re-renders from the server after a turn and keeps the live bubbles while the server still holds the empty placeholder (a stopped turn is stored a moment after the connection closes). Since 2026-12-15 (#41 in `docs/dev/AGENTS_IMPROVING.md`) a chat turn also outlives the page: the server keeps it in `services/liveTurns.js`, a closing connection only stops watching, **Stop** is `POST /:id/stop` (the stream is dropped here only when the server has no turn to stop), and on load and on switching a conversation whose `GET /:id` says `running` is reattached by `reattachTurn()` — `sendMessage(…, { reattach: true })` reads `GET /:id/stream` (events so far, waiting approvals, then live) into fresh bubbles, and `AgentRuns.redraw()` puts the agents' blocks back. The sidebar dot also shows running turns no page watches (the list is re-read every 5 s while one runs). Why: builds with agents run an hour or more, and a reload, a closed tab or a sleeping laptop stopped the whole chain. The task pipeline works the same way (same day): `taskProcessor.js` runs as a turn of kind `tasks`, a review waiting between tasks is replayed to a page that comes back (as an approval is), Stop also releases it, and `reattachTurn()` reads it with `sendTasks(…, { reattach: true })` (`GET /:id` → `runningKind`). Still a limit: a server restart ends every turn. Before 2026-11-10 a single `state.abortController` meant switching aborted the turn and a second stream's start or end reset the first one's controls and wiped its bubble.

**Stopped turns keep their work**: on abort the chat loop stores `[Stopped before an answer was written. …]` with the turn's `reasoning` and `toolUses` (the placeholder used to stay `''`, losing them and replaying an empty assistant turn in later history); the pipeline records the task that was running as `{ text, error: 'Stopped before this task finished.' }` after the completed ones.

### Troubleshoot (any answer, applet diagnostics + `conversation_read`)
Tagline (use this wording in docs and release notes): **"Revise an answer against its own evidence instead of rerunning it."** In one line: with `conversation_read` the model reads its own earlier output back (tool results, applet code, reasoning) and corrects it, instead of the original prompt being rerun.

The model cannot see its own earlier applets: the history rebuild replaces each with a one-line placeholder (see **History placeholder** below), tool rounds are not replayed, and reasoning only travels with Retain. Asked to fix a broken applet it used to rewrite from memory of the request. Three pieces close that gap:
- **`conversation_read`** (`plugin-core.js`, always on; logic in `src/services/conversationRead.js`, pure, tested in `test/conversationRead.test.js`): returns one slice of a stored assistant message — applet source (`APPLET_RE`/`appletBody()` from `services/applets.js`; several applets over 40K chars total are listed without source until one is requested by index), tool results (chat `toolUses` or a pipeline run's per-step ones), or reasoning. The empty placeholder of the turn in flight is never picked. A core `routing` line tells the model to call it before fixing something the user reports as broken.
- **Applet diagnostics** (`APPLET_DIAG_SCRIPT` in app.js): injected first in every applet iframe's `<head>`; posts uncaught errors, unhandled rejections, `console.error`, failed resource loads and non-OK `fetch` responses to the page as `{type:'applet-diag', kind, message}` (20 per applet, 300 chars each). The page keeps them per iframe in `_appletDiag` (WeakMap); they are regathered whenever the applet is re-rendered.
- **Troubleshoot button** (next to Save as Template): `troubleshootApplet(iframe)` fills the prompt with "Problem: <whatever was already typed>", a browser report headed "facts, not necessarily defects" (the diagnostics, rendered height, visible text length and first 120 chars, canvas count), a paragraph on how applets are hosted (the iframe grows to its content and the chat scrolls; never a fixed page height or inner scroll region), and the exact `conversation_read {"what":"applet","message":N[,"applet":i]}` call with "fix only the problem described; if none is described, ask". An empty problem line gets a selected `<describe what is wrong>` placeholder. Nothing is sent until the user submits. 2026-11-10: sent with the problem blank and "6338px tall (chat area is 652px)" in the report, the model took the height for the defect and rebuilt a working dashboard as a fixed 620px box.
- **The host never clips an applet**: the `resize` message handler sizes the iframe to `max(posted height, body.scrollHeight + 2)`. The style reset forces html/body to `height:auto; overflow-y:hidden`, so an applet posting less than it renders (that 620px "fix": content still 6,338px) used to show its first 620px with no scrollbar.

Measured 2026-11-10 on an applet stuck on "Loading…": the report carried `fetch: 404 /files/…`, the model called `conversation_read` (627 chars back) and answered with a corrected applet.

- **Troubleshoot on any answer** (2026-11-10; user guide in `docs/TROUBLESHOOT.md`): `appendMessage()` adds a red "Troubleshoot" at the bottom right of every stored assistant bubble (hover-revealed; always visible when `turnFailed()` — `[Error:`, `[Stopped`, "⚠ Answer cut off", a pipeline task with `error`). `troubleshootMessage(wrapper, bubble, turn)` fills the prompt via `src/public/js/troubleshoot.js` (plain script loaded before app.js, `window.Troubleshoot`, tested in `test/troubleshoot.test.js` through a vm context): "Troubleshoot your earlier answer (message N)", "Problem: <typed text or a selected `<what to check or correct>` placeholder>", "Part in question" (text selected inside that bubble, 400 chars; the button's `mousedown` is cancelled so the selection survives the click), a **turn report** headed "facts, not necessarily defects", the exact `conversation_read {"what":"tools","message":N}` call (plus the `reasoning` call when reasoning is stored; an applet-only turn gets the `applet` call; a turn with no tools says so), and a guidance paragraph ("correct only what is described… if the answer was right, say so… if nothing is described, ask"). A saved prompt titled **Troubleshoot** (Prompts menu, case-insensitive) replaces that guidance paragraph only. Nothing is sent until the user submits; the correction is a new answer, the stored one is never edited. `turnReport(turn)` is computed in the browser from the message's stored `toolUses` / `taskRun` / `reasoning`: tool counts by name in call order, each result with `error` / `fallback` / `loginWall` / `_truncated` / non-zero `exitCode` as `#n name → …` (first 10), results over 3,000 chars with their index, failed/stopped/cut-off turns, pipeline task errors and clipped hand-offs, answer length and applet count. `#n` follows `toolUsesOf()` order (chat tool uses, then each task, then its subtasks), so it is the `tool` index of `conversation_read`. **Not in the report**: round count, calls dropped by the parallel cap, wind-downs — those live only in the route log.
- **Wrong `message` index → nearest answer, not an error** (2026-11-10): asked without the button, the model has no message numbers and tried 2 (a user message) and 3 (no applet) before 5, a round each. `readConversationPart()` now returns the nearest answer that has the requested part (searching back from the asked position, then forward) with `askedFor` and a `redirected` sentence naming why and listing the answers that have it. An error remains only when no answer in the conversation has it. The tool description tells the model to omit `message` unless it was given one.
- **History placeholder** (`appletPlaceholder(type)` in `src/services/applets.js`): an earlier applet reaches the model as `[An applet (TYPE) was displayed here; its code is not kept in this history. Never write this line yourself — …]`. Until 2026-11-10 it was `[Applet: TYPE visualization]`; in a conversation with three earlier applets the model answered a request for a fourth with that exact line and a description of a chart it had not written. The line must never contain an applet tag (echoed, it would parse as an empty applet). `echoedAppletPlaceholder(content)` is true when a final answer carries either form (the old one only on a line of its own with a real type) and no real `<applet type=` block; the chat loop then pushes `APPLET_PLACEHOLDER_REPAIR` and retries **once per turn** (`placeholderRepaired`, route log `repair`/`applet-placeholder`). Chat loop only — pipeline steps have no applet history. Tests: `test/applets.test.js`.
- **`conversation_read` is not evidence**: in `troubleshoot.js` it keeps its number (numbering must match the tool) but is never flagged, listed as a long result or counted as a reason to read tool results back; a turn whose only call was `conversation_read` reports "no tools ran in that turn besides conversation_read". Whenever the answer holds an applet the prompt leads with the `applet` call, alone or ahead of the `tools` call.
- **`conversation_read` `tool` index**: `{"what":"tools","tool":n}` returns one stored result in full (`MAX_ONE_TOOL_RESULT_CHARS` 20,000); the list view numbers each entry (`tool`) and adds a note when it cut a result or showed only the newest 12.

### Print (answers, applets, markdown files)
`src/public/js/print.js` (plain script loaded before app.js, `window.Printer`, tested in `test/print.test.js` through a vm context) + `src/public/print.html`. Printing is the page's job, not the model's. 2026-11-26: asked "please print this", the model wrote an applet with a `window.print()` button — blocked without an error inside the sandboxed iframe — then a `window.open()` version, also blocked, then saved an `.md` file the user had no way to print: three turns, nothing on paper.
- **Print on every answer** (`appendMessage()`, left of Troubleshoot, hover-revealed, only when `hasPrintableText(text)`): `Printer.printMarkdown(text)` renders the stored markdown **again** with marked + DOMPurify into a black-on-white document (`documentHtml()`, `Printer.CSS`: 14mm page margin, bordered tables with the header row repeated on each page, rows / pictures / code blocks not split) inside a hidden zero-size iframe of the page (`printDocument()`: waits up to 4 s for pictures, then `contentWindow.print()`; removed on `afterprint`). No popup, and nothing of the chat styling, tool details or buttons is printed. The document title (the PDF file name browsers offer) is the first heading (`titleOf()`). Applet blocks are replaced by a one-line note (`printableMarkdown()`); mermaid diagrams print as their source.
- **Print under every applet** (after Full screen): `iframe.contentWindow.print()` on the live applet — its current state, own colors kept (`print-color-adjust: exact` in the iframe reset). Applet iframes now carry `allow-modals` in their sandbox, which is what lets `print()` run there; it also lets a print button the model writes work, and lets an applet call `alert()` / `confirm()`.
- **Markdown file printer**: `/print.html?file=NAME` renders a file of the project directory (fetched from `/files/NAME`) as the same document with a Print button; `&print=1` opens the dialog at once; the page also takes a local file ("Open a file…") or pasted text. A chat link to `/print.html…` opens in a new tab (capture-phase click handler in app.js) so following it does not replace the app.
- **Prompt**: a `## Printing` section after File Access tells the model to point at the Print button instead of rebuilding an answer, and to give the `/print.html?file=…&print=1` link when it saves a markdown file. It changes the system prompt for every chat (KV prefix re-read once).
- Verified 2026-11-26 in headless Chrome (the saved dinner guide → 2-page PDF; the answer path builds the frame with the table and a white page); the print dialog itself, in a visible browser, was not exercised by a test.

### Refine Button
Small "Refine" button on thinking/reasoning `<details>` blocks. Sends the original user prompt + reasoning trace to the LLM via `POST /api/conversations/:id/refine`. The LLM analyzes where it struggled or made assumptions and returns an improved prompt (max 3x original length). Result loaded into the input textarea for user review. Shows "Already optimal" if the prompt doesn't need improvement.

### Task Pipeline
Sequential LLM execution system for breaking complex multi-step workflows into discrete tasks with isolated context. Instead of one long prompt, each task runs independently and receives only the previous step's output.

**Two levels — structure declares intent:**

| Level | Syntax | Meaning | Context behavior |
|---|---|---|---|
| Top-level | `- task` | Dependent sequential step | Receives previous step's output (chaining) |
| Indented | `  - subtask` | Independent work under a group | Receives only the parent's incoming context (isolation) |

Indentation = independence, flat = chaining. No configuration needed.

**Flat tasks (chained):** Each step sees only the immediately preceding output. `Task 2` gets `Task 1`'s result. Context stays small.

**Nested tasks (isolated + merged):** Parent is a label (not executed). Subtasks execute sequentially with full isolation from siblings — all receive the same incoming context. After all complete, results are merged with section headers and passed downstream.

**Step context — three components:** Each step receives up to three pieces of context assembled into its user message, separated from the task prompt by `---`:

| Component | Flat task | Subtask | Scope |
|---|---|---|---|
| Task prompt (`taskText`) | The task's own text | The subtask's own text | Current step |
| Parent prompt (`parentText`) | — | Group label text (e.g. constraints, instructions) | Subtask group |
| Previous output (`prev.result`) | Immediately preceding task's output | Previous top-level task's output (same for all siblings) | Sequential, one step back |
| Previous files (`prev.files`) | Files saved by preceding task | Files from previous top-level task (same for all siblings) | Sequential, one step back |

Example pipeline: Task 1 → Task 2 → Task 3 (subtasks A, B) → Task 4

| Step | Task prompt | Parent prompt | prev.result | prev.files |
|---|---|---|---|---|
| Task 1 | "fetch AMD data" | — | *(none)* | *(none)* |
| Task 2 | "analyze the data" | — | Task 1 output | Task 1 files |
| Task 3 (group) | "visualize results" | — | *(not executed)* | — |
|   Subtask A | "chart prices" | "visualize results" | Task 2 output | Task 2 files |
|   Subtask B | "chart volume" | "visualize results" | Task 2 output | Task 2 files |
| Task 4 | "write summary" | — | merged A+B output | A+B files |

Key isolation rules:
- Subtasks never see sibling output or sibling files
- Files follow the same sequential scope as prev.result (not global/cumulative)
- Parent text is only injected for subtasks — flat tasks have their own text as the prompt
- The LLM never sees the full task list

Each step also gets a pipeline-aware system prompt addition (step number, "complete ONLY the current task" rules). Previous output framed as user message with "Previous Step Output" header (max 32K chars).

**Hand-off truncation:** `truncatePrevResult()` (`src/services/pipelineContext.js`, pure, tested in
`test/pipelineContext.test.js`) clips the previous output to `MAX_PREV_RESULT_CHARS`. For a subtask
group the merged string (`## <subtask>` headers) is clipped as a whole, so the cut lands inside one
sibling and drops every later one. When it fires: the step logs a `[task-processor]` warning, streams
`{context_truncated: { from, cap, cut, dropped, notice }}` (rendered as a persistent amber line in the
step, live and on re-render from the stored `taskRun` entry's `contextTruncated`), and the model's
previous-output block opens with a `> ⚠` notice naming the cut and dropped sections and asking it to say
which are missing. 2026-11-03: 13 fetched outlets merged to 60K chars, the dashboard step saw 7½ and
presented 8 as the whole set — the old tail-only `[...truncated]` marker went unmentioned.

**Execution engine:** Each task/subtask runs through the same tool loop as regular chat (up to 20 tool rounds, repeat detection, parallel tool cap, context budget, confirmation flow, full SSE streaming).

**Empty step = pipeline halt:** A step that produces no output (context exhausted, or content stripped as a bare tool call) returns a step error instead of an empty result — the run stops with `{task_error}` naming the token counts and any files the dead step saved. A step's output is the next step's only context, so passing an empty one through would make every downstream step invent from nothing. This is the one place the pipeline loop deliberately diverges from the chat loop, which only reports and ends the turn.

**File exchange between steps:** Large tool results (option chains, etc.) auto-save to CSV files. Filenames passed to the next step via "Available Data Files" section in the user message (scoping described in table above).

**Review mode:** Review checkbox appears in input area when list mode is active. When enabled, pipeline pauses after each completed task (except last) with Continue/Retry buttons. Continue accepts output and proceeds. Retry discards output, restores context to pre-task state, and re-runs (fresh LLM call, may produce different output due to temperature). Backend emits `{task_review}` SSE event and pauses on a promise; frontend POSTs to `/api/conversations/:id/task-review` with `{action: "continue"|"retry"}` to unblock.

**Input — bullet list editing:** Activated by clicking bullet-list button or pasting a multi-line bullet list (auto-detected). Keyboard: Enter (new bullet), Tab (indent to subtask, max 1 level), Shift+Tab (outdent), Backspace on empty (outdent then remove), Ctrl+Enter (submit). In list mode: Save Prompt saves to Tasks menu (not Prompts); Save Session disabled.

**Storage:** Task runs stored as a single assistant message with `text` (backward-compatible markdown) and `taskRun` array (structured metadata with per-step results, tool uses, and reasoning). On re-render, `taskRun` drives structured display with per-step reasoning blocks, tool use details, and formatted content.

**SSE events:** `{task_start}` → `{subtask_start}` → `{context_truncated}` (if the hand-off was clipped) → (streaming events) → `{subtask_complete}` → `{task_complete}` → `{task_review}` (if enabled) → `{task_error}` (on failure, pipeline stops) → `[DONE]`

**Task list persistence:** Saved task lists stored in `data/tasks.json` via `src/services/tasks.js`. CRUD + reorder via `/api/tasks` routes. Tasks menu in top bar dropdown (alongside Prompts, Sessions, Templates) with same drag/edit/delete UI pattern.

### Taskmaster
Checkbox labeled "Taskmaster" (violet accent) in the input area. When enabled, user prompts are auto-decomposed into task pipeline lists before execution.

**Flow:** User types prompt → Submit → backend calls `POST /:id/decompose` (non-streaming LLM call, 30s timeout, 1024 max tokens, temperature 0.3) → LLM returns bullet list → frontend loads into textarea in list mode for user review/edit → user submits with Ctrl+Enter → runs through existing task pipeline.

**Single-task safeguard:** If the LLM returns ≤1 top-level task (simple request), the prompt is sent as a normal message — no pipeline overhead. Backend returns `{ tasks, single: true }`.

**Decomposition prompt:** `TASKMASTER_PROMPT` constant in `src/tools/index.js` (exported through barrel). Instructs LLM to output exact bullet list format the pipeline accepts. Includes:
- Flat vs nested rules: flat (top-level) = chained sequential steps; nested (indented) = independent work that merges
- Max 6 top-level tasks, max 5 subtasks per group
- "When NOT to split" rules (simple questions, single lookups, conversational)
- Context-isolation awareness: each task must be self-contained since it won't see the original request
- 5 few-shot examples covering flat, nested, single-task, and mixed patterns
- Tool-aware hints (knows available tools to split correctly)
- Anti-patterns: no meta-tasks ("understand", "plan", "summarize"), no request repetition

**Backend:** `POST /api/conversations/:id/decompose` in `src/routes/conversations.js`. Uses `clientFor().complete()` (same pattern as refine/title generation). Strips `<think>` blocks and code fences. Validates output contains bullets, falls back to single-task if not.

**Frontend:** `state.taskmasterEnabled` persisted to localStorage (default: off). Send button shows `⟳` during decomposition. On error, falls back to normal send. Images bypass taskmaster (sent as normal message).

**Toggle:** State in `state.taskmasterEnabled`, persisted to localStorage (default: off). Checkbox in input area after Precision.

### Think Toggle
Checkbox labeled "Think" next to Autorun. Controls visibility of reasoning/thinking blocks, tool content ("Working..."), tool status messages, and tool use details ("Used web_search", etc.) during streaming.

**Toggle**: State in `state.thinkEnabled`, persisted to localStorage (default: on). When off, only final response content is shown — all intermediate processing UI is suppressed.

**Session init behavior**: Think is temporarily disabled during session init prompts (auto-submitted when clicking a colored New Chat button), then restored to its previous state after the response completes.

### Retain Toggle
Checkbox labeled "Retain" next to Think. Think shows the model's reasoning; Retain sends it back. When on,
every assistant message handed to llama-server carries `reasoning_content`, which the Qwen chat template
renders as that message's `<think>` block. Default **off** — retained reasoning makes every prompt larger.

**Toggle**: State in `state.retainEnabled`, persisted to localStorage (default: off). Sent as
`retain: true|false` in both the message POST body and the task-pipeline POST body.

**What gets attached** (`asAssistant()` helper in `conversations.js` and `taskProcessor.js`):
- Tool-loop rounds: each round's assistant message carries **that round's own** reasoning, so the
  prompt prefix matches what the model generated and the KV cache can reuse it.
- History rebuild: each stored assistant message carries its stored `reasoning`, which is the whole
  turn's thinking concatenated across rounds (tool rounds are not replayed in history, so the final
  answer is the only message to attach it to).
- Task pipeline: reasoning stays inside a step. `prev.result` between steps is content only.
- The flag is read at send time: toggling off drops all prior reasoning from the next prompt.

**No server flag needed**: the Qwen3.8 template preserves reasoning for every assistant message when
`preserve_thinking` is undefined, and llama.cpp treats `--reasoning-preserve` as on by default. The
template reads only the `reasoning_content` field — it does not parse `<think>` tags out of `content`,
so inlining tags would produce a double think block.

**Context budget**: `countTokens()` includes `reasoning_content`, so the 80% wind-down measures
the true prompt. Nothing else changes — retained reasoning just makes the wall arrive sooner.

**KV cache**: with Retain on, each re-sent assistant turn matches what the model generated, so the
slot's cached prefix extends through the whole history and a new turn processes only the new
question (~80 tokens measured vs ~780–1,100 when the toggle flips and the history is re-read). This
depends on the system prompt being stable — see the date/time bullet under **Key Architecture Details**
— and on the slot still holding that conversation: when conversations alternate, reuse depends on the
slot layout (see **Slots, window and VRAM** under LLM Server Configuration).

**Claude backend**: `reasoning_content` is stripped in `mergeConsecutiveRoles()` before the request;
the Anthropic API rejects unknown message fields.

### Session System
Colored session types that define conversation categories. Each conversation is associated with a session color. Session prompts are saved per color and auto-submitted when creating a new chat.

**Session colors**: Defined as CSS variables in `:root` (`--btn-blue`, `--btn-cyan`, `--btn-amber`, `--btn-coral`, `--btn-sgreen`, `--btn-navy`, `--btn-lavender`, `--btn-purple`, `--btn-hotpink`, `--btn-sky`). Easy to change in one place.

**Session buttons**: 7 primary colored `+` buttons always visible in the top bar, plus 3 extra (purple, hot pink, sky) behind a `›`/`‹` expand/collapse chevron (state persisted to localStorage). Clicking creates a new conversation, assigns the color, and auto-loads/submits the matching session prompt (if saved).

**Session persistence**:
- `state.sessionColors` (localStorage `sessionColors`): `Map<convId, sessionType>` — per-conversation color assignment
- `state.currentConversationId` (localStorage `activeConversationId`): persists active conversation across refresh
- `data/sessions.json`: server-side session prompt storage (one per color, upserted)

**Session prompt behavior**:
- Auto-submitted with `hideUserMessage: true` — user message bubble hidden from chat
- Auto-title skipped for hidden session prompts (`hidden` flag in POST body)
- Title only set from first visible user message
- Variable substitution (`{$date}`, `{$time}`, `{$location}`, custom vars) supported via same modal as prompts
- Think toggle temporarily disabled during session init

**Input locking**: Input textarea and Send button disabled when no session is active (`!currentConversationId || !sessionType`). Placeholder shows "Select or create a session to start…". Menu items (Sessions, Prompts, Templates) also blocked without active session — clicking shows red "Create a session first" flash message inline with empty state text.

**Save Session button**: Saves input text as the session prompt for the current color. Upserts — same color overwrites existing (with overwrite confirmation dialog if a prompt already exists for the color). LLM generates title (defensive prompt with triple-backtick wrapping to prevent instruction following).
**Sessions menu**: Dropdown in top bar menu (Prompts, Sessions, Templates). Lists saved session prompts with titles colored by session color. Click to load text into input (with variable substitution). Drag grip handle (⠿) to reorder. Pencil (✎) button for inline title editing. Delete with hover ✕ button.

**Session button tooltips**: Colored `+` buttons show instant CSS tooltips on hover with the saved session prompt title (via `data-tip` attribute, no native title delay).

### Draggable Menus & Inline Editing
All three dropdown menus (Prompts, Sessions, Templates) share the same UI pattern:
- **Drag grip handle** (⠿): mousedown on grip enables `draggable`, drop reorders and persists via PUT `/reorder` endpoint
- **Inline title editing** (✎): `startTitleEdit()` makes title span `contentEditable`, Enter saves via PATCH, Escape cancels, blur saves
- **Click**: loads prompt/session text into input (with variable substitution) or inserts template tag
- **Delete** (✕): hover-visible delete button
- Items are NOT `draggable` by default — only grip handle enables it, preventing accidental drag on click
- Dropdowns expand up to `max-h-[80vh]` before scrolling

### Location Macro
- `LOCATION` env var exposed via `GET /api/config` endpoint
- Frontend fetches on init, stores in `state.location`
- `{$location}` builtin macro auto-expands like `{$date}` — no modal prompt
- Location also injected into LLM system prompt ("User Location" section) for weather/travel queries

### Source Code Development Tools
Full coding assistance suite scoped to `SOURCE_DIR`. All path-based tools enforce escape protection (resolved paths must start with `sourceRoot`). System prompt includes "Self-Awareness" section when `SOURCE_DIR` is configured.

**Tools:**
- `source_project`: switch all source tools to a different project directory at runtime. Always requires confirmation (never skipped by autorun). Actions: `switch` (with path + `~` expansion), `reset` (back to .env), `status`. Original dir saved at startup for reset.
- `source_read`: three actions — `tree` (list files, excludes node_modules/.git/data/logs), `read` (file by path, 15K char limit), `grep` (regex search, 50 match limit). No confirmation needed.
- `source_write`: create or overwrite files. Auto-creates parent dirs. Generates diff preview (new vs old content) shown in both confirmation and tool result.
- `source_edit`: targeted string replacement. Uniqueness enforced (error with match locations if >1). Whitespace fallback for indentation mismatches. Per-file mutex for concurrent safety. Diff preview in confirmation and result. **No match** (`noMatchHelp()`, `services/editMatch.js`, pure, tested in `test/editMatch.test.js`): an old_string with no real line break but `\n` / `\"` written out that matches once decoded gets `escapedTwice` + the line and is asked to send it again as the file has it (never applied on a guess); otherwise the nearest place in the file (lines that hold in a row, else the line most like the first one sent) comes back numbered under `nearest`, with `differs: { line, file, sent }` at the first point they part. Why: mdcheck run 27 — three failed edits, each followed by a re-read of the whole file: two escaped twice, one written against a line another commit had changed.
- `source_delete`: remove files (directories blocked). Shows file size in confirmation. Diff preview in result.
- `source_git`: git command runner with safety tiers — safe (status/diff/log/show/blame: no confirm), local writes (add/commit/branch/checkout/stash/merge/tag: confirm/autorun), remote (push/pull/fetch: always confirm), blocked (reset --hard, push --force, clean -f, rebase).
- `source_run` tool: run any shell command in source project dir (e.g. `python3 script.py`, `npm run build`), confirmation/autorun, 120s timeout
- `source_test`: runs the folder's test command (see `services/projects.js`), optional `path` for one file; no confirmation.

**Diff preview system:** `source_write`, `source_edit`, and `source_delete` include `_diff` field in results. Frontend renders color-coded diff blocks (green=added, red=removed, cyan=hunk headers). `_diff` stripped from LLM context to save tokens. Diffs shown in both confirmation prompt and tool_use display (visible even with autorun).

### Models panel
Added 2026-12-13. A layers icon in the top bar (`#models-toggle`, right after the Llama Dashboard's chip; then Plugins, then Agents — `#agents-icon`, shown only while the Agents plugin is on, `syncAgentsIcon()` in app.js, since 2026-12-15: off, it opened a panel for a feature that does nothing, and the switch is the icon before it) opens a full-area panel: `src/public/js/models-panel.js` (plain script, inline styles) over `/api/models` (`src/routes/models.js`; file and rules in `docs/dev/ENV.md` → Models). Why: `.env` held one model per type; now any number of llama-servers (other ports or hosts) and Claude models (Sonnet next to Opus) are entries in `.models`.
- **List** (left): every entry with its type, model id, destination and key hint; *in use* / *needs a key* chips; `+ llama.cpp` / `+ Claude` start a new entry from the type's defaults. The buttons and the form come from the server's `kinds` (fields + defaults), so a new model type needs no change in the panel; field words are in `FIELD_TEXT`.
- **Form** (right): name (what the LLM menu shows; the id is fixed, agents name it), the type's settings, the API key, **Save** (Ctrl+S), **Test**, **Use this model**, **Remove** (inline confirm; not the model in use).
- **API key**: a write-only password field; once saved only the masked hint is ever shown. The *stored key* list offers only keys typed for this entry's destination (`sentTo`), so Opus can share Sonnet's key while a llama-server at another address cannot name it; an entry whose address changes loses its key unless it is typed again, and the panel says so.
- **Test** runs on the form as it is, unsaved: whether it answers, its model, and the models the server or key offers (llama `/v1/models`, Anthropic `GET /v1/models`). For a field named `model`, the offered ids are chips that fill it.
- **Keys** card: each key with hint, *Sent to*, *Used by*; **New value** (key rotation, keeps where it goes), **Remove** (only when unused).
- **Status**: a `.models` the app cannot read in full shows its problem and disables every write; no `.models` yet says Save creates it; a first-start migration names the `.env` variables it moved.
- **LLM menu** (`app.js renderLLMDropdown`): entries without a key show as "<name> — set up…" and open the panel on that entry; a "Models…" item opens the panel. A change in the panel refreshes the top bar (`pollLLM`).
- Checked live 2026-12-13 (scratch folder, two fake llama-servers): add a second server → Test → Save → Use (label, slots and context bar follow); Claude with a fake key → Test shows Anthropic's 401 in words; a new llama form offers no stored Anthropic key; no key value in the page or the server log.

### Llama Dashboard
A chip icon in the top bar's status row (`#llama-toggle`, right after the tool-usage icon, which is always shown and starts at 0) opens a full-area panel: `src/public/js/llama-dashboard.js` (plain script, inline styles — no Tailwind rebuild) over `GET /api/llama/dashboard` (`src/services/llamaDashboard.js`). Not a plugin: nothing to toggle, works with every plugin off. Nothing needs a change to how llama-server is started, and **nothing is ever pulled, built or restarted from here**.
- **Which server** (2026-12-13, Models): the *watched* llama-server, `llamaServer()` in `services/models/current.js` — the llama-server in use, else the first in Models; requests carry its key (`llamaFetch()`). When another is watched (a switch between two llama-servers, an edited address) every cached reading is dropped, and an answer that arrives after the switch is not cached; `/props` is noted on the client of the server that was asked, never on whichever is watched when it answers (its chat template sets that server's tool-call format, so the wrong one flips the prompt). The slot monitor (`services/slots.js`) does the same: its slots, health and conversation→slot pins are the watched server's and are dropped when it changes, so no old slot id goes to the new server as `id_slot`. Tests: `test/llamaDashboardWatch.test.js`, `test/slots.test.js`.
- **Server / Model**: `/props` + `/v1/models` (build `b<n>-<sha>`, model, quant, params, window vs trained window, slots) and the cached `/slots` (busy, tokens held, sampling actually in force, speculative types).
- **Process** (server on this machine only): the `llama-server` in `/proc` whose `--port` matches the watched server's address (the only one running when none does, while Models has a single local llama-server — with two it could be the other) → pid, `exe`, uptime and RSS (`ps`), and the launch command as running (`flagsFromArgv()`; Copy button).
- **GPU**: `nvidia-smi` (VRAM bar split llama-server / other, temperature, power, load, driver); cached 2 s. **AMD** (2026-12-06) when `nvidia-smi` gives nothing: `collectAmdGpu()` reads every `/sys/class/drm/card*` with vendor `0x1002` — `mem_info_vram_used/total`, `gpu_busy_percent`, hwmon `temp*_input` + labels, `power1_average` (or `power1_input`) — no tool on the poll (sysfs ~2 ms vs `amd-smi` 170 ms, works without ROCm, e.g. a Vulkan build). llama-server's share comes from the kernel's per-client accounting in `/proc/<pid>/fdinfo/*` (`drm-resident-vram`, legacy `drm-memory-vram`, else `drm-total-vram`; matched to the card by `drm-pdev`, one count per `drm-client-id`), so the bar stays split and each card carries its own `llamaMiB`. The card's name comes from `amd-smi static --asic --bus --json` once per app run (sysfs has none; fallback "AMD GPU"); driver = `amdgpu · Linux <kernel> · ROCm <version>` from the ROCm whose `libamdhip64` llama-server loaded (`/proc/<pid>/maps`), else `/opt/rocm`. `tempC` is the **edge** sensor, which the 85 °C alert compares; the junction (hottest spot, normally far hotter under load) is shown beside it as `junctionC`, never alerted on. The reading carries `vendor` (`nvidia` | `amd`); pure parsers `amdGpuFromSysfs()`, `parseDrmFdinfo()`, `amdNamesFromSmi()` are tested from this machine's files in `test/llamaDashboardAmd.test.js` (RX 9060 XT, gfx1200, ROCm 7.2.4). A reading says the card exists, not that llama-server uses it — the llama-server share is the figure that tells.
- **Stability**: `NVRM: Xid` lines from `journalctl -t kernel` for 90 days (not `-k`, which is the current boot only), newest first with a short meaning (`XID_MEANING`).
- **Speed**: `recordTimings(timings)` is called where both tool loops and the llama client's `complete()` read a completion's `timings`; `speedOf()` keeps generation tok/s, prompt tok/s, processed vs cached prompt tokens and MTP `draft_n` / `draft_n_accepted` (null for the Claude backend's `usage`). In memory, last 500 answers, since the app started. `summarizeSpeed()` gives medians (answers under 20 generated tokens are left out of the rate), cache share, draft acceptance and a sparkline series. The same object is `usage.speed` and the route log's `ctx.speed`. If llama-server runs with `--metrics`, `/metrics` adds server-lifetime totals and draft acceptance by position (`parsePrometheus()`); without it the card says so.
- **Speed next to the Context bar**: the `usage` SSE event carries that `speed` object (chat: the turn's last round; pipeline: the last step's — `addUsage()` copies, never sums it), and `updateSpeedLabel()` in app.js shows `104 tok/s` in `#speed-label` after the elapsed timer, with the prompt read / cached and draft-acceptance figures as tooltip. The timer and the speed figure are **always on screen** at their natural width, 8px apart (`0s` / `0 tok/s` until the conversation has a finished turn; `… tok/s` while one runs), so nothing appears or disappears in the top bar; the group (Context bar, figures, timer, speed, Slots) is right-aligned in the top bar, so Slots hugs the right edge and the changing numbers grow to the left into the free space after the menus. `turnStats` (app.js, `Map<convId, { elapsed, speed }>`, page lifetime) keeps each conversation's last turn: `noteTurnSpeed()` on the usage event, `endTurnStats()` when the stream ends, and `syncStreamUi()` → `showTurnStats()` paints the conversation on screen. A stopped turn or the Claude backend reads `0 tok/s` with a tooltip saying why.
- **Updates**: checkout = `LLAMA_CPP_DIR` or the nearest `.git` above the binary; `collectUpdates()` asks GitHub (unauthenticated, 4 requests, cached 6 h, "Check now" forces at most once a minute) for `compare/<head>...<default branch>` → commits behind, the newest 100 subjects filtered by `isRelevantCommit()` (server, CUDA, speculative/MTP, KV, chat handling; other backends, UI, docs dropped), and the latest release. **Compared by commit, not by tag**: releases moved from `b<n>` tags to `v1.0.0` on 2026-11-13.
- **Alerts** (`buildAlerts()`): server down, an Xid in the last 48 h, VRAM over 97%, GPU ≥ 85 °C → banner in the panel and an amber dot on the chip icon (polled once a minute while closed); "N commits behind" is info only.
- **A card with nothing to show is left out, not explained** (decided 2026-11-21). Machine readings are **Linux-only**: `getDashboard()` probes `nvidia-smi`, the amdgpu sysfs files, the journal and `/proc` only when the watched server is local (`isLocalHost()`) and `process.platform === 'linux'` — on macOS and Windows nothing is probed, not even `nvidia-smi`. The response carries `local` and `platform`. Panel rules: no GPU reading → no GPU card; no NVIDIA reading → no Stability card and no Xid alert (`shownXid`: Xid is an NVIDIA-on-Linux log line, and "no Xid events" on an AMD card would read as a clean bill of health); no visible process → no Launch command card; no checkout → no Updates card (`LLAMA_CPP_DIR` names one on any system; a stopped server keeps Updates if the binary was seen earlier in this app run, `lastExe`). So off Linux, or with the server on another host, the panel is Server, Model and Speed, and `footnote()` adds one line under the grid saying what the full panel needs. A stopped local server keeps GPU and Stability and shows the error banner. Simulated with a canned llama-server on `127.0.0.2`, an empty `PATH`, a dead address, a malformed URL and `process.platform` set to `darwin` / `win32`; not run on a real Mac or Windows machine.
- Tests: `test/llamaDashboard.test.js` (pure parsers and summaries).

### Elapsed Timer
- Live timer in top bar next to context label, starts on `sendMessage()`, stops in `finally` block
- Updates every second: `0s`, `1s`, ... `1m 23s`
- Stays visible with final time after response completes

**Frontend rendering** (app.js):
- `extractApplets(text)` — regex-extracts `<applet>` blocks (single or double quotes on `type` attr) BEFORE DOMPurify (which strips deprecated `<applet>` tags), replaces with `<div data-applet="N">` placeholders that survive marked.parse + DOMPurify
- `createAppletIframe(applet)` — builds sandboxed iframe (`sandbox="allow-scripts allow-same-origin"`), auto-injects Chart.js for `type="chartjs"`, auto-injects resize script (ResizeObserver + image load listeners + MutationObserver), validates content (`type="html"` always valid; others must contain `<script>`/`<svg>`/`<canvas>`), enforces 50KB cap, falls back to collapsible code block
- `renderFormattedContent()` — calls extractApplets first, runs cleaned text through marked+DOMPurify, then replaces placeholders with iframes
- Global `message` listener for iframe resize (100-20000px height cap, scroll fallback when exceeded). Height guards on both sides (iframe skips postMessage, parent skips style update) to prevent feedback loops
- Streaming safety: partial renders (`scheduleRender` → `renderFormattedContent(…, { partial: true })`) only match fully closed applets, so a half-streamed block renders as text. The **final** render uses the tolerant `APPLET_RE` (`(?:<\/applet>|$)`), which also accepts a block whose closing tag is missing or cut short at the very end of the text, and strips the leftover `</applet` prefix. 2026-10-31: a 19K dashboard ended in `</applet` because the model sampled end-of-sequence instead of the final `>`; the strict regex matched nothing and the HTML rendered as sanitized markdown. `src/services/applets.js` is the server-side definition (`APPLET_RE`, `appletBody()`, `replaceApplets()`), used by the history filter and the Obsidian exporter; app.js carries a copy.

- **Fit to the chat area** (`src/public/js/applet-fit.js`, plain script loaded before app.js; `window.AppletFit`): `createAppletIframe()` computes `capFor(#response-area.clientHeight)` — 80% of the visible chat area, clamped 240–1200px, 600 when unknown — and injects `svg,img{max-height:<cap>px}` into the iframe's style reset (SVGs with a viewBox letterbox, images keep their ratio). Applets that load `/lib/chart.min.js` also get `chartScriptFor(cap)`: a global Chart.js plugin (`lumispecFit`) whose `beforeInit` — which fires before the chart's first resize — predicts the height responsive mode is about to produce (container width ÷ `chart.aspectRatio`) and, only when it exceeds the cap, wraps the canvas in a `position:relative` box of the cap height and sets `maintainAspectRatio: false`. Charts that fit, and charts with `maintainAspectRatio: false` or `responsive: false`, are untouched; if Chart.js is not loaded yet, a setter on `window.Chart` registers the plugin when the UMD bundle assigns the global. 2026-11-10: "Draw SPY chart" wrote `<canvas height="340">` with `responsive: true`; Chart.js keeps `maintainAspectRatio: true` and read the canvas's own 300×340 as the ratio, so on a 1,556px bubble the chart rendered 1,763px tall in a 625px chat area. The chartjs prompt section now shows the wrapper + `maintainAspectRatio: false` pattern and forbids width/height attributes on the canvas. Tests: `test/appletFit.test.js` (the real script in a vm context over a linkedom document)

- **Full screen** (button after Troubleshoot under every applet; `openAppletFullscreen(applet)` in app.js): builds a **second copy** with `createAppletIframe(applet, { full: true })` — fit cap from the screen (92% of `screen.height`) instead of the chat area, `overflow-y:auto` inside the frame, 16px body padding, class `applet-iframe-full` so the resize listener leaves it at 100% height, no button row — inside a fixed `#applet-fullscreen` overlay, then calls `overlay.requestFullscreen()`. If the browser refuses, the overlay still covers the page. The chat copy is untouched; the full-screen copy starts over and re-fetches its data. Esc (document and, for the fallback, a key listener inside the frame), the ✕, or leaving fullscreen (`fullscreenchange`) closes it. `fitAppletToScreen(frame)` runs after load (150 ms and 900 ms) and on entering fullscreen: when everything the applet draws is under 90% of the screen's width and shorter than the screen it sets `zoom` on the body (≤ 4×, `vw / (w + 34)` vs `vh / (h + 34)` for the padding, backing off 12% up to six times while the re-wrapped content overflows) and centres it with padding-top; content that spans the width (responsive charts, dashboards) keeps its size and scrolls. 2026-11-21: a 510px digital watch at zoom 3.01 re-wrapped its digits and overflowed; 2.83 after the padding term and the back-off loop.

**Context management** (conversations.js): Assistant messages in history have `<applet>...</applet>` blocks replaced with the `appletPlaceholder(type)` line before sending to LLM (via `replaceApplets()` from `src/services/applets.js`, tolerant of a missing closer at the end of the text), preserving stored content for frontend re-rendering.

**Chart.js**: Served as static file from `src/public/lib/chart.min.js` at `/lib/chart.min.js` — no CDN dependency.

**Security**: `sandbox="allow-scripts allow-same-origin"` allows JS execution and fetch to same-origin `/files/` endpoints. postMessage resize is the parent communication channel. **This is not isolation**: with both flags on a `srcdoc` iframe the applet has the app's origin — it can call every `/api` route (confirm a pending command, `/api/file?path=`), reach `window.parent.document` and remove its own sandbox attribute. The README says so since 2026-11-14; the fix (drop `allow-same-origin`, CORS on `/files/`, `/lib/`, `/api/files` only) is the open item in `TODO.md`.

### Template Sanitizer & LLM Review
**Sanitizer** (`sanitizeTemplate()` in `src/services/templateReview.js`): Runs on POST and PATCH and on every LLM answer. Fixes Python-in-JS (None→null, True→true inside `<script>` blocks only), CDN→local Chart.js, stray semicolons. Deterministic, no LLM.

**LLM review on save** (`reviewTemplateHtml()` in `src/services/templateReview.js`, wired in `src/routes/templates.js`): every "Save as Template" saves the raw (sanitized) HTML first, answers immediately with `review.status: 'pending'`, and then reviews the template in the background with the active LLM backend; the Save button shows "Saved ✓ · reviewing…" and polls `GET /api/templates/:id` (2 s, up to 10 min) until the status settles. Added 2026-11-06 after the AMD intraday applet was saved with `const DATA = __DATA__;` (the data never injected), the date baked into the `<h2>`, no error path and no resize message, and needed a manual chat session with the source tools to rewrite. Flow:
1. **Audit** (`auditTemplate()`, deterministic): unresolved placeholders (`__DATA__`, `{{rows}}`, "insert data here"), hardcoded datasets with no `/files/` fetch (outermost array literals with ≥ 6 numbers after stripping strings and call arguments such as `rgba(…)`), `fetch()` with no catch, static (no data loading and nothing time-driven — `new Date()`, `setInterval`, `requestAnimationFrame` count as dynamic; the Beautiful Watch was told it was static on 2026-11-07 and the model invented a fetch), no resize postMessage, dates / dollar values written into the markup, Python literals, CDN scripts, empty `<select>`. The findings are stored on the template (`review.issues`) and shown as tooltips.
2. **Prompt**: `REVIEW_SYSTEM_PROMPT` (the former optimizer rules plus: placeholders are the #1 defect, discover files with `/api/files?match=keyword` — lowercase, the filter is case-insensitive since 2026-11-06 — compute dates/values at render time, visible error for "no matching file") with the audit list ahead of the HTML in the user turn, `maxTokens` 8192, thinking off.
3. **Guard** (`validateReviewed()`): the answer replaces the original only if it is still HTML, has no fence or prose lead-in, no placeholder left, keeps its `<script>`, `</html>`, `new Chart(` / `<svg>`, is 40–400% of the original size, has balanced script tags and every inline `<script>` still parses (`scriptSyntaxError()`, `vm.Script` parse only — the reviewer rewrote `/(…)$/;` as `/(…)$/);` on 2026-11-07 and the broken record was copied into every later run). Otherwise the raw save stands and `review.status` is `'failed'` with `reason`; the list shows a red `!` and ⚡ retries. An LLM transport error is handled the same way — a save never fails because llama-server is down.
Measured on the AMD case: 10 s on Qwen3.8-27B, all four audit findings fixed, audit after: clean. `TEMPLATE_AUTO_REVIEW=0` in `.env` turns the automatic run off (saves get `review.status: 'skipped'`); the ⚡ button runs the same flow on demand and now also reports why an answer was rejected. One review per template id at a time (`inFlight` map); a review finishing after the template was deleted is dropped.

### File Serving
Project directory files served at `/files/` via dynamic Express middleware (follows `source_project` switches). Applets fetch data from `/files/FILENAME`. run_python writes to cwd (SOURCE_DIR) — files are automatically available at `/files/`. `/files/` is a read URL, not a filesystem write path.

### Click-to-Copy
Clicking any word in an assistant message bubble appends it to the input textarea. Uses `caretPositionFromPoint`/`caretRangeFromPoint` for precise word detection. Skips text selection and non-assistant bubbles.


## UI Layout
Full-width top bar spanning entire window width with: colored session `+` buttons (left, 7 primary + 3 collapsible extra), Plugins button, status indicator grid (2 rows: core + APIs), menus (Prompts/Sessions/Templates), Context bar + Slots (right). Below: sidebar (conversation list) + main chat area side by side. A pin button at the end of the title-filter row (`#conv-pin-filter`, `state.sidebarPin`, persisted) cycles all → pinned only → not pinned and composes with the other two; creating a chat while "pinned only" is active resets it to all so the new chat is visible. The sidebar also has two filters above the list that compose: the color chip strip (`#conv-filter`, `state.sidebarFilter`, persisted) and a title box (`#conv-search`, `state.sidebarQuery`, case-insensitive substring on `conv.title`, not persisted; Escape or ✕ clears). Both inputs live outside `#conversation-list`, which `renderSidebar()` wipes on every refresh. Title-only by design — the list API carries no message text; a content search would need a server endpoint. **Rename**: a ✎ on hover in each row, or a double-click on the title, edits it in place through `renameConversation()` → `startTitleEdit()` (Enter / blur saves, Escape cancels, empty keeps the old title) → `PATCH /api/conversations/:id`, where `normalizeTitle()` (`routes/conversations.js`, tested in `test/autoTitle.test.js`) collapses whitespace, caps at 120 chars and answers 400 for an empty title. `renderSidebar()` returns early while a title is being edited (`sidebarEditing()`, `sidebarRenderHeld`) and runs once the edit ends, so a turn finishing elsewhere cannot wipe a half-typed title. Auto-title only fires while the title is still "New conversation", so a rename is never overwritten. Plugins config opens as a full-width panel overlaying the chat area. Input area has textarea with vertical button stack (Send/Stop/Save Prompt/Save Session), list mode button, and checkboxes (Applets/Autorun/Think/Retain/Precision/Taskmaster/Review, Cite, PROJECT.md when the project has one).

### Conversation Pinning
Pin button (📌) in sidebar persists conversations to disk across server restarts. Pinned conversations saved as individual JSON files in `data/pinned/<id>.json`. On startup, all pinned files loaded into the in-memory Map. Any mutation to a pinned conversation (new message, title change, token count) auto-saves to disk. `slotId` saved as `null` (slots are ephemeral). Sidebar sorts pinned conversations first, then by `updatedAt`. Unpinning removes the file but conversation stays in memory until restart.

### Obsidian Export
`plugin-obsidian.js` + `services/obsidian.js`, design in `docs/OBSIDIAN.md`. **Manual, one-way**: the
sidebar **Save to Obsidian** button writes the conversation as a Markdown note into an Obsidian vault.
Nothing syncs by itself (pinning and messages never touch the vault), nothing in the note links
back to the app, and the exporter never deletes from the vault (a title or colour change since the
last save **renames** the note, matched by the `-<id8>.md` suffix). Off by default.

- **Vault**: `OBSIDIAN_VAULT` → vault picked on the card → Obsidian registry (`~/.config/obsidian/obsidian.json`,
  Flatpak and Snap paths too; `open` vault first, then most recent). `resolveVault()` returns `null` when none
  exists and every path short-circuits: the hook no-ops (one warning per process), the route returns 409,
  the tool returns an error. Obsidian itself is never required — with `OBSIDIAN_VAULT` any folder works.
- **Trigger**: sidebar "Save to Obsidian" button (visible while the plugin is on) → `POST /:id/obsidian`
  with `{ color }`; or the `obsidian_export` tool when the user asks. The store has no hook and no
  Obsidian import.
- **Session colour and hidden prompts**: the export request carries `color` and the store keeps it as
  `conv.session` (it was browser-only state); session-init user messages are stored with `hidden: true`.
  The exporter uses them for the colour subfolder, the `lumispec/<colour>` tag and skipping the init prompt.
- **Note shape**: `<Folder>/<colour>/<slug>-<id8>.md`, YAML properties (title, id, created/updated,
  session, pinned, model, messages, tokens, tools_used, tags), `## 🧑/🤖 <local time>` per turn,
  reasoning and tool results as folded callouts (results trimmed to 1,500 chars; `_markdown` used when
  present; `_autoSaved` files linked), pipeline runs as `### Step n` / `#### Subtask n.m`, applets cut
  out into `<base>-applet-<n>.html` sidecars, user images and `/files/<name>` data files copied into the
  vault's attachment folder (`.obsidian/app.json` → `attachmentFolderPath`, default `<Folder>/attachments/`)
  with links rewritten to `[[name]]`. Writes are atomic (`.tmp` + rename) and path-guarded to the vault.
- `renderNote()` is pure and snapshot-tested in `test/obsidian.test.js` (`npm test`).
- Tool execution `context` now carries `conversationId` in both loops (documented before, never set).

