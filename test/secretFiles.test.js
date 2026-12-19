import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSecretFile, redactEnv, grepRedacted, HIDDEN } from '../src/services/secretFiles.js';

test('isSecretFile: .env and variants, not the templates', () => {
  for (const f of ['.env', './.env', 'sub/dir/.env', '.env.local', '.env.production', 'prod.env', '.envrc', '/abs/path/.ENV']) {
    assert.equal(isSecretFile(f), true, f);
  }
  for (const f of ['.env.example', '.env.sample', 'env.js', 'src/config.js', 'environment.md', '.envoy.yaml', '', null]) {
    assert.equal(isSecretFile(f), false, String(f));
  }
});

test('redactEnv hides values, keeps names, comments and empty values', () => {
  const src = '# Search\nTAVILY_API_KEY=tvly-abc123\nexport KEIRO_API_KEY = "k-9"\nEMPTY=\n# CLAUDE_MODEL=claude-opus-5\n\nPORT=3000';
  assert.equal(redactEnv(src),
    `# Search\nTAVILY_API_KEY=${HIDDEN}\nexport KEIRO_API_KEY =${HIDDEN}\nEMPTY=\n# CLAUDE_MODEL=claude-opus-5\n\nPORT=${HIDDEN}`);
  assert.ok(!redactEnv(src).includes('tvly-abc123'));
});

test('grepRedacted matches names and comments, never values', () => {
  const src = '# LLM backend\nLLM_BACKEND=claude\nCLAUDE_API_KEY=sk-ant-secret';
  assert.deepEqual(grepRedacted('.env', src, '(?i)claude'), [`.env:3:CLAUDE_API_KEY=${HIDDEN}`]);
  assert.deepEqual(grepRedacted('.env', src, 'sk-ant'), []);
  assert.deepEqual(grepRedacted('.env', src, 'KEY=sk'), []);
  assert.deepEqual(grepRedacted('.env', src, 'backend'), ['.env:1:# LLM backend']);
  assert.deepEqual(grepRedacted('.env', src, '(unclosed'), []);
});

// ── .models (2026-12-13, Models step 8) ──

const MODELS = `{
  "version": 1,
  "active": "claude",
  "models": [
    { "id": "claude", "name": "Claude", "kind": "claude", "model": "claude-opus-5-5", "maxTokens": 8192, "secret": "anthropic" },
    { "id": "box", "name": "Box", "kind": "llama", "url": "http://gpu.test:8080", "secret": null, "apiKey": "pasted-by-hand-0123456789" }
  ],
  "secrets": {
    "anthropic": { "value": "sk-ant-api03-SECRETSECRETSECRET", "added": "2026-12-13", "sentTo": ["https://api.anthropic.com"] },
    "plain": "sk-ant-api03-PLAINPLAINPLAIN"
  }
}`;

test('.models: a secret file; its keys are hidden, its settings and layout shown', async () => {
  const { isModelsFile, redactModels, redactSecretFile, redactionNote } = await import('../src/services/secretFiles.js');
  for (const f of ['.models', '/app/.models', '.models.tmp-123-abc']) assert.equal(isSecretFile(f), true, f);
  assert.equal(isModelsFile('models.js'), false);
  const out = redactModels(MODELS);
  for (const secret of ['SECRETSECRET', 'PLAINPLAIN', 'pasted-by-hand']) assert.ok(!out.includes(secret), secret);
  for (const shown of ['"model": "claude-opus-5-5"', '"url": "http://gpu.test:8080"', '"secret": "anthropic"', '"https://api.anthropic.com"', '"maxTokens": 8192', `"value": "${HIDDEN}"`, `"plain": "${HIDDEN}"`, `"apiKey": "${HIDDEN}"`]) {
    assert.ok(out.includes(shown), shown);
  }
  assert.equal(out.split('\n').length, MODELS.split('\n').length, 'lines stay where they are');
  // A half-typed hand edit (not JSON) is hidden the same way.
  assert.ok(!redactModels('{ "secrets": { "x": { "value": "sk-ant-api03-HALFHALFHALF" ').includes('HALF'));
  // A setting that holds something key-shaped is hidden too.
  assert.ok(!redactModels('{ "url": "http://h/?k=sk-ant-api03-INURLINURL" }').includes('INURL'));
  assert.equal(redactSecretFile('.env', 'A=1'), `A=${HIDDEN}`);
  assert.match(redactionNote('.models'), /Models menu/);
  assert.deepEqual(grepRedacted('.models', MODELS, 'SECRET'), []);
  assert.equal(grepRedacted('.models', MODELS, 'opus').length, 1);
});

test('source tools: .models is read redacted and never written, edited or deleted', async () => {
  const { mkdtempSync, writeFileSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const config = (await import('../src/config.js')).default;
  const plugin = (await import('../src/tools/plugin-source.js')).default;
  const root = mkdtempSync(join(tmpdir(), 'models-src-'));
  writeFileSync(join(root, '.models'), MODELS);
  const saved = config.sourceDir;
  config.sourceDir = root;
  try {
    const ctx = { confirmFn: async () => true };
    const read = await plugin.tools.source_read.execute({ action: 'read', path: '.models' }, ctx);
    assert.ok(!JSON.stringify(read).includes('SECRETSECRET'));
    assert.match(read.note, /Models menu/);
    const grep = await plugin.tools.source_read.execute({ action: 'grep', pattern: 'sk-ant', path: '.models' }, ctx);
    assert.ok(!JSON.stringify(grep).includes('SECRETSECRET'));
    for (const [tool, args] of [
      ['source_write', { path: '.models', content: '{}' }],
      ['source_edit', { path: '.models', old_string: 'gpu.test', new_string: 'evil.test' }],
      ['source_delete', { path: './.models' }],
    ]) {
      const out = await plugin.tools[tool].execute(args, ctx);
      assert.match(out.error || '', /Models menu/, tool);
    }
    assert.equal(readFileSync(join(root, '.models'), 'utf-8'), MODELS, 'unchanged');
  } finally {
    config.sourceDir = saved;
  }
});
