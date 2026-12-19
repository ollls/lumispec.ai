// Ceilings on what one tool call may put into the prompt. 2026-11-08: `source_read tree` on
// ~/llama.cpp returned 7,087 paths — 428K chars, ~110K tokens — in one result; the next request was
// 131K tokens against a 64K slot and llama-server answered 400. Nothing between the tool and the
// prompt could shrink it: `tree` had no cap, the executor serialized results whole, and the
// context wind-down only trims results older than the newest three. All pure.

/** Max chars of one serialized tool result handed to the model (and stored on the message). */
export const MAX_TOOL_RESULT_CHARS = 50000;

/** Max paths a `tree` listing returns before it is summarized. */
export const MAX_TREE_FILES = 300;

/**
 * A file list the model can use whatever the repository size: every path when there are few,
 * otherwise the top-level layout with counts, the first `max` paths, and how to see more.
 * `files` are './'-prefixed or bare relative paths, sorted.
 */
export function summarizeTree(files, { root = '', max = MAX_TREE_FILES, subdir = '' } = {}) {
  const clean = files.map(f => f.replace(/^\.\//, ''));
  const out = { root, fileCount: clean.length };
  if (subdir) out.path = subdir;
  if (clean.length <= max) {
    out.files = clean;
    return out;
  }
  const dirs = new Map();
  let rootFiles = 0;
  for (const f of clean) {
    const slash = f.indexOf('/');
    if (slash === -1) { rootFiles++; continue; }
    const d = f.slice(0, slash);
    dirs.set(d, (dirs.get(d) || 0) + 1);
  }
  out.truncated = true;
  out.layout = [...dirs.entries()].sort((a, b) => b[1] - a[1]).map(([dir, n]) => `${dir}/ (${n} files)`);
  if (rootFiles) out.layout.unshift(`<root> (${rootFiles} files)`);
  out.files = clean.slice(0, max);
  out.note = `${clean.length} files — only the first ${max} are listed. For more, call tree with "path" set to one subdirectory (e.g. "${[...dirs.keys()][0] || 'src'}"), or use grep for a file name or symbol.`;
  return out;
}

/**
 * Cap one serialized tool result. Short results pass through unchanged. Over the cap, the model
 * gets a JSON object naming the original size and carrying the head of the original text, so a
 * runaway result costs at most `max` chars whatever the tool returned.
 */
export function capToolResult(str, max = MAX_TOOL_RESULT_CHARS) {
  const s = String(str ?? '');
  if (s.length <= max) return s;
  // The head is JSON inside JSON, so its quotes escape to \" — shrink it until the whole
  // envelope is within the cap (plus the envelope's own few hundred chars).
  let head = s.slice(0, max);
  const envelope = () => JSON.stringify({
    _truncated: true,
    originalChars: s.length,
    keptChars: head.length,
    note: `This tool result was ${s.length} chars — over the ${max}-char ceiling — so only its beginning follows. Ask for less: a subdirectory, a grep, a smaller range or fewer rows.`,
    head,
  });
  let out = envelope();
  while (out.length > max + 400 && head.length > 100) {
    head = head.slice(0, Math.floor(head.length * 0.9));
    out = envelope();
  }
  return out;
}

/**
 * Keys a tool returns for the page only. Both tool loops remove them before the result reaches
 * the model, so they must not count toward the ceiling — and must survive it.
 */
export const UI_ONLY_KEYS = ['_images', '_rateMap', '_diff', '_citeWarnings', '_modelImages'];

/**
 * Serialize a tool result under the ceiling. The cap applies to what the model will read: the
 * page-only keys are set aside, the rest is capped, and they are put back on the outside.
 * 2026-11-30: a `source_write` of a 33K file returned 58,885 chars, nearly all of it `_diff`.
 * Capped whole it became `{ _truncated, head }` with the diff inside `head`, where the loops'
 * strip could not find it — 45,000 chars of diff went into the prompt (51.7K → 76.7K tokens in
 * one round) and the page lost its diff preview.
 */
export function serializeToolResult(result, max = MAX_TOOL_RESULT_CHARS) {
  const serialized = JSON.stringify(result);
  if (serialized === undefined || serialized.length <= max) return capToolResult(serialized, max);
  if (!result || typeof result !== 'object' || Array.isArray(result)) return capToolResult(serialized, max);
  const ui = {};
  const rest = {};
  for (const [k, v] of Object.entries(result)) (UI_ONLY_KEYS.includes(k) ? ui : rest)[k] = v;
  if (!Object.keys(ui).length) return capToolResult(serialized, max);
  const capped = JSON.parse(capToolResult(JSON.stringify(rest), max));
  return JSON.stringify({ ...capped, ...ui });
}

/** Max chars of file text one `source_read` read returns. */
export const MAX_READ_CHARS = 15000;

const lineNumber = (v) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n >= 1 ? n : null; };

/**
 * The part of a file one `read` returns: whole lines from `offset` (1-based, default 1), at most
 * `limit` of them and at most `maxChars` of text. A partial answer says which lines it holds and
 * names the call for the next part. A whole small file comes back as before: `{ lines, content }`.
 * 2026-11-30: a 20K file was cut at 15,000 chars with a bare "...[truncated]"; the model asked
 * for the rest with `startLine`, `endLine` and `offset` — none existed — and received the same
 * first 15,000 chars nine times.
 */
export function readSlice(text, { offset, limit, maxChars = MAX_READ_CHARS } = {}) {
  const all = String(text ?? '').split('\n');
  const total = all.length;
  const from = Math.min(lineNumber(offset) || 1, total);
  const want = lineNumber(limit);
  const lastWanted = want ? Math.min(total, from + want - 1) : total;
  const out = [];
  let chars = 0;
  let to = from - 1;
  let cutLine = false;
  for (let i = from; i <= lastWanted; i++) {
    const line = all[i - 1];
    if (chars + line.length + 1 > maxChars) {
      // One line longer than the whole allowance (minified code): give its beginning rather than nothing
      if (!out.length) { out.push(line.slice(0, maxChars)); to = i; cutLine = true; }
      break;
    }
    out.push(line);
    chars += line.length + 1;
    to = i;
  }
  let content = out.join('\n');
  if (from === 1 && to === total && !cutLine) return { lines: total, content };
  const res = { lines: total, fromLine: from, toLine: to };
  const more = to < total;
  const sizeCut = cutLine || (more && to < lastWanted);
  if (sizeCut) content += '\n...[truncated]';
  res.content = content;
  if (sizeCut) res.truncated = true;
  if (cutLine) res.note = `Line ${to} is longer than ${maxChars} chars; only its beginning is shown.${more ? ` The file continues: read with "offset": ${to + 1}.` : ''} To search inside it use grep with "path".`;
  else if (more) res.note = `Lines ${from}-${to} of ${total}. For the next part call read with "offset": ${to + 1}${want ? ` (and "limit" if you want fewer lines)` : ''}.`;
  return res;
}

const isToolResult = (m) => m.role === 'user' && typeof m.content === 'string'
  && (/^(Tool "|⚠ TOOL ERROR|⚠ DENIED)/.test(m.content) || /REMINDER: tool calls MUST use/.test(m.content));

/**
 * Trim EVERY tool-result message longer than `cap` to `cap` chars — newest included. The
 * wind-down's `trimOldToolResults` keeps the newest three whole; when the newest are what blew
 * the budget, this is the second pass. Returns chars freed. Pure apart from mutating `messages`.
 */
export function trimLargeToolResults(messages, cap) {
  let freed = 0;
  messages.forEach((m, i) => {
    if (!isToolResult(m) || m.content.length <= cap) return;
    const c = m.content;
    messages[i] = { ...m, content: `${c.slice(0, cap)}\n… [${c.length - cap} chars trimmed to fit the context]` };
    freed += c.length - cap;
  });
  return freed;
}

/**
 * Shrink tool results until the prompt fits: pass 1 trims old results (`trimOld`), then every
 * result is cut to descending caps until `count(messages)` is at or under `target`.
 * `count` is async (llama's /tokenize). Returns { promptTokens, freed, passes }.
 */
export async function fitToolResultsToContext(messages, { count, target, trimOld, caps = [4000, 1500, 400] }) {
  let freed = trimOld ? trimOld(messages) : 0;
  let promptTokens = await count(messages);
  let passes = 0;
  for (const cap of caps) {
    if (promptTokens <= target) break;
    const f = trimLargeToolResults(messages, cap);
    passes++;
    if (!f) continue;
    freed += f;
    promptTokens = await count(messages);
  }
  return { promptTokens, freed, passes };
}

// Shrink the oldest tool-result messages in place so a context-starved final round has room
// to actually write an answer. The most recent `keep` results are left intact — those are what
// the answer is usually built from. Returns the number of characters freed.
//
// Tool-result messages are recognised two ways because both loops build them two ways: most
// carry a `Tool "x" result:` / `⚠ TOOL ERROR` / `⚠ DENIED` prefix, but a result rendered as a
// markdown table is pushed bare. What every one of them does carry is the round reminder the
// loop appends after the results, so that suffix is the reliable marker.
export function trimOldToolResults(messages, keep = 3, cap = 400) {
  const isToolResult = (m) => m.role === 'user' && typeof m.content === 'string'
    && (/^(Tool "|⚠ TOOL ERROR|⚠ DENIED)/.test(m.content) || /REMINDER: tool calls MUST use/.test(m.content));
  const idxs = messages.map((m, i) => (isToolResult(m) ? i : -1)).filter(i => i >= 0);
  let freed = 0;
  for (const i of idxs.slice(0, Math.max(0, idxs.length - keep))) {
    const c = messages[i].content;
    if (c.length <= cap) continue;
    messages[i] = { ...messages[i], content: `${c.slice(0, cap)}\n… [${c.length - cap} chars trimmed to free context]` };
    freed += c.length - cap;
  }
  return freed;
}

/**
 * Max chars of a command's stdout / stderr that `source_run`, `source_test`, `source_git` and
 * `run_python` hand to the model. One place, so every tool cuts the same way.
 */
export const OUTPUT_MAX_CHARS = 8000;
export const STDERR_MAX_CHARS = 4000;

// Lines worth keeping from the part of a long output that is cut: test failures and errors in
// the forms common runners print (node:test TAP and spec, Jest/Vitest, pytest, cargo, mocha).
const FAILURE_LINE_RE = new RegExp([
  String.raw`^\s*not ok\b`,
  String.raw`\bFAIL(?:ED|URE|S)?\b`,
  String.raw`[✖✗✘×]`,
  String.raw`\b[A-Z]\w*(?:Error|Exception)\b`,
  String.raw`\bpanicked\b`,
  String.raw`^\s*E\s{2,}`,
  String.raw`Traceback \(most recent call last\)`,
  String.raw`^\s*(?:error|expected|actual|location|failureType):`,
].join('|'));

/**
 * Cut a long command output so the model still sees what matters. Short output passes through
 * unchanged. Over `max` it keeps the start, the lines from the cut middle that look like failures
 * or errors, and the end — where test runners print their totals — with a marker naming how many
 * lines were left out. 2026-12-12 (mdcheck run 18): `npm test` printed 99,076 chars, the tools
 * kept the first 8,000, and the coordinator saw neither `# fail 1` nor the failing test. Pure.
 */
export function clipOutput(text, max = OUTPUT_MAX_CHARS) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  const room = Math.max(200, max - 300);           // the markers' own chars
  const headBudget = Math.floor(room * 0.2);
  const failBudget = Math.floor(room * 0.3);

  // Cut at line breaks when there is one close enough, else mid-line.
  let headEnd = headBudget;
  const nl = s.lastIndexOf('\n', headBudget);
  if (nl > headBudget / 2) headEnd = nl + 1;
  const head = s.slice(0, headEnd);

  const totalLines = s.split('\n').length;
  const afterHead = s.slice(headEnd);
  const restLines = afterHead.split('\n');

  // Failure-looking lines anywhere after the head, oldest first, until their budget is spent.
  // Whatever the tail will show anyway is excluded later, so nothing is printed twice.
  const candidates = [];
  restLines.forEach((line, i) => { if (FAILURE_LINE_RE.test(line)) candidates.push(i); });

  // The tail gets what is left after the failures actually kept.
  const pickFailures = (limitIdx) => {
    const kept = [];
    let used = 0;
    for (const i of candidates) {
      if (i >= limitIdx) break;
      const line = restLines[i].length > 300 ? restLines[i].slice(0, 300) + '…' : restLines[i];
      if (used + line.length + 1 > failBudget) break;
      kept.push(line);
      used += line.length + 1;
    }
    return { kept, used };
  };
  let { kept, used } = pickFailures(restLines.length);
  const tailBudget = room - head.length - used;
  let tailStart = Math.max(headEnd, s.length - tailBudget);
  const nl2 = s.indexOf('\n', tailStart);
  if (nl2 !== -1 && nl2 - tailStart < tailBudget / 2) tailStart = nl2 + 1;
  const tail = s.slice(tailStart);
  // Failures that the tail shows anyway are not repeated.
  const tailFirstIdx = s.slice(headEnd, tailStart).split('\n').length - 1;
  ({ kept } = pickFailures(tailFirstIdx));

  const middle = s.slice(headEnd, tailStart);
  const leftOut = middle.split('\n').length - 1 - kept.length;
  const parts = [head.replace(/\n?$/, '\n')];
  if (kept.length) {
    parts.push(`… [output cut: ${leftOut} of ${totalLines} lines (${s.length} chars in all) left out here; `
      + `${kept.length} lines from that part look like failures or errors:]\n`);
    parts.push(kept.join('\n') + '\n');
    parts.push('… [the end of the output:]\n');
  } else {
    parts.push(`… [output cut: ${leftOut} of ${totalLines} lines (${s.length} chars in all) left out here; `
      + `none of them looks like a failure or error. The end of the output follows:]\n`);
  }
  parts.push(tail);
  return parts.join('');
}
