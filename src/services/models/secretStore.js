// API keys, by name, for the model entries in `.models` (services/models/store.js).
//
// A model entry never holds a key: it names one (`"secret": "anthropic"`). Two entries that use
// the same account (Claude Sonnet and Claude Opus) share one key, the Models dialog offers a key
// already stored instead of asking for it again, and replacing a key is one change.
//
// A key's value leaves this module only through get() — for the model client that sends it. Every
// listing carries a masked hint (`sk-ant-…a1b2`), never the value: routes answer from list(), and
// applets share the app's origin, so anything a route returns an applet can read.
//
// No file access here: the store owns `.models` and writes the keys together with the models that
// name them. `host` = { read(): data, write(mutate) } — read() is the current file contents,
// write(fn) applies fn to a copy and saves it in one write (ModelStore does both).

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_VALUE = 4096;

/** `sk-ant-api03-…` → `sk-ant-…a1b2`: a vendor prefix and the last four, enough to tell keys apart. Pure. */
export function maskSecret(value) {
  const v = String(value ?? '');
  if (!v) return '';
  if (v.length < 12) return '…';             // too short to show any part of it
  const prefix = /^[A-Za-z]{2,5}-(?:[A-Za-z]{2,5}-)?/.exec(v)?.[0] || '';
  return `${prefix}…${v.slice(-4)}`;
}

const ANTHROPIC_KEY = /sk-ant-[A-Za-z0-9_-]{8,}/g;

/**
 * `text` with each of `values` (the stored keys) and anything shaped like an Anthropic key
 * replaced by its masked hint: for logs, which may print a request or an error. Values under 8
 * characters are left alone (they would match ordinary words). Pure.
 */
export function scrubSecrets(text, values = []) {
  let out = String(text ?? '');
  for (const v of values) {
    if (typeof v === 'string' && v.length >= 8 && out.includes(v)) out = out.split(v).join(maskSecret(v));
  }
  return out.replace(ANTHROPIC_KEY, (k) => maskSecret(k));
}

/** A key name a user can type and a model entry can refer to. Throws with the reason. Pure. */
export function checkSecretName(name) {
  const n = String(name ?? '').trim();
  if (!NAME_RE.test(n)) throw new Error(`"${n}" cannot name a key: use letters, digits, dot, dash or underscore (up to 64), starting with a letter or digit.`);
  return n;
}

/** A key value as it will be sent: trimmed, one line, no spaces. Throws with the reason. Pure. */
export function checkSecretValue(value) {
  const v = String(value ?? '').trim();
  if (!v) throw new Error('The key is empty.');
  if (v.length > MAX_VALUE) throw new Error(`The key is longer than ${MAX_VALUE} characters.`);
  if (/\s/.test(v)) throw new Error('The key contains a space or a line break — was more than the key pasted?');
  return v;
}

/** `base`, or `base-2`, `base-3`… — the first not in `taken`. Pure. */
export function freeSecretName(base, taken) {
  const names = new Set(taken);
  if (!names.has(base)) return base;
  for (let i = 2; ; i++) if (!names.has(`${base}-${i}`)) return `${base}-${i}`;
}

export class SecretStore {
  constructor(host) { this.host = host; }

  /** Every key: { name, hint, added, sentTo, usedBy: [model ids] } — never the value. */
  list() {
    const data = this.host.read();
    return Object.entries(data.secrets).map(([name, s]) => ({
      name,
      hint: maskSecret(s.value),
      added: s.added || null,
      sentTo: [...(s.sentTo || [])],
      usedBy: data.models.filter(m => m.secret === name).map(m => m.id),
    }));
  }

  has(name) { return Object.hasOwn(this.host.read().secrets, name); }

  /** The value, whatever it is for; null when there is no such key. Prefer getFor(). */
  get(name) {
    if (!name) return null;
    const s = this.host.read().secrets[name];
    return s ? s.value : null;
  }

  /**
   * The value for a request to `destination` (an origin) — null unless the key was given for it
   * (`sentTo`). What a model client sends: checked again at send time, whatever the store allowed.
   */
  getFor(name, destination) {
    if (!name || !destination) return null;
    const s = this.host.read().secrets[name];
    return s && s.sentTo?.includes(destination) ? s.value : null;
  }

  /**
   * Store a key under `name`: a new value for a stored key keeps where it may go (sentTo); a new
   * key goes nowhere until a model's form types it for its address (`sentTo` here: tests, migration).
   * → its listing entry.
   */
  set(name, value, { now = new Date(), sentTo } = {}) {
    const n = checkSecretName(name);
    const v = checkSecretValue(value);
    this.host.write(data => {
      const was = data.secrets[n];
      data.secrets[n] = { value: v, added: now.toISOString().slice(0, 10), sentTo: sentTo ?? was?.sentTo ?? [] };
    });
    return this.list().find(s => s.name === n);
  }

  /** Remove a key no model uses; a key in use is refused, naming the models. */
  remove(name) {
    const data = this.host.read();
    if (!Object.hasOwn(data.secrets, name)) throw Object.assign(new Error(`There is no key named "${name}".`), { status: 404 });
    const users = data.models.filter(m => m.secret === name).map(m => m.name || m.id);
    if (users.length) throw Object.assign(new Error(`The key "${name}" is used by ${users.join(', ')}: give ${users.length > 1 ? 'them' : 'it'} another key or remove ${users.length > 1 ? 'them' : 'it'} first.`), { status: 409 });
    this.host.write(d => { delete d.secrets[name]; });
  }
}
