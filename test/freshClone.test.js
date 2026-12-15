// A fresh clone starts with Agents off (2026-12-15): the plugins' on/off state lives in
// data/plugins.json, which git ignores, so a clone gets each plugin's default — and Agents' is off.
// Agents switches Workspaces on with it (one way), so both stay off until the user turns Agents on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'child_process';

test('fresh clone: data/plugins.json is never committed; Agents, Workspaces, Finance and Travel default to off', async () => {
  const tracked = execSync('git ls-files data/', { encoding: 'utf-8' }).split('\n');
  assert.ok(!tracked.includes('data/plugins.json'), 'data/plugins.json is not in the repository');
  assert.match(execSync('git check-ignore -v data/plugins.json', { encoding: 'utf-8' }), /data\/\*/, 'git ignores it');
  const agents = (await import('../src/tools/plugin-agents.js')).default;
  const workspaces = (await import('../src/tools/plugin-workspaces.js')).default;
  assert.equal(agents.defaults.enabled, false, 'Agents is off by default');
  assert.equal(workspaces.defaults?.enabled, false, 'Workspaces is off by default');
  const finance = (await import('../src/tools/plugin-etrade.js')).default;
  assert.equal(finance.defaults?.enabled, false, 'Finance (E*TRADE) is off by default: it needs keys and a sign-in first');
  const travel = (await import('../src/tools/plugin-travel.js')).default;
  assert.equal(travel.defaults?.enabled, false, 'Travel is off by default: it needs a LiteAPI key first');
});
