import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import config from '../src/config.js';
import plugin, { sourceReadAction } from '../src/tools/plugin-source.js';

const read = plugin.tools.source_read.execute;

test('source_read: a folder or "tree" given as a path lists files instead of failing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'srcread-'));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'a.js'), 'a\n');
  writeFileSync(join(root, 'README.md'), 'r\n');
  const saved = config.sourceDir;
  config.sourceDir = root;
  try {
    for (const args of [{ path: 'src' }, { action: 'read', path: 'src/' }]) {
      const out = await read(args);
      assert.equal(out.error, undefined, JSON.stringify(args));
      assert.match(JSON.stringify(out), /src\/a\.js/);
      assert.match(out.note, /"src\/?" is a folder: here are its files/);
    }
    for (const p of ['tree', '.', './', '/']) {
      const out = await read({ path: p });
      assert.equal(out.error, undefined, p);
      assert.match(JSON.stringify(out), /README\.md/, p);
    }
    assert.match((await read({ path: 'tree' })).note, /"tree" is an action, not a path/);
    // A real file still reads, a missing one is still an error.
    assert.match(JSON.stringify(await read({ path: 'README.md' })), /"r\\n"|"r"/);
    assert.match((await read({ path: 'nope.js' })).error, /File not found/);
  } finally {
    config.sourceDir = saved;
  }
});

test('source_read: the file `reads` declares is the one the call reads, named action or not (mdcheck run 23)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'srcread-'));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'a.js'), 'const marker = 1;\n');
  const reads = plugin.tools.source_read.reads;
  const saved = config.sourceDir;
  config.sourceDir = root;
  try {
    const cases = [
      [{ action: 'read', path: 'src/a.js' }, 'read', 'src/a.js'],
      [{ path: 'src/a.js' }, 'read', 'src/a.js'],                          // what the local model writes
      [{ action: 'grep', pattern: 'marker', path: 'src/a.js' }, 'grep', 'src/a.js'],
      [{ pattern: 'marker', path: 'src/a.js' }, 'read', 'src/a.js'],        // a path wins, as in execute
      [{ pattern: 'marker' }, 'grep', null],                               // the whole project: no one file
      [{}, 'tree', null],
      [{ action: 'tree', path: 'src' }, 'tree', null],
    ];
    for (const [args, action, file] of cases) {
      assert.equal(sourceReadAction(args), action, JSON.stringify(args));
      assert.equal(reads(args), file, JSON.stringify(args));
      const out = JSON.stringify(await plugin.tools.source_read.execute(args));
      if (action === 'read') assert.match(out, /const marker = 1/, JSON.stringify(args));     // the file's text
      if (action === 'grep') assert.match(out, /a\.js.*marker|marker.*a\.js/, JSON.stringify(args));
      if (action === 'tree') assert.doesNotMatch(out, /const marker/, JSON.stringify(args));
    }
  } finally {
    config.sourceDir = saved;
  }
});
