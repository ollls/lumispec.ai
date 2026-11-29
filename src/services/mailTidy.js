// Mail clean-up (docs/MAIL.md, "Clean-up"): keep personal letters, move the rest to Trash.
//
// The sorting is done by code over each letter's sender, flags and a few technical headers — not
// by a model reading 37,000 letters. Measured on the user's inbox 2026-11-28 (37,184 letters):
// 94% carry a machine mark, 3% are personal by the rule, 3% (284 senders) need a person's call.
//
//   keep    starred · answered by the user · from the user's own address ·
//           no machine mark AND (the user has written to the sender · the sender is at a
//           personal mail service)
//   remove  any machine mark — a mailing-list / bulk header, a sending-service marker
//           (Feedback-ID and the like), or an automated address (noreply@…) — from a sender the
//           user has never written to
//   review  a machine mark from someone the user has written to · the rest: no machine mark,
//           unknown sender at a company or own domain. Moved only when the user names the sender
//           in a clean-up step, never by an unfiltered one.
//
// There are no lists of senders to maintain (there were until 2026-11-29: a "keep" and a "remove"
// list, 65 and 223 entries after the first clean-up. The user's verdict: managing lists is too
// much, and a sender on the remove list would have had their future mail swept into the next
// batch). What the user wants gone beyond the rule they name in that one step; what they want
// kept they star in their mail program.
//
// A scan reads envelopes and headers only (no letter text) and stores, per letter, its uid, sender,
// date and those marks. Removing is a MOVE to the account's Trash folder — nothing is expunged,
// Gmail empties Trash after 30 days — and every move is written to an operations log with the
// letters' new uids in Trash, which is what `undo` moves back.

import { readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync, statSync } from 'fs';
import { resolve, join } from 'path';
import { fileURLToPath } from 'url';
import { withClient, providerOf, summarizeMessage } from './mail.js';

export const DATA_DIR = resolve(fileURLToPath(new URL('../../data/mail-tidy', import.meta.url)));
export const SCAN_MAX_AGE_MS = 24 * 60 * 60 * 1000; // a clean-up acts only on a scan this fresh
export const DEFAULT_BATCH = 5000;
export const MIN_BATCH = 100;
export const MAX_BATCH = 50_000;
const MOVE_CHUNK = 500;
const LONG_TIMEOUT_MS = 15 * 60 * 1000;

export const clampBatch = (n) => Math.min(MAX_BATCH, Math.max(MIN_BATCH, Math.round(Number(n)) || DEFAULT_BATCH));

// ── Marks (pure) ──

export const BIT = { list: 1, service: 2, robot: 4, answered: 8, starred: 16, unread: 32, known: 64, personalHost: 128, fromMe: 256, labeled: 512 };
const MACHINE = BIT.list | BIT.service | BIT.robot;

export const SCAN_HEADERS = [
  'list-unsubscribe', 'list-id', 'precedence', 'auto-submitted',
  'feedback-id', 'x-ses-outgoing', 'x-mailgun-sid', 'x-sg-eid', 'x-mandrill-user', 'x-mc-user', 'x-campaign', 'x-sfmc-stack', 'x-msfbl', 'x-csa-complaints', 'x-report-abuse', 'x-entity-id',
];
const LIST_RE = /\n(?:list-unsubscribe|list-id):|\nprecedence:\s*(?:bulk|list|junk)|\nauto-submitted:\s*auto/;
const SERVICE_RE = /\n(?:feedback-id|x-ses-outgoing|x-mailgun-sid|x-sg-eid|x-mandrill-user|x-mc-user|x-campaign|x-sfmc-stack|x-msfbl|x-csa-complaints|x-report-abuse|x-entity-id):/;
const ROBOT_RE = /(^|[._+-])(no-?reply|do-?not-?reply|donotreply|notifications?|notify|news|newsletter|mailer|bounce|info|support|alerts?|updates?|marketing|promo|offers?|billing|receipts?|orders?|service|hello|team|admin|system|automated)([._+-]|@)/;
// A personal mail service: a big brand directly under a top-level domain (yahoo.co.uk, gmx.de),
// or one of a few exact hosts with short names. The host is matched whole — until 2026-11-29 the
// pattern allowed anything after the name, so mail.shop.com and mail.bank.com counted as
// "personal" because of mail.ru.
const PERSONAL_HOST_RE = /@(?:(?:gmail|googlemail|yahoo|ymail|outlook|hotmail|live|msn|icloud|aol|proton|protonmail|gmx|yandex|rambler|fastmail|zoho)\.[a-z]{2,3}(?:\.[a-z]{2})?|mail\.ru|mail\.com|me\.com|mac\.com|pm\.me|i\.ua|meta\.ua|ukr\.net|hey\.com)$/;

/** The marks of one letter, from its sender address, flags and the SCAN_HEADERS block. */
export function marksOf({ from = '', headers = '', flags = new Set(), me = '', correspondents = new Set(), labels = null }) {
  const address = String(from).toLowerCase();
  const h = `\n${String(headers).toLowerCase()}`;
  let bits = 0;
  if (LIST_RE.test(h)) bits |= BIT.list;
  if (SERVICE_RE.test(h)) bits |= BIT.service;
  if (ROBOT_RE.test(address)) bits |= BIT.robot;
  if (flags.has('\\Answered')) bits |= BIT.answered;
  if (flags.has('\\Flagged')) bits |= BIT.starred;
  if (!flags.has('\\Seen')) bits |= BIT.unread;
  if (correspondents.has(address)) bits |= BIT.known;
  if (PERSONAL_HOST_RE.test(address)) bits |= BIT.personalHost;
  if (address && address === String(me).toLowerCase()) bits |= BIT.fromMe;
  if (labels) for (const l of labels) if (!String(l).startsWith('\\')) { bits |= BIT.labeled; break; } // a label of the user's own, not \\Important and the like
  return bits;
}

// ── Sender filters (pure) ──

const ENTRY_RE = /^(?:[^\s@,;]+@)?[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

/** "anna@x.org, bank.com; @shop.io" → ['anna@x.org', 'bank.com', 'shop.io'], or { error }. */
export function parseEntries(value) {
  const out = [];
  for (const raw of (Array.isArray(value) ? value.join(',') : String(value ?? '')).split(/[,;\s]+/)) {
    const entry = raw.trim().toLowerCase().replace(/^@/, '');
    if (!entry) continue;
    if (!ENTRY_RE.test(entry)) return { error: `"${raw}" is neither a mail address nor a domain (anna@example.org, example.org).` };
    if (!out.includes(entry)) out.push(entry);
  }
  return { list: out };
}

/** An entry is a whole address, or a domain that covers its sub-domains too. */
export function matchesEntry(address, entries = []) {
  const a = String(address).toLowerCase();
  const host = a.split('@')[1] || '';
  return entries.some(e => (e.includes('@') ? e === a : host === e || host.endsWith(`.${e}`)));
}

// ── Sorting (pure) ──

/** 'keep' | 'remove' | 'review' for one letter. The order of the tests is the rule. */
export function classify(bits) {
  if (bits & (BIT.starred | BIT.answered | BIT.fromMe)) return 'keep';
  // Someone the user has written to, whose letter carries a machine mark: a person writing through
  // their company's mail system, or a shop that sends bulk — the rule cannot tell, so the user does.
  // (Audit of Trash 2026-11-29: 248 moved letters from 11 such senders, among them three people at
  // a home builder and a watchmaker's support desk.)
  // The same for a machine-sent letter the user (or a filter of theirs) filed under a label.
  if ((bits & MACHINE) && (bits & (BIT.known | BIT.labeled))) return 'review';
  if (bits & MACHINE) return 'remove';
  if (bits & (BIT.known | BIT.personalHost)) return 'keep';
  return 'review';
}

/** Why, in words, for the sender table. */
export function reasonOf(bits) {
  if (bits & BIT.starred) return 'starred';
  if (bits & BIT.answered) return 'you answered';
  if (bits & BIT.fromMe) return 'your own address';
  if ((bits & MACHINE) && (bits & BIT.known)) return 'machine-sent, but you have written to them';
  if ((bits & MACHINE) && (bits & BIT.labeled)) return 'machine-sent, but filed under one of your labels';
  if (bits & BIT.list) return 'mailing list';
  if (bits & BIT.service) return 'sent through a bulk mail service';
  if (bits & BIT.robot) return 'automated address';
  if (bits & BIT.known) return 'you have written to them';
  if (bits & BIT.personalHost) return 'personal mail address';
  return 'unknown sender, no machine mark';
}

// A scan's letters are rows [uid, senderIndex, dateSeconds, bits].
const groupOfRow = (row) => classify(row[3]);

/** Letters and senders per group, plus a few counts for the overview. */
export function summarize(scan) {
  const groups = { keep: { letters: 0, senders: new Set() }, remove: { letters: 0, senders: new Set() }, review: { letters: 0, senders: new Set() } };
  let unread = 0;
  for (const row of scan.messages) {
    const g = groups[groupOfRow(row)];
    g.letters++; g.senders.add(row[1]);
    if (row[3] & BIT.unread) unread++;
  }
  const out = { total: scan.messages.length, unread };
  for (const [k, g] of Object.entries(groups)) out[k] = { letters: g.letters, senders: g.senders.size };
  return out;
}

const dayOf = (sec) => (sec ? new Date(sec * 1000).toISOString().slice(0, 10) : null);

/** The senders of one group, most letters first: address, name, count, unread, first/last date, why. */
export function senderTable(scan, { group = 'review', limit = 40, offset = 0 } = {}) {
  const by = new Map();
  for (const row of scan.messages) {
    if (groupOfRow(row) !== group) continue;
    let s = by.get(row[1]);
    if (!s) by.set(row[1], s = { ...scan.senders[row[1]], letters: 0, unread: 0, first: row[2] || Infinity, last: row[2] || 0, why: new Map() });
    s.letters++;
    const why = reasonOf(row[3]);
    s.why.set(why, (s.why.get(why) || 0) + 1);
    if (row[3] & BIT.unread) s.unread++;
    if (row[2]) { s.first = Math.min(s.first, row[2]); s.last = Math.max(s.last, row[2]); }
  }
  const all = [...by.values()].sort((a, b) => b.letters - a.letters || a.address.localeCompare(b.address));
  return {
    senders: all.length,
    rows: all.slice(offset, offset + limit).map(s => ({
      address: s.address, name: s.name || '', letters: s.letters, unread: s.unread,
      first: dayOf(Number.isFinite(s.first) ? s.first : 0), last: dayOf(s.last),
      why: [...s.why.entries()].sort((a, b) => b[1] - a[1])[0][0], // the reason most of this sender's letters share
    })),
  };
}

/** Senders of the scan whose address or name contains `text` — for a sender given by name ("Railco"). */
export function findSenders(scan, text) {
  const want = String(text ?? '').trim().toLowerCase();
  if (!want) return [];
  const letters = new Map();
  for (const row of scan.messages) letters.set(row[1], (letters.get(row[1]) || 0) + 1);
  return scan.senders
    .map((s, i) => ({ address: s.address, name: s.name || '', letters: letters.get(i) || 0 }))
    .filter(s => s.letters && (s.address.includes(want) || s.name.toLowerCase().includes(want)))
    .sort((a, b) => b.letters - a.letters || a.address.localeCompare(b.address));
}

/** Where one sender's (or domain's) letters stand: how many in each group and the usual reason. */
export function senderStanding(scan, sender = '') {
  const only = parseEntries(sender).list || [];
  const out = { letters: 0, keep: 0, remove: 0, review: 0, why: '' };
  const why = new Map();
  for (const row of scan.messages) {
    const address = scan.senders[row[1]].address;
    if (!matchesEntry(address, only)) continue;
    out.letters++;
    out[classify(row[3])]++;
    const w = reasonOf(row[3]);
    why.set(w, (why.get(w) || 0) + 1);
  }
  out.why = [...why.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
  return out;
}

/**
 * The letters one clean-up step would move, oldest first, at most `limit`:
 * - with no `sender`: the remove group;
 * - with `sender` (addresses / domains the user named): those senders' letters of the remove AND
 *   the review group — naming a sender is the user's decision about it, for this step only.
 * The keep group is never moved. `except` leaves senders out; `olderThanDays` / `newerThanDays`
 * narrow by date.
 * → { uids, matched, fromReview, senders: [[address, count]…], first, last }
 */
export function selectForRemoval(scan, { sender = '', except = '', olderThanDays = 0, newerThanDays = 0, limit = DEFAULT_BATCH, now = Date.now() } = {}) {
  const only = sender ? parseEntries(sender).list || [] : null;
  const not = except ? parseEntries(except).list || [] : [];
  const before = olderThanDays > 0 ? Math.floor(now / 1000) - olderThanDays * 86400 : Infinity;
  const after = newerThanDays > 0 ? Math.floor(now / 1000) - newerThanDays * 86400 : 0; // 1 = the last 24 hours
  const review = new Set();
  const rows = scan.messages.filter(row => {
    const address = scan.senders[row[1]].address;
    const group = classify(row[3]);
    if (group === 'keep' || (group === 'review' && !only)) return false;
    if (only && !matchesEntry(address, only)) return false;
    if (not.length && matchesEntry(address, not)) return false;
    if (after && !(row[2] >= after)) return false;
    if (row[2] && row[2] >= before) return false;
    if (group === 'review') review.add(row[0]);
    return true;
  }).sort((a, b) => a[2] - b[2] || a[0] - b[0]);
  const taken = rows.slice(0, limit);
  const count = new Map();
  for (const row of taken) count.set(row[1], (count.get(row[1]) || 0) + 1);
  const dates = taken.map(r => r[2]).filter(Boolean);
  return {
    uids: taken.map(r => r[0]),
    matched: rows.length,
    fromReview: taken.filter(r => review.has(r[0])).length,
    senders: [...count.entries()].sort((a, b) => b[1] - a[1]).map(([i, n]) => [scan.senders[i].address, n]),
    first: dayOf(dates.length ? Math.min(...dates) : 0),
    last: dayOf(dates.length ? Math.max(...dates) : 0),
  };
}

/** What the user is shown before anything moves. */
export function removalApprovalText({ account, selection, samples = [], trash, note = '', place = 'the inbox' }) {
  const top = selection.senders.slice(0, 12).map(([a, n]) => `  ${String(n).padStart(6)}  ${a}`);
  const more = selection.senders.length - 12;
  return [
    `Move ${selection.uids.length.toLocaleString('en-US')} letters from ${place} of ${account} to "${trash}"?`,
    'Nothing is deleted for good: they stay in Trash (Gmail empties it after 30 days) and "undo" moves them back.',
    ...(selection.matched > selection.uids.length ? [`This is one batch; ${(selection.matched - selection.uids.length).toLocaleString('en-US')} more match and would need another approval.`] : []),
    ...(note ? [note] : []),
    ...(selection.fromReview ? [`${selection.fromReview.toLocaleString('en-US')} of them are from senders the sorting rule left for your review — they are included because the sender was named.`] : []),
    `Dated ${selection.first || '?'} to ${selection.last || '?'}, from ${selection.senders.length.toLocaleString('en-US')} senders:`,
    ...top,
    ...(more > 0 ? [`  … and ${more.toLocaleString('en-US')} more senders`] : []),
    ...(samples.length ? ['Examples:', ...samples.map(s => `  ${s}`)] : []),
  ].join('\n');
}

// ── Stored state ──

function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf-8')); } catch { return fallback; }
}

function writeJson(file, value) {
  mkdirSync(resolve(file, '..'), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  renameSync(tmp, file);
}

// Two scans are kept apart: the inbox, and the archive (letters that are in no inbox any more).
export const PLACES = { inbox: { file: 'scan.json', name: 'the inbox' }, archive: { file: 'scan-archive.json', name: 'the archive' } };
export const placeOf = (where) => (PLACES[where] ? where : 'inbox');

// An archive scan is megabytes (111,689 letters on the user's account) and the card reads it on
// every refresh: parsed once per change of the file.
const scanCache = new Map();
export function loadScan(dir = DATA_DIR, where = 'inbox') {
  const file = join(dir, PLACES[placeOf(where)].file);
  let mtime = 0;
  try { mtime = statSync(file).mtimeMs; } catch { scanCache.delete(file); return null; }
  const hit = scanCache.get(file);
  if (hit && hit.mtime === mtime) return hit.scan;
  const scan = readJson(file, null);
  scanCache.set(file, { mtime, scan });
  return scan;
}
export function saveScan(scan, dir = DATA_DIR) {
  const file = join(dir, PLACES[placeOf(scan.where)].file);
  writeJson(file, scan);
  scanCache.delete(file);
}

export function saveOperation(op, dir = DATA_DIR) {
  // Numbered, so the newest is always the last by name even when two share a timestamp.
  let count = 0;
  try { count = readdirSync(dir).filter(n => /^op-.*\.json$/.test(n)).length; } catch { /* first one */ }
  const id = `op-${String(count + 1).padStart(6, '0')}-${new Date(op.at).toISOString().replace(/[:.]/g, '-')}`;
  writeJson(join(dir, `${id}.json`), { id, ...op });
  return id;
}

/** Rewrites an operation as a batch goes on, so what has moved is on disk before the next chunk. */
export const updateOperation = (id, op, dir = DATA_DIR) => writeJson(join(dir, `${id}.json`), { id, ...op });

/** The newest operation that has not been undone, or null. */
export function lastOperation(dir = DATA_DIR) {
  let names = [];
  try { names = readdirSync(dir).filter(n => /^op-.*\.json$/.test(n)).sort(); } catch { return null; }
  for (const name of names.reverse()) {
    const op = readJson(join(dir, name), null);
    if (op && !op.undoneAt && op.moved?.length) return op; // a batch that failed before its first chunk has nothing to undo
  }
  return null;
}

/** How many letters this account's clean-ups have moved to Trash and not moved back. */
export function movedSoFar(user, dir = DATA_DIR) {
  let names = [];
  try { names = readdirSync(dir).filter(n => /^op-.*\.json$/.test(n)); } catch { return 0; }
  let total = 0;
  for (const name of names) {
    const op = readJson(join(dir, name), null);
    if (op && op.user === user && !op.undoneAt) total += op.moved?.length || 0;
  }
  return total;
}

export const markUndone = (op, at, dir = DATA_DIR) => writeJson(join(dir, `${op.id}.json`), { ...op, undoneAt: at });

/** A scan is usable for a clean-up while it is of this account and under a day old. */
export function scanProblem(scan, user, now = Date.now(), where = 'inbox') {
  const place = PLACES[placeOf(where)].name;
  const how = where === 'archive' ? 'action "scan" with where "archive"' : 'action "scan"';
  if (!scan) return `${place[0].toUpperCase()}${place.slice(1)} has not been scanned yet. Run ${how} first (it takes a minute or two).`;
  if (scan.user !== user) return `The stored scan is of another mail account. Run ${how} again.`;
  if (now - scan.at > SCAN_MAX_AGE_MS) return `The scan is from ${new Date(scan.at).toISOString().slice(0, 16).replace('T', ' ')} UTC, more than a day old. Run ${how} again before removing anything.`;
  return '';
}

// ── IMAP ──

const specialPath = (folders, flag) => (folders.find(f => String(f.specialUse || '').toLowerCase() === flag.toLowerCase()) || {}).path;
const NOT_ARCHIVED = new Set(['\\inbox', '\\sent', '\\draft', '\\drafts']);
const long = (deps) => ({ ...deps, timeoutMs: deps.timeoutMs || LONG_TIMEOUT_MS });

/**
 * Reads who the user has written to (Sent), then every letter's sender, date, flags and mark
 * headers — never its text. Read-only. `onProgress(done, total)` per thousand letters.
 *
 * `where: 'inbox'` reads INBOX. `where: 'archive'` reads the letters that are in no inbox any
 * more: on Gmail, All Mail minus what still carries the Inbox, Sent or Draft label (All Mail is
 * every letter outside Spam and Trash; "archived" in Gmail means "no Inbox label"). The uids of
 * an archive scan are All Mail's.
 */
/** Every address the user has written to: the To and Cc of the Sent folder, read-only, envelopes only. */
async function readCorrespondents(client, folders) {
  const correspondents = new Set();
  const sent = specialPath(folders, '\\Sent');
  if (!sent) return correspondents;
  const lock = await client.getMailboxLock(sent, { readOnly: true });
  try {
    if (client.mailbox?.exists) {
      for await (const m of client.fetch('1:*', { envelope: true })) {
        for (const p of [...(m.envelope?.to || []), ...(m.envelope?.cc || [])]) if (p.address) correspondents.add(p.address.toLowerCase());
      }
    }
  } finally { lock.release(); }
  return correspondents;
}

// ── "Check my mail": what arrived lately, people first ──

export const CHECK_DEFAULT_HOURS = 24;
export const CHECK_MAX_HOURS = 168;
export const CHECK_MAX_LETTERS = 300; // newest letters of the period looked at; more than that is reported as cut
export const clampCheckHours = (n) => Math.min(CHECK_MAX_HOURS, Math.max(1, Math.round(Number(n)) || CHECK_DEFAULT_HOURS));

/**
 * Who a newly arrived letter is from, decided from the same marks as the clean-up rule:
 * 'you' (the user's own address), 'person' (no machine mark, and written to or a personal mail
 * host), 'known-automated' (machine-sent by a sender the user has written to), 'automated'
 * (machine-sent, never written to) or 'unknown' (no machine mark, never written to).
 */
export function kindOf(bits) {
  if (bits & BIT.fromMe) return 'you';
  if (bits & MACHINE) return bits & BIT.known ? 'known-automated' : 'automated';
  return bits & (BIT.known | BIT.personalHost) ? 'person' : 'unknown';
}

/**
 * The inbox letters that arrived in the last `hours`, newest first, each with its kind, plus the
 * inbox totals. Read-only: senders, subjects, flags and a few headers, never a letter's text.
 * → { folder, total, unread, hours, since, arrived, cut, letters: [{ id, from, subject, date, unread, attachments?, at, kind, written }] }
 */
export function checkInbox(account, { hours } = {}, deps = {}) {
  const h = clampCheckHours(hours);
  return withClient(account, long(deps), async (client) => {
    const folders = await client.list();
    const correspondents = await readCorrespondents(client, folders);
    const folder = 'INBOX';
    const lock = await client.getMailboxLock(folder, { readOnly: true });
    try {
      const now = (deps.now?.() || new Date()).getTime();
      const since = now - h * 3600_000;
      const total = client.mailbox?.exists || 0;
      const uidsOf = async (criteria) => { const r = await client.search(criteria, { uid: true }); return Array.isArray(r) ? r : []; };
      const unread = total ? (await uidsOf({ seen: false })).length : 0;
      // IMAP's SINCE compares dates, not times: ask a day early and keep what really is in the period
      const recent = total ? (await uidsOf({ since: new Date(since - 24 * 3600_000) })).sort((a, b) => a - b) : [];
      const looked = recent.slice(-CHECK_MAX_LETTERS);
      const letters = [];
      if (looked.length) {
        for await (const m of client.fetch(looked.join(','), { uid: true, envelope: true, flags: true, bodyStructure: true, internalDate: true, headers: SCAN_HEADERS }, { uid: true })) {
          const arrived = new Date(m.internalDate || m.envelope?.date || 0).getTime();
          if (!Number.isFinite(arrived) || arrived < since) continue;
          const address = String(m.envelope?.from?.[0]?.address || '').toLowerCase();
          const bits = marksOf({ from: address, headers: m.headers, flags: m.flags || new Set(), me: account.user, correspondents });
          letters.push({ ...summarizeMessage(m, folder), at: arrived, kind: kindOf(bits), written: !!(bits & BIT.known), address });
        }
      }
      letters.sort((a, b) => b.at - a.at);
      return { folder, total, unread, hours: h, since, now, arrived: letters.length, cut: recent.length > looked.length, letters };
    } finally { lock.release(); }
  });
}

export function runScan(account, { onProgress, where = 'inbox' } = {}, deps = {}) {
  const archive = placeOf(where) === 'archive';
  return withClient(account, long(deps), async (client) => {
    const folders = await client.list();
    let folder = 'INBOX';
    if (archive) {
      if (providerOf(account.provider).archive !== 'all-mail') throw Object.assign(new Error('Cleaning up the archive is available for Gmail only.'), { code: 'NO_FOLDER' });
      folder = specialPath(folders, '\\All');
      if (!folder) throw Object.assign(new Error('This account shows no "All Mail" folder over IMAP, so the archive cannot be scanned. In Gmail: Settings → Labels → All Mail → "Show in IMAP".'), { code: 'NO_FOLDER' });
    }
    const correspondents = await readCorrespondents(client, folders);
    const lock = await client.getMailboxLock(folder, { readOnly: true });
    try {
      const total = client.mailbox?.exists || 0;
      const senders = [];
      const index = new Map();
      const messages = [];
      let seen = 0;
      if (total) {
        for await (const m of client.fetch('1:*', { uid: true, envelope: true, flags: true, headers: SCAN_HEADERS, ...(archive ? { labels: true } : {}) })) {
          seen++;
          if (onProgress && seen % 1000 === 0) onProgress(seen, total);
          if (archive && [...(m.labels || [])].some(l => NOT_ARCHIVED.has(String(l).toLowerCase()))) continue; // still in the inbox, or the user's own sent mail or draft
          const who = m.envelope?.from?.[0] || {};
          const address = String(who.address || '').toLowerCase();
          let i = index.get(address);
          if (i === undefined) { i = senders.length; index.set(address, i); senders.push({ address, name: String(who.name || '').replace(/\s+/g, ' ').trim().slice(0, 80) }); }
          const date = m.envelope?.date ? Math.floor(new Date(m.envelope.date).getTime() / 1000) : 0;
          messages.push([m.uid, i, Number.isFinite(date) ? date : 0, marksOf({ from: address, headers: m.headers, flags: m.flags || new Set(), me: account.user, correspondents, labels: archive ? m.labels : null })]);
        }
      }
      return { at: (deps.now?.() || new Date()).getTime(), user: account.user, where: archive ? 'archive' : 'inbox', folder, uidValidity: String(client.mailbox?.uidValidity ?? ''), correspondents: correspondents.size, senders, messages };
    } finally { lock.release(); }
  });
}

/** "sender — subject" of a few letters, for the approval prompt. Read-only. */
export function sampleLines(account, uids, deps = {}, folder = 'INBOX') {
  if (!uids.length) return Promise.resolve([]);
  return withClient(account, deps, async (client) => {
    const lock = await client.getMailboxLock(folder, { readOnly: true });
    try {
      const lines = [];
      for await (const m of client.fetch(uids.join(','), { uid: true, envelope: true }, { uid: true })) {
        const who = m.envelope?.from?.[0] || {};
        lines.push(`${who.address || '?'} — ${String(m.envelope?.subject || '(no subject)').replace(/\s+/g, ' ').slice(0, 80)}`);
      }
      return lines;
    } finally { lock.release(); }
  });
}

/**
 * Moves the letters to Trash, in chunks. The inbox must still be the one that was scanned
 * (same UIDVALIDITY), otherwise the uids would mean other letters and nothing is moved.
 * → { trash, moved: [[inboxUid, trashUid]…], requested, absent: [uid…] (asked for, not in the inbox any more), stillInInbox }
 *
 * `onStart({ trash, trashUidValidity })` is called once before anything moves and
 * `onMoved(pairs, asked)` after every chunk, so the caller can keep its log current: when the
 * connection drops or the time limit ends the job mid-batch, this function throws and those
 * calls are the only record of the chunks already in Trash.
 */
export function moveToTrash(account, { uids, uidValidity, onStart, onMoved, folder = 'INBOX' }, deps = {}) {
  return withClient(account, long(deps), async (client) => {
    const trash = specialPath(await client.list(), '\\Trash');
    if (!trash) throw Object.assign(new Error('This account has no Trash folder; nothing was moved.'), { code: 'NO_FOLDER' });
    const lock = await client.getMailboxLock(folder);
    try {
      if (uidValidity && String(client.mailbox?.uidValidity ?? '') !== String(uidValidity)) {
        throw Object.assign(new Error(`${folder === 'INBOX' ? 'The inbox' : `"${folder}"`} was rebuilt by the mail server since the scan; nothing was moved. Scan again.`), { code: 'NO_FOLDER' });
      }
      let trashUidValidity = '', trashUidNext = 0;
      try {
        const st = await client.status?.(trash, { uidValidity: true, uidNext: true });
        trashUidValidity = String(st?.uidValidity ?? '');
        trashUidNext = Number(st?.uidNext) || 0;
      } catch { /* undo then goes without the check */ }
      onStart?.({ trash, trashUidValidity });
      const moved = [];
      const permanentId = new Map(); // source uid → the server's folder-independent id (Gmail: X-GM-MSGID)
      const unconfirmedChunks = [];
      for (let i = 0; i < uids.length; i += MOVE_CHUNK) {
        const chunk = uids.slice(i, i + MOVE_CHUNK);
        // Read the letters' permanent ids first: if the server moves them without saying where
        // they went (below), this is the only way to find them in Trash afterwards.
        try {
          for await (const m of client.fetch(chunk.join(','), { uid: true, emailId: true }, { uid: true })) if (m.emailId) permanentId.set(m.uid, String(m.emailId));
        } catch { /* no ids: such letters stay "absent" as before */ }
        if (client) client.lastWarning = '';
        const res = await client.messageMove(chunk, trash, { uid: true });
        const pairs = res?.uidMap ? [...res.uidMap] : [];
        moved.push(...pairs);
        if (pairs.length < chunk.length) unconfirmedChunks.push({ chunk: i / MOVE_CHUNK, asked: chunk.length, confirmed: pairs.length, answer: res === false ? `refused: ${client.lastWarning || 'no reason given'}` : (pairs.length ? 'partly confirmed' : 'accepted, no confirmation') });
        onMoved?.(pairs, chunk.length);
      }
      // Letters asked for but not confirmed moved: which of them are really still in the folder?
      // The rest left it some other way (moved by hand, or moved by a chunk whose confirmation
      // from the server came back incomplete) and must not stay listed in the scan — on
      // 2026-11-28 the same 100 such letters were retried, and reported missing, in every batch.
      const done = new Set(moved.map(pair => pair[0]));
      const unconfirmed = uids.filter(uid => !done.has(uid));
      let absent = [];
      if (unconfirmed.length) {
        const present = new Set();
        for (let i = 0; i < unconfirmed.length; i += MOVE_CHUNK) {
          for (const uid of (await client.search({ uid: unconfirmed.slice(i, i + MOVE_CHUNK).join(',') }, { uid: true })) || []) present.add(uid);
        }
        absent = unconfirmed.filter(uid => !present.has(uid));
      }
      // Gone from the folder, never confirmed: on 2026-11-29 two chunks of an archive batch came
      // back with no confirmation, 800 of their 1,000 letters had moved all the same, and the log
      // — hence "undo" — could not name them. Find them among what arrived in Trash since this
      // batch began, by permanent id.
      let recovered = 0;
      const sought = new Map(absent.filter(uid => permanentId.has(uid)).map(uid => [permanentId.get(uid), uid]));
      if (sought.size && trashUidNext) {
        lock.release();
        const trashLock = await client.getMailboxLock(trash, { readOnly: true });
        try {
          const pairs = [];
          for await (const m of client.fetch(`${trashUidNext}:*`, { uid: true, emailId: true }, { uid: true })) {
            const from = m.emailId ? sought.get(String(m.emailId)) : undefined;
            if (from !== undefined && m.uid >= trashUidNext) { pairs.push([from, m.uid]); sought.delete(String(m.emailId)); }
          }
          if (pairs.length) {
            moved.push(...pairs);
            recovered = pairs.length;
            const found = new Set(pairs.map(pair => pair[0]));
            absent = absent.filter(uid => !found.has(uid));
            onMoved?.(pairs, 0); // [0, n] in the log: found in Trash afterwards, not confirmed by the move itself
          }
        } finally { trashLock.release(); }
      }
      return { trash, moved, requested: uids.length, absent, stillInInbox: unconfirmed.length - absent.length, recovered, unconfirmedChunks };
    } finally { lock.release(); }
  });
}

/** Moves an operation's letters back from Trash to where they came from (the inbox, or All Mail for an archive clean-up). → { restored } */
export function restoreFromTrash(account, op, deps = {}) {
  return withClient(account, long(deps), async (client) => {
    const lock = await client.getMailboxLock(op.trash);
    try {
      // The uids in the log mean these letters only while Trash is the folder it was then.
      if (op.trashUidValidity && String(client.mailbox?.uidValidity ?? '') !== String(op.trashUidValidity)) {
        throw Object.assign(new Error('The Trash folder was rebuilt by the mail server since that clean-up; nothing was moved back. The letters can still be found in Trash by sender.'), { code: 'NO_FOLDER' });
      }
      let restored = 0;
      const uids = op.moved.map(pair => pair[1]);
      for (let i = 0; i < uids.length; i += MOVE_CHUNK) {
        const res = await client.messageMove(uids.slice(i, i + MOVE_CHUNK), op.from || 'INBOX', { uid: true });
        restored += res?.uidMap ? res.uidMap.size : 0;
      }
      return { restored };
    } finally { lock.release(); }
  });
}
