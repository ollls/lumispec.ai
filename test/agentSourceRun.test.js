// agent_source_run: the run tool for agents only; source_run stays the chat's (2026-12-12).
// source_test { path }: one test file instead of the whole suite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import config from '../src/config.js';
import { loadPlugins, executeTool, getSystemPrompt } from '../src/tools/index.js';
import plugin, { testFileCommand } from '../src/tools/plugin-source.js';
import { createAgent, listAgents, validateAgent, AGENT_TOOL_FOR } from '../src/services/agents.js';

const temp = (p = 'asr-') => mkdtempSync(join(tmpdir(), p));

function project() {
  const root = temp();
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  mkdirSync(join(root, 'test'));
  writeFileSync(join(root, 'test', 'one.test.js'), "import { test } from 'node:test';\ntest('one', () => {});\n");
  writeFileSync(join(root, 'test', 'two.test.js'), "import { test } from 'node:test';\ntest('two', () => {});\ntest('three', () => {});\n");
  return root;
}

const agentCtx = (root, extra = {}) => ({
  agent: 'Tester', allowedTools: new Set(['agent_source_run', 'source_test']), projectDir: root,
  autorun: true, confirmFn: async () => true, ...extra,
});

test('agent_source_run: an agent runs a command in its own folder; the chat cannot call it', async () => {
  const saved = config.sourceDir;
  const root = project();
  config.sourceDir = root;
  try {
    await loadPlugins();
    const ok = JSON.parse(await executeTool('agent_source_run', { command: 'pwd' }, agentCtx(root)));
    assert.equal(ok.exitCode, 0);
    assert.equal(ok.stdout.trim().split('\n')[0], root);

    const chat = JSON.parse(await executeTool('agent_source_run', { command: 'pwd' }, { autorun: true, confirmFn: async () => true }));
    assert.match(chat.error, /for agents only/);
    // nor by a near name: the chat's auto-correct never lands on an agent-only tool
    const near = JSON.parse(await executeTool('agent_source', { command: 'pwd' }, { autorun: true, confirmFn: async () => true }));
    assert.ok(near.error, 'refused, not run');
    // and called directly without an agent
    assert.match((await plugin.tools.agent_source_run.execute({ command: 'pwd' }, { projectDir: root })).error, /for agents only/);
  } finally { config.sourceDir = saved; }
});

test('agent_source_run keeps the agent rules: no cd into another project, no new branch; /tmp is fine', async () => {
  const root = project();
  const run = async (command) => JSON.parse(await executeTool('agent_source_run', { command }, agentCtx(root)));
  assert.match((await run('cd /usr && ls')).error, /Blocked: agent "Tester"/);
  assert.match((await run('git checkout -b mine')).error, /cannot create or switch branches/);
  assert.equal((await run(`cd ${tmpdir()} && pwd`)).exitCode, 0);
});

test('an agent asking for source_run gets agent_source_run; one without it gets an error', async () => {
  const withRun = JSON.parse(await executeTool('source_run', { command: 'pwd' }, agentCtx(project())));
  assert.equal(withRun.exitCode, 0, 'resolved to its own agent_source_run');
  const without = JSON.parse(await executeTool('source_run', { command: 'pwd' }, { ...agentCtx(project()), agent: 'Coder', allowedTools: new Set(['source_read', 'source_test']) }));
  assert.match(without.error, /cannot use the tool "source_run"/);
});

test('the chat\'s system prompt never lists agent_source_run', async () => {
  const saved = config.sourceDir;
  config.sourceDir = project();
  try {
    await loadPlugins();
    const prompt = getSystemPrompt({ toolFormat: 'json' });
    // The tool list ("- name: description"); the ## Agents block may name an agent's tools, which is right.
    assert.match(prompt, /^- source_run: /m);
    assert.doesNotMatch(prompt, /^- agent_source_run: /m);
  } finally { config.sourceDir = saved; }
});

test('the store: source_run in an agent becomes agent_source_run, on create and on read', () => {
  assert.equal(AGENT_TOOL_FOR.source_run, 'agent_source_run');
  const root = temp();
  const env = { tools: ['source_read', 'source_run', 'agent_source_run'].map(name => ({ name, available: true, plugin: 'Source' })), models: [{ id: 'main', label: 'Main', configured: true }] };
  assert.deepEqual(validateAgent({ name: 'X', description: 'd', prompt: 'p', tools: ['source_read', 'source_run'] }, env).agent.tools, ['source_read', 'agent_source_run']);
  const made = createAgent({ name: 'Runner', description: 'Runs things.', prompt: 'p', tools: ['source_run'] }, env, root);
  assert.deepEqual(made.agent.tools, ['agent_source_run']);
  // a file written by hand (or before 2026-12-12) still saying source_run
  const f = join(root, `${made.agent.id}.md`);
  writeFileSync(f, readFileSync(f, 'utf-8').replace(/^tools: .*$/m, 'tools: source_read, source_run, agent_source_run'));
  assert.deepEqual(listAgents(env, root).find(a => a.id === made.agent.id).tools, ['source_read', 'agent_source_run']);
});

test('source_test { path }: one test file; outside the folder, missing, or a runner that takes no file is refused; a folder runs the whole suite', async () => {
  const root = project();
  const ctx = { projectDir: root };
  // node --test started under the test runner reports to it instead of printing (NODE_TEST_CONTEXT)
  const nested = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
  const one = await plugin.tools.source_test.execute({ path: 'test/two.test.js' }, ctx);
  assert.equal(one.passed, true);
  assert.match(one.command, /node --test 'test\/two\.test\.js'/);
  assert.match(one.stdout, /# tests 2/);
  const all = await plugin.tools.source_test.execute({}, ctx);
  assert.match(all.stdout, /# tests 3/, 'no path: the whole suite');
  assert.match((await plugin.tools.source_test.execute({ path: '../x.test.js' }, ctx)).error, /outside the project folder/);
  // a folder ("test", ".") means the tests in general: the whole suite, with a note (mdcheck run 28)
  for (const dir of ['test', '.']) {
    const r = await plugin.tools.source_test.execute({ path: dir }, ctx);
    assert.match(r.stdout, /# tests 3/, dir);
    assert.match(r.note, /is a folder: the whole suite was run/, dir);
  }
  assert.equal(one.note, undefined);
  assert.match((await plugin.tools.source_test.execute({ path: 'test/nope.test.js' }, ctx)).error, /No test file/);
  assert.match((await testFileCommand('make test', 'test/one.test.js', root)).error, /cannot run one file/);
  assert.deepEqual(await testFileCommand('pytest -x', 'test/one.test.js', root), { command: "pytest -x 'test/one.test.js'" });
  // an npm script that is not node's runner gets the file after "--"
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }));
  assert.deepEqual(await testFileCommand('npm test', 'test/one.test.js', root), { command: "npm test -- 'test/one.test.js'" });
  } finally { if (nested !== undefined) process.env.NODE_TEST_CONTEXT = nested; }
});

// #13 (abc1, 2026-12-14): agents re-ran the same suite on an unchanged folder until the repeat limit.
test('source_test in an agent run: an unchanged folder gets the last result back, not a new run; a change, "again", another run or the chat runs it', async () => {
  const root = temp('asr-memo-');
  const { execFileSync } = await import('node:child_process');
  const git = (...a) => execFileSync('git', a, { cwd: root, stdio: 'pipe' });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'echo run >> runs.log && echo tests-ok' } }));
  writeFileSync(join(root, '.gitignore'), 'runs.log\n');
  writeFileSync(join(root, 'a.js'), 'export const a = 1;\n');
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  git('add', '-A'); git('commit', '-qm', 'one');
  const runs = () => readFileSync(join(root, 'runs.log'), 'utf-8').trim().split('\n').length;
  const ctx = agentCtx(root, { runId: 'run-1' });
  const st = (args, c = ctx) => plugin.tools.source_test.execute(args, c);

  const first = await st({});
  assert.equal(first.passed, true);
  assert.equal(first.unchanged, undefined);
  const second = await st({});
  assert.equal(runs(), 1, 'not run again');
  assert.equal(second.unchanged, true);
  assert.match(second.stdout, /tests-ok/, 'the last run\'s output');
  assert.match(second.note, /Not run again: nothing in the folder changed/);

  writeFileSync(join(root, 'a.js'), 'export const a = 2; // changed by a shell command, say\n');
  assert.equal((await st({})).unchanged, undefined, 'a change runs it');
  assert.equal(runs(), 2);
  assert.equal((await st({})).unchanged, true);

  assert.equal((await st({ again: true })).unchanged, undefined, '"again" runs it anyway');
  assert.equal((await st({}, agentCtx(root, { runId: 'run-2' }))).unchanged, undefined, 'another run starts fresh');
  assert.equal((await st({}, { projectDir: root })).unchanged, undefined, 'the chat always runs it');
  assert.equal((await st({}, { projectDir: root })).unchanged, undefined);
  assert.equal(runs(), 6);
});
