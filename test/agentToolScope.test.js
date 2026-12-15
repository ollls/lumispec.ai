// Agent isolation: the allow-list an agent's loop puts on its tool context (docs/dev/AGENTS_DESIGN.md,
// "the allow-list travels in context"). resolveAgentTool() is the whole decision; executeTool()
// only applies it when context.allowedTools is present.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveAgentTool, executeTool } from '../src/tools/index.js';

const registered = ['web_search', 'web_fetch', 'run_python', 'mail', 'current_datetime'];
const researcher = new Set(['web_search', 'web_fetch']);

test('an allowed tool resolves to itself', () => {
  assert.deepEqual(resolveAgentTool('web_fetch', researcher, registered, 'researcher'), { name: 'web_fetch' });
});

test('a tool outside the list is refused, and the error names only the agent\'s tools', () => {
  const r = resolveAgentTool('run_python', researcher, registered, 'researcher');
  assert.ok(r.error);
  assert.match(r.error, /Agent "researcher" cannot use the tool "run_python"/);
  assert.match(r.error, /Its tools: web_search, web_fetch\./);
  assert.doesNotMatch(r.error, /mail|current_datetime/);
});

test('auto-correct stays inside the list', () => {
  // Globally "web" would auto-correct to web_search; "mail_tool" would land on mail.
  assert.deepEqual(resolveAgentTool('web', researcher, registered, 'researcher'), { name: 'web_search' });
  const r = resolveAgentTool('mail_tool', researcher, registered, 'researcher');
  assert.ok(r.error, 'a name that only fits a tool outside the list is refused');
  assert.match(r.error, /cannot use the tool "mail_tool"/);
});

test('an allowed tool whose plugin is off is reported as unavailable', () => {
  const r = resolveAgentTool('book_read', new Set(['web_search', 'book_read']), registered, 'reader');
  assert.match(r.error, /"book_read" is not available right now/);
  assert.match(r.error, /can use: web_search\./);
});

test('an agent with no tools can run nothing', () => {
  const r = resolveAgentTool('current_datetime', new Set(), registered, 'writer');
  assert.match(r.error, /Its tools: none\./);
});

test('an empty name is refused, not auto-corrected', () => {
  assert.ok(resolveAgentTool('', researcher, registered, 'researcher').error);
});

test('executeTool refuses outside the list before anything runs', async () => {
  // No plugins are loaded in this process, so without the allow-list run_python would be
  // "Unknown tool"; with it the agent's own wording comes back.
  const out = JSON.parse(await executeTool('run_python', { code: 'print(1)' }, { allowedTools: researcher, agent: 'researcher' }));
  assert.match(out.error, /Agent "researcher" cannot use the tool "run_python"/);
});

test('executeTool without an allow-list behaves as before', async () => {
  const out = JSON.parse(await executeTool('run_python', {}, { conversationId: 'x' }));
  assert.match(out.error, /^Unknown tool: run_python\. Available tools: /);
});

test('scoped and unscoped calls at the same time each get their own answer', async () => {
  const [scoped, plain] = await Promise.all([
    executeTool('mail', {}, { allowedTools: researcher, agent: 'researcher' }),
    executeTool('mail', {}, {}),
  ]);
  assert.match(JSON.parse(scoped).error, /Agent "researcher" cannot use/);
  assert.match(JSON.parse(plain).error, /^Unknown tool: mail/);
});

test('a null scope means no limit; an empty scope means no tools', async () => {
  // null / missing = the chat loop and the pipeline: executeTool() as before.
  const open = JSON.parse(await executeTool('run_python', {}, { allowedTools: null, agent: 'x' }));
  assert.match(open.error, /^Unknown tool: run_python\. Available tools: /);
  // An empty Set is an agent with no tools: it may run nothing.
  const none = JSON.parse(await executeTool('run_python', {}, { allowedTools: new Set(), agent: 'writer' }));
  assert.match(none.error, /Agent "writer" cannot use the tool "run_python"\. Its tools: none\./);
});

// 2026-12-13: exclusive mode (Books' "Book only", Agents only) narrows the chat, never an agent.
test('exclusive mode withholds the chat\'s calls, never an agent\'s', async () => {
  const { withheldByExclusive } = await import('../src/tools/index.js');
  const offered = (n) => n === 'agent' || n === 'current_datetime';
  assert.equal(withheldByExclusive('source_read', {}, 'agents', offered), true, 'the chat: withheld');
  assert.equal(withheldByExclusive('source_read', undefined, 'agents', offered), true);
  assert.equal(withheldByExclusive('agent', {}, 'agents', offered), false, 'the exclusive group\'s own tool');
  assert.equal(withheldByExclusive('source_read', { allowedTools: new Set(['source_read']), agent: 'Lead' }, 'agents', offered), false, 'an agent: its own list decides');
  assert.equal(withheldByExclusive('source_read', {}, null, offered), false, 'no exclusive mode');
});
