import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import config from '../src/config.js';
import plugin from '../src/tools/plugin-source.js';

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
