import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, stat, readdir } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  parseAddresses, isAddress, encodeHeaderText, buildMessage, rfc5322Date, pickDraftsFolder,
  describeMailError, approvalText, cleanPassword, passwordShapeNote, saveDraft, testConnection, PROVIDERS, MAX_BODY_CHARS,
} from '../src/services/mail.js';
import { readAccount, writeAccount, forgetPassword, hasPassword, setEnvLines } from '../src/services/mailCredentials.js';
import { parse as parseEnv } from 'dotenv';
import { isSecretFile, redactEnv } from '../src/services/secretFiles.js';
import plugin, { runMailTool, applyCardChange, DEFAULTS, loggable } from '../src/tools/plugin-mail.js';

// Mail, stage 1: drafts only. No IMAP server — the client is a fake that records what it was asked.

function fakeClient({ folders = [{ path: '[Gmail]/Drafts', name: 'Drafts', specialUse: '\\Drafts' }, { path: 'INBOX', name: 'INBOX' }], failConnect = null } = {}) {
  const log = { calls: [], appended: [], made: null };
  const createClient = async (opts) => {
    log.made = opts;
    return {
      connect: async () => { log.calls.push('connect'); if (failConnect) throw failConnect; },
      list: async () => { log.calls.push('list'); return folders; },
      append: async (path, content, flags) => { log.calls.push('append'); log.appended.push({ path, content, flags }); return { destination: path, uid: 7 }; },
      logout: async () => { log.calls.push('logout'); },
    };
  };
  return { log, createClient };
}

const cfg = { ...DEFAULTS, fromName: 'Me Myself' };
const stored = { user: 'me@gmail.com', password: 'pw' };
const OTHER_KEYS = '# keys\nPORT=3000\nCLAUDE_API_KEY=sk-abc # mine\n\nLOCATION="Springfield, IL"\n';
const envFile = async (text = OTHER_KEYS) => { const f = join(await mkdtemp(join(tmpdir(), 'mail-test-')), '.env'); await writeFile(f, text, { mode: 0o664 }); return f; };
const bodyOf = (message) => Buffer.from(message.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString('utf-8');
const headersOf = (message) => message.split('\r\n\r\n')[0];

// ── Addresses ──

test('addresses: plain, named, several separators, duplicates dropped', () => {
  assert.deepEqual(parseAddresses('a@b.com; Anna Lee <anna@x.org>, "Bo, Jr" <bo@y.io>,A@B.com').list, [
    { name: '', address: 'a@b.com' }, { name: 'Anna Lee', address: 'anna@x.org' }, { name: 'Bo, Jr', address: 'bo@y.io' },
  ]);
  assert.deepEqual(parseAddresses('Anna Lee <anna@x.org>').list, [{ name: 'Anna Lee', address: 'anna@x.org' }]);
  assert.deepEqual(parseAddresses(['a@b.com', 'c@d.org']).list.length, 2);
  assert.deepEqual(parseAddresses('').list, []);
  assert.deepEqual(parseAddresses(undefined).list, []);
});

test('addresses: what is not an address is refused by name', () => {
  assert.match(parseAddresses('anna').error, /"anna" in "to" is not a mail address/);
  assert.match(parseAddresses('a@b', 'cc').error, /"cc"/);
  assert.equal(isAddress('a b@c.com'), false);
  assert.equal(isAddress('me@gmail.com'), true);
});

test('addresses: a line break cannot smuggle in another header', () => {
  assert.match(parseAddresses('a@b.com\r\nBcc: evil@x.com').error, /line breaks/);
  assert.match(parseAddresses('a@b.com\nBcc: evil@x.com', 'cc').error, /line breaks/);
});

// ── Message text ──

test('message: headers, CRLF, base64 body that decodes to the letter', () => {
  const msg = buildMessage({
    from: 'me@gmail.com', fromName: 'Me Myself', to: [{ name: '', address: 'a@b.com' }], cc: [{ name: 'Anna Lee', address: 'anna@x.org' }],
    subject: 'Friday meeting', body: 'Hi,\n\nWe move it to 3 pm.\n\nBest', date: new Date('2026-11-28T17:35:38Z'), messageId: '<id1@gmail.com>',
  });
  assert.equal(headersOf(msg), [
    'From: Me Myself <me@gmail.com>',
    'To: a@b.com',
    'Cc: Anna Lee <anna@x.org>',
    'Subject: Friday meeting',
    'Date: Sat, 28 Nov 2026 17:35:38 +0000',
    'Message-ID: <id1@gmail.com>',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ].join('\r\n'));
  assert.equal(bodyOf(msg), 'Hi,\r\n\r\nWe move it to 3 pm.\r\n\r\nBest');
  assert.ok(!/[^\r]\n/.test(msg), 'no bare line feeds');
  assert.ok(msg.endsWith('\r\n'));
});

test('message: no recipients → no To line; a generated Message-ID uses the sender domain', () => {
  const msg = buildMessage({ from: 'me@gmail.com', subject: 's', body: 'b' });
  assert.ok(!/^To:/m.test(msg));
  assert.match(msg, /^From: me@gmail\.com\r$/m);
  assert.match(msg, /^Message-ID: <[0-9a-f]{24}@gmail\.com>\r$/m);
});

test('message: non-ASCII subject and names become encoded words that decode back', () => {
  const subject = 'Привет — встреча в пятницу переносится на три часа дня, подробности внутри письма';
  const encoded = encodeHeaderText(subject);
  const words = encoded.split('\r\n ');
  assert.ok(words.length > 1);
  for (const w of words) { assert.match(w, /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/); assert.ok(w.length <= 75, `${w.length} chars`); }
  assert.equal(words.map(w => Buffer.from(w.slice(10, -2), 'base64').toString('utf-8')).join(''), subject);
  assert.equal(encodeHeaderText('plain ascii'), 'plain ascii');
  const msg = buildMessage({ from: 'me@gmail.com', fromName: 'Олег', to: [{ name: 'Bo, Jr', address: 'bo@y.io' }], subject, body: 'Текст — письмо ✓' });
  assert.match(msg, /^From: =\?UTF-8\?B\?[^?]+\?= <me@gmail\.com>\r$/m);
  assert.match(msg, /^To: "Bo, Jr" <bo@y\.io>\r$/m);
  assert.equal(bodyOf(msg), 'Текст — письмо ✓');
});

test('message: long bodies wrap at 76 base64 chars; a line break in the subject is refused', () => {
  const msg = buildMessage({ from: 'me@gmail.com', subject: 's', body: 'x'.repeat(500) });
  for (const line of msg.split('\r\n\r\n')[1].trimEnd().split('\r\n')) assert.ok(line.length <= 76);
  assert.equal(bodyOf(msg), 'x'.repeat(500));
  assert.throws(() => buildMessage({ from: 'me@gmail.com', subject: 'Hi\r\nBcc: evil@x.com', body: 'b' }), /line breaks/);
  assert.equal(rfc5322Date(new Date('2026-01-02T03:04:05Z')), 'Fri, 02 Jan 2026 03:04:05 +0000');
});

// ── Folder, errors, approval text ──

test('Drafts is found by its flag whatever it is called, else by a known name', () => {
  assert.equal(pickDraftsFolder([{ path: 'INBOX', name: 'INBOX' }, { path: '[Google Mail]/Entwürfe', name: 'Entwürfe', specialUse: '\\Drafts' }, { path: 'Drafts', name: 'Drafts' }]), '[Google Mail]/Entwürfe');
  assert.equal(pickDraftsFolder([{ path: 'INBOX', name: 'INBOX' }, { path: 'INBOX.Drafts', name: 'Drafts' }]), 'INBOX.Drafts');
  assert.equal(pickDraftsFolder([{ path: 'INBOX', name: 'INBOX' }]), null);
  assert.equal(pickDraftsFolder(), null);
});

test('errors read as what to do, and never carry the password', () => {
  const auth = describeMailError(Object.assign(new Error('Command failed'), { authenticationFailed: true, responseText: 'Invalid credentials (Failure)' }));
  assert.match(auth, /app password, not the account's own password/);
  assert.match(auth, /myaccount\.google\.com\/apppasswords/);
  assert.match(describeMailError(Object.assign(new Error('getaddrinfo ENOTFOUND imap.gmail.com'), { code: 'ENOTFOUND' })), /imap\.gmail\.com:993\) could not be reached: ENOTFOUND/);
  assert.match(describeMailError(Object.assign(new Error('x'), { code: 'NO_DRAFTS' })), /No Drafts folder/);
  assert.match(describeMailError(new Error('Something odd')), /^Mail error: Something odd/);
});

test('the approval prompt shows every recipient, the subject and the whole letter, and says it is not sent', () => {
  const text = approvalText({ account: 'me@gmail.com', to: [{ name: 'Anna', address: 'anna@x.org' }], cc: [], bcc: [{ name: '', address: 'h@x.org' }], subject: 'Hi', body: 'Line 1\nLine 2' });
  assert.match(text, /^Save this draft to me@gmail\.com \(it is NOT sent/);
  assert.match(text, /^To: Anna <anna@x\.org>$/m);
  assert.match(text, /^Bcc: h@x\.org$/m);
  assert.ok(!/^Cc:/m.test(text));
  assert.ok(text.endsWith('Line 1\nLine 2'));
  assert.match(approvalText({ account: 'me@gmail.com', body: 'b' }), /To: \(empty — fill in before sending\)/);
});

// ── IMAP flow with a fake client ──

test('saveDraft: logs in, finds Drafts, appends once with the Draft flag, logs out', async () => {
  const { log, createClient } = fakeClient();
  const r = await saveDraft({ provider: 'gmail', user: 'me@gmail.com', password: 'abcd efgh ijkl mnop', fromName: '' }, { to: [{ name: '', address: 'a@b.com' }], cc: [], bcc: [], subject: 'S', body: 'B' }, { createClient });
  assert.deepEqual(r, { folder: '[Gmail]/Drafts', uid: 7 });
  assert.deepEqual(log.calls, ['connect', 'list', 'append', 'logout']);
  assert.deepEqual(log.made, { host: 'imap.gmail.com', port: 993, user: 'me@gmail.com', password: 'abcdefghijklmnop' });
  assert.deepEqual(log.appended[0].flags, ['\\Draft', '\\Seen']);
  assert.match(log.appended[0].content, /^To: a@b\.com\r$/m);
});

test('a failed login still logs out, and testConnection writes nothing', async () => {
  const bad = fakeClient({ failConnect: Object.assign(new Error('Command failed'), { authenticationFailed: true }) });
  await assert.rejects(() => testConnection({ provider: 'gmail', user: 'me@gmail.com', password: 'x' }, { createClient: bad.createClient }), /Command failed/);
  assert.deepEqual(bad.log.calls, ['connect', 'logout']);
  const ok = fakeClient();
  assert.deepEqual(await testConnection({ provider: 'gmail', user: 'me@gmail.com', password: 'x' }, { createClient: ok.createClient }), { folder: '[Gmail]/Drafts' });
  assert.deepEqual(ok.log.calls, ['connect', 'list', 'logout']);
  const none = fakeClient({ folders: [{ path: 'INBOX', name: 'INBOX' }] });
  await assert.rejects(() => testConnection({ provider: 'gmail', user: 'me@gmail.com', password: 'x' }, { createClient: none.createClient }), (e) => e.code === 'NO_DRAFTS');
});

// ── The tool ──

test('draft: asks first with the full letter, saves on approval, reports saved and not sent', async () => {
  const { log, createClient } = fakeClient();
  const asked = [];
  const r = await runMailTool(
    { action: 'draft', to: 'anna@x.org', subject: '  Friday   meeting ', body: 'Hi Anna,\r\nwe move it to 3 pm.\n' },
    { autorun: true, confirmFn: async (t) => { asked.push(t); return true; } },
    { cfg, stored, createClient },
  );
  assert.equal(asked.length, 1);
  assert.match(asked[0], /To: anna@x\.org/);
  assert.match(asked[0], /Subject: Friday meeting/);
  assert.ok(asked[0].endsWith('Hi Anna,\nwe move it to 3 pm.'));
  assert.equal(r.saved, true);
  assert.equal(r.sent, false);
  assert.deepEqual(r.to, ['anna@x.org']);
  assert.equal(r.folder, '[Gmail]/Drafts');
  assert.equal(r.draftsUrl, PROVIDERS.gmail.draftsUrl);
  assert.match(r.note, /^Not sent/);
  assert.match(r._markdown, /\*\*Draft saved\*\* to \[\[Gmail\]\/Drafts\]\(https:\/\/mail\.google\.com/);
  assert.match(log.appended[0].content, /^From: Me Myself <me@gmail\.com>\r$/m);
  assert.equal(bodyOf(log.appended[0].content), 'Hi Anna,\r\nwe move it to 3 pm.');
});

test('draft: declined → nothing is connected or written; no approval prompt → error; Autorun is not a way around', async () => {
  const { log, createClient } = fakeClient();
  const declined = await runMailTool({ action: 'draft', body: 'b' }, { autorun: true, confirmFn: async () => false }, { cfg, stored, createClient });
  assert.match(declined.error, /declined/);
  const noPrompt = await runMailTool({ action: 'draft', body: 'b' }, { autorun: true }, { cfg, stored, createClient });
  assert.match(noPrompt.error, /needs the user's approval/);
  assert.deepEqual(log.calls, []);
});

test('draft: an empty "to" is allowed; bad input is refused before the user is asked', async () => {
  const { log, createClient } = fakeClient();
  let asked = 0;
  const ctx = { confirmFn: async () => { asked++; return true; } };
  const deps = { cfg, stored, createClient };
  assert.equal((await runMailTool({ body: 'just text' }, ctx, deps)).saved, true); // action defaults to draft
  assert.ok(!/^To:/m.test(log.appended[0].content));
  asked = 0;
  assert.match((await runMailTool({ action: 'draft', to: 'anna', body: 'b' }, ctx, deps)).error, /not a mail address/);
  assert.match((await runMailTool({ action: 'draft', to: 'a@b.com\nBcc: e@x.com', body: 'b' }, ctx, deps)).error, /line breaks/);
  assert.match((await runMailTool({ action: 'draft', subject: 's' }, ctx, deps)).error, /needs "body"/);
  assert.match((await runMailTool({ action: 'draft', body: 'x'.repeat(MAX_BODY_CHARS + 1) }, ctx, deps)).error, /limit is/);
  assert.equal(asked, 0);
});

test('there is no send action, and an account that is not set up says where to set it up', async () => {
  const deps = { cfg, stored, createClient: fakeClient().createClient };
  for (const action of ['send', 'delete', 'move', 'forward', 'markread']) {
    assert.match((await runMailTool({ action, body: 'b' }, { confirmFn: async () => true }, deps)).error, /Unknown action/);
  }
  assert.match((await runMailTool({ action: 'draft', body: 'b' }, { confirmFn: async () => true }, { cfg, stored: { user: 'me@gmail.com', password: '' } })).error, /Mail card/);
  assert.match((await runMailTool({ action: 'draft', body: 'b' }, { confirmFn: async () => true }, { cfg, stored: { user: '', password: 'pw' } })).error, /Mail card/);
  const status = await runMailTool({ action: 'status' }, {}, deps);
  assert.equal(status.configured, true);
  assert.equal(status.canSend, false);
  assert.deepEqual(Object.keys(plugin.tools), ['mail']);
});

test('a server error is reported in plain words and nothing claims to be saved', async () => {
  const { createClient } = fakeClient({ failConnect: Object.assign(new Error('Command failed'), { authenticationFailed: true }) });
  const r = await runMailTool({ action: 'draft', body: 'b' }, { confirmFn: async () => true }, { cfg, stored, createClient });
  assert.equal(r.saved, false);
  assert.match(r.error, /rejected the address or app password/);
  assert.ok(!r.error.includes('pw'));
});

// ── Credentials in .env ──

test('.env: the two MAIL_ lines are added under one comment and every other line is kept as it was', async () => {
  const file = await envFile();
  assert.deepEqual(readAccount(file), { user: '', password: '' });
  writeAccount({ user: 'me@gmail.com', password: 'abcdefghijklmnop' }, file);
  const text = await readFile(file, 'utf-8');
  assert.ok(text.startsWith(OTHER_KEYS), 'the existing lines are untouched');
  assert.match(text, /\n\n# Mail card \(Plugins panel\)[^\n]*\nMAIL_USER=me@gmail\.com\nMAIL_PASSWORD=abcdefghijklmnop\n$/);
  assert.deepEqual(readAccount(file), { user: 'me@gmail.com', password: 'abcdefghijklmnop' });
  assert.equal((await stat(file)).mode & 0o777, 0o664); // the file keeps the mode it had
  assert.deepEqual((await readdir(join(file, '..'))), ['.env']); // no temp file left
});

test('.env: a new value replaces its line in place; forgetting removes the password line only', async () => {
  const file = await envFile('A=1\nMAIL_PASSWORD=old\nB=2\nMAIL_USER=me@gmail.com\nMAIL_PASSWORD=older\n');
  writeAccount({ password: 'newpassword' }, file);
  assert.equal(await readFile(file, 'utf-8'), 'A=1\nMAIL_PASSWORD=newpassword\nB=2\nMAIL_USER=me@gmail.com\n'); // the repeated line is gone
  forgetPassword(file);
  assert.equal(await readFile(file, 'utf-8'), 'A=1\nB=2\nMAIL_USER=me@gmail.com\n');
  assert.equal(hasPassword(file), false);
  forgetPassword(file); // twice is fine
  writeAccount({ user: '' }, file); // clearing the address removes its line
  assert.equal(await readFile(file, 'utf-8'), 'A=1\nB=2\n');
  const full = await envFile();
  writeAccount({ user: 'me@gmail.com', password: 'pw' }, full);
  forgetPassword(full);
  writeAccount({ user: '' }, full);
  assert.equal(await readFile(full, 'utf-8'), OTHER_KEYS); // added and removed: the file is as it was
});

test('.env: odd passwords read back exactly, and a value that cannot be stored changes nothing', async () => {
  const file = await envFile();
  for (const pw of ['p=q#r s', "it's", 'say "hi" \\n', "a'b\"c", ' lead and trail ', 'ünï©ode']) {
    writeAccount({ password: pw }, file);
    assert.equal(readAccount(file).password, pw, pw);
    assert.equal(parseEnv(await readFile(file, 'utf-8')).CLAUDE_API_KEY, 'sk-abc');
  }
  const before = await readFile(file, 'utf-8');
  assert.throws(() => writeAccount({ password: 'a\nb' }, file), /line break/);
  assert.throws(() => writeAccount({ password: '' }, file), /empty/);
  assert.throws(() => writeAccount({ password: 'a\'b"c`d' }, file), /cannot be stored/);
  assert.equal(await readFile(file, 'utf-8'), before);
  assert.equal(setEnvLines('', { MAIL_USER: 'a@b.com' }), '# Mail card (Plugins panel). Written by the app — MAIL_PASSWORD is a Google app password.\nMAIL_USER=a@b.com\n');
});

test('source_read hides the values, and tool subprocesses do not inherit the password', async () => {
  const file = await envFile();
  writeAccount({ user: 'me@gmail.com', password: 'abcdefghijklmnop' }, file);
  assert.equal(isSecretFile(file), true);
  const shown = redactEnv(await readFile(file, 'utf-8'));
  assert.ok(!shown.includes('abcdefghijklmnop'));
  assert.match(shown, /MAIL_PASSWORD=<hidden>/);
  assert.equal(process.env.MAIL_PASSWORD, undefined);
  assert.equal(process.env.MAIL_USER, undefined);
});

test('card save: address and password go to .env, never into the entry that is saved or returned', async () => {
  const file = await envFile();
  const { log, createClient } = fakeClient();
  const cur1 = { ...DEFAULTS, enabled: true, address: 'me@gmail.com' };
  const first = await applyCardChange(cur1, { address: 'me@gmail.com' }, { credentialsFile: file, createClient });
  assert.match(first.notice, /Address saved in \.env\. Enter the app password too\./);
  assert.equal(cur1.address, '');
  assert.deepEqual(log.calls, []); // half an account: no login yet
  const current = { ...DEFAULTS, enabled: true, password: 'abcd efgh ijkl mnop' };
  const out = await applyCardChange(current, { password: 'abcd efgh ijkl mnop' }, { credentialsFile: file, createClient });
  assert.equal(current.password, '');
  assert.ok(!JSON.stringify(current).includes('abcd'));
  assert.deepEqual(readAccount(file), { user: 'me@gmail.com', password: 'abcdefghijklmnop' }); // Google's spaces removed
  assert.match(out.notice, /Connected to Gmail as me@gmail\.com\. Drafts go to "\[Gmail\]\/Drafts"\. Saved in \.env\./);
  assert.deepEqual(log.calls, ['connect', 'list', 'logout']); // checked, nothing written to the mailbox
  assert.equal(log.made.password, 'abcdefghijklmnop');
  assert.ok((await readFile(file, 'utf-8')).startsWith(OTHER_KEYS));
});

test('card save: a rejected password is a warning; a bad address is not saved; other fields leave .env and the server alone', async () => {
  const file = await envFile(`${OTHER_KEYS}MAIL_USER=me@gmail.com\n`);
  const bad = fakeClient({ failConnect: Object.assign(new Error('Command failed'), { authenticationFailed: true }) });
  const a = await applyCardChange({ ...DEFAULTS, password: 'wrong' }, { password: 'wrong' }, { credentialsFile: file, createClient: bad.createClient });
  assert.match(a.warning, /rejected the address or app password/);
  const text = await readFile(file, 'utf-8');
  const cur = { ...DEFAULTS, address: 'not an address' };
  const b = await applyCardChange(cur, { address: 'not an address' }, { credentialsFile: file, createClient: bad.createClient });
  assert.match(b.warning, /is not a mail address/);
  assert.equal(readAccount(file).user, 'me@gmail.com');
  const quiet = fakeClient();
  const cur2 = { ...DEFAULTS, fromName: '  Me\nMyself ', provider: 'nope' };
  const c = await applyCardChange(cur2, { fromName: '  Me\nMyself ' }, { credentialsFile: file, createClient: quiet.createClient });
  assert.deepEqual(c, {});
  assert.equal(cur2.fromName, 'Me Myself');
  assert.equal(cur2.provider, 'gmail');
  assert.deepEqual(quiet.log.calls, []);
  assert.equal(await readFile(file, 'utf-8'), text);
});

test('the card never offers the password back: the field is write-only and the listing value is blank', () => {
  const ui = plugin.configUi();
  assert.equal(ui.password, '');
  const field = ui.fields.find(f => f.key === 'password');
  assert.equal(field.type, 'password');
  assert.equal(typeof field.saved, 'boolean');
  assert.ok(!('value' in field));
  assert.equal(plugin.defaults.enabled, false);
  assert.equal(cleanPassword(' ab cd\tef '), 'abcdef');
  // Mail service stays in view; the three account fields fold behind the "Account" row.
  assert.deepEqual(ui.fields.map(f => [f.key, !!f.more]), [['readMail', false], ['tidyMail', false], ['tidyBatch', false], ['provider', false], ['address', true], ['password', true], ['fromName', true]]);
  assert.equal(ui.more.label, 'Account');
  assert.equal(typeof ui.more.open, 'boolean');
  assert.ok(!ui.more.summary.includes('MAIL_PASSWORD'));
});

test('a rejected sign-in says so when the saved password cannot be an app password', async () => {
  assert.equal(passwordShapeNote('abcd efgh ijkl mnop'), '');
  assert.match(passwordShapeNote('MyGooglePassw0rd!'), /17 characters long; a Gmail app password is exactly 16 lowercase letters/);
  const file = await envFile(`${OTHER_KEYS}MAIL_USER=me@gmail.com\n`);
  const bad = fakeClient({ failConnect: Object.assign(new Error('Command failed'), { authenticationFailed: true }) });
  const out = await applyCardChange({ ...DEFAULTS, password: 'MyGooglePassw0rd!' }, { password: 'MyGooglePassw0rd!' }, { credentialsFile: file, createClient: bad.createClient });
  assert.match(out.warning, /rejected the address or app password.*17 characters long/s);
  assert.ok(!out.warning.includes('MyGooglePassw0rd'));
  const before = await readFile(file, 'utf-8');
  const link = await applyCardChange({ ...DEFAULTS, password: 'https://myaccount.google.com/apppasswords' }, { password: 'https://myaccount.google.com/apppasswords' }, { credentialsFile: file, createClient: bad.createClient });
  assert.match(link.warning, /web link, not the app password/);
  assert.equal(await readFile(file, 'utf-8'), before); // a pasted link is never saved
});

// ── The approval prompt the user can edit ──

test('draft: the approval offers the subject and the text for editing, and what the user leaves there is saved', async () => {
  const { createClient, log: { appended } } = fakeClient();
  const asked = [];
  const ctx = { confirmFn: async (text, options) => { asked.push({ text, options }); return { approved: true, values: { subject: '  Friday,\n 3 pm ', body: 'Hi Anna,\r\n\r\nLet us move it to 3 pm.\n' } }; } };
  const r = await runMailTool({ action: 'draft', to: 'anna@x.org', subject: 'Friday', body: 'Dear Anna, the meeting moves.' }, ctx, { cfg, stored, createClient });
  const edit = asked[0].options.edit;
  assert.deepEqual(edit.fields.map(f => [f.key, f.value]), [['subject', 'Friday'], ['body', 'Dear Anna, the meeting moves.']]);
  assert.equal(edit.fields[1].multiline, true);
  assert.match(edit.intro, /NOT sent/);
  assert.match(edit.intro, /To: anna@x\.org/);
  assert.doesNotMatch(edit.intro, /Dear Anna/);          // the text is in the box, not repeated above it
  assert.match(asked[0].text, /Dear Anna, the meeting moves\./); // the plain text still carries the whole letter
  assert.equal(r.saved, true);
  assert.equal(r.editedByUser, true);
  assert.equal(r.subject, 'Friday, 3 pm');               // one line, as typed subjects are
  assert.equal(r.savedText, 'Hi Anna,\n\nLet us move it to 3 pm.');
  assert.match(r.note, /their version/);
  const saved = Buffer.from(appended[0].content.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString('utf-8');
  assert.equal(saved.replace(/\r\n/g, '\n').trim(), 'Hi Anna,\n\nLet us move it to 3 pm.');
  assert.doesNotMatch(appended[0].content, /Dear Anna/);
  assert.equal(loggable(r).savedText, '<33 characters, not logged>');
});

test('draft: approved unchanged is not reported as edited; an emptied letter and a timed-out prompt save nothing', async () => {
  const { createClient, log: { appended } } = fakeClient();
  const run = (answer) => runMailTool({ action: 'draft', subject: 's', body: 'text' }, { confirmFn: async () => answer }, { cfg, stored, createClient });
  const same = await run({ approved: true, values: { subject: 's', body: 'text' } });
  assert.equal(same.saved, true);
  assert.equal(same.editedByUser, undefined);
  assert.equal(same.savedText, undefined);
  assert.match((await run({ approved: true, values: { subject: 's', body: '   ' } })).error, /text removed/);
  assert.match((await run({ approved: false, values: null, timedOut: true })).error, /did not answer/);
  assert.match((await run({ approved: false, values: null })).error, /declined/);
  assert.equal(appended.length, 1);
});

test('draft: "ask the assistant" saves nothing and hands the instruction and the current text back', async () => {
  const { createClient, log: { appended } } = fakeClient();
  const asked = [];
  const ctx = { confirmFn: async (text, options) => { asked.push(options); return { approved: false, values: { subject: 'Friday', body: 'Hi Anna,\nmy own frist line.' }, revise: 'spell check' }; } };
  const r = await runMailTool({ action: 'draft', to: 'anna@x.org', subject: 'Friday', body: 'Dear Anna.' }, ctx, { cfg, stored, createClient });
  assert.equal(asked[0].edit.revise.label, 'Ask the assistant');
  assert.ok(asked[0].edit.revise.suggestions.includes('Spell check'));
  assert.equal(r.saved, false);
  assert.equal(r.error, undefined);                       // not a failure: the model is to try again
  assert.equal(r.changesRequested, 'spell check');
  assert.equal(r.currentText, 'Hi Anna,\nmy own frist line.'); // the user's own edit, not the model's first text
  assert.match(r.note, /call draft again/);
  assert.equal(appended.length, 0);
  assert.match(loggable(r).currentText, /not logged/);
});
