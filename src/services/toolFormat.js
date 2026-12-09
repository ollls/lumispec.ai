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
// TOOL_CALL_FORMAT=json|xml in .env forces one; 'auto' (default) reads llama-server's /props.

import config from '../config.js';

export const TOOL_FORMATS = ['json', 'xml'];
const REFRESH_MS = 60_000;

let detected = { at: 0, format: null, source: 'not read yet' };

/** 'xml' when a chat template teaches <function=…>/<parameter=…> calls, else 'json'. Pure. */
export function formatFromTemplate(chatTemplate) {
  const t = typeof chatTemplate === 'string' ? chatTemplate : '';
  return /<function=/.test(t) && /<parameter=/.test(t) ? 'xml' : 'json';
}

/** The configured override, or null for auto. Pure over its argument. */
export function forcedFormat(value = config.toolCallFormat) {
  const v = String(value || '').trim().toLowerCase();
  return TOOL_FORMATS.includes(v) ? v : null;
}

/** Record what a /props answer says. Shared with modelSeesImages(), which asks /props anyway. */
export function noteProps(props, now = Date.now()) {
  if (!props || typeof props !== 'object') return;
  const template = props.chat_template;
  if (typeof template !== 'string' || !template) return;   // keep the last good reading
  detected = { at: now, format: formatFromTemplate(template), source: 'chat template' };
}

/**
 * Re-read /props when the last reading is older than a minute. Never throws; an unreachable
 * server keeps the previous reading, so a llama-server restart does not flip the prompt (and its
 * KV prefix) back and forth. Called at startup and at the start of every turn.
 */
export async function refreshToolFormat({ now = Date.now(), fetchImpl = fetch, force = false } = {}) {
  if (config.llm?.backend === 'claude' || forcedFormat()) return toolFormat();
  if (!force && detected.at && now - detected.at < REFRESH_MS) return toolFormat();
  try {
    const res = await fetchImpl(`${config.llama.baseUrl}/props`, { signal: AbortSignal.timeout(3000) });
    noteProps(await res.json(), now);
  } catch { /* not reachable: keep what we had */ }
  return toolFormat();
}

/** The format to ask for now. Synchronous: getSystemPrompt() is. */
export function toolFormat(target) {
  // `target` as in services/llm.js resolveTarget(): none = the app's selected model.
  if ((target?.kind || config.llm?.backend) === 'claude') return 'json';
  return forcedFormat() || detected.format || 'json';
}

/** For llm_status and the dashboard: the format and why. */
export function toolFormatInfo() {
  if (config.llm?.backend === 'claude') return { format: 'json', source: 'Claude backend' };
  const forced = forcedFormat();
  if (forced) return { format: forced, source: 'TOOL_CALL_FORMAT in .env' };
  return { format: detected.format || 'json', source: detected.format ? detected.source : 'default (chat template not read)' };
}

export function _resetToolFormatForTests() { detected = { at: 0, format: null, source: 'not read yet' }; }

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
