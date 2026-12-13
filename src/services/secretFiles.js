// Files whose values must not reach the model: `.env` and its variants, and `.models` (the Models
// menu's models and API keys, JSON; 2026-12-13).
//
// 2026-11-28: looking for the model name, the assistant read `.env` through source_read and the
// whole file — six API keys and secrets — became a tool result, stored with the conversation and,
// on the Claude backend, sent to Anthropic. The file's structure (which variables exist, the
// comments) is useful and stays readable; the values are replaced.
//
// Scope: source_read only. A shell command or a Python script can still open the file — those run
// behind the approval prompt (or Autorun) and cannot be filtered by name.

import { basename } from 'path';

const TEMPLATE_SUFFIX = /\.(example|sample|template|dist|defaults)$/i;

/** `.models` and the temporary file it is written through (`.models.tmp-*`). */
export function isModelsFile(filePath) {
  const name = basename(String(filePath || ''));
  return name === '.models' || name.startsWith('.models.tmp-');
}

/** `.env`, `.env.local`, `prod.env`, `.envrc`, `.models` — not `.env.example` and the like. */
export function isSecretFile(filePath) {
  const name = basename(String(filePath || ''));
  if (!name || TEMPLATE_SUFFIX.test(name)) return false;
  return /^\.env(\..+)?$/i.test(name) || /\.env$/i.test(name) || name === '.envrc' || isModelsFile(name);
}

export const HIDDEN = '<hidden>';
export const REDACTION_NOTE = `Values in this file are hidden (${HIDDEN}): it holds keys and passwords. Variable names and comments are shown as they are; an empty value is shown empty. For the model, hardware and speed in use call llm_status.`;
export const MODELS_NOTE = `This is the Models menu's file: the API keys in it are hidden (${HIDDEN}); the models' settings are shown. Models and keys are changed in the Models menu, not here. For the model in use call llm_status.`;

/** The note that goes with a redacted file. */
export function redactionNote(filePath) {
  return isModelsFile(filePath) ? MODELS_NOTE : REDACTION_NOTE;
}

/** The redacted text of a secret file (isSecretFile): `.models` as JSON, the rest as `.env`. */
export function redactSecretFile(filePath, content) {
  return isModelsFile(filePath) ? redactModels(content) : redactEnv(content);
}

// `.models` values that are settings, not secrets: shown. Everything else — a key's `value`, a key
// written as a plain string, a field a hand edit added — is hidden.
const MODELS_SHOWN = new Set(['version', 'active', 'id', 'name', 'kind', 'url', 'model', 'secret', 'added', 'sentTo']);
const LOOKS_LIKE_KEY = /\b(sk-[A-Za-z0-9_-]{8,}|[A-Za-z0-9_-]{32,})/;

/**
 * `.models` with every string value hidden but the settings (MODELS_SHOWN), and any of those that
 * looks like a key. Works on the text, not a parse: a file that is not valid JSON (a hand edit in
 * progress) is hidden the same way, and lines stay where they are (grep line numbers). Pure.
 */
export function redactModels(content) {
  let lastKey = null;
  return String(content ?? '').replace(/"((?:[^"\\\n]|\\.)*)"(\s*:)?/g, (whole, inner, colon) => {
    if (colon) { lastKey = inner; return whole; }                 // a property name: kept
    if (MODELS_SHOWN.has(lastKey) && !LOOKS_LIKE_KEY.test(inner)) return whole;
    return `"${HIDDEN}"`;
  });
}

/** Every `KEY=value` line keeps its key; a non-empty value becomes `<hidden>`. Comments are kept. */
export function redactEnv(content) {
  return String(content ?? '').split('\n').map(line => {
    const m = /^(\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*=)(.*)$/.exec(line);
    if (!m) return line;
    return m[2].trim() ? `${m[1]}${HIDDEN}` : line;
  }).join('\n');
}

/**
 * grep over the redacted text, so a pattern can neither print a value nor probe for one.
 * The pattern is the caller's extended regex; `(?i)` at the start is honored. A pattern JavaScript
 * cannot compile matches nothing here (the ordinary files are still searched by grep itself).
 */
export function grepRedacted(relPath, content, pattern) {
  let source = String(pattern || '');
  let flags = '';
  if (source.startsWith('(?i)')) { source = source.slice(4); flags = 'i'; }
  let re;
  try { re = new RegExp(source, flags); } catch { return []; }
  const out = [];
  redactSecretFile(relPath, content).split('\n').forEach((line, i) => {
    if (re.test(line)) out.push(`${relPath}:${i + 1}:${line}`);
  });
  return out;
}
