/**
 * The verdict an agent After a report-only one (Closer after Tester) gives on its first line:
 * DONE — the work is checked and settled (its report branches can go) — or NOT DONE — something
 * fails (the branch with the failing tests stays, for the fix to bring them in). Anything else is
 * no verdict, and the report branch is left for the user. Markdown around the word is ignored
 * (**DONE**, # NOT DONE, `DONE:`). → 'done' | 'not-done' | null. Pure.
 */
export function reportVerdict(answer) {
  const first = String(answer || '').split('\n').map(l => l.trim()).find(Boolean) || '';
  const line = first.replace(/^[#>*_`\s-]+/, '').toUpperCase();
  if (/^NOT\s+DONE\b/.test(line)) return 'not-done';
  if (/^DONE\b/.test(line)) return 'done';
  return null;
}

/** What the caller is told about the report branch on each verdict (and with none). Pure. */
export function reportNote(verdict, agentName, branch) {
  if (verdict === 'not-done') {
    return `NOT in the project: ${agentName}'s failing tests are on branch ${branch} only, and are not part of the project or its test count. They come in only with their fix: the Coder that fixes them merges that branch first (source_git merge ${branch}), sees them fail, then fixes the code. Never bring them in without the fix.`;
  }
  return `NOT in the project: ${agentName}'s files were not brought into it (report only). They are on branch ${branch} only, and its tests are not part of the project or its test count. Bringing them in is the user's decision: name the branch in your reply and ask. Do not send an agent to merge, copy or wire them in.`;
}
