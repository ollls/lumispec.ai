/**
 * Before and After (docs/dev/AGENTS_DESIGN.md, "Design 2026-12-11: Before and After"), build step 3: what an agent
 * and its caller are told about the agents that run before and after it. Built from the
 * configuration only — the neighbours' names, descriptions and tools, the two
 * Replace boxes — and the runner's own data flow. No role words: the runner knows no planners or
 * testers. Only the agent itself is told (its own settings name them); the Before and After agents
 * are never told who uses them. Pure.
 */
// No imports from agents.js: agentLoop.js imports this file, and agents.js imports agentLoop.js.
const one = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** What a neighbour may do, in words from its tools: "reads, writes and runs commands". Pure. */
export function abilities(tools = []) {
  const kinds = [
    ['reads', /read|fetch|search|tabs|scan|list|status|datetime/],
    ['writes', /write|edit|delete|save|index|draft/],
    ['runs commands', /run|test|python/],
  ];
  const got = kinds.filter(([, re]) => tools.some(t => re.test(t))).map(([w]) => w);
  const other = tools.filter(t => !kinds.some(([, re]) => re.test(t)));
  if (other.length) got.push(`uses ${other.join(', ')}`);
  const words = got.length ? (got.length === 1 ? got[0] : `${got.slice(0, -1).join(', ')} and ${got[got.length - 1]}`) : 'no tools';
  return words;   // where it works (a workspace or not) is the machine's business, not the agent's
}

/** One neighbour as the texts need it. */
function neighbour(o, replaces) {
  return { name: one(o.name), description: one(o.description).replace(/[.\s]+$/, ''), tools: [...(o.tools || [])], replaces: !!replaces };
}

/**
 * The stages an agent is told about, from the agents found for its Before and After (or null for
 * none). Null when nothing runs or "Tell" is off. → { before?, after? } | null. Pure.
 */
export function stagesOf(agent, B, A) {
  if (agent.tellBeforeAfter === false || (!B && !A)) return null;
  return {
    ...(B ? { before: neighbour(B, agent.beforeReplaces) } : {}),
    ...(A ? { after: neighbour(A, agent.afterReplaces) } : {}),
  };
}

/** The same, looking the neighbours up in `all` (a missing one is left out, as the runner skips it). Pure. */
export function resolveStages(agent, all = []) {
  const lower = (v) => String(v ?? '').toLowerCase();
  const find = (ref) => (ref ? all.find(x => x.id !== agent.id && (lower(ref) === x.id || lower(ref) === lower(x.name))) || null : null);   // as inTeam()
  return stagesOf(agent, find(agent.before), find(agent.after));
}

/**
 * The task an appending After agent gets: the request the agent before it was given, framed so the
 * After agent does not take that request's instructions as its own. Run 7 (2026-12-11): Tester got
 * Lead's task — "…add tests. Run the test suite before you finish and report…" — found the builders'
 * test file, called it the one its task named, wrote no tests and reported "all pass" over a bug.
 * `endedEarly` (#47, 2026-12-15): why the agent stopped before finishing (it ran out of rounds…),
 * said instead of "has finished". Pure.
 */
// The rules sentence (2026-12-14, abc1 #28): the chat's "no new test files" reached Tester in this
// request, but "what it asks … is Lead's work, not yours" read as Lead's rule; Tester added one anyway.
export function afterTask(name, task, endedEarly = null) {
  const state = endedEarly ? `${name} ${endedEarly} before finishing the request below: what it did is in your folder, and it may be incomplete.` : `${name} has finished the request below; its work is in your folder.`;
  return `${state} The request was written for ${name}: what it asks ${name} to build, add, run or report is ${name}'s work${endedEarly ? '' : ', already done'} — not yours. But the rules it states (do not …, only …, fix X, not Y) apply to your work too. Do your own work on it, as your instructions say.\n\n## The request ${name} was given\n${task}`;
}

/** The agent's own section, after "Where your answer goes". '' when there is nothing to tell. Pure. */
export function stagesSection(stages) {
  if (!stages?.before && !stages?.after) return '';
  const lines = [];
  const B = stages.before, A = stages.after;
  if (B) {
    lines.push(`- Before you, **${B.name}** ran — "${B.description}" (${abilities(B.tools)}). It got the task as the caller wrote it`
      + (B.replaces ? '; its answer is your task.' : `. Your task is that request, followed by ${B.name}'s answer.`));
  }
  if (A) {
    lines.push(A.replaces
      ? `- After you, **${A.name}** — "${A.description}" (${abilities(A.tools)}) — gets your answer, and the caller receives ${A.name}'s answer instead of yours: write for ${A.name}.`
      : `- After you, **${A.name}** runs — "${A.description}" (${abilities(A.tools)}). It gets the same task you were given, not your answer. Leave its work to it and finish your own.`);
  }
  return `\n\n## Before and after you\n${lines.join('\n')}`;
}

/** The caller's note about the agent, added to its line in "## Agents" / "## Your team". '' for none. Pure. */
export function stagesCallerNote(stages) {
  const B = stages?.before, A = stages?.after;
  if (!B && !A) return '';
  const who = B && A ? `${B.name} runs before it and ${A.name} after it, both on the task as you send it`
    : B ? `${B.name} runs before it, on the task as you send it`
    : `${A.name} runs after it, on the task as you send it`;
  const back = A?.replaces ? `; its answer comes back rewritten by ${A.name}` : ', and report everything that comes back';
  return `${who}: pass the request on as it was asked${back}`;
}

/**
 * Every agent's stop mode, wherever it sits in a chain (2026-12-13: STOP is handled by the agent
 * loop for any agent, no longer by the runner for a Before agent only). A fact about its own run,
 * like "Your limits". 'attended' — someone can answer: a first line STOP and its questions pause
 * the agent, the user's answers come back to it and it goes on. 'unattended' (the Unattended switch,
 * or the agent's own Unattended setting) — nobody can: it decides and lists what it assumed.
 * Anything else: no section. Pure.
 */
export function stopModeSection(mode) {
  if (mode === 'attended') return '\n\n## Questions\nIf something must be answered before you can go on, begin your answer with the line STOP, then ask your questions: the user answers them, and you go on with your work. Otherwise answer as usual.';
  if (mode === 'unattended') return '\n\n## Questions\nNobody can answer questions during this run: decide, and list what you assumed.';
  return '';
}

/** Does an answer ask to stop: its first non-empty line is STOP (marks and a colon or full stop tolerated)? Pure. */
export function asksToStop(answer) {
  const first = String(answer ?? '').trimStart().split('\n')[0] || '';
  return /^[\s*_#>`]*STOP[\s*_`:.!]*$/.test(first);
}

/** The answer without its STOP line: the questions. Pure. */
export function stopQuestions(answer) {
  return String(answer ?? '').trimStart().split('\n').slice(1).join('\n').trim();
}
