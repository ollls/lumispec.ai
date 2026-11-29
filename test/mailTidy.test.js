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
  assert.equal(classify(BIT.known | BIT.list, 'anna@x.org', rules), 'remove');         // a shop you once wrote to still sends bulk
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

function fakeMailbox({ inbox, sent = [], uidValidity = 77n, trashName = '[Gmail]/Trash' } = {}) {
  const boxes = { INBOX: [...inbox], [trashName]: [], '[Gmail]/Sent Mail': [...sent] };
  let nextTrashUid = 500, nextInboxUid = 9000;
  const log = { calls: [], locks: [], moves: [] };
  const createClient = async () => {
    let open = null;
    const client = {
      connect: async () => { log.calls.push('connect'); }, logout: async () => { log.calls.push('logout'); },
      list: async () => [{ path: 'INBOX', specialUse: '\\Inbox' }, { path: '[Gmail]/Sent Mail', specialUse: '\\Sent' }, ...(trashName ? [{ path: trashName, specialUse: '\\Trash' }] : [])],
      getMailboxLock: async (path, opts) => { log.locks.push({ path, readOnly: opts?.readOnly === true }); open = path; client.mailbox = { exists: boxes[path].length, uidValidity }; return { release() {} }; },
      search: async (criteria) => { log.calls.push('search'); const want = String(criteria.uid || '').split(',').map(Number); return boxes[open].filter(m => want.includes(m.uid)).map(m => m.uid); },
      async *fetch(range, query, opts) { const want = opts?.uid ? String(range).split(',').map(Number) : null; for (const m of [...boxes[open]]) if (!want || want.includes(m.uid)) yield m; },
      messageMove: async (uids, dest, opts) => {
        log.calls.push('move'); log.moves.push({ from: open, to: dest, n: uids.length, uid: opts?.uid });
        const uidMap = new Map();
        for (const uid of uids) {
          const i = boxes[open].findIndex(m => m.uid === uid);
          if (i < 0) continue; // already gone: the server just skips it
          const [m] = boxes[open].splice(i, 1);
          const moved = { ...m, uid: dest === 'INBOX' ? nextInboxUid++ : nextTrashUid++ };
          boxes[dest].push(moved); uidMap.set(uid, moved.uid);
        }
        return { path: open, destination: dest, uidMap };
      },
    };
    return client;
  };
  return { boxes, log, createClient };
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
