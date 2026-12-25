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

/** The commit ids an answer names: 7–40 hex characters in backticks, with a digit and a letter. Unique, in order. Pure. */
export function commitIdsIn(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/`([0-9a-f]{7,40})`/g)) {
    const id = m[1];
    if (/\d/.test(id) && /[a-f]/.test(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

/** The agents an answer says did the work ("Coder Solo did the work", "the work was done by Lead"). → names, as given. Pure. */
export function agentWorkClaims(text, names = []) {
  const t = String(text || '').replace(/[*_`]/g, '');
  return names.filter(Boolean).filter(n => {
    const name = esc(n);
    return new RegExp(`\\b${name}\\b(?: agent)?,? (?:did|has done|had done|finished|completed) (?:the|this|that|all the|all of the) (?:work|job|task)\\b`, 'i').test(t)
      || new RegExp(`\\b(?:work|job|task) (?:was|has been|is) (?:done|finished|completed) by (?:the )?${name}\\b`, 'i').test(t);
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
    const ids = commitIdsIn(a?.text);
    const unknown = folder && ids.length ? await unknownCommits(ids, folder, has ? { has } : {}) : [];
    const agents = a?.agentCalled ? [] : agentWorkClaims(a?.text, names);
    if (unknown.length || agents.length) out.push({ i: a.i, unknownCommits: unknown, agents });
  }
  return out;
}

/** The warning lines for one checked answer. Pure. */
export function claimLines({ unknownCommits: ids = [], agents = [] } = {}) {
  const lines = [];
  if (agents.length) lines.push(`⚠ No agent ran in this turn: "${agents.join(', ')} did the work" is not backed by any run. Ask for the work again, and look for the "Agents" lines under the answer.`);
  if (ids.length) lines.push(`⚠ ${ids.map(c => `\`${c}\``).join(', ')} ${ids.length === 1 ? 'is not a commit' : 'are not commits'} in this project: what this answer says was committed there is not.`);
  return lines;
}
