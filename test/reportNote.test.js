import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reportNote } from '../src/services/reportNote.js';

test('reportNote: a Report only agent\'s files stay on their branch; bringing them in is the user\'s decision', () => {
  const n = reportNote('Checker', 'report/checker-1');
  assert.match(n, /^NOT in the project: Checker's files were not brought into it \(report only\)\. They are on branch report\/checker-1 only/);
  assert.match(n, /Bringing them in is the user's decision: name the branch in your reply and ask\. Do not send an agent to merge/);
  assert.doesNotMatch(n, /DONE|fix/, 'no verdict protocol (2026-12-18)');
});
