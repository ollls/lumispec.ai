/**
 * PROJECT.md, the project's briefing (2026-12-15; moved here from agentLoop.js 2026-12-20 so the chat
 * can be given it too, without reading agent code). Agents get it in their prompt
 * (agentLoop.js projectPageSection); the chat gets it while its PROJECT.md toggle is on
 * (tools/index.js getSystemPrompt, chatProjectPageSection). See agentLoop.js for the history of the
 * outline: whole up to PROJECT_PAGE_CHARS, past it the opening and the KEPT_SECTIONS as written and
 * every other section by its heading and line. Pure apart from projectPageAt.
 */
import { readFileSync } from 'fs';
import { join } from 'path';

export const PROJECT_PAGE = 'PROJECT.md';
export const PROJECT_PAGE_CHARS = 6000;
export const KEPT_SECTIONS = ['Commands', 'Rules'];
export const cutAt = (text, max) => {
  if (text.length <= max) return text;
  const cut = text.lastIndexOf('\n', max);
  return `${text.slice(0, cut > max / 2 ? cut : max)}\n\n[… cut at ${max.toLocaleString('en-US')} characters: read ${PROJECT_PAGE} for the rest]`;
};
/**
 * The page in outline: the opening and the kept sections as written, every other "##" section as
 * its heading with its line in the file ("## Conventions (line 95)"), its "###" headings likewise.
 * Headings inside code fences are text. Pure.
 */
export function pageOutline(page, kept = KEPT_SECTIONS) {
  const keep = new Set(kept.map(k => k.toLowerCase()));
  const out = [];
  let fence = false;
  let showing = true;   // the opening is shown
  String(page || '').replace(/\s+$/, '').split('\n').forEach((line, i) => {
    const isFence = /^\s*(```|~~~)/.test(line);
    const h = !fence && !isFence && line.match(/^(#{2,3})\s+(.+?)\s*#*\s*$/);
    if (isFence) fence = !fence;
    if (h && h[1] === '##') showing = keep.has(h[2].toLowerCase());
    if (showing) out.push(line);
    else if (h) out.push(`${h[1]} ${h[2]} (line ${i + 1})`);
  });
  return out.join('\n').trim();
}

/** PROJECT.md at the root of `folder`, or ''. */
export function projectPageAt(folder) {
  if (!folder) return '';
  try { return readFileSync(join(folder, PROJECT_PAGE), 'utf-8'); } catch { return ''; }
}

/**
 * The chat's section while its PROJECT.md toggle is on (2026-12-20): the same page and outline agents
 * get. Placed near the end of the system prompt (before the plugins' tail sections), so turning it on
 * or a change to the page re-reads only from there. '' when the project has none. Pure.
 */
export function chatProjectPageSection(page) {
  const text = String(page || '').trim();
  if (!text) return '';
  const head = `## The project (${PROJECT_PAGE})\n`;
  if (text.length <= PROJECT_PAGE_CHARS) {
    return `${head}The current project's own briefing, given because the user turned PROJECT.md on. It counts as read: answer questions about the project (what it is, how to build, run and test it, its layout and its rules) from it directly. Read the code for what it does not cover, and before any claim about how the code behaves; with Cite on, such claims still need line citations. Where it and the code disagree, the code is right.\n\n${text}`;
  }
  const kept = KEPT_SECTIONS.map(k => `"${k}"`).join(' and ');
  return `${head}The current project's own briefing, given because the user turned PROJECT.md on. It is ${text.length.toLocaleString('en-US')} characters, too long to give here whole: its opening and its ${kept} sections are below as written; every other section is listed by its heading and its line in the file — read it with source_read (${PROJECT_PAGE}, "offset": that line) when the work needs it. It counts as read: answer questions about the project (what it is, how to build, run and test it, its layout and its rules) from it directly. Read the code for what it does not cover, and before any claim about how the code behaves; with Cite on, such claims still need line citations. Where it and the code disagree, the code is right.\n\n${cutAt(pageOutline(page), PROJECT_PAGE_CHARS)}`;
}
