import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkInbox, kindOf, clampCheckHours, BIT, CHECK_MAX_LETTERS } from '../src/services/mailTidy.js';
import plugin, { runMailTool, checkResult, localTime, DEFAULTS } from '../src/tools/plugin-mail.js';

// "Check my mail": what arrived lately, people first. No IMAP server — a fake that records what it was asked.

const ME = 'me@gmail.com';
const NOW = Date.UTC(2026, 10, 29, 15, 0, 0); // 10:00 in New York
const LIST = 'List-Unsubscribe: <https://x.example/u>\r\n';
const hoursAgo = (h) => new Date(NOW - h * 3600_000);
const letter = (uid, address, { name = '', subject = `S${uid}`, h = 1, seen = false, headers = '' } = {}) => ({
  uid, headers: Buffer.from(headers), flags: new Set(seen ? ['\\Seen'] : []), internalDate: hoursAgo(h),
  envelope: { from: [{ address, name }], to: [{ address: ME }], subject, date: hoursAgo(h) },
});

function fakeMailbox(inbox, sentTo = ['anna@x.org', 'alerts@bank.com']) {
  const boxes = { INBOX: inbox, '[Gmail]/Sent Mail': sentTo.map((address, i) => ({ uid: i + 1, envelope: { to: [{ address }] } })) };
  const log = { locks: [], searches: [], fetched: [], calls: [] };
  const createClient = async () => {
    let open = null;
    const client = {
      connect: async () => {}, logout: async () => {},
      list: async () => [{ path: 'INBOX', specialUse: '\\Inbox' }, { path: '[Gmail]/Sent Mail', specialUse: '\\Sent' }],
      getMailboxLock: async (path, opts) => { log.locks.push({ path, readOnly: opts?.readOnly === true }); open = path; client.mailbox = { exists: boxes[path].length }; return { release() {} }; },
      search: async (criteria) => {
        log.searches.push(criteria);
        if (criteria.seen === false) return boxes[open].filter(m => !m.flags.has('\\Seen')).map(m => m.uid);
        if (criteria.since) { const day = new Date(criteria.since); day.setUTCHours(0, 0, 0, 0); return boxes[open].filter(m => m.internalDate >= day).map(m => m.uid); } // dates, not times
        return [];
      },
      async *fetch(range, query, opts) {
        const want = opts?.uid ? String(range).split(',').map(Number) : null;
        if (open === 'INBOX') log.fetched.push({ n: want?.length, query });
        for (const m of boxes[open]) if (!want || want.includes(m.uid)) yield m;
      },
    };
    for (const k of ['messageMove', 'messageDelete', 'messageFlagsAdd', 'messageFlagsSet', 'append']) client[k] = async () => { log.calls.push(k); throw new Error(`${k} must not be called`); };
    return client;
  };
  return { log, createClient };
}

const morning = () => [
  letter(1, 'old@x.org', { h: 60 }),                                              // outside the period
  letter(2, 'anna@x.org', { name: 'Anna Lee', subject: 'Dinner Friday?', h: 9 }),  // someone the user wrote to
  letter(3, 'bob@yahoo.com', { name: 'Bob', subject: 'Photos', h: 8, seen: true }), // personal mail host
  letter(4, 'sales@firm.com', { subject: 'Quote', h: 7 }),                         // no machine mark, never written to
  letter(5, 'alerts@bank.com', { name: 'Bank', subject: 'Statement ready', h: 6, headers: LIST }), // machine-sent, but written to
  ...Array.from({ length: 12 }, (_, i) => letter(10 + i, i % 2 ? 'news@shop.com' : 'deals@travel.io', { name: i % 2 ? 'Shop' : 'Travel', subject: `Sale ${i}`, h: 5 - i * 0.3, headers: LIST })),
  letter(30, ME, { subject: 'note to self', h: 0.5, seen: true }),
];
const account = { provider: 'gmail', user: ME, password: 'pw' };
const cfgOn = { ...DEFAULTS, readMail: true };
const stored = { user: ME, password: 'pw' };

test('kinds: own address, person, unknown, automated, automated from someone written to', () => {
  assert.equal(kindOf(BIT.fromMe | BIT.list), 'you');
  assert.equal(kindOf(BIT.known), 'person');
  assert.equal(kindOf(BIT.personalHost), 'person');
  assert.equal(kindOf(0), 'unknown');
  assert.equal(kindOf(BIT.list), 'automated');
  assert.equal(kindOf(BIT.robot | BIT.known), 'known-automated');
  assert.deepEqual([clampCheckHours(), clampCheckHours(0), clampCheckHours(5000), clampCheckHours('48')], [24, 24, 168, 48]);
});

test('check: the period\'s letters whatever their number, read-only, with the inbox totals', async () => {
  const box = fakeMailbox(morning());
  const r = await checkInbox(account, {}, { createClient: box.createClient, now: () => new Date(NOW) });
  assert.equal(r.total, 18);
  assert.equal(r.unread, 16);
  assert.equal(r.arrived, 17);                       // everything but the 60-hour-old letter
  assert.equal(r.letters[0].subject, 'note to self'); // newest first
  assert.equal(r.letters.find(m => m.id === '2@INBOX').kind, 'person');
  assert.equal(r.letters.find(m => m.id === '4@INBOX').kind, 'unknown');
  assert.equal(r.letters.find(m => m.id === '5@INBOX').kind, 'known-automated');
  assert.equal(r.cut, false);
  assert.ok(box.log.locks.every(l => l.readOnly), 'every folder is opened read-only');
  assert.deepEqual(box.log.calls, []);
  assert.equal(box.log.fetched[0].query.source, undefined); // no letter text
  assert.equal(box.log.fetched[0].query.bodyParts, undefined);
});

test('check: a period shorter than a day keeps only what arrived inside it', async () => {
  const box = fakeMailbox(morning());
  const r = await checkInbox(account, { hours: 6 }, { createClient: box.createClient, now: () => new Date(NOW) });
  assert.ok(r.letters.every(m => m.at >= NOW - 6 * 3600_000));
  assert.equal(r.letters.some(m => m.id === '2@INBOX'), false); // 9 hours ago
  assert.equal(r.arrived, 14);
});

test('check: a flood of promotions cannot push a person\'s letter out of the answer', async () => {
  const flood = [letter(1, 'anna@x.org', { subject: 'Are you coming?', h: 20 }), ...Array.from({ length: 120 }, (_, i) => letter(100 + i, `promo${i % 30}@shop.com`, { h: 19 - i * 0.1, headers: LIST }))];
  const box = fakeMailbox(flood);
  const out = await runMailTool({ action: 'check' }, {}, { cfg: cfgOn, stored, createClient: box.createClient, now: () => new Date(NOW), timeZone: 'America/New_York' });
  assert.equal(out.arrived, 121);
  assert.deepEqual(out.fromPeople.list.map(m => m.subject), ['Are you coming?']);
  assert.equal(out.automated.letters, 120);
  assert.equal(out.automated.senders.length, 15);
  assert.equal(out.automated.moreSenders, 15);
  assert.ok(CHECK_MAX_LETTERS >= 300);
});

test('check: the tool\'s answer — counts, people one by one in local time, automated mail by sender', async () => {
  const box = fakeMailbox(morning());
  const out = await runMailTool({ action: 'check' }, {}, { cfg: cfgOn, stored, createClient: box.createClient, now: () => new Date(NOW), timeZone: 'America/New_York' });
  assert.deepEqual(out.inbox, { letters: 18, unread: 16 });
  assert.equal(out.period, 'the last 24 hours');
  assert.equal(out.arrived, 17);
  assert.equal(out.arrivedUnread, 15);
  assert.equal(out.checked, 'Sun, Nov 29, 10:00 AM');
  assert.deepEqual(out.fromPeople.list.map(m => [m.from, m.subject, m.when, m.unread]), [
    [ME, 'note to self', 'Sun, Nov 29, 9:30 AM', false],
    ['Bob <bob@yahoo.com>', 'Photos', 'Sun, Nov 29, 2:00 AM', false],
    ['Anna Lee <anna@x.org>', 'Dinner Friday?', 'Sun, Nov 29, 1:00 AM', true],
  ]);
  assert.deepEqual(out.fromUnknownSenders.list.map(m => m.subject), ['Quote']);
  assert.deepEqual(out.automatedFromSendersYouWroteTo.list.map(m => m.subject), ['Statement ready']);
  assert.equal(out.automated.letters, 12);
  assert.deepEqual(out.automated.senders.map(s => [s.from, s.letters]), [['Shop <news@shop.com>', 6], ['Travel <deals@travel.io>', 6]]);
  assert.match(out.caution, /written by other people/);
  assert.match(out._markdown, /From people/);
  assert.match(out._markdown, /Shop ×6, Travel ×6/);
  assert.equal(JSON.stringify(out).includes('letterText'), false);
});

test('check needs the reading switch; the prompt offers it only then; list rows carry local time', async () => {
  const box = fakeMailbox(morning());
  const off = await runMailTool({ action: 'check' }, {}, { cfg: { ...DEFAULTS, readMail: false }, stored, createClient: box.createClient });
  assert.match(off.error, /turned off/);
  assert.equal(box.log.locks.length, 0);
  assert.equal(localTime(Date.UTC(2026, 10, 29, 7, 0, 10), 'America/New_York'), 'Sun, Nov 29, 2:00 AM');
  assert.equal(localTime(null, 'UTC'), '');
  assert.equal(typeof checkResult, 'function');
  assert.ok(plugin.tools.mail.parameters.hours);
  assert.match(plugin.tools.mail.description, /check \(hours\?/);
});
