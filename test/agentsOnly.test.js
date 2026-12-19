// Agents only (docs/archive/AGENTIC_CHAT_SWITCH.md, 2026-12-13): a card switch that leaves the chat only the
// agent tool. The exclusive hook narrows the chat (tools/index.js); these are its pure parts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import plugin, { agentsSection, agentsOnlyActive, exclusiveConflictNote, AGENTS_ONLY_LINE } from '../src/tools/plugin-agents.js';

const lead = { id: 'lead', name: 'Lead', description: 'Builds software.', enabled: true, tools: ['source_read'], model: 'main', team: [], offeredTo: 'chat', errors: [], warnings: [] };

test('the switch is a declared card field, off by default', () => {
  assert.equal(plugin.defaults.agentsOnly, false);
  assert.equal(plugin.defaults.enabled, false, 'the plugin itself stays off by default');
  const keys = plugin.configUi().fields.map(f => f.key);
  assert.deepEqual(keys, ['agentsOnly', 'followUps', 'testerModel', 'testerRounds', 'testerTimeLimit']);
  assert.equal(plugin.defaults.followUps, 2, 'two follow-up rounds per message by default (#28)');
  for (const k of keys) assert.ok(k in plugin.defaults, `${k} declared in defaults`);
  assert.equal(typeof plugin.exclusive, 'function');
});

test('it narrows the chat only while on and some agent is offered', () => {
  assert.equal(agentsOnlyActive({ agentsOnly: true }, 2), true);
  assert.equal(agentsOnlyActive({ agentsOnly: true }, 0), false, 'no agent: the chat keeps its tools');
  assert.equal(agentsOnlyActive({ agentsOnly: false }, 2), false);
  assert.equal(agentsOnlyActive(undefined, 2), false);
});

test('the Agents block: "answer simple questions yourself" becomes the Agents only rule; off is unchanged', () => {
  const off = agentsSection([lead], [], { folder: '/p' });
  assert.match(off, /- Call one only when the task fits its description; answer simple questions yourself\.\n/);
  assert.doesNotMatch(off, /Agents only/);
  const on = agentsSection([lead], [], { folder: '/p', agentsOnly: true });
  assert.ok(on.includes(AGENTS_ONLY_LINE + '\n'));
  assert.doesNotMatch(on, /answer simple questions yourself/);
  assert.equal(on.replace(AGENTS_ONLY_LINE, ''), off.replace('- Call one only when the task fits its description; answer simple questions yourself.', ''), 'nothing else changes');
  assert.match(AGENTS_ONLY_LINE, /fixes, follow-ups, questions about the project/);
});

test('Book only and Agents only both on: the card says only one can narrow the chat', () => {
  assert.match(exclusiveConflictNote(true, true), /Book only is on too/);
  assert.equal(exclusiveConflictNote(true, false), '');
  assert.equal(exclusiveConflictNote(false, true), '');
});

test('the Agents only line: report and stop when the items are done; another call only for a named failure (#28)', () => {
  assert.match(AGENTS_ONLY_LINE, /When the user's items are done and the agent's answer shows it .*report to the user and stop/);
  assert.match(AGENTS_ONLY_LINE, /only for a failure or contradiction you can name/);
  assert.match(AGENTS_ONLY_LINE, /never to verify, adjudicate or clean up work already reported done/);
  assert.doesNotMatch(AGENTS_ONLY_LINE, /When you need more, call an agent again/);
});
