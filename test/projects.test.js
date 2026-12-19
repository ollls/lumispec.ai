// Project settings (services/projects.js): the chat's folder and a test command per folder,
// kept in data/projects.json across restarts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readProjects, startFolder, saveCurrent, savedTest, saveTest, testFor } from '../src/services/projects.js';

const temp = () => mkdtempSync(join(tmpdir(), 'projects-'));

test('the chosen folder survives a restart; a folder that is gone falls back to SOURCE_DIR', () => {
  const d = temp(); const file = join(d, 'data', 'projects.json');
  const a = join(d, 'a'); mkdirSync(a);
  assert.equal(startFolder('/env/dir', file), '/env/dir', 'nothing saved yet');
  saveCurrent(a, file);
  assert.equal(startFolder('/env/dir', file), a);
  saveCurrent(join(d, 'gone'), file);
  assert.equal(startFolder('/env/dir', file), '/env/dir');
  writeFileSync(file, '{ not json');
  assert.equal(startFolder('/env/dir', file), '/env/dir', 'a broken file is ignored');
});

test('a test command belongs to its folder; blank removes it; switching keeps every folder\'s', () => {
  const d = temp(); const file = join(d, 'projects.json');
  saveTest('/p/ruby', 'bundle exec rspec', file);
  saveTest('/p/crystal/', 'crystal spec\n', file);
  saveCurrent('/p/ruby', file);
  assert.equal(savedTest('/p/ruby', file), 'bundle exec rspec');
  assert.equal(savedTest('/p/crystal', file), 'crystal spec', 'paths normalised, one line');
  assert.deepEqual(Object.keys(readProjects(file).projects).sort(), ['/p/crystal', '/p/ruby']);
  saveTest('/p/ruby', '  ', file);
  assert.equal(savedTest('/p/ruby', file), '');
  assert.equal(readProjects(file).current, '/p/ruby', 'the current folder is kept');
  assert.throws(() => saveTest('/p/x', 'x'.repeat(301), file), /300 characters/);
  assert.match(readFileSync(file, 'utf-8'), /"crystal spec"/);
});

test('which command a folder runs: its own → SOURCE_TEST for the .env folder → detected → none', () => {
  const d = temp(); const file = join(d, 'projects.json');
  const detect = (dir) => (dir === '/p/node' ? 'npm test' : null);
  const opts = { envDir: '/p/app', envTest: 'npm run check', detect, file };
  assert.deepEqual(testFor('/p/app', opts), { command: 'npm run check', source: 'env' });
  assert.deepEqual(testFor('/p/node', opts), { command: 'npm test', source: 'detected' });
  assert.deepEqual(testFor('/p/c', opts), { command: null, source: null });
  saveTest('/p/c', 'make check', file);
  saveTest('/p/app', 'npm test -- --quiet', file);
  assert.deepEqual(testFor('/p/c', opts), { command: 'make check', source: 'project' });
  assert.deepEqual(testFor('/p/app', opts), { command: 'npm test -- --quiet', source: 'project' }, 'the button wins over .env');
  assert.deepEqual(testFor('', opts), { command: null, source: null });
});

test('a run whose source_test found nothing is noted, and its turn says where to set one', async () => {
  const { startRun, recordEvent } = await import('../src/services/agentRuns.js');
  const run = startRun({ agent: { name: 'Tester', id: 'tester' }, task: 't', conversationId: null });
  recordEvent(run, { type: 'tool_use', name: 'source_test', args: {}, result: JSON.stringify({ noTestCommand: true, folder: '/home/me/app', note: 'x' }) });
  assert.equal(run.noTestCommand, '/home/me/app');
  assert.equal(run.failedCalls, 0, 'not a failed call');

  const vm = await import('node:vm');
  const ctx = { window: {}, console };
  vm.runInNewContext(readFileSync(new URL('../src/public/js/agent-runs.js', import.meta.url), 'utf-8'), ctx);
  const R = ctx.window.AgentRuns;
  assert.match(R.summaryText({ agent: 'Tester', status: 'done', ended: 'answer', rounds: 3, durationMs: 1000, noTestCommand: '/home/me/app' }), /no test command found/);
  assert.equal(R.noTestNote([{ agent: 'Coder' }]), null);
  assert.match(R.noTestNote([{ agent: 'Coder' }, { agent: 'Tester', noTestCommand: '/home/me/app' }]), /^⚠ No test command for ~\/app: .*Set one on the Project button\.$/);
});
