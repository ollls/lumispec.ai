// Collapsed sections: accordion / disclosure panels a page keeps closed until a click, and closed
// <details>. Their text is in the DOM but marked hidden (`hidden`, `aria-hidden`, an inline
// display:none), so Readability drops it from the article view and Chrome's innerText leaves it
// out of the text view. Shasta County Superior Court, 2026-12-15: the Criminal Division page keeps
// all 17 of its answers in USWDS accordions; web_fetch returned the headings only, the model
// guessed two sub-page addresses (both 404) and then scraped the raw HTML with run_python.
//
// Pure, no page interaction: nothing is clicked, and a tab the user opened is not changed. Menus are
// left closed: a collapsed control or panel inside nav / header / footer (or with a menu-like role)
// is a site menu, not content.

import { parseHTML } from 'linkedom';

const MENU_AREA = 'nav, header, footer, [role="navigation"], [role="menubar"], [role="menu"], [role="banner"], [role="contentinfo"]';
const MENU_ROLES = new Set(['menu', 'menubar', 'listbox', 'dialog', 'tooltip', 'combobox', 'tree', 'tablist']);
const INVISIBLE = /[​-‍⁠﻿]/g;

const norm = (s) => String(s || '').replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();

/** Cheap pre-check on the markup: no collapse control and no <details>, nothing to do. */
export function mayHaveCollapsed(html) {
  return /aria-expanded\s*=\s*["']?false|<details[\s>]/i.test(String(html || ''));
}

/**
 * The closed content sections of a document: [{ label, panel, details }], in document order,
 * outermost only (a panel inside another listed panel is covered by it).
 */
export function collapsedPanels(document) {
  const found = [];
  const seen = new Set();
  const add = (label, panel, details = false, control = null) => {
    if (!panel || seen.has(panel) || panel.closest(MENU_AREA)) return;
    if (MENU_ROLES.has((panel.getAttribute('role') || '').toLowerCase())) return;
    seen.add(panel);
    found.push({ label: norm(label), panel, details, control });
  };
  for (const el of document.querySelectorAll('[aria-expanded="false"][aria-controls], details')) {
    if (el.tagName === 'DETAILS') {
      if (el.hasAttribute('open') || el.closest(MENU_AREA)) continue;
      add(el.querySelector('summary')?.textContent, el, true);
      continue;
    }
    if (el.closest(MENU_AREA)) continue;
    for (const id of (el.getAttribute('aria-controls') || '').split(/\s+/).filter(Boolean)) {
      const panel = document.getElementById(id);
      if (panel && !panel.contains(el) && !el.contains(panel)) add(el.textContent, panel, false, el);
    }
  }
  return found.filter(({ panel }) => !found.some(o => o.panel !== panel && o.panel.contains(panel)));
}

/** Drop the markers that hide an element: `hidden`, aria-hidden="true", inline display:none / visibility:hidden. */
function unhide(el) {
  el.removeAttribute('hidden');
  if (el.getAttribute('aria-hidden') === 'true') el.removeAttribute('aria-hidden');
  const style = el.getAttribute('style');
  if (style && /display\s*:\s*none|visibility\s*:\s*hidden/i.test(style)) {
    const kept = style.split(';').filter(d => !/^\s*(display\s*:\s*none|visibility\s*:\s*hidden)/i.test(d)).join(';').trim();
    if (kept) el.setAttribute('style', kept); else el.removeAttribute('style');
  }
}

/**
 * Open every collapsed content section of the document in place, for Readability. Returns how many.
 * Opening alone is not enough for an accordion: each panel is its own <div>, so Readability scores
 * them as separate candidates and keeps one (Shasta: the longest answer of 17). So an accordion
 * panel is unwrapped (its children take its place, beside the heading), and its toggle <button>,
 * which Readability deletes with the heading text in it, becomes plain text.
 */
export function openCollapsed(document) {
  const panels = collapsedPanels(document);
  for (const { panel, details, control } of panels) {
    unhide(panel);
    if (details) { panel.setAttribute('open', ''); continue; }
    if (control?.tagName === 'BUTTON' && control.parentNode) {
      const label = document.createElement('span');
      label.textContent = control.textContent;
      control.parentNode.replaceChild(label, control);
    }
    const parent = panel.parentNode;
    if (!parent) continue;
    while (panel.firstChild) parent.insertBefore(panel.firstChild, panel);
    parent.removeChild(panel);
  }
  return panels.length;
}

/** A panel's text one block per line, summary excluded for <details>. */
function panelLines(panel, details) {
  const html = panel.innerHTML.replace(/<\/(p|div|li|tr|h[1-6]|section|article|td|th|dd|dt|blockquote|pre|label|summary)>|<br\s*\/?>/gi, '$&\n');
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  for (const el of document.querySelectorAll(`script, style, noscript, template, svg${details ? ', summary' : ''}`)) el.remove();
  return String(document.body?.textContent || '').split('\n').map(norm).filter(Boolean);
}

/**
 * The on-screen text (Chrome's innerText) with the page's collapsed sections added: each one
 * right after the line that is its heading (the control's label), or, when no line matches,
 * at the end under a heading of its own. A section whose text is already on screen (opened by
 * the user, or shown by CSS the markup does not reveal) is not repeated.
 */
export function addCollapsedText(text, html) {
  if (!text || !mayHaveCollapsed(html)) return text;
  let document;
  try { ({ document } = parseHTML(html)); } catch { return text; }
  const panels = collapsedPanels(document);
  if (!panels.length) return text;

  const lines = String(text).split('\n');
  const screen = norm(text);
  const after = new Map();   // line index -> panel lines to insert after it
  const unplaced = [];
  for (const { label, panel, details } of panels) {
    const body = panelLines(panel, details);
    if (!body.length) continue;
    const probe = norm(body.join(' ')).slice(0, 80);
    if (probe.length >= 20 && screen.includes(probe)) continue;
    const at = label ? lines.findIndex(l => norm(l) === label) : -1;
    if (at >= 0 && !after.has(at)) after.set(at, body);
    else unplaced.push(label ? [label, ...body] : body);
  }
  if (!after.size && !unplaced.length) return text;

  const out = [];
  lines.forEach((line, i) => { out.push(line); if (after.has(i)) out.push(...after.get(i)); });
  if (unplaced.length) out.push('', 'Collapsed sections (closed on the page):', ...unplaced.flat());
  return out.join('\n');
}
