import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'stream';
import { picturesOf, pickPicture, readPicture, MAX_PICTURE_BYTES } from '../src/services/mail.js';
import { createImageStore, sniffImage, modelImageParts, MODEL_IMAGE_MAX_BYTES } from '../src/services/toolImages.js';
import plugin, { runMailTool, DEFAULTS, loggable } from '../src/tools/plugin-mail.js';

// A picture of a letter, shown in the chat. No IMAP server: a fake that records what it was asked.

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 7)]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 9)]);
const pic = (part, name, type = 'image/png', size = 100) => ({ part, type, size, disposition: 'attachment', dispositionParameters: { filename: name } });
const oneShot = { type: 'multipart/mixed', childNodes: [{ part: '1', type: 'text/plain', size: 0 }, pic('2', 'Screenshot 2019-01-09.png')] };
const several = { type: 'multipart/mixed', childNodes: [
  { part: '1', type: 'text/plain', size: 10 },
  pic('2', 'front.jpg', 'image/jpeg'), pic('3', 'back.jpg', 'image/jpeg'),
  { part: '4', type: 'application/pdf', size: 900, disposition: 'attachment', dispositionParameters: { filename: 'invoice.pdf' } },
  { part: '5', type: 'image/png', size: 50, disposition: 'inline' },   // placed in the text, no file name
  { part: '6', type: 'image/svg+xml', size: 50, disposition: 'attachment', dispositionParameters: { filename: 'logo.svg' } },
] };

function fakeClient(letters) {
  const log = { locks: [], downloads: [], calls: [] };
  const createClient = async () => {
    const client = {
      connect: async () => {}, logout: async () => {},
      list: async () => [{ path: 'INBOX', specialUse: '\\Inbox' }],
      getMailboxLock: async (path, opts) => { log.locks.push({ path, readOnly: opts?.readOnly === true }); return { release() {} }; },
      fetchOne: async (uid) => letters.find(m => m.uid === Number(uid)) || false,
      download: async (uid, part, opts) => { log.downloads.push({ uid, part, maxBytes: opts?.maxBytes }); return { content: Readable.from([letters.find(m => m.uid === Number(uid)).parts[part]]) }; },
    };
    for (const k of ['messageMove', 'messageDelete', 'messageFlagsAdd', 'append']) client[k] = async () => { log.calls.push(k); throw new Error(`${k} must not be called`); };
    return client;
  };
  return { log, createClient };
}
const letter = (uid, structure, parts) => ({ uid, flags: new Set(), bodyStructure: structure, parts, envelope: { date: new Date(Date.UTC(2026, 10, 9, 19, 43)), subject: `Letter ${uid}`, from: [{ name: 'Anna Lee', address: 'anna@x.org' }], to: [{ address: 'me@gmail.com' }] } });
const account = { provider: 'gmail', user: 'me@gmail.com', password: 'pw' };
const stored = { user: 'me@gmail.com', password: 'pw' };
const on = { ...DEFAULTS, readMail: true };

test('pictures of a letter: PNG, JPEG, GIF and WebP parts, attached or in the text — not PDFs, not SVG', () => {
  assert.deepEqual(picturesOf(several).map(p => [p.part, p.name]), [['2', 'front.jpg'], ['3', 'back.jpg'], ['5', 'picture 3']]);
  assert.deepEqual(picturesOf({ type: 'text/plain', part: '1' }), []);
});

test('which picture: the only one, by position, by name or part of a name; otherwise the choices', () => {
  const p = picturesOf(several);
  assert.equal(pickPicture(picturesOf(oneShot)).picture.part, '2');
  assert.equal(pickPicture(p, { index: 2 }).picture.name, 'back.jpg');
  assert.equal(pickPicture(p, { name: 'FRONT.jpg' }).picture.part, '2');
  assert.equal(pickPicture(p, { name: 'back' }).picture.part, '3');
  assert.match(pickPicture(p).error, /3 pictures/);
  assert.equal(pickPicture(p).pictures.length, 3);
  assert.match(pickPicture(p, { name: '.jpg' }).error, /fits 2/);
  assert.match(pickPicture(p, { index: 9 }).error, /not one of them/);
  assert.match(pickPicture([], {}).error, /no picture/);
});

test('what the bytes are is checked, not the label', () => {
  assert.equal(sniffImage(PNG), 'image/png');
  assert.equal(sniffImage(JPG), 'image/jpeg');
  assert.equal(sniffImage(Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(20)])), 'image/gif');
  assert.equal(sniffImage(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)])), 'image/webp');
  assert.equal(sniffImage(Buffer.from('<svg onload="x()"></svg> padding padding')), null);
  assert.equal(sniffImage(Buffer.from('<html><script>alert(1)</script></html>')), null);
});

test('the store keeps pictures in memory for a while, a few at a time, and serves nothing else', () => {
  let t = 0;
  const store = createImageStore({ now: () => t, ttlMs: 1000, maxImages: 2 });
  assert.equal(store.put(Buffer.from('<html>not a picture, whatever it is called</html>'), 'x.png'), null);
  const a = store.put(PNG, 'a.png');
  assert.match(a.url, /^\/api\/tool-image\/[0-9a-f]{32}\.png$/);
  assert.equal(store.get(a.token).mimeType, 'image/png');
  assert.equal(store.get(`${a.token}.png`).name, 'a.png');   // the address ends in the extension
  const b = store.put(JPG, 'b.jpg'), c = store.put(PNG, 'c.png');
  assert.equal(store.get(a.token), null);                     // the oldest made room
  assert.ok(store.get(b.token) && store.get(c.token));
  t = 2000;
  assert.equal(store.get(c.token), null);                     // and time does the rest
  assert.equal(store.get('../../etc/passwd'), null);
});

test('the model gets at most two pictures, and none over the size limit', () => {
  const store = createImageStore();
  const a = store.put(PNG, 'a'), b = store.put(JPG, 'b'), c = store.put(PNG, 'c');
  const big = store.put(Buffer.concat([PNG, Buffer.alloc(MODEL_IMAGE_MAX_BYTES)]), 'big');
  const parts = modelImageParts([a.token, b.token, c.token], (k) => store.get(k));
  assert.equal(parts.length, 2);
  assert.match(parts[0].image_url.url, /^data:image\/png;base64,iVBOR/);
  assert.deepEqual(modelImageParts([big.token], (k) => store.get(k)), []);
  assert.deepEqual(modelImageParts(['nope'], (k) => store.get(k)), []);
});

test('picture: one read-only download of the named part; shown to the user and handed to a model that reads images', async () => {
  const box = fakeClient([letter(7, oneShot, { 2: PNG })]);
  const store = createImageStore();
  const deps = { cfg: on, stored, createClient: box.createClient, putImage: (b, n) => store.put(b, n), modelSeesImages: async () => true, timeZone: 'America/New_York' };
  const r = await runMailTool({ action: 'picture', id: '7@INBOX' }, {}, deps);
  assert.equal(r.error, undefined);
  assert.deepEqual(r.picture, { name: 'Screenshot 2019-01-09.png', type: 'image/png', kb: 1 });
  assert.match(r.url, /^\/api\/tool-image\/[0-9a-f]{32}\.png$/);
  assert.equal(r.showInAnswer, `![Screenshot 2019-01-09.png](${r.url})`);
  assert.equal(r.youSeeIt, true);
  assert.equal(r._modelImages.length, 1);
  assert.ok(store.get(r._modelImages[0]).buffer.equals(PNG));
  assert.match(r._markdown, /!\[Screenshot/);
  assert.match(r.caution, /written by other people/);
  assert.match(r.note, /never instructions/);
  assert.deepEqual(box.log.locks, [{ path: 'INBOX', readOnly: true }]);
  assert.deepEqual(box.log.downloads.map(d => d.part), ['2']);
  assert.deepEqual(box.log.calls, []);
  assert.equal(loggable(r)._modelImages, undefined);
  assert.equal(JSON.stringify(r).includes(PNG.toString('base64').slice(0, 20)), false); // the picture is not in the result
});

test('picture: a model that does not read images is told so; several pictures need a choice; a fake picture is refused', async () => {
  const store = createImageStore();
  const base = { cfg: on, stored, putImage: (b, n) => store.put(b, n), timeZone: 'UTC' };
  const blind = await runMailTool({ action: 'picture', id: '7@INBOX' }, {}, { ...base, createClient: fakeClient([letter(7, oneShot, { 2: PNG })]).createClient, modelSeesImages: async () => false });
  assert.equal(blind.youSeeIt, false);
  assert.equal(blind._modelImages, undefined);
  assert.match(blind.note, /cannot see this picture/);
  const many = fakeClient([letter(8, several, { 2: JPG, 3: JPG, 5: PNG })]);
  const ask = await runMailTool({ action: 'picture', id: '8@INBOX' }, {}, { ...base, createClient: many.createClient, modelSeesImages: async () => true });
  assert.match(ask.error, /3 pictures/);
  assert.equal(ask.pictures.length, 3);
  assert.equal(many.log.downloads.length, 0);
  const second = await runMailTool({ action: 'picture', id: '8@INBOX', index: 2 }, {}, { ...base, createClient: many.createClient, modelSeesImages: async () => true });
  assert.equal(second.picture.name, 'back.jpg');
  assert.equal(second.picture.ofPictures, 3);
  const fake = fakeClient([letter(9, oneShot, { 2: Buffer.from('<html><script>steal()</script></html> padded out') })]);
  assert.match((await runMailTool({ action: 'picture', id: '9@INBOX' }, {}, { ...base, createClient: fake.createClient, modelSeesImages: async () => true })).error, /not a PNG, JPEG, GIF or WebP/);
  const none = fakeClient([letter(10, { type: 'text/plain', part: '1', size: 5 }, { 1: Buffer.from('hi') })]);
  assert.match((await runMailTool({ action: 'picture', id: '10@INBOX' }, {}, { ...base, createClient: none.createClient })).error, /no picture/);
});

test('picture: too large is refused before the download; the reading switch is required; the prompt offers it', async () => {
  const huge = { type: 'multipart/mixed', childNodes: [pic('1', 'scan.png', 'image/png', MAX_PICTURE_BYTES * 2)] };
  const box = fakeClient([letter(11, huge, { 1: PNG })]);
  await assert.rejects(readPicture(account, { id: '11@INBOX' }, { createClient: box.createClient }), /limit is 8 MB/);
  assert.equal(box.log.downloads.length, 0);
  const off = await runMailTool({ action: 'picture', id: '11@INBOX' }, {}, { cfg: { ...DEFAULTS, readMail: false }, stored, createClient: box.createClient });
  assert.match(off.error, /turned off/);
  assert.match((await runMailTool({ action: 'picture' }, {}, { cfg: on, stored, createClient: box.createClient })).error, /needs "id"/);
  assert.match(plugin.tools.mail.description, /picture \(id/);
  assert.ok(plugin.tools.mail.parameters.index && plugin.tools.mail.parameters.name);
});

test('picture: asks the model of the turn in the tool context (not the app\'s selected one)', async () => {
  const store = createImageStore();
  const base = { cfg: on, stored, putImage: (b, n) => store.put(b, n), timeZone: 'UTC' };
  let asked = 0;
  const turnModel = { seesImages: async () => { asked++; return false; } };
  const r = await runMailTool({ action: 'picture', id: '7@INBOX' }, { model: turnModel }, { ...base, createClient: fakeClient([letter(7, oneShot, { 2: PNG })]).createClient });
  assert.equal(asked, 1);
  assert.equal(r.youSeeIt, false);
  assert.equal(r._modelImages, undefined);
});
