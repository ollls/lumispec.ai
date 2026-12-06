import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseToolCalls } from '../src/tools/index.js';

// Qwen4-35B-A3B on llama-server (2026-12-06, logs/routes_2026-12-06.jsonl) wrote its chat template's
// native call syntax inside <tool_call> tags. Every block was dropped as unparseable and the World
// NEWS template run ended at the repair limit with no fetch made.

const QWEN4_ROUND = `I'll fetch each named source's homepage — 4 in parallel per round.<tool_call>
<function=web_fetch>
<parameter=url>
https://www.cnn.com
</parameter>
<parameter=view>
article
</parameter>
</function>
</tool_call><tool_call>
<function=web_fetch>
<parameter=url>
https://www.bbc.com/news
</parameter>
<parameter=view>
article
</parameter>
</function>
</tool_call>`;

test('the Qwen4 round from the route log parses, and is noted as function-syntax', () => {
  const fixes = [];
  assert.deepEqual(parseToolCalls(QWEN4_ROUND, fixes), [
    { name: 'web_fetch', arguments: { url: 'https://www.cnn.com', view: 'article' } },
    { name: 'web_fetch', arguments: { url: 'https://www.bbc.com/news', view: 'article' } },
  ]);
  assert.deepEqual(fixes, ['function-syntax', 'function-syntax']);
});

test('code keeps its indentation, inner newlines and `"key" =` assignments', () => {
  const code = 'd = {}\nd["k"] = 1\nfor i in range(2):\n    print(i, None)';
  const text = `<tool_call>\n<function=run_python>\n<parameter=code>\n${code}\n</parameter>\n</function>\n</tool_call>`;
  assert.deepEqual(parseToolCalls(text), [{ name: 'run_python', arguments: { code } }]);
});

test('without <tool_call> tags, and with missing closing tags', () => {
  assert.deepEqual(parseToolCalls('<function=web_search>\n<parameter=query>\nnews today\n</parameter>\n</function>'),
    [{ name: 'web_search', arguments: { query: 'news today' } }]);
  assert.deepEqual(parseToolCalls('<tool_call>\n<function=web_fetch>\n<parameter=url>\nhttps://a.example\n<parameter=view>\ntext\n</tool_call>'),
    [{ name: 'web_fetch', arguments: { url: 'https://a.example', view: 'text' } }]);
  assert.deepEqual(parseToolCalls('<tool_call>\n<function=web_search>\n<parameter=query>\ncut off'),
    [{ name: 'web_search', arguments: { query: 'cut off' } }]);
});

test('declared types are coerced; JSON values parse', () => {
  const text = '<tool_call><function=no_such_tool><parameter=opts>{"a": 1}</parameter><parameter=s>hello</parameter></function></tool_call>';
  assert.deepEqual(parseToolCalls(text), [{ name: 'no_such_tool', arguments: { opts: { a: 1 }, s: 'hello' } }]);
});

test('a call with no parameters, and mixed with JSON calls in one round', () => {
  const text = '<tool_call>\n{"name": "web_search", "arguments": {"query": "a"}}\n</tool_call>\n'
    + '<tool_call>\n<function=current_datetime>\n</function>\n</tool_call>';
  const fixes = [];
  assert.deepEqual(parseToolCalls(text, fixes), [
    { name: 'web_search', arguments: { query: 'a' } },
    { name: 'current_datetime', arguments: {} },
  ]);
  assert.deepEqual(fixes, ['function-syntax']);
});

test('a <function=…> mentioned in a sentence is not a call', () => {
  assert.deepEqual(parseToolCalls('Every call is one <function=NAME> block wrapped in <tool_call></tool_call> tags.'), []);
  assert.deepEqual(parseToolCalls('I would call <function=web_search> with a query.'), []);
});
