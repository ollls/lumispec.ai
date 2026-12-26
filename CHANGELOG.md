# Changelog

One line per version, newest first. The full notes for each are in [`releases/`](releases/).

| Version | Date | What changed |
|---|---|---|
| [2.0.5](releases/2.0.5.md) | 2026-12-26 | Autonomous agents, fixes from a run on Lumispec's own repository: a `node_modules` link an agent committed is taken out before its work is merged (it replaced the project's `node_modules` with a link to itself); an agent checked by the Tester is not started while the project has uncommitted changes, instead of ending in no verdict after the run; prompts, templates, sessions and tasks are no longer tracked and start as copies of `defaults/` (upgrade: copy them aside before `git pull`) |
| [2.0.4](releases/2.0.4.md) | 2026-12-25 | Autonomous agents, fixes from whole-team runs: the user's message goes word for word into the agent's task and to the Tester; a spec's *Assumed* does not override the request, and its reading of the user's words becomes a question; the Tester's questions and cautions are shown on the page and an answer that drops them is sent back; a changed `set -e` line is not a changed test; Lead builds after Planner; a Coder does not bend a test around another part's fault |
| [2.0.3](releases/2.0.3.md) | 2026-12-25 | Autonomous agents, fixes from end-to-end runs: a check broken by itself (bash-only command, missing test runner, time-out) is no longer a NOT DONE for the program; an answer that reports agent work nobody did is sent back and marked on the page; `source_test` finds `make test`, re-runs a failure after a shell command; a small edit no longer costs a re-read; plugins can object to a final answer |
| [2.0.2](releases/2.0.2.md) | 2026-12-21 | Collaborative coding: a PROJECT.md slider gives the chat the project's briefing (counts as read), a PROJECT.md reminder in the Agents panel, guides COLLABORATIVE.md and AGENT_WORKFLOWS.md |
| [2.0.1](releases/2.0.1.md) | 2026-12-20 | Autonomous agents: an unfinished job stays open per project with Continue / Dismiss, every check re-runs the open failures, the Tester keeps its requirements and the request across re-checks, a refusal is no verdict, Closer decides on all the Tester's tests, Prepare the project, fewer lost tool calls |
| [2.0.0](releases/2.0.0.md) | 2026-12-19 | Agents (agents per project, templates, teams, workspaces, PROJECT.md), the Models menu with keys in `.models`, local-only server, a turn and a task run survive a page reload, channel-framed models (Muse Glimmer), Compact removed; includes the unreleased 1.7.2 |
| [1.7.2](releases/1.7.2.md) | 2026-12-06 | Qwen4 tool calls, AMD / ROCm on the Llama Dashboard, seven fixes — never released on its own; part of 2.0.0 |
| [1.7.1](releases/1.7.1.md) | 2026-11-29 | Mail: pictures of a letter shown in the chat; commands that reach the mailbox outside the Mail plugin always ask |
| [1.7.0](releases/1.7.0.md) | 2026-11-29 | Mail plugin (drafts, reading, inbox and archive clean-up), `llm_status`, llama-server stop guard, process-tree timeouts, hidden `.env` values (extension v0.10.0, reload required) |
| [1.6.5.b](releases/1.6.5.b.md) | 2026-11-27 | Amazon Cart: product links, links open in a new tab, thumbnail-sized pictures in tables, a refusal stops waiting searches |
| [1.6.5.a](releases/1.6.5.a.md) | 2026-11-26 | Print for answers, applets and markdown files; experimental Amazon Cart (extension v0.9.0, reload required) |
| [1.6.5](releases/1.6.5.md) | 2026-11-23 | Brave search works again (Browser Search extension v0.8.0, reload required) |
| [1.6.4](releases/1.6.4.md) | 2026-11-21 | Full screen for applets, rename a conversation in the sidebar |
| [1.6.3](releases/1.6.3.md) | 2026-11-21 | pinned / not pinned filter in the sidebar, Llama Dashboard leaves out empty cards |
| [1.6.2](releases/1.6.2.md) | 2026-11-21 | Llama Dashboard, tokens per second in the top bar |
| [1.6.1](releases/1.6.1.md) | 2026-11-19 | Memories plugin, slot layouts, route log records tool-call patches |
| [1.6.0](releases/1.6.0.md) | 2026-11-13 | Books plugin, PDF books, Troubleshoot on any answer |
| [1.5.8](releases/1.5.8.md) | 2026-11-10 | Troubleshoot button, applet diagnostics, `conversation_read`, applets never clipped |
| [1.5.7](releases/1.5.7.md) | 2026-11-10 | concurrent conversations, stopped turns keep their work, applet fit |
| [1.5.6](releases/1.5.6.md) | 2026-11-07 | tool result limits: tree summary, executor ceiling, wind-down fit |
| [1.5.5](releases/1.5.5.md) | 2026-11-07 | Python environment detection, per-answer token cap, template titles |
| [1.5.4](releases/1.5.4.md) | 2026-11-07 | template review on save, notes apart from the HTML, parse guard |
| [1.5.3](releases/1.5.3.md) | 2026-11-06 | research budget setting, template sources exempt, Claude backend tool rounds |
| [1.5.2](releases/1.5.2.md) | 2026-11-04 | clipped pipeline hand-offs flagged, World NEWS template |
| [1.5.1](releases/1.5.1.md) | 2026-10-31 | Bing first-word fix |
| [1.5.0](releases/1.5.0.md) | 2026-10-31 | `web_fetch` text view, Tab Fetch, Browser Search extension 0.7.0 |
| [1.4.2](releases/1.4.2.md) | 2026-10-31 | web fetch fixes, Browser Search extension v0.5.0 |
| [1.4.1](releases/1.4.1.md) | 2026-10-29 | Obsidian export |
| [1.4.0](releases/1.4.0.md) | 2026-10-25 | Browser Search: the web through your own Chrome (extension), plugin supersession and live card status, a measured context bar |
| [1.3.0](releases/1.3.0.md) | 2026-10-18 | Tool loops bounded by tokens, a stable prompt prefix that keeps llama-server's cache across turns, the Retain toggle |
| [1.2.0](releases/1.2.0.md) | 2026-07-20 | Sidebar color filter |
| [1.1.0](releases/1.1.0.md) | 2026-07-19 | Cite mode: code-citation discipline against documentation hallucination |
| [1.0.0](releases/1.0.0.md) | 2026-04-08 | First release: the chat over llama-server, the source tools, web search, applets, the task pipeline |
