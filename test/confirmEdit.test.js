import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requestConfirmation, resolveConfirmation, cancelConfirmation, confirmPayload, normalizeEdit } from '../src/tools/index.js';

const edit = { intro: 'To: a@b.com', approveLabel: 'Save to Drafts', fields: [{ key: 'subject', label: 'Subject', value: 'Hi' }, { key: 'body', label: 'Letter', value: 'text', multiline: true }] };

test('a plain approval still answers true / false', async () => {
  const p = requestConfirmation('c-plain', 'rm x');
  assert.equal(resolveConfirmation('c-plain', true, { anything: 'ignored' }), true);
  assert.equal(await p, true);
  assert.deepEqual(confirmPayload('rm x'), { command: 'rm x' });
});

test('an editable approval answers with the fields as the user left them', async () => {
  const p = requestConfirmation('c-edit', 'whole text', { edit });
  resolveConfirmation('c-edit', true, { subject: 'Hello', body: 'new text', extra: 'dropped' });
  assert.deepEqual(await p, { approved: true, values: { subject: 'Hello', body: 'new text' } });
});

test('missing or non-string values fall back to what was offered; a denial carries no values', async () => {
  const p = requestConfirmation('c-part', 't', { edit });
  resolveConfirmation('c-part', true, { subject: 42 });
  assert.deepEqual(await p, { approved: true, values: { subject: 'Hi', body: 'text' } });
  const d = requestConfirmation('c-deny', 't', { edit });
  resolveConfirmation('c-deny', false, { subject: 'x', body: 'y' });
  assert.deepEqual(await d, { approved: false, values: null });
  const c = requestConfirmation('c-cancel', 't', { edit });
  cancelConfirmation('c-cancel');
  assert.deepEqual(await c, { approved: false, values: null });
});

test('an editable approval that nobody answers times out as such', async () => {
  const r = await requestConfirmation('c-slow', 't', { edit, timeoutMs: 20 });
  assert.deepEqual(r, { approved: false, values: null, timedOut: true });
});

test('the page receives only well-formed fields', () => {
  const payload = confirmPayload('t', { edit: { ...edit, fields: [...edit.fields, { key: 'bad key!', value: 'x' }, null, { key: 'n', value: 7 }] } });
  assert.deepEqual(payload.edit.fields.map(f => [f.key, f.value]), [['subject', 'Hi'], ['body', 'text'], ['n', '7']]);
  assert.equal(payload.edit.approveLabel, 'Save to Drafts');
  assert.equal(normalizeEdit({ fields: [] }), null);
  assert.equal(normalizeEdit(null), null);
});

test('a prompt that offers "revise" can be answered with what the assistant should change', async () => {
  const withRevise = { ...edit, revise: { label: 'Ask the assistant', suggestions: ['Spell check', 7, 'Shorter'] } };
  assert.deepEqual(confirmPayload('t', { edit: withRevise }).edit.revise, { label: 'Ask the assistant', placeholder: '', suggestions: ['Spell check', 'Shorter'] });
  const p = requestConfirmation('c-rev', 't', { edit: withRevise });
  resolveConfirmation('c-rev', false, { subject: 'Hi', body: 'my own edit' }, '  spell\n check  ');
  assert.deepEqual(await p, { approved: false, values: { subject: 'Hi', body: 'my own edit' }, revise: 'spell check' });
  // an approval wins over a stray instruction; a prompt without "revise" ignores one
  const a = requestConfirmation('c-rev2', 't', { edit: withRevise });
  resolveConfirmation('c-rev2', true, { subject: 'S', body: 'B' }, 'shorter');
  assert.deepEqual(await a, { approved: true, values: { subject: 'S', body: 'B' } });
  const n = requestConfirmation('c-rev3', 't', { edit });
  resolveConfirmation('c-rev3', false, { subject: 'S', body: 'B' }, 'shorter');
  assert.deepEqual(await n, { approved: false, values: null });
});
