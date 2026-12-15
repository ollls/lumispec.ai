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

// #53 (runb02, 2026-12-15): the git listing skipped nothing, and the project's agents are committed
// in .lumispec/agents — 7 of the wiki's 8 entries were agent prompts.
test('wiki_scan skips the same folders with git as without: the agents\' .lumispec included', async () => {
  const { execSync } = await import('child_process');
  const { skipIgnoredDirs } = await import('../src/tools/plugin-wiki.js');
  assert.deepEqual(skipIgnoredDirs(['README.md', '.lumispec/agents/lead.md', 'docs/node_modules/x.md', '.venv/lib/pkg/README.md', 'docs/build.md', 'a/b/c.md']), ['README.md', 'docs/build.md', 'a/b/c.md'], 'a folder name, never a file name');
  for (const git of [true, false]) {
    const dir = temp();
    mkdirSync(join(dir, '.lumispec', 'agents'), { recursive: true });
    writeFileSync(join(dir, '.lumispec', 'agents', 'lead.md'), '# lead\n');
    writeFileSync(join(dir, 'README.md'), '# readme\n');
    if (git) execSync('git init -q && git add -A', { cwd: dir });
    const r = await wiki.tools.wiki_scan.execute({}, { projectDir: dir });
    assert.deepEqual(r.fileEntries.map(e => e.path), ['README.md'], git ? 'git listing' : 'find fallback');
  }
});

// 2026-12-15: the wiki describes the folder as it is on disk — git only says what to leave out.
test('wiki_scan in a repository: an uncommitted new document is listed, an ignored one is not, a deleted one is an orphan', async () => {
  const { execSync } = await import('child_process');
  const dir = temp();
  writeFileSync(join(dir, 'README.md'), '# readme\n');
  writeFileSync(join(dir, 'gone.md'), '# gone\n');
  writeFileSync(join(dir, '.gitignore'), 'scratch/\n');
  execSync('git init -q && git add -A && git -c user.email=t@t -c user.name=t commit -qm init', { cwd: dir });
  mkdirSync(join(dir, 'docs')); writeFileSync(join(dir, 'docs', 'new.md'), '# new, not committed\n');
  mkdirSync(join(dir, 'scratch')); writeFileSync(join(dir, 'scratch', 'notes.md'), '# ignored\n');
  mkdirSync(join(dir, 'wiki')); writeFileSync(join(dir, 'wiki', 'gone.md'), '---\nsource: file:gone.md\nlast_updated: 2026-01-01T00:00:00.000Z\n---\nGone.\n');
  execSync('rm gone.md', { cwd: dir });
  const r = await wiki.tools.wiki_scan.execute({}, { projectDir: dir });
  assert.deepEqual(r.fileEntries.map(e => e.path).sort(), ['README.md', 'docs/new.md']);
  assert.ok(r.orphans.some(o => String(o.path || o.wikiPath || o).includes('gone.md')), 'its entry is an orphan');
});

// wiki_remove (2026-12-15): orphans go without git; nothing but an orphan can be removed.
test('wiki_remove: removes an orphan without git, and the folders it leaves empty; refuses a live entry, a source file, a path outside', async () => {
  const { existsSync } = await import('fs');
  const dir = temp();
  writeFileSync(join(dir, 'README.md'), '# readme\n');
  mkdirSync(join(dir, 'wiki', 'old', 'deep'), { recursive: true });
  writeFileSync(join(dir, 'wiki', 'README.md'), '---\nsource: file:README.md\nlast_updated: 2099-01-01T00:00:00.000Z\n---\nReadme.\n');
  writeFileSync(join(dir, 'wiki', 'old', 'deep', 'gone.md'), '---\nsource: file:old/deep/gone.md\nlast_updated: 2026-01-01T00:00:00.000Z\n---\nGone.\n');
  const ctx = { projectDir: dir };
  assert.match((await wiki.tools.wiki_remove.execute({ path: 'wiki/README.md' }, ctx)).error, /Not an orphan/);
  assert.match((await wiki.tools.wiki_remove.execute({ path: 'README.md' }, ctx)).error, /Not an orphan/);
  assert.match((await wiki.tools.wiki_remove.execute({ path: '../x.md' }, ctx)).error, /Not an orphan/);
  assert.ok(existsSync(join(dir, 'wiki', 'README.md')) && existsSync(join(dir, 'README.md')));
  const r = await wiki.tools.wiki_remove.execute({ path: 'wiki/old/deep/gone.md' }, ctx);
  assert.deepEqual(r, { removed: 'wiki/old/deep/gone.md', source: 'file:old/deep/gone.md' });
  assert.equal(existsSync(join(dir, 'wiki', 'old')), false, 'empty folders go');
  assert.equal(existsSync(join(dir, 'wiki')), true, 'wiki/ stays');
  assert.deepEqual((await wiki.tools.wiki_scan.execute({}, ctx)).orphans, []);
});
