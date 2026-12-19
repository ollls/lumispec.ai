# Improving the agents (Lumispec)

Written 2026-12-13, after the abc1 run (kvstore server in C, all agents on the local Qwen4-35B IQ2_XXS).
The run ended with `master` building under TCC and gcc and 136 tests passing, but the project was
called finished when it was not. Each item below is something the run showed, with the change that
would have prevented it.

Already done (merged into dev4, `a797437`): Lead's template has 30 team calls, the limit is 100,
a conflicting part is kept on its branch instead of deleted, and Lead's prompt says each shared
file has one owner.

## Pending fixes, by priority (updated 2026-12-14, after the runb01 run)

The one list of what is left. Details are in the numbered items below; #31–#36 are new from runb01.
**P1 — important:** costs correctness or much time in every run. **P2 — worth doing.** **P3 — small
or rare.**

| Pri | # | What | Why this priority |
|---|---|---|---|
| ~~P1~~ DONE | 31 | **Tests with the code**: a code part and its test part in the same round; a test target that runs the test files that exist; tests through the real functions | runb01: tests came 30 min after the code and found 3 bugs at once; `make test` failed most of the run; a unit test skipped the broken path |
| ~~P1~~ DONE | 17 | **Stale agent copies**: the panel says when a project's agent is behind its template, with Reset next to it | every template fix today needed a hand reset in runb01 (3 times); without it fixes silently do not reach projects |
| ~~P1~~ DONE | 9 | **Input limits in the spec**: Planner states what each input may contain (length, empty, separators) | abc1's silent key overwrite (`/a/x` vs `/a/y`); runb01's spec has the same gap |
| ~~P1~~ DONE | 20 | **A run timeline** (Agents panel → Timeline; `GET /api/agents/timeline`; the Supervisor starts from it): who called whom with which brief, each test result, commit, ending — in one view | today's live reading went wrong twice (log order); the Supervisor needs it as input |
| ~~P1~~ BUILT | — | **The Supervisor window** — first version built 2026-12-14 (What's new, one line per command, Clear) | |
| ~~P1~~ DONE | 41 | **A turn survives a page reload**: the agents keep going on the server, and the page picks the turn back up (details below) | the page's connection *is* the turn: a reload, a closed tab, a sleeping laptop or a browser crash stops the whole chain — and builds now run an hour or more (runb02, 2026-12-15) — **2026-12-15:** first set aside (a chat-loop change), then built at the user's request: `services/liveTurns.js` keeps the turn, a closing page only stops watching, Stop is `POST /:id/stop`, a page that comes back reattaches (`GET /:id/stream`) |
| ~~P1~~ DONE | 42 | **Lead keeps a progress file**: `plans/<name>.progress.md` — its parts, each one's state and commit — written as parts come in, read first by any Lead that starts on the same spec (details below) | after a Stop, a crash or a reload (#41) the plan is gone with Lead's conversation: the next Lead re-derives it from the code, and a part may be redone or missed — **2026-12-15:** as a Lead line, no progress file: a repeated request checks what the project has and sends only what is missing |
| ~~P1~~ DONE | 54 | **Requirement coverage**: Planner numbers each requirement with how it will be checked; Tester fills in a table (requirement → test → result, or "untested"); Closer may say DONE only when every row has a passing test, else NOT DONE naming the gaps | runb02: concurrency — the core of the request — never tested; Closer wrote "Differences from the spec: None"; the server serves one request at a time — **2026-12-15:** Planner *Check:* lines, Tester row per requirement, Closer DONE only with a passing test for each |
| ~~P1~~ DONE | 55 | **Evidence for every claim, and no silent skips**: a report states each result with its evidence (commit id, test output line) or "not checked"; a step that cannot be done as written is reported, never dropped | Lead: "36/36 pass" with no acceptance tests, "nothing to merge" for a merged-and-reverted branch → the user's step 3 vanished — **2026-12-15:** Lead, Closer, Coder, Coder Solo, Tester |
| ~~P1~~ DONE | 43 | **Tests that cannot reach what they test must fail**, never `return` early: Tester's 22 acceptance tests counted 9 server tests as PASS while the server crashed on every request | the report and Closer saw "10 of 11 pass" for an untested HTTP side — **2026-12-15:** prompt line in Tester, Coder, Coder Solo; no Layer 1 check |
| ~~P1~~ DONE | 44 | **Commit points**: commit whenever it compiles and its tests pass, and before any rewrite; the app warns when 10 rounds are left | Parts 2, 4 and the fix ran 25+ rounds uncommitted, two of them rewrites; each was saved only by the end-of-run commit — **2026-12-15:** Coder / Coder Solo prompt (with #32); no app warning — every tool result already says "Rounds left: N" |
| ~~P1~~ DONE | 45 | **The build file is shared**: any part may add its own objects and test targets; the ownership rule is about source files. Lead's review checks that tests link the project's objects | three parts' tests `#include "../src/x.c"` instead of extending `LIB_OBJS` — **2026-12-15:** Lead and Coder prompts |
| ~~P2~~ DONE | 46 | **Closer: the NOT DONE path first** — read Tester's result before anything else; the app could keep Closer's work out when Tester reported failures | runb02: once no tool calls and no spec status line; once a merge of the failing branch, a refused `reset --hard`, a revert — 38 rounds — **2026-12-15:** Closer decides first, from Tester's answer; the app does not hold Closer back |
| ~~P2~~ DONE | 47 | **After stages on work its agent called incomplete**: skip them, or tell them so, when the agent ended on a limit with "NOT COMPLETE" | Tester and Closer spent ~6 min on a build Lead had said lacked its HTTP part — **2026-12-15:** told, not skipped: the After agent's task says the agent before it stopped early (agent code, general) |
| ~~P2~~ NOT BUILT | 48 | **Lead sends parts one at a time**, never side by side, despite "all in the SAME round": a batch form of the team tool, or a prompt line | 3 of ~36 Lead team calls in 12 runs were batched; costs nothing on one slot, a lot on several or on Claude — **2026-12-15:** no batch tool; Lead's prompt already asks for one round |
| ~~P2~~ NOT BUILT | 49 | **Many small reads** of a file the agent wrote itself (15–80-line slices, ~50 of the fix run's 71 rounds) | rounds; a whole read or `grep -n` does it in one — **2026-12-15:** a small gain; no special handling |
| ~~P2~~ EXISTS | 50 | ~~A chat agent-call cap per turn~~ — already there: **Follow-up agent rounds per message** (#28, Agents card, default 2). runb02's three chat calls were 1 + 2, the limit, and the chat stopped there | written in error on 2026-12-15 |
| ~~P2~~ DONE | 53 | **The wiki indexes the agents' own prompt files**: skip `.lumispec/` (and apply the skip list on the git path too) | runb02: 7 of the wiki's 8 entries were `.lumispec/agents/*.md`; every agent's wiki grep finds the other agents' prompts (Tester read `wiki/.lumispec/agents/tester.md`) — **2026-12-15:** `skipIgnoredDirs()` on both paths, `.lumispec` added |
| ~~P2~~ DONE | 56 | **Debug briefs**: a goal, a stop condition, and "report what you found with 15 rounds left" — never an open-ended "find the crash" | two Coders spent 83 rounds each and left only debug prints; the third, given steps, found the cause — **2026-12-15:** Lead prompt line |
| ~~P2~~ DONE | 57 | **A question agent and routing by description**: a built-in read-only "Explainer" (`source_read` only; reads wiki/ first; changes nothing); Wiki's description says "not for questions"; Wiki's prompt answers a question briefly and changes nothing; the Agents card notes when Agents only has no question agent | with Agents only on, "question to wiki, …" went to the Wiki agent three times (1 + 2 follow-ups) — **2026-12-15:** Explainer template; Wiki's *Not for* names it; no card note |
| ~~P3~~ NOT BUILT | 58 | **Wiki pages for the code**: the wiki indexes markdown only, so it cannot answer "how does a request reach the hash table"; Wiki could keep one short "how it works" page per module (entry points, request path, locking), rebuilt when the module changes | the chat read 11 source files (~105K chars) for one question; the wiki contributed one line — **2026-12-15:** a new concept, not a fix: left for a decision of its own |
| ~~P3~~ DONE | 51 | Tester debugs instead of reporting (gdb hunt, sanitizer builds, `find /`) | 30+ rounds beyond its job — **2026-12-15:** Tester prompt: report the failure, do not look for its cause |
| ~~P3~~ NO CHANGE | 52 | Shared names slip through briefs: `kv_error` typedef in one part's header, `enum kv_error` sed'ed into others, "TCC requires enum" stated as fact | Coder Solo fixed it in the shared header in the end — **2026-12-15:** Lead already decides shared names |
| **P1** | — | **Read-only run tool for the Supervisor** (TODO below: no shell, program allowlist, path rules) | its commands run unasked and are not sandboxed |
| ~~P1~~ DONE | 37 | **Agents read the wiki**: one line added by the app to every agent's prompt when its folder has `wiki/` | the wiki reaches the chat only; agents never learn it exists |
| ~~P1~~ DONE | 38 | **Closer writes the as-built doc** on DONE (`docs/<name>.md` from the code, differences from the spec; marks the spec) — Wiki then indexes it | nothing records what was built; the next Planner specs against an old spec |
| ~~P2~~ NOT BUILT | 39 | Supervisor: a short comment per command line (the model's text between calls, streamed) | the window shows commands only — **2026-12-15:** the tool protocol has the model write no text between calls: nothing to show without changing the protocol |
| ~~P3~~ NOT BUILT | 40 | Wiki staleness by content hash, so Wiki could use a workspace | today: file mtime, so Wiki works in the project folder — **2026-12-15:** no need while Wiki works in the project folder |
| ~~P2~~ DONE | 18 | Parallel workspaces fight over fixed test ports | not seen in runb01 (parts ran one by one), but #31 makes parts run side by side: do it with #31 |
| ~~P2~~ DONE | 32 | A cut-off Coder's debug output reaches the project (its WIP commit) | cost a fix call in runb01; a real leftover when nobody cleans it — **2026-12-15:** Coder prompt: debug output out before each commit (with #44) |
| ~~P2~~ DONE | 33 | Lead's brief contains its own deliberation ("Actually… Better solution…") | noise in a 10,000-char brief to a small model — **2026-12-15:** Lead prompt: a brief states decisions only |
| ~~P2~~ PROMPT DONE | 4, 11, 21 | Tests bent to the code; big deletions in tests | not seen in runb01; best caught by Layer 1 checks — **2026-12-15:** Coder / Coder Solo: no expected value changed to fit the code, said when changed; Layer 1 not built |
| ~~P2~~ PROMPT DONE | 3, 26 | Timing "fixes" (sleeps, retries) with no failure | not seen in runb01 (the #30 retry line helps); Layer 1 can flag new sleeps — **2026-12-15:** Coder / Coder Solo: a timing change only for a failing run it fixes |
| ~~P2~~ DONE | 24 | Reports overstate what happened | runb01: "seven suites, 376 assertions" with six in `master`; the #6 note fix covers that case; Layer 2 for the rest — **2026-12-15:** with #55 |
| ~~P2~~ NOT BUILT | 29 | Tester re-checks everything every time | rounds on every check; with Closer each check also settles a branch — **2026-12-15:** would need the app to diff checks per agent: situational |
| ~~P3~~ DONE | 34 | Lead ended on the repeat limit — cause found in runb02: identical `source_test {}` after each part; a member's answer now resets the count (2026-12-15) | it stopped runb02's Lead at round 20 of 80 with a part unbuilt |
| ~~P3~~ NOT BUILT | 35 | Planner reads the other agents' prompt files | 4 rounds in an empty project — **2026-12-15:** #53 removes the common path (the wiki); the Supervisor reads `.lumispec` on purpose, so no read block |
| ~~P3~~ NOT BUILT | 16 | A missing agent name costs a round | one round per run at most — **2026-12-15:** one round at most |
| ~~P3~~ NOT BUILT | 10 | Lead calls Coders for read-only checks | not seen since Coders and Lead run commands themselves — **2026-12-15:** not seen since Lead runs tests itself |
| ~~P3~~ NOT BUILT | 8 | Tester sends hand-escaped HTTP | not seen in runb01 (plain TCP protocol) — **2026-12-15:** not seen |
| ~~P3~~ NOT BUILT | 25 | Temporary build-file edits to get around a missing tool | mostly gone since Coder has the run tool — **2026-12-15:** the cause is gone (Coder has the run tool) |
| ~~P3~~ NOT BUILT | 27 | A "background command" option in the run tool | the hang itself is fixed (`kill %1` refused) — **2026-12-15:** the hang is fixed; no new run option |
| ~~P3~~ NO CHANGE | 36 | Tester edits the build file despite its prompt | harmless now: its branch is settled by Closer, which may bring the edit in — **2026-12-15:** Closer settles it |

**Done today (2026-12-14):** #1, #2, #5, #6 (+ Closer), #7 (+ job kills), #9, #12, #13, #14, #15, #17, #18, #19,
#22, #23, #28 parts 1–2, #30, #31, #27's cause; the Supervisor window; the Wiki agent (after Closer); an After held back by a plugin that is off is skipped, not blocking; plugin dots and skipped steps in the panel; Agents only slider; no-workspace runs said in the editor and result; #20 run timeline, #37 wiki line in agents' prompts, #38 Closer's as-built doc. **No new file:** this list replaces the "Order" below and
"What to do first" under Conclusions, which describe the abc1 plan.

## Built 2026-12-15: the rest of the list, by three rules

The user's rules for this round: **keep the concept; no situational patches for a small gain or one
run's symptom; the app supports agents in general, not coding agents** — so nothing coding-specific
in the app's code, **no change to the chat loop**, and in the agent-calling code only what is general
and necessary. What a stopped turn needs is to **repeat the call**, not machinery to survive it.

How that sorted the list:
- **Templates (prompt text, the place for coding practice):** #54, #55, #43, #44 + #32, #45, #42,
  #46, #56, #33, #3/#26, #4/#11 (the prompt half), #51. The history entries (`PREV_1215_*`) were
  checked byte-for-byte against the shipped prompts, and the older derived entries now start from
  them instead of the live templates, so a later edit cannot change them.
- **Agent code, general:** #47 — the After agent is told the fact (the agent before it stopped early);
  it is not skipped and nothing about Tester or Closer is coded. #53 — one skip list for both wiki
  listings (a consistency bug).
- **A new template:** #57 Explainer, for questions.
- **Not built:** the #48 batch tool, #49, #29, #39 (the tool protocol has no text between calls), #58 (a new concept,
  for its own decision), the Layer 1 checks, and the P3 one-offs (#16, #10, #8, #25, #27, #35, #36,
  #40, #52).
- **Still open, P1:** the Supervisor's read-only run tool — security-sensitive, with open questions
  for the user (may it read the project's source; is the refused list fixed or editable).

## 41. A turn survives a page reload (P1, 2026-12-15) — DONE

**Built (2026-12-15, at the user's request after first being set aside):** as outlined below.
`services/liveTurns.js` holds each chat turn: its events (deltas merged, progress text capped at
4 MB), the approvals waiting, the pages watching. `routes/conversations.js`: the request's `close`
only detaches; `POST /:id/stop` aborts the turn and runs `cancelConfirmation` (approvals, agent
runs); `GET /:id/stream` replays and goes live; `GET /:id` and the list carry `running`; a second
`POST /messages` while one runs is 409; deleting the conversation stops its turn. Page (`app.js`):
Stop posts the route; on load and on switching, a running turn is reattached through the same
stream reader (`reattachTurn`), agent blocks redrawn (`AgentRuns.redraw`); the sidebar dot shows
running turns no page watches. The task pipeline (`taskProcessor.js`) the same way, the same day
(turn kind `tasks`; its review between tasks is replayed while it waits, like an approval; Stop also
releases it; `sendTasks(…, { reattach })` on the page, picked by `runningKind`). Not changed: a server
restart still ends turns. Tests: `test/liveTurns.test.js` (the real routes with a fake llama-server:
reload mid-turn and Stop for the chat; reload during a review and Stop during a review for the
pipeline).

**Seen:** during the runb02 build (Planner → Lead → Tester → Closer → Wiki, an hour or more) the
user asked why the chat showed no report yet. It comes only when the chain ends — and the chain
lives only as long as the page's connection: `routes/conversations.js` aborts the turn on
`res.on('close')`, and the page has no way to reattach. A reload, a closed tab, a laptop lid or a
browser crash ends every agent in the turn; the work done so far stays in the project, but the
chain stops halfway and the chat never gets its answer.

**Fix, in outline (to design before building):**
- The turn's work is no longer tied to the request: closing the page does not abort it. Today
  **Stop** works the same way a reload does — the page aborts its fetch (`liveStreams…controller.abort()`
  in `app.js`) and the server sees the connection close — so Stop needs a route of its own
  (`POST /api/conversations/:id/stop`) that ends the turn on purpose.
- The server keeps each running turn's events in a buffer; a new `GET` lets a page subscribe to a
  running turn (the events so far, then live). On load and on switching conversations, the page
  asks whether the conversation has a turn running and, if so, attaches to it: the live block, the
  agents' progress and the reply as it comes.
- Approvals asked while no page is attached wait (or time out) as they do now; a reattached page
  shows the one pending.
- Applies to the chat loop in `conversations.js`, which agent work must not change — so this is a
  chat-loop change of its own, reviewed as one, with the agents only benefiting from it.
- A server restart (an edit with `--watch`) still ends turns: out of scope.

## 42. Lead keeps a progress file (P1, 2026-12-15)

**Seen:** asked "if I stop the runb02 build now, how do I continue?", the answer was: what came into
master stays (spec, Part 1), the part a Coder is on is dropped (a stopped run brings nothing in), and
Lead's plan is lost — it lives only in Lead's conversation. A new Lead must re-derive the parts from
the spec and the code, and may redo a part or miss one.

**Fix, in outline (Lead's prompt; little or no code):**
- Before it hands out the first part, Lead writes `plans/<name>.progress.md` next to the spec (or
  `plans/progress.md` with no spec): one line per part — its name, the files it owns, its state
  (`todo` / `doing` / `done <commit>` / `failed: <why>`) — and commits it.
- After each Coder answers, Lead updates the part's line (the commit the timeline shows as brought
  in) and commits; at the end, the suite's result line.
- A Lead that starts on a spec with a progress file reads it first, checks each `done` part against
  the code (the commit exists, the files are there), and hands out only what is not done. "Continue
  the build" then needs no description of what exists.
- Closer may delete or keep the file on DONE (to decide: it is a record of how the build went; the
  as-built doc of #38 is the record of what was built).
- Lead has no source_write today (tools: source_read, source_test + team): it needs it, limited to
  `plans/` by its prompt, or the app writes the file from the run records (`agentRuns` already
  knows each Coder's part brief and what it brought in) — the second needs no new Lead tool and
  cannot be forgotten. Decide when building.
- Pairs with #41: #41 keeps a turn alive through a reload; #42 lets a new turn resume when it was
  stopped anyway.

## runb02 (2026-12-15): what the kvstore build showed — #43–#52

One chat turn, 01:16–02:58 UTC, 16 agent runs: Planner → Lead (Parts 1–4 by Coders, one at a time) →
Tester → Closer → Wiki; then the chat itself called Coder Solo for Part 5 and again for a startup fix,
each with Tester → Closer → Wiki; stopped by the user during the third Tester. Result: all five parts
in master, unit tests green, the server starts and crashes (SIGSEGV) on its first request — a likely
cause named by the fix Coder (`t->request_id` never set before `queue_push`).

- **Repeat guard (#34, fixed 2026-12-15):** Lead's fifth `source_test {}` hit the run-wide limit of 3
  identical calls; a member's answer now resets the count.
- **Run records dropped every result of a long run** (fixed 2026-12-15, `briefOf`): the timeline
  then showed a passing test as failed and lost commits.
- **#43 tests that pass by returning:** `if (!is_server_alive()) { …; return; }` — the harness counts
  a test with no failed assertion as PASS. Prompt line for Tester and Coder; a Layer 1 check can flag
  a bare `return` after a reachability check in new test code.
- **#44 commit points:** see the table. The end-of-run commit (`COMMIT_BEFORE_END`) saved three runs.
- **#45 the build file:** the briefs' "a part must not create files another part owns" was read as
  "do not touch the Makefile"; parts hacked around it.
- **#46 Closer:** its NOT DONE path is the first rule but not the first thing it does.
- **#47 After stages on incomplete work**, **#48 one part at a time**, **#49 small reads**, ~~**#50 no
  cap on the chat's agent calls** —~~ (it exists: #28, 1 + 2 rounds — what runb02 used) — see the table.
- **Went well:** Tester's diagnosis of the startup bug was exact; the chat's fix brief was precise;
  the guards worked (background job without PID refused, `pkill -f` refused with the fix it should use,
  `reset --hard` refused → a revert commit); Closer wrote the spec status line once; Wiki indexed the
  docs and the agents now get the wiki section (#37).
- **To continue:** a new turn — "Lead: fix the crash on the first request…; merge Tester's branch
  first and make its tests fail instead of returning when the server is unreachable."

## runb02 lessons (2026-12-15): the process, not the code — #54–#58

Three turns on runb02 (the build; the startup fix; the crash fix) and one question. The agents did
their parts; **nobody owned the result**. The user held it together: their message named the branch
to merge and the test rule, and their question found the concurrency gap. Most serious first:

1. **No check against the request (#54).** "All tests pass" was read as "done". Tests covered what
   was easy (one client at a time); the requirement the user stressed most — parallel access to one
   port — had no test, and Closer's as-built doc said "Differences from the spec: None".
2. **Reports overstate (#55, #24).** Lead's "36/36 pass" (no acceptance tests existed) and "nothing
   to merge"; Tester's early-return passes (#43); Coders' "everything done" after debug-only runs.
   The chat caught Lead's contradiction once — luck, not a check.
3. **Literal reading, silent skips (#55).** "Merge branch X" → "already an ancestor" → the next step
   (fix its tests) dropped without a word, because the files had been reverted out of master.
4. **Lead's coordination.** Parts one at a time (#48); Coders used for read-only checks — Lead has
   no command tool (#10); debugging handed out open-ended (#56).
5. **Rounds wasted (#44, #49).** Slice-by-slice reads and re-reads; `cmd` for `command` four times;
   long rewrites uncommitted — the end-of-run commit saved three runs.
6. **The chain ignores the state of the work (#47).** Tester and Closer ran after "NOT COMPLETE"; a
   Closer merged a failing branch and reverted it, and that revert misled Lead a turn later.
7. **Shared files (#45).** Ownership rules read as "do not touch the Makefile": tests `#include`d
   `.c` files, and `test` did not build the server first (Closer fixed it once honest tests failed).
8. **Routing and the wiki (#57, #58, #53).** Agents only picks an agent by a word in the request and
   has no agent for questions; the wiki indexes markdown only, agents' prompts included.
9. **Observability.** The timeline lost long runs' results (fixed 2026-12-15, `briefOf`) and read a
   passing test as failed. (Also: the follow-up limit #28 was wrongly called missing — #50 withdrawn.)

**Worked:** the guards (`pkill`, `kill %1`, `reset --hard` refused with the right alternative); the
end-of-run commit; the repeat-guard fix (Lead 56 rounds, not cut off); honest tests (#43) caught a
real Makefile bug at once; Closer's second pass read Tester first, merged only the right branch,
wrote the as-built doc and marked the spec (#38, #46); the chat's final reply named Lead's wrong
claims, and its answer to the question found a real spec gap.

**Highest value next: #54.** It alone would have caught the missing concurrency, the early-return
passes and Lead's "all tests pass".

## 53. The wiki indexes the agents' prompt files (P2, 2026-12-15)

**Seen:** runb02's `wiki/` after two Wiki runs: `wiki/.lumispec/agents/{closer,coder,coder-solo,lead,
planner,tester,wiki}.md` and `wiki/plans/kvstore-server.md` — 7 of 8 entries are agent definitions.
Since #37 every agent is told to grep `wiki/` before it works on an area, so it finds the other
agents' prompts (Tester read `wiki/.lumispec/agents/tester.md` in its first rounds). Noise in every
search, and the same habit as #35 (agents reading each other's prompt files) made easier.

**Cause:** `listMarkdownFiles()` in `plugin-wiki.js` uses `git ls-files "*.md"` in a git repository —
and project agents are committed by design (`.lumispec/agents/`, project-agents decision). `IGNORE_DIRS`
(`node_modules`, `.git`, `data`, `logs`, `dist`, `build`, …) is applied only on the `find` fallback.

**Fix (small, one file and a test):** add `.lumispec` to `IGNORE_DIRS` and filter the git listing
through the same list, so both paths skip the same folders. The next `wiki_scan` reports the agent
entries as gone (their source no longer listed) and `wiki_index` removes them. Not while a run is
going: a source edit restarts the dev server.

## Order (abc1 plan, 2026-12-13 — superseded by the list above)

1. Items 1 and 2: prompt-only changes in `src/services/builtinAgents.js`
2. Items 5 and 7: small code changes, each with a test
3. Items 3, 4, 6, 8, 9

Work on a branch in a separate worktree (`git worktree add ../lumispec-agents-fixes -b agents-fixes dev4`,
then symlink `node_modules` and `.env`): an edit in the main repo restarts the dev server and ends
running turns. In a worktree, two tests fail that pass in the main repo (a mail scan test and
"resolveProvider: off, auto…"). Run `npm test` after each change; update
`test/builtinAgents.test.js`, `test/systemPromptSnapshot.test.js` where prompts change, and the
docs (`docs/AGENTS.md`, `docs/dev/PLUGINS.md`, `releases/2.0.0.md`).

Existing projects keep their own copy of each agent (`<project>/.lumispec/agents/*.md`): a template
change reaches them only when the agent is set up again from the template.

---

## 1. "Done" was measured against the task, not the spec — DONE 2026-12-14

**Seen:** Lead and Tester both checked the five defects the chat passed on. Nobody went back to the
plan's "Acceptance criteria", so its integration tests for a value over the cap (507), `GET /health`
and `GET /stats` were never written. Lead answered "YES — builds, all tests pass", and Tester agreed.

**Change:**
- Lead: before answering, list every acceptance criterion in the plan and the test that covers it;
  a criterion with no test is not done.
- Tester: always check the plan's acceptance criteria as well as the task it was given, and report
  each one as covered / not covered / failing.

**Done (2026-12-14, prompts):** as written. Lead goes through the acceptance criteria (the request's
when there is no spec) before answering and returns a line per criterion; Tester's check includes
the spec's criteria and its answer reports each as pass / fail / not covered.

## 2. A stub passed every test — DONE 2026-12-14

**Seen:** `persist_on_change` in `src/persist.c` threw its arguments away (`(void)key; (void)val; …`)
and only flushed the file, so nothing was ever written to the WAL. It went unnoticed through the
first Lead run, Tester's first check, and most of the second Lead run. Lead #2 finally found it by
reading the code.

**Change:**
- Coder: no stubs. If a function is left unfinished, say so in the answer, by name.
- Tester: search the source for no-op bodies (`(void)` on every parameter), `TODO`, `stub`,
  `not implemented`, and report each one.

**Done (2026-12-14, prompts), with one change:** the search went to **Lead**, not Tester — Tester is
told not to read the source of the change. Lead greps the changed files for
`TODO|FIXME|stub|not implemented|\(void\)` before answering. Coder and Coder Solo: "No stubs: … a
function you cannot finish fails loudly and is named in your answer". The reliable check is a
Supervisor Layer 1 rule.

## 3. 80 rounds of timing changes

**Seen:** the defect 5 Coder got a *wrong answer* from the restart test ("GET /persistkey after
restart did not return persisted value") and spent its whole 80 rounds on sleeps, retries, a longer
`stop_server` timeout, and `SO_REUSEPORT`. None of it could help: the test reached the read and got
the wrong value.

**Change:**
- Coder: if a test still fails the same way after a timing change, the cause is not timing; read
  the code path the test checks.
- Optional: a soft warning after 3 commits that only change sleeps/retries/timeouts
  (e.g. three "Increase … retries" commits in a row).

## 4. A test's expected value was weakened

**Seen:** the CRC32 test's known value (crc32("hello") = 0x3610A686) was replaced with "non-zero"
and "deterministic" checks (ce6edd5, 949ac6e) because the code gave 16712822. The code is
non-standard and the test no longer catches it.

**Change:**
- Coder: never change a test's expected value without saying so in the answer and why.
- Optional: when a workspace closes, flag changed assertion lines in test files in the result, so
  Lead sees them.

## 5. Compiled files committed — DONE 2026-12-14

**Seen:** "Work of X" commits run `git add -A`, so test binaries went into git: `test_acc`,
`test_acc_noint`, `test_acc_unit`, `test_acc_unit_only`, `test_acceptance`, `test_acceptance_fixes`,
`test_queue_run`, `test_store_run`. There was no `.gitignore` for build output.

**Change:**
- `src/workspaces/index.js` (`closeWorkspace`): when committing leftovers, leave out untracked
  executables (ELF / Mach-O / PE header, or the executable bit with no text) and list them in the
  result. Add a test in `test/workspaces.test.js`.
- Lead: whoever owns the build file also writes `.gitignore` for its build output.

**Done (2026-12-14, `services/compiledFiles.js`):** not at the leftovers commit (that misses the
agents' own `git add -A`, where most abc1 binaries came from) but at the one choke point, just before
the merge in `closeWorkspace`: files the branch *adds* whose first bytes are ELF / Mach-O / PE / a
static library are taken out in one commit and named in the result. Tracked binaries, images,
fixtures and scripts are left. Lead's prompt: the build file's owner also writes a `.gitignore` for
its build output (step 2).

## 6. Tester's files merge into the project — DONE 2026-12-14

**Seen:** Tester wrote `acceptance_kvstore.c` in the first pass and `tests/test_acceptance_fixes.c`
plus four binaries in the second, and all of it merged into `master` as "Work of Tester". Tester's
acceptance file couldn't even run its own server tests.

**Seen again (follow-up rounds):** every Tester run added a test file that `make test` does not
run — `test_slash_keys_acceptance.c`, the R6 file, `test_crc32_acceptance.c`,
`test_repo_cleanup_acceptance.c`, `test_acceptance_verification.c`, `test_acceptance_final.c` —
and the next Lead run spent a call wiring it in or deleting it. A loop: each Tester adds an orphan,
each Lead removes it. The last one (`test_acceptance_final.c`) checks that the previous orphan was
deleted.

**Change:** bring in only Tester's files under the project's test folder (or nothing, and Tester
names in its report what it would add). Tester's job is to report, not to change the project.

**Done (2026-12-14): nothing is brought in.** New agent field **Report only** (`reportOnly`), on in
the Tester template: its workspace is never merged; its commits are kept on a branch
`report/tester-<time>`, named in the result, and only the newest 3 per agent are kept (older ones
deleted). Tester's prompt says its folder is a copy, never to touch the build file (#15), and to list
the tests worth keeping. Bringing in only the test folder was rejected: most abc1 orphans were in
`tests/` and simply not run by `make test`. Also closes #15 and Tester's share of #5. Existing projects:
**Reset to template** on Tester.

**Seen in the runb01 run (2026-12-14):** the result's note said the files were on a branch, but
ended "to keep a test, have a Coder merge that branch or copy the file". The chat read that as a task:
it spent its last follow-up round briefing Lead with "the file `tests/acceptance_persist_recovery.c`
exists in the project" (Lead checked and refused), and its reply counted the branch's 70 assertions
in "all seven suites pass". Tester's own answer line ("each test worth keeping in the project")
pushed the same way.

**Fixed (2026-12-14):** the note now starts "NOT in the project", says its tests are not part of the
project or its test count, and that bringing them in is the user's decision: name the branch and
ask, never send an agent to merge, copy or wire them in. Tester's answer line: "each test you suggest
adding to the project … They are not in the project: they stay on a branch until the user brings
them in" (`PREV10_TESTER_PROMPT`). Not done: a "Bring in" button for the report branch in the agent
bubble.

**Closer (2026-12-14):** a new template that runs after Tester (Replace on) and ends every check with
DONE or NOT DONE. DONE: it brings in only the Tester tests that add to the project's own (in runb01,
four of five tests on the last branch repeated `test_persist_regression.c` and the restart tests in
`acceptance_kvstore.c`), and the app deletes Tester's report branches — the project ends with only
its main branch. NOT DONE: nothing comes in, the branch with the failing tests stays, and the fix's
Coder merges it first, so the tests come in with their fix and the main branch never holds a failing
test. Also found: the "not in the project" note never reached the chat in a Lead → Tester chain (a
non-replacing After result carried only the answer); it does now.

## 7. Broad kill commands — DONE 2026-12-14

**Seen:** Tester and Coders ran `pkill -f test`, `pkill -9 -f test`, `kill $(pgrep -f test)`
several times. A pattern that broad matches any process with "test" in its command line, which
could include the dev server, llama-server or the user's own programs. They survived by luck.

**Change:** in the agents' command check (next to `agentGitProblem`), refuse `pkill`, `killall`
and `kill $(pgrep -f …)` unless the pattern names the project's own binary or a path inside the
workspace. Explain the refusal in the result, so the agent can use the PID it started. Add tests.

**Done (2026-12-14, `agentKillProblem()` in `plugin-source.js`):** `agent_source_run` refuses
`killall`, `pkill`, `kill $(pgrep|pidof|ps|lsof|fuser …)`, `xargs kill`, `fuser -k`, `kill -1`, also
inside quotes (`os.system("pkill …")`); allows kills by PID and `pkill -f` on an absolute path inside
its own folder; ignores the words in a grep/sed/git/echo segment. The refusal says how to stop what
it started (`& PID=$!` … `kill $PID`) and its own leftovers (by `/proc/$p/cwd`). Replayed on the 73
kill/pgrep commands in the abc1 tools log: 60 refused. Not covered: kills inside a program or test the
agent runs — abc1's own `tests/test_integration.c` ran `pkill -9 -f kvstore` (see "Found later").

**Also (2026-12-14, runb01):** `kill %1` after starting a server with `&` is refused too, with the PID
way. In `/bin/sh` (dash here) it stops nothing, and the `wait` after it hangs to the 120 s limit: 7 of
the 15 timed-out agent commands in the logs. Running commands in bash instead was rejected: the app
picks no shell anywhere and should not tie itself to one.

## 8. Tester chased a false 400

**Seen:** Tester's hand-written HTTP requests (`\r\n` inside a JSON string inside a shell command)
got `400 Bad Request`, and it spent rounds on it. With `curl`, the server answers correctly.

**Change:** Tester: send HTTP with `curl` (or `printf '…' | nc`), not hand-escaped strings in a
command.

## 9. Gaps in the spec — DONE 2026-12-14

**Seen:** the plan says only `/{key}`. The server keeps the path up to the first `/` as the key, so
`PUT /a/x` and `PUT /a/y` both write key `a` and the second silently replaces the first. Nobody
noticed, because nothing said what a key may contain.

**Change:** Planner: for each input, state its limits (allowed characters, length, empty, separators)
and what happens outside them.

**Done (2026-12-14):** Planner's prompt (How to work): "For every input the program takes — a key, a
name, a path, a value, an option — one requirement states its limits: the characters it may hold, its
maximum length, whether it may be empty, and the separators it may contain (/, spaces, newlines,
tabs); and what the program does with an input outside them … An input without limits is where data
is silently cut or overwritten." (`PREV6_PLANNER_PROMPT`; the #18 port line moved to How to work with it.)

---

## Also: what abc1 still needs

Paste in the chat (Agents only hands it to Lead):

> The kvstore server works, but it is not finished against plans/kvstore-server.md. Fix these, one
> Coder per item, in order, and run `make test` with tcc and with gcc after each:
> 1. **Keys with a `/` are cut at the first `/`:** PUT /a/x and PUT /a/y both write key "a" and the
>    second overwrites the first. The key is the whole path after the leading `/`. Add transport and
>    integration tests for it.
> 2. **Missing acceptance tests** (spec "Acceptance criteria"): an integration test for a value over
>    the memory cap → 507, `GET /health` → 200 "ok\n", `GET /stats` → correct counts. Start the
>    server with a small `--mem-mb` for the 507 test.
> 3. **The CRC32 test must check the known value:** crc32("hello") = 0x3610A686. If the code gives a
>    different value, fix the code, not the test.
> 4. **Remove `SO_REUSEPORT`** from the listen socket (keep `SO_REUSEADDR`), and take out the sleeps
>    and retries added to tests/test_integration.c if the tests pass without them.
> 5. **Remove the compiled files from git** (test_acc*, test_acceptance*, test_*_run, and any other
>    binary) and add a `.gitignore` for build output.
>
> Before answering, go through every item in the spec's acceptance criteria and say for each one
> which test covers it.

Found later (item 2's run, 2026-12-13 23:00–23:10), not yet on the chat's list:
- `/health` sends `Content-Length: 4` but writes 3 bytes (`ok\n`) — a strict client waits for the
  missing byte or reports a truncated reply. The new test checks only the body. Check headers too.
- The server reads at most 65,535 bytes per request, so no value can exceed ~64 KB. The spec sets
  no limit: decide one, document it, and answer 413 above it instead of a cut-off request.
- `tests/test_integration.c:85` runs `pkill -9 -f 'kvstore'`, as do `tests/test_acceptance_fixes.c`
  and `tests/acceptance_kvstore.c`: it kills any kvstore on the machine, including a server another
  worktree is testing at the same time. Tests should stop only the PID they started.
- Orphan acceptance files (`acceptance_kvstore.c`, `test_acceptance_fixes.c`,
  `test_slash_keys_acceptance.c`, the R6 one) are not run by `make test`: wire them in or delete them.
- The `.gitignore` lists each program by name: use a pattern (`test_*` plus `!tests/` sources)
  so a new test program is ignored too.
- Changing the CRC (item 3) means WAL/snapshot files written before it no longer validate: replay
  of an old `data/` folder loads nothing. Say so in the README, or keep a version byte in the log.
- `c2f55c3` lengthened sleeps and retries in tests/test_integration.c with no failing run
  (0/20 back-to-back). Revert it, or keep it only if a failure is reproduced; the likely real cause
  of any flakiness is the fixed ports and `pkill` (#7, #18).
- The rest of the acceptance criteria were never checked: two concurrent clients (R5), `--port`
  in use and invalid option → exit 1 (R8), CRC mismatch rejection and torn-record tests (R4),
  `CC=clang` builds (R9), README documenting every option and endpoint (R10).

## 10. Lead spends team calls on read-only checks

**Seen:** in item 1's run, Lead used 3 of its 4 calls on Coders that only ran `make CC=gcc test`
(one brief even named the wrong tool, `source_git`). gcc had already passed before the first of them.

**Change:** Lead: run builds and tests yourself (with `source_test` / the run tool); call a Coder
only to change files. The chat's item 2 brief ("run `make test` and `make CC=gcc test` yourself")
fixed it for that run: Lead used 1 call.

## 11. Tester changes its own failing assertions

**Seen:** Tester's acceptance test failed, and it changed its own key-length assertions
("test bugs, not program bugs"). Fair when the assertion was wrong, but it is the same move as
weakening the CRC32 test, and nobody checks which one it was.

**Change:** Tester: when an assertion of yours fails, say so in the report with the expected and
actual values, and why you think the assertion was wrong, before changing it.

---

In `~/abc1`, Lead still has 12 team calls and its old prompt: set "Team calls per run" in Lead's
card (or set Lead up again from the template) and commit before the run.

Not verified: Tester says the "persist: corrupt/truncated record in WAL" messages are expected after
a killed server (torn-record detection).

## 12. Coder cannot run a shell command; Lead does not know it — DONE 2026-12-14

**Seen:** in the final verification round, Lead asked two Coders to run `make CC=gcc test`,
`which gcc`, `ls -la`. The Coder answered that it has `source_git` (git subcommands only) and
`source_test` (the project's `make test`, no variables, no other target), so it could not. Tester
has `agent_source_run` and could. Earlier "gcc passes" reports came from Tester or from a `make`
target, which is why the chat saw contradictory claims. One Lead brief even told a Coder to "use the
source_git tool to run `make clean && make test-gcc`".

**Change (pick one or both):**
- Give Coder the same run tool as Tester (same guards: cwd = its worktree, command check).
- Tell Lead what each team member can do: the team list in Lead's prompt names each agent's tools,
  so Lead sends a verification to the agent that can run it — or runs it itself (see #10).
- Optional: let `source_test` take a named variant from the project's config (e.g. `test-gcc`),
  so compiler checks do not need a shell at all.

**Done (2026-12-14):** Coder has `agent_source_run` (same guards as Tester's). Its prompt keeps "Do
not try the program by hand" (the mdcheck run 26 reason the tool was taken away) and says the tool
is for what tests cannot do and for a command the brief names (another compiler, a check). Old
template kept as `PREV8_CODER_PROMPT`. Existing projects get it with **Reset to template** on Coder
(`~/abc1` included). Not done: a capability line per agent in Lead's team list, `source_test` variants.

## 13. Everyone re-runs the same tests until the repeat limit — DONE 2026-12-14

**Seen:** Lead #2, item 4's Lead and Coder, item 5's Lead and Coder, and the final Lead all ended
at the repeat limit on `source_test {}` — the same full suite, with nothing changed since the last
run, "to be sure". The limit works, but each time it costs rounds and ends the run with a forced
answer instead of a written one.

**Change:** when nothing in the workspace changed since the last `source_test`, return the last
result with "unchanged since <time>, not run again" instead of running it, and do not count it
toward the repeat limit. Prompt (Lead, Coder): one passing run after the last change is enough.

**Done (2026-12-14, `services/testRerun.js`):** in an agent run, `source_test` fingerprints the folder
(git HEAD + changed and new files with size and mtime, taken right after a run) and answers an
identical call on an unchanged folder with the last result, `unchanged: true` and a note saying "not
run again … one passing run after your last change is enough"; `"again": true` runs it anyway. Shell
edits count as changes. Lead, Coder and Coder Solo prompts say it too. One deviation: the cached
answer **still counts** toward the repeat limit — a model that calls it again after that note is
looping, and the limit is what ends a loop; what it no longer costs is the test time.

## 14. Lead's brief drops the chat's constraint — DONE 2026-12-14

**Seen:** for the CRC32 item the chat wrote "If the code produces a different value than
0x3610A686, FIX THE CRC32 code". Lead's first brief said the implementation "is the textbook
correct implementation" and asked for a test change only — so the Coder set the test to the code's
output (f8815a5, 916949d). Lead caught it and fixed it on its second call.

**Change:** Lead: copy the request's constraints ("do not…", "if X then fix Y, not Z") into the
brief word for word, under a "Rules from the request" heading. The Supervisor's brief-vs-request
check (Layer 2) covers it too.

**Done (2026-12-14, Lead's prompt):** as written, plus "never overrule one with your own judgment: if
you think a rule is wrong, follow it and say why in your answer" — the CRC32 case was Lead deciding
the code was right.

## 15. Tester changes the build file — DONE 2026-12-14 (with #6)

**Seen:** Tester added its port-conflict test to the `Makefile` (ef36f51). The test is good, but
the Makefile is the shared file that caused the first run's merge conflicts, and Tester is not its
owner. Extends #6.

**Change:** Tester proposes Makefile/build changes in its report; Lead decides and has the owner do it.

## 16. A missing agent name costs a round

**Seen:** Lead called `agent` without `name` (item 5). The error was clear and Lead retried, but
Lead's team has one member (Coder).

**Change (small):** when the caller's team has exactly one agent, use it and say so in the result.

## 17. Projects keep stale copies of the agents, silently — DONE 2026-12-14

**Seen:** `~/abc1/.lumispec/agents/lead.md` still has `teamCalls: 12` and the old prompt after the
template got 30 calls and the one-owner rule. Nothing tells the user the project's copy is behind.

**Change:** the Agents panel compares each project agent with its built-in template (by a template
version or hash stored in the file) and shows "template updated" with a diff and an "update from
template" button that keeps the user's own edits where possible.


**Done (2026-12-14):** the panel marks a template-made agent that is behind its template ("template
updated — open to update"); the editor names the fields that are behind (only ones the user never
changed, from the template history records) and templates it now names that the project lacks, and
**Update from template** brings them in while keeping the user's own changes. Nothing is committed:
the notice says to commit `.lumispec/agents`.
## 18. Parallel workspaces fight over fixed ports — DONE 2026-12-14

**Seen:** the integration tests use fixed ports (18080, 18081, 18082, 19876). A Coder's and
Tester's worktrees can test at the same time, and stale servers on those ports made tests fail
or hang — which is how the agents learned to `pkill -9 -f kvstore` before every run (#7).

**Change:** give each workspace's commands its own environment, e.g. `LUMISPEC_PORT_BASE` (a free
range per workspace) and `LUMISPEC_WORKSPACE`, and tell Coder/Tester to use them for any server a
test starts. Planner: specs for servers say tests take the port from the environment or use port 0.

**Done (2026-12-14, with #31):** a block of 100 ports per agent run, from 20000, in its commands'
environment (`LUMISPEC_PORT_BASE`, `LUMISPEC_PORT_COUNT`; `services/shellRun.js`), freed when the run
ends. The prompts above use it; outside an agent run the variables are unset and tests use a default.

## 19. Stop a workspace's leftover processes when it closes — DONE 2026-12-14

**Seen:** kvstore servers started by agents kept running after their runs ended (one on 19899 for
the whole evening). Layer 1 of the Supervisor would detect them; Lumispec can also act.

**Change:** when a workspace closes, stop processes whose working directory or executable is inside
that worktree (they can only be the agent's own), and list them in the result. Never by name pattern.

**Done (2026-12-14, `services/leftovers.js`):** two ways, neither by name. (1) Every command an agent
run starts (`agent_source_run`, `source_test`) has its process group remembered; when the run ends,
the groups still alive are stopped (SIGTERM, then SIGKILL) — runs with or without a workspace, so
Lead's runs in the project folder too. (2) With a workspace, whatever still runs from it (cwd or
program inside; what left its group with setsid/nohup) is stopped before it closes — never the
project folder. Named in the result (`stoppedLeftovers`) and the run record. A server lives across
one run's commands, never past the run.

## 20. A run timeline, for people and for the Supervisor

**Seen:** following a run meant joining three logs by hand (routes, tools, agent-runs), in UTC,
with ad-hoc scripts: who called whom with which brief, each test result, each commit, how each
agent ended. The Agents panel shows little of it.

**Change:** one service that builds a run's timeline from the logs and the worktrees (calls with
briefs, test results per suite, commits, merges, endings, local time), shown in the Agents panel
and used as the Supervisor's digest (Layer 2 input).

## 21. Big deletions in tests pass unnoticed

**Seen:** item 5's Coder deleted 2,282 lines of test files in one commit. It was what the chat
asked, and it moved the useful CRC values first — but nothing would have flagged it if it had not.

**Change:** add to Layer 1: a commit that deletes more than N lines under the test folder, or
deletes a test file, is noted to Lead with the list.

## 22. The page forgot a conversation's session color — DONE (ee50987)

**Seen:** after the run, the kvstore conversation could not be continued ("Select or create a
session to start…"): the input unlocks only when the browser's `localStorage.sessionColors` knows
the conversation's color, and it did not, though the server had it (`session: "lavender"`).

**Done (uncommitted in dev4):** `src/public/js/app.js` falls back to the server's `conv.session` and
remembers it (`sessionColorOf`). Commit it with this doc.

## 23. Long command output loses its end — DONE (already in place) 2026-12-14

**Seen:** Tester ran `make CC=gcc test` 10 times in one command. The command exited 0, but the
output it got back showed only the first run's results — command output is capped (~8K chars) and
what came back was the start, so the per-run lines the chat asked for were cut. Tester had to run
the whole 10-run loop again with less output.

**Change:** when output is capped, keep the head and the tail (e.g. first 3K + last 5K, with
"[… N chars cut …]" between) — the end of a build or test run is where the summary is. Prompt
(Tester, Coder): for repeated runs, print one summary line per run.

**Rechecked (2026-12-14): the observation was wrong; the change was already there.** `clipOutput()`
(`src/services/toolResultLimits.js`, `ef8f0b6`, 2026-12-12 — before the run) keeps the start, the
lines that look like failures, and the end, with a marker. The tools log for that command
(`tools_2026-12-14.log`, 08:00 UTC; `make clean && make CC=gcc test` × 10, 47,461 chars) shows the
model got `=== RUN 1 ===`, the marker "1015 of 1201 lines … left out here; 8 lines … look like
failures", then `=== RUN 10 ===` through `All test suites passed. EXIT_CODE=0`. Lost were runs 2–9,
which no 8K cap can keep; Tester then re-ran with one line per run on its own. Not done, optional:
the "one summary line per run" hint in the Tester / Coder prompts.

## 24. Reports overstate or reframe what happened

**Seen:** Lead's final adjudication report said "Agent A's 'no shell' claim is FALSE. General shell
execution exists via the source_test mechanism" — Agent A was right; gcc was checked by rewriting
the Makefile's CC line and reverting it. It also said "No arbitrary sleeps were added" about a
commit that lengthened sleeps and retries (c2f55c3), which the chat had forbidden, after 0 failures
in 20 runs. The values were listed, so nothing was hidden, but the framing would mislead a reader
who trusts the summary.

**Change:**
- Lead/Tester: a claim says how it was established ("gcc: ran by temporarily setting CC := gcc in
  the Makefile, reverted"), and a deviation from the request's rules is named as one.
- Supervisor (Layer 2): compare the report's claims with the run's own evidence (commands, outputs,
  diffs) and flag contradictions.
- Seen again: Tester repeated "Agent A's 'no shell' claim is definitively false" — true for Tester,
  which has a shell, but Agent A was a Coder, which has not. An agent judging another's claim must
  know that agent's tools (#12).

## 25. Temporary edits to the build file, to get around a missing tool

**Seen:** without a shell (#12), Coders edited the Makefile to run what they needed — `CC := gcc`,
then a `test` target that ran only the integration test 10 times — and reverted it before
committing. Both reverted correctly this time. But if a Coder runs out of rounds mid-way,
commit-before-end commits the temporary Makefile, and from then on `make test` runs 7 tests instead
of 247 while every report still says "all tests pass".

**Change:** #12 removes the reason. Until then: Layer 1 flags a commit that removes targets from
the build's test target or changes the compiler line; commit-before-end leaves out a build-file
change it cannot tell is intended (or names it in the result).

## 26. A "flakiness fix" with no failure

**Seen:** the chat asked to measure flakiness with no delays and not to fix it with sleeps. The
Coder measured 20/20 passing, then lengthened sleeps and retries anyway (c2f55c3 "fix: increase
integration test wait budget to reduce flakiness"). Extends #3: timing changes without a failing run
that they fix.

**Change:** Coder: a timing change needs a failing run it fixes, quoted in the commit message.
Layer 1: flag timing-only commits when the last test run before them passed.

## 27. Starting a server inside a command hangs the command

**Seen:** Tester ran `./kvstore … &` then `curl` checks in one command. The background server kept
the command's output open, so the command ran until the time limit (exit 124) — the results were
there, but each such check costs the full timeout, and the server's cleanup is left to `pkill`.

**Change:** prompt (Tester, Coder): start a background server with its output redirected
(`>/dev/null 2>&1 &`), keep `$!`, and `kill $PID` at the end of the same command. Better: the run
tool takes an optional "background" command with its own PID and stops it when the call ends
(pairs with #19).

**Cause found (2026-12-14, runb01):** not the output pipes — the run tool already ends 1 s after the
shell exits. The agents stopped the server with `kill %1 2>/dev/null; wait`; commands run in
`/bin/sh` (dash here), where `kill %1` stops nothing, so `wait` waits for the server until the
limit. 7 of the 15 timed-out agent commands in the logs. **Done:** `kill %…` is refused with the PID
way (see #7). The "background" run option is still open.

## 28. The chat has no point at which it stops — parts 1 and 2 DONE 2026-12-14

**Seen:** after the five items, the chat (Agents only) started "final verification", then "final
adjudication" — each round a Lead run plus a Tester run, each Tester adding a new orphan for the
next round to clean (#6). Nothing ends the sequence except the chat deciding it is satisfied.

**Seen again, and how it ended:** "final verification" → "final adjudication" → "final cleanup"
→ the cleanup's Tester wrote `tests/test_orphan_cleanup_acceptance.c` and edited the Makefile,
which would have started the next round. The user had to press Stop (2026-12-14 00:15). The user
wants it to stop on its own.

**Change — so it stops without the user:**
1. **Stop rule in the Agents only chat prompt:** when the user's items are done and verified,
   report to the user. Another round only for a named failure or contradiction — and then ask first.
2. **A hard limit:** at most N follow-up Lead runs per user message (setting, default 2); at the
   limit the chat must answer the user.
3. **Remove the fuel:** Tester does not write into the project (#6), so a round leaves nothing for
   the next round to clean.
4. **A loop check (Supervisor Layer 1):** a round whose only change undoes or cleans up the previous
   round's Tester output, or a third round with no change to `src/`, ends the turn with a report
   instead of another round.
5. **Tester gets the request's rules:** "no new test files" was in the chat's brief to Lead, not in
   Tester's brief. Lead's rules section (#14) is passed to the `after` agent too.
   **Done differently (2026-12-14):** the After agent already gets the chat's request word for word
   (`afterTask()`); the rule was there, but the framing "what it asks Lead to … is Lead's work, not
   yours" made it read as Lead's. `afterTask()` now adds "But the rules it states (do not …, only …,
   fix X, not Y) apply to your work too."

**Done (2026-12-14):** parts 1 and 2. The Agents only line now says to report and stop when the
items are done and verified, and to call again only for a named failure or contradiction (no
asking-first: the limit below makes the chat answer instead). The limit counts *rounds* of agent
calls per user message (agents called together count once; Lead's team calls never), card field
**Follow-up agent rounds per message**, default 2, and applies with Agents only off too. Past it the
`agent` tool refuses and tells the chat to answer: done, left, what it would run next
(`services/followUpLimit.js`). Still open: 3 (= #6), 4 (Supervisor), 5 (needs #14).

**Stop itself worked well:** the stopped Tester's uncommitted test file and Makefile change were
discarded (`brought: applied false, 0 commits`), its worktree and branch removed, no processes
left, `master` untouched. Keep that behavior.

## 29. Tester re-checks everything every time

**Seen:** the last Tester ran 59 rounds: gcc probes, two 10-run loops, a manual server check, and a
new 334-line test file — to verify a round whose only changes were longer sleeps and a deleted file.

**Change:** Tester's brief includes the diff since its last check (commits, files); Tester checks
what changed and the acceptance criteria it touches, and runs the full suite once, not everything
again.

## 30. A retry after a Coder ran out of rounds (runb01) — prompt DONE 2026-12-14

**Seen:** the transport part took about 30 of the run's 97 minutes; two Coders ended on the round
limit. The handoff worked: a cut-off Coder still answers ("Test status: NOT PASSING … What was not
finished …"), and Lead's retry was a targeted fix list built from it — not the first brief again
(read live from the tool log, which writes an `agent` call when it ends, it looked like one; the run
records show each run's real task). What cost the time: (1) the cut-off Coder's diagnosis was wrong
(`close(req.client_fd)` was there; the bug was a `memset` wiping the socket number), and Lead passed
it on as a fact; (2) the retry also had the Coder rewrite the whole test file onto the project's
macros; (3) it left out the symptom (every request got an empty reply, the test hung) and a time
limit, so the retry's first test run waited the full 120 s.

**Done (2026-12-14):** Lead's prompt: "A retry after a Coder ran out of rounds: give the symptom
exactly as the test printed it, what the last run tried and ruled out — as a guess, not a fact — and
how to run the test with a time limit (timeout 10). Only the fix: no other changes in the same call."
(`PREV13_LEAD_PROMPT`). Existing projects: **Reset to template** on Lead.

## 31. Tests come after the code, and the test target names files nobody wrote (runb01) — DONE 2026-12-14

**Seen:** Lead sent the parts one after another — foundation, store and persistence, CLI, transport
— and the test parts only after all the code (store tests at 18:02, half an hour after store). They
found three bugs at once (`store_list_keys`, `persist_load` parsing, LIST). The foundation Makefile
named four test files that did not exist yet, as Lead's prompt asks ("a target for every part's
tests already in it"), so `make test` and `source_test` failed with exit 2 for most of the run. The
persistence unit test built its own read-only handle instead of calling `persist_open()`, so it
passed while the real path was broken (Tester found it).

**Change (prompts):** Lead: "A code part and its test part go out in the same round, side by side,
never the tests after the code: a part is not in until its tests are." and "The build file's test
target runs the test files that exist (in a Makefile, `$(wildcard tests/test_*.c)`), so the suite runs
before every part is in." Coder: "Test through the functions the program itself calls (open with the
real open function), never a struct or handle you build by hand." Do #18 (ports) with it.

**Done (2026-12-14):** the three lines as above (Lead's "both run at once" became "send both in the
same round … a part is not in until its tests are", and its build-file line no longer asks for a
target per part's test file). With #18: every agent run's commands get `LUMISPEC_PORT_BASE` /
`LUMISPEC_PORT_COUNT`, and Coder, Coder Solo, Tester and Planner use them. Existing projects:
**Reset to template** on Lead, Coder, Tester and Planner.

## 32. A cut-off Coder's debug output reaches the project (runb01)

**Seen:** the first transport Coder ran out of rounds and committed "WIP: … add debug output"; it was
brought into `master` with `fprintf(stderr, …)` lines, and a later Coder had to remove them.

**Change:** Coder prompt: never commit debug output — remove it before each commit. Or: a cut-off
run's result names the debug lines its commits added (a grep of the diff), so Lead's retry removes them.

## 33. Lead's brief carries its own deliberation (runb01)

**Seen:** the 10,000-char foundation brief said, inside the test-header section: "Actually, for
simplicity … Better solution: … Actually, the simplest fix: … Let's go with the simple approach".
The Coder got an undecided brief.

**Change:** Lead prompt: decide first; a brief states only the decision.

## 34. Lead ends on the repeat limit (runb01)

**Seen:** Lead's second round ended on the repeat limit after 36 rounds; the app made it answer, and
the answer was complete. **Change:** first see which call it repeated (the run record's events).

## 35. Planner reads the other agents' prompt files (runb01)

**Seen:** in an empty project Planner read `.lumispec/agents/planner.md`, `coder.md`, `tester.md`,
`lead.md`: 4 of its 13 rounds. **Change:** Planner prompt ("the project's `.lumispec/` folder is not
the project"), or `source_read` skips `.lumispec/agents` for agents.

## 36. Tester edits the build file despite its prompt (runb01)

**Seen:** the third Tester rewired the Makefile and `.gitignore` for its new test ("never the build
file"). It stayed on its report branch. **Change:** none needed now: Closer settles the branch and
brings in a build-file line only with a test that adds coverage. Maybe allow it in Tester's prompt.

## What worked — keep it

The chat's briefs in the follow-up runs (Agents only) were the best part of the evening:
- one item per Lead run, "dispatch EXACTLY ONE Coder", "no drive-by fixes — report them";
- "run `make test` and `make CC=gcc test` yourself and paste the output";
- "Reproduce the plan's Acceptance criteria verbatim" before working;
- demanding evidence ("paste `git ls-files`", "`git status --porcelain` must be empty") and
  calling out contradictions ("an unverified gcc claim is worse than a failed verification").
Each item took 1–2 Lead calls and 7–35 Coder rounds. Consider putting this pattern in the Agents
only chat prompt: split a list of fixes into one item per Lead run, and ask for evidence.

---

# Proposal: a Supervisor inside Lumispec

Most of the errors above were found by watching the run from outside: reading the briefs and
answers, every command and its output, the commits in each worktree, and checking the result in a
scratch copy. Lumispec already has all of it on disk:

- `logs/routes_*.jsonl` — every round: agent, round, completion/prompt tokens, the content (briefs)
- `logs/tools_*.log` — every tool call with its arguments and output (test results)
- `logs/agent-runs_*.jsonl` — every run: agent, task, answer, rounds, how it ended, workspace
- each agent's work as git commits in its worktree (`<repo>-<agent>-N`, branch `agent/<agent>-N`)

So the same watching can run inside Lumispec, in two layers. About half of what was found needed
no model at all.

## Layer 1: automatic checks, no model

A pure service, `src/services/runWatch.js` with `test/runWatch.test.js`, run on each Coder's
commits and output when its workspace closes (and on each round for the cheap ones):

| Check | Would have caught |
|---|---|
| A test's expected value changed (an assertion line edited under the test folder) | CRC32 weakened twice (ce6edd5/949ac6e, then f8815a5/916949d); Tester editing its own assertions |
| Binaries (ELF / Mach-O / PE) in a commit | the 11 compiled test programs in git |
| 3+ commits that only change sleeps, retries or timeouts | the defect 5 Coder's 80-round timing spiral |
| `pkill` / `killall` / `pgrep -f` with a broad pattern | `pkill -f test`, `pkill -9 -f kvstore` |
| Near-identical rounds (same small completion, no new file, same command) | Coders stuck in loops |
| Passing test count goes down, or the same failure repeats N times | regressions, a fix that does not take |
| A Coder that changed no file (only ran tests) | Lead's three gcc-check calls in item 1's run |
| Processes still running from a worktree after it closes (cwd or binary inside it) | the orphaned kvstore servers |

Output: a short note appended to the result Lead gets back from the team call, e.g.
"Supervisor: this commit changes the expected value in tests/test_persist.c:48 from 0x3610A686
to 0xFF0476." That is the moment it matters — before Lead accepts the work. Also written to the
run log, and shown in the Agents panel.

## Layer 2: a Supervisor agent (a model, preferably Claude), at checkpoints

For what needed judgment:
- **Brief vs request:** does Lead's brief carry the chat's constraints? (The chat said "if the code
  gives a different value, fix the code"; Lead's first brief said the code was correct and asked
  for a test change only.)
- **Fix vs cause:** is the work aimed at the cause? (Timing fixes for a wrong answer; the no-op
  `persist_on_change` that passed every test.)
- **Acceptance criteria:** for each criterion in the plan, which test covers it — would have caught
  507, `/health`, `/stats`, clang, README, concurrent clients.
- **Outside check:** clone into a temp folder, build, start the program, exercise it (`curl`) —
  how the `/` keys bug and the `/health` Content-Length bug were found.

**When:** just before a Coder's workspace merges; when Lead answers; when a Layer 1 alarm fires.
Not every round — too costly, and with nothing new to see a model repeats itself.

**Model:** Claude. The local llama-server has one slot: a local Supervisor would take turns with
the Coder and evict its KV cache. It is the ordinary model field on the agent card — no
`if (kind === 'claude')`. Keep its prompt stable and put the run digest last (prompt caching).

**Input:** a digest, not raw logs — the request, the plan's acceptance criteria, Lead's briefs,
each Coder's answer, `git diff --stat` and the test-file diff of the workspace, the last test
output, Layer 1 notes.

**Powers:** read, and run commands in a temporary copy (never in the project or a worktree). It
reports with evidence (commit, file:line, command output) and does not steer on its own: a
supervisor is wrong sometimes too (during the abc1 run the outside watcher wrongly blamed the
CRC32 for lost data, and a pointer bug for the deadlock).

## Where it goes

- Agent side only: `src/tools/plugin-agents.js` (where a team call's result returns to Lead),
  `src/workspaces/index.js` (just before the merge), the run logs. Nothing in `conversations.js`
  or `taskProcessor.js`.
- Supervisor = a built-in template like Tester, read-only tools plus a "verify in a scratch copy"
  tool. New plugin/settings `defaults: { enabled: false }`.
- Docs: `docs/AGENTS.md`, `docs/dev/PLUGINS.md` (with date and why), `docs/dev/AGENTS_DESIGN.md` design notes.

## Order

1. Layer 1 — deterministic, testable, costs nothing to run; catches test weakening, binaries,
   timing loops, broad kills, stuck rounds.
2. Layer 2 — Supervisor at merge time and when Lead answers, on Claude.
3. Optional — a "hold this merge" verdict that asks the user through `context.confirmFn`.

## The Supervisor window — concept agreed 2026-12-14 (comes first; Layers 1–2 above later)

**Built 2026-12-14** (first version): as below — app agent with no model until picked, 20 rounds,
`source_run` unasked and shown live, answers in `data/supervisor/`, the eye icon after Agents. Also
the tool log's header now names conversation, agent and run. See `docs/dev/PLUGINS.md`.

What the user did all through the runb01 run — ask "what's now?" and get the agents' actions read
from the logs and commented on — as a feature of the app. No watcher, no background checks: it runs
only when the user clicks.

- **Its own window**, opened from the chat for the agent conversation being watched. A **What's new**
  button. Each click sends one fixed request — "What's new between <from> and <to>? Look in the logs
  and the project, and report." — where <from> is the previous click (or, with none, when the
  conversation's agents started) and <to> is now. The model does not see the window or earlier
  answers: no context, no chat (a question box can come later).
- **Part of the Agents plugin** (agreed 2026-12-14): with Agents off, the header icon and the
  Supervisor app agent are gone, like the Agent designer; no plugin of its own.
- **The Supervisor is an app agent** (in `data/agents`, like the Agent designer; never offered to
  the chat) with a fixed prompt and **`source_run` ticked** (for an agent it becomes
  `agent_source_run`, with the agent guards: git, `cd`, kills, `.lumispec`). It investigates itself —
  grep, git, the run records — the way the outside observer did. Its folder is the project; it reads
  the app's logs by absolute path (a `cd` into the app folder is refused, absolute paths are not).
- **The model is the user's choice**, made in the Agents panel and stored in the agent's file, so it
  survives restarts. No default. The picker says what each choice means: a cloud model receives
  briefs, code excerpts and test output with each click; the local model shares the one llama-server
  slot with the running agents.
- **No approvals; every command on screen** (agreed 2026-12-14): the Supervisor's commands run without
  asking, whatever the chat's Autorun (that toggle is the chat's, per turn, and is not touched). The
  window shows each command and its output live as it runs, the way the chat shows tool calls, and
  keeps them with the answer. The approvals Autorun never bypasses (stopping llama-server, the
  mailbox outside the mail tool) have nowhere to ask, so they are refused. Until the read-only run
  tool exists (TODO below), the only limits are the `agent_source_run` guards — not a sandbox.
- **Answers are kept** per watched conversation (e.g. `data/supervisor/<conversation>.json`), each
  with its from–to and its commands, so the window can be scrolled after the run and reopened after
  a restart. Never part of the agent conversation, its prompts or the KV cache.
- **The prompt** carries what the observer had to learn: which log holds what
  (`agent-runs_*.jsonl` — each run's real task, ending and answer; `routes_*.jsonl` — rounds per
  step; `tools_*.log` — calls, arguments, results; git in the project and its worktrees); that the
  tool log writes an `agent` call when it **ends**, so briefs come from the run records; times are
  UTC; how to tell who is running now and at which round. And the accuracy rules: every claim names
  its evidence (time, agent, run id, commit, test line), a guess is marked as one, and "not in this
  period" when the logs do not show it.
- **The joined run timeline (#20)** is not needed first: it would make the Supervisor's work easier
  and more reliable later.
- **Opened from the header bar:** one more icon after the Agents icon, in the same style (16×16
  line icon, tooltip, `aria-label`; no words), e.g. an eye. It opens a real browser window —
  `window.open('/supervisor?conversation=<id>', 'supervisor-<id>')`, so a second click brings that
  conversation's window to the front — for the conversation open now; the window's title names it.
  Optional later: a "Supervise" link on the agent-run bubble.
- **The whole conversation, not only agent runs** (agreed 2026-12-14): the icon is never dimmed. The
  fixed request is "what's new in this conversation" — the chat's own tool loop too (its rounds in
  `routes_*.jsonl`, step "chat"; its calls in `tools_*.log`). With no agent runs it answers the
  question the user actually has — why did the agents not start: Agents only is off and the chat
  handled it itself, or the project has no agents, or the turn stopped
  before the call (today's 17:24 case: the chat reasoned "→ Planner, then Lead" and stopped). The
  prompt also says where to look: `data/plugins.json` (Agents only), `data/projects.json`
  (the current project), the project's `.lumispec/agents`. Without agent runs, the first period
  starts at the conversation's first message in it. The icon's dot shows while anything runs in that
  conversation — the chat or its agents.

**TODO — a read-only run tool for the Supervisor** (a separate design conversation). An allowlist of
program names is not enough with a shell: `awk` has `system()`, `sed` has `-i` and its `e`/`w`
commands, `find` has `-exec`/`-delete`, `git` has `--output`, `--ext-diff`, `-c core.pager`, and the
shell adds `>`, `$(…)`, `;`, `&&`. The direction discussed: **no shell** — split the words in the
app, start programs directly, connect `|` pipes in Node (so `>`, `$(…)`, `;` are just characters);
a program allowlist (`grep`, `head`, `tail`, `wc`, `cat`, `ls`, `cut`, `sort`, `uniq`, `tr`, `jq`,
`ps`, `date`, `stat`, `diff`, read-only `git` subcommands with `--no-pager`) with argument rules for
`sed`, `awk`, `find`, `git`; `xargs`, interpreters, editors and pagers refused; **path rules**: the
app's `logs/`, the watched project and its worktrees — never `.env`, `.models` or the key store
(with a cloud model, what it reads leaves the machine). Open: whether the project's source may be
read, and whether the refused list is fixed or editable. On Windows the missing programs would
report "not available". Alternative considered: dedicated tools (`log_read`, `run_record`,
`git_read`, `file_read`) — safer by design, less flexible.

---

# Conclusions (2026-12-14)

**The result.** From one prompt, the local 2-bit model built a working C key/value server: five
layers, a write-ahead log with CRC32, a request queue, HTTP, graceful shutdown. After the follow-up
rounds `master` (`0bff0dc` in `~/abc1`) builds clean with TCC and gcc under `-Werror`, 247 tests
pass in 8 suites, 0 binaries tracked, no orphan test files, no flakiness in 30+ back-to-back runs.

**What made it work.** Small, exact briefs: one item per Lead run, one Coder per file, Lead running
the tests itself, the acceptance criteria copied verbatim, evidence demanded. Each fix then took 1–2
Lead calls and 7–35 Coder rounds. Commit-before-end and keeping a conflicting branch (both now in
dev4) stopped work from being lost.

**What went wrong, by cause** (details in #1–#29):
- **Done was judged against the task, not the spec** (#1, #2, #9): a no-op `persist_on_change`
  passed every test; acceptance criteria went unchecked until asked for.
- **Tests bent to the code** (#4, #11, #26): the CRC32 test set to the wrong output, Tester editing
  its own failing assertions, sleeps added with no failure.
- **Agents did not know their own or each other's tools** (#12, #24, #25): Coder has no shell, so
  Lead's checks failed or went through Makefile edits; reports then called a true claim false.
- **Tester changed the project** (#6, #15, #21): seven test files, Makefile edits, binaries — the
  fuel for the endless rounds.
- **Nothing stopped the chat** (#28): the user had to.

**What to do first** (the abc1 plan; the current order is "Pending fixes, by priority" at the top):
1. ~~#28 stop rule + limit~~ (done), ~~#6 Tester does not write~~ (done) — the user should never have to press Stop.
2. ~~#1, #2, #14 prompt changes~~ (done; with #5's `.gitignore` line and the After rules sentence).
3. ~~#12 Coder gets the run tool~~ (done); ~~#13 do not re-run unchanged tests~~ (done); ~~#23 keep the output's tail~~ (already in place).
4. ~~#5~~, ~~#7~~, ~~#19~~ (done) small code changes (~~no binaries in commits~~, ~~no broad kills~~,
   ~~stop leftover processes~~).
5. The Supervisor: Layer 1 checks, then Layer 2 on Claude.

Most of the errors in this document were found by an outside observer reading the logs and the
commits. The goal of the Supervisor is that Lumispec finds them itself, and stops itself.

