/**
 * Project settings: the folder the chat works in (the Project button / source_project) and a test
 * command per folder, kept in data/projects.json so a restart does not lose them.
 *
 *   { "current": "/home/me/mdcheck",
 *     "projects": { "/home/me/mdcheck": { "test": "npm test" }, "/home/me/app": { "test": "crystal spec" } } }
 *
 * Why (2026-12-12): the folder lived in memory only — every source edit under `npm run dev` put the
 * chat back on SOURCE_DIR, and in mdcheck run 16 it found the real project only because the app's own
 * notes named ~/mdcheck. And a test command stored on an agent followed it into other projects
 * (Lead's `npm test` in a Python folder); a folder's command belongs to the folder.
 *
 * Imports nothing from the app (config.js reads it at startup). Sync and small: read on each use.
 */
import { readFileSync, writeFileSync, renameSync, mkdirSync, statSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

export const PROJECTS_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'projects.json');
export const MAX_TEST_CHARS = 300;

const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const key = (dir) => (dir ? resolve(String(dir)) : '');
const oneLine = (s) => String(s ?? '').replace(/[\r\n]+/g, ' ').trim();

/** The stored settings, cleaned: { current, projects: { [folder]: { test } } }. Never throws. */
export function readProjects(file = PROJECTS_FILE) {
  let raw = {};
  try { raw = JSON.parse(readFileSync(file, 'utf-8')) || {}; } catch {}
  const projects = {};
  for (const [dir, v] of Object.entries(raw.projects && typeof raw.projects === 'object' ? raw.projects : {})) {
    const test = oneLine(v?.test).slice(0, MAX_TEST_CHARS);
    if (dir && test) projects[key(dir)] = { test };
  }
  return { current: typeof raw.current === 'string' && raw.current ? key(raw.current) : '', projects };
}

function writeProjects(data, file) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  renameSync(tmp, file);
}

/** The folder to start on: the saved one while it still exists, else SOURCE_DIR. */
export function startFolder(envDir, file = PROJECTS_FILE) {
  const { current } = readProjects(file);
  return current && isDir(current) ? current : (envDir || '');
}

/** Remember the folder the chat works in now. */
export function saveCurrent(dir, file = PROJECTS_FILE) {
  const data = readProjects(file);
  data.current = key(dir);
  writeProjects(data, file);
}

/** The test command saved for a folder, or ''. */
export function savedTest(dir, file = PROJECTS_FILE) {
  return dir ? readProjects(file).projects[key(dir)]?.test || '' : '';
}

/** Save (or with '' remove) a folder's test command. → the command as stored. */
export function saveTest(dir, command, file = PROJECTS_FILE) {
  if (!dir) throw new Error('No project folder');
  const test = oneLine(command);
  if (test.length > MAX_TEST_CHARS) throw new Error(`A test command has at most ${MAX_TEST_CHARS} characters.`);
  const data = readProjects(file);
  if (test) data.projects[key(dir)] = { test };
  else delete data.projects[key(dir)];
  writeProjects(data, file);
  return test;
}

/**
 * A folder's test command and where it comes from (pure apart from the reads):
 * 'project' (set on the Project button) → 'env' (SOURCE_TEST, only for the folder SOURCE_DIR names) →
 * 'detected' (worked out from the folder by `detect(dir)`) → null.
 */
export function testFor(dir, { envDir = '', envTest = '', detect = () => null, file = PROJECTS_FILE } = {}) {
  if (!dir) return { command: null, source: null };
  const saved = savedTest(dir, file);
  if (saved) return { command: saved, source: 'project' };
  if (envTest && envDir && key(dir) === key(envDir)) return { command: envTest, source: 'env' };
  const found = detect(dir);
  return found ? { command: found, source: 'detected' } : { command: null, source: null };
}
