// PROJECT.md (2026-12-15): the project's briefing, delivered to every agent that works with the
// project's files. 2026-12-16: it is their one way into the project's knowledge — the "## The
// project's wiki" section (#37, grep wiki/ first) is gone — and a long page is given in outline:
// opening, Commands and Rules as written, every other section by its heading and line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { buildAgentPrompt, normalizeAgent, projectPageSection, projectPageAt, pageOutline, PROJECT_PAGE_CHARS } from '../src/services/agentLoop.js';

const describe = () => ({ lines: '- source_read: Read.', missing: [] });

test('projectPageSection: the page in full for an agent with source_read; nothing without it or without a page', () => {
  const page = '# kv\nA key/value server.\n\n## Commands\n- make test';
  const out = projectPageSection({ tools: ['source_read'] }, page);
  assert.match(out, /^\n\n## The project \(PROJECT\.md\)\n/);
  assert.ok(out.endsWith(page), 'whole, as written');
  assert.match(out, /Where it and the code disagree, the code is right/);
  assert.equal(projectPageSection({ tools: ['web_fetch'] }, page), '', 'does not work with the files');
  assert.equal(projectPageSection({ tools: ['source_read'] }, '  '), '');
});

const rules = (n) => Array.from({ length: n }, (_, i) => `- rule ${i}`).join('\n');
const longPage = () => [
  '# kv', 'A key/value server.', '',                    // 1-3
  '## Commands', '- make test', '',                       // 4-6
  '## Where things are', '- src/: the server', '```', '## not a heading', '```', '',   // 7-12
  '## Rules', rules(5), '',                               // 13-18
  '## Docs by topic', ...Array.from({ length: 400 }, (_, i) => `- docs/d${i}.md — topic ${i} ${'x'.repeat(20)}`), '',
  '### Old docs', '- none', '',
  '## Notes (by hand)', 'mine',
].join('\n') + '\n';

test('pageOutline: opening, Commands and Rules as written; other sections and their ### by heading and file line; fences are text', () => {
  const page = longPage();
  const lines = page.split('\n');
  const at = (h) => lines.indexOf(h) + 1;
  const o = pageOutline(page);
  assert.ok(o.startsWith('# kv\nA key/value server.\n\n## Commands\n- make test\n\n## Where things are (line 7)\n## Rules\n- rule 0'));
  assert.ok(o.includes(`- rule 4\n\n## Docs by topic (line ${at('## Docs by topic')})\n### Old docs (line ${at('### Old docs')})\n## Notes (by hand) (line ${at('## Notes (by hand)')})`));
  assert.ok(o.endsWith(`## Notes (by hand) (line ${at('## Notes (by hand)')})`));
  assert.doesNotMatch(o, /src\/: the server|not a heading|docs\/d1\.md|mine/, 'bodies of other sections and fenced text are left out');
});

test('projectPageSection: a long page is given in outline, said so, with how to read the rest', () => {
  const page = longPage();
  assert.ok(page.length > PROJECT_PAGE_CHARS);
  const out = projectPageSection({ tools: ['source_read'] }, page);
  assert.match(out, /It is [\d,]+ characters, too long to give here whole: its opening and its "Commands" and "Rules" sections are below as written/);
  assert.match(out, /read it with source_read \(PROJECT\.md, "offset": that line\)/);
  assert.ok(out.endsWith(pageOutline(page)));
  // Commands and Rules themselves too long: held to the same limit, the cut said
  const huge = `# big\n\n## Rules\n${Array.from({ length: 500 }, (_, i) => `- rule ${i} ${'x'.repeat(20)}`).join('\n')}\n`;
  const cut = projectPageSection({ tools: ['source_read'] }, huge);
  assert.ok(cut.length < PROJECT_PAGE_CHARS + 600);
  assert.match(cut, /- rule \d+ x{20}\n\n\[… cut at 6,000 characters: read PROJECT\.md for the rest\]$/, 'cut after a whole line');
});

test('projectPageAt and buildAgentPrompt: PROJECT.md reaches the prompt; no wiki section, wiki or not', () => {
  const d = mkdtempSync(join(tmpdir(), 'project-page-'));
  try {
    assert.equal(projectPageAt(d), '');
    writeFileSync(join(d, 'PROJECT.md'), '# demo\nThe demo project.\n');
    mkdirSync(join(d, 'wiki'));
    assert.equal(projectPageAt(d), '# demo\nThe demo project.\n');
    const agent = normalizeAgent({ name: 'Coder', prompt: 'You code.', tools: ['source_read'] });
    const { prompt } = buildAgentPrompt(agent, { describe, projectPage: projectPageAt(d) });
    assert.match(prompt, /## The project \(PROJECT\.md\)[\s\S]*The demo project\./);
    assert.doesNotMatch(prompt, /project's wiki|grep wiki\//);
  } finally { rmSync(d, { recursive: true, force: true }); }
});
