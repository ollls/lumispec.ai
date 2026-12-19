import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clipOutput, OUTPUT_MAX_CHARS, STDERR_MAX_CHARS } from '../src/services/toolResultLimits.js';
import { tagLineCount } from '../src/tools/index.js';

// A node:test TAP run like mdcheck's in run 18: ~100K chars, one failure in the middle,
// the totals at the very end.
function tapRun(n = 1500, failAt = 700) {
  const lines = ['TAP version 13'];
  for (let i = 1; i <= n; i++) {
    if (i === failAt) {
      lines.push(`not ok ${i} - --max-report=<n> syntax works (equals-separated)`);
      lines.push('  ---');
      lines.push("  error: 'Unexpected token \\'d\\', \"docs/a.md:1\" is not valid JSON'");
      lines.push('  location: \'/home/u/mdcheck/test/max-report-acceptance.test.js:212:3\'');
      lines.push('  ...');
    } else {
      lines.push(`ok ${i} - prints at most n broken links in the order reported (case ${i})`);
    }
  }
  lines.push(`1..${n}`, `# tests ${n}`, '# suites 68', `# pass ${n - 1}`, '# fail 1', '# cancelled 0', '# duration_ms 2183.1');
  return lines.join('\n') + '\n';
}

test('the limits stay 8,000 and 4,000', () => {
  assert.equal(OUTPUT_MAX_CHARS, 8000);
  assert.equal(STDERR_MAX_CHARS, 4000);
});

test('short output passes unchanged, and tagLineCount is as before', () => {
  assert.equal(clipOutput('a\nb\n'), 'a\nb\n');
  assert.equal(tagLineCount('one\ntwo\n'), 'one\ntwo\n');
  assert.equal(tagLineCount('1\n2\n3\n4\n'), '1\n2\n3\n4\n\n[4 lines total]');
});

test('a long test run keeps its start, the failure from the middle and the totals at the end', () => {
  const out = tapRun();
  assert.ok(out.length > 90000);
  const cut = tagLineCount(out);
  assert.ok(cut.length <= OUTPUT_MAX_CHARS, `${cut.length} chars`);
  assert.ok(cut.startsWith('TAP version 13\nok 1 - '));
  assert.match(cut, /not ok 700 - --max-report=<n> syntax works/);
  assert.match(cut, /error: 'Unexpected token/);
  assert.match(cut, /location: '.*max-report-acceptance\.test\.js:212:3'/);
  assert.match(cut, /# fail 1\n# cancelled 0\n# duration_ms 2183\.1\n$/);
  assert.match(cut, /# tests 1500/);
  const marker = cut.match(/output cut: (\d+) of (\d+) lines \((\d+) chars in all\)/);
  assert.ok(marker, 'a marker names the cut');
  assert.equal(Number(marker[2]), out.split('\n').length);
  assert.equal(Number(marker[3]), out.length);
  assert.doesNotMatch(cut, /lines total\]/, 'no count of only the kept lines');
});

test('with no failure in the cut part the marker says so', () => {
  const out = tapRun(1500, -1);
  const cut = clipOutput(out);
  assert.match(cut, /none of them looks like a failure or error/);
  assert.match(cut, /# fail 1\n/);
});

test('a failure the end already shows is not repeated', () => {
  const out = tapRun(1500, 1499);
  const cut = clipOutput(out);
  assert.equal(cut.match(/not ok 1499/g).length, 1);
});

test('many failures fill their share only, and the end still comes through', () => {
  const lines = [];
  for (let i = 0; i < 3000; i++) lines.push(i % 2 ? `not ok ${i} - failing case number ${i}` : `ok ${i} - fine`);
  lines.push('# fail 1500');
  const cut = clipOutput(lines.join('\n'));
  assert.ok(cut.length <= OUTPUT_MAX_CHARS);
  assert.match(cut, /# fail 1500$/);
});

test('one huge line with no line breaks is cut by characters', () => {
  const s = 'x'.repeat(50000) + 'END';
  const cut = clipOutput(s);
  assert.ok(cut.length <= OUTPUT_MAX_CHARS);
  assert.ok(cut.endsWith('END'));
  assert.match(cut, /output cut/);
});

test('stderr uses its own limit', () => {
  const err = 'warning\n'.repeat(2000) + 'Error: boom\n';
  const cut = clipOutput(err, STDERR_MAX_CHARS);
  assert.ok(cut.length <= STDERR_MAX_CHARS);
  assert.match(cut, /Error: boom/);
});
