/**
 * What the caller is told about a Report only agent's branch: its files were not brought into the
 * project, and bringing them in is the user's decision. Until 2026-12-18 an After agent with Replace
 * on (Closer after a Tester template) answered DONE / NOT DONE on its first line and the runner
 * settled the branch from it (reportVerdict, settleReport); the sealed Tester replaced that protocol
 * (services/tester/, docs/dev/AGENTS_DESIGN.md). Pure.
 */
export function reportNote(agentName, branch) {
  return `NOT in the project: ${agentName}'s files were not brought into it (report only). They are on branch ${branch} only, and its tests are not part of the project or its test count. Bringing them in is the user's decision: name the branch in your reply and ask. Do not send an agent to merge, copy or wire them in.`;
}
