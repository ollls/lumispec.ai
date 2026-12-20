import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseToolCalls, detectArgFixes, pythonLiteralsToJson } from '../src/tools/index.js';

// Shapes Qwen3.8 produced on 2026-10-29 (logs/routes_2026-10-29.jsonl): the opening quote of
// "arguments" dropped after a comma + newline, and the tool named under "function" instead of
// "name". Neither parsed, so the loop re-prompted the model 17 rounds in a row.

test('valid tool call parses unchanged', () => {
  const calls = parseToolCalls('<tool_call>\n{"name": "web_search", "arguments": {"query": "ok"}}\n</tool_call>');
  assert.deepEqual(calls, [{ name: 'web_search', arguments: { query: 'ok' } }]);
});

test('missing opening quote on the arguments key is repaired', () => {
  const calls = parseToolCalls('<tool_call>\n{"name": "web_search",\narguments": {"query": "site:reddit.com lumispec.ai"}}\n</tool_call>');
  assert.deepEqual(calls, [{ name: 'web_search', arguments: { query: 'site:reddit.com lumispec.ai' } }]);
});

test('"function" is accepted as the tool-name key', () => {
  const calls = parseToolCalls('<tool_call>\n{"function": "web_fetch",\narguments": {"url": "https://api.github.com/repos/ollls/lumispec.ai"}}\n</tool_call>');
  assert.deepEqual(calls, [{ name: 'web_fetch', arguments: { url: 'https://api.github.com/repos/ollls/lumispec.ai' } }]);
});

test('several malformed blocks in one response all parse', () => {
  const text = '<tool_call>\n{"name": "web_search",\narguments": {"query": "a"}}\n</tool_call>\n'
    + '<tool_call>\n{"function": "web_search",\narguments": {"query": "b"}\n}\n</tool_call>';
  assert.deepEqual(parseToolCalls(text).map(c => c.arguments.query), ['a', 'b']);
});

test('a string value containing a key-like fragment is not rewritten', () => {
  const code = 'd = {"x": 1}\nprint(d)';
  const calls = parseToolCalls(`<tool_call>\n${JSON.stringify({ name: 'run_python', arguments: { code } })}\n</tool_call>`);
  assert.deepEqual(calls, [{ name: 'run_python', arguments: { code } }]);
});

// Output monitoring (2026-11-15): the optional second argument collects every patch the parser
// needed, so the route log can count silent repairs. Passing it must not change what is parsed.

test('fixes: a valid call reports nothing, even when a tolerant replacement touches it', () => {
  const fixes = [];
  parseToolCalls('<tool_call>\n{"name": "web_search", "arguments": {"query": "True Detective"}}\n</tool_call>', fixes);
  assert.deepEqual(fixes, []);
});

test('fixes: key repair, python literals and equals syntax are named', () => {
  const keys = [];
  parseToolCalls('<tool_call>\n{"function": "web_fetch",\narguments": {"url": "https://example.com"}}\n</tool_call>', keys);
  assert.deepEqual(keys, ['key-normalized']);

  const literals = [];
  parseToolCalls('<tool_call>\n{"name": "source_read", "arguments": {"action": "tree", "force": True}}\n</tool_call>', literals);
  assert.deepEqual(literals, ['python-literals']);

  const equals = [];
  parseToolCalls('<tool_call>\n{"name"= "web_search", "arguments"= {"query": "a"}}\n</tool_call>', equals);
  assert.deepEqual(equals, ['equals-syntax']);
});

test('fixes: raw newline in a string, unreadable block, empty block', () => {
  const newline = [];
  const calls = parseToolCalls('<tool_call>\n{"name": "run_python", "arguments": {"code": "a = 1\nprint(a)"}}\n</tool_call>', newline);
  assert.equal(calls.length, 1);
  assert.deepEqual(newline, ['repair-newlines']);

  const dead = [];
  assert.deepEqual(parseToolCalls('<tool_call>\nnot a call at all\n</tool_call>', dead), []);
  assert.deepEqual(dead, ['unparseable-block']);

  const empty = [];
  parseToolCalls('<tool_call></tool_call>', empty);
  assert.deepEqual(empty, ['empty-block']);
});

test('fixes: untagged and <invoke> calls are named, one entry per call', () => {
  const bare = [];
  parseToolCalls('{"name": "web_search", "arguments": {"query": "a"}}', bare);
  assert.deepEqual(bare, ['bare-json']);

  const invoke = [];
  parseToolCalls('<invoke name="web_search"><parameter name="query">a</parameter></invoke>', invoke);
  assert.deepEqual(invoke, ['invoke-syntax']);
});

test('fixes: the collector does not change the parse', () => {
  const text = '<tool_call>\n{"function": "web_fetch",\narguments": {"url": "x"}}\n</tool_call>';
  assert.deepEqual(parseToolCalls(text, []), parseToolCalls(text));
});

test('detectArgFixes names the run_python auto-fixes and ignores other tools', () => {
  assert.deepEqual(detectArgFixes([{ name: 'run_python', arguments: { code: 'x = 1\nprint(x)' } }]), []);
  assert.deepEqual(detectArgFixes([{ name: 'run_python', arguments: { code: 'ok = true' } }]), ['python-booleans']);
  assert.deepEqual(detectArgFixes([{ name: 'run_python', arguments: { code: 'print("a\\\nb")' } }]), ['escaped-newlines']);
  assert.deepEqual(detectArgFixes([{ name: 'web_search', arguments: { query: 'null true' } }]), []);
});

// 2026-11-28: a source_run command with `python3 -c "… is not None …"` ran as `is not null`.
test('Python literals inside string values are left alone', () => {
  const command = 'python3 -c "import json; d = None; print(d is not None, True, False)"';
  const fixes = [];
  const calls = parseToolCalls(`<tool_call>\n${JSON.stringify({ name: 'source_run', arguments: { command } })}\n</tool_call>`, fixes);
  assert.deepEqual(calls, [{ name: 'source_run', arguments: { command } }]);
  assert.deepEqual(fixes, []);
});

test('a bare Python literal is fixed without touching the strings around it', () => {
  const fixes = [];
  const calls = parseToolCalls('<tool_call>\n{"name": "wiki_index", "arguments": {"path": "None of the above.md", "force": True, "note": None}}\n</tool_call>', fixes);
  assert.deepEqual(calls, [{ name: 'wiki_index', arguments: { path: 'None of the above.md', force: true, note: null } }]);
  assert.deepEqual(fixes, ['python-literals']);
});

test('a broken key quote and a bare literal in one block', () => {
  const calls = parseToolCalls('<tool_call>\n{"name": "source_run",\narguments": {"command": "echo None", "background": False}}\n</tool_call>');
  assert.deepEqual(calls, [{ name: 'source_run', arguments: { command: 'echo None', background: false } }]);
});

test('pythonLiteralsToJson: escapes, word boundaries', () => {
  assert.equal(pythonLiteralsToJson('{"a": "say \\"None\\" True", "b": None, "c": [True, False]}'), '{"a": "say \\"None\\" True", "b": null, "c": [true, false]}');
  assert.equal(pythonLiteralsToJson('{"a": NoneType, "b": isTrue}'), '{"a": NoneType, "b": isTrue}');
});


// 2026-12-19/20, Muse Glimmer 1.5 (channel-framed template, calls as <atem:invoke>): 42 rounds of
// agent runs lost their call as an unreadable block, mixing this prompt's JSON with the template's
// own <atem:parameter> tags or wrapping it in a "tool_call" call. Shapes below are from those logs.

test('a call wrapped in a "tool_call" call is unwrapped', () => {
  const fixes = [];
  const calls = parseToolCalls('<tool_call>{"name":"tool_call","arguments":{"name":"agent","arguments":{"name":"Coder Solo","task":"build"}}}</tool_call>', fixes);
  assert.deepEqual(calls, [{ name: 'agent', arguments: { name: 'Coder Solo', task: 'build' } }]);
  assert.deepEqual(fixes, ['wrapped-call']);
});

test('arguments nested one level too deep are unwrapped (source_read answered with the tree)', () => {
  const fixes = [];
  const calls = parseToolCalls('<tool_call>{"name":"source_read","arguments":{"arguments":{"path":"plans/nc.md","offset":94}}}</tool_call>', fixes);
  assert.deepEqual(calls, [{ name: 'source_read', arguments: { path: 'plans/nc.md', offset: 94 } }]);
  assert.deepEqual(fixes, ['nested-arguments']);
  const restated = parseToolCalls('<tool_call>{"name":"source_read","arguments":{"name":"source_read","arguments":{"path":"a"}}}</tool_call>');
  assert.deepEqual(restated, [{ name: 'source_read', arguments: { path: 'a' } }]);
});

test('an agent call naming its agent is not mistaken for a wrapper', () => {
  const fixes = [];
  const calls = parseToolCalls('<tool_call>{"name":"agent","arguments":{"name":"Coder Solo","task":"x"}}</tool_call>', fixes);
  assert.deepEqual(calls, [{ name: 'agent', arguments: { name: 'Coder Solo', task: 'x' } }]);
  assert.deepEqual(fixes, []);
});

test('an argument object that only looks nested but has other keys is left alone', () => {
  const calls = parseToolCalls('<tool_call>{"name":"x_tool","arguments":{"arguments":{"a":1},"b":2}}</tool_call>');
  assert.deepEqual(calls, [{ name: 'x_tool', arguments: { arguments: { a: 1 }, b: 2 } }]);
});

test('bare JSON calls are unwrapped the same way', () => {
  const calls = parseToolCalls('Reading. {"name":"source_read","arguments":{"arguments":{"path":"a"}}}');
  assert.deepEqual(calls, [{ name: 'source_read', arguments: { path: 'a' } }]);
});

// content cut in the middle; the envelope and both ends are as logged
test('salvage: the nc002 source_write of nc.c — tool_call envelope, atem fragment, valid JSON arguments', () => {
  const fixes = [];
  const content = "Empty repo, TCC 0.9.27 present — writing the single-file browser with testable core logic first.\n\n<tool_call>\n{\"name\": \"tool_call\", \"arguments\": <atem:parameter name=\"name\":\"source_write\",\"arguments\">{\"path\":\"nc.c\",\"content\":\"/* nc.c - two-panel directory browser (Norton Commander spirit).\\n * Build: tcc -o nc nc.c\\n * Keys only: Up/Down, Enter, Tab, q, F4 (view), F5 (copy), F8 (delete), Ctrl-C.\\n * Pure logic (sorting, colours, copy/delete, key decode, viewer dispatch)\\n * is separated from the terminal loop so tests can exercise it without a tty.\\n/* … cut for the test … */\\n            case K_F5: do_copy(p, other->path); panel_load(other, other->path); break;\\n            case K_F8:\\n                if(p->count && strcmp(p->items[p->sel].name,\\\"..\\\")==0){}\\n                else if(p->count && show_confirm_delete(p->items[p->sel].name)){ if(do_delete(p)==0) panel_load(p,p->path); }\\n                break;\\n            default: break;\\n        }\\n    }\\n    restore_terminal(); return 0;\\n}\\n#endif\\n\"}}\n</tool_call>";
  const calls = parseToolCalls(content, fixes);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'source_write');
  assert.equal(calls[0].arguments.path, 'nc.c');
  assert.match(calls[0].arguments.content, /^\/\* nc\.c - two-panel directory browser/);
  assert.match(calls[0].arguments.content, /#endif\n$/);
  assert.deepEqual(fixes, ['salvaged-call']);
});

test('salvage: JSON name with <atem:parameter> arguments, one value per parameter', () => {
  const calls = parseToolCalls('<tool_call>\n{"name": "source_git", "arguments": <atem:parameter name="command">add test_nc.py</atem:parameter>\n</atem:invoke>\n</tool_call>');
  assert.deepEqual(calls, [{ name: 'source_git', arguments: { command: 'add test_nc.py' } }]);
});

test('salvage: an "arguments" parameter holding the JSON object', () => {
  const calls = parseToolCalls('<tool_call>{"name": "source_read", "arguments": <atem:parameter name="arguments">{"path": "main.c"}</atem:parameter></atem:invoke></tool_call>');
  assert.deepEqual(calls, [{ name: 'source_read', arguments: { path: 'main.c' } }]);
});

test('salvage: the tool named in a parameter, or in a <name> element', () => {
  const tagged = parseToolCalls('<tool_call>\n<atem:parameter name="name">source_git</atem:parameter>\n<atem:parameter name="command">status</atem:parameter>\n</tool_call>');
  assert.deepEqual(tagged, [{ name: 'source_git', arguments: { command: 'status' } }]);
  const element = parseToolCalls('<tool_call>\n<name>source_edit</name>\n<arguments>{"path":"a.js","old_string":"x","new_string":"y"}</arguments>\n</tool_call>');
  assert.deepEqual(element, [{ name: 'source_edit', arguments: { path: 'a.js', old_string: 'x', new_string: 'y' } }]);
});

test('salvage: a block that names no tool is still dropped', () => {
  const fixes = [];
  const calls = parseToolCalls('<tool_call>\n<atem:parameter name="arguments">{"path": "plans/nc.md"}</atem:parameter>\n</atem:invoke>\n</tool_call>', fixes);
  assert.deepEqual(calls, []);
  assert.deepEqual(fixes, ['unparseable-block']);
});


// 2026-12-20, nc003 Coder Solo: a source_write opened with <tool_call>, its arguments object never
// closed, and the block ended with </parameter></invoke> instead of </tool_call>. No block matched; lost.
test('a last <tool_call> block that is never closed is read to the end of the text', () => {
  const fixes = [];
  const text = 'Writing the harness.\n\n<tool_call>\n{"name": "source_write", "arguments": {"path": "test_nc.py", "content": "import os\\nprint(\\"ok\\")\\n"}\n</parameter>\n</invoke>';
  const calls = parseToolCalls(text, fixes);
  assert.deepEqual(calls, [{ name: 'source_write', arguments: { content: 'import os\nprint("ok")\n', path: 'test_nc.py' } }]);
  assert.ok(!fixes.includes('unparseable-block'));
  const closed = parseToolCalls('<tool_call>{"name":"a","arguments":{}}</tool_call> then <tool_call>{"name":"b","arguments":{"x":1}}');
  assert.deepEqual(closed.map(c => c.name), ['a', 'b']);
});
