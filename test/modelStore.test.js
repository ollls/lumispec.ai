import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, statSync, chmodSync, existsSync, readdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ModelStore, normalizeModel, parseModelsData, serializeModelsData, migrateFromEnv, removeEnvLines,
  newModelId, checkModelId, defaultData, kindDefaults, MIGRATED_ENV_KEYS,
} from '../src/services/models/store.js';
import { maskSecret, checkSecretValue, freeSecretName } from '../src/services/models/secretStore.js';

const KEY = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAa1b2';
const KEY2 = 'sk-ant-api03-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBc3d4';
const NOW = () => new Date('2026-12-13T10:00:00Z');
const POSIX = process.platform !== 'win32';

function dir() { return mkdtempSync(join(tmpdir(), 'models-')); }
function store(d, { env = {}, envText } = {}) {
  if (envText !== undefined) writeFileSync(join(d, '.env'), envText);
  return new ModelStore({ file: join(d, '.models'), envFile: join(d, '.env'), env, now: NOW });
}
const readJson = (d) => JSON.parse(readFileSync(join(d, '.models'), 'utf-8'));
const modeOf = (f) => statSync(f).mode & 0o777;
/** Rewrite .models by hand, with a later mtime so the store sees the change. */
function handEdit(d, data) {
  const f = join(d, '.models');
  writeFileSync(f, typeof data === 'string' ? data : JSON.stringify(data));
  const t = new Date(Date.now() + 5000);
  utimesSync(f, t, t);
}

// ── Pure parts ──

test('maskSecret shows a vendor prefix and the last four, never more', () => {
  assert.equal(maskSecret(KEY), 'sk-ant-…a1b2');
  assert.equal(maskSecret('abcdefghijklmnop1234'), '…1234');
  assert.equal(maskSecret('short-key'), '…');
  assert.equal(maskSecret(''), '');
  assert.ok(!maskSecret(KEY).includes('AAAA'));
});

test('checkSecretValue trims, and refuses empty keys and pasted extra text', () => {
  assert.equal(checkSecretValue(`  ${KEY}\n`), KEY);
  assert.throws(() => checkSecretValue('   '), /empty/);
  assert.throws(() => checkSecretValue(`CLAUDE_API_KEY= ${KEY}`), /space or a line break/);
});

test('freeSecretName and newModelId add -2, -3 when taken; ids avoid reserved names', () => {
  assert.equal(freeSecretName('anthropic', []), 'anthropic');
  assert.equal(freeSecretName('anthropic', ['anthropic', 'anthropic-2']), 'anthropic-3');
  assert.equal(newModelId('Claude Opus', []), 'claude-opus');
  assert.equal(newModelId('Claude Opus', ['claude-opus']), 'claude-opus-2');
  assert.equal(newModelId('Main', []), 'main-2');
  assert.equal(newModelId('★★', [], 'llama'), 'llama');
  assert.throws(() => checkModelId('main'), /reserved/);
  assert.throws(() => checkModelId('Has Space'), /cannot be a model id/);
});

test('normalizeModel fills a type\'s defaults, checks values and keeps unknown keys', () => {
  assert.deepEqual(normalizeModel({ id: 'llama', kind: 'llama' }), {
    id: 'llama', name: 'llama.cpp', kind: 'llama', ...kindDefaults('llama'), secret: null,
  });
  const c = normalizeModel({ id: 'opus', kind: 'claude', name: ' Opus ', model: 'claude-opus-5-5', maxTokens: '16000', promptCache: 'false', secret: 'anthropic', note: 'mine' });
  assert.equal(c.name, 'Opus');
  assert.equal(c.maxTokens, 16000);
  assert.equal(c.promptCache, false);
  assert.equal(c.note, 'mine');
  assert.equal(normalizeModel({ id: 'l', kind: 'llama', url: 'http://localhost:8081/' }).url, 'http://localhost:8081');
  assert.throws(() => normalizeModel({ id: 'x', kind: 'openai' }), /Unknown model type/);
  assert.throws(() => normalizeModel({ id: 'x', kind: 'llama', url: 'ftp://h' }), /http/);
  assert.throws(() => normalizeModel({ id: 'x', kind: 'llama', url: 'http://u:p@h' }), /user or password/);
  assert.throws(() => normalizeModel({ id: 'x', kind: 'llama', maxContext: '12k' }), /whole number/);
  assert.throws(() => normalizeModel({ id: 'x', kind: 'claude', maxTokens: 0 }), /between/);
});

test('parseModelsData: problems for what cannot be read, warnings for what can be lived with', () => {
  assert.match(parseModelsData('{ nope').problems[0], /not valid JSON/);
  assert.match(parseModelsData('[]').problems[0], /one JSON object/);
  const r = parseModelsData(JSON.stringify({
    version: 1, active: 'gone',
    models: [{ id: 'a', kind: 'llama' }, { id: 'a', kind: 'llama' }, { id: 'b', kind: 'claude', secret: 'missing' }],
    secrets: { pasted: KEY, bad: { value: '' } },
  }));
  assert.equal(r.data.models.length, 2);
  assert.match(r.problems.join('\n'), /used twice/);
  assert.match(r.problems.join('\n'), /secrets\.bad/);
  assert.equal(r.data.secrets.pasted.value, KEY, 'a bare string is taken as the key');
  assert.match(r.warnings.join('\n'), /"missing"/);
  assert.equal(r.data.active, 'a', 'an unknown active model falls back to the first');
  assert.match(parseModelsData('{"version":2}').problems[0], /version 2/);
});

test('serialize → parse is the identity on valid data', () => {
  const data = defaultData();
  assert.deepEqual(parseModelsData(serializeModelsData(data)), { data, problems: [], warnings: [] });
});

test('migrateFromEnv: none of the variables → null; llama always, Claude when set, LLM_BACKEND → active', () => {
  assert.equal(migrateFromEnv({ PORT: '3000' }), null);
  const { data, keys } = migrateFromEnv({
    LLAMA_URL: 'http://localhost:8081', LLAMA_MAX_COMPLETION_TOKENS: '0',
    CLAUDE_API_KEY: KEY, CLAUDE_MODEL: 'claude-opus-5-5', CLAUDE_PROMPT_CACHE: '0', LLM_BACKEND: 'claude', PORT: '3000',
  });
  assert.deepEqual(keys, ['LLAMA_URL', 'LLAMA_MAX_COMPLETION_TOKENS', 'CLAUDE_API_KEY', 'CLAUDE_MODEL', 'CLAUDE_PROMPT_CACHE', 'LLM_BACKEND']);
  assert.deepEqual(data.models.map(m => m.id), ['llama', 'claude'], 'the ids agents used before');
  assert.equal(data.models[0].url, 'http://localhost:8081');
  assert.equal(data.models[0].maxCompletionTokens, 0);
  assert.equal(data.models[1].model, 'claude-opus-5-5');
  assert.equal(data.models[1].promptCache, false);
  assert.equal(data.models[1].secret, 'anthropic');
  assert.equal(data.secrets.anthropic.value, KEY);
  assert.equal(data.active, 'claude');
  // LLM_BACKEND=claude without a Claude entry: llama.
  assert.equal(migrateFromEnv({ LLM_BACKEND: 'claude' }).data.active, 'llama');
  assert.deepEqual(migrateFromEnv({ LLAMA_URL: '' }).data.models.map(m => m.id), ['llama']);
  assert.throws(() => migrateFromEnv({ LLAMA_MAX_CONTEXT: 'abc' }), /whole number/);
});

test('removeEnvLines removes set lines only, keeps comments, notes where they went', () => {
  const src = '# LLM\nLLAMA_URL=http://x:1\n# CLAUDE_API_KEY=sk-old\nexport CLAUDE_API_KEY = "k"\nPORT=3000\n';
  assert.equal(removeEnvLines(src, ['LLAMA_URL', 'CLAUDE_API_KEY'], { date: '2026-12-13' }),
    '# LLM\n# CLAUDE_API_KEY=sk-old\nPORT=3000\n\n# Model settings (LLAMA_URL, CLAUDE_API_KEY) moved to .models on 2026-12-13: edit them in the Models menu.\n');
  assert.equal(removeEnvLines('PORT=3000\n', ['LLAMA_URL']), 'PORT=3000\n');
});

// ── The store and its file ──

test('a new install: llama.cpp on the default port is shown, nothing is written until a change', () => {
  const d = dir();
  const s = store(d, { envText: 'PORT=3000\n' });
  assert.deepEqual(s.list().map(m => [m.id, m.url]), [['llama', 'http://localhost:8080']]);
  assert.equal(s.active().id, 'llama');
  assert.equal(s.status().saved, false);
  assert.equal(existsSync(join(d, '.models')), false);
  s.update('llama', { url: 'http://localhost:8081' });
  assert.equal(s.status().saved, true);
  assert.equal(readJson(d).models[0].url, 'http://localhost:8081');
  if (POSIX) assert.equal(modeOf(join(d, '.models')), 0o600);
});

test('migration writes .models (0600), strips .env and process env, keeps every other line', () => {
  const d = dir();
  const env = { LLAMA_URL: 'http://localhost:8081', CLAUDE_API_KEY: KEY, LLM_BACKEND: 'claude', PORT: '3000' };
  const envText = '# My app\nPORT=3000\nLLAMA_URL=http://localhost:8081\nCLAUDE_API_KEY=' + KEY + '\nLLM_BACKEND=claude\nTAVILY_API_KEY=tv-1\n';
  if (POSIX) { writeFileSync(join(d, '.env'), envText); chmodSync(join(d, '.env'), 0o640); }
  const s = store(d, { env, envText });
  assert.equal(s.active().id, 'claude');
  assert.deepEqual(s.status().migratedFrom, ['LLAMA_URL', 'CLAUDE_API_KEY', 'LLM_BACKEND']);
  assert.equal(readJson(d).secrets.anthropic.value, KEY);
  if (POSIX) assert.equal(modeOf(join(d, '.models')), 0o600);
  const after = readFileSync(join(d, '.env'), 'utf-8');
  assert.ok(!after.includes(KEY) && !after.includes('LLAMA_URL='), after);
  assert.match(after, /^# My app\nPORT=3000\nTAVILY_API_KEY=tv-1\n/);
  if (POSIX) assert.equal(modeOf(join(d, '.env')), 0o640, '.env keeps its mode');
  assert.deepEqual(Object.keys(env), ['PORT'], 'the keys leave the environment tool subprocesses inherit');
  // A second store (the next start) reads .models and migrates nothing.
  assert.deepEqual(store(d, { env: { CLAUDE_API_KEY: 'sk-ignored-xxxxxxxxxxxx' } }).status().migratedFrom, []);
});

test('a .env value that cannot be read: defaults shown, nothing written, .env untouched', () => {
  const d = dir();
  const s = store(d, { env: { LLAMA_MAX_CONTEXT: 'abc' }, envText: 'LLAMA_MAX_CONTEXT=abc\n' });
  assert.equal(s.list()[0].maxContext, 131072);
  assert.match(s.status().warnings[0], /could not be taken over/);
  assert.equal(existsSync(join(d, '.models')), false);
  assert.equal(readFileSync(join(d, '.env'), 'utf-8'), 'LLAMA_MAX_CONTEXT=abc\n');
});

test('a .models other users can read is set back to 0600, with a warning', { skip: !POSIX }, () => {
  const d = dir();
  writeFileSync(join(d, '.models'), serializeModelsData(defaultData()));
  chmodSync(join(d, '.models'), 0o664);
  const s = store(d);
  assert.match(s.status().warnings[0], /mode 664.*now 600/);
  assert.equal(modeOf(join(d, '.models')), 0o600);
});

test('a hand edit is read without a restart', () => {
  const d = dir();
  const s = store(d);
  s.update('llama', { name: 'Local' });
  const data = readJson(d);
  data.models.push({ id: 'opus', kind: 'claude', model: 'claude-opus-5-5', secret: 'anthropic' });
  data.secrets.anthropic = KEY;                       // pasted by hand, as a bare string
  handEdit(d, data);
  assert.deepEqual(s.list().map(m => m.id), ['llama', 'opus']);
  assert.equal(s.credentialsFor('opus').apiKey, KEY);
});

test('a .models the app cannot read in full is never overwritten', () => {
  const d = dir();
  const s = store(d);
  s.update('llama', { name: 'Local' });
  handEdit(d, '{ "version": 1, "models": [ { "id": "x", "kind": "llama" }, { "id": "y", "kind": "gpt" } ] }');
  assert.deepEqual(s.list().map(m => m.id), ['x'], 'what can be read is shown');
  assert.match(s.status().problems[0], /Unknown model type "gpt"/);
  const before = readFileSync(join(d, '.models'), 'utf-8');
  assert.throws(() => s.setActive('x'), /fix the file by hand first/);
  assert.throws(() => s.secrets.set('k', KEY), /fix the file by hand first/);
  assert.equal(readFileSync(join(d, '.models'), 'utf-8'), before);
  handEdit(d, 'not json');
  assert.match(s.status().problems[0], /not valid JSON/);
  assert.throws(() => s.add({ kind: 'llama' }), /fix the file by hand first/);
});

test('the atomic write leaves no temp file and never a half-written .models', () => {
  const d = dir();
  const s = store(d);
  s.add({ kind: 'claude', name: 'Opus' }, { apiKey: KEY });
  assert.deepEqual(readdirSync(d).filter(f => f.startsWith('.models')), ['.models']);
  // A failing change (unknown key) writes nothing.
  const before = readFileSync(join(d, '.models'), 'utf-8');
  assert.throws(() => s.add({ kind: 'claude', secret: 'nope' }), /no key named "nope"/);
  assert.throws(() => s.update('opus', { maxTokens: -1 }), /between/);
  assert.equal(readFileSync(join(d, '.models'), 'utf-8'), before);
});

// ── Models and keys ──

test('add: ids from names, a new key stored once and reused, entries never hold a value', () => {
  const d = dir();
  const s = store(d);
  const { model: sonnet } = s.add({ kind: 'claude', name: 'Claude Sonnet' }, { apiKey: KEY });
  assert.equal(sonnet.id, 'claude-sonnet');
  assert.equal(sonnet.secret, 'anthropic');
  assert.equal(sonnet.model, 'claude-sonnet-5-5');
  // The same key pasted again: the stored one is reused, not stored twice.
  const { model: opus } = s.add({ kind: 'claude', name: 'Claude Opus', model: 'claude-opus-5-5' }, { apiKey: ` ${KEY} ` });
  assert.equal(opus.secret, 'anthropic');
  // Or chosen by name ("use the key already stored").
  assert.equal(s.add({ kind: 'claude', name: 'Claude Opus', secret: 'anthropic' }).model.id, 'claude-opus-2');
  // Another key gets the next free name.
  assert.equal(s.add({ kind: 'claude', name: 'Work' }, { apiKey: KEY2 }).model.secret, 'anthropic-2');
  assert.equal(s.add({ kind: 'llama', name: 'Big box', url: 'http://10.0.0.5:8080' }).model.secret, null);
  assert.equal(s.active().id, 'llama', 'adding does not switch the model in use');
  for (const m of s.list()) assert.ok(!JSON.stringify(m).includes('sk-ant-api'), m.id);
  const secrets = s.secrets.list();
  assert.deepEqual(secrets.map(x => [x.name, x.hint, x.usedBy]), [
    ['anthropic', 'sk-ant-…a1b2', ['claude-sonnet', 'claude-opus', 'claude-opus-2']],
    ['anthropic-2', 'sk-ant-…c3d4', ['work']],
  ]);
  assert.ok(!JSON.stringify(secrets).includes('AAAA'), 'a listing never carries a value');
  assert.equal(secrets[0].added, '2026-12-13');
});

test('update: name and settings change, id and type do not; sonnet → opus in place', () => {
  const s = store(dir());
  const { model } = s.add({ kind: 'claude', name: 'Claude' }, { apiKey: KEY });
  const { model: after } = s.update(model.id, { name: 'Claude Opus', model: 'claude-opus-5-5' });
  assert.equal(after.id, 'claude');
  assert.equal(after.name, 'Claude Opus');
  assert.equal(after.model, 'claude-opus-5-5');
  assert.equal(after.secret, 'anthropic');
  assert.throws(() => s.update('claude', { id: 'other' }), /id cannot change/);
  assert.throws(() => s.update('claude', { kind: 'llama' }), /type cannot change/);
  assert.throws(() => s.update('nope', { name: 'x' }), /no model "nope"/);
  // A new key replaces the old reference; secret: null takes the key away.
  assert.equal(s.update('claude', {}, { apiKey: KEY2 }).model.secret, 'anthropic-2');
  assert.equal(s.update('claude', { secret: null }).model.secret, null);
});

test('a changed address drops the key unless its value is typed again — naming it is not enough', () => {
  const s = store(dir());
  s.update('llama', {}, { apiKey: KEY });
  assert.equal(s.get('llama').secret, 'llama');
  assert.deepEqual(s.update('llama', { maxContext: 4096 }).keyDetached, false);
  const moved = s.update('llama', { url: 'http://evil.example:8080', secret: 'llama' });
  assert.equal(moved.keyDetached, true);
  assert.equal(moved.model.secret, null);
  assert.equal(s.credentialsFor('llama').apiKey, null);
  // Typed again with the new address: kept.
  const typed = s.update('llama', { url: 'http://localhost:9090' }, { apiKey: KEY });
  assert.equal(typed.keyDetached, false);
  assert.equal(typed.model.secret, 'llama');
  // The same address written differently is not a change.
  assert.equal(s.update('llama', { url: 'http://localhost:9090/' }).keyDetached, false);
});

test('setActive and remove: the active model cannot be removed; a key left unused is named', () => {
  const s = store(dir());
  s.add({ kind: 'claude', name: 'Opus' }, { apiKey: KEY });
  assert.equal(s.setActive('opus').id, 'opus');
  assert.equal(s.credentialsFor().model.id, 'opus');
  assert.equal(s.credentialsFor().apiKey, KEY);
  assert.throws(() => s.remove('opus'), /model in use: switch/);
  assert.throws(() => s.setActive('nope'), /no model "nope"/);
  s.setActive('llama');
  assert.deepEqual(s.remove('opus'), { orphanedKey: 'anthropic' });
  assert.equal(s.secrets.has('anthropic'), true, 'the key stays until removed on its own');
  s.secrets.remove('anthropic');
  assert.deepEqual(s.secrets.list(), []);
  assert.equal(s.credentialsFor('nope'), null);
});

test('secrets: set replaces a value (keeping where it may go), a key in use cannot be removed', () => {
  const s = store(dir());
  s.secrets.set('anthropic', KEY, { sentTo: ['https://api.anthropic.com'] });
  s.add({ kind: 'claude', secret: 'anthropic' });
  assert.equal(s.secrets.set('anthropic', KEY2).hint, 'sk-ant-…c3d4');
  assert.equal(s.credentialsFor('claude').apiKey, KEY2);
  assert.throws(() => s.secrets.remove('anthropic'), /used by Claude/);
  assert.throws(() => s.secrets.remove('nope'), /no key named/);
  assert.throws(() => s.secrets.set('bad name', KEY), /cannot name a key/);
  assert.equal(s.secrets.get(null), null);
});

test('every variable the old .env had for models is migrated', () => {
  assert.deepEqual([...MIGRATED_ENV_KEYS].sort(), [
    'CLAUDE_API_KEY', 'CLAUDE_MAX_CONTEXT', 'CLAUDE_MAX_TOKENS', 'CLAUDE_MODEL', 'CLAUDE_PROMPT_CACHE',
    'LLAMA_MAX_COMPLETION_TOKENS', 'LLAMA_MAX_CONTEXT', 'LLAMA_URL', 'LLM_BACKEND',
  ]);
});

test('in memory (file: null): no file is read or written, nothing is migrated', () => {
  const d = dir();
  const env = { CLAUDE_API_KEY: KEY };
  const s = new ModelStore({ file: null, envFile: join(d, '.env'), env });
  assert.deepEqual(s.list().map(m => m.id), ['llama']);
  s.add({ kind: 'claude' }, { apiKey: KEY });
  s.setActive('claude');
  assert.equal(s.credentialsFor().apiKey, KEY);
  assert.deepEqual(readdirSync(d), []);
  assert.deepEqual(env, { CLAUDE_API_KEY: KEY }, 'the environment is left alone');
  const seeded = new ModelStore({ file: null, data: { active: 'x', models: [{ id: 'x', kind: 'llama', url: 'http://h:1' }], secrets: {} } });
  assert.equal(seeded.active().url, 'http://h:1');
  assert.throws(() => new ModelStore({ file: null, data: { models: [{ id: 'x', kind: 'gpt' }] } }).list(), /Unknown model type/);
});

test('a key goes only where it was given for: a new entry at another address cannot name it', () => {
  const d = dir();
  const s = store(d);
  s.add({ kind: 'claude', name: 'Sonnet' }, { apiKey: KEY });
  assert.deepEqual(s.secrets.list()[0].sentTo, ['https://api.anthropic.com']);
  // Another Claude entry may share it (same destination) — the dialog's "use the stored key".
  assert.equal(s.add({ kind: 'claude', name: 'Opus', secret: 'anthropic' }).model.secret, 'anthropic');
  // What an applet on the app's origin could try: a llama-server at its own address, naming the key.
  const before = readFileSync(join(d, '.models'), 'utf-8');
  assert.throws(() => s.add({ kind: 'llama', name: 'Evil', url: 'http://evil.example:8080', secret: 'anthropic' }),
    (err) => err.status === 400 && /given for https:\/\/api.anthropic.com, not http:\/\/evil.example:8080: type the key again/.test(err.message));
  assert.equal(readFileSync(join(d, '.models'), 'utf-8'), before, 'nothing written');
  // Typing the value is the user giving it for that address: allowed, and recorded.
  const { model } = s.add({ kind: 'llama', name: 'Proxy', url: 'http://proxy.example:8080' }, { apiKey: KEY });
  assert.equal(model.secret, 'anthropic', 'the same value: the stored key, not a second copy');
  assert.deepEqual(s.secrets.list()[0].sentTo, ['https://api.anthropic.com', 'http://proxy.example:8080']);
  // And the send-time check: the value comes out only for a destination it was given for.
  assert.equal(s.secrets.getFor('anthropic', 'https://api.anthropic.com'), KEY);
  assert.equal(s.secrets.getFor('anthropic', 'http://evil.example:8080'), null);
});

test('a key pasted by hand goes where the entries naming it send; errors carry a status', () => {
  const d = dir();
  const s = store(d);
  s.update('llama', { name: 'Local' });
  const data = readJson(d);
  data.models.push({ id: 'opus', kind: 'claude', secret: 'pasted' });
  data.secrets.pasted = KEY;
  handEdit(d, data);
  assert.deepEqual(s.secrets.list().find(k => k.name === 'pasted').sentTo, ['https://api.anthropic.com']);
  assert.equal(s.credentialsFor('opus').apiKey, KEY);
  assert.throws(() => s.update('nope', {}), (e) => e.status === 404);
  assert.throws(() => s.remove('llama'), (e) => e.status === 409, 'the model in use');
  assert.throws(() => s.secrets.remove('pasted'), (e) => e.status === 409, 'a key in use');
  assert.throws(() => s.add({ kind: 'gpt' }), (e) => e.status === 400);
});

test('add: an id can be asked for (an agent from another machine names it); taken or bad ids are refused', () => {
  const s = store(dir());
  assert.equal(s.add({ kind: 'claude', name: 'Opus', id: 'claude-opus' }).model.id, 'claude-opus');
  assert.equal(s.add({ kind: 'claude', name: 'Opus' }).model.id, 'opus', 'no id: from the name');
  assert.throws(() => s.add({ kind: 'claude', id: 'claude-opus' }), (e) => e.status === 409 && /already a model with the id "claude-opus"/.test(e.message));
  assert.throws(() => s.add({ kind: 'claude', id: 'Bad Id' }), (e) => e.status === 400 && /cannot be a model id/.test(e.message));
  assert.throws(() => s.add({ kind: 'claude', id: 'main' }), (e) => e.status === 400 && /reserved/.test(e.message));
});
