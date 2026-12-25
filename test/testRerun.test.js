import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { workspaceFingerprint, createTestMemo, unchangedResult } from '../src/services/testRerun.js';

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'testrerun-'));
  const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  writeFileSync(join(dir, 'a.c'), 'int a;\n');
  writeFileSync(join(dir, '.gitignore'), 'build/\n');
  git('add', '-A'); git('commit', '-qm', 'one');
  return { dir, git };
}

test('the fingerprint: stable when nothing changes; changes on an edit, a new file, a commit, a deletion — not on an ignored file', async () => {
  const { dir, git } = repo();
  try {
    const f0 = await workspaceFingerprint(dir);
    assert.ok(f0);
    assert.equal(await workspaceFingerprint(dir), f0, 'same folder, same state');

    execFileSync('mkdir', ['-p', join(dir, 'build')]);
    writeFileSync(join(dir, 'build', 'out.o'), 'x');
    assert.equal(await workspaceFingerprint(dir), f0, 'ignored build output does not count');

    writeFileSync(join(dir, 'a.c'), 'int b;\n');            // same size: the mtime tells it apart
    utimesSync(join(dir, 'a.c'), new Date(), new Date(Date.now() + 5000));
    const f1 = await workspaceFingerprint(dir);
    assert.notEqual(f1, f0, 'an edit by any means (a shell command included) counts');

    writeFileSync(join(dir, 'a.c'), 'int b; int c;\n');
    const f2 = await workspaceFingerprint(dir);
    assert.notEqual(f2, f1, 'a second edit to an already changed file counts');

    writeFileSync(join(dir, 'new.c'), 'x');
    const f3 = await workspaceFingerprint(dir);
    assert.notEqual(f3, f2, 'a new untracked file counts');

    git('add', '-A'); git('commit', '-qm', 'two');
    const f4 = await workspaceFingerprint(dir);
    assert.notEqual(f4, f3, 'a commit counts');
    assert.equal(await workspaceFingerprint(dir), f4);

    rmSync(join(dir, 'new.c'));
    assert.notEqual(await workspaceFingerprint(dir), f4, 'a deleted file counts');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('no git work tree → no fingerprint (always run)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'testrerun-plain-'));
  try { assert.equal(await workspaceFingerprint(dir), null); }
  finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the memo: answers only for the same key and fingerprint; null fingerprint forgets; oldest dropped first', () => {
  const memo = createTestMemo(2);
  const r = { command: 'make test', exitCode: 0, passed: true, stdout: 'ok', stderr: '' };
  memo.remember('k', 'F', r, 1000);
  assert.equal(memo.unchanged('k', 'F').result, r);
  assert.equal(memo.unchanged('k', 'G'), null, 'the folder changed');
  assert.equal(memo.unchanged('other', 'F'), null, 'another run, folder or command');
  assert.equal(memo.unchanged('k', null), null, 'no fingerprint, no answer');
  memo.remember('k', null, r);
  assert.equal(memo.unchanged('k', 'F'), null, 'a run that could not be fingerprinted (or timed out) forgets the last');
  memo.remember('a', 'F', r); memo.remember('b', 'F', r); memo.remember('c', 'F', r);
  assert.equal(memo.size, 2);
  assert.equal(memo.unchanged('a', 'F'), null);
});

test('the unchanged result: the last result, marked, with a note that says why, what to do, and "again"', () => {
  const long = Array.from({ length: 400 }, (_, i) => `line ${i}`).join('\n') + '\nAll test suites passed.\n';
  const pass = unchangedResult({ at: 0, result: { command: 'make test', exitCode: 0, passed: true, stdout: long, stderr: '' } }, '09:15:02');
  assert.equal(pass.unchanged, true);
  assert.deepEqual([pass.command, pass.exitCode, pass.passed], ['make test', 0, true]);
  assert.equal(pass.stdout, 'line 396\nline 397\nline 398\nline 399\nAll test suites passed.', 'only the last lines, not a second copy');
  assert.equal(pass.stderr, undefined, 'empty stderr left out');
  assert.match(pass.note, /^Not run again: nothing in the folder changed since this ran at 09:15:02/);
  assert.match(pass.note, /One passing run after your last change is enough/);
  assert.match(pass.note, /"again": true/);
  const fail = unchangedResult({ at: 0, result: { command: 'make test', exitCode: 2, passed: false, stdout: 'x', stderr: 'a\nb\nc\nd\nmake: *** Error 2' } }, '09:15:02');
  assert.equal(fail.stderr, 'c\nd\nmake: *** Error 2');
  assert.match(fail.note, /would fail the same way: change the code first/);
});

// 2026-12-25, tmp1: the Closer removed a failing test's /tmp files with a command; source_test gave the old failure back.
test('the memo: a shell command drops the run\'s remembered failures, never its passes', () => {
  const memo = createTestMemo();
  const fail = { command: 'make test', exitCode: 2, passed: false, stdout: '', stderr: 'x' };
  const pass = { command: 'make lint', exitCode: 0, passed: true, stdout: 'ok', stderr: '' };
  memo.remember('run1\0/p\0make test', 'F', fail);
  memo.remember('run1\0/p\0make lint', 'F', pass);
  memo.remember('run2\0/p\0make test', 'F', fail);
  memo.forgetFailures('run1\0/p\0');
  assert.equal(memo.unchanged('run1\0/p\0make test', 'F'), null, 'run again');
  assert.equal(memo.unchanged('run1\0/p\0make lint', 'F').result, pass, 'a pass is kept');
  assert.equal(memo.unchanged('run2\0/p\0make test', 'F').result, fail, 'another run\'s is not touched');
  assert.match(unchangedResult({ at: 0, result: fail }, '09:15:02').note, /After a shell command of yours it is run again by itself\.$/);
  assert.doesNotMatch(unchangedResult({ at: 0, result: pass }, '09:15:02').note, /by itself/);
});
