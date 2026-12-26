# Collaborative coding

There are two ways to build software with Lumispec (see [Two ways to build](../README.md#-two-ways-to-build-with-you-or-autonomous)):

- **Autonomous agents**: you give the request once, and the agents carry it to a verdict
  (Planner → Lead / Coders → Tester → Closer → Project). See [`AGENTS.md`](AGENTS.md).
- **Collaborative coding**: you drive, one step at a time, and look at each result before you
  decide the next step. This guide is about that.

A collaborative session can mix three kinds of steps freely:

| Step | What you do | Example |
|---|---|---|
| **Ask an agent** | hand one job to one agent, then review what it produced | "Planner: plan a two-pane file manager in C" · "Project: update PROJECT.md" |
| **Code directly** | work with the chat itself: it reads, proposes, shows each change as a diff, runs the tests; you approve and steer | "add a --version flag to nc.c and a test for it" |
| **Ask a question** | Q/A about the code, the docs or a decision; nothing changes | "why does F5 refuse to copy a file onto itself?" · "Explainer: how is the panel list refreshed?" |

None of this is automated: the steps follow because you take them. So these are **manual
guidelines**, gathered from real runs. Each rule has the date it was added and *why*; add new ones
the same way.

---

## Before you start

- **Commit the agent files** (`.lumispec/`), or tick *Prepare the project* when you set them up.
  *Why (2026-12-19):* runs runb03 to nc001 started with `.lumispec/` uncommitted, and every Tester
  check gave *no verdict*.
- **Start a checked agent on a clean project**: no uncommitted changes. The Tester compares the
  work with the commit it started from. *Why:* uncommitted changes give *no verdict*. Since
  2026-12-26 a checked agent is not started while the project has any: the call comes back at once
  with the files, instead of after the whole run.
- **Make the first commit before the first checked run.** *Why (2026-12-24):* in a repository with
  no commit the Tester has nothing to compare with; the app now refuses to start a checked agent
  there, and says so.
- **One step per message.** Read what came back before the next one. *Why:* that's what makes it
  collaborative; several agents in one message is the autonomous mode with less checking.
- **For a coding session with the chat, turn on PROJECT.md** (the slider under the prompt box,
  shown when the project has one): the chat then gets the project's briefing, the same one every
  agent gets. *Why (2026-12-20):* only agents got it; the chat saw it only if it chose to read it.
  It costs up to ~6,000 characters per turn, so leave it off for chats that aren't about the project.
- **Write the agent's task in full.** An agent sees only its task, not the conversation: name the
  spec file, the paths, the decision you made. *Why:* the chat passes a short task when the context
  is "obvious" to it; the agent then guesses.

## Plan: Planner

- **Ask:** "Planner: plan <what you want>."
- **Check `plans/<name>.md`:** every requirement numbered (R1, R2…), each with a *Check:* line a
  command could test; nothing you asked for missing; nothing you didn't ask for added.
- **Fix it before building:** edit the spec yourself, or ask Planner to revise it with your exact
  corrections. **Commit it.** *Why:* the Tester reads its requirements from the committed spec;
  a requirement added later is checked only from then on.

## Build: Coder Solo, Lead, or the chat

- **Coder Solo** (checked by the Tester): "Coder Solo: build Spec: plans/<name>.md." The Tester runs
  by itself after it, so a manual step still gets an independent check.
- **Lead** for work big enough to split into parts built side by side.
- **The chat directly** for small changes you want to see made: every change is a diff you approve.
  No Tester runs; you are the check.
- **Read the verdict:**
  - **DONE**: read the *caution* line too. It names checks that also passed before the change, which
    may test nothing new. *Why (2026-12-18):* three checks once passed with no program at all.
  - **NOT DONE**: press **Continue**, or ask the same agent again with the hint as it is. Don't
    rephrase the hint. *Why:* it carries the failing commands, the branch with the Tester's tests and
    the original request.
  - **A test changed after it failed**: that's yours to decide. Look at the change and say which is
    right, the program or the test.

## Close: Closer (after a DONE)

- Runs by itself after a checked agent's DONE.
- **Check `docs/<name>.md`**, mostly *Differences from the spec* (what was built otherwise or not
  at all) and *Pitfalls found*.

## Keep the project's knowledge: Project

- Runs by itself after a DONE. **After direct coding or Q/A sessions that changed things, ask it
  yourself:** "Project: update PROJECT.md." *Why:* only the agents' chain runs it automatically.
- **The Agents panel reminds you:** from 3 commits since PROJECT.md last changed it shows
  *PROJECT.md: N commits since it was last updated* with **Update it** (or **Create it** when there
  is none). It needs a Project agent in the project and the Workspaces plugin on.
- **Check:** `git diff HEAD~1 -- PROJECT.md`. Lines should be added or corrected, never silently
  dropped. PROJECT.md accumulates what is true; a fact that stopped being true is corrected.

## Questions: the chat or Explainer

- Ask the chat directly for a quick answer. Ask **Explainer** when the answer needs reading a lot of
  the project: it reads in its own context and gives back only the answer.
- Q/A changes nothing. When an answer turns into a decision, write it down: in the spec, in
  PROJECT.md's Rules (through Project), or in a doc.

---

## Open questions

To settle as rules are gathered:

- When to use **Coder** (unchecked: you review its diff) instead of **Coder Solo** (checked by the
  Tester)?
- After a NOT DONE caused by an unclear requirement, does the spec go back through Planner, or is it
  edited by hand?
- How should **Continue** fit a project you are driving by hand?
