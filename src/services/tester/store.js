/**
 * The last check per project and checked agent, kept for the next one (decision 9: a re-check runs
 * the previous failures again, and reports passes-before only for them). data/tester/<key>.json —
 * app data, never in the project. One file each, overwritten; a missing or unreadable one is no
 * previous check.
 */
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'fs';
import { join, dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { createHash } from 'crypto';

export const TESTER_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'data', 'tester');

/** The file for a project folder and a checked agent. Pure. */
export function storeKey(folder, owner) {
  return createHash('sha1').update(`${resolve(folder)}\0${owner || ''}`).digest('hex').slice(0, 16);
}

export function createStore(dir = TESTER_DIR) {
  const file = (folder, owner) => join(dir, `${storeKey(folder, owner)}.json`);
  return {
    load(folder, owner) {
      try { return JSON.parse(readFileSync(file(folder, owner), 'utf-8')); } catch { return null; }
    },
    save(folder, owner, record) {
      try {
        mkdirSync(dir, { recursive: true });
        const f = file(folder, owner);
        writeFileSync(`${f}.tmp`, JSON.stringify({ folder: resolve(folder), owner, ...record }, null, 1));
        renameSync(`${f}.tmp`, f);
        return true;
      } catch { return false; }
    },
  };
}
