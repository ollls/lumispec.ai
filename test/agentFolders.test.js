// 2026-12-12: agents work in the chat's project folder whatever its language — the test command is
// worked out from the folder, the chat is told the folder, Tester names test files the project's way.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { detectTestCommand, looksLikePythonTests, noTestCommandMessage } from '../src/services/testCommand.js';
import { folderLine, agentsSection, inGitRepo } from '../src/tools/plugin-agents.js';
import { BUILTINS } from '../src/services/builtinAgents.js';

const dirs = [];
const temp = (files = {}) => {
  const d = mkdtempSync(join(tmpdir(), 'folders-'));
  dirs.push(d);
  for (const [f, text] of Object.entries(files)) { mkdirSync(join(d, f, '..'), { recursive: true }); writeFileSync(join(d, f), text); }
  return d;
};
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));

test('the test command comes from the folder: npm, pytest or unittest, cargo, go, make — or none', () => {
  const yes = { hasPytest: () => true }, no = { hasPytest: () => false };
  assert.equal(detectTestCommand(temp({ 'package.json': '{"scripts":{"test":"node --test"}}' })), 'npm test');
  assert.equal(detectTestCommand(temp({ 'package.json': '{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}' })), null, 'npm init\'s placeholder is no test command');
  const py = temp({ 'mandelbrot.py': 'x = 1\n', 'test_mandelbrot.py': 'import unittest\n' });
  assert.equal(detectTestCommand(py, yes), 'python3 -m pytest -q');
  assert.equal(detectTestCommand(py, no), 'python3 -m unittest discover -v');
  assert.equal(detectTestCommand(temp({ 'tests/test_x.py': '' }), no), 'python3 -m unittest discover -s tests -v');
  assert.equal(looksLikePythonTests(temp({ 'pyproject.toml': '[tool.pytest.ini_options]\n' })), true);
  assert.equal(detectTestCommand(temp({ 'Cargo.toml': '' })), 'cargo test');
  assert.equal(detectTestCommand(temp({ 'go.mod': 'module x' })), 'go test ./...');
  assert.equal(detectTestCommand(temp({ Makefile: 'build:\n\tcc x.c\ntest: build\n\t./x\n' })), 'make test');
  // 2026-12-25, tmp1: a C program tested by `make test`, with a Python script driving its PTY tests —
  // the test_*.py name won, and unittest found no test in it. What the project declares comes first.
  const nc = temp({ Makefile: 'all: nc\ntest: nc test_nc\n\t./test_nc\n\tpython3 test_tester_frames.py t_R1\n', 'nc.c': '', 'test_tester_frames.py': 'def t_R1(): pass\n' });
  assert.equal(detectTestCommand(nc, no), 'make test');
  assert.equal(detectTestCommand(nc, yes), 'make test', 'pytest installed changes nothing');
  assert.equal(detectTestCommand(temp({ Makefile: 'test:\n\tcargo test --all\n', 'Cargo.toml': '' })), 'make test');
  assert.equal(detectTestCommand(temp({ Makefile: 'test:\n\tx\n', 'package.json': '{"scripts":{"test":"node --test"}}' })), 'npm test', 'two declarations: npm first, as before');
  assert.equal(detectTestCommand(temp({ makefile: 'test::\n\t./x\n' })), 'make test');
  assert.equal(detectTestCommand(temp({ Makefile: 'test := 1\ntests:\n\t./x\nbuild: test.o\n', 'test_x.py': '' }), no), 'python3 -m unittest discover -v', 'a variable, another target, a prerequisite: no test target');
  const empty = temp();
  assert.equal(detectTestCommand(empty), null);
  assert.match(noTestCommandMessage(empty), /No test command for .*source_run.*python3 -m unittest/);
  assert.equal(detectTestCommand('/no/such/folder'), null);
});

test('source_test: the agent\'s own command first, else the folder\'s', async () => {
  const { testCommandOf } = await import('../src/tools/plugin-source.js');
  const py = temp({ 'test_a.py': '' });
  assert.equal(testCommandOf({ projectDir: py, testCommand: 'make check' }), 'make check');
  assert.match(testCommandOf({ projectDir: py }), /^python3 -m (pytest|unittest)/);
  assert.equal(testCommandOf({ projectDir: temp({ 'package.json': '{"scripts":{"test":"node --test"}}' }) }), 'npm test');
});

// 2026-12-25, tmp1: "unittest discover → exit 5" read as a failing suite; the Closer moved files about to please it.
test('source_test: a command that ran no test says so, and is never a pass', async () => {
  const { noTestNote } = await import('../src/services/testCommand.js');
  assert.match(noTestNote('python3 -m unittest discover -v', { exitCode: 5, stderr: '\n----------------------------------------------------------------------\nRan 0 tests in 0.000s\n\nNO TESTS RAN\n' }), /^No test ran: this command found no test here.*not a failing test.*Do not move or rename files.*Project button\.$/);
  assert.ok(noTestNote('python3 -m unittest discover -v', { exitCode: 0, stderr: 'Ran 0 tests in 0.000s\n\nOK\n' }), 'before Python 3.12: exit 0');
  assert.ok(noTestNote('python3 -m pytest -q', { exitCode: 5, stdout: 'no tests ran in 0.01s\n' }));
  assert.equal(noTestNote('python3 -m unittest discover -v', { exitCode: 1, stderr: 'Ran 3 tests in 0.1s\n\nFAILED (failures=1)\n' }), null);
  assert.equal(noTestNote('python3 -m unittest discover -v', { exitCode: 0, stderr: 'Ran 3 tests in 0.1s\n\nOK\n' }), null);
  assert.equal(noTestNote('make test', { exitCode: 5, stdout: 'make: *** [Makefile:3: test] Error 5\n' }), null, 'exit 5 means this only for the Python runners');
  assert.equal(noTestNote('npm test', { exitCode: 0, stdout: 'Ran 0 tests\n' }), null);

  const { default: plugin } = await import('../src/tools/plugin-source.js');
  const dir = temp({ 'test_frames.py': 'def t_R1(): pass\n' });   // a script named like a test, with no test case in it
  const r = await plugin.tools.source_test.execute({}, { projectDir: dir, testCommand: 'python3 -m unittest discover -v' });
  assert.deepEqual([r.passed, r.noTestRan], [false, true]);
  assert.match(r.note, /^No test ran: /);
  const ok = await plugin.tools.source_test.execute({}, { projectDir: dir, testCommand: 'true' });
  assert.deepEqual([ok.passed, ok.noTestRan, ok.note], [true, undefined, undefined]);
});

test('the chat is told its folder, and when it is no git repository', () => {
  const repo = temp({ '.git/HEAD': 'ref: refs/heads/main\n', 'src/a.js': '' });
  assert.equal(inGitRepo(join(repo, 'src')), true, 'a folder inside a repository counts');
  assert.equal(inGitRepo(temp()), false);
  assert.match(folderLine('/home/me/ttt', false), /^- Every agent works in your project folder, \/home\/me\/ttt\. It is not a git repository yet: agents work in it directly, one at a time.*Never write a folder path, a "cd" or a "working directory" into a task/);
  assert.doesNotMatch(folderLine('/home/me/mdcheck', true), /not a git repository/);
  assert.match(folderLine('/home/me/mdcheck', true), /already in this folder, committed.*never offer to merge it/, 'a branch an agent names is the app\'s, already merged');
  assert.doesNotMatch(folderLine('/home/me/ttt', false), /merge/);
  assert.equal(folderLine('', true), '');
  const coder = { id: 'coder-solo', name: 'Coder Solo', description: 'Builds things.', enabled: true, tools: ['source_write'], model: 'main', errors: [], warnings: [], workspace: 'off', project: '/home/me/mdcheck' };
  const block = agentsSection([coder], [], { folder: '/home/me/ttt', isRepo: true });
  assert.match(block, /Every agent works in your project folder, \/home\/me\/ttt\./);
  assert.doesNotMatch(block, /mdcheck/, 'no agent line names a folder of its own');
});

test('Tester names its test file the project\'s way, not always .test.js', async () => {
  const { testerPrompt } = await import('../src/services/tester/prompt.js');   // the sealed Tester (2026-12-18)
  const p = testerPrompt({ testCommand: 'pytest' });
  assert.match(p, /named the way this project names its tests/);
  assert.doesNotMatch(p, /\.test\.js/);
});

test('an agent\'s cd that leaves its folder is refused; its own subfolders and temp folders are not', async () => {
  const { agentCdProblem } = await import('../src/tools/plugin-source.js');
  const copy = '/home/me/mdcheck-coder-1';
  assert.match(agentCdProblem('cd /home/me/mdcheck && npm test', copy), /works only in its own folder \(\/home\/me\/mdcheck-coder-1\); "cd \/home\/me\/mdcheck" leaves it/);
  for (const c of ['cd ..', 'pushd /etc', 'ls; cd "/home/me/other" && ls']) assert.ok(agentCdProblem(c, copy), c);
  for (const c of ['npm test', 'cd src && ls', 'cd /tmp/mc && node x', 'mkdir -p /tmp/x && cd /tmp/x', `cd ${copy}/test`, 'cd "$TMP"']) assert.equal(agentCdProblem(c, copy), null, c);
  assert.equal(agentCdProblem('cd /etc', ''), null, 'no folder known: nothing to compare');
});

test('Coders commit as soon as the code is written; coordinators never write a folder into a brief', async () => {
  const { teamSection } = await import('../src/services/agentLoop.js');
  for (const kind of ['coder', 'coder-solo']) {
    const p = BUILTINS[kind].defaults.prompt;
    assert.match(p, /Commit as soon as the code is written, before running the whole test suite/, kind);
    assert.match(p, /Work that is not committed when your run ends is lost/, kind);
    assert.doesNotMatch(p, /Commit as soon as your tests pass/, kind);
  }
  assert.match(BUILTINS.lead.defaults.prompt, /Never put a folder path, a "cd" or a "working directory" in a brief/);
  assert.match(teamSection({ lines: '- Coder — builds.', maxCalls: 6, workspaces: true }), /Never write a folder path, a "cd" or a "working directory" into a task/);
});
