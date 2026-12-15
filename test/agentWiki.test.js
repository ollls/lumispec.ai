// #37 (2026-12-14): an agent whose folder has a wiki/ is told about it (the wiki plugin's guidance
// reaches the chat's prompt only). Only for agents that can read it, never for one that builds it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { wikiSection, hasWikiAt, buildAgentPrompt, normalizeAgent, WIKI_LINE, projectPageSection, projectPageAt, PROJECT_PAGE_CHARS } from '../src/services/agentLoop.js';

const dirs = [];
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));
const describe = (names) => ({ lines: names.map(n => `- ${n}: does ${n}.`).join('\n'), missing: [], tools: names.map(name => ({ name, parameters: {} })) });

test('wikiSection: with a wiki and source_read; not without either; never for the Wiki agent', () => {
  assert.equal(wikiSection({ tools: ['source_read'] }, true), WIKI_LINE);
  assert.equal(wikiSection({ tools: ['source_read'] }, false), '');
  assert.equal(wikiSection({ tools: ['web_fetch'] }, true), '', 'cannot read it');
  assert.equal(wikiSection({ tools: ['wiki_scan', 'wiki_index', 'source_read'] }, true), '', 'it builds the wiki');
  assert.match(WIKI_LINE, /grep wiki\/ for it \(source_read\)/);
  assert.match(WIKI_LINE, /where they disagree, the code is right/);
});

test('hasWikiAt: a wiki/ folder, not a file of that name, not a missing folder', () => {
  const d = mkdtempSync(join(tmpdir(), 'agent-wiki-')); dirs.push(d);
  assert.equal(hasWikiAt(d), false);
  writeFileSync(join(d, 'wiki'), 'x');
  assert.equal(hasWikiAt(d), false);
  rmSync(join(d, 'wiki'));
  mkdirSync(join(d, 'wiki'));
  assert.equal(hasWikiAt(d), true);
  assert.equal(hasWikiAt(''), false);
});

test('the agent\'s prompt carries it after the folder section, only with a wiki', () => {
  const agent = normalizeAgent({ name: 'Planner', prompt: 'You plan.', tools: ['source_read'] });
  assert.match(buildAgentPrompt(agent, { describe, hasWiki: true }).prompt, /## The project's wiki\nThis project has a wiki/);
  assert.doesNotMatch(buildAgentPrompt(agent, { describe }).prompt, /project's wiki/);
});

// PROJECT.md (2026-12-15): delivered in full to every agent that works with the project's files.
test('projectPageSection: the page in full for an agent with source_read; nothing without it or without a page; long pages cut at a line', () => {
  const page = '# kv\nA key/value server.\n\n## Commands\n- make test';
  const out = projectPageSection({ tools: ['source_read'] }, page);
  assert.match(out, /^\n\n## The project \(PROJECT\.md\)\n/);
  assert.ok(out.endsWith(page), 'whole, as written');
  assert.match(out, /Where it and the code disagree, the code is right/);
  assert.equal(projectPageSection({ tools: ['web_fetch'] }, page), '', 'does not work with the files');
  assert.equal(projectPageSection({ tools: ['source_read'] }, '  '), '');
  const long = Array.from({ length: 400 }, (_, i) => `- rule ${i} ${'x'.repeat(20)}`).join('\n');
  const cut = projectPageSection({ tools: ['source_read'] }, long);
  assert.ok(cut.length < PROJECT_PAGE_CHARS + 300);
  assert.match(cut, /\[… cut at 6,000 characters: read PROJECT\.md for the rest\]$/);
  assert.match(cut, /- rule \d+ x{20}\n\n\[… cut/, 'cut after a whole line');
});

test('projectPageAt and buildAgentPrompt: PROJECT.md in the agent\'s folder reaches its prompt', () => {
  const d = mkdtempSync(join(tmpdir(), 'project-page-'));
  try {
    assert.equal(projectPageAt(d), '');
    writeFileSync(join(d, 'PROJECT.md'), '# demo\nThe demo project.\n');
    assert.equal(projectPageAt(d), '# demo\nThe demo project.\n');
    const agent = normalizeAgent({ name: 'Coder', prompt: 'You code.', tools: ['source_read'] });
    const { prompt } = buildAgentPrompt(agent, { describe: () => ({ lines: '- source_read: Read.', missing: [] }), projectPage: projectPageAt(d) });
    assert.match(prompt, /## The project \(PROJECT\.md\)[\s\S]*The demo project\./);
  } finally { rmSync(d, { recursive: true, force: true }); }
});
