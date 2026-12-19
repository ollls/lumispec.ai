import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import config from '../src/config.js';
import {
  formatFromTemplate, forcedFormat, repairMessage, toolReminder, formatExample, toolProtocolSection,
  agentToolProtocolSection, exampleCalls,
  stripToolCallBlocks, looksLikeToolCall,
} from '../src/services/toolFormat.js';
import { noteProps, refreshToolFormat, toolFormat, toolFormatInfo, _resetToolFormatForTests } from './helpers/selectedModel.js';
import { parseToolCalls, getSystemPrompt } from '../src/tools/index.js';
import { useTestModels, selectModel, resetModels } from './helpers/models.js';

// The tool-call syntax the prompt asks for follows the loaded model's chat template
// (2026-12-06: Qwen4 wrote <function=…> calls against a JSON-only prompt and nothing ran).

const QWEN4 = readFileSync(new URL('./fixtures/chat-templates/qwen4-35b-a3b.jinja', import.meta.url), 'utf8');
const HERMES = readFileSync(new URL('./fixtures/chat-templates/hermes-json-excerpt.jinja', import.meta.url), 'utf8');

const saved = { fmt: config.toolCallFormat };
beforeEach(() => {
  useTestModels({ active: 'llama' });
  _resetToolFormatForTests();
  config.toolCallFormat = 'auto';
});
after(() => {
  resetModels();
  config.toolCallFormat = saved.fmt;
  _resetToolFormatForTests();
});

const propsFetch = (props, calls = []) => async (url) => { calls.push(url); return { json: async () => props }; };

test('detection: Qwen4 template → xml, Hermes / Qwen3 JSON template → json, nothing → json', () => {
  assert.equal(formatFromTemplate(QWEN4), 'xml');
  assert.equal(formatFromTemplate(HERMES), 'json');
  assert.equal(formatFromTemplate(''), 'json');
  assert.equal(formatFromTemplate(null), 'json');
});

test('json until a template is read; /props decides afterwards', async () => {
  assert.equal(toolFormat(), 'json');
  assert.match(toolFormatInfo().source, /not read/);
  assert.equal(await refreshToolFormat({ fetchImpl: propsFetch({ chat_template: QWEN4 }) }), 'xml');
  assert.deepEqual(toolFormatInfo(), { format: 'xml', source: 'chat template' });
});

test('read at most once a minute; force reads again; a model swap is followed', async () => {
  const calls = [];
  await refreshToolFormat({ now: 1_000, fetchImpl: propsFetch({ chat_template: QWEN4 }, calls) });
  assert.equal(await refreshToolFormat({ now: 30_000, fetchImpl: propsFetch({ chat_template: HERMES }, calls) }), 'xml');
  assert.equal(calls.length, 1);
  assert.equal(await refreshToolFormat({ now: 62_000, fetchImpl: propsFetch({ chat_template: HERMES }, calls) }), 'json');
  assert.equal(await refreshToolFormat({ now: 63_000, force: true, fetchImpl: propsFetch({ chat_template: QWEN4 }, calls) }), 'xml');
  assert.equal(calls.length, 3);
});

test('an unreachable server or an answer without a template keeps the last reading', async () => {
  noteProps({ chat_template: QWEN4 }, 0);
  assert.equal(await refreshToolFormat({ now: 120_000, fetchImpl: async () => { throw new Error('ECONNREFUSED'); } }), 'xml');
  noteProps({ model_path: 'x.gguf' });
  assert.equal(toolFormat(), 'xml');
});

test('TOOL_CALL_FORMAT is a last resort: used only while no template was read; the Claude backend is always json', async () => {
  _resetToolFormatForTests();
  config.toolCallFormat = 'json';
  assert.equal(toolFormat(), 'json');
  assert.match(toolFormatInfo().source, /TOOL_CALL_FORMAT.*not read/);
  config.toolCallFormat = 'XML';
  assert.equal(toolFormat(), 'xml');
  noteProps({ chat_template: '{{ messages }}' });
  assert.equal(toolFormat(), 'json', 'a template read wins over the setting');
  assert.equal(toolFormatInfo().source, 'chat template');
  config.toolCallFormat = 'json';
  noteProps({ chat_template: QWEN4 });
  assert.equal(toolFormat(), 'xml', 'the template wins the other way too');
  _resetToolFormatForTests();
  config.toolCallFormat = 'nonsense';
  assert.equal(forcedFormat(), null);
  config.toolCallFormat = 'auto';
  noteProps({ chat_template: QWEN4 });
  selectModel('claude');
  const calls = [];
  assert.equal(await refreshToolFormat({ fetchImpl: propsFetch({ chat_template: QWEN4 }, calls) }), 'json');
  assert.equal(calls.length, 0);
});

test('every <tool_call> example in the xml prompt section parses into the call it shows', () => {
  const section = toolProtocolSection('xml');
  assert.doesNotMatch(section, /\{"name"/);
  assert.deepEqual(parseToolCalls(section, null, 'xml'), [
    { name: 'run_python', arguments: { code: 'for i in range(3):\n    print("hello", i)' } },
    { name: 'web_search', arguments: { query: 'latest news on AAPL' } },
    { name: 'current_datetime', arguments: {} },
  ]);
  assert.deepEqual(parseToolCalls(formatExample('xml')), [{ name: 'tool_name', arguments: { param_name: 'value' } }]);
});

test('system prompt: json is the default and unchanged; xml carries no JSON call example', () => {
  const json = getSystemPrompt();
  assert.equal(getSystemPrompt({ toolFormat: 'json' }), json);
  assert.match(json, /## Tool Call Format \(MANDATORY — bare JSON without tags is SILENTLY DROPPED\)/);
  assert.match(json, /Bare JSON is silently ignored — the tool will NOT run\.$/);
  const xml = getSystemPrompt({ toolFormat: 'xml' });
  assert.doesNotMatch(xml, /\{"name": "/);
  assert.match(xml, /<function=run_python>/);
  assert.match(xml, /MUST be a <function=…> block inside <tool_call><\/tool_call> tags\.$/);
  // Everything before the protocol section is the same text, so only that part differs.
  const head = json.slice(0, json.indexOf('## Tool Call Format'));
  assert.ok(xml.startsWith(head));
});

test('parser: in xml mode <function=> needs no fix and JSON is noted as json-syntax; both run', () => {
  const xmlCall = '<tool_call>\n<function=web_search>\n<parameter=query>\na\n</parameter>\n</function>\n</tool_call>';
  const jsonCall = '<tool_call>\n{"name": "web_search", "arguments": {"query": "b"}}\n</tool_call>';
  let fixes = [];
  assert.equal(parseToolCalls(xmlCall + jsonCall, fixes, 'xml').length, 2);
  assert.deepEqual(fixes, ['json-syntax']);
  fixes = [];
  assert.equal(parseToolCalls(xmlCall + jsonCall, fixes, 'json').length, 2);
  assert.deepEqual(fixes, ['function-syntax']);
});

test('repair messages show the format that was asked for', () => {
  assert.match(repairMessage('json', 'malformed-tag', '<tool_call>{"name": "x",'), /valid JSON:\n<tool_call>\n\{"name"/);
  assert.match(repairMessage('json', 'malformed-tag', '<tool_call><function=x>'), /used <function=…>\/<parameter=…> syntax/);
  assert.match(repairMessage('json', 'malformed-tag', '<invoke name="x">'), /<invoke>\/<parameter> syntax/);
  const xml = repairMessage('xml', 'malformed-tag', '<tool_call><function=x><parameter=a>');
  assert.match(xml, /<\/parameter>, then <\/function> and <\/tool_call>/);
  assert.doesNotMatch(xml, /JSON/);
  assert.match(repairMessage('xml', 'bare-json', '{"name": "x"}'), /not wrapped in <tool_call><\/tool_call> tags[\s\S]*<function=tool_name>/);
  // The json texts are the ones the loops sent before, word for word.
  assert.equal(repairMessage('json', 'bare-json'), 'Your tool call was not wrapped in <tool_call></tool_call> tags. Please retry with valid format:\n<tool_call>\n{"name": "tool_name", "arguments": {...}}\n</tool_call>');
  assert.equal(toolReminder('json'), 'REMINDER: tool calls MUST use <tool_call></tool_call> tags.');
  assert.match(toolReminder('xml'), /<function=…>/);
});

test('stripping and recognising calls covers bare <function=> blocks', () => {
  assert.equal(stripToolCallBlocks('Answer.<function=web_search>\n<parameter=query>\nq\n</parameter>\n</function>').trim(), 'Answer.');
  assert.equal(stripToolCallBlocks('A<tool_call>\n{"name": "x"}\n</tool_call>B'), 'AB');
  assert.ok(looksLikeToolCall('text <function=web_fetch>'));
  assert.ok(!looksLikeToolCall('a function = 3'));
});

test('an agent\'s tool-call examples call only its own tools, and every one parses into the call it shows', () => {
  const tools = [{ name: 'web_fetch', parameters: { url: 'string', view: 'string' } }, { name: 'current_datetime', parameters: {} }];
  for (const fmt of ['json', 'xml']) {
    const section = agentToolProtocolSection(fmt, tools);
    assert.doesNotMatch(section, /run_python|web_search/, fmt);
    const calls = parseToolCalls(section, null, fmt);
    assert.ok(calls.length >= 3, fmt);
    for (const c of calls) assert.ok(['web_fetch', 'current_datetime'].includes(c.name), `${fmt}: ${c.name}`);
    assert.deepEqual(calls.find(c => c.name === 'web_fetch').arguments, { url: 'https://example.com/' });
  }
  // the same text as the chat's section apart from the examples
  assert.equal(agentToolProtocolSection('json', tools).split('\n')[0], toolProtocolSection('json').split('\n')[0]);
  assert.equal(agentToolProtocolSection('json', []), toolProtocolSection('json'), 'no tools → the chat\'s section');
});

test('exampleCalls: a tool with a parameter we can fill comes first; one tool fills both parallel calls', () => {
  const ex = exampleCalls([{ name: 'mail', parameters: { action: 'string' } }, { name: 'web_search', parameters: { query: 'string' } }]);
  assert.deepEqual(ex.single, { name: 'web_search', args: { query: 'latest news on AAPL' } });
  assert.deepEqual(ex.pair.map(c => c.name), ['web_search', 'mail']);
  const one = exampleCalls([{ name: 'run_python', parameters: { code: 'string' } }]);
  assert.deepEqual(one.pair.map(c => c.args.code), ["print(2 + 2)", "print('hello')"]);
  assert.equal(exampleCalls([]), null);
});
