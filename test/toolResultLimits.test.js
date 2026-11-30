import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  summarizeTree, capToolResult, trimLargeToolResults, fitToolResultsToContext, MAX_TOOL_RESULT_CHARS, MAX_TREE_FILES,
} from '../src/services/toolResultLimits.js';

test('summarizeTree returns a small tree whole and a large one as layout + head + how to see more', () => {
  const small = summarizeTree(['./a.js', './src/b.js'], { root: '/r' });
  assert.deepEqual(small, { root: '/r', fileCount: 2, files: ['a.js', 'src/b.js'] });
  const big = [...Array(5000)].map((_, i) => `./src/${i % 7}/f${i}.c`).concat(['./README.md', './CMakeLists.txt', ...[...Array(2000)].map((_, i) => `./tools/t${i}.cpp`)]);
  const out = summarizeTree(big, { root: '/r' });
  assert.equal(out.fileCount, 7002);
  assert.equal(out.truncated, true);
  assert.equal(out.files.length, MAX_TREE_FILES);
  assert.equal(out.layout[0], '<root> (2 files)');
  assert.ok(out.layout.includes('src/ (5000 files)') && out.layout.includes('tools/ (2000 files)'));
  assert.match(out.note, /7002 files — only the first 300 are listed.*"path".*grep/);
  assert.ok(JSON.stringify(out).length < 20000, 'a 7K-file tree is now a few KB');
  assert.equal(summarizeTree(['./x.c'], { root: '/r', subdir: 'src' }).path, 'src');
});

test('capToolResult passes short results through and caps a runaway one with its head', () => {
  assert.equal(capToolResult('{"ok":true}'), '{"ok":true}');
  const huge = JSON.stringify({ files: [...Array(20000)].map((_, i) => `path/to/file${i}.c`) });
  const capped = JSON.parse(capToolResult(huge));
  assert.equal(capped._truncated, true);
  assert.equal(capped.originalChars, huge.length);
  assert.ok(capped.head.length > MAX_TOOL_RESULT_CHARS * 0.6 && capped.head.length <= MAX_TOOL_RESULT_CHARS, `head ${capped.head.length}`);
  assert.equal(capped.keptChars, capped.head.length);
  assert.ok(JSON.stringify(capped).length <= MAX_TOOL_RESULT_CHARS + 400, 'the envelope itself respects the ceiling, quotes escaped and all');
  assert.equal(capToolResult('abc', 2).includes('"keptChars":2'), true);
});

const toolMsg = (n) => ({ role: 'user', content: `Tool "x" result: ${'y'.repeat(n)}` });

test('trimLargeToolResults cuts every oversized tool result, newest included, and nothing else', () => {
  const msgs = [{ role: 'system', content: 's'.repeat(5000) }, toolMsg(100), toolMsg(9000), { role: 'assistant', content: 'a'.repeat(5000) }, toolMsg(7000)];
  const freed = trimLargeToolResults(msgs, 1000);
  const prefix = 'Tool "x" result: '.length;
  assert.equal(freed, (9000 + prefix - 1000) + (7000 + prefix - 1000));
  assert.equal(msgs[0].content.length, 5000, 'system untouched');
  assert.equal(msgs[3].content.length, 5000, 'assistant untouched');
  assert.equal(msgs[1].content.length, 'Tool "x" result: '.length + 100, 'small result untouched');
  assert.match(msgs[2].content, /… \[8017 chars trimmed to fit the context\]$/);
});

test('fitToolResultsToContext shrinks until the counter says the prompt fits', async () => {
  const count = async (m) => Math.ceil(m.reduce((n, x) => n + x.content.length, 0) / 4);
  const msgs = [{ role: 'system', content: 's'.repeat(2000) }, toolMsg(50000), toolMsg(50000), toolMsg(400000)];
  const before = await count(msgs);
  assert.ok(before > 100000);
  const fit = await fitToolResultsToContext(msgs, { count, target: 10000, trimOld: (m) => 0 });
  assert.ok(fit.promptTokens <= 10000, `fits: ${fit.promptTokens}`);
  assert.ok(fit.passes >= 1 && fit.freed > 400000);
  // already fitting: no pass, nothing trimmed
  const small = [toolMsg(100)];
  const noop = await fitToolResultsToContext(small, { count, target: 10000 });
  assert.deepEqual([noop.passes, noop.freed], [0, 0]);
});

// --- 2026-11-30: page-only keys and the ceiling; reading a file in parts ---

test('serializeToolResult caps what the model reads and keeps page-only keys outside the cap', async () => {
  const { serializeToolResult, UI_ONLY_KEYS } = await import('../src/services/toolResultLimits.js');
  // small results are plain JSON
  assert.equal(serializeToolResult({ ok: true, _diff: 'x' }), '{"ok":true,"_diff":"x"}');
  // the write that started this: small facts, a diff over the ceiling
  const diff = '+line\n'.repeat(12000);
  const out = JSON.parse(serializeToolResult({ path: 'Blank.md', lines: 314, size: 32733, _diff: diff }));
  assert.equal(out._truncated, undefined);
  assert.equal(out.path, 'Blank.md');
  assert.equal(out._diff, diff);
  // what the loops hand to the model after their strip
  const { _diff, ...forModel } = out;
  assert.ok(JSON.stringify(forModel).length < 100);
  // a result too big even without its page-only keys: capped, the diff still on the outside
  const big = JSON.parse(serializeToolResult({ content: 'x'.repeat(80000), _diff: 'd', _images: ['i'] }));
  assert.equal(big._truncated, true);
  assert.equal(big._diff, 'd');
  assert.deepEqual(big._images, ['i']);
  assert.ok(!big.head.includes('_diff'));
  const { _diff: d2, _images, ...bigForModel } = big;
  assert.ok(JSON.stringify(bigForModel).length <= MAX_TOOL_RESULT_CHARS + 400);
  // no page-only keys, arrays, strings: the plain cap
  assert.equal(JSON.parse(serializeToolResult({ content: 'x'.repeat(80000) }))._truncated, true);
  assert.equal(JSON.parse(serializeToolResult(['x'.repeat(80000)]))._truncated, true);
  assert.equal(serializeToolResult(undefined), '');
  assert.ok(UI_ONLY_KEYS.includes('_diff'));
});

test('readSlice returns whole lines and names the call for the next part', async () => {
  const { readSlice } = await import('../src/services/toolResultLimits.js');
  // a small file is unchanged in shape
  assert.deepEqual(readSlice('a\nb\nc'), { lines: 3, content: 'a\nb\nc' });
  const text = Array.from({ length: 400 }, (_, i) => `line ${i + 1} ` + '.'.repeat(90)).join('\n');
  const first = readSlice(text);
  assert.equal(first.lines, 400);
  assert.equal(first.fromLine, 1);
  assert.ok(first.toLine > 100 && first.toLine < 400);
  assert.equal(first.truncated, true);
  assert.ok(first.content.endsWith('\n...[truncated]'));
  assert.ok(first.content.length <= 15000 + 20);
  assert.match(first.note, new RegExp(`"offset": ${first.toLine + 1}`));
  // following the note walks the whole file, no line lost or repeated
  const seen = [];
  let off = 1;
  for (let guard = 0; guard < 20; guard++) {
    const part = readSlice(text, { offset: off });
    seen.push(...part.content.replace(/\n\.\.\.\[truncated\]$/, '').split('\n'));
    if (part.toLine === undefined || part.toLine >= part.lines) break;
    off = part.toLine + 1;
  }
  assert.equal(seen.join('\n'), text);
  // the last part is not marked truncated
  const last = readSlice(text, { offset: 390 });
  assert.equal(last.fromLine, 390);
  assert.equal(last.toLine, 400);
  assert.equal(last.truncated, undefined);
  assert.equal(last.note, undefined);
  // offset + limit, numbers as strings
  const mid = readSlice(text, { offset: '10', limit: '5' });
  assert.equal(mid.content.split('\n').length, 5);
  assert.ok(mid.content.startsWith('line 10 '));
  assert.equal(mid.truncated, undefined);
  assert.match(mid.note, /"offset": 15/);
  // nonsense values fall back, an offset past the end gives the last line
  assert.deepEqual(readSlice('a\nb', { offset: 'x', limit: -3 }), { lines: 2, content: 'a\nb' });
  assert.equal(readSlice('a\nb', { offset: 99 }).content, 'b');
  // one line longer than the allowance
  const long = readSlice('x'.repeat(40000) + '\nend');
  assert.equal(long.toLine, 1);
  assert.equal(long.truncated, true);
  assert.match(long.note, /longer than 15000/);
  assert.match(long.note, /"offset": 2/);
});

test('grepScope: a path limits the search to that file or directory', async () => {
  const { grepScope } = await import('../src/tools/plugin-source.js');
  const all = ['Blank.md', 'CLAUDE.md', 'notes.txt', 'src/a.js', 'src/tools/b.js', 'srcx/c.js'];
  assert.deepEqual(grepScope(all, undefined), { files: all });
  assert.deepEqual(grepScope(all, './Blank.md'), { files: ['Blank.md'], file: true, path: 'Blank.md' });
  assert.deepEqual(grepScope(all, 'src/').files, ['src/a.js', 'src/tools/b.js']);
  assert.equal(grepScope(all, 'notes.txt').file, true);
  const miss = grepScope(all, 'nope.md');
  assert.deepEqual(miss.files, []);
  assert.match(miss.error, /nothing was searched/);
});
