/**
 * The Tester's rows: one per requirement, fixed before any test is written (docs/dev/AGENTS_DESIGN.md,
 * "Design 2026-12-18: the Tester, one sealed role", phase 1; build step 2). From then on a requirement
 * cannot drop out: one without a result is "untested" by construction.
 *
 * Where they come from:
 * - a spec the task names ("Spec: plans/<name>.md", Planner's first line, passed on by Lead): its
 *   top-level requirement numbers R1, R2, … with their text — the forms Planner has written so far:
 *     ### R1 — Title            (a heading; the body runs to the next heading of the same or higher level)
 *     **R1.** Text …            (a paragraph; it runs to the next requirement, heading or blank-line-separated list end)
 *     - R1 — Text …             (a list item)
 *   Sub-criteria (R1.1, R1.2 in a table) belong to their requirement's text, never rows of their own.
 *   Sections after the requirements (Assumed, Open questions, Where it touches the code) are not read.
 * - no spec, or a spec with no numbered requirements: the rows the model declares (declaredRows).
 *
 * Pure apart from loadRows(), which reads the spec file.
 */
import { readFileSync, existsSync } from 'fs';
import { resolve, sep } from 'path';

export const MAX_ROWS = 60;

/** The spec a task names: "Spec: plans/x.md" first, else the first plans/….md it mentions. → relative path | null. Pure. */
export function findSpecRef(task) {
  const t = String(task || '');
  const m = /\bSpec:\s*[`'"]?(plans\/[^\s`'")\]]+\.md)\b/i.exec(t) || /(?:^|[\s(`'"])(plans\/[^\s`'")\]]+\.md)\b/.exec(t);
  return m ? m[1] : null;
}

// Where the requirements end: sections Planner writes after them.
const AFTER_REQUIREMENTS = /^#{1,3}\s*(?:\d+[.)]\s*)?(assumed|assumptions|open questions|where it touches the code|out of scope|notes?)\b/i;
// A requirement's start, with its number in group 1 and the rest of the line in group 2.
const HEADING = /^(#{2,6})\s*\**\s*(R\d+)\b(?!\.\d)\**\s*[.:)—–-]*\s*(.*)$/;
const PARA = /^\s*(?:[-*+]\s+)?\*\*\s*(R\d+)\b(?!\.\d)\s*[.:)—–-]*\s*\*\*\s*[.:)—–-]*\s*(.*)$|^\s*(?:[-*+]\s+)?(R\d+)\b(?!\.\d)\s*[.:)]?\s*[—–-]\s*(.*)$|^\s*(?:[-*+]\s+)?(R\d+)[.:)]\s+(.*)$/;

/** The "Check:" lines and acceptance criteria inside a requirement's text, as one string, or ''. Pure. */
export function checkOf(text) {
  const lines = String(text || '').split('\n');
  const checks = lines.filter(l => /^\s*(?:[-*+]\s+)?\**\s*check:/i.test(l)).map(l => l.replace(/^\s*(?:[-*+]\s+)?\**\s*check:\**\s*/i, '').trim());
  return checks.join(' ');
}

/** The requirements of a spec, in order. → [{ id, title, text, check }]; duplicates keep the first. Pure. */
export function parseSpecRows(markdown) {
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
  const rows = [];
  let cur = null;          // { id, title, body: [], level }  level: heading depth, or 99 for a paragraph form
  let inFence = false;
  const close = () => {
    if (!cur) return;
    const text = [cur.title, ...cur.body].join('\n').trim();
    if (!rows.some(r => r.id === cur.id)) rows.push({ id: cur.id, title: cur.title.trim(), text, check: checkOf(cur.body.join('\n')) });
    cur = null;
  };
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; if (cur) cur.body.push(line); continue; }
    if (inFence) { if (cur) cur.body.push(line); continue; }
    // A section after the requirements ends them — once some were read (a "Notes" section before them does not).
    if (AFTER_REQUIREMENTS.test(line) && (cur || rows.length)) { close(); break; }
    const h = HEADING.exec(line);
    if (h) { close(); cur = { id: h[2], title: h[3] || '', body: [], level: h[1].length }; continue; }
    const heading = /^(#{1,6})\s/.exec(line);
    if (heading) {
      // Another heading: one at the requirement's level or above ends it; a deeper one is part of it.
      if (cur && (cur.level === 99 || heading[1].length <= cur.level)) close();
      if (cur) cur.body.push(line);
      continue;
    }
    const p = PARA.exec(line);
    if (p && (!cur || cur.level === 99)) {
      close();
      const id = p[1] || p[3] || p[5];
      cur = { id, title: (p[2] ?? p[4] ?? p[6] ?? '').trim(), body: [], level: 99 };
      continue;
    }
    if (cur) cur.body.push(line);
  }
  close();
  return rows.slice(0, MAX_ROWS);
}

/**
 * The rows the model declares when there is no spec to read them from. `input`: an array of strings
 * or of { id?, text }. Ids are R1, R2, … in order unless every item gives a distinct R-number.
 * → { rows } | { error } (the message goes back to the model). Pure.
 */
export function declaredRows(input) {
  const list = Array.isArray(input) ? input : [];
  if (!list.length) return { error: 'Declare at least one requirement: the numbered list of what the task asks, one item each.' };
  if (list.length > MAX_ROWS) return { error: `Too many requirements (${list.length}): at most ${MAX_ROWS}. Join the small ones.` };
  const items = list.map(x => (typeof x === 'string' ? { text: x } : { id: x?.id, text: x?.text ?? x?.requirement ?? '' }));
  const empty = items.findIndex(x => !String(x.text || '').trim());
  if (empty >= 0) return { error: `Requirement ${empty + 1} has no text: say what must be true.` };
  const ids = items.map(x => String(x.id || '').trim().toUpperCase());
  const own = ids.every(id => /^R\d+$/.test(id)) && new Set(ids).size === ids.length;
  return { rows: items.map((x, i) => { const text = String(x.text).trim(); return { id: own ? ids[i] : `R${i + 1}`, title: text.split('\n')[0].slice(0, 120), text, check: checkOf(text) }; }) };
}

/**
 * The readings a spec took of the user's own words: the items under its "Assumed" heading that
 * quote, in double quotes, four words or more that stand in `words` (the request, the user's
 * message). An assumption where the request is silent quotes nothing of it; one that quotes it says
 * what the writer took a stated requirement to mean — the user's to confirm. 2026-12-25, test35:
 * Assumed 1 read "levels with no lines left out" as "all four levels are always included"; the work
 * was built and checked to that, DONE, and the user was never asked. → [{ quote, text }]. Pure.
 */
export function specReadings(markdown, words) {
  const lines = String(markdown ?? '').split('\n');
  const start = lines.findIndex(l => /^#{1,6}\s*Assumed\b/i.test(l) || /^\*\*Assumed:?\*\*:?\s*$/i.test(l.trim()));
  if (start < 0) return [];
  const items = [];
  for (const l of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(l) || /^---+\s*$/.test(l)) break;
    if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(l)) items.push(l.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, ''));
    else if (l.trim() && items.length) items[items.length - 1] += ' ' + l.trim();
  }
  const flat = (s) => String(s ?? '').toLowerCase().replace(/[`*_]/g, '').replace(/\s+/g, ' ').trim();
  const hay = flat(words);
  const out = [];
  for (const item of items) {
    const text = item.replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
    // Straight quotes pair in order (1st with 2nd, 3rd with 4th): a short quoted word before the
    // phrase must not shift the pairs (2026-12-25, test38: '"Letters" in --min … "at least L letters"').
    const quoted = [...text.split('"').filter((_, i) => i % 2 === 1), ...[...text.matchAll(/“([^“”]+)”/g)].map(m => m[1])];
    const quote = quoted.map(q => q.trim().replace(/[.,;:]$/, '')).filter(q => q.length >= 8 && q.length <= 200)
      .find(q => q.split(/\s+/).length >= 4 && hay.includes(flat(q)));
    if (quote) out.push({ quote, text: text.length > 400 ? text.slice(0, 400).trimEnd() + '…' : text });
  }
  return out;
}

/** A reading, as a question for the user. Pure. */
export const readingQuestion = (r, spec) => `You wrote "${r.quote}". ${spec || 'The spec'} took that to mean — ${r.text} The work was built and checked to that reading: is it the one you meant?`;

/**
 * The rows for a check, from the spec the task names. → { source: 'spec', spec, rows }
 * | { source: 'declare', why } (the model must declare them: no spec, or none numbered)
 * | { source: 'declare', why, specError } (named but unreadable — it still declares, and the report says so).
 */
export function loadRows({ task, folder, read = (p) => readFileSync(p, 'utf-8'), exists = existsSync }) {
  const spec = findSpecRef(task);
  if (!spec) return { source: 'declare', why: 'The task names no spec (plans/….md).' };
  const root = resolve(folder);
  const full = resolve(root, spec);
  if (!full.startsWith(root + sep)) return { source: 'declare', why: `The spec ${spec} is outside the project.`, specError: true };
  if (!exists(full)) return { source: 'declare', why: `The task names ${spec}, but it is not in the project.`, specError: true };
  let text;
  try { text = read(full); } catch (err) { return { source: 'declare', why: `The spec ${spec} could not be read (${err.message}).`, specError: true }; }
  const rows = parseSpecRows(text);
  if (!rows.length) return { source: 'declare', why: `The spec ${spec} has no numbered requirements (R1, R2, …).`, spec };
  return { source: 'spec', spec, rows };
}
