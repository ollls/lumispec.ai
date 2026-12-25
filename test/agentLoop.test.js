// Agents step 3: services/agentLoop.js with a fake model client and a fake executeTool —
// no llama-server, no network, no tool registry needed beyond describe().
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  runAgent, normalizeAgent, buildAgentPrompt, finishAgentText, agentToolResultText, limitsSection, NO_TOOLS_LINE,
  AGENT_DEFAULTS, MAX_AGENT_ROUNDS, CUT_SHORT_HONESTY, COMMIT_BEFORE_END, MAX_COMMIT_ROUNDS,
} from '../src/services/agentLoop.js';

/** A client that answers each round with the next scripted reply and records what it was sent. */
function fakeClient(replies, { limit = 64000, tokens = () => 1000, rules = [], format = 'json' } = {}) {
  const sent = [];
  const opts = [];
  return {
    kind: 'fake', model: 'fake-1', sent, opts,
    maxCompletionTokens: 100, maxCompletionTokensSetting: 'FAKE_MAX',
    async refreshToolFormat() { return format; },
    promptRules() { return rules; },
    contextLimit({ slotId } = {}) { opts.push({ contextLimitSlot: slotId }); return limit; },
    async countTokens(messages) { return tokens(messages); },
    hitCompletionCap(u) { return (u?.completion_tokens ?? 0) >= 100; },
    async *stream(messages, o) {
      sent.push(messages.map(m => ({ ...m })));
      opts.push({ streamSlot: o.slotId, signal: o.signal, thinking: o.thinking });
      const r = replies.shift();
      if (r instanceof Error) throw r;
      const { content = '', reasoning = '', finish = 'stop', completion = 10 } = typeof r === 'string' ? { content: r } : r || {};
      if (reasoning) yield { choices: [{ delta: { reasoning_content: reasoning } }] };
      yield { choices: [{ delta: { content } }] };
      yield { choices: [{ finish_reason: finish, delta: {} }], usage: { prompt_tokens: 5, completion_tokens: completion } };
    },
  };
}

const describe = (names) => ({ lines: names.map(n => `- ${n}: does ${n}`).join('\n'), missing: [] });
const call = (name, args) => `<tool_call>{"name": "${name}", "arguments": ${JSON.stringify(args)}}</tool_call>`;
const noLog = () => {};
const base = { log: noLog, describe };

test('normalizeAgent clamps limits, dedupes tools and never lists the agent tool', () => {
  const a = normalizeAgent({ name: ' r ', tools: ['web_search', 'web_search', 'agent', ' web_fetch ', ''], maxRounds: 150, resultChars: 3 });
  assert.equal(a.name, 'r');
  assert.deepEqual(a.tools, ['web_search', 'web_fetch']);
  assert.equal(a.maxRounds, MAX_AGENT_ROUNDS);
  assert.equal(a.resultChars, 500);
  const d = normalizeAgent({});
  assert.equal(d.maxRounds, AGENT_DEFAULTS.maxRounds);
  assert.equal(d.resultChars, AGENT_DEFAULTS.resultChars);
  assert.deepEqual(d.tools, []);
});

test('a no-tools agent gets no tool section; with tools, only its own tools and the model\'s rules', () => {
  const bare = buildAgentPrompt(normalizeAgent({ name: 'x', prompt: 'Translate.' }), { describe });
  assert.match(bare.prompt, /^Translate\./);
  assert.doesNotMatch(bare.prompt, /tool_call|Available tools/);
  const withTools = buildAgentPrompt(normalizeAgent({ name: 'r', prompt: 'Research.', tools: ['web_search'] }),
    { describe, model: { promptRules: () => ['no invoke'] } });
  assert.match(withTools.prompt, /Available tools:\n- web_search: does web_search\n/);
  assert.match(withTools.prompt, /- no invoke/);
  assert.match(withTools.prompt, /## FINAL REMINDER/);
  assert.doesNotMatch(withTools.prompt, /\[Now:/, 'the date rides on the task, not the prompt');
});

test('tools whose plugin is off are reported as missing', () => {
  const out = buildAgentPrompt(normalizeAgent({ tools: ['a', 'b'] }), { describe: () => ({ lines: '', missing: ['a', 'b'] }) });
  assert.deepEqual(out.missing, ['a', 'b']);
  assert.match(out.prompt, /no tools available right now/);
});

test('no-tools agent: one completion, task stamped, no tool execution', async () => {
  const model = fakeClient(['Bonjour.']);
  let executed = 0;
  const r = await runAgent({ name: 'fr', prompt: 'Translate to French.' }, 'Hello.', {
    model, execute: async () => { executed++; return '{}'; }, ...base, now: () => new Date('2026-12-09T12:00:00Z'),
  });
  assert.equal(r.text, 'Bonjour.');
  assert.equal(r.ended, 'no-tools');
  assert.equal(r.rounds, 1);
  assert.equal(executed, 0);
  const [sys, user] = model.sent[0];
  assert.equal(sys.role, 'system');
  assert.match(user.content, /^Hello\.\n\n\[Now:/);
});

test('tool loop: calls run with the agent\'s allow-list and model on the context, then it answers', async () => {
  const model = fakeClient([call('web_search', { query: 'x' }), 'Found it: 42.']);
  const seen = [];
  const events = [];
  const confirmFn = async () => true;
  const r = await runAgent({ name: 'researcher', tools: ['web_search'] }, 'Find x.', {
    model, ...base, onEvent: e => events.push(e.type),
    context: { conversationId: 'c1', session: 'blue', autorun: true, confirmFn },
    execute: async (name, args, ctx) => { seen.push({ name, args, ctx }); return JSON.stringify({ results: ['x=42'] }); },
  });
  assert.equal(r.text, 'Found it: 42.');
  assert.equal(r.ended, 'answer');
  assert.equal(r.toolUses.length, 1);
  assert.deepEqual(seen[0].args, { query: 'x' });
  const ctx = seen[0].ctx;
  assert.deepEqual([...ctx.allowedTools], ['web_search']);
  assert.equal(ctx.agent, 'researcher');
  assert.equal(ctx.model, model, 'the agent\'s tools see the agent\'s model, not the chat\'s');
  assert.equal(ctx.conversationId, 'c1');
  assert.equal(ctx.confirmFn, confirmFn, 'approvals reach the user through the caller');
  assert.ok(events.includes('tool_use'));
  const second = model.sent[1];
  assert.match(second.at(-1).content, /Tool "web_search" result: .*x=42/);
  assert.match(second.at(-1).content, /Rounds left: 7\./);
});

test('slots: the agent names no slot by default and budgets against the smallest window', async () => {
  const model = fakeClient(['ok']);
  await runAgent({ name: 'a' }, 't', { model, ...base });
  assert.deepEqual(model.opts.filter(o => 'contextLimitSlot' in o), [{ contextLimitSlot: null }]);
  assert.equal(model.opts.find(o => 'streamSlot' in o).streamSlot, null);
  const pinned = fakeClient(['ok']);
  await runAgent({ name: 'a' }, 't', { model: pinned, ...base, slotId: 2 });
  assert.equal(pinned.opts.find(o => 'streamSlot' in o).streamSlot, 2);
});

test('round limit: the last round is forced to answer without tools', async () => {
  const model = fakeClient([call('t', { n: 1 }), call('t', { n: 2 }), 'Summary.']);
  const r = await runAgent({ name: 'a', tools: ['t'], maxRounds: 2 }, 'go', { model, ...base, execute: async () => '{"ok":true}' });
  assert.equal(r.ended, 'rounds');
  assert.equal(r.text, 'Summary.');
  assert.match(model.sent[2].at(-1).content, /used all your tool rounds/);
  assert.ok(model.sent[2].at(-1).content.includes(CUT_SHORT_HONESTY), 'told to report only what it did');
});

test('identical calls are cut off after three repeats', async () => {
  const same = call('t', { q: 1 });
  const model = fakeClient([same, same, same, same, 'Done anyway.']);
  const r = await runAgent({ name: 'a', tools: ['t'] }, 'go', { model, ...base, execute: async () => '{"ok":true}' });
  assert.equal(r.ended, 'repeat-limit');
  assert.equal(r.toolUses.length, 3);
  assert.equal(r.text, 'Done anyway.');
});

test('a call written twice in one answer, or past the parallel cap, is no repeat (Claude, 2026-12-11)', async () => {
  const twice = (path) => call('t', { path }) + '\n' + call('t', { path });
  const first = ['a', 'b', 'c', 'd', 'e'].map(twice).join('\n');   // 10 calls: 5 distinct, cap 4 → e does not run
  const model = fakeClient([first, call('t', { path: 'e' }), call('t', { path: 'e' }), 'Done.']);
  const r = await runAgent({ name: 'a', tools: ['t'] }, 'go', { model, ...base, execute: async () => '{"ok":true}' });
  assert.equal(r.ended, 'answer');
  assert.equal(r.toolUses.filter(u => u.args.path === 'e').length, 2);
  assert.equal(r.toolUses.length, 6);
});

test('a file read again after the agent changed it is no repeat; unchanged rereads still are (mdcheck run 22)', async () => {
  // reads: rd { path }; writes: wr { path } — as source_read / source_edit declare them.
  const filesOf = (name, args) => ({ reads: name === 'rd' ? args.path.replace(/^\.\//, '') : null, writes: name === 'wr' ? args.path : null });
  const read = call('rd', { path: 'src/help.js' });
  const edit = (n) => call('wr', { path: 'src/help.js', n });
  const exec = async (name, args) => (name === 'wr' && args.n === 'bad' ? '{"error":"no match"}' : '{"ok":true}');
  // read, edit, read, edit, read, edit, read: four reads of one path, each after a change → never cut off
  let model = fakeClient([read, edit(1), read, edit(2), read, edit(3), read, 'Done.']);
  let r = await runAgent({ name: 'a', tools: ['rd', 'wr'] }, 'go', { model, ...base, filesOf, execute: exec });
  assert.equal(r.ended, 'answer');
  assert.equal(r.toolUses.filter(u => u.name === 'rd').length, 4);
  // a failed edit changed nothing: the reads around it still count
  model = fakeClient([read, edit('bad'), read, edit('bad'), read, read, 'Stopped.']);
  r = await runAgent({ name: 'a', tools: ['rd', 'wr'] }, 'go', { model, ...base, filesOf, execute: exec });
  assert.equal(r.ended, 'repeat-limit');
  // an edit of another file resets nothing
  model = fakeClient([read, call('wr', { path: 'README.md' }), read, read, read, 'Stopped.']);
  r = await runAgent({ name: 'a', tools: ['rd', 'wr'] }, 'go', { model, ...base, filesOf, execute: exec });
  assert.equal(r.ended, 'repeat-limit');
});

test('an older copy of a file is replaced by one line once the file is written or edited again (mdcheck run 22)', async () => {
  const filesOf = (name, args) => ({ reads: name === 'rd' ? args.path : null, writes: name === 'wr' || name === 'ed' ? args.path : null });
  const big = 'line "one"\n' + 'x'.repeat(3000);             // quotes and a newline: escaped in the JSON call
  const other = 'y'.repeat(3000);
  const exec = async (name, args) => (name === 'rd' ? JSON.stringify({ content: args.path === 'a.js' ? big : other })
    : name === 'ed' && args.fail ? '{"error":"no match"}' : '{"ok":true}');
  const events = [];
  const model = fakeClient([
    call('wr', { path: 'a.js', content: big }),            // round 0: a whole write of a.js
    call('rd', { path: 'a.js' }) + call('rd', { path: 'b.js' }),   // round 1: reads a.js and b.js
    call('ed', { path: 'a.js', fail: true }),               // round 2: a failed edit changes nothing
    call('ed', { path: 'a.js', old: 'one', new: 'two' }),   // round 3: a small edit that worked
    call('ed', { path: 'a.js', old: 'x'.repeat(600), new: 'z'.repeat(600) }),   // round 4: a large one
    'Done.',
  ]);
  const r = await runAgent({ name: 'a', tools: ['rd', 'wr', 'ed'] }, 'go', { model, ...base, filesOf, execute: exec, onEvent: (e) => events.push(e) });
  assert.equal(r.ended, 'answer');
  const before = model.sent[3].map(m => m.content).join('\n');   // sent before the good edit
  assert.ok(before.includes('x'.repeat(3000)), 'the failed edit left every copy');
  // 2026-12-25 (tmp1, the Closer): a few changed characters leave the copies — they are still nearly all right.
  assert.ok(model.sent[4].map(m => m.content).join('\n').includes('x'.repeat(3000)), 'a small edit left every copy');
  const after = model.sent[5];
  const all = after.map(m => m.content).join('\n');
  assert.ok(!all.includes('x'.repeat(3000)), 'both copies of a.js are gone');
  assert.ok(all.includes('y'.repeat(3000)), 'b.js was not changed: its copy stays');
  assert.match(all, /\[a\.js: \d+ chars written here; changed later in this run/);
  assert.match(all, /a\.js: \d+ chars read here; the file changed later/);
  assert.match(after[2].content, /<tool_call>\{"name": "wr".*\[a\.js:.*\]"\}\}<\/tool_call>/s, 'the call itself stays, its body shortened');
  assert.deepEqual(events.filter(e => e.type === 'shrunk').map(e => e.kind), ['write', 'read']);
});

test('past 65% of the window the oldest reads of unchanged files are cut for room; rereading one is no repeat (mdcheck run 24)', async () => {
  const filesOf = (name, args) => ({ reads: name === 'rd' ? args.path : null, writes: null });
  const body = (p) => `${p} `.repeat(800);   // ~2,400+ chars per file
  const exec = async (name, args) => JSON.stringify({ content: body(args.path) });
  const events = [];
  // tokens: 1,000 per 1,000 chars of prompt; limit 10,000 → room trim past 6,500, wind-down past 8,000
  const tokens = (msgs) => Math.round(msgs.reduce((n, m) => n + String(m.content).length, 0));
  const files = ['a.js', 'b.js', 'c.js', 'd.js', 'e.js'];
  const replies = [...files.map(f => call('rd', { path: f })), call('rd', { path: 'a.js' }), call('rd', { path: 'a.js' }), call('rd', { path: 'a.js' }), 'Done.'];
  const model = fakeClient(replies, { limit: 20000, tokens });
  const r = await runAgent({ name: 'a', tools: ['rd'], maxRounds: 12 }, 'go', { model, ...base, filesOf, execute: exec, onEvent: (e) => events.push(e) });
  const room = events.filter(e => e.type === 'shrunk' && e.reason === 'room').map(e => e.path);
  assert.ok(room.length >= 1, 'something was cut for room');
  assert.equal(room[0], 'a.js', 'the oldest read goes first');
  const last = model.sent.at(-1).map(m => m.content).join('\n');
  assert.ok(last.includes(body('a.js')), 'the newest read (a.js again) stays whole');
  assert.ok(!last.includes(body('b.js')), 'an older one is cut');
  assert.match(last, /a\.js: \d+ chars read here, cut to make room/);
  assert.equal(r.ended, 'answer', 'reading a.js four times after its copies were cut is no repeat');
});

test('a run that fits cuts nothing', async () => {
  const filesOf = (name, args) => ({ reads: name === 'rd' ? args.path : null, writes: null });
  const events = [];
  const model = fakeClient([call('rd', { path: 'a.js' }), call('rd', { path: 'b.js' }), 'Done.'], { limit: 1000000, tokens: (msgs) => msgs.reduce((n, m) => n + String(m.content).length, 0) });
  await runAgent({ name: 'a', tools: ['rd'] }, 'go', { model, ...base, filesOf, execute: async () => JSON.stringify({ content: 'x'.repeat(5000) }), onEvent: (e) => events.push(e) });
  assert.equal(events.filter(e => e.type === 'shrunk').length, 0);
});

test('filesOfCall: source tools declare what they read and write, paths normalized', async () => {
  const { filesOfCall, loadPlugins } = await import('../src/tools/index.js');
  await loadPlugins();
  if (filesOfCall('source_edit', { path: 'x' }).writes !== 'x') return;   // source plugin not loaded here (no SOURCE_DIR)
  assert.deepEqual(filesOfCall('source_read', { action: 'read', path: './src/a.js' }), { reads: 'src/a.js', writes: null });
  assert.deepEqual(filesOfCall('source_read', { action: 'tree', path: 'src' }), { reads: null, writes: null });
  assert.deepEqual(filesOfCall('source_read', { path: 'src/a.js' }), { reads: 'src/a.js', writes: null }, 'no action with a path is a read');
  assert.deepEqual(filesOfCall('source_edit', { path: 'src/a.js' }), { reads: null, writes: 'src/a.js' });
  assert.deepEqual(filesOfCall('source_write', { path: 'src//b.js' }), { reads: null, writes: 'src/b.js' });
  assert.deepEqual(filesOfCall('nope', { path: 'x' }), { reads: null, writes: null });
});

test('unreadable calls get repair messages, then the agent must answer', async () => {
  const bad = '<tool_call>{not json</tool_call>';
  const model = fakeClient([bad, bad, bad, bad, 'Could not search.']);
  const r = await runAgent({ name: 'a', tools: ['t'] }, 'go', { model, ...base, execute: async () => '{}' });
  assert.equal(r.ended, 'repair-limit');
  assert.equal(r.text, 'Could not search.');
  assert.match(model.sent.at(-1).at(-1).content, /could not be read and never ran/);
});

test('context wind-down: past 80% the round is terminal and its tool calls do not run', async () => {
  const model = fakeClient([call('t', { a: 1 }), call('t', { a: 2 })], { limit: 1000, tokens: (m) => (m.length > 2 ? 900 : 100) });
  let ran = 0;
  const r = await runAgent({ name: 'a', tools: ['t'] }, 'go', { model, ...base, execute: async () => { ran++; return '{"big":"x"}'; } });
  assert.equal(r.ended, 'ctx-budget');
  assert.equal(ran, 1);
  assert.match(model.sent[1].at(-1).content, /CONTEXT LIMIT REACHED/);
  assert.ok(model.sent[1].at(-1).content.includes(CUT_SHORT_HONESTY), 'told to report only what it did');
  assert.match(CUT_SHORT_HONESTY, /never report an unchecked requirement or a test you did not run as passing/);
  assert.equal(r.error, 'The agent returned no answer.', 'a tool call as the last word is no answer');
});

test('the answer is capped at resultChars and says so', async () => {
  const model = fakeClient(['x'.repeat(2000)]);
  const r = await runAgent({ name: 'a', resultChars: 600 }, 't', { model, ...base });
  assert.equal(r.truncated, true);
  assert.match(r.text, /600 of 2000 characters kept, over its 600-character answer length/);
});

test('the cut lands at the last full line before the limit, not inside a line', () => {
  const lines = Array.from({ length: 40 }, (_, i) => `${i + 1}. headline number ${i + 1} with some words`);
  const { text, truncated } = finishAgentText(lines.join('\n'), 500);
  assert.equal(truncated, true);
  const kept = text.split('\n\n[…')[0];
  assert.ok(kept.length <= 500);
  assert.ok(lines.includes(kept.split('\n').at(-1)), 'the last kept line is whole');
  assert.match(text, /characters kept, over its 500-character answer length\]$/);
  // one long line: no line break to cut at → cut at the limit
  assert.equal(finishAgentText('y'.repeat(900), 500).text.startsWith('y'.repeat(500) + '\n\n[…'), true);
});

test('"Tell the agent its limits": on adds both limits, off adds nothing', () => {
  const describe = () => ({ lines: '- web_fetch: fetch a page', missing: [] });
  const on = buildAgentPrompt(normalizeAgent({ name: 'a', prompt: 'P', tools: ['web_fetch'], maxRounds: 4, resultChars: 8000, tellLimits: true }), { describe }).prompt;
  assert.match(on, /## Your limits\n- Your answer is cut at 8,000 characters\. Keep it under about 6,400\./);
  assert.match(on, /up to 4 tool-call rounds/);
  const noTools = buildAgentPrompt(normalizeAgent({ name: 'a', prompt: 'P', resultChars: 2000, tellLimits: true })).prompt;
  assert.match(noTools, /cut at 2,000 characters\. Keep it under about 1,600/);
  assert.doesNotMatch(noTools, /tool-call round/);
  const off = buildAgentPrompt(normalizeAgent({ name: 'a', prompt: 'P', tools: ['web_fetch'], tellLimits: false }), { describe }).prompt;
  assert.doesNotMatch(off, /Your limits/);
  assert.equal(limitsSection({ resultChars: 500, maxRounds: 1 }, { tools: true }).includes('up to 1 tool-call round;'), true);
});

test('a cut-off answer names the model\'s own limit', async () => {
  const model = fakeClient([{ content: 'partial', finish: 'length', completion: 100 }]);
  const r = await runAgent({ name: 'a' }, 't', { model, ...base });
  assert.match(r.text, /per-answer limit \(FAKE_MAX\)/);
});

test('when every listed tool is off, the agent runs once without tools', async () => {
  const model = fakeClient(['From memory: 42.']);
  const r = await runAgent({ name: 'a', tools: ['web_search'] }, 't', { model, log: noLog, describe: () => ({ lines: '', missing: ['web_search'] }) });
  assert.equal(r.ended, 'no-tools');
  assert.deepEqual(r.missing, ['web_search']);
  assert.match(model.sent[0][0].content, /no tools available right now/);
});

test('errors and Stop come back as results, never as throws', async () => {
  const boom = await runAgent({ name: 'a' }, 't', { model: fakeClient([new Error('llama-server is not reachable')]), ...base });
  assert.equal(boom.ended, 'error');
  assert.match(boom.error, /not reachable/);
  const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
  const stopped = await runAgent({ name: 'a' }, 't', { model: fakeClient([abort]), ...base });
  assert.equal(stopped.ended, 'aborted');
});

test('tool results: errors are flagged, page-only keys never reach the model', () => {
  assert.match(agentToolResultText('t', '{"error":"nope"}'), /TOOL ERROR — "t" FAILED: nope/);
  const txt = agentToolResultText('t', JSON.stringify({ a: 1, _diff: 'xxx', _images: [1, 2], _markdown: '| t |' }));
  assert.doesNotMatch(txt, /xxx/);
  assert.match(txt, /\| t \|/);
  assert.match(txt, /"imageCount":2/);
  assert.equal(finishAgentText('<think>hm</think> Hi <tool_call>{"name":"x","arguments":{}}</tool_call>', 100).text, 'Hi');
});

test('Think: every round asks the model for the agent\'s setting (off unless the agent says on)', async () => {
  const off = fakeClient(['done']);
  await runAgent({ name: 'a' }, 't', { model: off, ...base });
  const streamed = (c) => c.opts.filter(o => 'streamSlot' in o);
  assert.equal(streamed(off)[0].thinking, false);
  const on = fakeClient(['done']);
  await runAgent({ name: 'a', think: true }, 't', { model: on, ...base });
  assert.equal(streamed(on)[0].thinking, true);
});

test('an agent with no tools is told so in its prompt; one with tools is not', () => {
  const none = buildAgentPrompt(normalizeAgent({ name: 'a', prompt: 'Translate.' })).prompt;
  assert.ok(none.endsWith(NO_TOOLS_LINE));
  assert.match(none, /You have no tools: you cannot fetch pages, search or look anything up/);
  const withTools = buildAgentPrompt(normalizeAgent({ name: 'a', prompt: 'P', tools: ['web_fetch'] }), { describe }).prompt;
  assert.doesNotMatch(withTools, /You have no tools/);
});

test('Claude prompt-cache figures reach round_end and the route log', async () => {
  const model = fakeClient(['Done.']);
  const plain = model.stream;
  model.stream = async function* (m, o) {
    for await (const ch of plain.call(this, m, o)) {
      if (ch.usage) ch.usage = { prompt_tokens: 9000, completion_tokens: 10, cache: { read: 8000, written: 990 } };
      yield ch;
    }
  };
  const events = [];
  const logged = [];
  await runAgent({ name: 'a' }, 'Do it.', { model, describe, log: r => logged.push(r), onEvent: e => events.push(e), context: {} });
  const end = events.find(e => e.type === 'round_end');
  assert.equal(end.apiPromptTokens, 9000);
  assert.equal(end.cacheRead, 8000);
  assert.equal(end.cacheWritten, 990);
  assert.deepEqual(logged.at(-1).ctx.billed, { prompt: 9000, cache: { read: 8000, written: 990 } });
});

test('an answer that says nothing ("...") gets one nudge to do the task; a second one is no answer', async () => {
  const { saysNothing, EMPTY_ANSWER_NUDGE } = await import('../src/services/agentLoop.js');
  assert.deepEqual(['...', '…', ' - ', '', 'ok', '42'].map(saysNothing), [true, true, true, true, false, false]);

  let model = fakeClient(['...', 'Built mandelbrot.py and its tests; 3 pass.']);
  let r = await runAgent({ name: 'Coder Solo', prompt: 'Code.', tools: ['source_write'] }, 'Make a fractal.', { model, execute: async () => '{}', ...base });
  assert.equal(r.text, 'Built mandelbrot.py and its tests; 3 pass.');
  assert.equal(r.error, undefined);
  assert.equal(model.sent[1].at(-1).content, EMPTY_ANSWER_NUDGE, 'the nudge follows the empty answer');

  model = fakeClient(['...', '…']);
  r = await runAgent({ name: 'Coder Solo', prompt: 'Code.', tools: ['source_write'] }, 'Make a fractal.', { model, execute: async () => '{}', ...base });
  assert.equal(r.text, '');
  assert.equal(r.error, 'The agent returned no answer.');
  assert.equal(model.sent.length, 2, 'one nudge, then no forced round');

  model = fakeClient(['...']);
  r = await runAgent({ name: 'Tester', prompt: 'Check.', tools: ['source_write'] }, 'Check it.', { model, execute: async () => '{}', ...base, emptyAnswerOk: true });
  assert.deepEqual([r.text, r.error, model.sent.length], ['', undefined, 1], 'an After that may add nothing is left alone');
});

// ── STOP, the same for every agent (2026-12-13) ──

test('STOP attended: the questions go to ask(), the answers come back to the same agent, and it goes on', async () => {
  const { stopAnsweredNote } = await import('../src/services/agentLoop.js');
  const model = fakeClient(['STOP\n1. Which locale?', 'Spec written: R1 uses en-US.']);
  const asked = [];
  const events = [];
  const r = await runAgent({ name: 'Planner', prompt: 'Plan.', tools: ['source_write'], stopMode: 'attended' }, 'slugify', {
    model, execute: async () => '{}', ...base, ask: async (q) => { asked.push(q); return 'en-US'; }, onEvent: (e) => events.push(e),
  });
  assert.deepEqual(asked, ['1. Which locale?']);
  assert.equal(r.text, 'Spec written: R1 uses en-US.');
  assert.equal(r.ended, 'answer');
  assert.equal(r.error, undefined);
  const last = model.sent[1].at(-1).content;
  assert.ok(last.startsWith(stopAnsweredNote('en-US')), 'the answers, as a new message to the same agent');
  assert.equal(model.sent[1].at(-2).content, 'STOP\n1. Which locale?', 'its own STOP stays in its history');
  assert.deepEqual(events.filter(e => e.type === 'questions' || e.type === 'answers').map(e => [e.type, e.asked ?? e.answered]), [['questions', true], ['answers', true]]);
});

test('STOP skipped, unattended, or with no way to ask: the agent decides itself and goes on — never aborted', async () => {
  const { STOP_UNANSWERED } = await import('../src/services/agentLoop.js');
  const cases = [
    { stopMode: 'attended', ask: async () => null, asks: 1 },          // the user pressed Skip / it timed out
    { stopMode: 'attended', ask: async () => '   ', asks: 1 },         // an empty reply is no answer
    { stopMode: 'unattended', ask: async () => 'never', asks: 0 },     // Unattended: nobody is asked
    { stopMode: 'attended', ask: null, asks: 0 },                      // no dialog available
  ];
  for (const c of cases) {
    const model = fakeClient(['STOP\nWhich?', 'Done; assumed en-US.']);
    let n = 0;
    const ask = c.ask && (async (q) => { n++; return c.ask(q); });
    const r = await runAgent({ name: 'X', prompt: 'p', tools: ['source_write'], stopMode: c.stopMode }, 't', { model, execute: async () => '{}', ...base, ask });
    assert.equal(n, c.asks, JSON.stringify(c));
    assert.equal(r.text, 'Done; assumed en-US.');
    assert.ok(model.sent[1].at(-1).content.startsWith(STOP_UNANSWERED));
  }
});

test('STOP is capped per run, a STOP in the last round stands as the answer, and an empty STOP is not asked', async () => {
  const { MAX_STOP_ASKS } = await import('../src/services/agentLoop.js');
  let model = fakeClient(Array(MAX_STOP_ASKS + 1).fill('STOP\nAgain?'));
  let n = 0;
  let r = await runAgent({ name: 'X', prompt: 'p', tools: ['source_write'], stopMode: 'attended', maxRounds: 10 }, 't', { model, execute: async () => '{}', ...base, ask: async () => { n++; return 'a'; } });
  assert.equal(n, MAX_STOP_ASKS);
  assert.equal(r.text, 'STOP\nAgain?', 'past the cap the STOP is the answer');

  model = fakeClient(['STOP\nWhich?']);
  n = 0;
  r = await runAgent({ name: 'X', prompt: 'p', tools: ['source_write'], stopMode: 'attended', maxRounds: 1 }, 't', { model, execute: async () => '{}', ...base, ask: async () => { n++; return 'a'; } });
  assert.deepEqual([n, r.text], [0, 'STOP\nWhich?'], 'no round left to go on in');

  model = fakeClient(['STOP', 'ok']);
  n = 0;
  r = await runAgent({ name: 'X', prompt: 'p', tools: ['source_write'], stopMode: 'attended' }, 't', { model, execute: async () => '{}', ...base, ask: async () => { n++; return 'a'; } });
  assert.deepEqual([n, r.text], [0, 'ok'], 'no questions under it: told to decide');
});

test('STOP works the same for an agent with no tools', async () => {
  const model = fakeClient(['STOP\nWhich tone?', 'Formal it is: Dear Sir…']);
  const asked = [];
  const r = await runAgent({ name: 'Writer', prompt: 'Write.', tools: [], stopMode: 'attended' }, 'a letter', { model, ...base, ask: async (q) => { asked.push(q); return 'formal'; } });
  assert.deepEqual(asked, ['Which tone?']);
  assert.equal(r.text, 'Formal it is: Dear Sir…');
  assert.equal(r.ended, 'no-tools');
});

test('a turn stopped while the questions wait ends the run as stopped', async () => {
  const ctl = new AbortController();
  const model = fakeClient(['STOP\nWhich?', 'never sent']);
  const r = await runAgent({ name: 'X', prompt: 'p', tools: ['source_write'], stopMode: 'attended' }, 't', { model, execute: async () => '{}', ...base, signal: ctl.signal, ask: async () => { ctl.abort(); return null; } });
  assert.equal(r.ended, 'aborted');
  assert.equal(model.sent.length, 1);
});

// 2026-12-13 (abc run): two Coders ended on the repeat limit with fixes uncommitted, and the fixes
// were lost with their workspaces. A cut-short run with uncommitted writes gets commit-only rounds.
const gitFiles = (name, args) => ({ reads: null, writes: name === 'source_edit' ? args.path : null });
const gitExec = (log = []) => async (name, args) => {
  log.push([name, args]);
  if (name === 'source_git') return JSON.stringify({ command: `git ${args.command}`, exitCode: /fail/.test(args.command) ? 1 : 0, stdout: '', stderr: '' });
  return '{"ok":true}';
};
const GIT_TOOLS = ['source_edit', 'source_test', 'source_git'];
const edit = (n) => call('source_edit', { path: 'src/a.c', n });
const testCall = call('source_test', {});

test('repeat limit with uncommitted writes: commit-only rounds first, then the answer; the log names the repeated call', async () => {
  const logged = [];
  const model = fakeClient([
    edit(1), call('source_read', { path: 'x' }), call('source_read', { path: 'x' }), call('source_read', { path: 'x' }), call('source_read', { path: 'x' }),
    call('source_git', { command: 'add -A' }) + '\n' + edit(2),   // only the git call runs
    call('source_git', { command: "commit -m 'wip'" }),
    'Report.',
  ]);
  const ran = [];
  const r = await runAgent({ name: 'c', tools: [...GIT_TOOLS, 'source_read'] }, 'go',
    { model, ...base, log: (e) => logged.push(e), filesOf: gitFiles, execute: gitExec(ran) });
  assert.equal(r.ended, 'repeat-limit');
  assert.equal(r.text, 'Report.');
  assert.deepEqual(ran.filter(([n]) => n !== 'source_read').map(([n, a]) => a.command ?? a.n), [1, 'add -A', "commit -m 'wip'"]);
  assert.ok(model.sent[5].at(-1).content.includes(COMMIT_BEFORE_END));
  assert.match(model.sent[5].at(-1).content, /DISABLED/);
  assert.match(model.sent[7].at(-1).content, /Write your answer NOW/);
  assert.doesNotMatch(model.sent[7].at(-1).content, /Commit them now/, 'committed: no more commit rounds');
  for (const msgs of model.sent) msgs.forEach((m, i) => assert.ok(i === 0 || m.role !== msgs[i - 1].role || m.role === 'system', 'roles alternate'));
  const rep = logged.find(e => e.reason === 'repeat-limit');
  assert.equal(rep.state.repeated, 'source_read:{"path":"x"}');
  assert.ok(logged.some(e => e.reason === 'commit-before-end'));
});

test('out of rounds with uncommitted writes: a failed commit is retried at most MAX_COMMIT_ROUNDS times', async () => {
  const fail = call('source_git', { command: "commit -m 'fail'" });
  const model = fakeClient([edit(1), ...Array(MAX_COMMIT_ROUNDS + 2).fill(fail), 'Report.']);
  const ran = [];
  const r = await runAgent({ name: 'c', tools: GIT_TOOLS, maxRounds: 1 }, 'go', { model, ...base, filesOf: gitFiles, execute: gitExec(ran) });
  assert.equal(r.ended, 'rounds');
  assert.equal(ran.filter(([n]) => n === 'source_git').length, MAX_COMMIT_ROUNDS);
  assert.match(model.sent.at(-1).at(-1).content, /used all your tool rounds/);
});

test('no commit rounds when the work is committed, nothing was written, or the agent has no source_git', async () => {
  const commit = call('source_git', { command: "commit -m 'x'" });
  for (const [tools, replies] of [
    [GIT_TOOLS, [edit(1), commit, 'Report.']],          // committed before the end
    [GIT_TOOLS, [testCall, 'Report.']],                 // wrote nothing
    [['source_edit'], [edit(1), 'Report.']],            // cannot commit
  ]) {
    const model = fakeClient(replies);
    const r = await runAgent({ name: 'c', tools, maxRounds: replies.length - 1 }, 'go', { model, ...base, filesOf: gitFiles, execute: gitExec() });
    assert.equal(r.text, 'Report.');
    assert.ok(model.sent.every(msgs => !msgs.at(-1).content.includes(COMMIT_BEFORE_END)), tools.join());
  }
});

test('running the tests again after a write is no repeat; without a write it still is', async () => {
  let model = fakeClient([testCall, edit(1), testCall, edit(2), testCall, edit(3), testCall, 'Done.']);
  let r = await runAgent({ name: 'c', tools: GIT_TOOLS }, 'go', { model, ...base, filesOf: gitFiles, execute: gitExec() });
  assert.equal(r.ended, 'answer');
  assert.equal(r.toolUses.filter(u => u.name === 'source_test').length, 4);
  model = fakeClient([testCall, testCall, testCall, testCall, 'Stopped.']);
  r = await runAgent({ name: 'c', tools: GIT_TOOLS }, 'go', { model, ...base, filesOf: gitFiles, execute: gitExec() });
  assert.equal(r.ended, 'repeat-limit');
});

// 2026-12-15 (runb02): Lead tested after each Coder's part; the fifth identical source_test {}
// ended its run on the repeat limit with a part never started. A member's answer is a change.
test('a coordinator testing and reading again after each member\'s answer is no repeat; with nothing between, still is', async () => {
  const part = (n) => call('agent', { name: 'coder', task: `build part ${n}` });
  const member = part(0);
  const read = call('source_read', { path: 'src/a.c' });
  const exec = (ran = []) => async (name, args) => { ran.push(name); return name === 'agent' ? 'Part built and committed.' : name === 'source_test' ? { passed: true, exitCode: 0 } : { content: 'x' }; };
  const team = [{ id: 'coder', name: 'Coder', description: 'builds' }];
  const leadFiles = (name, args) => ({ reads: name === 'source_read' ? args.path : null, writes: null });
  let model = fakeClient([1, 2, 3, 4, 5].flatMap(n => [part(n), testCall, read]).concat('All parts built.'));
  let r = await runAgent({ name: 'Lead', tools: ['source_read', 'source_test'], team, maxRounds: 30 }, 'go', { model, ...base, filesOf: leadFiles, execute: exec() });
  assert.equal(r.ended, 'answer');
  assert.equal(r.toolUses.filter(u => u.name === 'source_test').length, 5);
  assert.equal(r.toolUses.filter(u => u.name === 'source_read').length, 5);
  model = fakeClient([member, testCall, testCall, testCall, testCall, 'Stopped.']);
  r = await runAgent({ name: 'Lead', tools: ['source_read', 'source_test'], team, maxRounds: 30 }, 'go', { model, ...base, filesOf: leadFiles, execute: exec() });
  assert.equal(r.ended, 'repeat-limit', 'four tests with nothing between are a loop');
  model = fakeClient([member, testCall, call('agent', { name: 'coder', task: 'x' }), testCall, testCall, testCall, testCall, 'Stopped.']);
  r = await runAgent({ name: 'Lead', tools: ['source_read', 'source_test'], team, maxRounds: 30 }, 'go', { model, ...base, filesOf: leadFiles, execute: async (n) => (n === 'agent' ? { error: 'No such member' } : { passed: true }) });
  assert.equal(r.ended, 'repeat-limit', 'a member call that failed changed nothing');
});

// 2026-12-13 (abc1): Planner on Claude hit max_tokens mid source_write and was told its syntax was wrong.
test('a tool call cut off by the per-answer limit: told it was too long, to write in parts; the stub, not the whole answer, stays', async () => {
  const { truncatedCallMessage } = await import('../src/services/toolFormat.js');
  const big = `<invoke name="source_write">\n<parameter name="path">plans/spec.md</parameter>\n<parameter name="content"># Spec\n${'x'.repeat(5000)}`;
  const model = fakeClient([{ content: big, finish: 'length', completion: 18192 }, call('source_write', { path: 'plans/spec.md', content: '# Spec' }), 'Done.']);
  const r = await runAgent({ name: 'Planner', tools: ['source_write', 'source_edit'] }, 'go', { model, ...base, execute: async () => '{"ok":true}' });
  assert.equal(r.ended, 'answer');
  const sent = model.sent[1];
  const told = sent.at(-1).content;
  assert.match(told, /cut off at the per-answer limit \(18,192 tokens\) in the middle of a tool call/);
  assert.match(told, /did not run: nothing was written/);
  assert.match(told, /source_write the first part, then add each next part with source_edit/);
  assert.doesNotMatch(told, /does not execute here|malformed/);
  const kept = sent.at(-2);
  assert.equal(kept.role, 'assistant');
  assert.ok(kept.content.length < 800, 'only the start of the cut-off call is kept');
  assert.match(kept.content, /this call did not run/);
  assert.match(truncatedCallMessage({ tools: ['web_fetch'] }), /Split the work into smaller calls/);
  assert.doesNotMatch(truncatedCallMessage({ tools: ['web_fetch'] }), /source_edit/);
});

test('a malformed call that was not cut off still gets the format repair', async () => {
  const model = fakeClient([{ content: '<tool_call>{"name": "t", "arguments": {', finish: 'stop' }, 'Done.']);
  await runAgent({ name: 'a', tools: ['t'] }, 'go', { model, ...base, execute: async () => '{"ok":true}' });
  assert.doesNotMatch(model.sent[1].at(-1).content, /per-answer limit/);
});
