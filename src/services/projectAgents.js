// Where a project's agents live, and the note the chat gets when a project has none (dev4,
// 2026-12-12). Plain fs only, so the source tools and the server can use it without importing the
// agent store (services/agents.js re-exports what it needs from here).
import { readdirSync } from 'fs';
import { join, resolve } from 'path';
import { homedir } from 'os';

export const PROJECT_AGENTS_DIR = join('.lumispec', 'agents');

const expand = (p) => { const s = String(p ?? '').trim(); return s === '~' ? homedir() : s.startsWith('~/') ? join(homedir(), s.slice(2)) : s; };

/** The agents folder of project `dir`, or null with no project. Pure. */
export function agentsFolderOf(dir) {
  const d = expand(dir);
  return d ? join(resolve(d), PROJECT_AGENTS_DIR) : null;
}

/** How many agent files the project has (its .lumispec/agents/*.md); 0 when the folder is missing. */
export function countProjectAgents(dir) {
  const folder = agentsFolderOf(dir);
  if (!folder) return 0;
  try { return readdirSync(folder).filter(f => /^[a-z0-9][a-z0-9-]*\.md$/.test(f)).length; } catch { return 0; }
}

/** What the chat and the user are told about a project with no agents. Pure. */
export function noAgentsNote(dir) {
  return `This project (${resolve(expand(dir))}) has no agents yet. They live in its ${PROJECT_AGENTS_DIR} folder: the user can set them up in the Agents panel ("Set up agents for this project").`;
}

/** The note for project `dir` when it has no agents, else null. */
export function agentsNoteFor(dir) {
  return dir && countProjectAgents(dir) === 0 ? noAgentsNote(dir) : null;
}
