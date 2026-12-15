# TODO

## Isolate applets from the app

Added 2026-11-14.

**Problem.** Applet iframes are created with `sandbox="allow-scripts allow-same-origin"`
(`src/public/js/app.js`, `createAppletIframe()`). With both flags on a `srcdoc` iframe the applet
runs with the app's own origin, so its script can:

- call every API route the page can: approve a pending command (`/api/conversations/:id/confirm`),
  toggle plugins, use the E*TRADE routes while connected;
- read any local file through `/api/file?path=…`;
- reach into the parent page (`window.parent.document`) and remove its own sandbox attribute.

Applet code is written by the model, and the model reads web pages, so an instruction injected into
a fetched page can end up as script with full access to the app. The README lists "Sandboxed
iframes" under Safety defaults, which overstates what this gives.

**Why it is this way.** `allow-same-origin` was added so applets can `fetch('/files/…')` for their
data (commit `eb126e1`).

**Fix.** Drop `allow-same-origin`, so the iframe gets an opaque origin, and open only what applets
need to that origin:

- [ ] Send a CORS header (`Access-Control-Allow-Origin: *`, GET only) on `/files/*` and `/lib/*`,
      and on nothing else.
- [ ] Do the same for `GET /api/files?match=…`: the template review tells templates to discover
      their data files with it (`REVIEW_SYSTEM_PROMPT` in `src/services/templateReview.js`).
- [ ] Decide what to do about `/api/file?path=…`. The applet prompt tells the model to use it for
      local images. An `<img>` still loads it cross-origin, but it serves any absolute path, so
      consider limiting it to image types or to chosen directories.
- [ ] Set `iframe.sandbox = 'allow-scripts'` and check what else relied on the shared origin:
      the resize `postMessage`, the applet diagnostics script (`APPLET_DIAG_SCRIPT`), the
      Chart.js fit plugin (`applet-fit.js`), and the Troubleshoot report, which reads the
      iframe's document from the parent (rendered height, visible text, canvas count) and would
      have to get those by `postMessage` instead.
- [ ] Run every saved template and a few fresh applets (svg, chartjs, html with a `/files/` fetch)
      and confirm they still load their data and resize.
- [ ] Update the README's Safety defaults line and the Security note in `CLAUDE.md` to say what the
      sandbox does and does not isolate.

**Wording corrected 2026-11-14.** The README's Safety defaults and the Security note in
`CLAUDE.md` now say applets run with the app's origin and are not isolated. The last checkbox above
is for rewriting those lines again once the fix lands.

## First request after an app start re-reads the whole prompt

Added 2026-11-21.

**Seen.** In a freshly started app, the second turn of the first conversation reused nothing from
llama-server's KV cache: 7,287 of 7,287 prompt tokens were read again (`cacheN: 0` in the Llama
Dashboard's speed record). The next conversation's turns each re-read 81 to 90 tokens, and the
same three-turn pattern sent straight to llama-server reuses the cache normally, so the server is
not the cause.

**Likely cause, not confirmed.** The system prompt differs between the first and the second
request after a start. Several plugins build their prompt section from a cache and refresh it in
the background (`cachedResearchLimits()` in the web plugins, the Books and Tab Fetch caches), so
the first build can use defaults and the second the saved values.

**Cost.** About two seconds, once per app start, on a 7K-token prompt.

- [ ] Diff the system prompt of the first and second request after a start.
- [ ] If it differs: warm those caches in `loadPlugins()` before the server starts listening.

## Llama Dashboard on macOS and Windows

Added 2026-11-21, decided the same day: **keep it simple.** Off Linux the dashboard probes
nothing on the machine (not even `nvidia-smi` on Windows) and shows only what llama-server
reports itself: Server, Model and Speed, plus Updates when `LLAMA_CPP_DIR` names a checkout. The
same rule applies everywhere: a card with nothing to show is left out, and one line under the
cards says what the full panel needs (Linux, an NVIDIA card, llama-server on the same machine).

Simulated by starting the app with `process.platform` set to `darwin` and `win32`; not run on a
real Mac or Windows machine.

Only if someone asks for more:

- [ ] macOS: process, launch command and uptime through `ps`, which would also locate the
      checkout for Updates without `LLAMA_CPP_DIR`.
- [ ] Windows: the same through PowerShell (`Get-CimInstance Win32_Process`), and `nvidia-smi`
      for the GPU card. Needs someone who can run it.

## Notes editor for templates

Added 2026-11-22.

**Problem.** A template's notes (the author's instructions to the assistant: which files to build,
which symbols to fetch, what never to change) can only be created by putting an HTML comment at the
top of the markup before saving, or by calling `PATCH /api/templates/:id` by hand. The Templates
menu shows them (☰ with a tooltip, `renderTemplates` area of `src/public/js/app.js`) but cannot
add or change them, and the only user-facing mention is one line in the README's v1.5.4 summary.
Of the 10 saved templates one has notes (CHPY), the one written on purpose.

**Fix.** The route already accepts `notes` (an empty string clears them), so this is frontend plus
docs:

- [ ] Show ☰ on every template row (dimmed when there are no notes) and open a small editor on
      click: a textarea with the current notes, Save and Cancel, Escape cancels.
- [ ] Save through `PATCH /api/templates/:id` with `{ notes }` and refresh the row.
- [ ] Say in the editor what notes are for in one line: instructions the assistant reads with the
      template and does not copy into the applet.
- [ ] Describe notes in the user docs (README's Templates section), including the leading-comment
      convention and `template_save` writing them back.

## Agents: pass material to an agent by reference

Added 2026-12-10 (`dev2`, Agents — see `docs/dev/AGENTS_DESIGN.md`).

**Problem.** An agent's only input is the `task` text the chat writes (`agent { name, task }`;
`runAgent()` sends the agent's prompt plus that one user message). To give an agent material the
chat already has — two answers to compare, a fetched page, an earlier tool result — the chat must
write it all out again inside `task`:

- it costs generation time: the material is produced again token by token (two 1,500-token answers
  ≈ 40 s at ~80 tok/s) before the agent even starts;
- the chat may shorten or paraphrase while copying, so the agent works on the chat's version, not
  the original — more likely with a small model;
- a long text in a tool-call argument is where call syntax breaks most often.

**Design it together with `conversation_read`.** The two are complementary ways to get the same
conversation's material to an agent, and must share one model of "what can be referred to":

- `conversation_read` (core tool, `src/services/conversationRead.js`) already works for an agent
  that has it ticked: its tool calls carry the chat's `conversationId`, so it can *pull* earlier
  turns' tool results, applets and reasoning by `message` / `tool` index, verbatim, at the cost of
  one tool round. It cannot see the turn in progress (its placeholder is skipped) and cannot read
  an answer's own text.
- The reference mechanism below would let the app *push* material into the agent's task — the
  current turn's results included — with no round spent.

Decide both together: one numbering and one reference form for messages and tool results (the
chat must not juggle two), which side handles earlier turns vs the current one, whether
`conversation_read` gains `what: "answer"` (needed for "pick the better of answers 3 and 5"), and
how the `## Agents` section tells the chat which to use. An agent with `conversation_read` is no
longer "sees only its task" — that stays a per-agent choice, stated in the editor.

**Idea.** Let the task point at stored material, and have the app put the text in:

- [ ] Decide the reference form, e.g. `{"name": "Judge", "task": "…", "attach": [3, 5]}` with the
      numbers of this turn's tool results (the numbering `conversation_read` already uses), or
      `"attach": ["message:4"]` for an earlier answer.
- [ ] In `runAgentTool()` (`src/tools/plugin-agents.js`), resolve each reference from the turn's
      tool results / stored messages and append it to the agent's user message under its own
      heading ("Attached 1 — web_fetch https://…"), word for word; refuse an unknown reference with
      the list of valid ones.
- [ ] Count attachments against the agent's context budget before the run starts, and cut each to a
      stated size with a note (as tool results are) rather than letting the first round overflow.
- [ ] The tool loop must expose the current turn's tool results to `runAgentTool()` without changing
      the chat loop's behaviour (Agents stay isolated from `conversations.js` / `taskProcessor.js`:
      read what is already in the tool `context`, or add a read-only accessor).
- [ ] Tell the chat in the `## Agents` section how to attach, and record attachments in the run
      record (which reference, how many characters) so the Runs tab shows what the agent was given.

## Agents: let the chat show an agent's answer as it is

Added 2026-12-10 (`dev2`, Agents — see `docs/dev/AGENTS_DESIGN.md`).

**Problem.** An agent's answer reaches the user only through the chat's final answer, so the chat
generates it again. Measured on 2026-12-10, 3 slots, local Qwen: CNN HEADLINES and BBC HEADLINES ran
in parallel in 25 s and returned ~1,400 tokens of headlines; the chat's final answer was 3,461
tokens and took 50 s — the two lists copied plus ~2,000 tokens of its own formatting and comment.
Copying can also reword, drop or merge lines.

This is right when the chat really works with the text (compares sources, finds duplicates,
answers a question from it); it is waste when the user asked for the agent's output itself.

**Option 1 — one sentence per agent (no code).** The chat reads only an agent's routing line
(`What it does` / `Use it when` / `Not for`), never its prompt, so the sentence goes in
`What it does`, and it must name the condition — a bare "show it as it is" risks a small model
pasting both lists and skipping the requested comparison, or doing both:

> When the user asked only for the headlines, show its list as it is, without rewording or
> commentary; when they asked for more (compare, find duplicates, summarize), work from the list
> instead.

Saves the chat's extras (~2,000 tokens in the test), not the copying (~1,400 tokens, ~20 s); a
request the model may not follow. Costs ~30 tokens per agent in every chat's `## Agents` block.

**Option 2 — the app shows the answer.** The `agent` tool result carries the answer for the page;
the bubble shows it open, the chat is told the user already sees it and writes a line or two
around it. Removes the copying entirely.

- [ ] A per-agent choice ("show its answer to the user as it is"): for agents whose answer is only
      material for the chat, showing it is noise.
- [ ] Store the shown text with the reply, so printing, Obsidian export and later turns ("tell me
      more about headline 7") still have it — tool results are not replayed in history.
- [ ] Say in the `## Agents` block, for those agents only, that the user already sees the answer;
      the chat still works from it when the request asks for more than the list.
- [ ] Decide together with the reference entry above: both are about not re-typing an agent's text.

## Agents: an edit returns the file as it is now, instead of "read it again"

Added 2026-12-12 (dev4). Not urgent: run 31 passed as is; decide if edit-heavy runs keep coming out slow.

**Problem.** After an agent's own successful `source_edit` / `source_write`, `shrinkStaleCopies()`
(`src/services/agentLoop.js`) replaces every earlier copy of that file in its context with "changed
later in this run — read it again", and puts nothing in their place. The agent then spends rounds
finding its place again. mdcheck run 31, Coder 1 (local Qwen4-35B, 77 of 80 rounds, 460 s): 13 reads
of README.md (324 lines, 14 KB) around 5 edits — one whole read cut by the room trim, then bursts of
3–5 windowed reads (`offset` / `limit` 30–80 lines) after each edit to find the next spot, one edit
written from memory that failed (#56), and three windows at the end to check its work. `src/cli.js`
and `src/help.js` went the same way. Nobody else touched the files: its own edit made its own copy
stale.

**Idea (B).** A successful edit or write by an agent returns the whole file as it is now (≤ 15,000
chars, numbered lines), and the older copies are shrunk as today — one current copy, always the
newest thing in context, so the room trim (oldest first) leaves it alone. Larger file: the region
around the change plus a note that the rest needs a read. Agents only (a flag the agent loop sets);
the chat's `source_edit` unchanged. Not chosen: rewriting the old read in place (A) — the history
would show text the agent only wrote later, and a small model may redo an edit it thinks is missing.

**What it buys.** Not tokens: the file is processed once either way (~4K tokens for README, 1–2 s of
prompt processing). It saves the *generation* of each read call — on that run ~6 s a round, ~20
rounds, about 2 of 7½ minutes (~25%) on edit-heavy local work; little on Claude, nothing on tests.
Cost: a copy processed even when unused (last edit before a commit), and one more branch in the edit
result and in the stale-copy code.

**Against.** The user's preference for a few simple rules over more logic; rounds are only a number
(ceiling now 140). Cheaper alternatives if it is ever wanted:
- [ ] edit result shows ~10 lines around the change with their new line numbers (helps the final
      check and the next edit nearby, not a second spot 100 lines away);
- [ ] `source_edit { edits: [{ old_string, new_string }, …] }`, all or nothing — fewer edit rounds;
- [ ] Lead's template: docs (README, help) are a part of their own when they need more than a line or
      two (run 31: Coder 1 got code + help + README and used 77 rounds, Coder 2 only tests, 24).
