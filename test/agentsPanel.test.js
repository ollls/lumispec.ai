// Agents step 6: the panel's pure helpers (src/public/js/agents-panel.js) in a vm context —
// form ↔ REST body, unsaved-change detection, the tool picker's grouping, errors per field, the
// "offered" line of the list, and a run's timeline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SRC = readFileSync(new URL('../src/public/js/agents-panel.js', import.meta.url), 'utf8');
function load() {
  const sandbox = { window: { __agentsPanelNoUI: true }, console };
  vm.runInNewContext(SRC, sandbox);
  return sandbox.window.AgentsPanel;
}
const H = load();
const plain = (x) => JSON.parse(JSON.stringify(x));

test('a new agent\'s form starts from the defaults in Form mode; a saved one keeps its values and its prompt mode', () => {
  const defaults = { model: 'main', tools: [], maxRounds: 8, resultChars: 8000, tellLimits: true, think: false, enabled: true };
  assert.deepEqual(plain(H.formFromAgent({}, defaults)), { name: '', description: '', useWhen: '', notFor: '', model: 'main', tools: [], maxRounds: 8, resultChars: 8000, tellLimits: true, think: false, unattended: false, enabled: true, team: [], teamCalls: 6, offeredTo: 'chat', workspace: 'off', reportOnly: false, checked: false, closing: '', closer: false, before: '', beforeReplaces: false, after: '', afterReplaces: false, tellBeforeAfter: true, promptMode: 'form', role: '', how: '', ret: '', prompt: '' });
  const saved = { name: 'R', description: 'd', useWhen: 'u', notFor: 'n', model: 'claude', tools: ['web_fetch'], maxRounds: 3, resultChars: 2000, tellLimits: false, think: true, unattended: true, enabled: false, team: [], teamCalls: 12, offeredTo: 'chat', workspace: 'auto', reportOnly: true, checked: false, closing: '', closer: false, before: '', beforeReplaces: false, after: '', afterReplaces: false, tellBeforeAfter: true, prompt: 'p' };
  const f = H.formFromAgent(saved, defaults);
  assert.equal(f.promptMode, 'free', 'text that is not made of the sections opens as free text');
  assert.equal(f.prompt, 'p');
  assert.deepEqual(plain(H.payloadFromForm(f)), saved);
  const sectioned = H.formFromAgent({ ...saved, prompt: '## Role\nR\n\n## What to return\nX' });
  assert.equal(sectioned.promptMode, 'form');
  assert.deepEqual([sectioned.role, sectioned.how, sectioned.ret], ['R', '', 'X']);
});

test('the REST body: trimmed text, numbers as numbers, a non-number left for the server to refuse', () => {
  const body = H.payloadFromForm({ name: ' R ', description: ' d ', useWhen: ' u ', notFor: '', model: 'main', tools: ['a'], maxRounds: '12', resultChars: 'lots', tellLimits: 0, think: 'yes', enabled: 1, promptMode: 'free', prompt: '  keep  ' });
  assert.deepEqual(plain(body), { name: 'R', description: 'd', useWhen: 'u', notFor: '', model: 'main', tools: ['a'], maxRounds: 12, resultChars: 'lots', tellLimits: false, think: true, unattended: false, enabled: true, team: [], teamCalls: 6, offeredTo: 'chat', workspace: 'off', reportOnly: false, checked: false, closing: '', closer: false, before: '', beforeReplaces: false, after: '', afterReplaces: false, tellBeforeAfter: true, prompt: '  keep  ' });
});

test('Form ↔ free text: the parts round-trip; form → free keeps everything typed; free → form splits or keeps it under How to work', () => {
  const parts = { role: 'R', how: '- a\n## a heading of its own\n- b', ret: 'X' };
  const text = H.composePrompt(parts);
  assert.equal(text, '## Role\nR\n\n## How to work\n- a\n## a heading of its own\n- b\n\n## What to return\nX');
  assert.deepEqual(plain(H.parsePrompt(text)), parts);
  assert.equal(H.composePrompt({ role: '', how: 'only', ret: ' ' }), '## How to work\nonly', 'empty parts are left out');
  assert.equal(H.parsePrompt('intro\n## Role\nR'), null, 'text before the first section');
  assert.equal(H.parsePrompt('## What to return\nX\n## Role\nR'), null, 'out of order');
  assert.equal(H.parsePrompt('fetch cnn.com'), null);

  const form = { ...H.formFromAgent({}), ...parts };
  const free = H.switchMode(form, 'free');
  assert.equal(free.form.promptMode, 'free');
  assert.equal(free.form.prompt, text, 'typed parts carried into the free text');
  assert.equal(H.promptOf(free.form), H.promptOf(form), 'the same prompt either way: switching is not an unsaved change');
  assert.equal(H.sameForm(form, free.form), true);
  const back = H.switchMode(free.form, 'form');
  assert.deepEqual([back.form.role, back.form.how, back.form.ret], ['R', parts.how, 'X']);
  assert.equal(back.note, null);
  const loose = H.switchMode({ ...H.formFromAgent({}), promptMode: 'free', prompt: 'fetch cnn.com, titles only' }, 'form');
  assert.equal(loose.form.how, 'fetch cnn.com, titles only');
  assert.match(loose.note, /under "How to work"/);
});

test('presets: five, each a complete, valid agent in Form mode', () => {
  assert.deepEqual(plain(H.PRESETS.map(p => p.label)), ['Page reader', 'Web researcher', 'Extractor / list maker', 'Translator', 'Summarizer']);
  for (const p of H.PRESETS) {
    const f = H.formFromPreset(p, { model: 'main', tellLimits: true, enabled: true });
    assert.equal(f.promptMode, 'form', p.id);
    assert.ok(f.role && f.how && f.ret && f.description && f.useWhen && f.notFor, p.id);
    assert.ok(f.useWhen.length <= 150 && f.notFor.length <= 150, p.id);
    assert.equal(H.payloadFromForm(f).prompt, H.composePrompt(p));
  }
  assert.equal(H.PRESETS.find(p => p.id === 'web-researcher').think, true, 'the one that plans its calls thinks');
});

test('unsaved changes: tool order does not count, any field does', () => {
  const a = H.formFromAgent({ name: 'R', tools: ['a', 'b'], maxRounds: 8 });
  assert.equal(H.sameForm(a, H.formFromAgent({ name: 'R', tools: ['b', 'a'], maxRounds: '8' })), true);
  assert.equal(H.sameForm(a, H.formFromAgent({ name: 'R', tools: ['a'], maxRounds: 8 })), false);
  assert.equal(H.sameForm(a, H.formFromAgent({ name: 'R ', tools: ['a', 'b'], maxRounds: 8, prompt: 'x' })), false);
});

test('the tool picker: groups by plugin, usable and always-on groups first, open-access tools marked', () => {
  const groups = H.toolGroups([
    { name: 'mail', plugin: 'Mail', available: false },
    { name: 'web_fetch', plugin: 'Browser Search', available: true },
    { name: 'run_python', plugin: 'Execution', available: true, alwaysOn: true },
    { name: 'web_search', plugin: 'Browser Search', available: true },
  ]);
  assert.deepEqual(plain(groups.map(g => g.plugin)), ['Execution', 'Browser Search', 'Mail']);
  assert.deepEqual(plain(groups[1].tools.map(t => t.name)), ['web_fetch', 'web_search']);
  assert.equal(groups[0].tools[0].openAccess, 'runs any Python code');
  assert.equal(groups[1].tools[0].openAccess, null);
});

test('server errors land under their fields; the list says why an agent is not offered', () => {
  assert.deepEqual(plain(H.errorsByField([{ field: 'name', message: 'a' }, { field: 'name', message: 'b' }, { message: 'c' }])), { name: ['a', 'b'], form: ['c'] });
  assert.deepEqual(plain(H.offerState({ enabled: true, errors: [], warnings: [] })), { offered: true, text: 'offered to the chat' });
  assert.equal(H.offerState({ enabled: false }).text, 'switched off');
  assert.equal(H.offerState({ enabled: true, errors: [{ message: 'There is no tool called "x".' }] }).text, 'There is no tool called "x".');
  assert.equal(H.offerState({ enabled: true, errors: [], warnings: [{ field: 'tools', message: '"mail" is not available now' }] }).offered, false);
  const two = H.offerState({ enabled: true, errors: [], warnings: [
    { field: 'tools', message: '"web_fetch" is off (the Browser Search plugin, or the tool itself): …' },
    { field: 'tools', message: '"mail" is off (the Mail plugin, or the tool itself): …' }] });
  assert.equal(two.text, 'not offered — web_fetch, mail are off', 'a short row');
  assert.match(two.tip, /Browser Search plugin[\s\S]*Mail plugin/, 'every reason in the tooltip');
});

test('a run\'s timeline: rounds with waits and speed, tool calls with outcome, the end', () => {
  const rows = H.runRows({
    model: { label: 'llama.cpp', name: 'Qwen4' },
    events: [
      { type: 'start', t: 0 },
      { type: 'round_start', t: 3, round: 0, promptTokens: 941, limit: 131072, load: { busy: 1, total: 1 } },
      { type: 'first_token', t: 15000, round: 0, waitMs: 14997 },
      { type: 'round_end', t: 16000, round: 0, ms: 15997, completionTokens: 87, tokPerSec: 92.3, promptProcessed: 941, promptCached: 0 },
      { type: 'tool_start', t: 16001, name: 'web_fetch' },
      { type: 'tool_use', t: 16400, name: 'web_fetch', args: { url: 'https://a.example/' }, ms: 341, outcome: 'failed', detail: 'timeout', resultChars: 30, result: '{"error":"timeout"}' },
      { type: 'tool_use', t: 16500, name: 'current_datetime', args: {}, ms: 9, outcome: 'ok', resultChars: 148 },
      { type: 'end', t: 20000, status: 'done', ended: 'answer' },
    ],
  });
  const text = rows.map(r => r.text);
  assert.equal(text[0], 'started on llama.cpp (Qwen4)');
  assert.equal(text[1], 'round 1: prompt 941 of 131,072 tokens · server slots in use 1 of 1');
  assert.equal(rows[2].tone, 'warn', 'a wait over 10 s stands out');
  assert.equal(text[3], 'round 1 done in 16.0 s · 87 tokens written at 92.3 tok/s · prompt 941 read, 0 cached');
  assert.equal(text[4], '⚠ web_fetch — url: https://a.example/ · 341 ms · failed: timeout · 30 chars');
  assert.equal(rows[4].result, '{"error":"timeout"}');
  assert.equal(text[5], '✓ current_datetime — no arguments · 9 ms · 148 chars');
  assert.equal(text[6], 'done (answer)');
  assert.equal(rows.length, 7, 'tool_start rows are folded into their tool_use');
});

test('the Think checkbox: tickable only for a model that can think; the note says why not', () => {
  assert.equal(H.thinkState({ id: 'llama', label: 'llama.cpp', canThink: true }, false).can, true);
  assert.match(H.thinkState({ id: 'llama', canThink: true }, false).note, /^No reasoning: faster/);
  const claude = H.thinkState({ id: 'claude', label: 'Claude', model: 'claude-opus-5-5', canThink: false }, false);
  assert.equal(claude.can, false);
  assert.match(claude.note, /^Claude cannot have its thinking switched \(claude-opus-5-5\), so this has no effect\.$/);
  assert.match(H.thinkState({ id: 'main', canThink: false }, true).note, /^The chat's current model .* stored as on/);
});

test('the picker: off-plugin groups fold away unless the agent already uses one of their tools', () => {
  const groups = H.toolGroups([
    { name: 'web_fetch', plugin: 'Browser Search', available: true },
    { name: 'mail', plugin: 'Mail', available: false },
    { name: 'memory', plugin: 'Memories', available: false },
  ]);
  const a = H.splitGroups(groups, []);
  assert.deepEqual(plain(a.shown.map(g => g.plugin)), ['Browser Search']);
  assert.deepEqual(plain(a.folded.map(g => g.plugin)), ['Mail', 'Memories']);
  const b = H.splitGroups(groups, ['mail']);
  assert.deepEqual(plain(b.shown.map(g => g.plugin)), ['Browser Search', 'Mail'], 'a chosen tool stays in view');
  assert.equal(H.firstSentence('Fetch a web page. Give a "url" or a "tab".'), 'Fetch a web page.');
  assert.equal(H.firstSentence('Version 1.2 of x'), 'Version 1.2 of x', 'a dot inside a word is not a sentence end');
});

test('no tools: a live warning when the prompt asks to fetch or search; none for the presets; the list says so', async () => {
  const f = { ...H.formFromAgent({}), description: 'CNN headlines', role: 'Fetch headlines from cnn.com' };
  assert.match(H.noToolsWarning(f), /No tools are ticked, but the prompt asks it to reach outside the task \("Fetch"\)/);
  assert.equal(H.noToolsWarning({ ...f, tools: ['web_fetch'] }), null);
  for (const p of H.PRESETS) assert.equal(H.noToolsWarning(H.formFromPreset(p)), null, p.id);
  const o = H.offerState({ enabled: true, errors: [], warnings: [{ field: 'prompt', message: 'x' }] });
  assert.deepEqual(plain(o), { offered: true, warn: true, text: 'offered — but it has no tools for what its prompt asks' });
  const { NEEDS_TOOLS_RE } = await import('../src/services/agents.js');
  assert.equal(H.NEEDS_TOOLS_RE.source, NEEDS_TOOLS_RE.source, 'page and server use the same expression');
});

test('Think on a model that always thinks: shown on and fixed, whatever is stored', () => {
  const t = H.thinkState({ id: 'claude', label: 'Claude', model: 'claude-opus-5-5', canThink: false, alwaysThinks: true }, false);
  assert.equal(t.can, false);
  assert.equal(t.always, true);
  assert.match(t.note, /^Claude \(claude-opus-5-5\) always thinks: its thinking cannot be switched off/);
});

test('field chips: where each field goes, and the limits are enforced whether or not the agent is told', () => {
  const base = { name: 'R', description: 'd', model: 'main', tools: [], maxRounds: 8, resultChars: 8000, tellLimits: false, think: false, enabled: true, promptMode: 'free', prompt: 'p' };
  const at = (field, form) => Object.fromEntries(H.fieldRoutes(field, form).map(r => [r.to, r.on]));
  for (const f of H.FIELDS) assert.ok(H.fieldRoutes(f, base).length, `${f} has a chip`);
  for (const f of ['description', 'useWhen', 'notFor']) assert.deepEqual(at(f, base), { chat: true });
  assert.deepEqual(at('prompt', base), { agent: true });
  assert.deepEqual(at('think', base), { run: true });
  // limits: enforced always; in the prompt only with tellLimits
  assert.deepEqual(at('maxRounds', base), { agent: false, run: true });
  assert.deepEqual(at('resultChars', base), { agent: false, run: true });
  assert.deepEqual(at('maxRounds', { ...base, tellLimits: true }), { agent: true, run: true });
  assert.deepEqual(at('tellLimits', { ...base, tellLimits: true }), { agent: true });
  // name reaches the agent only as the empty-prompt fallback
  assert.deepEqual(at('name', base), { chat: true, agent: false });
  assert.deepEqual(at('name', { ...base, prompt: '  ' }), { chat: true, agent: true });
  assert.deepEqual(at('name', { ...base, promptMode: 'form', role: '', how: '', ret: '' }), { chat: true, agent: true });
  // model: shown to the chat only when not main; shapes the prompt only with tools
  assert.deepEqual(at('model', base), { chat: false, agent: false, run: true });
  assert.deepEqual(at('model', { ...base, model: 'claude', tools: ['web_fetch'] }), { chat: true, agent: true, run: true });
  assert.deepEqual(at('enabled', { ...base, enabled: false }), { chat: false, run: true });
  assert.ok(H.fieldRoutes('maxRounds', base)[0].tip.includes('Rounds left'));
});

test('teams in the panel: picker rows, a member cannot lead, offer lines, nested runs, the team chips', () => {
  const agents = [
    { id: 'lead', name: 'Lead', team: ['coder'] },
    { id: 'coder', name: 'Coder', team: [], offeredTo: 'team' },
    { id: 'tester', name: 'Tester', team: [] },
    { id: 'agent-designer', name: 'Agent designer', app: 'designer', team: [] },
  ];
  const forNew = H.teamChoices(agents, null, ['coder']);
  assert.deepEqual(plain(forNew.rows.map(r => [r.id, r.checked, !!r.blocked, r.note])), [
    ['lead', false, true, ''], ['coder', true, false, 'other agents only'], ['tester', false, false, ''],
  ], 'app agents never appear; a coordinator cannot be picked');
  assert.deepEqual(plain(H.teamChoices(agents, 'coder', []).leadBy), ['Lead']);

  assert.deepEqual(plain(H.offerState({ enabled: true, errors: [], warnings: [], offeredTo: 'team', leaders: ['Lead'] })),
    { offered: false, team: true, text: 'other agents only — called by Lead' });
  assert.equal(H.offerState({ enabled: true, errors: [], warnings: [], offeredTo: 'team', leaders: ['Lead'], stagedBy: ['Lead', 'Solo'] }).text,
    'other agents only — called by Lead, Solo', 'a coordinator that also runs it before or after is named once');
  assert.deepEqual(plain(H.stageChoices(agents, 'lead', 'ghost').map(r => [r.id, r.note])),
    [['', ''], ['coder', 'other agents only'], ['tester', ''], ['ghost', 'missing']], 'blank first, no self, no app agent, a missing saved value kept');
  const f = H.formFromAgent({ name: 'X', before: 'planner', beforeReplaces: true, afterReplaces: true });
  assert.deepEqual(plain([f.before, f.beforeReplaces, f.after, f.afterReplaces, f.tellBeforeAfter]), ['planner', true, '', false, true]);
  const p = H.payloadFromForm({ ...f, after: 'tester', afterReplaces: true, tellBeforeAfter: false });
  assert.deepEqual(plain([p.before, p.beforeReplaces, p.after, p.afterReplaces, p.tellBeforeAfter]), ['planner', true, 'tester', true, false]);
  assert.deepEqual(plain(H.fieldRoutes('after', { after: 'tester', tellBeforeAfter: false }).map(r => [r.to, r.on])), [['chat', false], ['agent', false], ['run', true]]);
  assert.match(H.offerState({ enabled: true, errors: [], warnings: [], offeredTo: 'team', leaders: [] }).text, /nothing can call it/);
  const blocked = H.offerState({ enabled: true, errors: [], warnings: [{ field: 'team', blocks: true, message: 'No one in its team can run now, so it is not offered.' }] });
  assert.equal(blocked.offered, false);
  const partial = H.offerState({ enabled: true, errors: [], warnings: [{ field: 'team', message: '"Coder" cannot run now (switched off): it is left out of the team.' }] });
  assert.deepEqual([partial.offered, partial.warn, partial.text], [true, true, 'offered — 1 team member cannot run now']);

  const runs = [
    { id: 'r4', agent: 'Other' },
    { id: 'r3', agent: 'Tester', parentRunId: 'r1' },
    { id: 'r2', agent: 'Coder', parentRunId: 'r1' },
    { id: 'r1', agent: 'Lead' },
    { id: 'r0', agent: 'Lost', parentRunId: 'gone' },
  ];
  assert.deepEqual(plain(H.nestRuns(runs).map(x => [x.run.id, x.depth])), [['r4', 0], ['r1', 0], ['r2', 1], ['r3', 1], ['r0', 0]]);
  const chain = [{ id: 'l', agent: 'Logger', parentRunId: 't', stage: 'after' }, { id: 't', agent: 'Tester', parentRunId: 's', stage: 'after' }, { id: 's', agent: 'Solo' }];
  assert.deepEqual(plain(H.nestRuns(chain).map(x => [x.run.id, x.depth, x.parent ?? null])), [['s', 0, null], ['t', 1, 'Solo'], ['l', 2, 'Tester']], 'an After\'s own After goes one level deeper');

  const at = (field, form) => Object.fromEntries(H.fieldRoutes(field, form).map(r => [r.to, r.on]));
  const base = { tools: [], team: [], offeredTo: 'chat', enabled: true, model: 'claude', prompt: 'p', promptMode: 'free' };
  assert.deepEqual(at('team', base), { chat: false, agent: false, run: true });
  assert.deepEqual(at('team', { ...base, team: ['coder'] }), { chat: true, agent: true, run: true });
  assert.deepEqual(at('model', { ...base, team: ['coder'] }), { chat: true, agent: true, run: true }, 'a team brings the tool-call syntax');
  assert.deepEqual(at('offeredTo', { ...base, offeredTo: 'team' }), { chat: false });
  assert.deepEqual(at('enabled', { ...base, offeredTo: 'team' }), { chat: false, run: true });
});

test('built-in agents: live list of changed shipped fields, one-field revert, the icon', async () => {
  const { BUILTINS } = await import('../src/services/builtinAgents.js');
  const d = BUILTINS.lead.defaults;
  const shipped = H.formFromAgent({ ...d, team: ['coder'], enabled: false });
  assert.deepEqual(plain(H.builtinFormChanges(shipped, d, ['coder'])), [], 'On is not a change');
  assert.deepEqual(plain(H.builtinFormChanges({ ...shipped, name: 'Lead 2' }, d, ['coder'])), [], 'a numbered default name is its name');
  const edited = { ...shipped, maxRounds: 3, tools: [...shipped.tools, 'web_fetch'], how: shipped.how + '\n- Be brief.' };
  assert.deepEqual(plain(H.builtinFormChanges(edited, d, ['coder'])), ['tools', 'maxRounds', 'prompt']);
  const back = H.revertBuiltinField(edited, 'prompt', d, ['coder']);
  assert.deepEqual(plain(H.builtinFormChanges(back, d, ['coder'])), ['tools', 'maxRounds']);
  assert.equal(back.maxRounds, 3, 'other edits stay');
  assert.deepEqual(plain(H.builtinFormChanges(H.revertBuiltinField({ ...shipped, team: [] }, 'team', d, ['coder']), d, ['coder'])), []);
  assert.match(H.toolsIcon(13), /^<svg [^>]*width="13"[\s\S]*Built-in agent/);
});

test('built-in links: kinds resolved to this install\'s ids; Before and After count as changes and revert', async () => {
  const { BUILTINS } = await import('../src/services/builtinAgents.js');
  const agents = [{ id: 'coder', builtin: 'coder' }, { id: 'planner', builtin: 'planner' }, { id: 'wiki', builtin: 'wiki' }, { id: 'closer-2', builtin: 'closer' }, { id: 'closer', name: 'Closer' }];
  const links = plain(H.resolveBuiltinLinks(BUILTINS.lead.links, agents));
  assert.deepEqual(links, { team: ['coder'], before: '', after: 'wiki', closing: 'closer-2' }, 'the user\'s own "closer" is not the built-in');
  assert.deepEqual(plain(H.resolveBuiltinLinks(BUILTINS.planner.links, [...agents, { id: 'lead', builtin: 'lead' }])), { team: [], before: '', after: 'lead', closing: '' });
  const d = BUILTINS.lead.defaults;
  const shipped = H.formFromAgent({ ...d, ...links });
  assert.deepEqual(plain(H.builtinFormChanges(shipped, d, links)), []);
  const noAfter = { ...shipped, after: '' };
  assert.deepEqual(plain(H.builtinFormChanges(noAfter, d, links)), ['after']);
  assert.deepEqual(plain(H.builtinFormChanges(H.revertBuiltinField(noAfter, 'after', d, links), d, links)), []);
  // Checked by Tester and Closing (2026-12-18): changes like any field, and revert to the template's
  const unchecked = { ...shipped, checked: false, closing: 'none' };
  assert.deepEqual(plain(H.builtinFormChanges(unchecked, d, links)).sort(), ['checked', 'closing']);
  const back = H.revertBuiltinField(H.revertBuiltinField(unchecked, 'checked', d, links), 'closing', d, links);
  assert.deepEqual(plain(H.builtinFormChanges(back, d, links)), []);
  assert.deepEqual(plain(H.resolveBuiltinLinks(undefined, agents)), { team: [], before: '', after: '', closing: '' });
});

// 2026-12-14: a step skipped because its plugin is off is visible before a run, on both agents.
test('a skipped After: the agent it runs after says "skips Wiki", Wiki says "skipped after Closer"', () => {
  const wiki = { enabled: true, errors: [], offeredTo: 'chat', stagedBy: ['Closer'], warnings: [
    { field: 'tools', message: '"wiki_scan" is off (the Wiki plugin, or the tool itself): …', offPlugin: 'Wiki' },
    { field: 'tools', message: '"wiki_index" is off (the Wiki plugin, or the tool itself): …', offPlugin: 'Wiki' }] };
  assert.equal(H.offerState(wiki).text, 'skipped after Closer — the Wiki plugin is off');
  assert.equal(H.offerState({ ...wiki, stagedBy: [] }).text, 'not offered — wiki_scan, wiki_index are off', 'run by nobody: as before');
  const closer = { enabled: true, errors: [], warnings: [{ field: 'after', message: 'After: "Wiki" is skipped while the Wiki plugin is off.', skips: 'Wiki', offPlugins: ['Wiki'] }] };
  assert.deepEqual(plain(H.skipsOf(closer)).map(w => w.skips), ['Wiki']);
  assert.deepEqual(plain(H.skipsOf({ warnings: [{ field: 'after', message: 'x' }] })), []);
  assert.deepEqual(plain(H.offPluginsIn(wiki)), ['Wiki'], 'the red dot on its row');
  assert.deepEqual(plain(H.offPluginsIn(closer)), []);
});

test('the list bulb: red off, amber plugin off, green offered, blue fine but not offered; only the plugin names as words', () => {
  const srcOff = [{ field: 'tools', offPlugin: 'Source Code', message: '"source_read" is off (the Source Code plugin, or the tool itself): …' }];
  const red = H.bulbOf({ enabled: false, warnings: srcOff });
  assert.equal(red.color, 'red');
  assert.deepEqual(plain(red.plugins), ['Source Code'], 'a switched-off agent still names the plugin it needs');
  assert.match(red.tip, /^Red — switched off.*\nAlso, the Source Code plugin is off/s);
  const amber = H.bulbOf({ enabled: true, errors: [], warnings: srcOff, offeredTo: 'team', leaders: ['Lead'] });
  assert.equal(amber.color, 'amber', 'a plugin off wins over "kept for its coordinators"');
  assert.match(amber.tip, /^Amber — on, but the Source Code plugin is off/);
  assert.equal(H.bulbOf({ enabled: true, errors: [], warnings: [{ field: 'model', message: 'Claude is not set up' }] }).color, 'amber');
  assert.equal(H.bulbOf({ enabled: true, errors: [], warnings: [{ field: 'team', blocks: true, message: 'No one in its team can run now' }], offeredTo: 'team', leaders: [] }).color, 'amber');
  const green = H.bulbOf({ enabled: true, errors: [], warnings: [] });
  assert.deepEqual([green.color, plain(green.plugins)], ['green', []]);
  assert.equal(H.bulbOf({ enabled: true, errors: [], warnings: [] }, { pluginOn: false }).color, 'blue', 'the Agents plugin off');
  const blue = H.bulbOf({ enabled: true, errors: [], warnings: [], offeredTo: 'team', leaders: ['Lead'] });
  assert.equal(blue.color, 'blue');
  assert.match(blue.tip, /called by Lead/);
});

test('an amber bulb\'s tip names the plugins that are off, not every tool of them', () => {
  const w = (t, p) => ({ field: 'tools', offPlugin: p, message: `"${t}" is off (the ${p} plugin, or the tool itself): …` });
  const tip = H.bulbOf({ enabled: true, errors: [], warnings: [w('source_read', 'Source Code'), w('source_git', 'Source Code'), w('wiki_scan', 'Wiki Index')] }).tip;
  assert.equal(tip, 'Amber — on, but the Source Code and Wiki Index plugins are off, so it cannot run. Turn them on in Plugins.');
});

test('a step skipped before or after the agent: a ⚠ flag and a line in the same tip', () => {
  const b = H.bulbOf({ enabled: true, errors: [], warnings: [{ field: 'after', skips: 'Wiki', offPlugins: ['Wiki Index'], message: 'After: "Wiki" is skipped while the Wiki Index plugin is off.' }] });
  assert.equal(b.color, 'green');
  assert.equal(b.skips, true);
  assert.equal(b.tip, 'Green — offered to the chat.\n⚠ After it, Wiki is skipped: the Wiki Index plugin is off.');
  assert.equal(H.bulbOf({ enabled: true, errors: [], warnings: [] }).skips, false);
});

// Step 11 (the sealed Tester): Checked by Tester, Closing and Closer in the editor.
test('closingChoices: the only Closer is the default; several ask for a choice; None always; a lost one marked', () => {
  const H = load();
  const c = (id, name, over = {}) => ({ id, name, closer: true, ...over });
  const plainOpts = (r) => JSON.parse(JSON.stringify(r));
  const one = plainOpts(H.closingChoices([c('closer', 'Closer'), { id: 'wiki', name: 'Wiki' }], 'lead', ''));
  assert.deepEqual(one.options, [{ value: '', label: 'Closer — the project\'s only Closer' }, { value: 'none', label: 'None — leave the Tester\'s tests on a branch for me' }]);
  assert.equal(one.needsChoice, false);
  const two = plainOpts(H.closingChoices([c('closer', 'Closer'), c('docs', 'Docs')], 'lead', ''));
  assert.deepEqual(two.options.map(o => o.value), ['', 'closer', 'docs', 'none']);
  assert.equal(two.options[0].label, '— pick a Closer —');
  assert.equal(two.needsChoice, true);
  assert.equal(H.closingChoices([c('closer', 'Closer'), c('docs', 'Docs')], 'lead', 'docs').needsChoice, false);
  assert.equal(H.closingChoices([c('closer', 'Closer'), c('docs', 'Docs')], 'lead', 'none').needsChoice, false);
  const none = plainOpts(H.closingChoices([{ id: 'wiki', name: 'Wiki' }], 'lead', 'wiki'));
  assert.deepEqual(none.options, [{ value: '', label: 'None — no agent is marked Closer yet' }, { value: 'wiki', label: 'Wiki (not a Closer)' }, { value: 'none', label: 'None — leave the Tester\'s tests on a branch for me' }]);
  assert.deepEqual(plainOpts(H.closingChoices([c('lead', 'Lead'), c('x', 'X', { app: 'designer' })], 'lead', '')).closers, [], 'never itself, never an app agent');
});

test('the form carries checked / closing / closer to the REST body; the chips say what each does', () => {
  const H = load();
  const f = H.formFromAgent({ name: 'Lead', checked: true, closing: 'closer' }, {});
  assert.deepEqual([f.checked, f.closing, f.closer], [true, 'closer', false]);
  const body = H.payloadFromForm(f);
  assert.deepEqual([body.checked, body.closing, body.closer], [true, 'closer', false]);
  assert.ok(H.FIELDS.includes('checked') && H.FIELDS.includes('closing') && H.FIELDS.includes('closer'), 'unsaved-change detection sees them');
  const routes = (field, form) => JSON.parse(JSON.stringify(H.fieldRoutes(field, form))).map(r => [r.to, r.on]);
  assert.deepEqual(routes('checked', { checked: true }), [['chat', true], ['agent', true], ['run', true]]);
  assert.deepEqual(routes('checked', {}), [['chat', false], ['agent', false], ['run', false]]);
  assert.match(H.fieldRoutes('checked', { checked: true })[2].tip, /NOT DONE: the chain stops/);
  assert.match(H.fieldRoutes('closing', { checked: true, closing: 'none' })[0].tip, /stay on a branch for you/);
  assert.deepEqual(routes('closer', { closer: true }), [['agent', true], ['run', true]]);
  assert.match(H.CHECKED_AFTER_NOTE, /^Runs after the Tester's check and the closing, only on DONE; on NOT DONE the chain stops here/);
});

test('the Tester\'s read-only page: the checked agents with their Closing, and the Closers', () => {
  const H = load();
  const agents = [
    { id: 'lead', name: 'Lead', checked: true, closing: '' },
    { id: 'solo', name: 'Coder Solo', checked: true, closing: 'none' },
    { id: 'x', name: 'X', checked: true, closing: 'wiki' },
    { id: 'closer', name: 'Closer', closer: true },
    { id: 'wiki', name: 'Wiki' },
    { id: 'designer', name: 'Agent designer', app: 'designer', checked: true },
  ];
  assert.deepEqual(JSON.parse(JSON.stringify(H.testerOverview(agents))), {
    checked: [{ name: 'Lead', closing: 'Closer' }, { name: 'Coder Solo', closing: 'None' }, { name: 'X', closing: 'Wiki (not a Closer: none closes)' }],
    closers: ['Closer'],
  });
  assert.equal(H.testerOverview([...agents, { id: 'docs', name: 'Docs', closer: true }]).checked[0].closing, 'not chosen: none closes');
  assert.equal(H.TESTER_ID, '__tester');
});

test('a check row\'s result in words (the Runs tab)', () => {
  const H = load();
  assert.equal(H.checkRowWords({ result: 'pass' }), 'passed');
  assert.equal(H.checkRowWords({ result: 'fail', exit: 1, why: 'timed out after 60 s' }), 'failed, exit 1 — timed out after 60 s');
  assert.equal(H.checkRowWords({ result: 'changed-after-fail' }), 'passed only after its test changed');
  assert.equal(H.checkRowWords({ result: 'pass', flags: ['passes-before'] }), 'passed (passes-before)');
});

test('openLineText: the project\'s open check in one line', () => {
  const t = H.openLineText({ owner: 'Coder Solo', failing: [{ req: 'R8' }, { req: 'R11d' }, { req: 'R8', earlier: true }], at: null });
  assert.equal(t, 'Open: Coder Solo · NOT DONE · 2 failing (R8, R11d)');
  assert.equal(H.openLineText(null), '');
});

test('projectMdNote: the PROJECT.md reminder from 3 commits, or when there is none', () => {
  assert.equal(H.projectMdNote(null), null);
  assert.equal(H.projectMdNote({ agent: 'Project', tracked: true, since: H.PROJECT_MD_STALE - 1 }), null);
  assert.deepEqual(JSON.parse(JSON.stringify(H.projectMdNote({ agent: 'Project', tracked: true, since: 4 }))), { text: 'PROJECT.md: 4 commits since it was last updated.', button: 'Update it' });
  assert.equal(H.projectMdNote({ agent: 'Project', tracked: false, since: 2 }).button, 'Create it');
});
