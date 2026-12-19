// /api/models — the Models menu: the entries of `.models` and their keys (services/models/store.js).
//
//   GET    /api/models               { models, keys, kinds, status } — never a key's value
//   POST   /api/models               add:    { model: { kind, name?, …settings, secret? }, apiKey?, keyName? } → 201 { model }
//   PATCH  /api/models/:id           change: { model: { name?, …settings, secret? }, apiKey?, keyName? } → { model, keyDetached }
//   DELETE /api/models/:id           → { orphanedKey } (a key no other model uses; it stays until removed)
//   POST   /api/models/:id/activate  the model the app uses (as the LLM menu) → { backend, label }
//   POST   /api/models/test          { id?, model?, apiKey? } → { ok, model, models, error } — settings not saved yet
//   PUT    /api/models/keys/:name    { value } a new value for a stored key → { key }
//   DELETE /api/models/keys/:name    a key no model uses
//
// Keys come in (apiKey, value) and never go out: every answer carries the key's name and masked
// hint only, and an entry is answered with its known fields only (a hand-edited field is not
// echoed). A key is sent only to where it was given for (store.js `sentTo`): a Test of settings
// naming a stored key with another address runs without the key.
import { Router } from 'express';
import { modelStore, clientFor, clientForEntry, selectBackend } from '../services/models/index.js';
import { normalizeModel, modelFields, kindDefaults, kindLabel, destinationOf, MODEL_KINDS } from '../services/models/store.js';

/** An entry as the page may see it: its known fields, where it sends, its key's hint. */
export function publicModel(entry, { active = null, keys = [] } = {}) {
  const out = {};
  for (const f of modelFields(entry.kind)) if (entry[f] !== undefined) out[f] = entry[f];
  const key = keys.find(k => k.name === entry.secret);
  let configured = false;
  try { configured = clientFor({ id: entry.id }).configured(); } catch { /* not resolvable */ }
  return {
    ...out,
    destination: destinationOf(entry),
    keyHint: key?.hint || null,
    keyUsable: !!key && key.sentTo.includes(destinationOf(entry)),
    configured,
    active: entry.id === active,
  };
}

const fail = (res, err) => res.status(err.status || 400).json({ error: err.message });
const str = (v) => (typeof v === 'string' ? v : undefined);
const fields = (body) => (body?.model && typeof body.model === 'object' && !Array.isArray(body.model) ? body.model : {});
const keyOpts = (body) => ({ apiKey: str(body?.apiKey)?.trim() || undefined, secretName: str(body?.keyName)?.trim() || undefined });

export function createModelsRouter({ store = modelStore } = {}) {
  const router = Router();

  router.get('/', (_req, res) => {
    try {
      const s = store();
      const keys = s.secrets.list();
      const active = s.active()?.id ?? null;
      res.json({
        models: s.list().map(m => publicModel(m, { active, keys })),
        keys,
        kinds: MODEL_KINDS.map(kind => ({ kind, label: kindLabel(kind), defaults: kindDefaults(kind), destination: destinationOf({ kind, ...kindDefaults(kind) }) })),
        status: s.status(),
      });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  router.post('/', (req, res) => {
    try {
      const { model } = store().add(fields(req.body), keyOpts(req.body));
      res.status(201).json({ model: publicModel(model, { active: store().active()?.id, keys: store().secrets.list() }) });
    } catch (err) { fail(res, err); }
  });

  // Settings not saved yet, or a saved model with some changed: is it there, does the key work,
  // which models does it offer. Built from the request, never cached, nothing written.
  router.post('/test', async (req, res) => {
    let client;
    try {
      const id = str(req.body?.id);
      const base = id ? store().get(id) : null;
      if (id && !base) return res.status(404).json({ error: `There is no model "${id}".` });
      const given = fields(req.body);
      const draft = normalizeModel({
        ...(base || {}), ...given,
        id: base?.id || 'draft', kind: base?.kind || given.kind,
        secret: given.secret !== undefined ? given.secret : (base?.secret ?? null),
      });
      client = clientForEntry(draft, { apiKey: keyOpts(req.body).apiKey });
    } catch (err) { return fail(res, err); }
    const [ok, listing, name] = await Promise.all([
      client.ping().catch(() => false),
      client.availableModels().then(models => ({ models }), err => ({ error: err.message })),
      client.modelName().catch(() => ''),
    ]);
    res.json({ ok, model: name || null, models: listing.models || [], error: listing.error || null });
  });

  router.patch('/:id', (req, res) => {
    try {
      const { model, keyDetached } = store().update(req.params.id, fields(req.body), keyOpts(req.body));
      res.json({ model: publicModel(model, { active: store().active()?.id, keys: store().secrets.list() }), keyDetached });
    } catch (err) { fail(res, err); }
  });

  router.delete('/:id', (req, res) => {
    try { res.json(store().remove(req.params.id)); } catch (err) { fail(res, err); }
  });

  router.post('/:id/activate', (req, res) => {
    const out = selectBackend(req.params.id);
    if (out.error) return res.status(out.status).json({ error: out.error });
    res.json(out);
  });

  router.put('/keys/:name', (req, res) => {
    try {
      if (!store().secrets.has(req.params.name)) return res.status(404).json({ error: `There is no key named "${req.params.name}".` });
      res.json({ key: store().secrets.set(req.params.name, str(req.body?.value)) });
    } catch (err) { fail(res, err); }
  });

  router.delete('/keys/:name', (req, res) => {
    try { store().secrets.remove(req.params.name); res.json({ ok: true }); } catch (err) { fail(res, err); }
  });

  return router;
}

export default createModelsRouter();
