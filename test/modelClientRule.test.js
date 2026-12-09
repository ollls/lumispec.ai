// The rule of the ModelClient migration (modelclient.md, "Rule: never ask which model it is —
// call the method"): no code outside src/services/models/ asks what kind of model it talks to and
// branches on the answer. Every difference between model types is a method or property of the
// client (promptRules(), dataRecipient, contextLimit(), toolFormat(), …); `kind` and `label` are
// for display and logging only.
//
// This test scans src/ (server and frontend) and fails naming file, line and rule. If it fails on
// new code, the missing piece is a client method — not an entry in ALLOWED.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC = join(ROOT, 'src');
const KINDS = '(?:claude|llama|openai)';

const RULES = [
  { id: 'backend-config', why: 'reads config.llm.backend (only clientFor() and the backend switch route may)',
    re: /\bconfig\.llm\??\.backend\b/ },
  { id: 'claude-config', why: 'reads config.claude (Claude settings belong to ClaudeClient)',
    re: /\bconfig\.claude\b/ },
  { id: 'kind-compare', why: 'compares with a model kind name',
    re: new RegExp(`(?:===|!==|==|!=)\\s*['"\`]${KINDS}['"\`]|['"\`]${KINDS}['"\`]\\s*(?:===|!==|==|!=)`) },
  { id: 'kind-case', why: 'switches on a model kind name',
    re: new RegExp(`\\bcase\\s+['"\`]${KINDS}['"\`]`) },
  { id: 'kind-match', why: 'matches a string against a model kind name',
    re: new RegExp(`\\.(?:includes|startsWith|endsWith)\\(\\s*['"\`]${KINDS}`) },
  { id: 'kind-regex', why: 'tests a regex naming a hosted model or provider',
    re: /\/[^/\n]*\b(?:claude|anthropic|openai)\b[^/\n]*\/[gimsuy]*\.test\(/i },
  { id: 'backend-compare', why: 'compares a backend value',
    re: /\bbackend\s*(?:===|!==|==|!=)|(?:===|!==|==|!=)\s*[\w.?]*\bbackend\b/ },
];

// Where a rule does not apply. `pending` entries name the phase that removes them.
const ALLOWED = [
  { file: 'src/routes/health.js', rules: ['backend-config'], why: 'the backend switch route sets and reports config.llm.backend' },
  { file: 'src/routes/health.js', rules: ['claude-config', 'kind-compare'], pending: 'phase 4: pingBackend() and LLM_BACKENDS become client.ping() / configured() / label' },
];

const SKIP_DIRS = [join('src', 'services', 'models'), join('src', 'public', 'lib')];

function sourceFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const rel = relative(ROOT, p);
    if (SKIP_DIRS.some(d => rel === d || rel.startsWith(d + sep))) continue;
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (/\.(?:js|mjs|html)$/.test(name)) out.push(p);
  }
  return out;
}

/** The code part of a line: comment lines dropped, a trailing ` // comment` cut (URLs have no space before //). */
function codeOf(line) {
  if (/^\s*(?:\/\/|\/\*|\*)/.test(line)) return '';
  return line.replace(/\s\/\/\s.*$/, '');
}

/** Rule ids a line breaks. Pure. */
export function violations(line) {
  const code = codeOf(line);
  return code ? RULES.filter(r => r.re.test(code)).map(r => r.id) : [];
}

function allowed(file, rule) {
  return ALLOWED.some(a => a.file === file && a.rules.includes(rule));
}

test('the scanner catches what the rule forbids and passes what it allows', () => {
  const bad = {
    "if (config.llm.backend === 'claude') x();": ['backend-config', 'kind-compare', 'backend-compare'],
    'const b = config.llm?.backend;': ['backend-config'],
    'const key = config.claude.apiKey;': ['claude-config'],
    "if (client.kind === 'claude') rules += X;": ['kind-compare'],
    "if ('llama' !== model.kind) return;": ['kind-compare'],
    'if (kind == `openai`) y();': ['kind-compare'],
    "  case 'claude': return 1;": ['kind-case'],
    "if (model.model.startsWith('claude-')) z();": ['kind-match'],
    "if (/^claude-/.test(id)) z();": ['kind-regex'],
    'if (d.backend !== mine) w();': ['backend-compare'],
    'const same = x === r.backend;': ['backend-compare'],
  };
  for (const [line, ids] of Object.entries(bad)) assert.deepEqual(violations(line), ids, line);
  const good = [
    "if (env.kind === 'missing') return;",               // not a model kind
    "clientFor({ kind: 'llama' }).noteProps(props);",    // targeting a client is fine
    "// if (config.llm.backend === 'claude') — the old way",
    " * compared with backend === 'claude' before 2026-12-09",
    "const url = 'https://api.anthropic.com/v1/messages'; // claude === nothing",
    "rec.backend = model.kind;",                          // logging the kind is fine
    "if (/llama-server/i.test(line)) hit();",             // the process, not a model kind
  ];
  for (const line of good) assert.deepEqual(violations(line), [], line);
});

test('no code outside services/models/ asks which model it is', () => {
  const found = [];
  for (const path of sourceFiles(SRC)) {
    const file = relative(ROOT, path).split(sep).join('/');
    readFileSync(path, 'utf8').split('\n').forEach((line, i) => {
      for (const id of violations(line)) {
        if (!allowed(file, id)) found.push(`${file}:${i + 1} [${id}] ${RULES.find(r => r.id === id).why}: ${line.trim().slice(0, 140)}`);
      }
    });
  }
  assert.deepEqual(found, [], `\nCall a client method instead (modelclient.md, "Rule: never ask which model it is"):\n${found.join('\n')}\n`);
});

test('every allowance still matches something (stale entries are removed, pending ones done)', () => {
  for (const a of ALLOWED) {
    const text = readFileSync(join(ROOT, a.file), 'utf8');
    const used = text.split('\n').some(line => violations(line).some(id => a.rules.includes(id)));
    assert.ok(used, `${a.file} ${a.rules.join(', ')}: allowed but no longer needed — remove it from ALLOWED`);
  }
});
