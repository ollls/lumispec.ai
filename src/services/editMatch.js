// What source_edit says when its old_string is found nowhere in the file (pure, tested in
// test/editMatch.test.js). Before 2026-12-12 it said only "No match found" and "verify with
// source_read", and the model read the whole file again to find the difference. mdcheck run 27:
// three failed edits, each followed by a re-read — two sent "\n" and "\"" written out as text
// (escaped twice; the file had line breaks and plain quotes), one wrote "…" where the source has
// "\u2026". This names the difference instead: the nearest place in the file, numbered, and the
// first point where it differs from what was sent. Nothing is changed in the file on a guess.

const NEAR_CONTEXT = 2;       // lines shown before and after the nearest place
const MAX_SHOWN_LINES = 14;
const MAX_LINE_CHARS = 200;

const norm = (s) => s.replace(/[ \t]+/g, ' ').trim();

/** "\n", "\t", "\"" and "\\" written out as text → what they stand for. */
export function unescapeOnce(s) {
  return s.replace(/\\(["\\nt])/g, (_, c) => (c === 'n' ? '\n' : c === 't' ? '\t' : c));
}

/** True when old_string looks escaped twice: no real line break, but "\n" or "\"" written out. */
export function looksEscapedTwice(s) {
  return !s.includes('\n') && /\\n|\\"/.test(s);
}

/** How much of sent line `o` file line `f` shares, 0–1: their common start plus common end, over `o`. */
function alike(f, o) {
  f = norm(f); o = norm(o);
  if (!f || !o) return 0;
  if (f === o) return 1;
  let p = 0;
  while (p < f.length && p < o.length && f[p] === o[p]) p++;
  let s = 0;
  while (s < f.length - p && s < o.length - p && f[f.length - 1 - s] === o[o.length - 1 - s]) s++;
  return p + s < 6 ? 0 : Math.min(1, (p + s) / o.length);
}

/** Does file line `f` hold sent line `o` at position j of n (the first may start mid-line, the last may end mid-line)? */
function lineHolds(f, o, j, n) {
  const F = norm(f), O = norm(o);
  if (F === O) return true;
  if (!O) return false;
  if (n === 1) return F.includes(O);
  if (j === 0) return F.endsWith(O);
  if (j === n - 1) return F.startsWith(O);
  return false;
}

/** The first point where two lines part: a short piece of each from there. */
function partAt(fileLine, sentLine) {
  let i = 0;
  while (i < fileLine.length && i < sentLine.length && fileLine[i] === sentLine[i]) i++;
  const from = Math.max(0, i - 12);
  const piece = (s) => (from > 0 ? '…' : '') + s.slice(from, i + 24) + (s.length > i + 24 ? '…' : '');
  return { file: piece(fileLine), sent: piece(sentLine) };
}

/**
 * The nearest place to `sent` in `content`: the start line (0-based) where the most of its lines
 * hold in a row, or — when none does — the line most like its first non-blank line.
 * → { start, offset, held } (offset = index of the sent line aligned with `start`).
 */
function nearest(lines, sentLines) {
  const n = sentLines.length;
  let best = { start: -1, offset: 0, held: 0, score: 0 };
  for (let i = 0; i < lines.length; i++) {
    let held = 0;
    while (held < n && i + held < lines.length && lineHolds(lines[i + held], sentLines[held], held, n)) held++;
    if (held > best.held) best = { start: i, offset: 0, held, score: 1 };
  }
  if (best.held > 0) return best;
  const k = sentLines.findIndex(l => l.trim());
  if (k < 0) return null;
  for (let i = 0; i < lines.length; i++) {
    const score = alike(lines[i], sentLines[k]);
    if (score > best.score) best = { start: i, offset: k, held: 0, score };
  }
  return best.score >= 0.5 ? best : null;
}

/**
 * The error for an old_string found nowhere in `content`.
 * → { error, hint, fileLines, escapedTwice?, foundAtLine?, nearest?: { fromLine, toLine, text }, differs? }
 */
export function noMatchHelp(content, oldStr) {
  const lines = content.split('\n');
  const out = { error: 'No match found for old_string', fileLines: lines.length };
  let sent = oldStr;
  if (looksEscapedTwice(oldStr)) {
    const decoded = unescapeOnce(oldStr);
    const at = content.indexOf(decoded);
    if (at !== -1) {
      out.escapedTwice = true;
      out.foundAtLine = content.slice(0, at).split('\n').length;
      out.hint = 'old_string has "\\n" and "\\"" written out as text — escaped twice. The file has real line breaks and plain quotes there'
        + ` (line ${out.foundAtLine}). Send the call again with old_string and new_string written as the file has them: real line breaks, plain quotes.`;
      return out;
    }
    sent = decoded;
  }
  // Escaped twice but not found decoded either: look for whichever reading comes nearer.
  let sentLines = oldStr.split('\n');
  let near = nearest(lines, sentLines);
  if (sent !== oldStr) {
    const dl = sent.split('\n'), dn = nearest(lines, dl);
    if (dn && (!near || dn.held > near.held || (dn.held === near.held && dn.score > near.score))) { sentLines = dl; near = dn; }
  }
  if (!near) {
    out.hint = 'Nothing in the file is close to old_string. Read the part you mean to change with source_read and copy it exactly.';
    return out;
  }
  // The file line where the first sent line would sit, and the first one that differs.
  const top = near.start - near.offset;
  let differs = null;
  for (let j = 0; j < sentLines.length; j++) {
    const f = lines[top + j];
    if (f === undefined) { differs = { line: top + j + 1, file: '(end of file)', sent: sentLines[j].slice(0, 40) }; break; }
    if (!lineHolds(f, sentLines[j], j, sentLines.length)) {
      const p = partAt(f.trim(), sentLines[j].trim());
      differs = { line: top + j + 1, file: p.file, sent: p.sent };
      break;
    }
  }
  const from = Math.max(0, top - NEAR_CONTEXT);
  const to = Math.min(lines.length - 1, top + sentLines.length - 1 + NEAR_CONTEXT, from + MAX_SHOWN_LINES - 1);
  const width = String(to + 1).length;
  out.nearest = {
    fromLine: from + 1,
    toLine: to + 1,
    text: lines.slice(from, to + 1).map((l, i) => `${String(from + i + 1).padStart(width)}: ${l.length > MAX_LINE_CHARS ? l.slice(0, MAX_LINE_CHARS) + '…' : l}`).join('\n'),
  };
  if (differs) {
    out.differs = differs;
    out.hint = `The nearest place is line ${differs.line}: the file has "${differs.file}" where you wrote "${differs.sent}". `
      + 'Copy old_string from "nearest" below exactly (without the line numbers) and send the edit again.';
  } else {
    out.hint = 'The nearest place is below. Copy old_string from it exactly (without the line numbers) and send the edit again.';
  }
  return out;
}
