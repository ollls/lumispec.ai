/**
 * The open check of a project (2026-12-20): the newest Tester check stored for the project, when it
 * is NOT DONE and not dismissed. It is the project's continuation point — after a restart, a new
 * conversation or a switch to another project and back:
 *  - every later check in the project runs its failing checks again, whichever agent is checked
 *    (index.js, via previousFailures);
 *  - the Agents panel shows it with Continue / Dismiss, and the chat's NOT DONE block has Continue
 *    (routes/agents.js GET /open, POST /open/dismiss);
 *  - the chat is told of it in the agents' promptTail (openNote), so a typed "continue" finds it.
 * Why: in nc003 a check stopped NOT DONE at the chat's agent-round limit; in a new conversation
 * "continue" went to Lead, which ran the suites in master (all passing) and never saw the failing
 * checks on the Tester's report branch; the Tester, keyed by the checked agent, ran no earlier
 * failures, and the turn ended DONE with the three faults still in the program.
 *
 * A project is known by its first commit (it survives a moved or renamed folder), the folder path
 * when it has none. Records are app data (data/tester/), never in the project.
 */
import { execFileSync } from 'child_process';
import { resolve } from 'path';
import { finalRows } from './ledger.js';

/** The project's identity from `git rev-list --max-parents=0 HEAD` output: its first root commit, or ''. Pure. */
export function rootOf(stdout) {
  return String(stdout || '').split('\n').map(s => s.trim()).filter(Boolean).sort()[0] || '';
}

/** The Tester's workspace (and report branch) name for a checked agent: tester-<slug>. Pure. */
export function testerWorkspaceId(owner) {
  const slug = String(owner || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  return slug ? `tester-${slug}` : 'tester';
}

/**
 * The report branch of a check stored before branches were kept: the agent's newest
 * report/tester-<slug>-<time> made no later than the check (a minute's leeway). → name | null. Pure.
 */
export function branchOf(record, branches) {
  if (record?.branch) return record.branch;
  if (!record?.at || !record.owner) return null;
  const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const limit = stamp(Date.parse(record.at) + 60000);
  const prefix = `report/${testerWorkspaceId(record.owner)}-`;
  const mine = (branches || []).filter(b => b.startsWith(prefix) && /^\d{8}-\d{6}$/.test(b.slice(prefix.length)) && b.slice(prefix.length) <= limit).sort();
  return mine.at(-1) || null;
}

/** The project's report branches, synchronously; [] when git fails. */
export function reportBranchesSync(folder) {
  try {
    return execFileSync('git', ['for-each-ref', '--format=%(refname:short)', 'refs/heads/report/'], { cwd: folder, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).split('\n').map(s => s.trim()).filter(Boolean);
  } catch { return []; }
}

/** The open check with its branch filled in for a check stored before branches were kept. */
export function withBranch(record, folder) {
  if (!record || record.branch) return record;
  const branch = branchOf(record, reportBranchesSync(folder));
  return branch ? { ...record, branch } : record;
}

const idCache = new Map();   // folder → { head, id }: HEAD changes rarely, the root never

/** The project id of a folder, synchronously (promptTail): '' when it is not a git repository with a commit. */
export function projectIdSync(folder) {
  if (!folder) return '';
  const run = (args) => execFileSync('git', args, { cwd: folder, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 });
  try {
    const head = run(['rev-parse', 'HEAD']).trim();
    const hit = idCache.get(folder);
    if (hit && hit.head === head) return hit.id;
    const id = rootOf(run(['rev-list', '--max-parents=0', 'HEAD']));
    idCache.set(folder, { head, id });
    return id;
  } catch { return ''; }
}

/** The project id through a tool-style git runner (`git(cwd, args)` → { ok, stdout }). */
export async function projectIdOf(git, folder) {
  const r = await git(folder, ['rev-list', '--max-parents=0', 'HEAD']).catch(() => null);
  return r?.ok ? rootOf(r.stdout) : '';
}

/** Does a stored check belong to this project? By id when both have one, else by folder. Pure. */
export function ofProject(record, { folder, project }) {
  if (!record) return false;
  if (project && record.project) return record.project === project;
  return !!folder && record.folder === resolve(folder);
}

/**
 * Does a later check close an earlier NOT DONE? When it is of the same agent (its own re-check, or a
 * Dismiss), or when it ran every failing command of the earlier one again (index.js does that for
 * every check since this change). A check of another agent that never ran them — Lead's DONE in
 * nc003, made before this change — closes nothing. Pure.
 */
export function closes(later, open) {
  if (later.owner === open.owner) return true;
  const failing = failingOf(open).filter(f => f.command);
  const ran = new Set((later.ledger?.earlier || []).map(o => `${o.row}\0${o.command}`));
  return failing.length > 0 && failing.every(f => ran.has(`${f.req}\0${f.command}`));
}

/** The project's open check: the newest NOT DONE, not dismissed, that no later check closed; else null. Pure. */
export function openCheck(records, where) {
  const mine = (records || []).filter(r => ofProject(r, where)).sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  for (let i = 0; i < mine.length; i++) {
    const c = mine[i];
    if (c.verdict !== 'not-done' || c.dismissed) continue;
    if (!mine.slice(0, i).some(later => closes(later, c))) return c;
  }
  return null;
}

/** The rows of an open check that did not pass: { req, command, earlier }. Pure. */
export function failingOf(record) {
  if (!record?.ledger) return [];
  return finalRows(record.ledger).filter(r => r.status !== 'pass').map(r => ({ req: r.id, ...(r.command ? { command: r.command } : {}), ...(r.earlier ? { earlier: true } : {}) }));
}

/**
 * Is the open check the user's to settle, with nothing for an agent to fix? When every row that did
 * not pass either passed only after its test changed, or had a check broken by itself (hint.js: both
 * hints say "do not send an agent"). 2026-12-24, tmp1: such a hint was still sent by Continue under
 * "call Coder Solo again with this hint as it is", and the chat did. Pure.
 */
export function forUserOnly(record) {
  if (!record?.ledger) return false;
  const bad = finalRows(record.ledger).filter(r => r.status !== 'pass');
  return bad.length > 0 && bad.every(r => r.status === 'changed-after-fail' || r.broken);
}

/** What the panel and the API show of an open check. Pure. */
export function openSummary(record) {
  if (!record) return null;
  return { owner: record.owner || null, at: record.at || null, failing: failingOf(record), branch: record.branch || null, request: record.request || null, ...(forUserOnly(record) ? { forUser: true } : {}) };
}

const ids = (record) => [...new Set(failingOf(record).map(f => f.req))].join(', ');

/** The hint to pass on: the stored one, or one built from the failing checks for a check stored before hints were kept. Pure. */
export function hintOf(record) {
  if (record?.hint) return record.hint;
  const f = failingOf(record);
  const lines = [`NOT DONE — ${f.length} check${f.length === 1 ? '' : 's'} did not pass.`, ...f.map(x => `- ${x.req}${x.command ? `: \`${x.command}\` must exit 0` : ''}`)];
  if (record?.branch) lines.push(`Merge branch ${record.branch} first (source_git merge ${record.branch}): it holds the Tester's tests.`);
  lines.push('Fix the program, never these tests.');
  if (record?.request) lines.push(`## The original request (what was asked — the checks are against it)\n${record.request}`);
  return lines.join('\n');
}

/** The chat message the Continue button sends. Pure. */
export function continueMessage(record) {
  if (forUserOnly(record)) return `The open check in this project has nothing for an agent to fix: do not call ${record.owner}. Tell me what it needs from me, from the hint below.\n\n${hintOf(record)}`;
  return `Continue the open check in this project: call ${record.owner} again with this hint as it is.\n\n${hintOf(record)}`;
}

/**
 * The promptTail note while the current project has an open check. Deterministic (no time in it):
 * it changes only when a check's verdict does, so the KV prefix before it is untouched. Pure.
 */
export function openNote(record) {
  if (!record?.owner) return '';
  if (forUserOnly(record)) return `## Open check in this project\n${record.owner}'s last check by the Tester is NOT DONE (${ids(record) || 'see the hint'}), with nothing for an agent to fix. When the user asks to continue, or to finish or fix the open work, do not call ${record.owner}: tell the user what the hint asks of them.\n\n${hintOf(record)}`;
  return `## Open check in this project\n${record.owner}'s last check by the Tester is NOT DONE (${ids(record) || 'see the hint'})${record.branch ? `; its tests are on branch ${record.branch}, not in the project` : ''}. When the user asks to continue, or to finish or fix the open work, call ${record.owner} with this hint as it is — do not look for the work yourself:\n\n${hintOf(record)}`;
}
