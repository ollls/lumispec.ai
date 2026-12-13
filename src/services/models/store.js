// The models the app can talk to, and their keys: `.models` in the app's folder (next to `.env`).
//
// {
//   "version": 1,
//   "active": "llama",                       ← the model the app uses (the LLM switch)
//   "models": [ { "id": "llama", "name": "llama.cpp", "kind": "llama", "url": "http://localhost:8080", … },
//               { "id": "opus",  "name": "Claude Opus", "kind": "claude", "model": "claude-opus-5-5", "secret": "anthropic", … } ],
//   "secrets": { "anthropic": { "value": "sk-ant-…", "added": "2026-12-13" } }
// }
//
// 2026-12-13: replaces LLAMA_URL / CLAUDE_* / LLM_BACKEND in `.env`, which allowed one model per
// type — a second llama-server, or Sonnet and Opus side by side, could not be configured. The
// Models menu edits this file; a person may too (keys can be pasted in by hand) — it is read again
// whenever it changes on disk, so a hand edit needs no restart.
//
// Security (the file holds API keys in the clear, like ~/.aws/credentials):
//   - written atomically with mode 0600; on load a file other users can read is set back to 0600
//   - in .gitignore; keys are never put in process.env (tool subprocesses would inherit them)
//   - model entries name a key, never hold one; SecretStore never lists a value (secretStore.js)
//   - a key is sent only where it was given for: each key keeps `sentTo`, the destinations (API
//     origins) it was typed for. An entry may name a stored key only when it sends to one of them;
//     typing the value again adds its destination. Applets share the app's origin: without this, a
//     new llama-server entry at their own address naming the `anthropic` key would receive it, or
//     an edit that only moved an entry's URL. A key pasted into the file by hand gets the
//     destinations of the entries that name it (a hand edit is the user's).
//   - a file the app cannot read in full (bad JSON, an invalid entry) is never overwritten
//
// Ids are fixed when a model is added (agents name them in files committed to projects); the name
// is what the menus show and can change. Migrated entries get the ids `llama` and `claude`, the
// values agents used before, so those keep resolving.

import { readFileSync, writeFileSync, renameSync, lstatSync, statSync, chmodSync, unlinkSync } from 'fs';
import { resolve } from 'path';
import { parse as parseDotenv } from 'dotenv';
import { SecretStore, checkSecretName, checkSecretValue, freeSecretName } from './secretStore.js';

export const MODELS_FILE = resolve('.models');
export const ENV_FILE = resolve('.env');
export const FILE_VERSION = 1;
/** Ids a model cannot take: `main` is the agents' "the chat's model". */
export const RESERVED_IDS = ['main'];

// ── Model types and their settings ──
// One entry per type the app has a client for (services/models/<kind>.js). `def` is the value an
// entry gets when it does not say; the defaults are the ones `.env` had.

const int = (def, { min = 0, max = 100_000_000 } = {}) => ({ type: 'int', def, min, max });

/** An error with the HTTP status a route answers it with (400 by default). */
export class ModelStoreError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
const fail = (message, status) => { throw new ModelStoreError(message, status); };

/** `http://h:8080/v1` → `http://h:8080`; null when it is not an address. Pure. */
export function originOf(url) {
  try { return new URL(url).origin; } catch { return null; }
}

// The Anthropic API (claude.js API_URL): where a Claude entry's key goes.
const ANTHROPIC_ORIGIN = 'https://api.anthropic.com';

const KINDS = {
  llama: {
    defaultName: 'llama.cpp',
    secretName: 'llama',          // llama-server --api-key, if the server asks for one
    destination: (e) => originOf(e.url),
    fields: {
      url: { type: 'url', def: 'http://localhost:8080' },
      maxCompletionTokens: int(24576),            // per-answer cap; 0 = none (was LLAMA_MAX_COMPLETION_TOKENS)
      maxContext: int(131072, { min: 1 }),        // fallback only: the live slot's n_ctx wins (was LLAMA_MAX_CONTEXT)
    },
  },
  claude: {
    defaultName: 'Claude',
    secretName: 'anthropic',
    destination: () => ANTHROPIC_ORIGIN,
    fields: {
      model: { type: 'string', def: 'claude-sonnet-5-5' },
      maxTokens: int(8192, { min: 1 }),
      maxContext: int(200000, { min: 1 }),
      promptCache: { type: 'bool', def: true },
    },
  },
};

/** The model types, in the order the Add menu offers them. */
export const MODEL_KINDS = Object.keys(KINDS);

/** Where an entry's requests — and so its key — go: an origin. Pure. */
export function destinationOf(entry) {
  return KINDS[entry?.kind]?.destination(entry) ?? null;
}

/** The fields an entry of this type has (id, name, kind, its settings, secret): what a route may show. */
export function modelFields(kind) {
  const spec = KINDS[kind];
  return spec ? ['id', 'name', 'kind', ...Object.keys(spec.fields), 'secret'] : ['id', 'name', 'kind', 'secret'];
}

/** The name the Add menu shows for a type (`llama.cpp`, `Claude`); null for an unknown type. */
export function kindLabel(kind) {
  return KINDS[kind]?.defaultName ?? null;
}

/** The settings of one type with their defaults: { field: default }. For the Add dialog. */
export function kindDefaults(kind) {
  const spec = KINDS[kind];
  return spec ? Object.fromEntries(Object.entries(spec.fields).map(([k, f]) => [k, f.def])) : null;
}

function coerce(field, value, key) {
  if (value === undefined || value === null || value === '') return field.def;
  switch (field.type) {
    case 'int': {
      const n = typeof value === 'number' ? value : /^\s*-?\d+\s*$/.test(String(value)) ? Number(value) : NaN;
      if (!Number.isInteger(n)) throw new Error(`${key} must be a whole number, not "${value}".`);
      if (n < field.min || n > field.max) throw new Error(`${key} must be between ${field.min} and ${field.max}.`);
      return n;
    }
    case 'bool':
      if (value === true || value === 'true' || value === '1' || value === 1) return true;
      if (value === false || value === 'false' || value === '0' || value === 0) return false;
      throw new Error(`${key} must be true or false.`);
    case 'url': {
      let u;
      try { u = new URL(String(value).trim()); } catch { throw new Error(`${key} is not an address: "${value}".`); }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`${key} must start with http:// or https://.`);
      if (u.username || u.password) throw new Error(`${key} must not carry a user or password: give the key as a key.`);
      return u.href.replace(/\/+$/, '');
    }
    default: {
      const s = String(value).trim();
      if (s.length > 200) throw new Error(`${key} is too long.`);
      return s;
    }
  }
}

/** A model id: lower-case letters, digits and dashes, up to 40, not reserved. Throws. Pure. */
export function checkModelId(id) {
  const s = String(id ?? '');
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(s)) throw new Error(`"${s}" cannot be a model id: lower-case letters, digits and dashes, up to 40.`);
  if (RESERVED_IDS.includes(s)) throw new Error(`"${s}" is reserved.`);
  return s;
}

/** An id for a new model from its name: "Claude Opus" → `claude-opus`, `-2`… when taken. Pure. */
export function newModelId(name, taken, fallback = 'model') {
  const base = String(name ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 36).replace(/-+$/, '') || fallback;
  const names = new Set([...taken, ...RESERVED_IDS]);
  if (!names.has(base)) return base;
  for (let i = 2; ; i++) if (!names.has(`${base}-${i}`)) return `${base}-${i}`;
}

/**
 * One model entry, checked and with every setting of its type filled in. Keys the app does not
 * know are kept (written by a newer version, or by hand). Throws with the reason. Pure.
 */
export function normalizeModel(input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const kind = String(src.kind ?? '').trim();
  const spec = KINDS[kind];
  if (!spec) throw new Error(`Unknown model type "${kind}" (known: ${MODEL_KINDS.join(', ')}).`);
  const id = checkModelId(src.id);
  const name = String(src.name ?? '').trim() || spec.defaultName;
  if (name.length > 80) throw new Error('The name is longer than 80 characters.');
  const settings = {};
  for (const [key, f] of Object.entries(spec.fields)) settings[key] = coerce(f, src[key], key);
  const secret = src.secret === undefined || src.secret === null || src.secret === '' ? null : checkSecretName(src.secret);
  const { id: _i, name: _n, kind: _k, secret: _s, ...rest } = src;
  for (const key of Object.keys(spec.fields)) delete rest[key];
  return { id, name, kind, ...settings, secret, ...rest };
}

// ── The file ──

export function emptyData() {
  return { version: FILE_VERSION, active: null, models: [], secrets: {} };
}

/** What a new install shows before anything is saved: llama-server on its default port. */
export function defaultData() {
  return { ...emptyData(), active: 'llama', models: [normalizeModel({ id: 'llama', kind: 'llama' })] };
}

/**
 * `.models` text → { data, problems, warnings }. A problem means part of the file could not be
 * read, and the store will not write over it (the part would be lost); a warning does not.
 * What could be read is in `data`. Pure.
 */
export function parseModelsData(text) {
  const warnings = [];
  let raw;
  try { raw = JSON.parse(text); } catch (err) {
    return { data: emptyData(), problems: [`.models is not valid JSON (${err.message}).`], warnings };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { data: emptyData(), problems: ['.models must hold one JSON object.'], warnings };
  }
  const problems = [];
  const { version, active, models: rawModels, secrets: rawSecrets, ...rest } = raw;
  if (version !== undefined && version !== FILE_VERSION) problems.push(`.models is version ${version}; this app reads version ${FILE_VERSION}.`);

  const models = [];
  if (rawModels !== undefined && !Array.isArray(rawModels)) problems.push('"models" must be a list.');
  for (const [i, m] of (Array.isArray(rawModels) ? rawModels : []).entries()) {
    try {
      const entry = normalizeModel(m);
      if (models.some(x => x.id === entry.id)) throw new Error(`the id "${entry.id}" is used twice.`);
      models.push(entry);
    } catch (err) {
      problems.push(`models[${i}]${m?.id ? ` (${m.id})` : ''}: ${err.message}`);
    }
  }

  const secrets = {};
  if (rawSecrets !== undefined && (!rawSecrets || typeof rawSecrets !== 'object' || Array.isArray(rawSecrets))) {
    problems.push('"secrets" must be an object: { "name": { "value": "…" } }.');
  } else {
    for (const [name, s] of Object.entries(rawSecrets || {})) {
      try {
        checkSecretName(name);
        // A bare string is accepted too: a key pasted by hand as "name": "sk-…".
        const extra = s && typeof s === 'object' && !Array.isArray(s) ? s : {};
        const sentTo = Array.isArray(extra.sentTo)
          ? [...new Set(extra.sentTo.map(originOf).filter(Boolean))]
          // None recorded (pasted by hand): where the entries that name it send — the user's choice.
          : [...new Set(models.filter(m => m.secret === name).map(destinationOf).filter(Boolean))];
        secrets[name] = { ...extra, value: checkSecretValue(typeof s === 'string' ? s : extra.value), sentTo };
      } catch (err) {
        problems.push(`secrets.${name}: ${err.message}`);
      }
    }
  }
  for (const m of models) {
    if (m.secret && !secrets[m.secret]) warnings.push(`${m.name} names the key "${m.secret}", which .models does not hold.`);
  }

  let activeId = typeof active === 'string' && models.some(m => m.id === active) ? active : (models[0]?.id ?? null);
  if (active != null && activeId !== active) warnings.push(`The active model "${active}" is not in .models${activeId ? `; ${activeId} is used` : ''}.`);
  return { data: { version: FILE_VERSION, active: activeId, models, secrets, ...rest }, problems, warnings };
}

/** data → the text written to `.models`. Pure. */
export function serializeModelsData(data) {
  const { version, active, models, secrets, ...rest } = data;
  return `${JSON.stringify({ version: version ?? FILE_VERSION, active: active ?? null, models, secrets, ...rest }, null, 2)}\n`;
}

// ── Migration from .env ──

/** The `.env` variables `.models` replaces; taken over once, then removed from `.env`. */
export const MIGRATED_ENV_KEYS = [
  'LLAMA_URL', 'LLAMA_MAX_CONTEXT', 'LLAMA_MAX_COMPLETION_TOKENS',
  'CLAUDE_API_KEY', 'CLAUDE_MODEL', 'CLAUDE_MAX_TOKENS', 'CLAUDE_MAX_CONTEXT', 'CLAUDE_PROMPT_CACHE',
  'LLM_BACKEND',
];

/**
 * The `.models` data the `.env` variables describe → { data, keys } (keys = the variables found),
 * or null when `.env` has none of them. llama-server is always there, as it was; Claude when a
 * key or a model was set. Throws when a value cannot be read (`LLAMA_MAX_CONTEXT=abc`). Pure.
 */
export function migrateFromEnv(env) {
  const keys = MIGRATED_ENV_KEYS.filter(k => env[k] !== undefined);
  if (!keys.length) return null;
  const val = (k) => (env[k] === undefined || String(env[k]).trim() === '' ? undefined : String(env[k]).trim());
  const data = emptyData();
  data.models.push(normalizeModel({
    id: 'llama', kind: 'llama',
    url: val('LLAMA_URL'), maxContext: val('LLAMA_MAX_CONTEXT'), maxCompletionTokens: val('LLAMA_MAX_COMPLETION_TOKENS'),
  }));
  const apiKey = val('CLAUDE_API_KEY');
  if (apiKey || val('CLAUDE_MODEL')) {
    if (apiKey) data.secrets[KINDS.claude.secretName] = { value: checkSecretValue(apiKey), sentTo: [ANTHROPIC_ORIGIN] };
    data.models.push(normalizeModel({
      id: 'claude', kind: 'claude',
      model: val('CLAUDE_MODEL'), maxTokens: val('CLAUDE_MAX_TOKENS'), maxContext: val('CLAUDE_MAX_CONTEXT'),
      promptCache: env.CLAUDE_PROMPT_CACHE !== '0',      // the rule config.js had: on unless "0"
      secret: apiKey ? KINDS.claude.secretName : null,
    }));
  }
  const wanted = val('LLM_BACKEND');
  data.active = data.models.some(m => m.id === wanted) ? wanted : 'llama';
  return { data, keys };
}

/**
 * `.env` text without the lines that set `keys` (commented-out lines stay), with one comment saying
 * where they went. Unchanged when none is there. Pure.
 */
export function removeEnvLines(text, keys, { date = new Date().toISOString().slice(0, 10) } = {}) {
  const re = new RegExp(`^\\s*(?:export\\s+)?(?:${keys.join('|')})\\s*=`);
  const lines = String(text ?? '').split('\n');
  const kept = lines.filter(l => !re.test(l));
  if (kept.length === lines.length) return String(text ?? '');
  while (kept.length && kept.at(-1) === '') kept.pop();
  kept.push('', `# Model settings (${keys.join(', ')}) moved to .models on ${date}: edit them in the Models menu.`);
  return `${kept.join('\n')}\n`;
}

// ── Writing ──

/** Write `text` to `file` atomically: a fresh temp file (mode `mode`), then rename. A link is written through. */
function writeAtomic(file, text, mode) {
  let info = null;
  try { info = lstatSync(file); } catch { /* no file yet */ }
  if (info?.isSymbolicLink()) { writeFileSync(file, text); return; }
  const tmp = `${file}.tmp-${process.pid}`;
  try { unlinkSync(tmp); } catch { /* none left over */ }
  try {
    writeFileSync(tmp, text, { mode, flag: 'wx' });   // wx: created here, so it has our mode
    renameSync(tmp, file);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* already gone */ }
    throw err;
  }
}

// ── The store ──

export class ModelStore {
  /**
   * file / envFile: `.models` and `.env` (tests give temp files). env: where the `.env` variables
   * are read for the migration, and removed from after it (process.env in the app).
   * file null: in memory only — no file is read or written and nothing is migrated; `data` is
   * what it starts with (default: defaultData()). The app runs on one until the server opens
   * `.models` (services/models/current.js), and tests use one, so they never touch real files.
   */
  constructor({ file = MODELS_FILE, envFile = ENV_FILE, env = process.env, platform = process.platform, now = () => new Date(), data } = {}) {
    Object.assign(this, { file, envFile, env, platform, now });
    this.memory = file === null;
    this.initial = data;
    this.data = null;
    this.stamp = undefined;       // the file's mtime/size/inode when last read; null = no file
    this.saved = false;           // false = the defaults are shown, nothing written yet
    this.problems = [];
    this.warnings = [];
    this.migratedFrom = [];
    this.secrets = new SecretStore({ read: () => this.#read(), write: fn => this.#write(fn) });
  }

  #stampOf() {
    if (this.memory) return 'memory';
    try { const s = statSync(this.file); return `${s.mtimeMs}:${s.size}:${s.ino}`; } catch { return null; }
  }

  /** The file's data, read again when it changed on disk. */
  #read() {
    const stamp = this.#stampOf();
    if (this.data && stamp === this.stamp) return this.data;
    this.#load(stamp);
    return this.data;
  }

  #load(stamp) {
    this.problems = [];
    this.warnings = [];
    if (this.memory) {
      const parsed = parseModelsData(serializeModelsData(this.initial ?? defaultData()));
      if (parsed.problems.length) throw new Error(parsed.problems[0]);
      Object.assign(this, { data: parsed.data, saved: false, stamp });
      return;
    }
    if (stamp === null) {
      if (this.#migrate()) return;
      this.data = defaultData();
      this.saved = false;
      this.stamp = null;
      return;
    }
    this.#guardMode();
    const parsed = parseModelsData(readFileSync(this.file, 'utf-8'));
    this.data = parsed.data;
    this.problems = parsed.problems;
    this.warnings.push(...parsed.warnings);
    this.saved = true;
    this.stamp = this.#stampOf();
  }

  /** No `.models` yet: take the settings `.env` has, write `.models`, then remove them from `.env`. */
  #migrate() {
    let found;
    try { found = migrateFromEnv(this.env); } catch (err) {
      this.warnings.push(`The model settings in .env could not be taken over (${err.message}); the defaults are shown and .env is unchanged.`);
      return false;
    }
    if (!found) return false;
    this.#save(found.data);           // .models first: if this throws, .env still has everything
    this.migratedFrom = found.keys;
    for (const k of MIGRATED_ENV_KEYS) delete this.env[k];
    try {
      this.#stripEnv(found.keys);
    } catch (err) {
      this.warnings.push(`.models was written, but the old lines could not be removed from .env (${err.message}); .models is what counts — remove ${found.keys.join(', ')} from .env by hand.`);
    }
    return true;
  }

  #stripEnv(keys) {
    let before;
    try { before = readFileSync(this.envFile, 'utf-8'); } catch { return; }
    const after = removeEnvLines(before, keys, { date: this.now().toISOString().slice(0, 10) });
    if (after === before) return;
    // Proof before anything is replaced: the keys are gone and every other variable is as it was.
    const was = parseDotenv(before), now = parseDotenv(after);
    for (const k of keys) if (k in now) throw new Error(`${k} would still be set`);
    for (const k of Object.keys(was)) if (!keys.includes(k) && was[k] !== now[k]) throw new Error(`${k} would change`);
    writeAtomic(this.envFile, after, lstatSync(this.envFile).mode & 0o777);
  }

  /** `.models` must be readable by its owner only; a looser mode is set back to 0600. */
  #guardMode() {
    if (this.platform === 'win32') return;
    let mode;
    try { mode = statSync(this.file).mode & 0o777; } catch { return; }
    if (!(mode & 0o077)) return;
    const was = mode.toString(8);
    try {
      chmodSync(this.file, 0o600);
      this.warnings.push(`.models could be read by other users (mode ${was}); it is now 600.`);
    } catch (err) {
      this.warnings.push(`.models can be read by other users (mode ${was}) and could not be changed (${err.message}): run chmod 600 .models.`);
    }
  }

  #save(data) {
    const text = serializeModelsData(data);
    if (this.memory) {
      this.data = parseModelsData(text).data;
      this.problems = [];
      return;
    }
    writeAtomic(this.file, text, 0o600);
    if (this.platform !== 'win32') { try { chmodSync(this.file, 0o600); } catch { /* reported on the next load */ } }
    if (readFileSync(this.file, 'utf-8') !== text) throw new Error(`.models did not read back as written (${this.file}).`);
    this.data = parseModelsData(text).data;
    this.stamp = this.#stampOf();
    this.saved = true;
    this.problems = [];
  }

  /** Change a copy of the data with fn, check the whole result, write it. Refused over a file with problems. */
  #write(fn) {
    const current = this.#read();
    if (this.problems.length) {
      fail(`.models has a part the app cannot read, and saving would lose it — fix the file by hand first: ${this.problems[0]}`, 409);
    }
    const next = structuredClone(current);
    fn(next);
    const checked = parseModelsData(serializeModelsData(next));
    if (checked.problems.length) fail(checked.problems[0]);
    this.#save(checked.data);
    return this.data;
  }

  #find(data, id) {
    const m = data.models.find(x => x.id === id);
    if (!m) fail(`There is no model "${id}".`, 404);
    return m;
  }

  /**
   * The key an entry sending to `dest` will use: `apiKey` typed (stored, or the stored key with
   * that value; either way `dest` joins its sentTo), or a stored one named — only if it was given
   * for `dest`. undefined = not said; null = none.
   */
  #keyFor(data, kind, dest, { secret, apiKey, secretName }) {
    if (apiKey !== undefined && apiKey !== null && apiKey !== '') {
      const value = checkSecretValue(apiKey);
      const same = Object.entries(data.secrets).find(([, s]) => s.value === value);
      const name = same && !secretName ? same[0]                  // the same key pasted again: reuse it
        : secretName ? checkSecretName(secretName) : freeSecretName(KINDS[kind].secretName, Object.keys(data.secrets));
      const was = data.secrets[name];
      const sentTo = [...new Set([...(was && was.value === value ? was.sentTo || [] : []), dest].filter(Boolean))];
      data.secrets[name] = { value, added: was?.value === value ? was.added : this.now().toISOString().slice(0, 10), sentTo };
      return name;
    }
    if (secret === undefined) return undefined;
    if (secret === null || secret === '') return null;
    const stored = data.secrets[secret];
    if (!stored) fail(`There is no key named "${secret}".`, 404);
    if (!stored.sentTo?.includes(dest)) {
      fail(`The key "${secret}" was given for ${stored.sentTo?.length ? stored.sentTo.join(', ') : 'no address yet'}, not ${dest || 'this model'}: type the key again to use it here.`);
    }
    return secret;
  }

  // ── Reading ──

  /** { file, saved, problems, warnings, migratedFrom } — what the Models panel says about the file. */
  status() {
    this.#read();
    return { file: this.file, saved: this.saved, problems: [...this.problems], warnings: [...this.warnings], migratedFrom: [...this.migratedFrom] };
  }

  /** Every model entry (copies). Entries name their key; they never hold it. */
  list() { return structuredClone(this.#read().models); }

  get(id) {
    const m = this.#read().models.find(x => x.id === id);
    return m ? structuredClone(m) : null;
  }

  /** The model the app uses, or null when there is none. */
  active() { return this.get(this.#read().active); }

  /** A model and its key, for the client that talks to it → { model, apiKey } (null key = none). No id = the active model. */
  credentialsFor(id) {
    const model = id ? this.get(id) : this.active();
    if (!model) return null;
    return { model, apiKey: this.secrets.getFor(model.secret, destinationOf(model)) };
  }

  // ── Changing ──

  /** Make `id` the model the app uses; saved, so it holds after a restart. */
  setActive(id) {
    this.#write(data => { this.#find(data, id); data.active = id; });
    return this.active();
  }

  /**
   * Add a model. input: { kind, name?, …settings, secret? } (secret = a key already stored);
   * opts: { apiKey?, secretName? } — a new key, stored under secretName or the type's default
   * name (`anthropic`, `anthropic-2`…); a key already stored under another name is reused.
   * The first model becomes the active one. → { model }.
   */
  add(input, { apiKey, secretName } = {}) {
    let id;
    this.#write(data => {
      const kind = String(input?.kind ?? '');
      if (!KINDS[kind]) fail(`Unknown model type "${kind}" (known: ${MODEL_KINDS.join(', ')}).`);
      // An id asked for (an agent from another machine names it), else one made from the name.
      const asked = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : null;
      if (asked) {
        try { checkModelId(asked); } catch (err) { fail(err.message); }
        if (data.models.some(m => m.id === asked)) fail(`There is already a model with the id "${asked}".`, 409);
      }
      id = asked || newModelId(input.name || KINDS[kind].defaultName, data.models.map(m => m.id), kind);
      const entry = normalizeModel({ ...input, id, kind, secret: null });
      const secret = this.#keyFor(data, kind, destinationOf(entry), { secret: input.secret, apiKey, secretName });
      data.models.push({ ...entry, secret: secret ?? null });
      if (!data.active) data.active = id;
    });
    return { model: this.get(id) };
  }

  /**
   * Change a model's name or settings; its id and type are fixed. opts as for add(). A changed URL
   * drops the entry's key unless this edit types its value again (keyDetached: true). → { model, keyDetached }.
   */
  update(id, patch = {}, { apiKey, secretName } = {}) {
    let keyDetached = false;
    this.#write(data => {
      const current = this.#find(data, id);
      if (patch.id !== undefined && patch.id !== id) fail('A model\'s id cannot change: add a new model instead.');
      if (patch.kind !== undefined && patch.kind !== current.kind) fail('A model\'s type cannot change: add a new model instead.');
      const next = normalizeModel({ ...current, ...patch, id, kind: current.kind, secret: current.secret });
      const dest = destinationOf(next);
      // The form sends its key back unchanged: that is not naming it anew.
      const named = patch.secret !== undefined && patch.secret !== current.secret ? patch.secret : undefined;
      const key = this.#keyFor(data, current.kind, dest, { secret: named, apiKey, secretName });
      if (key !== undefined) next.secret = key;
      // A new address keeps the key only when it was given for that address too (typed again):
      // naming it is not enough, since any page on the app's origin (an applet) can name it.
      else if (next.secret && !data.secrets[next.secret]?.sentTo?.includes(dest)) { next.secret = null; keyDetached = true; }
      data.models[data.models.indexOf(current)] = next;
    });
    return { model: this.get(id), keyDetached };
  }

  /**
   * Remove a model (not the active one). Its key stays: orphanedKey names it when no other model
   * uses it, so the panel can offer to remove it too. → { orphanedKey }.
   */
  remove(id) {
    let orphanedKey = null;
    this.#write(data => {
      const m = this.#find(data, id);
      if (data.active === id) fail(`${m.name} is the model in use: switch to another model first.`, 409);
      data.models = data.models.filter(x => x.id !== id);
      if (m.secret && !data.models.some(x => x.secret === m.secret)) orphanedKey = m.secret;
    });
    return { orphanedKey };
  }
}
