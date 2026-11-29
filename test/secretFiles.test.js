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
