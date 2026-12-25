import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { runChecks, exitReason, checkOutput, batchQuestion, noTestRan, bashOnly, shProblem, shellFault, runnerFault, checkFault } from '../src/services/tester/runChecks.js';
import { writeFileSync } from 'fs';
import { agentCommandCheck, agentOutsideWriteProblem, agentSudoProblem } from '../src/services/agentCommandGuard.js';

const dir = () => mkdtempSync(join(tmpdir(), 'tester-checks-'));
const AUTO = { agent: 'Tester', autorun: true };
const noStop = async () => null;
// The real guard, without the llama-server / mailbox lookups (they read the machine's processes).
const guard = (cmd, o) => agentCommandCheck(cmd, { ...o, findStop: noStop, findMailbox: noStop });

test('runChecks: exit 0 passes, anything else fails; 127 says why', async () => {
  const folder = dir();
  const out = await runChecks([
    { row: 'R1', command: 'echo ok' },
    { row: 'R2', command: 'echo wrong >&2; exit 3' },
    { row: 'R3', command: './no_such_program_xyz' },
    { row: 'R4', command: 'no_such_command_xyz' },
  ], { folder, context: AUTO, guard });
  assert.deepEqual(out.map(o => o.status), ['pass', 'fail', 'fail', 'fail']);
  assert.equal(out[0].output, 'ok');
  assert.equal(out[1].exitCode, 3);
  assert.equal(out[1].output, 'wrong', 'stderr is kept for the hint');
  assert.equal(out[1].why, undefined, 'a plain failure needs no reason: its output says it');
  assert.equal(out[2].exitCode, 127);
  assert.equal(out[2].why, 'command not found (exit 127)');
  assert.equal(out[2].broken, undefined, 'a program of the project that is not there: a finding');
  assert.match(out[3].why, /needs "no_such_command_xyz", which is not installed here/);
  assert.equal(out[3].broken, true, 'a bare command the machine lacks: the check is broken by itself (2026-12-25)');
});

test('runChecks: a failure that passes when run again is flaky, not a pass', async () => {
  const folder = dir();
  const [o] = await runChecks([{ row: 'R1', command: 'if [ -f once ]; then exit 0; fi; touch once; exit 1' }], { folder, context: AUTO, guard });
  assert.equal(o.status, 'flaky');
});

test('runChecks: a check that fails twice keeps the second failure', async () => {
  const folder = dir();
  const [o] = await runChecks([{ row: 'R1', command: 'echo run >> n; echo "run $(wc -l < n)"; exit 1' }], { folder, context: AUTO, guard });
  assert.equal(o.status, 'fail');
  assert.equal(o.output, 'run 2');
});

test('runChecks: a check over the time limit fails, is stopped, and is not run again', async () => {
  const folder = dir();
  const t0 = Date.now();
  const [o] = await runChecks([{ row: 'R1', command: 'echo x >> runs; sleep 30' }], { folder, context: AUTO, guard, timeLimitSec: 1 });
  assert.equal(o.status, 'fail');
  assert.equal(o.timedOut, true);
  assert.equal(o.why, 'timed out after 1 s');
  assert.equal(readFileSync(join(folder, 'runs'), 'utf-8'), 'x\n', 'run once');
  assert.ok(Date.now() - t0 < 15000, 'the sleep was stopped');
});

test('runChecks: without Autorun the ordinary checks are approved once, together', async () => {
  const folder = dir();
  const asked = [];
  const context = { agent: 'Tester', autorun: false, confirmFn: async (q) => { asked.push(q); return true; } };
  const out = await runChecks([{ row: 'R1', command: 'true' }, { row: 'R2', command: 'false' }], { folder, context, guard });
  assert.equal(asked.length, 1);
  assert.match(asked[0], /^Tester will run these 2 commands in .*:\n1\. true\n2\. false$/);
  assert.deepEqual(out.map(o => o.status), ['pass', 'fail']);
});

test('runChecks: a batch the user refuses runs nothing', async () => {
  const folder = dir();
  const context = { agent: 'Tester', autorun: false, confirmFn: async () => false };
  const out = await runChecks([{ row: 'R1', command: 'touch ran' }], { folder, context, guard });
  assert.equal(out[0].status, 'denied');
  assert.ok(!existsSync(join(folder, 'ran')));
});

test('runChecks: the guard\'s refusals are never run', async () => {
  const folder = dir();
  const out = await runChecks([{ row: 'R1', command: 'touch ran; pkill -f test' }, { row: 'R2', command: 'true' }], { folder, context: AUTO, guard });
  assert.equal(out[0].status, 'blocked');
  assert.match(out[0].why, /^Blocked: agent "Tester" cannot stop processes by name/);
  assert.ok(!existsSync(join(folder, 'ran')));
  assert.equal(out[1].status, 'pass', 'the others still run');
});

test('runChecks: a check that always asks is asked even with Autorun, and a no is respected', async () => {
  const folder = dir();
  const asked = [];
  const fake = async (cmd) => (cmd.includes('llama') ? { ask: 'stop llama?', denied: 'not approved' } : { ok: true });
  const context = { agent: 'Tester', autorun: true, confirmFn: async (q) => { asked.push(q); return false; } };
  const out = await runChecks([{ row: 'R1', command: 'touch ran-llama' }, { row: 'R2', command: 'true' }], { folder, context, guard: fake });
  assert.deepEqual(asked, ['stop llama?'], 'only the always-ask one; Autorun covers the rest');
  assert.equal(out[0].status, 'denied');
  assert.equal(out[0].why, 'not approved');
  assert.ok(!existsSync(join(folder, 'ran-llama')));
  assert.equal(out[1].status, 'pass');
});

test('runChecks: no way to ask means not run', async () => {
  const folder = dir();
  const out = await runChecks([{ row: 'R1', command: 'touch ran' }], { folder, context: { agent: 'Tester', autorun: false }, guard });
  assert.equal(out[0].status, 'denied');
  assert.ok(!existsSync(join(folder, 'ran')));
});

test('exitReason, checkOutput, batchQuestion', () => {
  assert.equal(exitReason({ exitCode: 124, timedOut: true }, 60), 'timed out after 60 s');
  assert.equal(exitReason({ exitCode: 126 }), 'not executable (exit 126)');
  assert.equal(exitReason({ exitCode: 1 }), null);
  assert.equal(checkOutput('a\n', 'b\n'), 'a\nb');
  assert.equal(checkOutput('', ''), '');
  assert.ok(checkOutput('x'.repeat(10000), '').length <= 2000);
  assert.equal(batchQuestion([{ command: 'make test' }], '/p'), 'Tester will run this command in /p, each with a time limit, to check the work:\n1. make test');
});

test('agentCommandCheck: an agent\'s refusals, in source_run\'s order', async () => {
  const o = { folder: '/home/u/proj', findStop: noStop, findMailbox: noStop };
  assert.match((await agentCommandCheck('rm -rf .lumispec/agents', { ...o, context: { agent: 'Coder' } })).blocked, /cannot change \.lumispec/);
  assert.match((await agentCommandCheck('git checkout -b x', { ...o, context: { agent: 'Coder' } })).blocked, /^Blocked: agent "Coder" cannot create or switch branches/);
  assert.match((await agentCommandCheck('cd /etc && ls', { ...o, context: { agent: 'Coder' } })).blocked, /leaves it/);
  assert.match((await agentCommandCheck('killall node', { ...o, context: { agent: 'Coder' } })).blocked, /by name/);
  assert.match((await agentCommandCheck('sudo make install', { ...o, context: { agent: 'Coder' } })).blocked, /^Blocked: agent "Coder" cannot use sudo/);
  assert.match((await agentCommandCheck('mkdir -p /home/u/other', { ...o, context: { agent: 'Coder' } })).blocked, /^Blocked: agent "Coder" writes only in its own folder \(\/home\/u\/proj\)/);
  assert.deepEqual(await agentCommandCheck('sudo mkdir -p /home/u/other', { ...o, context: {} }), { ok: true }, 'the chat\'s own command');
  assert.deepEqual(await agentCommandCheck('git checkout -b x', { ...o, context: {} }), { ok: true }, 'the chat\'s own command: no agent refusals');
  assert.deepEqual(await agentCommandCheck('make test', { ...o, context: { agent: 'Coder' } }), { ok: true });
});

// 2026-12-24, tmp1: a Tester test named its own workspace; the fixer made that folder next to the
// project and copied its binary there — after trying both with sudo.
test('an agent\'s command: no write outside its folder, no sudo', () => {
  const root = '/home/ols/tmp1-coder-solo-1';
  const out = (c) => agentOutsideWriteProblem(c, root);
  // the run's own commands
  assert.match(out('whoami; id; ls -ld /home/ols; sudo -n mkdir -p /home/ols/tmp1-tester-coder-solo-1 2>&1; mkdir -p /home/ols/tmp1-tester-coder-solo-1 2>&1; ls -ld /home/ols/tmp1-tester-coder-solo-1 2>&1'),
    /^writes only in its own folder \(\/home\/ols\/tmp1-coder-solo-1\) and in temporary folders under \/tmp; "mkdir … \/home\/ols\/tmp1-tester-coder-solo-1" is outside them\. A path outside your folder that a test or a task names is not yours to create: leave it, and say so in your answer\.$/);
  assert.match(out('cp nc /home/ols/tmp1-tester-coder-solo-1/nc && python3 test_tester_final.py R2; echo R2:$?'), /"cp … \/home\/ols\/tmp1-tester-coder-solo-1\/nc" is outside/);
  for (const c of ['echo x > /home/ols/tmp1/notes.txt', 'make 2>>/etc/log', 'rm -rf ~/tmp1', 'touch "$HOME/.marker"', 'mv build/nc /usr/local/bin/', 'ls && tee /home/ols/x < a', 'ln -s nc /home/ols/bin/nc', '(cd src && install -m 755 nc /opt/nc)', 'chmod +x /home/ols/tmp1/nc', 'FOO=1 mkdir /srv/x', 'echo done > "/home/ols/out.txt"'])
    assert.ok(out(c), c);
  for (const c of ['make clean && make', 'mkdir -p build && cp nc build/', 'cp /usr/share/dict/words sample.txt', 'cat /etc/hostname > host.txt', 'mkdir -p /tmp/nc_left_test && cp nc /tmp/nc_left_test/', 'make >/tmp/out.txt 2>/dev/null', 'ls -ld /home/ols/tmp1-tester-coder-solo-1 2>&1 | head',
    `rm -rf ${root}/build`, 'rm -f nc test_nc', 'cp "$SRC" "$DEST"', 'echo "a > /b" | wc -c', 'python3 test.py R2; echo R2:$?', 'grep -n "mkdir /opt" Makefile', 'node -e "const f = (a) => a / 2"', 'cp nc', 'git commit -m "mv files"', `git commit -m 'send output > /var/log, later'`])
    assert.equal(out(c), null, c);
  assert.equal(out("cat > setup.sh <<'EOF'\nmkdir -p /opt/app\nrm -rf /var/lib/app\nEOF\nchmod +x setup.sh"), null, 'a here-document is text, not commands');
  assert.ok(out("cat > setup.sh <<'EOF'\necho hi\nEOF\nmkdir /opt/app"), 'what follows it is judged');
  assert.equal(agentOutsideWriteProblem('mkdir /opt/x', ''), null, 'no folder known: nothing to compare');

  assert.match(agentSudoProblem('cp nc /x 2>/dev/null || sudo cp nc /x'), /^cannot use sudo: it works with the user's own rights/);
  for (const c of ['sudo -n true', 'ls; su -c "make install"', 'X=1 doas make install', '/usr/bin/sudo ls']) assert.ok(agentSudoProblem(c), c);
  for (const c of ['grep -n sudo README.md', 'echo "run with sudo"', 'make install', './sudoku --help', "cat > i.sh <<'EOF'\nsudo make install\nEOF"]) assert.equal(agentSudoProblem(c), null, c);
});

test('agentCommandCheck: stopping llama-server and the mailbox always ask', async () => {
  const stop = async () => ({ line: 'pkill llama-server', file: null });
  const mail = async () => ({ line: 'imaplib.IMAP4_SSL', file: 'x.py' });
  const s = await agentCommandCheck('./restart.sh', { folder: '/p', context: {}, findStop: stop, findMailbox: noStop });
  assert.match(s.ask, /STOP llama-server[\s\S]*Run in \/p:\n\.\/restart\.sh$/);
  assert.match(s.denied, /did not approve stopping llama-server/);
  const m = await agentCommandCheck('python3 x.py', { folder: '/p', context: {}, findStop: noStop, findMailbox: mail });
  assert.match(m.ask, /MAILBOX[\s\S]*Found in x\.py/);
});

test('agentCommandCheck: a pip install that would reach the system Python is refused with the right command', async () => {
  const pyEnv = { venvPath: '/v', hasPip: false, bin: '/v/bin/python', kind: 'uv', install: (p) => `uv pip install ${p}` };
  const r = await agentCommandCheck('pip install requests', { folder: '/p', context: {}, pyEnv, findStop: noStop, findMailbox: noStop });
  assert.match(r.blocked, /would use the system pip/);
  assert.equal(r.suggestion, 'uv pip install requests');
});

test('runChecks: commands already approved this run are not asked again; the always-ask ones still are', async () => {
  const folder = dir();
  const asked = [];
  const context = { agent: 'Tester', autorun: false, confirmFn: async (q) => { asked.push(q); return true; } };
  const fake = async (cmd) => (cmd.includes('llama') ? { ask: 'stop llama?', denied: 'no' } : { ok: true });
  const out = await runChecks([{ row: 'R1', command: 'true' }, { row: 'R2', command: 'echo llama' }, { row: 'R3', command: 'echo new' }],
    { folder, context, guard: fake, preApproved: new Set(['true', 'echo llama']) });
  assert.deepEqual(asked.map(q => q.split('\n')[0]), ['stop llama?', 'Tester will run this command in ' + folder + ', each with a time limit, to check the work:']);
  assert.match(asked[1], /1\. echo new$/);
  assert.deepEqual(out.map(o => o.status), ['pass', 'pass', 'pass']);
});

// Live check 2026-12-18: `node --test --test-name-pattern "R99" file.js` matched no test and exited 0,
// the file reported as one passing test. Run here against the real test runner, so the rule follows
// Node's actual output.
test('runChecks: exit 0 with no test run is a fail, "no test ran" — real node --test, TAP and spec; a real match passes', async () => {
  const folder = dir();
  writeFileSync(join(folder, 'a.test.js'), "import { test } from 'node:test';\ntest('R1 counts lines', () => {});\ntest('R2 sorts', () => {});\n");
  writeFileSync(join(folder, 'b.test.js'), "import { test } from 'node:test';\ntest('other', () => {});\n");
  const checks = [
    { row: 'R1', command: 'node --test --test-name-pattern "R1 " a.test.js' },
    { row: 'R3', command: 'node --test --test-name-pattern "R3 " a.test.js' },
    { row: 'R4', command: 'node --test --test-name-pattern "R1 " a.test.js b.test.js' },
    { row: 'R5', command: 'node --test --test-reporter=spec --test-name-pattern "R9" a.test.js b.test.js' },
    { row: 'R6', command: 'node --test --test-reporter=spec --test-name-pattern "R2" a.test.js' },
    { row: 'R7', command: 'test -f a.test.js' },
  ];
  const ran = [];
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;   // as in the app: not inside a test runner
  const out = await runChecks(checks, { folder, env, context: { autorun: true }, guard: async () => ({ ok: true }), exec: async (cmd, o) => { ran.push(cmd); return (await import('../src/services/shellRun.js')).runShell(cmd, o); } });
  assert.deepEqual(out.map(o => [o.row, o.status]), [['R1', 'pass'], ['R3', 'fail'], ['R4', 'pass'], ['R5', 'fail'], ['R6', 'pass'], ['R7', 'pass']],
    'a file with no matching test beside one that ran is still a pass; a plain command is never read');
  assert.equal(out[1].noTest, true);
  assert.equal(out[1].exitCode, 0);
  assert.match(out[1].why, /^no test ran: no test matched — a\.test\.js was reported as passing with no test inside/);
  assert.match(out[3].why, /a\.test\.js, b\.test\.js were reported/);
  assert.equal(ran.filter(c => c.includes('"R3 "')).length, 1, 'not run again: running nothing twice says nothing new');
  assert.equal(out[0].noTest, undefined);
});

test('noTestRan: go, cargo, a zero count; other output leaves the pass alone; pytest\'s exit 5 is named', () => {
  assert.match(noTestRan('ok  \tpkg\t0.01s [no tests to run]\ntesting: warning: no tests to run'), /go test found no test/);
  assert.match(noTestRan('running 0 tests\n\ntest result: ok. 0 passed'), /cargo test ran 0 tests/);
  assert.equal(noTestRan('running 3 tests\n...\nrunning 0 tests\n'), null, 'doc tests run 0 beside the real ones');
  assert.match(noTestRan('TAP version 13\n1..0\n# tests 0\n# pass 0'), /counted 0 tests/);
  assert.equal(noTestRan('All 4 checks passed'), null);
  assert.equal(noTestRan(''), null);
  assert.equal(noTestRan('ok 1 - R1 parses a.js files\n1..1\n# tests 1'), null, 'a test whose name mentions a file is a test');
  assert.equal(exitReason({ exitCode: 5 }, 60), 'exit 5 (pytest: no tests collected)');
});

// 2026-12-24, tmp1: R6's check was bash-only, ran under sh (dash), and the only failure of the check was the check.
const PIPE = 'make test 2>&1 | tail -5; exit ${PIPESTATUS[0]}';
const DASH = 't_R21 PASS\n/bin/sh: 1: Bad substitution';

test('bashOnly: the constructs sh does not have, read outside single quotes only', () => {
  assert.deepEqual(bashOnly(PIPE), ['${PIPESTATUS[…]}']);
  assert.deepEqual(bashOnly('make test | tee log; test "${PIPESTATUS[0]}" -eq 0'), ['${PIPESTATUS[…]}'], 'expanded inside double quotes too');
  assert.deepEqual(bashOnly('[[ -f out.txt ]] && grep -q ok out.txt'), ['[[ … ]]']);
  assert.deepEqual(bashOnly('./nc --help; if [[ $? -eq 0 ]]; then exit 1; fi'), ['[[ … ]]']);
  assert.deepEqual(bashOnly('diff <(./prog a) <(./prog b)'), ['process substitution <( … )']);
  assert.deepEqual(bashOnly('grep -q x <<< "$(./prog)"'), ['a here-string <<<']);
  assert.deepEqual(bashOnly('set -eo pipefail; make test | tail -5'), ['set -o pipefail']);
  for (const fine of [
    'make test', 'python3 -m unittest t.T.test_r1 -v 2>&1', '[ -f a ] && test -s a', 'node --test --test-name-pattern "R3" t.js',
    "bash -c 'make test | tail -5; exit ${PIPESTATUS[0]}'", 'bash -c "set -o pipefail; [[ -f a ]]"' /* inside quotes: bash reads it */,
    `python3 -c 'm = [[ 1 ]]; print(m)'`, 'python3 -c "print(1 <(2))"', `awk 'BEGIN { if (1 <(2)) exit 0 }'`, 'echo "\\${PIPESTATUS[0]}"',
  ]) assert.deepEqual(bashOnly(fine), [], fine);
});

test('shProblem: names each row and what to do; null when every command is plain sh', () => {
  assert.equal(shProblem([{ row: 'R1', command: 'make test' }]), null);
  const m = shProblem([{ row: 'R1', command: 'make test' }, { row: 'R6', command: PIPE }, { row: 'setup', command: '[[ -x nc ]] || make' }]);
  assert.match(m, /^Check commands run with sh, not bash\. R6 uses \$\{PIPESTATUS\[…\]\}; setup uses \[\[ … \]\]: bash only/);
  assert.match(m, /Nothing was run\. Rewrite them: .*bash -c '…'\. Then call tester_checks again\.$/);
});

test('shellFault: only a bash-only command that sh rejected — the same error from inside the project is a finding', () => {
  assert.match(shellFault({ command: PIPE, output: DASH }), /^the check's own command failed in sh: it uses bash-only syntax \(\$\{PIPESTATUS\[…\]\}\)/);
  assert.match(shellFault({ command: '[[ -f a ]]', output: 'sh: 1: [[: not found' }), /\[\[ … \]\]/);
  assert.equal(shellFault({ command: 'make test', output: DASH }), null, 'a Makefile recipe with a bashism: the project\'s fault');
  assert.equal(shellFault({ command: PIPE, output: 't_R3 FAIL\nmake: *** [Makefile:12: test] Error 1' }), null, 'where sh is bash the command works: a real failure');
});

test('runChecks: a check sh rejected is a fail marked broken, with its reason, and is not run again', async () => {
  const ran = [];
  const exec = async (cmd) => { ran.push(cmd); return cmd === PIPE ? { exitCode: 2, stdout: 't_R21 PASS\n', stderr: '/bin/sh: 1: Bad substitution\n', timedOut: false } : { exitCode: 1, stdout: '', stderr: '/bin/sh: 1: Bad substitution\n', timedOut: false }; };
  const out = await runChecks([{ row: 'R6', command: PIPE }, { row: 'R7', command: 'make test' }], { folder: dir(), context: AUTO, guard: async () => ({ ok: true }), exec });
  assert.deepEqual(out.map(o => [o.status, o.broken]), [['fail', true], ['fail', undefined]]);
  assert.match(out[0].why, /bash-only syntax/);
  assert.equal(out[0].output, DASH);
  assert.deepEqual(ran, [PIPE, 'make test', 'make test'], 'the broken one once; a plain failure twice (flaky?)');
});

// 2026-12-25, tmp1: four first checks were `python3 -m pytest …` on a machine with no pytest.
const NOPYTEST = '/usr/bin/python3: No module named pytest';
test('runnerFault: the check\'s own runner is missing — not the program, and not a module the work was to build', () => {
  assert.match(runnerFault({ command: 'python3 -m pytest test_requirements.py::test_R1 -xvs', output: NOPYTEST, exitCode: 1 }), /^the check's own runner is not installed here: python has no module "pytest"/);
  assert.equal(runnerFault({ command: 'python3 -m mypkg --selftest', output: '/usr/bin/python3: No module named mypkg', exitCode: 1 }), null, 'the project\'s own module: a finding');
  assert.equal(runnerFault({ command: 'make test', output: NOPYTEST, exitCode: 2 }), null, 'from inside the project (a Makefile that calls pytest): a finding');
  assert.equal(runnerFault({ command: 'python3 -m pytest t.py', output: 'ModuleNotFoundError: No module named \'nc\'\n1 failed', exitCode: 1 }), null, 'a test that imports a missing module ran');
  assert.match(runnerFault({ command: 'pytest -q t.py', output: 'sh: 1: pytest: not found', exitCode: 127 }), /needs "pytest", which is not installed here/);
  assert.match(runnerFault({ command: 'cd t && expect run.exp', output: '/bin/sh: 1: expect: not found', exitCode: 127 }), /needs "expect"/);
  assert.equal(runnerFault({ command: './nc -V', output: 'sh: 1: ./nc: not found', exitCode: 127 }), null, 'the program itself is missing: a finding');
  assert.equal(runnerFault({ command: 'make test', output: 'sh: 1: pytest: not found\nmake: *** [Makefile:3: test] Error 127', exitCode: 2 }), null, 'not this command\'s own word, not exit 127');
  assert.match(checkFault({ command: PIPE, output: DASH }), /bash-only/);
  assert.match(checkFault({ command: 'python3 -m pytest t.py', output: NOPYTEST }), /pytest/);
});

test('runChecks: a check whose runner is missing is a fail marked broken, and is not run again', async () => {
  const ran = [];
  const exec = async (cmd) => { ran.push(cmd); return { exitCode: 1, stdout: '', stderr: NOPYTEST + '\n', timedOut: false }; };
  const out = await runChecks([{ row: 'R1', command: 'python3 -m pytest t.py::test_R1 -xvs' }], { folder: dir(), context: AUTO, guard: async () => ({ ok: true }), exec });
  assert.deepEqual([out[0].status, out[0].broken, ran.length], ['fail', true, 1]);
  assert.match(out[0].why, /not installed here/);
});
