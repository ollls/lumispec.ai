import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import config from '../src/config.js';
import { clientFor } from '../src/services/models/index.js';

const savedCap = config.llama.maxCompletionTokens;
after(() => { config.llama.maxCompletionTokens = savedCap; });

test('hitCompletionCap tells the per-answer cap apart from the context wall', () => {
  const llama = clientFor({ kind: 'llama' });
  config.llama.maxCompletionTokens = 24576;
  assert.equal(llama.hitCompletionCap({ completion_tokens: 24576 }), true);
  assert.equal(llama.hitCompletionCap({ completion_tokens: 30000 }), true);
  assert.equal(llama.hitCompletionCap({ completion_tokens: 2200 }), false, 'a short answer cut at the wall');
  assert.equal(llama.hitCompletionCap(null), false);
  config.llama.maxCompletionTokens = 0;
  assert.equal(llama.hitCompletionCap({ completion_tokens: 99999 }), false, '0 disables the cap');
});
