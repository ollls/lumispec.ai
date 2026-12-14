// source_edit's answer when old_string is found nowhere (services/editMatch.js). Cases from
// mdcheck run 27 (2026-12-12): old_string escaped twice, a line changed by another commit since
// the agent read the file, "…" sent where the source has "…".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { noMatchHelp, unescapeOnce, looksEscapedTwice } from '../src/services/editMatch.js';
import { executeTool, loadPlugins } from '../src/tools/index.js';
import agentsPlugin from '../src/tools/plugin-agents.js';

const HELP = [
  'const help = `',
  '  With --json and --max-report 2:',
  '    {',
  '      "files": 3,',
  '      "omitted": 3,',
  '      "problems": []',
  '    }',
  '`;',
].join('\n');

const REPORT = [
  'export function formatText(summary, { cwd, maxReport }) {',
  '  let out = "";',
  '  for (const p of printed) {',
  '    out += `${p.file}\\n`;',
  '  }',
  '  if (k > 0 && maxReport !== undefined) {',
  '    out += `\\u2026 and ${k} more\\n`;',
  '  }',
  '  return out;',
  '}',
].join('\n');

test('escaped twice: named as such, with the line where the text really is; nothing is guessed', () => {
  const sent = '    {\\n      \\"files\\": 3,\\n      \\"omitted\\": 3,';
  assert.ok(looksEscapedTwice(sent));
  assert.equal(unescapeOnce(sent), '    {\n      "files": 3,\n      "omitted": 3,');
  const h = noMatchHelp(HELP, sent);
  assert.equal(h.error, 'No match found for old_string');
  assert.equal(h.escapedTwice, true);
  assert.equal(h.foundAtLine, 3);
  assert.match(h.hint, /escaped twice.*real line breaks, plain quotes/);
});

test('a text with a real line break or no escapes is never taken for escaped twice', () => {
  assert.ok(!looksEscapedTwice('a\nb \\n'));
  assert.ok(!looksEscapedTwice('plain text'));
  assert.ok(looksEscapedTwice('say \\"hi\\"'));
});

test('a line changed since the agent read it: the nearest place, numbered, and the first difference', () => {
  const sent = ['  for (const p of printed) {', '    out += `${p.file}\\n`;', '  }', '  if (k > 0) {', '    out += `… and ${k} more\\n`;', '  }'].join('\n');
  const h = noMatchHelp(REPORT, sent);
  assert.equal(h.differs.line, 6);
  assert.match(h.differs.file, /if \(k > 0 && maxReport/);
  assert.match(h.differs.sent, /if \(k > 0\) \{/);
  assert.equal(h.nearest.fromLine, 1);
  assert.match(h.nearest.text, /^ 7:     out \+= `\\u2026 and/m, 'the line as the file has it is shown');
  assert.match(h.hint, /line 6: the file has/);
});

test('no line in common: the line most like the first one sent, where the two part', () => {
  const h = noMatchHelp(REPORT, '    out += `… and ${k} more\\n`;');
  assert.equal(h.differs.line, 7);
  assert.match(h.differs.file, /\\u2026/);
  assert.match(h.differs.sent, /…/);
});

test('a text that starts or ends mid-line still lines up', () => {
  const h = noMatchHelp(REPORT, 'of printed) {\n    out += `${p.name}\\n`;');
  assert.equal(h.differs.line, 4);
});

test('nothing close: says so, shows nothing', () => {
  const h = noMatchHelp(REPORT, 'completely unrelated words here');
  assert.equal(h.nearest, undefined);
  assert.match(h.hint, /Nothing in the file is close/);
});

test('source_edit answers with it, and the file is untouched', async () => {
  const root = mkdtempSync(join(tmpdir(), 'editmatch-'));
  writeFileSync(join(root, 'r.js'), REPORT);
  await loadPlugins();
  // The chat's own call: Agents only, if it is on in this machine's settings, would withhold it.
  // Off in memory for this call (nothing saved), then the saved setting again.
  await agentsPlugin.configChanged({ agentsOnly: false });
  let r;
  try {
    r = JSON.parse(await executeTool('source_edit', { path: 'r.js', old_string: '  if (k > 0) {', new_string: 'x' }, { projectDir: root, autorun: true, confirmFn: async () => true }));
  } finally {
    await agentsPlugin.beforeCard();
  }
  assert.equal(r.error, 'No match found for old_string');
  assert.equal(r.differs.line, 6);
  assert.equal(readFileSync(join(root, 'r.js'), 'utf-8'), REPORT);
});
