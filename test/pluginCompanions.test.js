// 2026-12-14: switching Agents on also switches Workspaces on (`alsoEnables`), one way only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { companionsToEnable } from '../src/tools/index.js';

const plugin = { group: 'agents', alsoEnables: ['workspaces', 'ghost'] };
const base = { isOn: () => false, known: (g) => g !== 'ghost' };

test('companionsToEnable: when the plugin goes from off to on, the companions that are off', () => {
  assert.deepEqual(companionsToEnable(plugin, { ...base, wasOn: false }), ['workspaces']);
});
test('companionsToEnable: nothing when it was already on, the companion is on, paused or already enabled', () => {
  assert.deepEqual(companionsToEnable(plugin, { ...base, wasOn: true }), [], 'turning Agents on again does not undo the user\'s choice');
  assert.deepEqual(companionsToEnable(plugin, { ...base, wasOn: false, isOn: (g) => g === 'workspaces' }), []);
  assert.deepEqual(companionsToEnable(plugin, { ...base, wasOn: false, blocked: () => true }), []);
  assert.deepEqual(companionsToEnable(plugin, { ...base, wasOn: false, already: ['workspaces'] }), []);
  assert.deepEqual(companionsToEnable({ group: 'x' }, { ...base, wasOn: false }), []);
});
test('the Agents plugin brings Workspaces as a companion, not a dependency (Workspaces off leaves Agents on)', () => {
  const src = readFileSync(new URL('../src/tools/plugin-agents.js', import.meta.url), 'utf8');
  assert.match(src, /alsoEnables: \['workspaces'\]/);
  assert.doesNotMatch(src, /dependencies: \[[^\]]*'workspaces'/);
});
