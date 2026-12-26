// Live data files that start as a copy of a shipped default (2026-12-26). Until then
// data/prompts.json, templates.json, sessions.json and tasks.json were tracked by git and rewritten
// by the running app, so using the app left the project with uncommitted changes — and a Tester
// check of an agent working on this project ended in no verdict over data/sessions.json.
// Now defaults/ is tracked and data/ is not: a file missing from data/ is copied from defaults/ at
// startup. A file that is there is never touched, not even an empty list (the user deleted them all).
import { existsSync, mkdirSync, copyFileSync, constants } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_DATA_FILES = ['prompts.json', 'templates.json', 'sessions.json', 'tasks.json'];

/** Copies each default that data/ does not have yet. → the names copied. */
export function seedDataDefaults({ dataDir = join(ROOT, 'data'), defaultsDir = join(ROOT, 'defaults'), files = DEFAULT_DATA_FILES } = {}) {
  const copied = [];
  for (const name of files) {
    const from = join(defaultsDir, name), to = join(dataDir, name);
    if (existsSync(to) || !existsSync(from)) continue;
    try {
      mkdirSync(dataDir, { recursive: true });
      copyFileSync(from, to, constants.COPYFILE_EXCL);
      copied.push(name);
    } catch { /* it appeared meanwhile, or cannot be written: the app starts with an empty list */ }
  }
  return copied;
}
