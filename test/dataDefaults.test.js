// Live data files start as copies of defaults/ (src/services/dataDefaults.js).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { execFileSync } from 'child_process';
import { seedDataDefaults, DEFAULT_DATA_FILES } from '../src/services/dataDefaults.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const dirs = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), 'dd-')); dirs.push(d); return d; };
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));

test('a missing data file is copied from defaults; the data folder is made', () => {
  const d = temp(); const defaultsDir = join(d, 'defaults'); const dataDir = join(d, 'data');
  mkdirSync(defaultsDir);
  writeFileSync(join(defaultsDir, 'prompts.json'), '[{"id":"1"}]');
  writeFileSync(join(defaultsDir, 'tasks.json'), '[]');
  assert.deepEqual(seedDataDefaults({ dataDir, defaultsDir }), ['prompts.json', 'tasks.json'], 'a default that is not shipped is skipped');
  assert.equal(readFileSync(join(dataDir, 'prompts.json'), 'utf-8'), '[{"id":"1"}]');
  assert.deepEqual(seedDataDefaults({ dataDir, defaultsDir }), [], 'nothing the second time');
});

test('a data file that is there is never replaced, not even an emptied one', () => {
  const d = temp(); const defaultsDir = join(d, 'defaults'); const dataDir = join(d, 'data');
  mkdirSync(defaultsDir); mkdirSync(dataDir);
  writeFileSync(join(defaultsDir, 'sessions.json'), '[{"id":"shipped"}]');
  writeFileSync(join(dataDir, 'sessions.json'), '[]');
  assert.deepEqual(seedDataDefaults({ dataDir, defaultsDir }), []);
  assert.equal(readFileSync(join(dataDir, 'sessions.json'), 'utf-8'), '[]');
});

test('every default is shipped as a JSON list, and git tracks none of the live files', () => {
  for (const name of DEFAULT_DATA_FILES) {
    assert.ok(Array.isArray(JSON.parse(readFileSync(join(ROOT, 'defaults', name), 'utf-8'))), name);
  }
  if (!existsSync(join(ROOT, '.git'))) return;
  const tracked = execFileSync('git', ['ls-files', '--', ...DEFAULT_DATA_FILES.map(n => `data/${n}`)], { cwd: ROOT, encoding: 'utf-8' }).trim();
  assert.equal(tracked, '', 'a tracked live file makes the project dirty whenever the app is used');
});
