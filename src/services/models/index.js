// Which model client a call goes to, and the model switch. The models are the entries of `.models`
// (store.js, the Models menu); this is the only place that turns one into a client
// (docs/dev/MODEL_CLIENT.md, "Rule: never ask which model it is").
import { modelStore } from './current.js';
import { normalizeModel, destinationOf, MODEL_KINDS } from './store.js';
import { LlamaClient } from './llama.js';
import { ClaudeClient } from './claude.js';

export { ModelClient, promptText, estimateTokens, networkFailure } from './ModelClient.js';
export { LlamaClient, describeLlamaFetchError } from './llama.js';
export { ClaudeClient, describeClaudeFetchError, finishReasonOf } from './claude.js';
export { modelStore, useModelStore, openModelStore, llamaServer, scrubKeys } from './current.js';

// One constructor per model type: the entry's settings in, a client out. The key is read from the
// store on each request, so a replaced key is used at once; the entry names it, never holds it.
const CLIENTS = {
  llama: (e, apiKey) => new LlamaClient({ url: e.url, maxCompletionTokens: e.maxCompletionTokens, maxContext: e.maxContext, apiKey, name: e.name }),
  claude: (e, apiKey) => new ClaudeClient({ model: e.model, maxTokens: e.maxTokens, maxContext: e.maxContext, promptCache: e.promptCache, apiKey, name: e.name }),
};

/**
 * The id of the Models entry a stored model value names (an agent's `model:`), or null: the entry
 * with that id, else — for a model type's name, what agents saved before Models (`llama`,
 * `claude`) — the first entry of that type. Read from the store at call time.
 */
export function modelIdFor(value) {
  const v = String(value ?? '');
  if (!v) return null;
  const all = modelStore().list();
  if (all.some(m => m.id === v)) return v;
  return all.find(m => m.kind === v)?.id ?? null;
}

/**
 * The Models entry one call goes to. `target`:
 *   none              → the model in use (the switch)
 *   'id' / { id }     → that entry (modelIdFor(): an old type name is the first entry of that
 *                       type); one Models does not have is an error, never another model
 *   { kind }          → an entry with that id (agents name their model this way), else the first
 *                       entry of that type (`llama`, `claude`: the values agents had before Models);
 *                       none → that type's defaults, no key. Neither an id nor a type is an error:
 *                       before Models it meant llama-server, which would now run an agent set to a
 *                       model this machine lacks (`opus` in a cloned project) on another one.
 *   + { model, url }  → that entry with another Claude model / server address, for this call. A
 *                       different address drops the key: it is never sent to a server it was not
 *                       given for.
 * Read at call time, so a switch or an edit in Models takes effect at once. Pure apart from the store.
 */
export function resolveTarget(target) {
  const store = modelStore();
  const t = typeof target === 'string' ? { id: target } : (target || {});
  let entry;
  if (t.id) {
    entry = store.get(modelIdFor(t.id));
    if (!entry) throw new Error(`There is no model "${t.id}" in Models.`);
  } else if (t.kind) {
    const all = store.list();
    entry = all.find(m => m.id === t.kind);
    if (!entry) {
      if (!MODEL_KINDS.includes(t.kind)) throw new Error(`There is no model "${t.kind}" in Models.`);
      entry = all.find(m => m.kind === t.kind) || normalizeModel({ id: t.kind, kind: t.kind });
    }
  } else {
    entry = store.active() || normalizeModel({ id: 'llama', kind: 'llama' });
  }
  if (t.model && 'model' in entry) entry = { ...entry, model: t.model };
  if (t.url && t.url !== entry.url) entry = { ...entry, url: t.url, secret: null };
  return entry;
}

// One client per entry as it is now (settings included): an edit gives a new client, an unchanged
// entry the same one, so per-server readings (/props) are kept.
const clients = new Map();

/** The client for `target` (none = the model in use). */
export function clientFor(target) {
  const entry = resolveTarget(target);
  const key = JSON.stringify(entry);
  if (!clients.has(key)) clients.set(key, clientForEntry(entry));
  return clients.get(key);
}

/**
 * A new client for an entry as given (not cached): the Models dialog's Test on settings not saved
 * yet. apiKey: a key typed in the dialog; else the entry's stored key, read on each request and
 * only for the entry's destination (store.js `sentTo`) — never to an address it was not given for.
 */
export function clientForEntry(entry, { apiKey } = {}) {
  const dest = destinationOf(entry);
  const key = apiKey ? () => apiKey : () => modelStore().secrets.getFor(entry.secret, dest);
  return CLIENTS[entry.kind](entry, key);
}

// ── The model switch ──

/**
 * Every model in Models, in its order, with its client: { id, client, aliases } — the switch's
 * list. aliases: the old type names (modelIdFor()) that resolve to this entry, so an agent saved
 * as `model: claude` finds its option without knowing about types.
 */
export function backendOptions() {
  const models = modelStore().list();
  if (!models.length) return [{ id: 'llama', client: clientFor(), aliases: [] }];
  return models.map(m => ({
    id: m.id,
    client: clientFor({ id: m.id }),
    aliases: MODEL_KINDS.filter(k => k !== m.id && modelIdFor(k) === m.id),
  }));
}

/**
 * Make `id` the model the app uses (POST /api/health/llm); saved in `.models`.
 * → { backend, label } or { error, status } (400: unknown or not set up; 409: .models cannot be written).
 */
export function selectBackend(id) {
  const option = backendOptions().find(o => o.id === id);
  if (!option) return { error: `Unknown backend: ${id}`, status: 400 };
  if (!option.client.configured()) return { error: `${option.client.backendLabel} requires configuration`, status: 400 };
  try {
    modelStore().setActive(id);
  } catch (err) {
    return { error: err.message, status: 409 };
  }
  return { backend: id, label: option.client.backendLabel };
}

/** Drop cached clients (tests). */
export function _resetClientsForTests() { clients.clear(); }
