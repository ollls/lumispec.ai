// Files whose values must not reach the model: `.env` and its variants.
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

/** `.env`, `.env.local`, `prod.env`, `.envrc` — not `.env.example` and the like. */
export function isSecretFile(filePath) {
  const name = basename(String(filePath || ''));
  if (!name || TEMPLATE_SUFFIX.test(name)) return false;
  return /^\.env(\..+)?$/i.test(name) || /\.env$/i.test(name) || name === '.envrc';
}

export const HIDDEN = '<hidden>';
export const REDACTION_NOTE = `Values in this file are hidden (${HIDDEN}): it holds keys and passwords. Variable names and comments are shown as they are; an empty value is shown empty. For the model, hardware and speed in use call llm_status.`;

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
  redactEnv(content).split('\n').forEach((line, i) => {
    if (re.test(line)) out.push(`${relPath}:${i + 1}:${line}`);
  });
  return out;
}
