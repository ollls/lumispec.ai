// Which model client a call goes to. The only place outside the backend switch route that reads
// config.llm.backend (modelclient.md, "Rule: never ask which model it is").
import config from '../../config.js';
import { LlamaClient } from './llama.js';
import { ClaudeClient } from './claude.js';

export { ModelClient, promptText, estimateTokens, networkFailure } from './ModelClient.js';
export { LlamaClient, describeLlamaFetchError } from './llama.js';
export { ClaudeClient, describeClaudeFetchError, finishReasonOf } from './claude.js';

/**
 * The model one call goes to. `target` = { kind: 'llama' | 'claude', model?, url? }; without one
 * it is the model the user selected for the app (`config.llm.backend`, `config.claude.model`,
 * `config.llama.baseUrl`), read at call time so the runtime backend switch takes effect at once.
 * Any kind other than 'claude' is llama-server, as it always was. Pure apart from reading config.
 */
export function resolveTarget(target) {
  const kind = target?.kind || config.llm.backend;
  return kind === 'claude'
    ? { kind, model: target?.model || config.claude.model }
    : { kind };
}

// One instance per server URL / Claude model, so per-server readings (/props) are kept per server.
const clients = new Map();

/** The client for `target` (none = the selected model). Cached by kind + url / model. */
export function clientFor(target) {
  const t = resolveTarget(target);
  if (t.kind === 'claude') {
    const key = `claude ${t.model}`;
    if (!clients.has(key)) clients.set(key, new ClaudeClient({ model: t.model }));
    return clients.get(key);
  }
  const url = target?.url || config.llama.baseUrl;
  const key = `llama ${url}`;
  if (!clients.has(key)) clients.set(key, new LlamaClient({ url }));
  return clients.get(key);
}

/** Drop cached clients (tests). */
export function _resetClientsForTests() { clients.clear(); }
