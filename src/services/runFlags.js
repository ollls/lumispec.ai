/**
 * Per-conversation flags of the turn in flight that tools need but the chat loop and the task
 * pipeline do not carry: read from the POST body by a small middleware on the two turn routes
 * (server.js), so neither loop is changed (docs/dev/AGENTS_DESIGN.md, isolation decision of 2026-12-08).
 *
 * unattended — the input area's Unattended switch (docs/dev/AGENTS_DESIGN.md, "Decision 2026-12-11: an
 * 'Unattended' switch"): nobody will answer questions during this turn, so agents never stop to
 * ask. In memory only; the latest turn of a conversation sets it.
 */
const flags = new Map();

export function noteRunFlags(req, _res, next) {
  const id = req.params?.id;
  if (id) flags.set(id, { unattended: req.body?.unattended === true });
  next();
}

export const isUnattended = (conversationId) => !!(conversationId && flags.get(conversationId)?.unattended);

export function forgetRunFlags(conversationId) { flags.delete(conversationId); }
