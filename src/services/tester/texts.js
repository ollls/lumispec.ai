/**
 * What other agents are told about the sealed Tester (docs/dev/AGENTS_DESIGN.md, "Design 2026-12-18:
 * the Tester, one sealed role", "What other agents are told"; build step 9). Generated, never
 * hand-written: a checked agent, its caller and a closer get the protocol from the boxes alone.
 *
 * The closer's three lines on the suite (2026-12-25, tmp1 — both Closers that did not answer: the
 * repeat limit after 41 rounds, out of rounds after 53). Each had finished its work — merged or
 * dropped the branch, written the docs, committed — and then lost its rounds on the suite:
 * source_test ran "python3 -m unittest discover" (the wrong command, fixed the same day in
 * testCommand.js) and said NO TESTS RAN, so one re-ran `git status` / `git log` until the repeat
 * limit, and the other wired a Tester test that calls `make test` into `make test`, took it out
 * again, moved it to tests/ and back so that discover would find it — four commits of churn.
 * The fixer is told nothing here: what it needs is in the hint itself (hint.js).
 *
 * Pure.
 */

/**
 * The section in a checked agent's prompt. `inFolder`: it works in the project folder (no
 * workspace) — the Tester checks only committed work, and nothing commits it for this agent.
 * `after`: the name of its After, which then runs on DONE only.
 */
export function checkedSection({ inFolder = false, after = null } = {}) {
  const lines = [
    'After you, the Tester checks your work from the request alone, against its numbered requirements. It reads only what a user sees — the README, the program\'s --help, the docs — so describe what you built there: every option, input, output and message the request asks for.',
    'Do not try the program by hand beyond a quick look, and leave the project\'s tests passing: the Tester runs its own checks.',
  ];
  if (inFolder) lines.push('You work in the project folder: commit your work before you answer — the Tester checks only what is committed.');
  lines.push(`If a requirement is not met, your caller gets the Tester's hint, and you may be called again with it: then do what the hint says.${after ? ` ${after} runs after you only when every requirement passes.` : ''}`);
  return `\n\n## The Tester checks your work\n${lines.map(l => `- ${l}`).join('\n')}`;
}

/** The note on a checked agent's line in "## Agents" / "## Your team". */
export function checkedCallerNote() {
  return 'checked by the Tester: its answer comes with DONE or NOT DONE — on NOT DONE, pass the hint on as it is';
}

/** The standing contract in a closer's prompt (☐ Closer). */
export function closerContract() {
  return `\n\n## You close after the Tester
- You run only after the Tester's DONE on another agent's work: every numbered requirement passed. Your task says so, names the spec when there is one, and names the branch with the Tester's tests and their files. Your folder holds the project as it is now: the branch is not in it.
- Settle that branch first. Compare each of its tests with the project's own (source_git "diff --stat HEAD...<branch>", "show <branch>:<file>"): bring in only those that add to them — source_git "merge <branch>", remove what you leave out ("rm <file>"), wire what stays into the project's test command and its build file, and commit. When nothing adds, bring in nothing: that is a good outcome.
- A test that itself runs the project's whole test command (make test, npm test) is never wired into that command — it would run itself: leave it out; the suite is that check already.
- Then run the whole suite once, with source_test. If it fails because of what you brought in, undo it (source_git "reset --hard <the commit before your merge>") and say what you left out and why. If source_test ran no test, or has no command, run the project's own test command once with agent_source_run and say which — never move or rename files, or change the build file, so that a runner finds them.
- The suite passed and source_git "status" is clean: that is checked. Do not check it again — go on, and answer. Notes and docs you write afterwards change no test: commit them and answer, without another suite run.
- When your task lists tests of earlier checks already in the project, settle them the same way: keep and wire in what adds, remove the rest, commit.
- Never change the program's code, and never a test's expected values. The app deletes the Tester's branches after you.
- Then do the rest of your instructions.`;
}
