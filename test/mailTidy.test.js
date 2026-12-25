import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  BIT, marksOf, classify, reasonOf, parseEntries, matchesEntry, summarize, senderTable,
  selectForRemoval, removalApprovalText, scanProblem, clampBatch, runScan, moveToTrash, restoreFromTrash,
  loadScan, saveScan, lastOperation, movedSoFar, SCAN_MAX_AGE_MS, DEFAULT_BATCH, MAX_BATCH, MIN_BATCH,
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
  assert.equal(classify(BIT.personalHost), 'keep');            // never written to, never answered — still a person
  assert.equal(classify(BIT.known), 'keep');
  assert.equal(classify(BIT.answered), 'keep');
  assert.equal(classify(BIT.list), 'remove');
  assert.equal(classify(BIT.service), 'remove');
  assert.equal(classify(BIT.robot), 'remove');
  assert.equal(classify(BIT.known | BIT.list), 'review');         // machine-sent, but you wrote to them: your call
  assert.equal(classify(BIT.known | BIT.robot), 'review');  // the support desk answering your letter
  assert.equal(classify(BIT.known | BIT.service), 'review'); // a person writing through the company's mail system
  assert.equal(reasonOf(BIT.known | BIT.list), 'machine-sent, but you have written to them');
  assert.equal(classify(BIT.personalHost | BIT.service), 'remove');
  assert.equal(classify(0), 'review');                      // no mark either way
  assert.equal(classify(BIT.list | BIT.starred), 'keep');       // a star always wins
  assert.equal(classify(BIT.list | BIT.fromMe), 'keep');
});

test('there are no lists: the same marks always sort the same way, whoever the sender is', () => {
  assert.equal(classify.length, 1);
  assert.equal(reasonOf(BIT.list | BIT.service), 'mailing list');
  assert.equal(reasonOf(0), 'unknown sender, no machine mark');
  assert.equal(matchesEntry('alerts@mail.bank.com', ['bank.com']), true);
  assert.equal(matchesEntry('a@notbank.com', ['bank.com']), false);
});

test('sender filters: addresses and domains only', () => {
  assert.deepEqual(parseEntries('Anna@X.org, bank.com; @shop.io  bank.com').list, ['anna@x.org', 'bank.com', 'shop.io']);
  assert.deepEqual(parseEntries(undefined).list, []);
  assert.match(parseEntries('everything').error, /neither a mail address nor a domain/);
  assert.match(parseEntries('*@*.com').error, /neither/);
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

test('summary and sender tables follow the rule', () => {
  const scan = sampleScan();
  assert.deepEqual(summarize(scan), { total: 9, unread: 4, keep: { letters: 3, senders: 3 }, remove: { letters: 4, senders: 2 }, review: { letters: 2, senders: 1 } });
  assert.deepEqual(senderTable(scan, { group: 'review' }), { senders: 1, rows: [{ address: 'jane.doe@corp.com', name: 'Jane', letters: 2, unread: 1, first: '2026-05-12', last: '2026-08-20', why: 'unknown sender, no machine mark' }] });
  const rm = senderTable(scan, { group: 'remove' });
  assert.deepEqual(rm.rows.map(r => [r.address, r.letters, r.why]), [['news@shop.com', 3, 'mailing list'], ['noreply@bank.com', 1, 'automated address']]);
  assert.deepEqual(senderTable(scan, { group: 'remove', limit: 1, offset: 1 }).rows.map(r => r.address), ['noreply@bank.com']);
});

test('what one step would move: only the remove group, oldest first, filters and the batch limit', () => {
  const scan = sampleScan();
  const all = selectForRemoval(scan, { now: NOW });
  assert.deepEqual(all.uids, [1, 7, 2, 3]);          // never 8 (starred), never keep or review
  assert.equal(all.matched, 4);
  assert.deepEqual(all.senders, [['news@shop.com', 3], ['noreply@bank.com', 1]]);
  assert.deepEqual([all.first, all.last], ['2024-06-11', '2026-11-18']);
  assert.deepEqual(selectForRemoval(scan, { olderThanDays: 365, now: NOW }).uids, [1, 7, 2]);
  assert.deepEqual(selectForRemoval(scan, { sender: 'shop.com', now: NOW }).uids, [1, 2, 3]);
  assert.deepEqual(selectForRemoval(scan, { newerThanDays: 30, now: NOW }).uids, [3]);        // "the last 30 days"
  assert.deepEqual(selectForRemoval(scan, { newerThanDays: 1, now: NOW }).uids, []);         // nothing from today
  assert.deepEqual(selectForRemoval(scan, { newerThanDays: 450, olderThanDays: 100, now: NOW }).uids, [2]);
  const batch = selectForRemoval(scan, { limit: 2, now: NOW });
  assert.deepEqual([batch.uids, batch.matched], [[1, 7], 4]);
  // The review group moves only when its sender is named — for that step, nothing is remembered.
  const named = selectForRemoval(scan, { sender: 'jane.doe@corp.com', now: NOW });
  assert.deepEqual([named.uids, named.fromReview], [[5, 6], 2]);
  assert.deepEqual(selectForRemoval(scan, { sender: 'corp.com, shop.com', limit: 9, now: NOW }).uids, [1, 2, 5, 6, 3]);
  assert.equal(all.fromReview, 0);
  // The keep group never moves, named or not.
  assert.deepEqual(selectForRemoval(scan, { sender: 'anna@x.org, bob@yahoo.com', now: NOW }).uids, []);
  assert.deepEqual(selectForRemoval(scan, { sender: 'bank.com', now: NOW }).uids, [7]); // 8 is starred
  // "except" leaves senders out of one batch.
  assert.deepEqual(selectForRemoval(scan, { except: 'bank.com', now: NOW }).uids, [1, 2, 3]);
  assert.deepEqual(selectForRemoval(scan, { sender: 'shop.com', except: 'news@shop.com', now: NOW }).uids, []);
});

test('the approval prompt names the count, where they go, the senders and that nothing is deleted for good', () => {
  const text = removalApprovalText({ account: ME, selection: selectForRemoval(sampleScan(), { limit: 3, now: NOW }), samples: ['news@shop.com — Sale!'], trash: 'Trash', note: 'Limited to: older than 365 days.' });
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

function fakeMailbox({ inbox = [], all = null, sent = [], uidValidity = 77n, trashName = '[Gmail]/Trash', trashUidValidity = 5n, failMoveAt = 0, unconfirmed = [] } = {}) {
  const boxes = { INBOX: [...inbox], [trashName]: [], '[Gmail]/Sent Mail': [...sent], ...(all ? { '[Gmail]/All Mail': [...all] } : {}) };
  let nextTrashUid = 500, nextInboxUid = 9000;
  const log = { calls: [], locks: [], moves: [] };
  const createClient = async () => {
    let open = null;
    const client = {
      connect: async () => { log.calls.push('connect'); }, logout: async () => { log.calls.push('logout'); },
      list: async () => [{ path: 'INBOX', specialUse: '\\Inbox' }, { path: '[Gmail]/Sent Mail', specialUse: '\\Sent' }, ...(trashName ? [{ path: trashName, specialUse: '\\Trash' }] : []), ...(all ? [{ path: '[Gmail]/All Mail', specialUse: '\\All' }] : [])],
      getMailboxLock: async (path, opts) => { log.locks.push({ path, readOnly: opts?.readOnly === true }); open = path; client.mailbox = { exists: boxes[path].length, uidValidity: path === trashName ? box.trashUidValidity : uidValidity }; return { release() {} }; },
      status: async (path) => ({ path, uidValidity: path === trashName ? box.trashUidValidity : uidValidity, uidNext: nextTrashUid }),
      search: async (criteria) => { log.calls.push('search'); const want = String(criteria.uid || '').split(',').map(Number); return boxes[open].filter(m => want.includes(m.uid)).map(m => m.uid); },
      async *fetch(range, query, opts) {
        const from = /^(\d+):\*$/.exec(String(range)); // "500:*" by uid: everything from that uid on
        const want = opts?.uid && !from ? String(range).split(',').map(Number) : null;
        for (const m of [...boxes[open]]) if (from && opts?.uid ? m.uid >= Number(from[1]) : (!want || want.includes(m.uid))) yield m;
      },
      messageMove: async (uids, dest, opts) => {
        log.calls.push('move'); log.moves.push({ from: open, to: dest, n: uids.length, uid: opts?.uid });
        if (failMoveAt && log.moves.length === failMoveAt) throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }); // the connection drops on this chunk
        const uidMap = new Map();
        for (const uid of uids) {
          const i = boxes[open].findIndex(m => m.uid === uid);
          if (i < 0) continue; // already gone: the server just skips it
          const [m] = boxes[open].splice(i, 1);
          const moved = { ...m, uid: dest === 'INBOX' ? nextInboxUid++ : nextTrashUid++ };
          boxes[dest].push(moved); if (dest === 'INBOX' || !unconfirmed.includes(uid)) uidMap.set(uid, moved.uid); // an unconfirmed letter moves, but the server's answer leaves it out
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
  for (const action of ['scan', 'overview', 'senders', 'preview', 'trash', 'undo']) {
    assert.match((await runMailTool({ action }, { confirmFn: async () => true }, { cfg: { ...DEFAULTS, readMail: true }, stored, createClient: box.createClient, tidyDir: await tmp() })).error, /clean-up is turned off/);
  }
  assert.deepEqual(box.log.calls, []);
  assert.equal(plugin.defaults.tidyMail, false);
  assert.equal((await runMailTool({ action: 'status' }, {}, { cfg: on, stored })).canCleanUp, true);
});

test('scan → overview → senders → trash → undo, each move approved, the mailbox ending as it began', async () => {
  const box = fakeMailbox({ inbox: realisticInbox(), sent: [sentTo('anna@x.org')] });
  const dir = await tmp();
  const asked = [];
  const ctx = { autorun: true, confirmFn: async (t) => { asked.push(t); return true; } };
  const deps = { cfg: on, stored, createClient: box.createClient, tidyDir: dir, now: () => new Date(NOW), await: true };

  assert.match((await runMailTool({ action: 'trash' }, ctx, deps)).error, /not been scanned yet/); // nothing without a scan
  const overview = await runMailTool({ action: 'scan' }, ctx, deps);
  assert.deepEqual([overview.keep, overview.remove, overview.review], [{ letters: 4, senders: 4 }, { letters: 4, senders: 3 }, { letters: 1, senders: 1 }]);
  assert.match(overview.rule, /moved only when you name the sender/);
  assert.equal(overview.lists, undefined);
  assert.equal(asked.length, 0); // scanning and looking need no approval

  const review = await runMailTool({ action: 'senders' }, ctx, deps);
  assert.equal(Object.keys(review)[0], 'caution');
  assert.deepEqual(review.rows.map(r => [r.address, r.letters]), [['jane.doe@corp.com', 1]]); // her other letter was answered → kept

  // Nothing is kept from one step to the next: no lists, no file besides the scan and the log.
  assert.match((await runMailTool({ action: 'rules', remove: 'corp.com' }, ctx, deps)).error, /no keep \/ remove lists any more.*"trash" with "sender"/);
  assert.deepEqual((await readdir(dir)).sort(), ['scan.json']);

  const first = await runMailTool({ action: 'trash', limit: 3 }, ctx, deps);
  assert.match(asked[0], /^Move 3 letters from the inbox of me@gmail\.com to "Trash"\?/);
  assert.match(asked[0], /one batch; 1 more match/);
  assert.match(asked[0], /Examples:\n {2}news@shop\.com — S11/);
  assert.equal(first.moved, 3);
  assert.equal(movedSoFar(ME, dir), 3);
  assert.equal(movedSoFar('other@gmail.com', dir), 0);
  assert.equal(first.deletedForGood, 0);
  assert.equal(first.remainingInThisSelection, 1);
  assert.deepEqual(box.boxes['[Gmail]/Trash'].map(m => m.envelope.from[0].address).sort(), ['deals@travel.io', 'news@shop.com', 'noreply@bank.com']);
  assert.equal(loadScan(dir).messages.length, 6); // the scan forgets what left the inbox

  const second = await runMailTool({ action: 'trash' }, ctx, deps);
  assert.equal(second.moved, 1);
  assert.equal(second.remainingInThisSelection, 0);
  // What is left in the inbox: everything personal, the review sender nobody named, and the starred bank letter.
  assert.deepEqual(box.boxes.INBOX.map(m => m.envelope.from[0].address).sort(), ['Anna@X.org', 'bob@yahoo.com', 'jane.doe@corp.com', 'jane.doe@corp.com', 'noreply@bank.com']);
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
  assert.match(today._markdown, /Would go to Trash from the inbox \(from the last 1 day\): 2 letters/);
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
  // Naming a sender does not skip the question either.
  assert.match((await runMailTool({ action: 'trash', sender: 'jane.doe@corp.com' }, { autorun: true }, deps)).error, /needs the user's approval/);
  assert.match((await runMailTool({ action: 'trash', sender: 'jane.doe@corp.com' }, { confirmFn: async () => false }, deps)).error, /declined\. Nothing was moved/);
  assert.match((await runMailTool({ action: 'trash', except: 'all of them' }, { confirmFn: async () => true }, deps)).error, /except: .*neither a mail address nor a domain/);
  assert.equal(box.boxes.INBOX.length, 9);
  assert.deepEqual(box.log.moves, []);
  assert.equal(lastOperation(dir), null);
});

test('an old scan of a big inbox is refused, and the batch size on the card caps a step', async () => {
  const box = fakeMailbox({ inbox: realisticInbox() });
  const dir = await tmp();
  const ctx = { confirmFn: async () => true };
  await runMailTool({ action: 'scan' }, ctx, { cfg: on, stored, createClient: box.createClient, tidyDir: dir, now: () => new Date(NOW), await: true });
  const later = { cfg: on, stored, createClient: box.createClient, tidyDir: dir, now: () => new Date(NOW + SCAN_MAX_AGE_MS + 60000) };
  // a big inbox is not read again by itself: its day-old scan is refused
  const small = loadScan(dir);
  saveScan({ ...small, messages: Array.from({ length: 5001 }, (_, i) => [1000 + i, 0, at(100), BIT.list]) }, dir);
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

test('a review sender the user names is moved in that step — the kept letter stays, nothing is remembered', async () => {
  const box = fakeMailbox({ inbox: realisticInbox(), sent: [sentTo('anna@x.org')] });
  const dir = await tmp();
  const asked = [];
  const ctx = { confirmFn: async (t) => { asked.push(t); return true; } };
  const deps = { cfg: on, stored, createClient: box.createClient, tidyDir: dir, now: () => new Date(NOW), await: true };
  await runMailTool({ action: 'scan' }, ctx, deps);
  const pre = await runMailTool({ action: 'preview', sender: 'jane.doe@corp.com' }, ctx, deps);
  assert.deepEqual([pre.wouldMove, pre.fromReviewGroup], [1, 1]);
  assert.deepEqual(asked, []);
  const res = await runMailTool({ action: 'trash', sender: 'jane.doe@corp.com' }, ctx, deps);
  assert.deepEqual([res.moved, res.fromReviewGroup], [1, 1]);
  assert.match(asked[0], /^Move 1 letters.*\n.*\nLimited to: only jane\.doe@corp\.com\.\n1 of them are from senders the sorting rule left for your review — they are included because the sender was named\./);
  assert.deepEqual(box.boxes.INBOX.filter(m => m.envelope.from[0].address === 'jane.doe@corp.com').map(m => m.uid), [18]); // the one she was answered on
  // Asked again: only the kept letter is left, and the answer says why it stays.
  const again = await runMailTool({ action: 'trash', sender: 'jane.doe@corp.com' }, ctx, deps);
  assert.equal(again.moved, 0);
  assert.deepEqual(again.groups, { keep: 1, review: 0, remove: 0 });
  assert.match(again.note, /1 letter in the inbox: 1 in "keep" \(you answered\)\. The "keep" group is never moved/);
  assert.equal(asked.length, 1);
  // An unfiltered batch never touches review; "except" holds a sender back for one batch.
  box.boxes.INBOX.push(letter(50, 'new.person@firm.com', {}));
  await runMailTool({ action: 'scan' }, ctx, deps);
  const batch = await runMailTool({ action: 'trash', except: 'bank.com' }, ctx, deps);
  assert.equal(batch.moved, 3);
  assert.equal(batch.fromReviewGroup, undefined);
  assert.ok(box.boxes.INBOX.some(m => m.uid === 50) && box.boxes.INBOX.some(m => m.uid === 19));
  const none = await runMailTool({ action: 'trash', sender: 'nobody@nowhere.org' }, ctx, deps);
  assert.match(none.note, /no letters from nobody@nowhere\.org/);
  const dated = await runMailTool({ action: 'preview', sender: 'bank.com', newerThanDays: 1 }, ctx, deps);
  assert.equal(dated.wouldMove, 0);
  assert.match(dated.standing.note, /1 in "keep", 1 outside the dates or exceptions asked for/);
  assert.deepEqual(senderStanding(loadScan(dir), 'bank.com'), { letters: 2, keep: 1, remove: 1, review: 0, why: 'starred' });
  assert.deepEqual((await readdir(dir)).filter(f => !f.startsWith('op-')), ['scan.json']);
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
  assert.match((await runMailTool({ action: 'trash', sender: 'zzz' }, ctx, deps)).error, /No sender in the scan of the inbox has "zzz"/);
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

// ── The archive ──

const labeled = (m, ...labels) => ({ ...m, labels: new Set(labels) });
function realisticArchive() {
  return [
    labeled(letter(201, 'news@shop.com', { headers: LIST, daysAgo: 1500 }), '\\Important'),
    labeled(letter(202, 'news@shop.com', { headers: LIST, daysAgo: 1400 })),
    labeled(letter(203, 'deals@travel.io', { headers: SERVICE, daysAgo: 900 }), 'Trips'),          // filed under a label of the user's
    labeled(letter(204, 'Anna@X.org', { name: 'Anna Lee', daysAgo: 700 })),
    labeled(letter(205, 'noreply@bank.com', { daysAgo: 600, starred: true })),
    labeled(letter(206, 'jane.doe@corp.com', { daysAgo: 500 })),
    labeled(letter(207, 'news@shop.com', { headers: LIST, daysAgo: 3 }), '\\Inbox'),               // still in the inbox: not archived
    labeled(letter(208, ME, { daysAgo: 2 }), '\\Sent'),                                            // the user's own sent mail
    labeled(letter(209, ME, { daysAgo: 1 }), '\\Draft'),
  ];
}

test('marks and rule: a machine-sent letter under one of the user\'s labels waits for review', () => {
  assert.equal(marksOf({ from: 'deals@travel.io', headers: SERVICE, flags: flags('\\Seen'), labels: new Set(['Trips', '\\Important']) }), BIT.service | BIT.labeled);
  assert.equal(marksOf({ from: 'deals@travel.io', headers: SERVICE, flags: flags('\\Seen'), labels: new Set(['\\Important', '\\Starred']) }), BIT.service); // Gmail's own labels do not count
  assert.equal(classify(BIT.service | BIT.labeled), 'review');
  assert.equal(reasonOf(BIT.list | BIT.labeled), 'machine-sent, but filed under one of your labels');
  assert.equal(classify(BIT.labeled), 'review'); // a label alone changes nothing: unknown sender, no machine mark
});

test('the archive is scanned apart from the inbox: All Mail without inbox, sent and drafts — read-only', async () => {
  const box = fakeMailbox({ inbox: realisticInbox(), all: realisticArchive(), sent: [sentTo('anna@x.org')] });
  const scan = await runScan(account, { where: 'archive' }, { createClient: box.createClient, now: () => new Date(NOW) });
  assert.deepEqual(box.log.locks, [{ path: '[Gmail]/Sent Mail', readOnly: true }, { path: '[Gmail]/All Mail', readOnly: true }]);
  assert.deepEqual([scan.where, scan.folder], ['archive', '[Gmail]/All Mail']);
  assert.deepEqual(scan.messages.map(r => r[0]), [201, 202, 203, 204, 205, 206]);
  assert.deepEqual(summarize(scan), { total: 6, unread: 0, keep: { letters: 2, senders: 2 }, remove: { letters: 2, senders: 1 }, review: { letters: 2, senders: 2 } });
  // An account that shows no All Mail folder over IMAP is told how to turn it on.
  const hidden = fakeMailbox({ inbox: realisticInbox() });
  await assert.rejects(() => runScan(account, { where: 'archive' }, { createClient: hidden.createClient }), /no "All Mail" folder over IMAP.*Show in IMAP/);
});

test('archive clean-up end to end: its own scan, moves out of All Mail, undo puts them back there', async () => {
  const box = fakeMailbox({ inbox: realisticInbox(), all: realisticArchive(), sent: [sentTo('anna@x.org')] });
  const dir = await tmp();
  const asked = [];
  const ctx = { confirmFn: async (t) => { asked.push(t); return true; } };
  const deps = { cfg: on, stored, createClient: box.createClient, tidyDir: dir, now: () => new Date(NOW), await: true };

  assert.match((await runMailTool({ action: 'preview', where: 'archive' }, ctx, deps)).error, /The archive has not been scanned yet\. Run action "scan" with where "archive"/);
  const inboxOverview = await runMailTool({ action: 'scan' }, ctx, deps);
  assert.equal(inboxOverview.inbox, 9);
  // The inbox scan says nothing about the archive: that needs its own.
  assert.match((await runMailTool({ action: 'trash', where: 'archive' }, ctx, deps)).error, /archive has not been scanned yet/);
  const over = await runMailTool({ action: 'scan', where: 'archive' }, ctx, deps);
  assert.deepEqual([over.where, over.archived, over.inbox], ['archive', 6, undefined]);
  assert.match(over._markdown, /^\*\*Archive clean-up\*\*/);
  assert.deepEqual((await readdir(dir)).sort(), ['scan-archive.json', 'scan.json']);
  assert.equal(loadScan(dir).messages.length, 9);            // the inbox scan is untouched
  assert.equal(loadScan(dir, 'archive').messages.length, 6);

  const review = await runMailTool({ action: 'senders', where: 'archive' }, ctx, deps);
  assert.deepEqual(review.rows.map(r => [r.address, r.why]), [['deals@travel.io', 'machine-sent, but filed under one of your labels'], ['jane.doe@corp.com', 'unknown sender, no machine mark']]);
  const pre = await runMailTool({ action: 'preview', where: 'archive' }, ctx, deps);
  assert.deepEqual([pre.where, pre.wouldMove], ['archive', 2]);
  assert.equal(asked.length, 0);

  const res = await runMailTool({ action: 'trash', where: 'archive' }, ctx, deps);
  assert.match(asked[0], /^Move 2 letters from the archive of me@gmail\.com to "Trash"\?/);
  assert.deepEqual([res.moved, res.from], [2, 'the archive']);
  assert.deepEqual(box.log.moves.at(-1), { from: '[Gmail]/All Mail', to: '[Gmail]/Trash', n: 2, uid: true });
  assert.deepEqual(box.boxes['[Gmail]/All Mail'].map(m => m.uid), [203, 204, 205, 206, 207, 208, 209]); // labeled, personal, starred, review, inbox, sent, draft all stay
  assert.equal(box.boxes.INBOX.length, 9);                    // an archive clean-up never touches the inbox
  assert.equal(loadScan(dir).messages.length, 9);
  assert.equal(loadScan(dir, 'archive').messages.length, 4);
  const op = lastOperation(dir);
  assert.deepEqual([op.where, op.from], ['archive', '[Gmail]/All Mail']);

  // And the inbox clean-up still works on the inbox scan.
  const inboxBatch = await runMailTool({ action: 'trash' }, ctx, deps);
  assert.match(asked[1], /^Move 4 letters from the inbox of/);
  assert.equal(inboxBatch.from, 'the inbox');

  assert.equal((await runMailTool({ action: 'undo' }, ctx, deps)).restored, 4); // the inbox batch
  const undo = await runMailTool({ action: 'undo' }, ctx, deps);                // the archive batch
  assert.match(asked.at(-1), /^Move 2 letters back from "\[Gmail\]\/Trash" to the archive\? \(the archive clean-up of/);
  assert.equal(undo.restored, 2);
  assert.match(undo.note, /back in the archive \(All Mail\), not in the inbox/);
  assert.equal(box.boxes['[Gmail]/All Mail'].length, 9);
  assert.equal(box.boxes.INBOX.length, 9);
  assert.equal(box.boxes['[Gmail]/Trash'].length, 0);
});

test('the card offers both scans and says which one is running', async () => {
  assert.match(plugin.prompt.toString(), /pass where "archive" on EVERY clean-up call/);
  assert.match(plugin.tools.mail.parameters.where, /inbox \(default\) \| archive/);
});

test('a scan that is still recent is not repeated: "scan" answers from it unless a fresh one is asked for', async () => {
  const box = fakeMailbox({ inbox: realisticInbox(), all: realisticArchive() });
  const dir = await tmp();
  let clock = NOW;
  const deps = { cfg: on, stored, createClient: box.createClient, tidyDir: dir, now: () => new Date(clock), await: true };
  const first = await runMailTool({ action: 'scan', where: 'archive' }, {}, deps);
  assert.equal(first.alreadyScanned, undefined);
  const connects = () => box.log.calls.filter(c => c === 'connect').length;
  assert.equal(connects(), 1);
  clock += 3 * 60 * 1000; // the user scanned with the card button; three minutes later the model is asked for figures
  const again = await runMailTool({ action: 'scan', where: 'archive' }, {}, deps);
  assert.equal(again.archived, 6);
  assert.match(again.alreadyScanned, /^3 minutes ago — not scanned again/);
  assert.equal(connects(), 1);                                   // nothing was read from the server
  assert.match((await runMailTool({ action: 'scan' }, {}, deps)).scanned, /UTC/); // the inbox has no scan yet: that one runs
  assert.equal(connects(), 2);
  await runMailTool({ action: 'scan', where: 'archive', again: true }, {}, deps); // asked for a fresh one
  assert.equal(connects(), 3);
  clock += 13 * 60 * 60 * 1000;                                  // half a day later the archive is read again
  assert.equal((await runMailTool({ action: 'scan', where: 'archive' }, {}, deps)).alreadyScanned, undefined);
  assert.equal(connects(), 4);
  assert.match(plugin.prompt.toString(), /For figures .* call "overview"/);
});

test('letters the server moved without confirming are found in Trash by their permanent id, so undo covers them', async () => {
  // Chunks of 500. The second chunk's 500 letters move, but the server's answer names none of them.
  const inbox = manyLetters(1200).map(m => ({ ...m, emailId: `gm-${m.uid}` }));
  const silent = inbox.slice(500, 1000).map(m => m.uid);
  const box = fakeMailbox({ inbox, unconfirmed: silent });
  box.boxes['[Gmail]/Trash'].push({ uid: 499, emailId: 'gm-older', envelope: { from: [{ address: 'x@y.com' }] } }); // was in Trash before the batch
  const dir = await tmp();
  const ctx = { confirmFn: async () => true };
  const deps = { cfg: on, stored, createClient: box.createClient, tidyDir: dir, now: () => new Date(NOW), await: true };
  await runMailTool({ action: 'scan' }, ctx, deps);
  const res = await runMailTool({ action: 'trash' }, ctx, deps);
  assert.equal(res.moved, 1200);
  assert.equal(res.confirmedAfterwards, 500);
  assert.equal(res.alreadyGoneFromInbox, undefined);
  const op = lastOperation(dir);
  assert.equal(op.moved.length, 1200);
  assert.deepEqual(op.chunks, [[500, 500], [500, 0], [200, 200], [0, 500]]);
  assert.deepEqual(op.unconfirmedChunks, [{ chunk: 1, asked: 500, confirmed: 0, answer: 'accepted, no confirmation' }]);
  assert.deepEqual(op.absent, []);
  assert.deepEqual(box.log.locks.at(-1), { path: '[Gmail]/Trash', readOnly: true }); // Trash was only read
  assert.equal(loadScan(dir).messages.length, 0);
  const back = await runMailTool({ action: 'undo' }, ctx, deps);
  assert.equal(back.restored, 1200);
  assert.equal(box.boxes.INBOX.length, 1200);
  assert.deepEqual(box.boxes['[Gmail]/Trash'].map(m => m.uid), [499]); // the older letter in Trash was never touched
});

test('without permanent ids an unconfirmed letter is only dropped from the scan, as before', async () => {
  const inbox = manyLetters(10);
  const box = fakeMailbox({ inbox, unconfirmed: [100, 101] });
  const res = await moveToTrash(account, { uids: inbox.map(m => m.uid), uidValidity: '77' }, { createClient: box.createClient });
  assert.equal(res.moved.length, 8);
  assert.deepEqual(res.absent, [100, 101]);
  assert.equal(res.recovered, 0);
  assert.deepEqual(res.unconfirmedChunks, [{ chunk: 0, asked: 10, confirmed: 8, answer: 'partly confirmed' }]);
});

test('after an undo the next scan reads the folder again, however recent the stored scan is', async () => {
  const box = fakeMailbox({ inbox: realisticInbox(), all: realisticArchive() });
  const dir = await tmp();
  const ctx = { confirmFn: async () => true };
  const deps = { cfg: on, stored, createClient: box.createClient, tidyDir: dir, now: () => new Date(NOW), await: true };
  await runMailTool({ action: 'scan', where: 'archive' }, ctx, deps);
  await runMailTool({ action: 'scan' }, ctx, deps);
  assert.equal((await runMailTool({ action: 'trash', where: 'archive' }, ctx, deps)).moved, 2);
  assert.match((await runMailTool({ action: 'scan', where: 'archive' }, ctx, deps)).alreadyScanned, /not scanned again/); // a batch alone does not force a rescan
  const undo = await runMailTool({ action: 'undo' }, ctx, deps);
  assert.match(undo.note, /left out of the figures and of the next batches until the next "scan"/);
  assert.equal(loadScan(dir, 'archive').messages.length, 4);          // the two restored letters are not listed…
  assert.match((await runMailTool({ action: 'scan' }, ctx, deps)).alreadyScanned, /not scanned again/); // the inbox scan is not affected
  const fresh = await runMailTool({ action: 'scan', where: 'archive' }, ctx, deps);
  assert.equal(fresh.alreadyScanned, undefined);                       // …until this scan, which really ran
  assert.equal(fresh.archived, 6);
  assert.equal(loadScan(dir, 'archive').restoredSince, undefined);
});

// ── A scan that is not fresh, 2026-11-29 ──

test('inbox steps read the inbox again when the scan is older than five minutes, so newer letters are sorted too', async () => {
  const box = fakeMailbox({ inbox: realisticInbox() });
  const dir = await tmp();
  const ctx = { confirmFn: async () => true };
  const base = { cfg: on, stored, createClient: box.createClient, tidyDir: dir, timeZone: 'UTC' };
  await runMailTool({ action: 'scan' }, ctx, { ...base, now: () => new Date(NOW), await: true });
  // 71 minutes later three promotions have arrived
  box.boxes.INBOX.push(letter(51, 'deals@outdoor.com', { headers: LIST, daysAgo: 0 }), letter(52, 'cruise@sea.com', { headers: LIST, daysAgo: 0 }), letter(53, 'store@toys.com', { headers: SERVICE, daysAgo: 0 }));
  const later = { ...base, now: () => new Date(NOW + 71 * 60000) };
  const pre = await runMailTool({ action: 'preview' }, ctx, later);
  assert.match(pre.scanRefreshed, /read again/);
  assert.equal(pre.notInThisScan, undefined);
  assert.ok(pre.topSenders.some(s => s.address === 'deals@outdoor.com'));
  const moved = await runMailTool({ action: 'trash' }, ctx, { ...base, now: () => new Date(NOW + 72 * 60000) });
  assert.equal(moved.scanRefreshed, undefined);            // a minute later the scan is still fresh
  assert.match(moved.scanned, /1 minute ago/);
  assert.deepEqual(box.boxes.INBOX.filter(m => [51, 52, 53].includes(m.uid)), []); // the newcomers went with the batch
  assert.equal(moved.stillIn.remove, 0);
  assert.equal(moved.stillIn.keep + moved.stillIn.review, box.boxes.INBOX.length);
});

test('a scan that is not read again says when it was made and that newer letters are in no group', async () => {
  const all = [letter(21, 'news@shop.com', { headers: LIST, daysAgo: 500 }), letter(22, 'anna@x.org', { daysAgo: 400 })];
  const box = fakeMailbox({ inbox: [], all, sent: [sentTo('anna@x.org')] });
  const dir = await tmp();
  const base = { cfg: on, stored, createClient: box.createClient, tidyDir: dir, timeZone: 'UTC' };
  await runMailTool({ action: 'scan', where: 'archive' }, {}, { ...base, now: () => new Date(NOW), await: true });
  const scans = box.log.locks.length;
  const pre = await runMailTool({ action: 'preview', where: 'archive' }, {}, { ...base, now: () => new Date(NOW + 3 * 3600000) });
  assert.equal(pre.scanRefreshed, undefined);
  assert.equal(box.log.locks.length, scans);               // the archive was not read again
  assert.match(pre.scanned, /\(3 hours ago\)/);
  assert.match(pre.notInThisScan, /NOT in "keep"/);
  // the clean-up lines are in the prompt only while its switch is on: set here, not taken from
  // whatever this machine's data/plugins.json holds
  await plugin.configChanged({ ...on }, { tidyMail: true });
  assert.match(plugin.prompt(), /Never explain from memory/);
  await plugin.configChanged({ ...on, tidyMail: false }, { tidyMail: false });
  assert.doesNotMatch(plugin.prompt(), /Never explain from memory/);
});

// ── "Trash that one": a letter the user names ──

test('a letter named by id is moved whatever its group, after an approval that shows it, and undo brings it back', async () => {
  const box = fakeMailbox({ inbox: realisticInbox(), sent: [sentTo('anna@x.org')] });
  const dir = await tmp();
  const asked = [];
  const ctx = { confirmFn: async (t) => { asked.push(t); return true; } };
  const deps = { cfg: on, stored, createClient: box.createClient, tidyDir: dir, now: () => new Date(NOW), await: true };
  await runMailTool({ action: 'scan' }, ctx, deps);
  assert.equal((await runMailTool({ action: 'trash', sender: 'anna@x.org' }, ctx, deps)).moved, 0); // keep: a batch never takes it
  const r = await runMailTool({ action: 'trash', id: '15@INBOX' }, ctx, deps);
  assert.equal(r.moved, 1);
  assert.match(asked.at(-1), /Move this letter from the inbox/);
  assert.match(asked.at(-1), /anna@x\.org — S15/i);
  assert.match(asked.at(-1), /can be a letter from a person/);
  assert.equal(box.boxes.INBOX.some(m => m.uid === 15), false);
  assert.equal(box.boxes['[Gmail]/Trash'].length, 1);
  assert.equal(loadScan(dir).messages.some(row => row[0] === 15), false);
  const back = await runMailTool({ action: 'undo' }, ctx, deps);
  assert.equal(back.restored, 1);
  assert.equal(box.boxes.INBOX.filter(m => m.envelope.from[0].address === 'Anna@X.org').length, 1);
});

test('named letters: no scan needed, inbox ids only, at most twenty, nothing without approval', async () => {
  const box = fakeMailbox({ inbox: realisticInbox() });
  const dir = await tmp();
  const deps = { cfg: on, stored, createClient: box.createClient, tidyDir: dir, now: () => new Date(NOW) };
  const yes = { confirmFn: async () => true };
  assert.match((await runMailTool({ action: 'trash', id: '458859@[Gmail]/All Mail' }, yes, deps)).error, /Only letters in the inbox/);
  assert.match((await runMailTool({ action: 'trash', id: 'abc' }, yes, deps)).error, /not a message id/);
  assert.match((await runMailTool({ action: 'trash', id: Array.from({ length: 21 }, (_, i) => `${i + 1}@INBOX`).join(',') }, yes, deps)).error, /At most 20/);
  assert.match((await runMailTool({ action: 'trash', id: '16@INBOX' }, {}, deps)).error, /needs the user's approval/);
  assert.match((await runMailTool({ action: 'trash', id: '16@INBOX' }, { confirmFn: async () => false }, deps)).error, /declined/);
  assert.match((await runMailTool({ action: 'trash', id: '999@INBOX' }, yes, deps)).note, /not in the inbox any more/);
  assert.equal(box.log.moves.length, 0);
  const two = await runMailTool({ action: 'trash', id: '16@INBOX, 17@INBOX' }, yes, deps); // never scanned: works all the same
  assert.equal(two.moved, 2);
  assert.equal(two.letters.length, 2);
  assert.equal(box.boxes.INBOX.length, 7);
});

test('two steps asked for in one round: the second waits for the re-read the first started, and the batch moves', async () => {
  const box = fakeMailbox({ inbox: realisticInbox() });
  const dir = await tmp();
  const ctx = { confirmFn: async () => true };
  const base = { cfg: on, stored, createClient: box.createClient, tidyDir: dir, timeZone: 'UTC' };
  await runMailTool({ action: 'scan' }, ctx, { ...base, now: () => new Date(NOW), await: true });
  box.boxes.INBOX.push(letter(61, 'deals@outdoor.com', { headers: LIST, daysAgo: 0 }));
  const later = { ...base, now: () => new Date(NOW + 30 * 60000) };
  const [senders, moved] = await Promise.all([
    runMailTool({ action: 'senders', group: 'remove' }, ctx, later),
    runMailTool({ action: 'trash' }, ctx, later),
  ]);
  assert.equal(senders.scanning, undefined);
  assert.equal(moved.scanning, undefined);
  assert.ok(moved.moved > 0);
  assert.equal(box.boxes.INBOX.some(m => m.uid === 61), false); // the newcomer went too
});
