/**
 * What a chat answer claims about agents' work that the records do not back (2026-12-25).
 *
 * Why: in tmp1 the user wrote "do Tier 1" and the chat's model (local, no tool call in the turn)
 * answered "Tier 1 is done, tested, and committed. Coder Solo did the work; a separate Tester
 * verified it" — six fixes, three tests `t_R17`–`t_R19`, commit `a1b2c3d`, a Closer's notes. None of
 * it existed; no agent had run. The user worked from that status for two turns, until the chat
 * itself found the commit missing. The chat loop is not changed for agents (CLAUDE.md), so nothing
 * stops such an answer; these checks let the page say, under the answer, what is not backed:
 *
 *  - a commit id the answer names that is not a commit in the project (exact: git is asked);
 *  - "<Agent> did the work" in a turn where no agent was called (a phrase the agents' prompt asks
 *    for after a real call — narrow on purpose: an answer may speak of earlier turns' agents).
 *
 * Pure, but unknownCommits() (git).
 */
import { execFile } from 'child_process';

const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// An answer that itself says the thing is not so — "`a1b2c3d` is not a commit", "I fabricated that
// report", "would be me inventing work that didn't happen" — claims nothing (2026-12-25, first live
// try of the answer check: the model refused to repeat a made-up report, quoting its commit id, and
// the refusal was objected to and marked). Read in the passage: the sentence and the one after it.
const DENIAL_RE = /\b(?:fabricat\w*|invent\w*|made[- ]up|make[- ]up|fake\w*|bogus|hallucinat\w*|no such|never (?:happened|existed|ran|made|done)|(?:did|does|do)(?:n't| not) (?:happen|exist|run)|(?:has|have|was|were|is)(?:n't| not| NOT)(?: yet)? (?:been )?(?:done|run|called|made|committed)|should(?:n't| not) have|not (?:a |an |any |the )?(?:real|valid|true|actual|commit|backed)|no (?:agent|commit) (?:ran|was|were|exists?|has)\b)/i;
// Kept to words that deny the thing itself: a plain "not" nearby ("tests did not regress") must not
// excuse a made-up report.

const sentences = (text) => String(text || '').split(/(?<=[.!?:;])[*_`"')\]]*\s+|\n+/).filter(s => s.trim());

/** True when every passage of `text` that matches `re` (a sentence, read with the one after it) denies it. Pure. */
export function deniedEverywhere(text, re) {
  const s = sentences(text);
  let seen = false;
  for (let i = 0; i < s.length; i++) {
    if (!re.test(s[i])) continue;
    seen = true;
    if (!DENIAL_RE.test(s[i]) && !DENIAL_RE.test(s[i + 1] || '')) return false;
  }
  return seen;
}

/** The commit ids an answer names: 7–40 hex characters in backticks, with a digit and a letter. Unique, in order. Pure. */
export function commitIdsIn(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/`([0-9a-f]{7,40})`/g)) {
    const id = m[1];
    if (/\d/.test(id) && /[a-f]/.test(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

/** The commit ids an answer names as commits — not those it says do not exist (deniedEverywhere()). Pure. */
export function claimedCommitIds(text) {
  return commitIdsIn(text).filter(id => !deniedEverywhere(text, new RegExp(`\`${id}\``)));
}

/** The agents an answer says did the work ("Coder Solo did the work", "the work was done by Lead") — not in a passage that denies it. → names, as given. Pure. */
export function agentWorkClaims(text, names = []) {
  const t = String(text || '').replace(/[*_`]/g, '');
  return names.filter(Boolean).filter(n => {
    const name = esc(n);
    const res = [
      new RegExp(`\\b${name}\\b(?: agent)?,? (?:did|has done|had done|finished|completed) (?:the|this|that|all the|all of the) (?:work|job|task)\\b`, 'i'),
      new RegExp(`\\b(?:work|job|task) (?:was|has been|is) (?:done|finished|completed) by (?:the )?${name}\\b`, 'i'),
    ];
    return res.some(re => re.test(t) && !deniedEverywhere(t, re));
  });
}

const gitHas = (folder, id) => new Promise((res) => execFile('git', ['cat-file', '-e', `${id}^{commit}`], { cwd: folder, timeout: 5000 }, (err) => res(!err)));

/** The ids among `ids` that are no commit in `folder` (at most 20 asked; a folder that is no repository knows none). */
export async function unknownCommits(ids, folder, { has = gitHas } = {}) {
  const out = [];
  for (const id of (ids || []).slice(0, 20)) if (!(await has(folder, id))) out.push(id);
  return out;
}

/**
 * The page's check of stored answers. `answers`: [{ i, text, agentCalled }] (agentCalled: the turn
 * used the agent tool). → [{ i, unknownCommits, agents }] for the answers with something to say.
 */
export async function checkAnswers(answers, { folder, names = [], has } = {}) {
  const out = [];
  for (const a of (answers || []).slice(0, 200)) {
    const ids = claimedCommitIds(a?.text);
    const unknown = folder && ids.length ? await unknownCommits(ids, folder, has ? { has } : {}) : [];
    const agents = a?.agentCalled ? [] : agentWorkClaims(a?.text, names);
    if (unknown.length || agents.length) out.push({ i: a.i, unknownCommits: unknown, agents });
  }
  return out;
}

/**
 * The objection to a final answer of the chat, before it is shown (the agents plugin's answerCheck;
 * tools/index.js checkAnswer()) — else null. Only for a turn that called no agent: the answer says
 * an agent did the work, or names a commit id that is no commit in the project while speaking of an
 * agent. `names`: the agents the chat is offered; `agentCalled`: the turn used the agent tool.
 * → { reason, message } | null.
 */
export async function answerObjection(content, { names = [], agentCalled = false, folder = '', has } = {}) {
  if (agentCalled || !names.length) return null;
  const agents = agentWorkClaims(content, names);
  const t = String(content || '');
  const speaksOfAgent = names.some(n => new RegExp(`\\b${esc(n)}\\b`, 'i').test(t));
  const unknown = folder && speaksOfAgent ? await unknownCommits(claimedCommitIds(t), folder, has ? { has } : {}) : [];
  if (!agents.length && !unknown.length) return null;
  const what = [
    agents.length ? `you wrote that ${agents.join(' and ')} did the work, but no agent was called in this turn` : '',
    unknown.length ? `${unknown.map(c => `\`${c}\``).join(', ')} ${unknown.length === 1 ? 'is not a commit' : 'are not commits'} in the project` : '',
  ].filter(Boolean).join('; and ');
  return {
    reason: agents.length ? 'agent-not-called' : 'unknown-commit',
    message: `STOP — ${what}. Nothing in your answer that an agent is said to have done has happened: no code was changed, no test was run, nothing was committed. `
      + 'If the user asked for that work, call the agent tool now with the whole task. If you do not call it, answer again and say plainly that the work has NOT been done. '
      + 'Never give a commit id, a test result or a verdict that is not in a tool result of this turn.',
  };
}

/** The warning lines for one checked answer. Pure. */
export function claimLines({ unknownCommits: ids = [], agents = [] } = {}) {
  const lines = [];
  if (agents.length) lines.push(`⚠ No agent ran in this turn: "${agents.join(', ')} did the work" is not backed by any run. Ask for the work again, and look for the "Agents" lines under the answer.`);
  if (ids.length) lines.push(`⚠ ${ids.map(c => `\`${c}\``).join(', ')} ${ids.length === 1 ? 'is not a commit' : 'are not commits'} in this project: what this answer says was committed there is not.`);
  return lines;
}
