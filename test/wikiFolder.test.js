// The wiki tools work in the folder of the call (plugin-wiki.js getRoots): an agent's own folder —
// its workspace, or the project it is set to — else the chat's project. Before 2026-12-14 they always
// took config.sourceDir, so an agent in a workspace indexed and wrote the main project.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import config from '../src/config.js';
import wiki from '../src/tools/plugin-wiki.js';

const dirs = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), 'wiki-folder-')); dirs.push(d); return d; };
const saved = config.sourceDir;
after(() => { config.sourceDir = saved; dirs.forEach(d => rmSync(d, { recursive: true, force: true })); });

test('wiki_scan reads the agent\'s folder, not the chat\'s project', async () => {
  const project = temp(), agentDir = temp();
  writeFileSync(join(project, 'chat-only.md'), '# chat\n');
  writeFileSync(join(agentDir, 'agent-doc.md'), '# agent\n');
  config.sourceDir = project;
  const mine = await wiki.tools.wiki_scan.execute({}, { projectDir: agentDir });
  assert.deepEqual(mine.fileEntries.map(e => e.path), ['agent-doc.md']);
  const chat = await wiki.tools.wiki_scan.execute({}, {});
  assert.deepEqual(chat.fileEntries.map(e => e.path), ['chat-only.md'], 'no folder in the call: the chat\'s project');
});

test('wiki_index looks for the entry in the agent\'s folder', async () => {
  const project = temp(), agentDir = temp();
  writeFileSync(join(agentDir, 'doc.md'), '# doc\n');
  mkdirSync(join(agentDir, 'wiki'));
  writeFileSync(join(agentDir, 'wiki', 'doc.md'), '---\nsource: file:doc.md\n---\n');
  config.sourceDir = project;
  const r = await wiki.tools.wiki_index.execute({ path: 'doc.md' }, { projectDir: agentDir });
  assert.equal(r.skipped, true, 'its entry exists there (none in the chat\'s project)');
  assert.equal(r.wikiPath, join('wiki', 'doc.md'));
  assert.match((await wiki.tools.wiki_index.execute({ path: '../x.md' }, { projectDir: agentDir })).error, /escapes/);
});
