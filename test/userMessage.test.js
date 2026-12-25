import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withUserMessage, hasUserMessage, USER_MESSAGE_HEADING } from '../src/services/userMessage.js';
import { runAgentTool } from '../src/tools/plugin-agents.js';
import { testerTask } from '../src/services/tester/prompt.js';

const USER = 'Build logsum. 2. `--json` prints the same counts as one JSON object, levels with no lines left out.';
const TASK = 'Write a spec for logsum. 2. Levels with zero matching lines are NOT left out — every key is always present.';

// 2026-12-25, test34 and test36: the chat's task turned "levels with no lines left out" around; every agent after it had only that.
test('withUserMessage: the user\'s message after the chat\'s task, with the rule that its words stand', () => {
  const t = withUserMessage(TASK, USER);
  assert.ok(t.startsWith(TASK + "\n\n## The user's message, word for word\n" + USER + '\n\nThe task above is the chat\'s wording of this message, written for you:'));
  assert.match(t, /Where it states a requirement differently from the message — changed, widened, narrowed or turned around — the message's words stand\. Where words of the message can be read two ways, take the reading the task took and say in your answer that you did\.$/);
  assert.equal(hasUserMessage(t), true);
  assert.equal(withUserMessage(t, USER), t, 'once');
  assert.equal(withUserMessage(TASK, 'continue'), TASK, 'a few words point elsewhere');
  assert.equal(withUserMessage(`Do this: ${USER}`, USER), `Do this: ${USER}`, 'the task already holds it word for word');
  assert.equal(withUserMessage(TASK, 'Continue the open check in this project: call Lead again with this hint as it is.\n\nNOT DONE — 2 of 6 checks did not pass.'), TASK, 'a Continue text is the chat\'s own');
  assert.equal(withUserMessage(TASK, null), TASK);
  assert.equal(hasUserMessage(TASK), false);
});

test('agent tool: a call by the chat carries the user\'s message; a team member\'s brief does not', async () => {
  const seen = [];
  const agent = { id: 'solo', name: 'Solo', prompt: 'p', tools: [], enabled: true };
  const deps = {
    find: () => agent, list: () => [agent],
    conversation: () => ({ id: 'c1', messages: [{ role: 'user', content: USER }, { role: 'assistant', content: '' }] }),
    run: async (a, task) => { seen.push(task); return { text: 'ok', toolUses: [], rounds: 1, ended: 'answer' }; },
  };
  await runAgentTool({ name: 'Solo', task: TASK }, { conversationId: 'c1' }, deps);
  assert.equal(seen.length, 1);
  assert.ok(seen[0].includes(TASK) && seen[0].includes(USER_MESSAGE_HEADING + '\n' + USER), seen[0].slice(0, 300));
});

test('testerTask: a request that carries the user\'s message gets the rule, not the message twice', () => {
  const request = withUserMessage(TASK, USER);
  const t = testerTask({ task: request, owner: 'Lead', inRequest: true });
  assert.equal(t.split(USER).length, 2, 'the message once');
  assert.match(t, /## The user's words stand\nThe request above ends with the user's own message, word for word; what stands before it is the chat's wording of that message, and Lead had both\./);
  assert.doesNotMatch(t, /## What the user wrote/);
  assert.doesNotMatch(testerTask({ task: TASK, owner: 'Lead' }), /The user's words stand/);
});
