import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  BIT, marksOf, classify, reasonOf, parseEntries, matchesEntry, editRules, emptyRules, summarize, senderTable,
  selectForRemoval, removalApprovalText, scanProblem, clampBatch, runScan, moveToTrash, restoreFromTrash,
  loadScan, saveScan, loadRules, lastOperation, movedSoFar, SCAN_MAX_AGE_MS, DEFAULT_BATCH, MAX_BATCH, MIN_BATCH,
} from '../src/services/mailTidy.js';
import plugin, { runMailTool, DEFAULTS } from '../src/tools/plugin-mail.js';
import { findSenders, senderStanding } from '../src/services/mailTidy.js';
import { parseMessageId } from '../src/services/mail.js';

// Mail clean-up: the keep / remove / review rule, the two lists, and the Trash move with undo —
// against a fake IMAP client whose mailbox really changes, so "moved", "restored" and "never
// expunged" are observed.

const ME = 'me@gmail.com';
const flags = (...f) => new Set(f);
const LIST = 'List-Unsubscribe: <https://x.example/u>\r\n';
const SERVICE = 'Feedback-ID: 123:abc:ses\r\n';

// ── The rule ──

test('marks: list header, bulk service, automated address, and what the user did', () => {
  const who = new Set(['anna@x.org']);
  assert.equal(marksOf({ from: 'news@shop.com', headers: LIST, flags: flags('\\Seen') }) & (BIT.list | BIT.robot), BIT.list | BIT.robot);
  assert.equal(marksOf({ from: 'jane@corp.com', headers: SERVICE, flags: flags('\\Seen') }), BIT.service);
  assert.equal(marksOf({ from: 'jane@corp.com', headers: 'Precedence: bulk\r\n', flags: flags('\\Seen') }), BIT.list);
  assert.equal(marksOf({ from: 'No-Reply@Bank.com', headers: '', flags: flags('\\Seen') }), BIT.robot);
  assert.equal(marksOf({ from: 'Anna@X.org', headers: '', flags: flags('\\Seen', '\\Answered'), correspondents: who }), BIT.known | BIT.answered);
  assert.equal(marksOf({ from: 'bob@yahoo.co.uk', headers: '', flags: flags() }), BIT.personalHost | BIT.unread);
  // A personal mail service is the whole host, not a name somewhere in it.
  for (const a of ['x@gmail.com', 'x@gmx.de', 'x@mail.ru', 'x@me.com', 'x@pm.me', 'x@i.ua', 'x@ukr.net', 'x@outlook.com.au']) assert.equal(marksOf({ from: a, flags: flags('\\Seen') }) & BIT.personalHost, BIT.personalHost, a);
  for (const a of ['jane@mail.shop.com', 'x@mail.bank.com', 'x@me.shop.io', 'x@live.nation.events.com', 'x@i.company.org', 'x@gmail.com.evil.example']) assert.equal(marksOf({ from: a, flags: flags('\\Seen') }) & BIT.personalHost, 0, a);
  assert.equal(marksOf({ from: ME, headers: '', flags: flags('\\Seen', '\\Flagged'), me: ME }), BIT.fromMe | BIT.starred | BIT.personalHost);
  assert.equal(marksOf({ from: 'jane.doe@corp.com', headers: 'X-Other: list-id: nope\r\n', flags: flags('\\Seen') }), 0); // a header name inside another line is not a mark
  assert.equal(marksOf({ from: 'informant@corp.com', headers: '', flags: flags('\\Seen') }), 0); // "info" only as a whole word
});

test('the rule: a person you never answered is kept; machines go; unknown company senders wait for you', () => {
  const rules = emptyRules();
  assert.equal(classify(BIT.personalHost, 'bob@yahoo.com', rules), 'keep');            // never written to, never answered — still a person
  assert.equal(classify(BIT.known, 'anna@x.org', rules), 'keep');
  assert.equal(classify(BIT.answered, 'jane@corp.com', rules), 'keep');
  assert.equal(classify(BIT.list, 'news@shop.com', rules), 'remove');
  assert.equal(classify(BIT.service, 'jane@corp.com', rules), 'remove');
  assert.equal(classify(BIT.robot, 'noreply@bank.com', rules), 'remove');
  assert.equal(classify(BIT.known | BIT.list, 'anna@x.org', rules), 'review');         // machine-sent, but you wrote to them: your call
  assert.equal(classify(BIT.known | BIT.robot, 'support@shop.com', rules), 'review');  // the support desk answering your letter
  assert.equal(classify(BIT.known | BIT.service, 'peggy@builder.com', rules), 'review'); // a person writing through the company's mail system
  assert.equal(classify(BIT.known | BIT.list, 'coach@news.com', { keep: [], remove: ['news.com'] }), 'remove'); // …until you list them
  assert.equal(reasonOf(BIT.known | BIT.list, 'anna@x.org', rules), 'machine-sent, but you have written to them');
  assert.equal(classify(BIT.personalHost | BIT.service, 'promo@gmail.com', rules), 'remove');
  assert.equal(classify(0, 'jane.doe@corp.com', rules), 'review');                      // no mark either way
  assert.equal(classify(BIT.list | BIT.starred, 'news@shop.com', rules), 'keep');       // a star always wins
  assert.equal(classify(BIT.list | BIT.fromMe, ME, rules), 'keep');
});

test('your lists win over the rule; keep wins over remove; a domain covers its sub-domains', () => {
  const rules = { keep: ['bank.com', 'jane.doe@corp.com'], remove: ['corp.com', 'bob@yahoo.com'] };
  assert.equal(classify(BIT.robot | BIT.list, 'alerts@mail.bank.com', rules), 'keep');
  assert.equal(classify(0, 'jane.doe@corp.com', rules), 'keep');
  assert.equal(classify(0, 'sales@corp.com', rules), 'remove');
  assert.equal(classify(BIT.personalHost, 'bob@yahoo.com', rules), 'remove');
  assert.equal(classify(BIT.starred, 'bob@yahoo.com', rules), 'keep');                  // …except a starred letter
  assert.equal(classify(BIT.answered, 'sales@corp.com', rules), 'keep');                // …or one you answered
  assert.equal(classify(BIT.answered | BIT.list, 'help@shop.com', emptyRules()), 'keep');
  assert.equal(matchesEntry('a@notbank.com', ['bank.com']), false);
  assert.equal(reasonOf(BIT.list, 'alerts@bank.com', rules), 'on your keep list');
  assert.equal(reasonOf(BIT.list | BIT.service, 'news@shop.com', emptyRules()), 'mailing list');
  assert.equal(reasonOf(0, 'x@y.com', emptyRules()), 'unknown sender, no machine mark');
});

test('list entries: addresses and domains only; adding to one list takes it off the other', () => {
  assert.deepEqual(parseEntries('Anna@X.org, bank.com; @shop.io  bank.com').list, ['anna@x.org', 'bank.com', 'shop.io']);
  assert.deepEqual(parseEntries(undefined).list, []);
  assert.match(parseEntries('everything').error, /neither a mail address nor a domain/);
  assert.match(parseEntries('*@*.com').error, /neither/);
  let rules = editRules(emptyRules(), { keep: ['bank.com'], remove: ['shop.io'] });
  rules = editRules(rules, { remove: ['bank.com'] });
  assert.deepEqual(rules, { keep: [], remove: ['shop.io', 'bank.com'] });
  assert.deepEqual(editRules(rules, { forget: ['shop.io'] }), { keep: [], remove: ['bank.com'] });
  assert.equal(clampBatch(undefined), DEFAULT_BATCH);
  assert.equal(clampBatch(5), MIN_BATCH);
  assert.equal(clampBatch(9e9), MAX_BATCH);
});

// ── A scan to work on ──

const DAY = 86400;
const NOW = Date.UTC(2026, 10, 28, 12) ;
const at = (daysAgo) => Math.floor(NOW / 1000) - daysAgo * DAY;
function sampleScan() {
  const senders = [
    { address: 'news@shop.com', name: 'Shop' }, { address: 'anna@x.org', name: 'Anna Lee' }, { address: 'jane.doe@corp.com', name: 'Jane' },
    { address: 'noreply@bank.com', name: 'Bank' }, { address: 'bob@yahoo.com', name: 'Bob' },
  ];
  const messages = [
    [1, 0, at(900), BIT.list | BIT.robot], [2, 0, at(400), BIT.list | BIT.robot | BIT.unread], [3, 0, at(10), BIT.list | BIT.robot | BIT.unread],
    [4, 1, at(300), BIT.known], [5, 2, at(200), 0], [6, 2, at(100), BIT.unread],
    [7, 3, at(500), BIT.robot], [8, 3, at(5), BIT.robot | BIT.starred], [9, 4, at(50), BIT.personalHost | BIT.unread],
  ];
  return { at: NOW, user: ME, folder: 'INBOX', uidValidity: '77', correspondents: 1, senders, messages };
}

test('summary and sender tables follow the rule and the lists', () => {
  const scan = sampleScan();
  assert.deepEqual(summarize(scan), { total: 9, unread: 4, keep: { letters: 3, senders: 3 }, remove: { letters: 4, senders: 2 }, review: { letters: 2, senders: 1 } });
  assert.deepEqual(senderTable(scan, emptyRules(), { group: 'review' }), { senders: 1, rows: [{ address: 'jane.doe@corp.com', name: 'Jane', letters: 2, unread: 1, first: '2026-05-12', last: '2026-08-20', why: 'unknown sender, no machine mark' }] });
  const rm = senderTable(scan, emptyRules(), { group: 'remove' });
  assert.deepEqual(rm.rows.map(r => [r.address, r.letters, r.why]), [['news@shop.com', 3, 'mailing list'], ['noreply@bank.com', 1, 'automated address']]);
  assert.deepEqual(senderTable(scan, emptyRules(), { group: 'remove', limit: 1, offset: 1 }).rows.map(r => r.address), ['noreply@bank.com']);
  const rules = { keep: ['bank.com'], remove: ['corp.com'] };
  assert.deepEqual(summarize(scan, rules), { total: 9, unread: 4, keep: { letters: 4, senders: 3 }, remove: { letters: 5, senders: 2 }, review: { letters: 0, senders: 0 } });
});

test('what one step would move: only the remove group, oldest first, filters and the batch limit', () => {
  const scan = sampleScan();
  const all = selectForRemoval(scan, emptyRules(), { now: NOW });
  assert.deepEqual(all.uids, [1, 7, 2, 3]);          // never 8 (starred), never keep or review
  assert.equal(all.matched, 4);
  assert.deepEqual(all.senders, [['news@shop.com', 3], ['noreply@bank.com', 1]]);
  assert.deepEqual([all.first, all.last], ['2024-06-11', '2026-11-18']);
  assert.deepEqual(selectForRemoval(scan, emptyRules(), { olderThanDays: 365, now: NOW }).uids, [1, 7, 2]);
  assert.deepEqual(selectForRemoval(scan, emptyRules(), { sender: 'shop.com', now: NOW }).uids, [1, 2, 3]);
  assert.deepEqual(selectForRemoval(scan, emptyRules(), { newerThanDays: 30, now: NOW }).uids, [3]);        // "the last 30 days"
  assert.deepEqual(selectForRemoval(scan, emptyRules(), { newerThanDays: 1, now: NOW }).uids, []);         // nothing from today
  assert.deepEqual(selectForRemoval(scan, emptyRules(), { newerThanDays: 450, olderThanDays: 100, now: NOW }).uids, [2]);
  const batch = selectForRemoval(scan, emptyRules(), { limit: 2, now: NOW });
  assert.deepEqual([batch.uids, batch.matched], [[1, 7], 4]);
  assert.deepEqual(selectForRemoval(scan, emptyRules(), { sender: 'jane.doe@corp.com', now: NOW }).uids, []); // review is never moved…
  assert.deepEqual(selectForRemoval(scan, { keep: [], remove: ['corp.com'] }, { sender: 'corp.com', now: NOW }).uids, [5, 6]); // …until the user lists the sender
});

test('the approval prompt names the count, where they go, the senders and that nothing is deleted for good', () => {
  const text = removalApprovalText({ account: ME, selection: selectForRemoval(sampleScan(), emptyRules(), { limit: 3, now: NOW }), samples: ['news@shop.com — Sale!'], trash: 'Trash', note: 'Limited to: older than 365 days.' });
  assert.match(text, /^Move 3 letters from the inbox of me@gmail\.com to "Trash"\?/);
  assert.match(text, /Nothing is deleted for good.*30 days.*"undo"/);
  assert.match(text, /one batch; 1 more match/);
  assert.match(text, /Limited to: older than 365 days\./);
  assert.match(text, /^\s+2 {2}news@shop\.com$/m);
  assert.match(text, /Examples:\n {2}news@shop\.com — Sale!/);
});

test('a scan can be acted on only when it is this account\'s and under a day old', () => {
  const scan = sampleScan();
  assert.equal(scanProblem(scan, ME, NOW + 1000), '');
  assert.match(scanProblem(null, ME, NOW), /not been scanned yet/);
  assert.match(scanProblem(scan, 'other@gmail.com', NOW), /another mail account/);
  assert.match(scanProblem(scan, ME, NOW + SCAN_MAX_AGE_MS + 1), /more than a day old/);
});

// ── IMAP: a fake mailbox that changes ──

function fakeMailbox({ inbox, sent = [], uidValidity = 77n, trashName = '[Gmail]/Trash', trashUidValidity = 5n, failMoveAt = 0, unconfirmed = [] } = {}) {
  const boxes = { INBOX: [...inbox], [trashName]: [], '[Gmail]/Sent Mail': [...sent] };
  let nextTrashUid = 500, nextInboxUid = 9000;
  const log = { calls: [], locks: [], moves: [] };
  const createClient = async () => {
    let open = null;
    const client = {
      connect: async () => { log.calls.push('connect'); }, logout: async () => { log.calls.push('logout'); },
      list: async () => [{ path: 'INBOX', specialUse: '\\Inbox' }, { path: '[Gmail]/Sent Mail', specialUse: '\\Sent' }, ...(trashName ? [{ path: trashName, specialUse: '\\Trash' }] : [])],
      getMailboxLock: async (path, opts) => { log.locks.push({ path, readOnly: opts?.readOnly === true }); open = path; client.mailbox = { exists: boxes[path].length, uidValidity: path === trashName ? box.trashUidValidity : uidValidity }; return { release() {} }; },
      status: async (path) => ({ path, uidValidity: path === trashName ? box.trashUidValidity : uidValidity }),
      search: async (criteria) => { log.calls.push('search'); const want = String(criteria.uid || '').split(',').map(Number); return boxes[open].filter(m => want.includes(m.uid)).map(m => m.uid); },
      async *fetch(range, query, opts) { const want = opts?.uid ? String(range).split(',').map(Number) : null; for (const m of [...boxes[open]]) if (!want || want.includes(m.uid)) yield m; },
      messageMove: async (uids, dest, opts) => {
        log.calls.push('move'); log.moves.push({ from: open, to: dest, n: uids.length, uid: opts?.uid });
        if (failMoveAt && log.moves.length === failMoveAt) throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }); // the connection drops on this chunk
        const uidMap = new Map();
        for (const uid of uids) {
          const i = boxes[open].findIndex(m => m.uid === uid);
          if (i < 0) continue; // already gone: the server just skips it
          const [m] = boxes[open].splice(i, 1);
          const moved = { ...m, uid: dest === 'INBOX' ? nextInboxUid++ : nextTrashUid++ };
          boxes[dest].push(moved); if (!unconfirmed.includes(uid)) uidMap.set(uid, moved.uid); // an unconfirmed letter moves, but the server's answer leaves it out
        }
        return { path: open, destination: dest, uidMap };
      },
    };
    return client;
  };
  const box = { boxes, log, createClient, trashUidValidity };
  return box;
}

const letter = (uid, address, { headers = '', seen = true, answered = false, starred = false, daysAgo = 30, name = '', subject = `S${uid}` } = {}) => ({
  uid, headers: Buffer.from(headers), flags: flags(...(seen ? ['\\Seen'] : []), ...(answered ? ['\\Answered'] : []), ...(starred ? ['\\Flagged'] : [])),
  envelope: { from: [{ address, name }], subject, date: new Date((at(daysAgo)) * 1000) },
});
const sentTo = (address) => ({ uid: 1, envelope: { to: [{ address }] } });
const account = { provider: 'gmail', user: ME, password: 'pw' };

function realisticInbox() {
  return [
    letter(11, 'news@shop.com', { headers: LIST, daysAgo: 800 }), letter(12, 'news@shop.com', { headers: LIST, seen: false, daysAgo: 20 }),
    letter(13, 'deals@travel.io', { headers: SERVICE, daysAgo: 400 }), letter(14, 'noreply@bank.com', { daysAgo: 60, starred: true }),
    letter(15, 'Anna@X.org', { name: 'Anna Lee', daysAgo: 90 }), letter(16, 'bob@yahoo.com', { seen: false, daysAgo: 5 }),
    letter(17, 'jane.doe@corp.com', { daysAgo: 45 }), letter(18, 'jane.doe@corp.com', { answered: true, daysAgo: 44 }), letter(19, 'noreply@bank.com', { daysAgo: 61 }),
  ];
}

test('scan: reads Sent for who you wrote to, then the inbox — read-only — and stores no letter text', async () => {
  const box = fakeMailbox({ inbox: realisticInbox(), sent: [sentTo('anna@x.org')] });
  const seen = [];
  const scan = await runScan(account, { onProgress: (d, t) => seen.push([d, t]) }, { createClient: box.createClient, now: () => new Date(NOW) });
  assert.deepEqual(box.log.locks, [{ path: '[Gmail]/Sent Mail', readOnly: true }, { path: 'INBOX', readOnly: true }]);
  assert.equal(scan.user, ME);
  assert.equal(scan.uidValidity, '77');
  assert.equal(scan.correspondents, 1);
  assert.equal(scan.messages.length, 9);
  assert.deepEqual(summarize(scan), { total: 9, unread: 2, keep: { letters: 4, senders: 4 }, remove: { letters: 4, senders: 3 }, review: { letters: 1, senders: 1 } });
  assert.ok(!JSON.stringify(scan).includes('S11')); // subjects are not kept
  assert.deepEqual(scan.senders.find(s => s.address === 'anna@x.org'), { address: 'anna@x.org', name: 'Anna Lee' });
});

test('move to Trash and back: the letters really change folders, in the fake as on the server', async () => {
  const box = fakeMailbox({ inbox: realisticInbox() });
  const res = await moveToTrash(account, { uids: [11, 13, 999], uidValidity: '77' }, { createClient: box.createClient });
  assert.equal(res.trash, '[Gmail]/Trash');
  assert.deepEqual(res.moved, [[11, 500], [13, 501]]); // 999 was not there: skipped, reported as not moved
  assert.equal(res.requested, 3);
  assert.deepEqual(res.absent, [999]);                 // …and named, so the scan can forget it
  assert.equal(res.stillInInbox, 0);
  assert.equal(box.boxes.INBOX.length, 7);
  assert.equal(box.boxes['[Gmail]/Trash'].length, 2);
  assert.deepEqual(box.log.moves, [{ from: 'INBOX', to: '[Gmail]/Trash', n: 3, uid: true }]);
  const back = await restoreFromTrash(account, { trash: res.trash, moved: res.moved }, { createClient: box.createClient });
  assert.equal(back.restored, 2);
  assert.equal(box.boxes.INBOX.length, 9);
  assert.equal(box.boxes['[Gmail]/Trash'].length, 0);
});

test('a letter that left the inbox by other means is dropped from the scan after one batch, not retried forever', async () => {
  const box = fakeMailbox({ inbox: realisticInbox() });
  const dir = await tmp();
  const ctx = { confirmFn: async () => true };
  const deps = { cfg: on, stored, createClient: box.createClient, tidyDir: dir, now: () => new Date(NOW), await: true };
  await runMailTool({ action: 'scan' }, ctx, deps);
  box.boxes.INBOX.splice(box.boxes.INBOX.findIndex(m => m.uid === 11), 1); // the user deleted it by hand in Gmail
  const first = await runMailTool({ action: 'trash', limit: 2 }, ctx, deps); // the two oldest: 11 (gone) and 13
  assert.equal(first.moved, 1);
  assert.equal(first.alreadyGoneFromInbox, 1);
  assert.equal(first.mostPerApproval, 5000);
  assert.match(first.note, /^1 of them had already left the inbox and are no longer counted\./);
  assert.ok(!loadScan(dir).messages.some(r => r[0] === 11));
  const second = await runMailTool({ action: 'trash' }, ctx, deps);
  assert.equal(second.alreadyGoneFromInbox, undefined); // not reported again
  assert.equal(second.moved, second.requested);
  assert.match(plugin.prompt.toString(), /Do not pass "limit" to "trash" unless the user named a number/);
});

test('nothing moves when the inbox is not the one that was scanned, or there is no Trash', async () => {
  const rebuilt = fakeMailbox({ inbox: realisticInbox(), uidValidity: 78n });
  await assert.rejects(() => moveToTrash(account, { uids: [11], uidValidity: '77' }, { createClient: rebuilt.createClient }), /rebuilt by the mail server since the scan; nothing was moved/);
  assert.equal(rebuilt.boxes.INBOX.length, 9);
  const noTrash = fakeMailbox({ inbox: realisticInbox(), trashName: '' });
  await assert.rejects(() => moveToTrash(account, { uids: [11], uidValidity: '77' }, { createClient: noTrash.createClient }), /no Trash folder; nothing was moved/);
  assert.deepEqual(noTrash.log.moves, []);
});

// ── The tool, end to end ──

const stored = { user: ME, password: 'pw' };
const on = { ...DEFAULTS, tidyMail: true, tidyBatch: 5000 };
const tmp = () => mkdtemp(join(tmpdir(), 'mail-tidy-'));

test('clean-up is off until the user turns it on, and is independent of reading', async () => {
  const box = fakeMailbox({ inbox: realisticInbox() });
  for (const action of ['scan', 'overview', 'senders', 'rules', 'trash', 'undo']) {
    assert.match((await runMailTool({ action, keep: 'x.org' }, { confirmFn: async () => true }, { cfg: { ...DEFAULTS, readMail: true }, stored, createClient: box.createClient, tidyDir: await tmp() })).error, /clean-up is turned off/);
  }
  assert.deepEqual(box.log.calls, []);
  assert.equal(plugin.defaults.tidyMail, false);
  assert.equal((await runMailTool({ action: 'status' }, {}, { cfg: on, stored })).canCleanUp, true);
});

test('scan → overview → senders → rules → trash → undo, each change approved, the mailbox ending as it began', async () => {
  const box = fakeMailbox({ inbox: realisticInbox(), sent: [sentTo('anna@x.org')] });
  const dir = await tmp();
  const asked = [];
  const ctx = { autorun: true, confirmFn: async (t) => { asked.push(t); return true; } };
  const deps = { cfg: on, stored, createClient: box.createClient, tidyDir: dir, now: () => new Date(NOW), await: true };

  assert.match((await runMailTool({ action: 'trash' }, ctx, deps)).error, /not been scanned yet/); // nothing without a scan
  const overview = await runMailTool({ action: 'scan' }, ctx, deps);
  assert.deepEqual([overview.keep, overview.remove, overview.review], [{ letters: 4, senders: 4 }, { letters: 4, senders: 3 }, { letters: 1, senders: 1 }]);
  assert.match(overview.rule, /never removed until you put the sender on a list/);
  assert.equal(asked.length, 0); // scanning and looking need no approval

  const review = await runMailTool({ action: 'senders' }, ctx, deps);
  assert.equal(Object.keys(review)[0], 'caution');
  assert.deepEqual(review.rows.map(r => [r.address, r.letters]), [['jane.doe@corp.com', 1]]); // her other letter was answered → kept

  const rules = await runMailTool({ action: 'rules', keep: 'bank.com', remove: 'corp.com' }, ctx, deps);
  assert.match(asked[0], /Always keep:\n {2}bank\.com — no name, 2 letters in the inbox\nAlways remove \(to Trash, when you approve a clean-up\):\n {2}corp\.com — no name, 2 letters in the inbox/);
  assert.deepEqual(rules.lists, { keep: ['bank.com'], remove: ['corp.com'] });
  assert.deepEqual(rules.now, { keep: { letters: 5, senders: 4 }, remove: { letters: 4, senders: 3 }, review: { letters: 0, senders: 0 } });
  assert.deepEqual(loadRules(dir), { keep: ['bank.com'], remove: ['corp.com'] });

  const first = await runMailTool({ action: 'trash', limit: 3 }, ctx, deps);
  assert.match(asked[1], /^Move 3 letters from the inbox of me@gmail\.com to "Trash"\?/);
  assert.match(asked[1], /one batch; 1 more match/);
  assert.match(asked[1], /Examples:\n {2}news@shop\.com — S11/);
  assert.equal(first.moved, 3);
  assert.equal(movedSoFar(ME, dir), 3);
  assert.equal(movedSoFar('other@gmail.com', dir), 0);
  assert.equal(first.deletedForGood, 0);
  assert.equal(first.remainingInThisSelection, 1);
  assert.deepEqual(box.boxes['[Gmail]/Trash'].map(m => m.envelope.from[0].address).sort(), ['deals@travel.io', 'jane.doe@corp.com', 'news@shop.com']);
  assert.equal(loadScan(dir).messages.length, 6); // the scan forgets what left the inbox

  const second = await runMailTool({ action: 'trash' }, ctx, deps);
  assert.equal(second.moved, 1);
  assert.equal(second.remainingInThisSelection, 0);
  // What is left in the inbox: everything personal, the starred and the kept bank letter.
  assert.deepEqual(box.boxes.INBOX.map(m => m.envelope.from[0].address).sort(), ['Anna@X.org', 'bob@yahoo.com', 'jane.doe@corp.com', 'noreply@bank.com', 'noreply@bank.com']);
  assert.equal((await runMailTool({ action: 'trash' }, ctx, deps)).moved, 0);

  const undo = await runMailTool({ action: 'undo' }, ctx, deps);
  assert.match(asked.at(-1), /^Move 1 letters back from "\[Gmail\]\/Trash" to the inbox\?/);
  assert.deepEqual([undo.undone, undo.restored], [true, 1]);
  const undo2 = await runMailTool({ action: 'undo' }, ctx, deps); // the batch before it
  assert.equal(undo2.restored, 3);
  assert.equal(box.boxes.INBOX.length, 9);
  assert.equal(box.boxes['[Gmail]/Trash'].length, 0);
  assert.match((await runMailTool({ action: 'undo' }, ctx, deps)).error, /no clean-up to undo/);
  assert.equal(movedSoFar(ME, dir), 0); // everything was moved back
  assert.equal((await readdir(dir)).filter(f => f.startsWith('op-')).length, 2); // the log stays
  assert.ok(JSON.parse(await readFile(join(dir, (await readdir(dir)).find(f => f.startsWith('op-'))), 'utf-8')).undoneAt);
});

test('a question gets a preview: counts and senders, no approval prompt, nothing moved', async () => {
  const box = fakeMailbox({ inbox: [...realisticInbox(), letter(30, 'news@shop.com', { headers: LIST, daysAgo: 0.2 }), letter(31, 'deals@travel.io', { headers: SERVICE, daysAgo: 0.5 })] });
  const dir = await tmp();
  const ctx = { autorun: true, confirmFn: async () => { throw new Error('a preview must not ask'); } };
  const deps = { cfg: on, stored, createClient: box.createClient, tidyDir: dir, now: () => new Date(NOW), await: true };
  await runMailTool({ action: 'scan' }, ctx, deps);
  const moves = box.log.calls.length;
  const today = await runMailTool({ action: 'preview', newerThanDays: 1 }, ctx, deps);
  assert.equal(today.preview, true);
  assert.equal(today.moved, 0);
  assert.equal(today.wouldMove, 2);
  assert.equal(today.limitedTo, 'from the last 1 day');
  assert.deepEqual(today.topSenders.map(t => `${t.address}:${t.letters}`).sort(), ['deals@travel.io:1', 'news@shop.com:1']);
  assert.match(today.note, /Nothing was moved and nothing was asked.*arrived after it are not included/);
  assert.match(today._markdown, /Would go to Trash \(from the last 1 day\): 2 letters/);
  const all = await runMailTool({ action: 'preview' }, ctx, deps);
  assert.equal(all.wouldMove, 6);
  assert.equal(all.batches, 1);
  assert.equal(box.log.calls.length, moves); // no connection at all: counted from the scan
  assert.deepEqual(box.log.moves, []);
  assert.equal(box.boxes.INBOX.length, 11);
  assert.match(plugin.prompt.toString(), /A QUESTION is not a request to move/);
});

test('nothing moves without a yes: declined, no approval prompt, Autorun', async () => {
  const box = fakeMailbox({ inbox: realisticInbox() });
  const dir = await tmp();
  const deps = { cfg: on, stored, createClient: box.createClient, tidyDir: dir, now: () => new Date(NOW), await: true };
  await runMailTool({ action: 'scan' }, {}, deps);
  assert.match((await runMailTool({ action: 'trash' }, { autorun: true, confirmFn: async () => false }, deps)).error, /declined\. Nothing was moved/);
  assert.match((await runMailTool({ action: 'trash' }, { autorun: true }, deps)).error, /needs the user's approval/);
  assert.match((await runMailTool({ action: 'rules', remove: 'bank.com' }, { autorun: true }, deps)).error, /needs the user's approval/);
  assert.match((await runMailTool({ action: 'rules', remove: 'bank.com' }, { confirmFn: async () => false }, deps)).error, /lists are unchanged/);
  assert.match((await runMailTool({ action: 'rules', remove: 'all of them' }, { confirmFn: async () => true }, deps)).error, /neither a mail address nor a domain/);
  // Looking at the lists is not a change: a flag or "show" where a sender belongs just shows them.
  for (const args of [{ action: 'rules' }, { action: 'rules', keep: true }, { action: 'rules', keep: 'true' }, { action: 'rules', remove: 'show' }]) {
    const seen = await runMailTool(args, { confirmFn: async () => { throw new Error('looking must not ask'); } }, deps);
    assert.deepEqual([seen.keepList, seen.removeList, seen.error], [[], [], undefined]);
    assert.match(seen.note, /nothing was changed/);
  }
  // A change too long to read is refused before the user is asked.
  const many = Array.from({ length: 26 }, (_, i) => `s${i}.example.com`).join(',');
  assert.match((await runMailTool({ action: 'rules', remove: many }, { confirmFn: async () => { throw new Error('must not ask'); } }, deps)).error, /26 senders in one change; at most 25 per approval/);
  // The prompt names each sender with what it covers.
  let shown = '';
  await runMailTool({ action: 'rules', remove: 'bank.com' }, { confirmFn: async (t) => { shown = t; return false; } }, deps);
  assert.match(shown, /Always remove \(to Trash, when you approve a clean-up\):\n {2}bank\.com — no name, 2 letters in the inbox/);
  assert.equal(box.boxes.INBOX.length, 9);
  assert.deepEqual(box.log.moves, []);
  assert.equal(lastOperation(dir), null);
  assert.deepEqual(loadRules(dir), emptyRules());
});

test('an old scan is refused, and the batch size on the card caps a step', async () => {
  const box = fakeMailbox({ inbox: realisticInbox() });
  const dir = await tmp();
  const ctx = { confirmFn: async () => true };
  await runMailTool({ action: 'scan' }, ctx, { cfg: on, stored, createClient: box.createClient, tidyDir: dir, now: () => new Date(NOW), await: true });
  const later = { cfg: on, stored, createClient: box.createClient, tidyDir: dir, now: () => new Date(NOW + SCAN_MAX_AGE_MS + 60000) };
  assert.match((await runMailTool({ action: 'trash' }, ctx, later)).error, /more than a day old/);
  const scan = loadScan(dir);
  saveScan({ ...scan, messages: Array.from({ length: 250 }, (_, i) => [1000 + i, 0, at(100), BIT.list]) }, dir);
  const capped = await runMailTool({ action: 'trash', limit: 99999 }, ctx, { cfg: { ...on, tidyBatch: 100 }, stored, createClient: box.createClient, tidyDir: dir, now: () => new Date(NOW) });
  assert.equal(capped.requested, 100);
});

// ── Second round, 2026-11-29 ──

const manyLetters = (count) => Array.from({ length: count }, (_, i) => letter(100 + i, `news${i % 3}@shop.com`, { headers: LIST, daysAgo: 2000 - i }));

test('a batch that fails part-way leaves a log of what moved, and undo brings exactly that back', async () => {
  const box = fakeMailbox({ inbox: manyLetters(1200), failMoveAt: 3 }); // chunks of 500: two move, the third drops the connection
  const dir = await tmp();
  const ctx = { confirmFn: async () => true };
  const deps = { cfg: on, stored, createClient: box.createClient, tidyDir: dir, now: () => new Date(NOW), await: true };
  await runMailTool({ action: 'scan' }, ctx, deps);
  const res = await runMailTool({ action: 'trash' }, ctx, deps);
  assert.equal(res.moved, 1000);
  assert.equal(res.requested, 1200);
  assert.match(res.interrupted, /could not be reached/);
  assert.match(res.note, /1,000 of 1,200 letters are in Trash and logged/);
  assert.equal(res.error, undefined);
  assert.equal(box.boxes['[Gmail]/Trash'].length, 1000);
  const op = lastOperation(dir);
  assert.equal(op.moved.length, 1000);
  assert.deepEqual(op.chunks, [[500, 500], [500, 500]]);
  assert.match(op.incomplete, /could not be reached/);
  assert.equal(op.trashUidValidity, '5');
  assert.equal(loadScan(dir).messages.length, 200);   // the moved ones are out of the scan, the rest still listed
  assert.equal(movedSoFar(ME, dir), 1000);
  const back = await runMailTool({ action: 'undo' }, ctx, deps);
  assert.equal(back.restored, 1000);
  assert.equal(box.boxes.INBOX.length, 1200);
});

test('the operation is on disk before the first chunk and after each one', async () => {
  const box = fakeMailbox({ inbox: manyLetters(1200) });
  const dir = await tmp();
  const seen = [];
  const peek = async () => { const names = (await readdir(dir)).filter(x => /^op-/.test(x)); seen.push(names.length ? JSON.parse(await readFile(join(dir, names[0]), 'utf-8')) : null); };
  const scan = await runScan(account, {}, { createClient: box.createClient, now: () => new Date(NOW) });
  saveScan(scan, dir);
  const make = async (...a) => { const c = await box.createClient(...a); const move = c.messageMove; c.messageMove = async (...m) => { await peek(); return move(...m); }; return c; };
  const res = await runMailTool({ action: 'trash' }, { confirmFn: async () => true }, { cfg: on, stored, createClient: make, tidyDir: dir, now: () => new Date(NOW) });
  assert.equal(res.moved, 1200);
  assert.deepEqual(seen.map(o => [o.moved.length, o.incomplete]), [[0, 'started, not finished'], [500, 'started, not finished'], [1000, 'started, not finished']]);
  const done = lastOperation(dir);
  assert.equal(done.incomplete, undefined);
  assert.deepEqual(done.chunks, [[500, 500], [500, 500], [200, 200]]);
  assert.equal((await readdir(dir)).filter(x => /^op-/.test(x)).length, 1);
});

test('a batch that fails before anything moved leaves nothing to undo', async () => {
  const box = fakeMailbox({ inbox: manyLetters(10), failMoveAt: 1 });
  const dir = await tmp();
  const ctx = { confirmFn: async () => true };
  const deps = { cfg: on, stored, createClient: box.createClient, tidyDir: dir, now: () => new Date(NOW), await: true };
  await runMailTool({ action: 'scan' }, ctx, deps);
  const res = await runMailTool({ action: 'trash' }, ctx, deps);
  assert.equal(res.moved, 0);
  assert.match(res.interrupted, /could not be reached/);
  assert.equal(lastOperation(dir), null);
  assert.match((await runMailTool({ action: 'undo' }, ctx, deps)).error, /no clean-up to undo/);
  assert.equal(loadScan(dir).messages.length, 10);
});

test('undo refuses when Trash is no longer the folder the log was written against', async () => {
  const box = fakeMailbox({ inbox: realisticInbox() });
  const dir = await tmp();
  const ctx = { confirmFn: async () => true };
  const deps = { cfg: on, stored, createClient: box.createClient, tidyDir: dir, now: () => new Date(NOW), await: true };
  await runMailTool({ action: 'scan' }, ctx, deps);
  assert.equal((await runMailTool({ action: 'trash' }, ctx, deps)).moved, 4);
  box.trashUidValidity = 6n;
  const res = await runMailTool({ action: 'undo' }, ctx, deps);
  assert.match(res.error, /Trash folder was rebuilt.*nothing was moved back/);
  assert.equal(box.boxes['[Gmail]/Trash'].length, 4);
  assert.ok(lastOperation(dir)); // still there to undo, not marked undone
  // An operation logged before 2026-11-29 has no such value and is restored as before.
  const old = fakeMailbox({ inbox: realisticInbox() });
  const moved = await moveToTrash(account, { uids: [11], uidValidity: '77' }, { createClient: old.createClient });
  assert.equal((await restoreFromTrash(account, { trash: moved.trash, moved: moved.moved }, { createClient: old.createClient })).restored, 1);
});

test('letters you wrote to the sender of are held for review, not moved, until you list the sender', async () => {
  const inbox = [...realisticInbox(), letter(30, 'support@watch.co.uk', { headers: LIST, name: 'Katie (Support)' }), letter(31, 'support@watch.co.uk', {})];
  const box = fakeMailbox({ inbox, sent: [sentTo('anna@x.org'), sentTo('support@watch.co.uk')] });
  const dir = await tmp();
  const ctx = { confirmFn: async () => true };
  const deps = { cfg: on, stored, createClient: box.createClient, tidyDir: dir, now: () => new Date(NOW), await: true };
  const over = await runMailTool({ action: 'scan' }, ctx, deps);
  assert.equal(over.review.letters, 3); // jane's one + the two from support
  assert.match(over.rule, /machine-marked letters from senders you have written to/);
  const rows = (await runMailTool({ action: 'senders', group: 'review' }, ctx, deps)).rows;
  assert.deepEqual(rows.find(r => r.address === 'support@watch.co.uk').why, 'machine-sent, but you have written to them');
  await runMailTool({ action: 'trash' }, ctx, deps);
  assert.equal(box.boxes.INBOX.filter(m => m.envelope.from[0].address === 'support@watch.co.uk').length, 2);
});

test('nothing to move for a named sender: the answer says where its letters stand', async () => {
  const box = fakeMailbox({ inbox: realisticInbox(), sent: [sentTo('anna@x.org')] });
  const dir = await tmp();
  const asked = [];
  const ctx = { confirmFn: async (t) => { asked.push(t); return true; } };
  const deps = { cfg: on, stored, createClient: box.createClient, tidyDir: dir, now: () => new Date(NOW), await: true };
  await runMailTool({ action: 'scan' }, ctx, deps);
  const review = await runMailTool({ action: 'trash', sender: 'jane.doe@corp.com' }, ctx, deps);
  assert.equal(review.moved, 0);
  assert.deepEqual(review.groups, { keep: 1, review: 1, remove: 0 }); // one answered (kept), one unknown
  assert.match(review.note, /2 letters in the inbox: 1 in "keep", 1 in "review".*If the user asked for this sender to be removed, put it on the remove list/);
  const none = await runMailTool({ action: 'trash', sender: 'nobody@nowhere.org' }, ctx, deps);
  assert.match(none.note, /no letters from nobody@nowhere\.org/);
  const dated = await runMailTool({ action: 'preview', sender: 'news@shop.com', newerThanDays: 1 }, ctx, deps);
  assert.equal(dated.wouldMove, 0);
  assert.match(dated.standing.note, /2 in "remove" but outside the dates asked for/);
  assert.deepEqual(asked, []); // none of these asked the user anything
  assert.deepEqual(senderStanding(loadScan(dir), emptyRules(), 'shop.com'), { letters: 2, keep: 0, remove: 2, review: 0, why: 'mailing list' });
});

test('a sender given by name is used when exactly one fits; otherwise the candidates come back', async () => {
  const inbox = [...realisticInbox(), letter(40, 'news@mailing.railco.it', { headers: LIST, name: 'RAILCO' }), letter(41, 'promo@shop.com', { headers: LIST, name: 'Shop deals' })];
  const box = fakeMailbox({ inbox });
  const dir = await tmp();
  const asked = [];
  const ctx = { confirmFn: async (t) => { asked.push(t); return true; } };
  const deps = { cfg: on, stored, createClient: box.createClient, tidyDir: dir, now: () => new Date(NOW), await: true };
  await runMailTool({ action: 'scan' }, ctx, deps);
  assert.deepEqual(findSenders(loadScan(dir), 'RAILCO').map(s => s.address), ['news@mailing.railco.it']);
  const pre = await runMailTool({ action: 'preview', sender: 'RAILCO' }, ctx, deps);
  assert.equal(pre.wouldMove, 1);
  assert.equal(pre.limitedTo, 'only news@mailing.railco.it');
  const many = await runMailTool({ action: 'trash', sender: 'shop' }, ctx, deps);
  assert.match(many.error, /"shop" matches 2 senders/);
  assert.deepEqual(many.candidates.map(c => c.address), ['news@shop.com', 'promo@shop.com']);
  assert.match((await runMailTool({ action: 'trash', sender: 'zzz' }, ctx, deps)).error, /No sender in the scanned inbox has "zzz"/);
  assert.deepEqual(asked, []);
  const moved = await runMailTool({ action: 'trash', sender: 'Railco' }, ctx, deps);
  assert.equal(moved.moved, 1);
  assert.match(asked[0], /Limited to: only news@mailing\.railco\.it/); // the approval names the address, not the word
});

test('a limit above the card setting is said to have been cut', async () => {
  const box = fakeMailbox({ inbox: manyLetters(150) });
  const dir = await tmp();
  const ctx = { confirmFn: async () => true };
  const deps = { cfg: { ...on, tidyBatch: 100 }, stored, createClient: box.createClient, tidyDir: dir, now: () => new Date(NOW), await: true };
  await runMailTool({ action: 'scan' }, ctx, deps);
  const res = await runMailTool({ action: 'trash', limit: 35021 }, ctx, deps);
  assert.equal(res.moved, 100);
  assert.match(res.note, /^"limit" 35,021 is above the user's setting; one approval moves at most 100\./);
});

test('a call without an action is a draft only when it brings a letter', async () => {
  const res = await runMailTool({ search: 'newer_than:1d', folder: 'inbox' }, {}, { cfg: on, stored });
  assert.match(res.error, /^"action" is missing\. Use draft/);
  const draft = await runMailTool({ to: 'anna@x.org', subject: 'Hi', body: 'Hello' }, {}, { cfg: on, stored });
  assert.match(draft.error, /Saving a draft needs the user's approval/); // it went down the draft path
});

test('an id in the form of Gmail\'s web page is answered with where real ids come from', () => {
  assert.throws(() => parseMessageId('19473779c385a5f3'), /form of id Gmail's web page uses.*search again, or read the earlier results back with conversation_read/);
  assert.throws(() => parseMessageId('hello'), (e) => /is not a message id/.test(e.message) && !/web page/.test(e.message));
  assert.deepEqual(parseMessageId('1234@INBOX'), { uid: 1234, folder: 'INBOX' });
});
