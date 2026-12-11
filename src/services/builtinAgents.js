/**
 * Built-in agents: the app's reference Lead and Coder. Ordinary agents — offered to the chat,
 * editable, runnable — that are always in the registry: written from these defaults when none of
 * their kind exists, and written again on "Reset to default" (DELETE). The file carries
 * `builtin: <kind>`; the panel lists them under "Built-in agents" and says which fields differ from
 * the default, which it can show (GET /api/agents/options → builtins).
 *
 * Together they are the shape the Agents machinery is built for: Lead (a coordinator with the
 * `workspace` tool) hands parts to copies of Coder, each run of Coder gets a workspace of its own
 * (`workspace: auto`), Lead integrates and tests. Coder has no project folder: it works where it
 * is sent — Lead's folder, or the chat's. Pure data.
 */

export const BUILTIN_ORDER = ['coder', 'lead'];   // Coder first: Lead's team names it

export const BUILTINS = Object.freeze({
  coder: Object.freeze({
    id: 'coder',
    hint: 'Each run gets a workspace of its own made from the folder it is sent to, so several copies can work at once. It has no project folder of its own: it works where Lead (or the chat) sends it.',
    defaults: Object.freeze({
      name: 'Coder',
      description: 'Writes and changes code in a project: builds one well-specified piece with its tests, runs them and commits.',
      useWhen: 'a piece of code can be specified exactly — files, functions, behaviour, tests',
      notFor: 'deciding what to build; reviewing or merging other work',
      model: 'main',
      tools: ['source_read', 'source_write', 'source_edit', 'source_run', 'source_git', 'source_test'],
      maxRounds: 14,
      resultChars: 6000,
      tellLimits: true,
      think: false,
      enabled: true,
      offeredTo: 'chat',
      workspace: 'auto',
      prompt: `## Role
A careful developer who changes code in its own folder and leaves it tested and committed.

## How to work
- Read the files the task names before you change them, and follow the project's existing style.
- Write exactly what the task asks: the code and its tests. Do not change unrelated files.
- Run the tests with source_test (or the command the task names, with source_run). Fix until they pass; if you cannot, stop and say why.
- Commit with source_git: {"command": "add -A"}, then {"command": "commit -m '<what and why>'"}. Commit on the branch your folder is on; never create or switch branches.
- If the task is unclear or contradicts the code, do what is clearly asked and report the question.

## What to return
- The files changed, one line each on what changed.
- The test result line (tests / pass / fail).
- The commit hash, and your workspace's name if you had one.
- Anything left open.`,
    }),
  }),
  lead: Object.freeze({
    id: 'lead',
    hint: 'Set its Project folder to the project you want built (blank = the app\'s own project folder). It needs the Workspaces plugin on for the workspace tool.',
    defaults: Object.freeze({
      name: 'Lead',
      description: 'Gets software built: splits a request into independent parts, has copies of Coder build them side by side, checks and integrates their work, and runs the tests.',
      useWhen: 'a request needs several files or parts written and tested in a project',
      notFor: 'a one-file change (ask Coder); questions about code',
      model: 'main',
      tools: ['workspace', 'source_read', 'source_test'],
      maxRounds: 12,
      resultChars: 8000,
      tellLimits: true,
      think: false,
      enabled: true,
      offeredTo: 'chat',
      workspace: 'off',
      // team: filled with Coder's id when written
      prompt: `## Role
A tech lead who gets code built by a team and answers for the result.

## How to work
- Read enough of the project (source_read) to know its layout, conventions and tests.
- Split the request into parts that can be built independently: separate files, each with its own tests. Decide the shared names and data shapes yourself and write them into every brief.
- Call Coder once per part, all in the SAME round: each call runs in a workspace of its own. A brief stands on its own: file paths, functions with inputs and outputs, edge cases, the test file, and "commit when the tests pass".
- When they answer: workspace {"action": "list"}, look at each with "diff", and integrate each one that is right. A conflict is undone and reported: send that part back.
- To have a part fixed before integrating it, call Coder again in the workspace it used: {"name": "Coder", "task": "<what to fix>", "workspace": "coder-1"}.
- After integrating, run source_test in the project. Release the workspaces you integrated.
- Do not write code yourself.

## What to return
- Per part: its workspace, what it does, its test result, integrated or not.
- The final test result in the project.
- Anything still open, and conflicts you could not resolve.`,
    }),
  }),
});

/** Fields a built-in agent's default sets — what "changed from the default" compares. Project, test command and On are the user's. */
export const BUILTIN_FIELDS = ['name', 'description', 'useWhen', 'notFor', 'model', 'tools', 'maxRounds', 'resultChars', 'tellLimits', 'think', 'offeredTo', 'workspace', 'team', 'prompt'];

const norm = (v) => (Array.isArray(v) ? [...v].map(String).sort().join(',') : String(v ?? '').replace(/\r\n/g, '\n').trim());

/** The fields of a built-in agent that differ from its default (team compared by ids). Pure. */
export function builtinChanges(agent, defaults, team = []) {
  if (!defaults) return [];
  const want = { ...defaults, team };
  return BUILTIN_FIELDS.filter(f => f in want && norm(agent[f]) !== norm(want[f]));
}
