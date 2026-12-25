// What other agents are told about the sealed Tester (build step 9): a checked agent's section,
// its caller's line, a closer's contract — generated from the boxes, in the prompt a run builds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildAgentPrompt, normalizeAgent } from '../src/services/agentLoop.js';
import { agentLine } from '../src/tools/plugin-agents.js';
import { runnableAgent } from '../src/services/agents.js';
import { checkedSection, checkedCallerNote, closerContract } from '../src/services/tester/texts.js';

const describe = (names) => ({ lines: names.map(n => `- ${n}: does ${n}`).join('\n'), missing: [] });
const agent = (over = {}) => ({ id: 'lead', name: 'Lead', description: 'Builds features.', prompt: 'Build it.', model: 'main', tools: ['source_read'], workspace: 'auto', team: [], ...over });
const promptOf = (a, extra = {}) => buildAgentPrompt(normalizeAgent({ ...runnableAgent(a), ...extra }), { describe }).prompt;

test('a checked agent is told the Tester checks it, from what a user sees', () => {
  const p = promptOf(agent({ checked: true }));
  assert.match(p, /\n\n## The Tester checks your work\n- After you, the Tester checks your work from the request alone, against its numbered requirements\. It reads only what a user sees — the README, the program's --help, the docs — so describe what you built there/);
  assert.match(p, /- If a requirement is not met, your caller gets the Tester's hint, and you may be called again with it: then do what the hint says\.\n/);
  assert.doesNotMatch(p, /commit your work before you answer/, 'its workspace commits for it');
  assert.ok(p.indexOf('## The Tester checks your work') < p.indexOf('Available tools:'), 'with the other facts about its run, before the tools');
});

test('in the project folder it is told to commit; with an After, that After runs on DONE only', () => {
  const p = promptOf(agent({ checked: true, workspace: 'off' }), { stages: { after: { name: 'Wiki', description: 'Keeps the wiki.', tools: [], replaces: false } } });
  assert.match(p, /You work in the project folder: commit your work before you answer — the Tester checks only what is committed\./);
  assert.match(p, /Wiki runs after you only when every requirement passes\./);
  assert.ok(p.indexOf('## Before and after you') < p.indexOf('## The Tester checks your work'));
});

test('a closer gets the contract; an ordinary agent gets neither section', () => {
  const p = promptOf(agent({ name: 'Closer', closer: true }));
  assert.match(p, /\n\n## You close after the Tester\n- You run only after the Tester's DONE on another agent's work/);
  assert.match(p, /The app deletes the Tester's branches after you\./);
  assert.doesNotMatch(p, /## The Tester checks your work/);
  const plain = promptOf(agent());
  assert.doesNotMatch(plain, /Tester/);
  const noTools = buildAgentPrompt(normalizeAgent({ ...runnableAgent(agent({ tools: [], checked: true })) }), { describe }).prompt;
  assert.match(noTools, /## The Tester checks your work/, 'a no-tools agent is told too');
});

test('the caller\'s line says the answer comes with a verdict, and to pass the hint on', () => {
  const line = agentLine({ ...agent({ checked: true }), useWhen: '', notFor: '' }, [], []);
  assert.match(line, /\(tools: source_read; several calls can run at once; checked by the Tester: its answer comes with DONE or NOT DONE — on NOT DONE, pass the hint on as it is\)$/);
  assert.doesNotMatch(agentLine({ ...agent(), useWhen: '', notFor: '' }, [], []), /Tester/);
});

test('texts', () => {
  assert.equal(checkedCallerNote(), 'checked by the Tester: its answer comes with DONE or NOT DONE — on NOT DONE, pass the hint on as it is');
  assert.match(checkedSection(), /^\n\n## The Tester checks your work\n- /);
  assert.match(closerContract(), /Settle that branch first\./);
  assert.match(closerContract(), /Never change the program's code, and never a test's expected values\./);
  // 2026-12-25, tmp1: both Closers that never answered had finished, then lost their rounds on the suite.
  const c = closerContract();
  assert.match(c, /\n- A test that itself runs the project's whole test command \(make test, npm test\) is never wired into that command — it would run itself: leave it out; the suite is that check already\.\n/);
  assert.match(c, /\n- Then run the whole suite once, with source_test\. [^\n]*If source_test ran no test, or has no command, run the project's own test command once with agent_source_run and say which — never move or rename files, or change the build file, so that a runner finds them\.\n/);
  assert.match(c, /\n- The suite passed and source_git "status" is clean: that is checked\. Do not check it again — go on, and answer\. Notes and docs you write afterwards change no test: commit them and answer, without another suite run\.\n/);
  assert.ok(c.indexOf('is never wired into') > c.indexOf('wire what stays into') && c.indexOf('is never wired into') < c.indexOf('run the whole suite once'), 'between settling the branch and running the suite');
});

// 2026-12-25, tmp33: a spec's "Assumed" reversed two requirements; the Tester passed all eight against the spec.
test('testerTask: with a spec, the request comes first', async () => {
  const { testerTask } = await import('../src/services/tester/prompt.js');
  const rows = [{ id: 'R1', title: 'Plain output mode', text: 'Plain output mode' }];
  const withSpec = testerTask({ task: 'Build logsum. 1. one line per level present', owner: 'Lead', rows, spec: 'plans/logsum.md' });
  assert.match(withSpec, /## The request Lead was given\nBuild logsum\. 1\. one line per level present\n\n## The request comes first\nplans\/logsum\.md was written from the request above/);
  assert.match(withSpec, /Where the spec — a requirement, or a line under "Assumed" — says something else than the request states \(more, less, or the opposite\), the request stands: test what the request says, so that work built to the spec fails that row, and name the difference in "unclear"\. Where the request is silent, the spec stands\.$/);
  assert.doesNotMatch(testerTask({ task: 'x', owner: 'Lead', rows, kept: true }), /The request comes first/, 'no spec: the rows are the request');
  assert.doesNotMatch(testerTask({ task: 'x', owner: 'Lead' }), /The request comes first/);
});

test('testerTask: the user\'s own words, after the request and before the spec rule', async () => {
  const { testerTask } = await import('../src/services/tester/prompt.js');
  const rows = [{ id: 'R1', title: 'Plain output mode', text: 'Plain output mode' }];
  const t = testerTask({ task: 'Build logsum, all four keys always.', owner: 'Lead', rows, spec: 'plans/logsum.md', said: 'Build logsum, levels with no lines left out.' });
  assert.match(t, /## The request Lead was given\nBuild logsum, all four keys always\.\n\n## What the user wrote\nBuild logsum, levels with no lines left out\.\n\nThe request above is the chat's wording of this message, and Lead worked from that wording\. Compare the two before you test\. Where the request says something else than the user wrote — a requirement changed, added, dropped or turned around — the user's words stand: test what the user wrote, so that work built to the changed wording fails that row, and name the difference in "unclear"\. Where the user's words can be read two ways, test the reading the request took and name the other reading in "unclear": that is the user's to settle\. tester_checks asks for "unclear" by name: one string per difference or second reading, \[\] when there is none\.\n\n## The request comes first\n/);
  assert.doesNotMatch(testerTask({ task: 'x', owner: 'Lead', rows }), /What the user wrote/);
});

test('lastUserText: the newest user message the page shows', async () => {
  const { lastUserText } = await import('../src/tools/plugin-agents.js');
  assert.equal(lastUserText({ messages: [{ role: 'user', content: 'first' }, { role: 'assistant', content: 'a' }, { role: 'user', content: ' second ' }, { role: 'assistant', content: '' }] }), 'second');
  assert.equal(lastUserText({ messages: [{ role: 'user', content: 'shown' }, { role: 'user', content: 'init', hidden: true }] }), 'shown');
  assert.equal(lastUserText({ messages: [{ role: 'user', content: [{ type: 'text', text: 'with a picture' }, { type: 'image' }] }] }), 'with a picture');
  assert.equal(lastUserText({ messages: [{ role: 'user', content: { text: 'object form' } }] }), 'object form');
  assert.equal(lastUserText(null), null);
});
