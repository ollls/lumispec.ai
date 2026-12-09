// Phase 0 of the ModelClient migration (modelclient.md, "Risks: KV prefix"): the system prompt,
// byte for byte, per backend and tool-call format. Phases 2–3 move the code that picks the format
// and the backend-only Tool rules into the model clients; a change to this text would make every
// local conversation re-read its whole prompt. No plugins are loaded, so what is pinned is the
// app's own text — the part those phases touch — independent of the user's plugin settings.
//
// Snapshots: test/fixtures/system-prompt/<backend>-<format>.txt. To accept a deliberate change:
// UPDATE_SNAPSHOTS=1 node --test test/systemPromptSnapshot.test.js, and commit the diff with it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import config from '../src/config.js';
import { getSystemPrompt } from '../src/tools/index.js';

const saved = { backend: config.llm.backend, location: config.location };
after(() => { config.llm.backend = saved.backend; config.location = saved.location; });

// The machine's time zone and the .env location are the only inputs that differ between machines.
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const normalize = (s) => s.split(`timezone is ${TZ}.`).join('timezone is <TZ>.');

const CASES = [
  { backend: 'llama', format: 'json' },
  { backend: 'llama', format: 'xml' },
  { backend: 'claude', format: 'json' },
];

for (const { backend, format } of CASES) {
  test(`system prompt unchanged: ${backend} · ${format}`, () => {
    config.llm.backend = backend;
    config.location = 'Testville, CA';
    const got = normalize(getSystemPrompt({ toolFormat: format }));
    const file = new URL(`./fixtures/system-prompt/${backend}-${format}.txt`, import.meta.url);
    if (process.env.UPDATE_SNAPSHOTS) writeFileSync(file, got);
    assert.equal(got, readFileSync(file, 'utf8'));
  });
}

test('system prompt: the default format is the one detected (json before any reading)', () => {
  config.llm.backend = 'llama';
  config.location = 'Testville, CA';
  assert.equal(getSystemPrompt(), getSystemPrompt({ toolFormat: 'json' }));
});
