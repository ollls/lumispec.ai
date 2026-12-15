// #37 (2026-12-14): an agent whose folder has a wiki/ is told about it (the wiki plugin's guidance
// reaches the chat's prompt only). Only for agents that can read it, never for one that builds it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { wikiSection, hasWikiAt, buildAgentPrompt, normalizeAgent, WIKI_LINE } from '../src/services/agentLoop.js';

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
