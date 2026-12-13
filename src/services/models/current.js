// The app's one model store (store.js), and the llama-server the slot monitor, the Llama Dashboard
// and the stop guard watch. A module of its own so that slots.js and llamaDashboard.js can ask
// for the server without importing the clients (llama.js imports slots.js).
//
// Until the server calls openModelStore() at startup the store is in memory with the default entry
// (llama-server on localhost:8080): importing the app — every test does — never reads or writes
// `.models` and never migrates `.env`. Tests install their own with useModelStore().

import { ModelStore, destinationOf } from './store.js';
import { scrubSecrets } from './secretStore.js';

let store = new ModelStore({ file: null });

/** The store in use. */
export const modelStore = () => store;

/** Use `s` from now on (tests; openModelStore()). */
export function useModelStore(s) { store = s; return s; }

/** `text` without the stored keys' values (and anything shaped like an Anthropic key): for logs. */
export function scrubKeys(text) {
  let values = [];
  try { values = store.secrets.list().map(k => store.secrets.get(k.name)); } catch { /* a broken file: the pattern still applies */ }
  return scrubSecrets(text, values);
}

/**
 * Open `.models` (server startup): the file, or the settings `.env` had (migrated, once), or the
 * default entry. → the store; its status() says what happened (warnings, problems, migratedFrom).
 */
export function openModelStore(opts = {}) {
  const s = new ModelStore(opts);
  s.list();               // read (or migrate) now, so startup reports it
  return useModelStore(s);
}

/**
 * The llama-server this app watches (slots, dashboard, stop guard): the model in use when it is a
 * llama-server, else the first llama-server in Models; null when there is none. → its entry.
 */
export function llamaServer() {
  const active = store.active();
  if (active?.kind === 'llama') return active;
  return llamaServers()[0] || null;
}

/** Every llama-server in Models (entries), in order: the stop guard protects them all. */
export function llamaServers() {
  return store.list().filter(m => m.kind === 'llama');
}

/**
 * fetch() on the watched llama-server: its address, and its key as `Authorization: Bearer` when it
 * has one. Throws when Models has no llama-server (callers already treat a failed fetch as "down").
 */
export function llamaFetch(path, init = {}) {
  const server = llamaServer();
  if (!server) return Promise.reject(new Error('Models has no llama-server.'));
  const key = store.secrets.getFor(server.secret, destinationOf(server));
  const headers = key ? { ...init.headers, Authorization: `Bearer ${key}` } : init.headers;
  return fetch(`${server.url}${path}`, { ...init, headers });
}
