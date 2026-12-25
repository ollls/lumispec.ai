import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { findSpecRef, parseSpecRows, checkOf, declaredRows, loadRows } from '../src/services/tester/rows.js';

const fixture = (name) => readFileSync(new URL(`./fixtures/tester/${name}`, import.meta.url), 'utf-8');

test('findSpecRef: Planner\'s "Spec:" line first, else the first plans/….md named', () => {
  assert.equal(findSpecRef('Spec: plans/max-report-option.md — read it in full before you start.\nR1 — …'), 'plans/max-report-option.md');
  assert.equal(findSpecRef('Build it. Spec: `plans/kv.md`.'), 'plans/kv.md');
  assert.equal(findSpecRef('See plans/a.md and plans/b.md'), 'plans/a.md');
  assert.equal(findSpecRef('Add a --max-report option.'), null);
  assert.equal(findSpecRef('notplans/x.md'), null);
});

test('parseSpecRows: "### R1 — Title" headings with acceptance-criteria lists (mdcheck)', () => {
  const rows = parseSpecRows(fixture('spec-headings-criteria.md'));
  assert.deepEqual(rows.map(r => r.id), ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9']);
  assert.equal(rows[0].title, 'Text report: printed cap + "… and K more" line');
  assert.match(rows[2].text, /`--json --baseline <file> --max-report 1` with 3 broken \(1 known, 2 new\)/, 'the acceptance criteria belong to the row');
  assert.match(rows[0].text, /```\n… and K more\n```/, 'code blocks kept');
  assert.ok(!rows.at(-1).text.includes('## Assumed'), 'Assumed is not part of R9');
});

test('parseSpecRows: headings with R1.1 criteria tables (runb02) — the sub-criteria are text, not rows', () => {
  const rows = parseSpecRows(fixture('spec-headings-tables.md'));
  assert.deepEqual(rows.map(r => r.id), ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R10', 'R11']);
  assert.match(rows[0].text, /\| R1\.7 \| A value of length 0 is storable/);
  assert.ok(!rows.at(-1).text.includes('Assumed'), 'a numbered "## 12. Assumed" ends the requirements too');
});

test('parseSpecRows: "**R1.** Text" paragraphs under section headings (runb01)', () => {
  const rows = parseSpecRows(fixture('spec-paragraphs.md'));
  assert.deepEqual(rows.map(r => r.id), Array.from({ length: 17 }, (_, i) => `R${i + 1}`));
  assert.match(rows[0].title, /^The store must expose the following operations/);
  assert.match(rows[0].text, /single public interface:\n/);
  assert.ok(!rows[3].text.includes('### 3. Persistence'), 'a section heading ends a paragraph requirement');
  assert.match(rows[5].title, /^\*\*Write timing\*\*: Every upsert/);
});

test('parseSpecRows: Planner\'s current form with Check: lines', () => {
  const md = `# Spec\n\n## Requirements\n\n### R1 — Summary counts every broken link\nThe summary counts all.\nCheck: a fixture with 2 broken links prints "2 broken".\n\n### R2 — Exit code\n- exit 1 when broken\n- Check: \`mdcheck bad.md; echo $?\` prints 1\n\n## Assumed\n- R3 is not a requirement here\n`;
  const rows = parseSpecRows(md);
  assert.deepEqual(rows.map(r => [r.id, r.check]), [['R1', 'a fixture with 2 broken links prints "2 broken".'], ['R2', '`mdcheck bad.md; echo $?` prints 1']]);
});

test('parseSpecRows: list items, a requirement named twice, R-numbers in code blocks and prose', () => {
  const md = `## Notes\nSee below.\n\n## Requirements\n- R1 — one\n- R2: two\n- R1 — again\n\n\`\`\`\n### R9 — inside a code block\n\`\`\`\nAs R2 says, nothing new.\n`;
  const rows = parseSpecRows(md);
  assert.deepEqual(rows.map(r => r.id), ['R1', 'R2'], 'a "Notes" section before the requirements does not end them; the first R1 wins; code blocks and prose make no rows');
  assert.equal(rows[0].text, 'one');
});

test('parseSpecRows: nothing numbered → no rows', () => {
  assert.deepEqual(parseSpecRows('# Spec\n\nMake it fast.\n'), []);
  assert.deepEqual(parseSpecRows(''), []);
});

test('checkOf', () => {
  assert.equal(checkOf('text\nCheck: run x\n- **Check:** run y'), 'run x run y');
  assert.equal(checkOf('no checks'), '');
});

test('declaredRows: strings or {id,text}; R1, R2, … unless every item gives its own distinct number', () => {
  assert.deepEqual(declaredRows(['prints help', 'exits 2 on a bad value']).rows.map(r => [r.id, r.text]), [['R1', 'prints help'], ['R2', 'exits 2 on a bad value']]);
  assert.deepEqual(declaredRows([{ id: 'r3', text: 'a' }, { id: 'R7', text: 'b' }]).rows.map(r => r.id), ['R3', 'R7']);
  assert.deepEqual(declaredRows([{ id: 'R1', text: 'a' }, { id: 'R1', text: 'b' }]).rows.map(r => r.id), ['R1', 'R2'], 'duplicates renumbered');
  assert.match(declaredRows([]).error, /at least one/);
  assert.match(declaredRows(['ok', '  ']).error, /Requirement 2 has no text/);
  assert.match(declaredRows(Array(61).fill('x')).error, /at most 60/);
  assert.match(declaredRows(null).error, /at least one/);
});

test('loadRows: from the spec the task names, else the model declares them, saying why', () => {
  const folder = mkdtempSync(join(tmpdir(), 'tester-rows-'));
  mkdirSync(join(folder, 'plans'));
  writeFileSync(join(folder, 'plans', 'x.md'), '## Requirements\n### R1 — a\n### R2 — b\n');
  writeFileSync(join(folder, 'plans', 'loose.md'), '# Notes\nMake it work.\n');
  const ok = loadRows({ task: 'Spec: plans/x.md — read it', folder });
  assert.equal(ok.source, 'spec');
  assert.equal(ok.spec, 'plans/x.md');
  assert.deepEqual(ok.rows.map(r => r.id), ['R1', 'R2']);
  assert.deepEqual(loadRows({ task: 'Add an option', folder }), { source: 'declare', why: 'The task names no spec (plans/….md).' });
  assert.deepEqual(loadRows({ task: 'Spec: plans/missing.md', folder }), { source: 'declare', why: 'The task names plans/missing.md, but it is not in the project.', specError: true });
  assert.deepEqual(loadRows({ task: 'Spec: plans/loose.md', folder }), { source: 'declare', why: 'The spec plans/loose.md has no numbered requirements (R1, R2, …).', spec: 'plans/loose.md' });
  assert.equal(loadRows({ task: 'Spec: plans/../../etc.md', folder }).specError, true, 'outside the project');
});

// 2026-12-25, test35: the spec read "levels with no lines left out" as "all four keys always"; DONE, nobody asked the user.
test('specReadings: the assumptions that quote the user\'s own words', async () => {
  const { specReadings, readingQuestion } = await import('../src/services/tester/rows.js');
  const USER = '2. `--json` prints the same counts as one JSON object, levels with no lines left out. 5. No arguments prints a usage line to stderr.';
  const SPEC = ['# Spec', '## Requirements', '### R1 — x', '', '## Assumed', '',
    '1. **"levels with no lines left out"** in requirement 2 is interpreted as "all four levels are always included as keys',
    '   in the JSON output, even when their count is zero."', '',
    '2. **The usage message text** is `usage: logsum <file>`. The request says "a usage line" without the exact text.',
    '3. **`--since` and `--json` can be combined.** The request does not forbid it.', '', '---', '', '## Open questions', '- "levels with no lines left out" again, outside Assumed'].join('\n');
  const r = specReadings(SPEC, USER);
  assert.equal(r.length, 1, 'one: the short quote and the unquoted ones are assumptions where the request is silent');
  assert.equal(r[0].quote, 'levels with no lines left out');
  assert.match(r[0].text, /^"levels with no lines left out" in requirement 2 is interpreted as "all four levels are always included as keys in the JSON output, even when their count is zero\."$/);
  assert.match(readingQuestion(r[0], 'plans/logsum.md'), /^You wrote "levels with no lines left out"\. plans\/logsum\.md took that to mean — .* The work was built and checked to that reading: is it the one you meant\?$/);
  assert.deepEqual(specReadings(SPEC, 'something else entirely was asked here'), [], 'not the user\'s words');
  assert.deepEqual(specReadings('## Requirements\n### R1 — x', USER), [], 'no Assumed section');
  assert.equal(specReadings('**Assumed:**\n- “levels with no lines left out” means every key.\n', USER).length, 1, 'bold heading, curly quotes');
});

// 2026-12-25, test38: Assumed 1 began with a quoted word; the pairs shifted and the phrase after it was missed.
test('specReadings: a short quoted word before the phrase does not hide it', async () => {
  const { specReadings } = await import('../src/services/tester/rows.js');
  const USER = '3. `--min <L>` counts only words of at least L letters, short words not included in the total.';
  const SPEC = '## Assumed\n\n1. **"Letters" in `--min` includes digits and apostrophes.** The request says `--min <L>` counts words of "at least L letters" but defines a word as containing letters, digits, or apostrophes.\n2. **Case folding is to lowercase.** This is the most natural reading of "counting ignores case."\n';
  const r = specReadings(SPEC, USER + ' A word is a run of letters; counting ignores case.');
  assert.deepEqual(r.map(x => x.quote), ['at least L letters'], 'three words ("counting ignores case") stay out');
});
