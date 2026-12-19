// Which tool-call syntax the model is asked to write: its own trained one.
//
// The app does not use llama-server's native tool calling (no `tools` in the request); the system
// prompt teaches a protocol and parseToolCalls() reads the answer. That protocol was the Hermes /
// Qwen3 JSON form — `<tool_call>{"name": …, "arguments": …}</tool_call>` — which is exactly what
// Qwen3-era models were trained on. Qwen3-Coder, Qwen3.5+ and Qwen4 were trained on an XML form
// that opens with the same `<tool_call>` special token:
//
//   <tool_call>
//   <function=web_fetch>
//   <parameter=url>
//   https://…
//   </parameter>
//   </function>
//   </tool_call>
//
// After that token the trained form wins over the prompt's instruction, the weaker the model the
// more often (2026-12-06, Qwen4-35B-A3B at IQ2_XXS: every call of a World NEWS template run).
// So the format is read from the loaded model's chat template and the prompt asks for that one.
// The parser accepts every format whatever was asked for; this only decides what is ASKED.
//
// Formats: 'json' (default, Hermes / Qwen3, and always on the Claude backend) and 'xml'.
// The format is read from llama-server's /props (chat template); TOOL_CALL_FORMAT=json|xml|channels
// in .env is a last resort, used only while no template has been read.

// Which format a model is asked for is the model client's knowledge (services/models/: llama-server
// reads its chat template, hosted models are json). This file builds the TEXT for a format: the
// prompt section, repair and reminder messages, and recognising calls in text. The format of a
// turn is model.toolFormat() / model.refreshToolFormat(), passed in by the caller.
export { TOOL_FORMATS, formatFromTemplate, forcedFormat } from './models/llama.js';

// ── Text the model sees ────────────────────────────

/** One correct call, for repair messages. */
export function formatExample(format) {
  return format === 'xml'
    ? '<tool_call>\n<function=tool_name>\n<parameter=param_name>\nvalue\n</parameter>\n</function>\n</tool_call>'
    : '<tool_call>\n{"name": "tool_name", "arguments": {...}}\n</tool_call>';
}

/**
 * The message a loop sends after a round whose tool calls could not be read.
 * kind: 'bare-json' (a JSON call with no tag) | 'malformed-tag' (a tag the parser could not read).
 */
/**
 * A tool call cut off by the per-answer token limit (finish 'length'), not written wrong: say so,
 * and how to fit — a large file in parts. `tokens`: the answer's output tokens, when known; `tools`:
 * the agent's tool names (the parts advice only for one that can write and edit). Pure.
 * 2026-12-13 (abc1): Planner on Claude wrote a whole spec in one source_write, hit max_tokens
 * (18,192) mid-file, and was told its <invoke> syntax "does not execute here".
 */
export function truncatedCallMessage({ tokens = null, tools = [] } = {}) {
  const at = tokens ? ` (${Number(tokens).toLocaleString('en-US')} tokens)` : '';
  const parts = tools.includes('source_write') && tools.includes('source_edit')
    ? ' Write a large file in parts, one part per answer: source_write the first part, then add each next part with source_edit — old_string: the last lines the file has now, new_string: those same lines followed by the next part.'
    : ' Split the work into smaller calls.';
  return `Your answer was cut off at the per-answer limit${at} in the middle of a tool call. The call did not run: nothing was written or changed. Its format was fine; it was too long.${parts} Keep each answer well under the limit, and keep your reasoning before a large call short.`;
}

/** The kept copy of a cut-off answer: its start and a note, not thousands of tokens that never ran. Pure. */
export function truncatedCallStub(content, keep = 600) {
  const s = String(content ?? '');
  return s.length <= keep ? s : `${s.slice(0, keep)}\n[… cut off at the per-answer limit; this call did not run]`;
}

export function repairMessage(format, kind, content = '') {
  const example = formatExample(format);
  if (kind === 'bare-json') {
    return `Your tool call was not wrapped in <tool_call></tool_call> tags. Please retry with valid format:\n${example}`;
  }
  if (/<invoke[\s>]/i.test(content)) {
    return `You used <invoke>/<parameter> syntax, which does not execute here. Please retry the complete tool call with valid ${format === 'xml' ? 'syntax' : 'JSON'}:\n${example}`;
  }
  if (format === 'xml') {
    return 'Your <tool_call> block was malformed or truncated and could not be parsed. Please retry the complete tool call: one <function=NAME> inside each <tool_call>, every <parameter=NAME> closed with </parameter>, then </function> and </tool_call>:\n' + example;
  }
  if (/<function\s*=/i.test(content)) {
    // Asked for JSON, wrote XML that still did not parse: name the format instead of calling it JSON.
    return 'Your <tool_call> block used <function=…>/<parameter=…> syntax and could not be parsed. Please retry the complete tool call with valid JSON:\n' + example;
  }
  return 'Your <tool_call> JSON was malformed or truncated and could not be parsed. Please retry the complete tool call with valid JSON:\n' + example;
}

/** The line appended to every tool-results message. */
export function toolReminder(format) {
  return format === 'xml'
    ? 'REMINDER: every tool call goes in <tool_call></tool_call> tags with one <function=…> block inside.'
    : 'REMINDER: tool calls MUST use <tool_call></tool_call> tags.';
}

// ── Recognising and removing calls in text ─────────

/** True when text holds something meant as a tool call (tagged, <invoke>, <function=> or bare JSON). */
export function looksLikeToolCall(text) {
  return /<tool_call|<invoke[\s>]|<function\s*=|\{"name"\s*:/i.test(text || '');
}

/** Remove tool-call blocks from an answer: <tool_call> blocks, and bare <function=…> blocks. */
export function stripToolCallBlocks(text) {
  return String(text || '')
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/g, '')
    .replace(/<function\s*=[^>]*>[\s\S]*?<\/function>/gi, '');
}

// ── The system prompt section ──────────────────────

// The JSON section is the pre-2026-12-06 text byte for byte: the KV prefix of every JSON-format
// model (Qwen3.8 on the 5090) must not change.
const JSON_SECTION = `## Tool Call Format (MANDATORY — bare JSON without tags is SILENTLY DROPPED)

CRITICAL: Every tool call MUST be wrapped in <tool_call></tool_call> tags. Bare JSON without these tags will NOT execute — it will be displayed as plain text and the tool will never run.

WRONG (silently ignored — tool never runs):
{"name": "run_python", "arguments": {"code": "print('hello')"}}

CORRECT (this actually executes):
<tool_call>
{"name": "run_python", "arguments": {"code": "print('hello')"}}
</tool_call>

Multiple tool calls (executed in parallel):
<tool_call>
{"name": "web_search", "arguments": {"query": "latest news on AAPL"}}
</tool_call>
<tool_call>
{"name": "current_datetime", "arguments": {}}
</tool_call>

CRITICAL JSON rules:
- All arguments go FLAT in the "arguments" object. NEVER nest "arguments" inside "arguments".
- Every opening { must have a matching closing }.
- WRONG: {"name": "web_search", "arguments": {"query": "test", "arguments": {"maxResults": 5}}}
- RIGHT: {"name": "web_search", "arguments": {"query": "test", "maxResults": 5}}`;

const XML_SECTION = `## Tool Call Format (MANDATORY)

CRITICAL: Every tool call is one <function=NAME> block wrapped in <tool_call></tool_call> tags.

Example (this executes):
<tool_call>
<function=run_python>
<parameter=code>
for i in range(3):
    print("hello", i)
</parameter>
</function>
</tool_call>

Multiple tool calls (executed in parallel):
<tool_call>
<function=web_search>
<parameter=query>
latest news on AAPL
</parameter>
</function>
</tool_call>
<tool_call>
<function=current_datetime>
</function>
</tool_call>

Parameter rules:
- One <parameter=NAME>…</parameter> per argument, each closed before the next one opens; then </function> and </tool_call>.
- Write text and code exactly as they are: no quotes around a value, no escaping of quotes, backslashes or newlines.
- Numbers and true/false as plain text. An object or a list as JSON inside the tag, e.g. <parameter=options>{"limit": 5}</parameter>.
- There is no "arguments" wrapper: every argument is its own <parameter=…>.`;

/** The "## Tool Call Format" section of the system prompt. */
export function toolProtocolSection(format) {
  return format === 'xml' ? XML_SECTION : JSON_SECTION;
}

// ── The section for an agent: the same text, its examples built from the agent's own tools ──
// The chat keeps toolProtocolSection() unchanged (its KV prefix); an agent's prompt is its own.

const SAMPLE_VALUES = {
  url: ['https://example.com/', 'https://example.org/'],
  query: ['latest news on AAPL', 'AAPL earnings date'],
  code: ["print('hello')", 'print(2 + 2)'],
  command: ['ls', 'pwd'],
  path: ['README.md', 'package.json'],
  text: ['Hello', 'Good morning'],
  task: ['Summarize this text', 'List the headlines'],
};

/** One example call: the tool's first parameter we have a sample for (else its first), or none. */
function sampleCall(tool, i = 0) {
  const names = Object.keys(tool.parameters || {});
  if (!names.length) return { name: tool.name, args: {} };
  const p = names.find(n => SAMPLE_VALUES[n]) || names[0];
  const type = String(tool.parameters[p]).toLowerCase();
  const v = SAMPLE_VALUES[p] ? SAMPLE_VALUES[p][i % 2]
    : type.startsWith('number') ? (i + 1) : type.startsWith('bool') ? true : '…';
  return { name: tool.name, args: { [p]: v } };
}

/** The example tools: one with a parameter we can fill well first, then a second for "several calls". Pure. */
export function exampleCalls(tools = []) {
  const usable = tools.filter(t => t && t.name);
  if (!usable.length) return null;
  const score = (t) => (Object.keys(t.parameters || {}).some(n => SAMPLE_VALUES[n]) ? 2 : Object.keys(t.parameters || {}).length ? 1 : 0);
  const ranked = [...usable].sort((a, b) => score(b) - score(a));
  const first = ranked[0];
  const second = ranked.find(t => t !== first);
  return { single: sampleCall(first, 0), pair: [sampleCall(first, 1), second ? sampleCall(second, 0) : sampleCall(first, 0)] };
}

const jsonArgs = (args) => `{${Object.entries(args).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(', ')}}`;
const jsonCall = (c) => `{"name": ${JSON.stringify(c.name)}, "arguments": ${jsonArgs(c.args)}}`;
const xmlCall = (c) => `<tool_call>\n<function=${c.name}>\n${Object.entries(c.args).map(([k, v]) => `<parameter=${k}>\n${typeof v === 'string' ? v : JSON.stringify(v)}\n</parameter>\n`).join('')}</function>\n</tool_call>`;

/**
 * The "## Tool Call Format" section for an agent, its examples calling only the agent's own
 * tools ({ name, parameters }). With no tools, the chat's section. Pure.
 */
export function agentToolProtocolSection(format, tools = []) {
  const ex = exampleCalls(tools);
  if (!ex) return toolProtocolSection(format);
  const [a, b] = ex.pair;
  if (format === 'xml') {
    return `## Tool Call Format (MANDATORY)

CRITICAL: Every tool call is one <function=NAME> block wrapped in <tool_call></tool_call> tags.

Example (this executes):
${xmlCall(ex.single)}

Multiple tool calls (executed in parallel):
${xmlCall(a)}
${xmlCall(b)}

Parameter rules:
- One <parameter=NAME>…</parameter> per argument, each closed before the next one opens; then </function> and </tool_call>.
- Write text and code exactly as they are: no quotes around a value, no escaping of quotes, backslashes or newlines.
- Numbers and true/false as plain text. An object or a list as JSON inside the tag, e.g. <parameter=options>{"limit": 5}</parameter>.
- There is no "arguments" wrapper: every argument is its own <parameter=…>.`;
  }
  const s = ex.single;
  return `## Tool Call Format (MANDATORY — bare JSON without tags is SILENTLY DROPPED)

CRITICAL: Every tool call MUST be wrapped in <tool_call></tool_call> tags. Bare JSON without these tags will NOT execute — it will be displayed as plain text and the tool will never run.

WRONG (silently ignored — tool never runs):
${jsonCall(s)}

CORRECT (this actually executes):
<tool_call>
${jsonCall(s)}
</tool_call>

Multiple tool calls (executed in parallel):
<tool_call>
${jsonCall(a)}
</tool_call>
<tool_call>
${jsonCall(b)}
</tool_call>

CRITICAL JSON rules:
- All arguments go FLAT in the "arguments" object. NEVER nest "arguments" inside "arguments".
- Every opening { must have a matching closing }.
- WRONG: {"name": ${JSON.stringify(s.name)}, "arguments": {"arguments": ${jsonArgs(s.args)}}}
- RIGHT: ${jsonCall(s)}`;
}

/** The last "Tool rules" bullet. */
export function toolRulesReminder(format) {
  return format === 'xml'
    ? '- REMINDER: a call outside <tool_call></tool_call> tags may be shown as text instead of running.'
    : '- REMINDER: tool calls without <tool_call> tags DO NOT EXECUTE.';
}

/** The body of the "## FINAL REMINDER" section that ends the system prompt. */
export function toolFinalReminder(format) {
  return format === 'xml'
    ? 'All tool calls MUST be a <function=…> block inside <tool_call></tool_call> tags.'
    : 'All tool calls MUST use <tool_call></tool_call> tags. Bare JSON is silently ignored — the tool will NOT run.';
}
