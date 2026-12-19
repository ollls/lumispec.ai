# Spec: `--max-report <n>` option for mdcheck

## Request

Add a `--max-report <n>` option to the mdcheck tool. See the original request in full below — it is the source of truth for all requirements.

## Requirements

### R1 — Text report: printed cap + "… and K more" line

When `--max-report <n>` is given in text mode (no `--json`, no `--quiet`), the text report prints at most n broken-link lines (excluding known/baseline ones), in the same order as without the flag. After the printed lines, if K links were left out (K > 0), exactly one additional line is printed:

```
… and K more
```

(The ellipsis is the literal character `…` (U+2026), followed by a space, the number K, a space, and "more".)

When nothing is left out (K = 0, meaning all broken links fit within the cap), no such line is printed.

**Acceptance criteria:**
- `--max-report 2` with 5 broken links: exactly 2 link lines followed by `… and 3 more`, then the summary line.
- `--max-report 5` with 5 broken links: 5 link lines, no "… and N more" line, then the summary line.
- `--max-report 10` with 3 broken links: 3 link lines, no "… and N more" line, then the summary line.

### R2 — Summary line and exit code count all broken links

The summary line (`N files, N links, N broken`) and the process exit code (1 for broken, 0 for none) count **every** broken link found, including the ones not printed. `--max-report` only limits printing; it never changes the verdict.

**Acceptance criteria:**
- 5 broken links, `--max-report 2`: summary shows `5 broken`, exit code is 1.
- 0 broken links, `--max-report 3`: summary shows `0 broken`, exit code is 0. No "… and K more" line (nothing to omit).

### R3 — JSON output: "problems" capped, "omitted" field added

With `--json`, the `"problems"` array holds at most n entries. A new top-level `"omitted"` field gives the number of broken links left out (0 when nothing was omitted). The existing `"broken"` count still counts all broken links.

The `"omitted"` field appears in both normal JSON output and baseline JSON output. In baseline JSON, `"omitted"` counts only the non-known broken links that were left out (known/baseline ones are never counted in `"omitted"`).

**Acceptance criteria:**
- `--json --max-report 2` with 5 broken links: `"problems"` has 2 entries, `"omitted": 3`, `"broken": 5`.
- `--json --max-report 5` with 5 broken links: `"problems"` has 5 entries, `"omitted": 0`, `"broken": 5`.
- `--json --max-report 3` with 0 broken links: `"problems"` is `[]`, `"omitted": 0`, `"broken": 0`.
- `--json --baseline <file> --max-report 1` with 3 broken (1 known, 2 new): `"problems"` has at most 1 entry, `"omitted"` counts only the non-known ones left out.

### R4 — Validation: n must be a positive integer

n must be a whole number ≥ 1. The following are errors:
- 0
- Negative number
- Non-number (e.g. `abc`, `1.5`)
- Missing value for `--max-report` (value absent or `--max-report` is the last argument with nothing after it)

All four cases print a clear error message to stderr and exit with code 2.

**Acceptance criteria:**
- `--max-report 0` → error, exit 2.
- `--max-report -1` → error, exit 2.
- `--max-report abc` → error, exit 2.
- `--max-report` (no value) → error, exit 2.
- `--max-report 1` → valid, works normally.
- `--max-report 999` → valid, works normally.

### R5 — `--baseline` interaction

With `--baseline`, only the NEW broken links (those not already known to the baseline) are printed, and `--max-report` applies to that new-broken-links list only. Known/baseline ones are NOT counted in the "… and K more" line and are not in `"omitted"`. The summary/broken totals and exit code semantics stay exactly as they already are with `--baseline` (broken = new only, known = baseline-only, exit 1 only if new > 0).

**Acceptance criteria:**
- Baseline with 1 known + 3 new broken, `--max-report 2`: prints 2 new broken link lines, then `… and 1 more` (1 more NEW broken left out). The known one is not mentioned. Summary still shows `3 broken, 1 known`. Exit code 1.
- All new broken links fit within the cap: no "… and K more" line.

### R6 — `--quiet` is unaffected

With `--quiet`, only the summary line is printed (existing behaviour). `--max-report` has no effect on `--quiet` output.

**Acceptance criteria:**
- `--quiet --max-report 1` with 5 broken links: prints only the summary line, no link lines, no "… and K more" line.

### R7 — Help text

The `--help` output includes a line documenting `--max-report`. It follows the style of existing option lines in the help text.

### R8 — README documentation

The README includes `--max-report` in the Options list, placed among the other flags. The description follows the README's existing tone and structure.

### R9 — Tests

Tests cover at least:
1. Printed cap with "… and K more" line
2. No trailing line when nothing is omitted
3. Summary line and exit code counting all links when some are omitted
4. JSON `"problems"` capped, `"omitted"` correct, `"broken"` still total
5. All four invalid-value error cases (0, negative, non-number, missing value) exiting 2
6. `--baseline` interaction (limit applies to new broken only)
7. `--quiet` unaffected by `--max-report`

## Assumed

- The `… and K more` line appears after the last printed link line but before the summary line (same position as where additional lines would otherwise appear).
- The `--max-report=<n>` syntax (equals-sign form) is also accepted, consistent with `--max-depth`, `--ignore`, `--baseline`, and `--output`.
- When `--quiet` is combined with `--max-report`, the flag is accepted but has no effect (no error). The user may pass both without harm.
- When `--max-report` is 0 or negative but parsed as a string from the CLI, validation happens at parse time (same as `--max-depth`), not later.

## Open questions

- None — all ambiguities resolved in Assumed.

## Where it touches the code (not requirements)

### Files involved

- **`src/cli.js`** — Main CLI entry point. Parses all arguments (including `--max-depth` pattern to follow for `--max-report`). Calls `formatText`/`formatJson` from `src/report.js`. Builds the `summary` object. Has the `--quiet` and `--baseline` branches.
- **`src/report.js`** — `formatText(summary, {cwd})` prints problem lines + summary. `formatJson(summary, {cwd})` builds JSON with `problems`, `broken`, etc. Both will need a `maxReport` parameter to limit output.
- **`src/help.js`** — `helpText()` returns the full help string. Needs a new line for `--max-report`.
- **`README.md`** — Options list and possibly a new section (like `--max-depth` has). Needs `--max-report` documented.

### Existing patterns to follow

- Argument parsing for `--max-depth`: uses both `--max-depth <n>` and `--max-depth=<n>` forms. Validates with `/^\d+$/` regex. Error messages go to stderr, return 2.
- `--quiet` implementation: passes `{ ...summary, problems: [] }` to `formatText`, so only the summary line is emitted.
- `--baseline` implementation: `markKnown` tags each problem with `known: true/false`. `formatText` skips known ones (`if (p.known === true) continue`). `formatJson` includes `known` in each problem. Summary has `broken` (new only) and `known` counts.
- Exit code logic: `baselineEntries ? (finalBrokenCount > 0 ? 1 : 0) : (brokenCount > 0 ? 1 : 0)`.
- Test helpers: tests use `createCapture()` from `./helpers.js` (provides `getOutput()`, `getError()`), `writeFile(tmpDir, path, content)` to create temp files. Tests are in `test/` directory, using `node:test` (`test`, `describe`, `it`, `beforeEach`, `afterEach` from `'node:test'`).
- `test/help.test.js` checks that the help text and README contain certain terms from a `TERMS` array — `--max-report` will need to be added there.

### Report format (current)

Text report lines:
```
<relPath>:<line>  <target>  <reason>
```
Summary line (without baseline):
```
<N files> files, <N links> links, <N broken> broken
```
Summary line (with baseline):
```
<N files> files, <N links> links, <N broken> broken, <N known> known
```

JSON format (without baseline):
```json
{ "files": N, "links": N, "broken": N, "problems": [...] }
```

JSON format (with baseline):
```json
{ "files": N, "links": N, "broken": N, "known": N, "problems": [...] }
```

### Test file structure

Tests follow existing patterns: import `run` from `../src/cli.js`, use `createCapture()` for stdout/stderr, `writeFile()` for temp files, `assert` from `node:assert/strict`.