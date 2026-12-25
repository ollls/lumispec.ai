/**
 * The test command of a project folder, worked out from what is in it — so an agent (or the chat)
 * runs the right tests whichever project is open, with no command stored anywhere. Order:
 * what the project itself declares — npm (package.json with a real "test" script), then a Makefile
 * "test" target — and only then what the files suggest: Python (pytest when installed, else
 * unittest) → Rust → Go. Nothing found → null, and the caller says so.
 *
 * Why (2026-12-12): Lead carried `npm test` for mdcheck; asked for a Python fractal in another
 * folder, the team had no way to run its tests, and Tester wrote JavaScript tests for Python code.
 *
 * Why the Makefile comes before the guesses (2026-12-25, tmp1 — it came last): a C program whose
 * suite is `make test` (unit tests plus PTY tests driven by a Python script, test_tester_frames.py)
 * was given `python3 -m unittest discover -v` because test_*.py files exist. That script holds no
 * unittest case, so the agents' test check said "NO TESTS RAN" (exit 5) for a day; then the Tester's
 * own files came in — two of them call `make test` — and every source_test ran the whole suite
 * twice, 110 s of the 120 s limit. A test target is the project saying how its tests run; a file
 * name is a guess.
 */
import { existsSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { spawnSync } from 'child_process';

const NPM_PLACEHOLDER = /no test specified/i;   // what `npm init` writes

const read = (dir, f) => { try { return readFileSync(join(dir, f), 'utf-8'); } catch { return ''; } };
const list = (dir) => { try { return readdirSync(dir); } catch { return []; } };
const isPyTest = (f) => /^test_.*\.py$|_test\.py$/.test(f);

/** True when the folder holds Python tests or a Python test setup. Pure over the file system. */
export function looksLikePythonTests(dir) {
  const files = list(dir);
  if (files.some(f => ['pytest.ini', 'conftest.py', 'tox.ini'].includes(f))) return true;
  if (/\[tool\.pytest/.test(read(dir, 'pyproject.toml')) || /\[tool:pytest\]/.test(read(dir, 'setup.cfg'))) return true;
  if (files.some(isPyTest)) return true;
  return ['tests', 'test'].some(d => list(join(dir, d)).some(isPyTest));
}

/** True when the folder's makefile (the names make itself looks for) has a `test` target — not a variable `test := …`. */
export function hasMakeTest(dir) {
  return ['GNUmakefile', 'makefile', 'Makefile'].some(f => /^test[ \t]*::?(?!=)/m.test(read(dir, f)));
}

/**
 * The command for `dir`, or null. `hasPytest()` says whether pytest can be imported in the tools'
 * Python environment (asked only for a Python project). Pure apart from reading the folder.
 */
export function detectTestCommand(dir, { hasPytest = () => false } = {}) {
  if (!dir || !existsSync(dir)) return null;
  const pkg = read(dir, 'package.json');
  if (pkg) {
    try {
      const test = JSON.parse(pkg)?.scripts?.test;
      if (test && !NPM_PLACEHOLDER.test(test)) return 'npm test';
    } catch {}
  }
  if (hasMakeTest(dir)) return 'make test';
  if (looksLikePythonTests(dir)) {
    if (hasPytest()) return 'python3 -m pytest -q';
    return list(join(dir, 'tests')).some(isPyTest) ? 'python3 -m unittest discover -s tests -v' : 'python3 -m unittest discover -v';
  }
  if (existsSync(join(dir, 'Cargo.toml'))) return 'cargo test';
  if (existsSync(join(dir, 'go.mod'))) return 'go test ./...';
  return null;
}

/** Whether pytest imports in this environment (one check per PATH / VIRTUAL_ENV, cached). */
const pytestCache = new Map();
export function pytestAvailable(env = process.env) {
  const key = `${env.VIRTUAL_ENV || ''}\0${env.PATH || ''}`;
  if (!pytestCache.has(key)) {
    const r = spawnSync('python3', ['-c', 'import pytest'], { env, timeout: 5000, stdio: 'ignore' });
    pytestCache.set(key, r.status === 0);
  }
  return pytestCache.get(key);
}

/** What source_test answers when no command is set and none can be worked out. */
export function noTestCommandMessage(dir) {
  return `No test command for ${dir}: it has no package.json test script, Makefile "test" target, Python tests (test_*.py, pytest.ini, pyproject.toml), Cargo.toml or go.mod. `
    + 'Run the tests with source_run using the standard runner of the project\'s language (for example "python3 -m unittest -v" or "python3 -m pytest", "node --test"), and say which one you used. '
    + 'Tell the user too: no test command is set for this project, and they can set one on the Project button.';
}
