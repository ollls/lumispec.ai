import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { templateUsesChannels, recipientOf, toolMessageToCall, ChannelSplitter, splitChannels } from '../src/services/models/channels.js';
import { LlamaClient, splitChannelChunks, channelRoundHasCall, channelRequestFields, forcedChannels, forcedFormat, formatFromTemplate } from '../src/services/models/llama.js';
import { parseToolCalls } from '../src/tools/index.js';
import config from '../src/config.js';

const TEMPLATE = readFileSync(new URL('./fixtures/channels/glimmer-template.jinja', import.meta.url), 'utf8');

// Answers Muse-Glimmer-1.5 gave on 2026-12-19 (llama-server, reasoning_format "none").
const BARE_ARGS = ' to=self<|message|>What is in /etc/hostname? Need read file.<|eom|><|start|>assistant to=commentary<|message|>I\'ll check /etc/hostname to see its contents.<|eom|><|start|>assistant to=read_file<|message|>{"path": "/etc/hostname"}<|eot|>';
const WHOLE_CALL = ' to=self<|message|>We have tools. We must output tool call exactly format:\n\n<tool_call>\n{"name": "TOOL", "arguments": {...}}\n</tool_call>\n\nDo that.\n\n<|eom|><|start|>assistant to=commentary<|message|>Reading /etc/hostname to check its contents.<|eom|><|start|>assistant to=read_file<|message|><tool_call>\n{"name": "read_file", "arguments": {"path": "/etc/hostname"}}\n</tool_call><|eot|>';
const NAMED_JSON = ' to=self<|message|>Call it.<|eom|><|start|>assistant to=read_file<|message|>{"name": "read_file", "arguments": {"path": "/etc/hostname"}}<|eot|>';

test('detection: the Glimmer template is channel-framed and still reads as json; others are not', () => {
  assert.equal(templateUsesChannels(TEMPLATE), true);
  assert.equal(formatFromTemplate(TEMPLATE), 'json');
  assert.equal(templateUsesChannels('{% for m in messages %}<|im_start|>{{ m.role }}{% endfor %}'), false);
  assert.equal(templateUsesChannels('<tool_call><function=x><parameter=y>'), false);
  assert.equal(templateUsesChannels(null), false);
});

test('recipientOf', () => {
  assert.equal(recipientOf(' to=self'), 'self');
  assert.equal(recipientOf('assistant to=commentary'), 'commentary');
  assert.equal(recipientOf('assistant to=functions.read_file'), 'read_file');
  assert.equal(recipientOf('assistant'), 'user');
});

test('a real answer: reasoning apart, commentary shown, the tool message becomes a call the parser reads', () => {
  for (const raw of [BARE_ARGS, WHOLE_CALL, NAMED_JSON]) {
    const { reasoning, content } = splitChannels(raw);
    assert.ok(reasoning.length > 0);
    assert.doesNotMatch(content, /<\|/, 'no markers reach the page');
    assert.deepEqual(parseToolCalls(content), [{ name: 'read_file', arguments: { path: '/etc/hostname' } }]);
  }
  const { content, reasoning } = splitChannels(BARE_ARGS);
  assert.equal(content, 'I\'ll check /etc/hostname to see its contents.\n\n<tool_call>\n{"name":"read_file","arguments":{"path":"/etc/hostname"}}\n</tool_call>');
  assert.equal(reasoning, 'What is in /etc/hostname? Need read file.');
});

test('the example call the model repeats in its reasoning is not run', () => {
  const { content, reasoning } = splitChannels(WHOLE_CALL);
  assert.match(reasoning, /"name": "TOOL"/);
  assert.equal(parseToolCalls(content).length, 1);
});

test('a final answer to the user; several reasoning messages join as paragraphs', () => {
  const raw = ' to=self<|message|>Think.<|eom|><|start|>assistant to=self<|message|>More.<|eom|><|start|>assistant to=user<|message|>Hello, how are you today?<|eot|>';
  assert.deepEqual(splitChannels(raw), { reasoning: 'Think.\n\nMore.', content: 'Hello, how are you today?' });
});

test('toolMessageToCall: atem syntax becomes <invoke> (typed by the parser), the rest <tool_call> JSON', () => {
  const atem = '<atem:function_calls>\n<atem:invoke name="read_file">\n<atem:parameter name="path">/etc/hostname</atem:parameter>\n</atem:invoke>\n</atem:function_calls>';
  assert.equal(toolMessageToCall('read_file', atem), '<invoke name="read_file">\n<parameter name="path">/etc/hostname</parameter>\n</invoke>');
  assert.deepEqual(parseToolCalls(toolMessageToCall('read_file', atem)), [{ name: 'read_file', arguments: { path: '/etc/hostname' } }]);
  assert.deepEqual(parseToolCalls(toolMessageToCall('list_files', '')), [{ name: 'list_files', arguments: {} }]);
  // Raw newlines inside a string: not JSON as written, the parser's repairs read it.
  const calls = parseToolCalls(toolMessageToCall('run_python', '{"code": "print(1)\nprint(2)"}'));
  assert.deepEqual(calls, [{ name: 'run_python', arguments: { code: 'print(1)\nprint(2)' } }]);
});

test('streaming: markers split across chunks, held until whole; same result as all at once', () => {
  for (const size of [1, 2, 3, 5, 7, 13]) {
    const s = new ChannelSplitter();
    let reasoning = '', content = '';
    for (let i = 0; i < BARE_ARGS.length; i += size) {
      const o = s.feed(BARE_ARGS.slice(i, i + size));
      reasoning += o.reasoning; content += o.content;
    }
    const o = s.end();
    reasoning += o.reasoning; content += o.content;
    assert.deepEqual({ reasoning, content }, splitChannels(BARE_ARGS), `chunk size ${size}`);
  }
});

test('cut off: an open tool message still becomes a call; text with no header is shown', () => {
  const cut = ' to=read_file<|message|>{"path": "/x"}';
  assert.deepEqual(parseToolCalls(splitChannels(cut).content), [{ name: 'read_file', arguments: { path: '/x' } }]);
  assert.equal(splitChannels('Just text, no header at all.').content, 'Just text, no header at all.');
  assert.equal(splitChannels('x'.repeat(400)).content, 'x'.repeat(400));
});

test('a literal "<" in visible text is kept', () => {
  assert.equal(splitChannels(' to=user<|message|>a < b and c <d>e<|eot|>').content, 'a < b and c <d>e');
});

async function* sse(pieces) {
  for (const p of pieces) yield { choices: [{ index: 0, delta: { content: p } }] };
  yield { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], timings: { prompt_n: 5, predicted_n: 9 } };
}

test('splitChannelChunks: normalized deltas, flushed before finish_reason, timings kept', async () => {
  const pieces = BARE_ARGS.match(/<\|\w+\|>|[^<]+|</g);
  const out = [];
  for await (const c of splitChannelChunks(sse(pieces))) out.push(c);
  const content = out.map(c => c.choices[0].delta.content || '').join('');
  const reasoning = out.map(c => c.choices[0].delta.reasoning_content || '').join('');
  assert.deepEqual({ content, reasoning }, splitChannels(BARE_ARGS));
  assert.equal(out.at(-1).choices[0].finish_reason, 'stop');
  assert.deepEqual(out.at(-1).timings, { prompt_n: 5, predicted_n: 9 });
  const withCall = out.filter(c => (c.choices[0].delta.content || '').includes('"path"'));
  assert.equal(withCall.length, 1, 'the tool message is held and passed on whole, when it ends');
});

test('splitChannelChunks onEnd: raw text, split text, finish and token count, once — also when the reader stops early (runb04 log)', async () => {
  const pieces = BARE_ARGS.match(/<\|\w+\|>|[^<]+|</g);
  const ends = [];
  for await (const _ of splitChannelChunks(sse(pieces), { onEnd: (s) => ends.push(s) })) { /* read all */ }
  assert.equal(ends.length, 1);
  assert.equal(ends[0].raw, BARE_ARGS);
  assert.deepEqual({ content: ends[0].content, reasoning: ends[0].reasoning }, splitChannels(BARE_ARGS));
  assert.deepEqual([ends[0].finish, ends[0].tokens], ['stop', 9]);
  assert.equal(channelRoundHasCall(ends[0].content), true);
  assert.equal(channelRoundHasCall('Building it now — starting with the UI.'), false);
  const early = [];
  for await (const c of splitChannelChunks(sse(pieces), { onEnd: (s) => early.push(s) })) { if (c.choices[0].finish_reason) break; }
  assert.equal(early.length, 1, 'logged when the reader breaks at the end');
});

test('request fields: reasoning_format none, no date line, Think off = lowest effort', () => {
  assert.deepEqual(channelRequestFields(undefined), { reasoning_format: 'none', chat_template_kwargs: { current_date: '' } });
  assert.deepEqual(channelRequestFields(true), { reasoning_format: 'none', chat_template_kwargs: { current_date: '' } });
  assert.deepEqual(channelRequestFields(false), { reasoning_format: 'none', chat_template_kwargs: { current_date: '', reasoning_effort: 'low' } });
});

test('LlamaClient: template read → channel request and split stream; other templates unchanged', async () => {
  const saved = globalThis.fetch, savedFormat = config.toolCallFormat;
  config.toolCallFormat = 'auto';
  const bodies = [];
  const stream = BARE_ARGS.match(/<\|\w+\|>|[^<]+|</g).map(p => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: p } }] })}\n\n`).join('') + 'data: [DONE]\n\n';
  globalThis.fetch = async (_url, init) => { bodies.push(JSON.parse(init.body)); return new Response(stream, { status: 200 }); };
  try {
    const c = new LlamaClient({ url: 'http://glimmer.test' });
    c.noteProps({ chat_template: TEMPLATE });
    assert.equal(c.usesChannels(), true);
    assert.equal(c.toolFormat(), 'json', 'the prompt is the json one');
    assert.deepEqual(c.toolFormatInfo(), { format: 'json', source: 'chat template', framing: 'channels' });
    assert.equal(c.canThink(), true);
    let content = '', reasoning = '';
    for await (const ch of c.stream([{ role: 'user', content: 'x' }], { thinking: false })) {
      content += ch.choices?.[0]?.delta?.content || '';
      reasoning += ch.choices?.[0]?.delta?.reasoning_content || '';
    }
    assert.deepEqual({ content, reasoning }, splitChannels(BARE_ARGS));
    assert.equal(bodies.at(-1).reasoning_format, 'none');
    assert.deepEqual(bodies.at(-1).chat_template_kwargs, { current_date: '', reasoning_effort: 'low' });

    globalThis.fetch = async (_url, init) => { bodies.push(JSON.parse(init.body)); return Response.json({ choices: [{ message: { content: ' to=self<|message|>Hmm.<|eom|><|start|>assistant to=user<|message|>A title<|eot|>' } }] }); };
    assert.equal((await c.complete([{ role: 'user', content: 'x' }])).content, 'A title');
    assert.equal(bodies.at(-1).reasoning_format, 'none');

    c.noteProps({ chat_template: '{{ messages }}' });
    assert.equal(c.usesChannels(), false);
    assert.deepEqual(c.toolFormatInfo(), { format: 'json', source: 'chat template' });
    await c.complete([{ role: 'user', content: 'x' }]);
    assert.equal(bodies.at(-1).reasoning_format, undefined);
    assert.deepEqual(bodies.at(-1).chat_template_kwargs, { enable_thinking: false });
  } finally {
    globalThis.fetch = saved;
    config.toolCallFormat = savedFormat;
  }
});

test('TOOL_CALL_FORMAT=channels: the framing with the json prompt, only while no template was read', () => {
  const savedFormat = config.toolCallFormat;
  try {
    config.toolCallFormat = 'channels';
    const c = new LlamaClient({ url: 'http://forced.test' });
    assert.equal(c.usesChannels(), true);
    assert.equal(c.toolFormat(), 'json');
    c.noteProps({ chat_template: '{{ messages }}' });
    assert.equal(c.usesChannels(), false, 'a template read wins');
    config.toolCallFormat = 'auto';
    const d = new LlamaClient({ url: 'http://forced2.test' });
    assert.equal(d.usesChannels(), false);
  } finally { config.toolCallFormat = savedFormat; }

  assert.equal(forcedChannels('channels'), true);
  assert.equal(forcedChannels('auto'), false);
  assert.equal(forcedFormat('channels'), 'json');
  assert.equal(forcedFormat('xml'), 'xml');
  assert.equal(forcedFormat('auto'), null);
});


// 2026-12-20, nc002 Coder Solo (logs/channels-raw): the header closed with ">" and a newline instead
// of <|message|>. The whole call was held as a header and dropped at <|eot|>; the run ended on its
// one-line announcement.
test('a header closed by a newline instead of <|message|> still delivers its call', () => {
  const raw = ' to=self<|message|>Field is one short.<|eom|><|start|>assistant to=commentary<|message|>Widening the field.<|eom|>'
    + '<|start|>assistant to=tool_call>\n<tool_call>\n{"name": "source_edit", "arguments": {"path": "nc.c", "old_string": "a", "new_string": "b"}}\n</tool_call><|eot|>';
  const whole = splitChannels(raw);
  assert.equal(whole.reasoning, 'Field is one short.');
  assert.match(whole.content, /^Widening the field\.\n\n<tool_call>\n\{"name": "source_edit"/);
  assert.match(whole.content, /<\/tool_call>$/);
  const s = new ChannelSplitter();
  let streamed = '';
  for (let i = 0; i < raw.length; i += 5) streamed += s.feed(raw.slice(i, i + 5)).content;
  streamed += s.end().content;
  assert.equal(streamed, whole.content);
});

test('recipientOf stops at ">"', () => {
  assert.equal(recipientOf('assistant to=tool_call>'), 'tool_call');
});

test('a header ended by a newline alone, the call body closed by a stray </tool_call>', () => {
  const raw = ' to=commentary<|message|>Checking git.<|eom|><|start|>assistant to=tool_call\n{"name":"source_git","arguments":{"command":"status --short"}}\n</tool_call><|eot|>';
  const { content } = splitChannels(raw);
  assert.equal(content, 'Checking git.\n\n<tool_call>\n{"name":"source_git","arguments":{"command":"status --short"}}\n</tool_call>');
});
