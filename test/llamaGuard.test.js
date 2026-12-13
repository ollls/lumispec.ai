import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { stopsLlamaServer, scriptsNamedIn, findLlamaStop, llamaStopWarning } from '../src/services/llamaGuard.js';
import { describeLlamaFetchError } from '../src/services/models/llama.js';

const server = { pids: [7134], port: '8080' };

test('commands that stop llama-server are recognised', () => {
  for (const cmd of [
    "pkill -f 'llama.cpp/build/bin/llama-server'",
    'killall llama-server',
    'sudo pkill -9 llama-server && sleep 5',
    'kill -9 7134',
    'kill 7134; echo done',
    'kill $(pgrep -f llama-server)',
    'pgrep -f llama | xargs kill',
    'systemctl --user restart llama-server.service',
    'fuser -k 8080/tcp',
    'kill $(lsof -t -i:8080)',
    'PID=$(pgrep -f llama-server)\nsleep 1\nkill "$PID"',
    'import os, signal\nos.kill(7134, signal.SIGTERM)',
    "subprocess.run(['pkill', '-f', 'llama-server'])",
  ]) assert.ok(stopsLlamaServer(cmd, server), cmd);
});

test('ordinary commands are not', () => {
  for (const cmd of [
    'ps aux | grep llama-server',
    'curl -s http://localhost:8080/v1/models',
    '/home/u/llama.cpp/build/bin/llama-bench --help',
    'pkill -f my_script.py',
    'kill 71340',
    'kill 4321',
    'nvidia-smi; ls ~/llama.cpp',
    '# pkill llama-server\necho hello',
    'npm run build && echo "llama skill"',
    'python3 -c "print(1)"',
  ]) assert.equal(stopsLlamaServer(cmd, server), null, cmd);
});

test('a script the command names is read: the 2026-11-28 benchmark', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'guard-'));
  try {
    await writeFile(join(dir, 'bench_all.sh'), "#!/bin/bash\nset -u\npkill -f 'run-defiance-server-5090-p1.sh' 2>/dev/null\npkill -f 'llama.cpp/build/bin/llama-server' 2>/dev/null\nsleep 6\n");
    await writeFile(join(dir, 'ok.sh'), '#!/bin/bash\necho fine\n');
    assert.deepEqual((await scriptsNamedIn('bash bench_all.sh; echo "EXIT=$?"', dir)).map(s => s.path), [join(dir, 'bench_all.sh')]);

    const found = await findLlamaStop(`bash ${join(dir, 'bench_all.sh')}; echo "EXIT=$?"`, { cwd: '/', server });
    assert.equal(found.file, join(dir, 'bench_all.sh'));
    assert.match(found.line, /llama-server/);
    assert.match(llamaStopWarning(found), /STOP llama-server[\s\S]*bench_all\.sh/);

    assert.equal(await findLlamaStop('bash ok.sh && ls', { cwd: dir, server }), null);
    assert.deepEqual(await findLlamaStop('pkill llama-server', { cwd: dir, server }), { line: 'pkill llama-server', file: null });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('describeLlamaFetchError: "fetch failed" becomes a sentence, the rest passes through', () => {
  const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  const said = describeLlamaFetchError(refused, 'http://localhost:8080');
  assert.match(said.message, /llama-server is not reachable at http:\/\/localhost:8080 \(.*not running.*ECONNREFUSED\)/);
  assert.equal(said.cause, refused);

  const abort = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
  assert.equal(describeLlamaFetchError(abort, 'x'), abort);
  const other = new Error('llama-server 400: too long');
  assert.equal(describeLlamaFetchError(other, 'x'), other);
});

test('executedFiles: only files a command runs, not files it reads', async () => {
  const { executedFiles } = await import('../src/services/llamaGuard.js');
  const eq = (cmd, want) => assert.deepEqual(executedFiles(cmd), want, cmd);
  eq('ls -la; git log --oneline -5; git branch -a; node --version; cat package.json', []);
  eq('cat README.md && grep pkill notes.md', []);
  eq('node getatt.mjs', ['getatt.mjs']);
  eq('python3 -u tools/x.py --flag', ['tools/x.py']);
  eq('bash bench_all.sh; echo "EXIT=$?"', ['bench_all.sh']);
  eq('./run.sh && source env/activate.sh', ['./run.sh', 'env/activate.sh']);
  eq('sudo -E timeout 60 nice -n 5 python3.12 job.py', ['job.py']);
  eq('FOO=1 env BAR=2 /usr/bin/node scripts/a.js', ['scripts/a.js']);
  eq('node -e "require(\'x\')"', []);
  eq('cd tools && node --test test/mail.test.js', ['test/mail.test.js']);
  assert.ok(executedFiles('cat fetch.sh | bash').includes('fetch.sh'), 'piped into an interpreter: what it reads runs');
  eq('npm test', []);
});

test('scriptsNamedIn reads a file only when the command runs it (package.json in a cat is not a script)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'guard-'));
  try {
    await writeFile(join(dir, 'package.json'), '{"dependencies": {"imapflow": "^1.0.0"}}');
    await writeFile(join(dir, 'kill.sh'), 'pkill llama-server\n');
    assert.deepEqual(await scriptsNamedIn('ls; cat package.json kill.sh', dir), []);
    assert.deepEqual((await scriptsNamedIn('bash kill.sh', dir)).map(s => s.path), [join(dir, 'kill.sh')]);
    const { findMailboxAccess } = await import('../src/services/mailGuard.js');
    assert.equal(await findMailboxAccess('ls -la; cat package.json', { cwd: dir }), null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('every llama-server is protected: all their pids and ports, not only the watched one', () => {
  const two = { pids: [7134, 8200], ports: ['8080', '8081'] };
  for (const cmd of ['kill 8200', 'fuser -k 8081/tcp', 'kill $(lsof -t -i :8081)', 'kill -9 7134']) {
    assert.ok(stopsLlamaServer(cmd, two), cmd);
  }
  for (const cmd of ['kill 8201', 'fuser -k 8082/tcp']) assert.equal(stopsLlamaServer(cmd, two), null, cmd);
  assert.ok(stopsLlamaServer('fuser -k 8080/tcp', { port: '8080' }), 'one port, as before');
});

test('llamaServerIdentity: the ports of every llama-server in Models', async () => {
  const { llamaServerIdentity } = await import('../src/services/llamaGuard.js');
  const { useTestModels, resetModels } = await import('./helpers/models.js');
  const { modelStore } = await import('../src/services/models/index.js');
  try {
    useTestModels({ active: 'claude' });
    modelStore().add({ kind: 'llama', name: 'Second', url: 'http://localhost:8081' });
    const id = await llamaServerIdentity();
    assert.ok(id.ports.includes('8080') && id.ports.includes('8081'), JSON.stringify(id.ports));
    assert.ok(Array.isArray(id.pids));
  } finally { resetModels(); }
});
