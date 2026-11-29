// Mail: the account's address and app password, kept in the app's own `.env` (docs/MAIL.md,
// "Credentials") as MAIL_USER / MAIL_PASSWORD — next to the other keys, written by the Mail card
// so the user does not edit the file by hand (they may: the card shows what the file holds).
//
// The password must never come back to the browser — applets share the app's origin and can read
// GET /api/plugins — so it is not in data/plugins.json: the card's configChanged() hook moves it
// here and blanks the field before that file is written. source_read returns `.env` with its
// values hidden (services/secretFiles.js); a command the user approves, or Autorun runs, can
// still open the file, like every other key in it.
//
// Only the two MAIL_ lines are ever touched: every other line of `.env` is written back as it was.
// The file is read on each use (no restart after a card edit), and the two variables are removed
// from this process's environment so that tool subprocesses (`run_python`, `source_run`) do not
// inherit the password the way they would any other `.env` entry.

import { readFileSync, writeFileSync, renameSync, lstatSync } from 'fs';
import { resolve } from 'path';
import { parse } from 'dotenv';
import '../config.js'; // dotenv has loaded `.env` into process.env before the two lines below

export const ENV_FILE = resolve('.env'); // same file config.js loads: the working directory's
const USER = 'MAIL_USER';
const PASSWORD = 'MAIL_PASSWORD';
const HEADER = '# Mail card (Plugins panel). Written by the app — MAIL_PASSWORD is a Google app password.';

delete process.env[USER];
delete process.env[PASSWORD];

function readText(file) {
  try { return readFileSync(file, 'utf-8'); } catch { return ''; }
}

/** { user, password } as the file holds them ('' when absent). */
export function readAccount(file = ENV_FILE) {
  const env = parse(readText(file));
  return { user: (env[USER] || '').trim(), password: env[PASSWORD] || '' };
}

export const readPassword = (file = ENV_FILE) => readAccount(file).password;
export const hasPassword = (file = ENV_FILE) => !!readAccount(file).password;

/** A value as dotenv reads it back unchanged: bare when simple, else in the first quote it does not contain. */
function formatValue(value) {
  if (/^[A-Za-z0-9@._+-]*$/.test(value)) return value;
  for (const q of ["'", '"', '`']) {
    if (!value.includes(q) && !(q === '"' && value.includes('\\'))) return `${q}${value}${q}`;
  }
  throw new Error('This value cannot be stored: it contains all three kinds of quote.');
}

const lineOf = (key) => new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`);

/**
 * `.env` text with the given keys set (string) or removed (null). A key's existing line is
 * replaced where it stands; a new key is appended under one comment line. Pure.
 */
export function setEnvLines(text, updates) {
  let lines = String(text ?? '').split('\n');
  if (lines.at(-1) === '') lines.pop();
  const add = [];
  for (const [key, value] of Object.entries(updates)) {
    const re = lineOf(key);
    const at = lines.findIndex(l => re.test(l));
    lines = lines.filter((l, i) => i === at || !re.test(l)); // a repeated key would win over ours
    const next = value === null ? null : `${key}=${formatValue(value)}`;
    const i = lines.findIndex(l => re.test(l));
    if (i >= 0) { if (next === null) lines.splice(i, 1); else lines[i] = next; }
    else if (next !== null) add.push(next);
  }
  if (add.length) {
    if (!lines.includes(HEADER)) { if (lines.length && lines.at(-1) !== '') lines.push(''); lines.push(HEADER); }
    lines.push(...add);
  }
  // Both lines gone: the comment that introduced them goes too.
  if (lines.at(-1) === HEADER) { lines.pop(); if (lines.at(-1) === '') lines.pop(); }
  return `${lines.join('\n')}\n`;
}

function update(updates, file) {
  for (const v of Object.values(updates)) {
    if (v !== null && /[\r\n]/.test(v)) throw new Error('The value contains a line break.');
  }
  const before = readText(file);
  const after = setEnvLines(before, updates);
  // Proof before anything is replaced: the new text reads back as asked, and every other
  // variable still has the value it had.
  const was = parse(before), now = parse(after);
  for (const [k, v] of Object.entries(updates)) {
    if ((now[k] ?? null) !== v) throw new Error(`Could not store ${k} in ${file}.`);
  }
  for (const k of new Set([...Object.keys(was), ...Object.keys(now)])) {
    if (!(k in updates) && was[k] !== now[k]) throw new Error(`Refusing to write ${file}: ${k} would change.`);
  }
  let info = null;
  try { info = lstatSync(file); } catch { /* no file yet */ }
  if (info?.isSymbolicLink()) { writeFileSync(file, after); return; } // keep the link, write its target
  const tmp = `${file}.mail-tmp`;
  writeFileSync(tmp, after, { mode: info ? info.mode & 0o777 : 0o600 });
  renameSync(tmp, file);
}

/** Stores the address and/or the password; a key left out is not touched. */
export function writeAccount({ user, password } = {}, file = ENV_FILE) {
  const updates = {};
  if (user !== undefined) updates[USER] = String(user).trim() || null;
  if (password !== undefined) {
    if (!String(password)) throw new Error('The password is empty.');
    updates[PASSWORD] = String(password);
  }
  if (Object.keys(updates).length) update(updates, file);
}

/** Removes the password line; the address stays. */
export function forgetPassword(file = ENV_FILE) {
  if (hasPassword(file)) update({ [PASSWORD]: null }, file);
}
