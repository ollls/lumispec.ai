// Mail over IMAP (docs/MAIL.md): stage 1 saves drafts, stage 2 lists, searches and reads.
//
// The assistant writes a letter and it lands in the account's Drafts folder; the user sends it
// from their mail program. Nothing in this file sends, moves, flags or deletes mail: its only
// command that changes the mailbox is APPEND to Drafts, and every folder that is read is opened
// read-only (EXAMINE), so reading a message never marks it as read. (The inbox clean-up, with its
// move to Trash, is services/mailTidy.js.)
//
// Generic IMAP with one entry per provider; Gmail is the first. Login is an app password — no
// Google Cloud project, no OAuth. The pure parts (addresses, message text, folder pick, error
// wording) are tested without a server; saveDraft()/testConnection() take the client as a seam.

import { randomBytes } from 'crypto';

export const PROVIDERS = {
  gmail: {
    label: 'Gmail',
    host: 'imap.gmail.com',
    port: 993,
    draftsUrl: 'https://mail.google.com/mail/u/0/#drafts',
    passwordHelp: 'https://myaccount.google.com/apppasswords',
    passwordShape: /^[a-z]{16}$/,   // what Google issues; anything else is some other password
    search: 'gmraw',                // queries are Gmail's own search syntax (X-GM-RAW)
    archive: 'all-mail',            // archived letters are All Mail minus the Inbox / Sent / Draft labels
  },
};

export const MAX_SUBJECT_CHARS = 300;
export const MAX_BODY_CHARS = 100_000;
export const MAX_RECIPIENTS = 50;
export const DEFAULT_LIST = 20;
export const MAX_LIST = 50;
export const MAX_READ_CHARS = 12_000;        // of one letter's text handed to the model
const MAX_DOWNLOAD_BYTES = 1024 * 1024;      // of the text part fetched from the server
const TIMEOUT_MS = 20_000;

export const providerOf = (id) => PROVIDERS[id] || PROVIDERS.gmail;

/** Google prints app passwords as four groups separated by spaces; IMAP wants them joined. */
export function cleanPassword(value) {
  return String(value ?? '').replace(/\s+/g, '');
}

// ── Addresses ──

const ADDRESS_RE = /^[^\s@<>(),;:"\\[\]]+@[^\s@<>(),;:"\\[\]]+\.[^\s@<>(),;:"\\[\]]{2,}$/;

export const isAddress = (value) => ADDRESS_RE.test(String(value ?? '').trim());

/**
 * "a@b.com, Anna Lee <anna@x.org>" (string, or an array of such) → { list: [{ name, address }] },
 * or { error }. A line break anywhere is refused: in a header it would start a new header line,
 * so a recipient of "x@y.com\r\nBcc: z@w.com" would add a hidden one.
 */
export function parseAddresses(value, field = 'to') {
  const raw = Array.isArray(value) ? value.join(',') : String(value ?? '');
  if (/[\r\n]/.test(raw)) return { error: `"${field}" must not contain line breaks.` };
  const list = [];
  // Split on , and ; — but not inside a quoted name: "Lee, Anna" <anna@x.org> is one recipient.
  const parts = [];
  let part = '', quoted = false;
  for (const ch of raw) {
    if (ch === '"') quoted = !quoted;
    if ((ch === ',' || ch === ';') && !quoted) { parts.push(part); part = ''; } else part += ch;
  }
  parts.push(part);
  for (const part of parts) {
    const item = part.trim();
    if (!item) continue;
    const m = /^(.*)<([^<>]+)>$/.exec(item);
    const address = (m ? m[2] : item).trim();
    const name = m ? m[1].trim().replace(/^"(.*)"$/, '$1').trim() : '';
    if (!ADDRESS_RE.test(address)) return { error: `"${item}" in "${field}" is not a mail address.` };
    if (!list.some(a => a.address.toLowerCase() === address.toLowerCase())) list.push({ name, address });
  }
  if (list.length > MAX_RECIPIENTS) return { error: `"${field}" has ${list.length} addresses; the limit is ${MAX_RECIPIENTS}.` };
  return { list };
}

// ── Message text (RFC 5322 / MIME) ──

const isAscii = (s) => /^[\x20-\x7e]*$/.test(s);
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** Non-ASCII header text as RFC 2047 encoded words, each within 75 chars, never splitting a character. */
export function encodeHeaderText(text) {
  const s = String(text ?? '');
  if (isAscii(s)) return s;
  const words = [];
  let chunk = '';
  for (const ch of s) {
    if (Buffer.byteLength(chunk + ch, 'utf-8') > 45) { words.push(chunk); chunk = ''; }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map(w => `=?UTF-8?B?${Buffer.from(w, 'utf-8').toString('base64')}?=`).join('\r\n ');
}

function formatAddress({ name, address }) {
  if (!name) return address;
  if (!isAscii(name)) return `${encodeHeaderText(name)} <${address}>`;
  return /^[\w .'-]+$/.test(name) ? `${name} <${address}>` : `"${name.replace(/(["\\])/g, '\\$1')}" <${address}>`;
}

const addressLine = (list) => list.map(formatAddress).join(',\r\n ');

/** "Sat, 28 Nov 2026 17:35:38 +0000" */
export function rfc5322Date(date) {
  return date.toUTCString().replace(/GMT$/, '+0000');
}

/**
 * The draft as message text: CRLF line ends, UTF-8 body in base64 (any text survives any server),
 * recipients left out when empty — the user fills them in in their mail program.
 */
export function buildMessage({ from, fromName = '', to = [], cc = [], bcc = [], subject = '', body = '', date = new Date(), messageId, inReplyTo = '', references = '' }) {
  for (const [k, v] of Object.entries({ from, fromName, subject })) {
    if (/[\r\n]/.test(String(v ?? ''))) throw new Error(`"${k}" must not contain line breaks.`);
  }
  const id = messageId || `<${randomBytes(12).toString('hex')}@${String(from).split('@')[1] || 'localhost'}>`;
  const headers = [`From: ${formatAddress({ name: fromName, address: from })}`];
  if (to.length) headers.push(`To: ${addressLine(to)}`);
  if (cc.length) headers.push(`Cc: ${addressLine(cc)}`);
  if (bcc.length) headers.push(`Bcc: ${addressLine(bcc)}`);
  headers.push(
    `Subject: ${encodeHeaderText(subject)}`,
    `Date: ${rfc5322Date(date)}`,
    `Message-ID: ${id}`,
    // A reply: these two are what keeps the draft in the conversation in the user's mail program.
    ...(inReplyTo ? [`In-Reply-To: ${oneLine(inReplyTo)}`] : []),
    ...(references ? [`References: ${oneLine(references).split(' ').join('\r\n ')}`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  );
  const text = String(body ?? '').replace(/\r\n?/g, '\n').replace(/\n/g, '\r\n');
  const b64 = Buffer.from(text, 'utf-8').toString('base64').replace(/(.{76})/g, '$1\r\n').replace(/\r\n$/, '');
  return `${headers.join('\r\n')}\r\n\r\n${b64}\r\n`;
}

// ── Folder, errors, approval text ──

const DRAFT_NAMES = /^(?:drafts?|entw(?:ü|ue)rfe|brouillons|borradores?|bozze|concepten|rascunhos|черновики)$/i;

/** The Drafts folder by its special-use flag (Gmail localizes the name), else by a known name. */
export function pickDraftsFolder(folders = []) {
  const flagged = folders.find(f => String(f.specialUse || '').toLowerCase() === '\\drafts');
  if (flagged) return flagged.path;
  const named = folders.find(f => DRAFT_NAMES.test(String(f.name || String(f.path || '').split(/[/.]/).pop())));
  return named ? named.path : null;
}

/** What went wrong, in words the card and the model can pass on. Never includes the password. */
export function describeMailError(err, provider = PROVIDERS.gmail) {
  const text = `${err?.responseText || ''} ${err?.message || ''}`;
  if (err?.authenticationFailed || /AUTHENTICATIONFAILED|invalid credentials|application-specific password/i.test(text)) {
    return `${provider.label} rejected the address or app password. It must be an app password, not the account's own password — create one at ${provider.passwordHelp} (2-Step Verification has to be on) and enter it on the Mail card.`;
  }
  if (/ENOTFOUND|ECONNREFUSED|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ENETUNREACH|timed? ?out/i.test(`${err?.code || ''} ${text}`)) {
    return `${provider.label}'s mail server (${provider.host}:${provider.port}) could not be reached: ${err?.code || err?.message || 'no answer'}.`;
  }
  if (err?.code === 'NO_DRAFTS') return `No Drafts folder was found in this ${provider.label} account.`;
  if (err?.code === 'NO_FOLDER' || err?.code === 'NOT_FOUND' || err?.code === 'BAD_ID') return err.message;
  return `Mail error: ${(err?.responseText || err?.message || String(err)).slice(0, 300)}`;
}

/** The approval prompt: everything that will be written, nothing else. */
/** The part of the approval prompt the user cannot change there: account, what it answers, recipients. */
export function approvalIntro({ account, to = [], cc = [], bcc = [], replyingTo = '' }) {
  const line = (list) => list.map(a => (a.name ? `${a.name} <${a.address}>` : a.address)).join(', ');
  return [
    `Save this draft to ${account} (it is NOT sent — you send it from your mail program):`,
    ...(replyingTo ? [`A reply to: ${replyingTo}`] : []),
    `To: ${to.length ? line(to) : '(empty — fill in before sending)'}`,
    ...(cc.length ? [`Cc: ${line(cc)}`] : []),
    ...(bcc.length ? [`Bcc: ${line(bcc)}`] : []),
  ].join('\n');
}

export function approvalText({ subject = '', body = '', ...rest }) {
  return [approvalIntro(rest), `Subject: ${subject || '(none)'}`, '', body].join('\n');
}

/** Why a saved password cannot be an app password of this provider, or '' when it could be. */
export function passwordShapeNote(password, provider = PROVIDERS.gmail) {
  const p = cleanPassword(password);
  if (!provider.passwordShape || provider.passwordShape.test(p)) return '';
  return `What is saved is ${p.length} characters long; a ${provider.label} app password is exactly 16 lowercase letters, so this is some other password.`;
}

// ── IMAP ──

async function defaultClient({ host, port, user, password, idleMs = TIMEOUT_MS }) {
  const { ImapFlow } = await import('imapflow');
  const client = new ImapFlow({
    host, port, secure: true, auth: { user, pass: password },
    // Nothing is printed, but the last refusal is kept: the library answers a refused command
    // with `false` and gives the server's reason only to its logger.
    logger: { debug() {}, info() {}, error: (o) => note(o), warn: (o) => note(o) },
    connectionTimeout: TIMEOUT_MS, greetingTimeout: TIMEOUT_MS, socketTimeout: idleMs,
  });
  function note(o) { client.lastWarning = String(o?.err?.responseText || o?.err?.message || o?.msg || '').replace(/\s+/g, ' ').slice(0, 200); }
  client.on('error', () => {}); // a dropped socket must not take the app down; the awaited call rejects
  return client;
}

/** One connection for `fn(client)`: connect, run, log out. `deps.timeoutMs` allows a long job (a scan, a bulk move). */
export async function withClient(account, deps, fn) {
  const provider = providerOf(account.provider);
  const make = deps.createClient || defaultClient;
  const client = await make({ host: provider.host, port: provider.port, user: account.user, password: cleanPassword(account.password), ...(deps.timeoutMs ? { idleMs: 120_000 } : {}) });
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })), deps.timeoutMs || TIMEOUT_MS + 5000); });
  try {
    return await Promise.race([(async () => { await client.connect(); return fn(client); })(), limit]);
  } finally {
    clearTimeout(timer);
    try { await client.logout(); } catch { try { client.close?.(); } catch { /* already closed */ } }
  }
}

async function draftsFolder(client) {
  const path = pickDraftsFolder(await client.list());
  if (!path) throw Object.assign(new Error('no Drafts folder'), { code: 'NO_DRAFTS' });
  return path;
}

/** Logs in and finds Drafts. Writes nothing. → { folder } */
export function testConnection(account, deps = {}) {
  return withClient(account, deps, async (client) => ({ folder: await draftsFolder(client) }));
}

/**
 * Stores one draft. `draft` = { to, cc, bcc (lists from parseAddresses), subject, body }.
 * → { folder, uid }
 */
export function saveDraft(account, draft, deps = {}) {
  const message = buildMessage({ from: account.user, fromName: account.fromName, ...draft, date: deps.now?.() || new Date() });
  return withClient(account, deps, async (client) => {
    const folder = await draftsFolder(client);
    const res = await client.append(folder, message, ['\\Draft', '\\Seen']);
    return { folder: res?.destination || folder, uid: res?.uid ?? null };
  });
}

// ── Stage 2: folders, lists, search, one letter ──

const FOLDER_ALIASES = {
  inbox: '\\Inbox', sent: '\\Sent', drafts: '\\Drafts', draft: '\\Drafts', all: '\\All', 'all mail': '\\All', archive: '\\All',
  spam: '\\Junk', junk: '\\Junk', trash: '\\Trash', bin: '\\Trash', starred: '\\Flagged', flagged: '\\Flagged', important: '\\Important',
};

const isInbox = (f) => String(f.path).toUpperCase() === 'INBOX' || String(f.specialUse || '').toLowerCase() === '\\inbox';

/** "inbox" / "sent" / a folder's own name or path → that folder's path, or null. */
export function resolveFolder(name, folders = []) {
  const want = oneLine(name || 'inbox').toLowerCase();
  const exact = folders.find(f => String(f.path).toLowerCase() === want) || folders.find(f => String(f.name || '').toLowerCase() === want);
  if (exact) return exact.path;
  const flag = FOLDER_ALIASES[want];
  if (!flag) return null;
  if (flag === '\\Inbox') return (folders.find(isInbox) || { path: 'INBOX' }).path;
  const byFlag = folders.find(f => String(f.specialUse || '').toLowerCase() === flag.toLowerCase());
  return byFlag ? byFlag.path : null;
}

/** A message's handle for the model: "<uid>@<folder>" (a uid means something only inside its folder). */
export const messageId = (uid, folder) => `${uid}@${folder}`;

export function parseMessageId(id) {
  const m = /^\s*(\d{1,12})@(.+?)\s*$/s.exec(String(id ?? ''));
  if (!m || /[\r\n]/.test(m[2])) {
    // 2026-11-29: four reads with ids like 19473779c385a5f3 — the form Gmail's web page uses. The
    // letters had been found in an earlier turn, whose tool results the model no longer sees.
    const webId = /^[0-9a-f]{12,20}$/i.test(String(id ?? '').trim()) ? ' That is the form of id Gmail\'s web page uses, which does not work here. Ids found in an earlier turn are no longer in view: search again, or read the earlier results back with conversation_read.' : '';
    throw Object.assign(new Error(`"${String(id).slice(0, 80)}" is not a message id. Use the "id" of a message from list or search (it looks like 1234@INBOX).${webId}`), { code: 'BAD_ID' });
  }
  return { uid: Number(m[1]), folder: m[2] };
}

const person = (a) => (a ? (a.name && a.name !== a.address ? `${oneLine(a.name)} <${a.address || ''}>` : (a.address || oneLine(a.name))) : '');
const people = (list) => (Array.isArray(list) ? list.map(person).filter(Boolean) : []);

function walkParts(node, visit) {
  if (!node) return;
  visit(node);
  for (const child of node.childNodes || []) walkParts(child, visit);
}

const fileNameOf = (n) => n.dispositionParameters?.filename || n.parameters?.name || '';
const isAttachment = (n) => !n.childNodes && (String(n.disposition || '').toLowerCase() === 'attachment' || (!!fileNameOf(n) && !/^text\/(plain|html)$/i.test(n.type || '')));

/** Files attached to a message, from its structure alone — nothing is downloaded. */
export function attachmentsOf(structure) {
  const out = [];
  walkParts(structure, (n) => { if (isAttachment(n)) out.push({ name: fileNameOf(n) || '(unnamed)', type: n.type || '', size: n.size || 0 }); });
  return out;
}

/** The part to show as the letter's text: the first plain-text body, else the first HTML one. */
export function pickTextPart(structure) {
  let plain = null, html = null;
  walkParts(structure, (n) => {
    if (n.childNodes || isAttachment(n)) return;
    const type = String(n.type || '').toLowerCase();
    if (type === 'text/plain' && !plain) plain = n;
    if (type === 'text/html' && !html) html = n;
  });
  const node = plain || html;
  return node ? { part: node.part || '1', html: node === html && !plain, size: node.size || 0 } : null;
}

/** One row of a list: who, what, when — no text of the letter. */
export function summarizeMessage(msg, folder) {
  const env = msg.envelope || {};
  const flags = msg.flags instanceof Set ? msg.flags : new Set(msg.flags || []);
  const files = attachmentsOf(msg.bodyStructure);
  const date = env.date ? new Date(env.date) : (msg.internalDate ? new Date(msg.internalDate) : null);
  return {
    id: messageId(msg.uid, folder),
    from: people(env.from).join(', '),
    to: people(env.to).join(', '),
    subject: oneLine(env.subject) || '(no subject)',
    date: date && !Number.isNaN(date.getTime()) ? date.toISOString() : null,
    unread: !flags.has('\\Seen'),
    ...(files.length ? { attachments: files.length } : {}),
  };
}

const clampLimit = (n) => Math.min(MAX_LIST, Math.max(1, Math.round(Number(n)) || DEFAULT_LIST));
const LIST_QUERY = { uid: true, envelope: true, flags: true, bodyStructure: true, internalDate: true };

/** Runs `fn` with the folder opened READ-ONLY (EXAMINE): nothing in it can be changed or marked read. */
async function inFolder(account, deps, pick, fn) {
  return withClient(account, deps, async (client) => {
    const folders = await client.list();
    const path = pick(folders);
    if (!path) throw Object.assign(new Error(`No such mail folder. Folders: ${folders.map(f => f.path).slice(0, 30).join(', ')}.`), { code: 'NO_FOLDER' });
    const lock = await client.getMailboxLock(path, { readOnly: true });
    try { return await fn(client, path); } finally { lock.release(); }
  });
}

/** Folder names, with what each is for where the server says. Opens no folder. */
export function listFolders(account, deps = {}) {
  return withClient(account, deps, async (client) => (await client.list()).map(f => ({
    path: f.path,
    ...(f.specialUse ? { kind: String(f.specialUse).replace(/^\\/, '').toLowerCase() } : (isInbox(f) ? { kind: 'inbox' } : {})),
  })));
}

/** The newest `limit` messages of a folder, newest first. → { folder, total, messages } */
export function listMessages(account, { folder = 'inbox', limit } = {}, deps = {}) {
  const n = clampLimit(limit);
  return inFolder(account, deps, (folders) => resolveFolder(folder, folders), async (client, path) => {
    const total = client.mailbox?.exists || 0;
    const messages = [];
    if (total > 0) {
      for await (const msg of client.fetch(`${Math.max(1, total - n + 1)}:*`, LIST_QUERY)) messages.push(summarizeMessage(msg, path));
    }
    messages.reverse();
    return { folder: path, total, messages };
  });
}

/**
 * Messages matching `query`, newest first. On Gmail the query is Gmail's own search syntax and,
 * unless a folder is named, runs over All Mail (what the Gmail search box does); elsewhere it is
 * a plain text search of the folder. → { folder, matches, messages }
 */
export function searchMessages(account, { query, folder, limit } = {}, deps = {}) {
  const n = clampLimit(limit);
  const provider = providerOf(account.provider);
  const gmail = provider.search === 'gmraw';
  const pick = (folders) => (folder ? resolveFolder(folder, folders) : ((gmail && resolveFolder('all', folders)) || resolveFolder('inbox', folders)));
  return inFolder(account, deps, pick, async (client, path) => {
    const found = await client.search(gmail ? { gmraw: String(query) } : { text: String(query) }, { uid: true });
    const uids = (Array.isArray(found) ? found : []).sort((a, b) => a - b);
    const newest = uids.slice(-n);
    const messages = [];
    if (newest.length) {
      for await (const msg of client.fetch(newest.join(','), LIST_QUERY, { uid: true })) messages.push(summarizeMessage(msg, path));
    }
    messages.sort((a, b) => parseMessageId(b.id).uid - parseMessageId(a.id).uid);
    return { folder: path, matches: uids.length, messages };
  });
}

async function streamBuffer(stream, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) throw Object.assign(new Error('The picture is larger than the limit.'), { code: 'TOO_BIG' });
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export const MAX_PICTURE_BYTES = 8 * 1024 * 1024;
const PICTURE_TYPE_RE = /^image\/(png|jpe?g|gif|webp)$/i;

/** The pictures of a message, attached or placed in the text: [{ part, name, type, size }], in the letter's order. */
export function picturesOf(structure) {
  const out = [];
  walkParts(structure, (n) => {
    if (n.childNodes || !PICTURE_TYPE_RE.test(String(n.type || ''))) return;
    out.push({ part: n.part || '1', name: oneLine(fileNameOf(n)) || `picture ${out.length + 1}`, type: String(n.type).toLowerCase(), size: Number(n.size) || 0 });
  });
  return out;
}

/** Which picture is meant: by position (1 = first), by name, by part of a name that fits one — else the only one. → { picture } | { error, pictures } */
export function pickPicture(pictures, { name, index } = {}) {
  const names = pictures.map((p, i) => ({ index: i + 1, name: p.name, type: p.type }));
  if (!pictures.length) return { error: 'This letter has no picture (PNG, JPEG, GIF or WebP).', pictures: names };
  const n = Math.round(Number(index));
  if (index !== undefined && index !== null && index !== '') {
    return n >= 1 && n <= pictures.length ? { picture: pictures[n - 1] } : { error: `The letter has ${pictures.length} picture${pictures.length === 1 ? '' : 's'}; "index" ${index} is not one of them.`, pictures: names };
  }
  const want = String(name ?? '').trim().toLowerCase();
  if (want) {
    const exact = pictures.filter(p => p.name.toLowerCase() === want);
    const found = exact.length ? exact : pictures.filter(p => p.name.toLowerCase().includes(want));
    if (found.length === 1) return { picture: found[0] };
    return { error: found.length ? `"${name}" fits ${found.length} pictures of this letter. Give "index".` : `No picture of this letter is called "${name}".`, pictures: names };
  }
  if (pictures.length === 1) return { picture: pictures[0] };
  return { error: `The letter has ${pictures.length} pictures. Say which with "index" (1 to ${pictures.length}) or "name".`, pictures: names };
}

/**
 * One picture of a letter, downloaded read-only. Only the part named by the message structure is
 * fetched; what the bytes really are is the caller's check (the sender's label is not trusted).
 * → { ...summary, picture: { name, type, bytes, of }, buffer }
 */
export function readPicture(account, { id, name, index } = {}, deps = {}) {
  const { uid, folder } = parseMessageId(id);
  return inFolder(account, deps, (folders) => (folders.find(f => f.path === folder) || {}).path, async (client, path) => {
    const msg = await fetchOneOrThrow(client, uid, path, LIST_QUERY);
    const pictures = picturesOf(msg.bodyStructure);
    const pick = pickPicture(pictures, { name, index });
    if (pick.error) throw Object.assign(new Error(pick.error), { code: 'NO_PICTURE', pictures: pick.pictures });
    // The size in the structure is of the encoded part (base64: about 4/3 of the picture)
    if (pick.picture.size > MAX_PICTURE_BYTES * 1.4) throw Object.assign(new Error(`That picture is about ${Math.round(pick.picture.size * 0.75 / 1048576)} MB; the limit is ${MAX_PICTURE_BYTES / 1048576} MB.`), { code: 'TOO_BIG' });
    const dl = await client.download(String(uid), pick.picture.part, { uid: true, maxBytes: MAX_PICTURE_BYTES + 1 });
    const buffer = dl?.content ? await streamBuffer(dl.content, MAX_PICTURE_BYTES) : Buffer.alloc(0);
    return { ...summarizeMessage(msg, path), picture: { name: pick.picture.name, type: pick.picture.type, bytes: buffer.length, of: pictures.length }, buffer };
  });
}

async function streamText(stream, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (size < maxBytes) chunks.push(buf);
    size += buf.length;
  }
  return Buffer.concat(chunks).toString('utf-8');
}

async function fetchOneOrThrow(client, uid, folder, query) {
  const msg = await client.fetchOne(String(uid), query, { uid: true });
  if (!msg) throw Object.assign(new Error(`No message ${uid} in "${folder}" — it may have been moved or deleted. List or search again.`), { code: 'NOT_FOUND' });
  return msg;
}

/**
 * One letter: who, what, when, its text and the names of its attachments. Only the text part is
 * downloaded (attachments never are), capped at MAX_READ_CHARS. `deps.htmlToText(html, cap)`
 * turns an HTML-only letter into lines.
 */
export function readMessage(account, { id } = {}, deps = {}) {
  const { uid, folder } = parseMessageId(id);
  return inFolder(account, deps, (folders) => (folders.find(f => f.path === folder) || {}).path, async (client, path) => {
    const msg = await fetchOneOrThrow(client, uid, path, LIST_QUERY);
    const part = pickTextPart(msg.bodyStructure);
    let text = '';
    if (part) {
      const dl = await client.download(String(uid), part.part, { uid: true, maxBytes: MAX_DOWNLOAD_BYTES });
      text = dl?.content ? await streamText(dl.content, MAX_DOWNLOAD_BYTES) : '';
      if (part.html) text = deps.htmlToText ? deps.htmlToText(text, MAX_READ_CHARS * 4) : text.replace(/<[^>]+>/g, ' ');
    }
    text = text.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    const chars = text.length;
    const env = msg.envelope || {};
    return {
      ...summarizeMessage(msg, path),
      cc: people(env.cc).join(', '),
      attachments: attachmentsOf(msg.bodyStructure),
      text: chars > MAX_READ_CHARS ? text.slice(0, MAX_READ_CHARS) : text,
      chars,
      truncated: chars > MAX_READ_CHARS,
      ...(part ? {} : { noText: true }),
    };
  });
}

/**
 * What a reply to this message needs: who to answer, the subject, and the two header values that
 * keep the reply in the same conversation.
 */
export function replyContext(account, { id } = {}, deps = {}) {
  const { uid, folder } = parseMessageId(id);
  return inFolder(account, deps, (folders) => (folders.find(f => f.path === folder) || {}).path, async (client, path) => {
    const msg = await fetchOneOrThrow(client, uid, path, { uid: true, envelope: true, headers: ['references'] });
    const env = msg.envelope || {};
    const earlier = oneLine(String(msg.headers || '').replace(/^references:/i, ''));
    const mid = oneLine(env.messageId);
    const subject = oneLine(env.subject);
    const answer = (env.replyTo?.length ? env.replyTo : env.from) || [];
    return {
      to: answer.filter(a => a.address).map(a => ({ name: oneLine(a.name) === a.address ? '' : oneLine(a.name), address: a.address })),
      subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`,
      inReplyTo: mid,
      references: [earlier, mid].filter(Boolean).join(' '),
      original: `${people(env.from).join(', ')} — "${subject || '(no subject)'}"`,
    };
  });
}
