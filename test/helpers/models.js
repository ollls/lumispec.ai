// The models a test runs with: an in-memory store (no `.models` file is read or written), with
// llama-server at the default address (id `llama`) and Claude Sonnet (id `claude`, key TEST_KEY).
// What `.env` used to set through config.llama / config.claude / config.llm is set here instead.
import { ModelStore } from '../../src/services/models/store.js';
import { useModelStore, modelStore, _resetClientsForTests } from '../../src/services/models/index.js';

export const TEST_KEY = 'sk-test';
export const LLAMA_URL = 'http://localhost:8080';

/** Install the test models. llama / claude: settings over the defaults; key '' = Claude has none. */
export function useTestModels({ active = 'llama', llama = {}, claude = {}, key = TEST_KEY } = {}) {
  const data = {
    active,
    models: [
      { id: 'llama', kind: 'llama', ...llama },
      { id: 'claude', kind: 'claude', secret: key ? 'anthropic' : null, ...claude },
    ],
    secrets: key ? { anthropic: { value: key } } : {},
  };
  _resetClientsForTests();
  return useModelStore(new ModelStore({ file: null, data }));
}

/** Switch the model in use (what the LLM menu does, without its "configured" check). */
export const selectModel = (id) => modelStore().setActive(id);

/** Change one model's settings, as the Models dialog would. */
export const editModel = (id, patch) => modelStore().update(id, patch).model;

/** Back to the app's own default (in memory, llama-server only). */
export function resetModels() {
  _resetClientsForTests();
  useModelStore(new ModelStore({ file: null }));
}
