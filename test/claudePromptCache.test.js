import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withPromptCache, claudeUsage } from '../src/services/models/claude.js';

test('withPromptCache adds a top-level ephemeral cache_control, or leaves the body alone', () => {
  const body = { model: 'm', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] };
  assert.deepEqual(withPromptCache(body, true), { ...body, cache_control: { type: 'ephemeral' } });
  assert.equal(withPromptCache(body, false), body);
  assert.equal(body.cache_control, undefined, 'the original body is not changed');
});

test('withPromptCache gives the system prompt a breakpoint of its own', () => {
  const out = withPromptCache({ model: 'm', system: 'You are X.', messages: [] }, true);
  assert.deepEqual(out.system, [{ type: 'text', text: 'You are X.', cache_control: { type: 'ephemeral' } }]);
  assert.deepEqual(out.cache_control, { type: 'ephemeral' });
  assert.equal(withPromptCache({ model: 'm', messages: [] }, true).system, undefined, 'no system, none added');
});

test('claudeUsage: prompt_tokens is the whole prompt, cached parts included', () => {
  const u = claudeUsage({ input_tokens: 120, cache_read_input_tokens: 20000, cache_creation_input_tokens: 900, output_tokens: 300 });
  assert.deepEqual(u, {
    prompt_tokens: 21020, completion_tokens: 300, total_tokens: 21320,
    cache: { read: 20000, written: 900 },
  });
});

test('claudeUsage without caching reads as before, with no cache field', () => {
  assert.deepEqual(claudeUsage({ input_tokens: 500, output_tokens: 40 }),
    { prompt_tokens: 500, completion_tokens: 40, total_tokens: 540 });
  assert.equal(claudeUsage(null), null);
});

test('claudeUsage takes the output count from the stream end when given', () => {
  // message_start carries the input side with output_tokens 1; message_delta the final output count
  const u = claudeUsage({ input_tokens: 10, cache_read_input_tokens: 5000, output_tokens: 1 }, 250);
  assert.equal(u.completion_tokens, 250);
  assert.equal(u.prompt_tokens, 5010);
});

test('ClaudeClient.body() sends both breakpoints', async () => {
  const { ClaudeClient } = await import('../src/services/models/claude.js');
  const c = new ClaudeClient({ model: 'claude-sonnet-5-5' });
  const b = c.body([{ role: 'system', content: 'S' }, { role: 'user', content: 'q' }], { maxTokens: 10, stream: false });
  assert.deepEqual(b.cache_control, { type: 'ephemeral' });
  assert.deepEqual(b.system, [{ type: 'text', text: 'S', cache_control: { type: 'ephemeral' } }]);
});
