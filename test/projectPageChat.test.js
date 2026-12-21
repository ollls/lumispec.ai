// The chat's PROJECT.md toggle (2026-12-20): the project's briefing in the chat's system prompt.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import config from '../src/config.js';
import { getSystemPrompt } from '../src/tools/index.js';
import { chatProjectPageSection, PROJECT_PAGE_CHARS } from '../src/services/projectPage.js';
import { projectPageSection, projectPageAt } from '../src/services/agentLoop.js';
import { useTestModels, resetModels } from './helpers/models.js';

const saved = { sourceDir: config.sourceDir };
after(() => { resetModels(); config.sourceDir = saved.sourceDir; });

test('chatProjectPageSection: whole when short, outlined when long, empty without a page', () => {
  assert.equal(chatProjectPageSection(''), '');
  const short = chatProjectPageSection('# nc\n\n## Commands\nmake\n');
  assert.match(short, /^## The project \(PROJECT\.md\)\nThe current project's own briefing, given because the user turned PROJECT\.md on\./);
  assert.match(short, /## Commands\nmake/);
  // It counts as read (2026-12-21: with Cite on, the model reread README.md to "confirm" the page).
  assert.match(short, /It counts as read: answer questions about the project .* from it directly\./);
  assert.match(short, /with Cite on, such claims still need line citations/);
  assert.match(chatProjectPageSection(long0()), /It counts as read/);
  const long = '# p\n\n## Commands\nmake\n\n## Conventions\n' + 'x '.repeat(PROJECT_PAGE_CHARS) + '\n';
  const out = chatProjectPageSection(long);
  assert.match(out, /too long to give here whole/);
  assert.match(out, /## Conventions \(line 6\)/);
  assert.ok(out.length < PROJECT_PAGE_CHARS + 800);
});

function long0() { return '# p\n\n## Commands\nmake\n\n## Conventions\n' + 'x '.repeat(PROJECT_PAGE_CHARS) + '\n'; }

test('agents still get their own section, unchanged by the move', () => {
  const s = projectPageSection({ tools: ['source_read'] }, '# nc\n');
  assert.match(s, /^\n\n## The project \(PROJECT\.md\)\nThe project's own briefing, as it is in your folder\./);
});

test('getSystemPrompt: PROJECT.md only with the toggle on and a page; off → byte-identical', () => {
  useTestModels({ active: 'llama' });
  const d = mkdtempSync(join(tmpdir(), 'pmd-'));
  config.sourceDir = d;
  const base = getSystemPrompt({});
  assert.equal(getSystemPrompt({ projectMd: true }), base, 'no PROJECT.md: nothing added');
  writeFileSync(join(d, 'PROJECT.md'), '# nc\n\n## Rules\n- never X\n');
  assert.equal(projectPageAt(d).includes('never X'), true);
  assert.equal(getSystemPrompt({ projectMd: false }), base, 'off: byte-identical');
  const on = getSystemPrompt({ projectMd: true });
  assert.notEqual(on, base);
  const at = on.indexOf('## The project (PROJECT.md)');
  assert.ok(at > 0 && at < on.indexOf('## FINAL REMINDER'), 'before the final reminder');
  assert.equal(on.slice(0, at), base.slice(0, at), 'everything before it unchanged (KV prefix)');
});
