// CHAT_MAX_TOOL_ROUNDS: the chat's tool rounds per turn, from .env (services/chatLimits.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clampChatRounds, DEFAULT_CHAT_TOOL_ROUNDS } from '../src/services/chatLimits.js';

test('CHAT_MAX_TOOL_ROUNDS: unset or unreadable is 20; whole rounds within 1–100', () => {
  for (const raw of [undefined, null, '', '  ', 'lots']) assert.equal(clampChatRounds(raw), DEFAULT_CHAT_TOOL_ROUNDS, String(raw));
  assert.equal(DEFAULT_CHAT_TOOL_ROUNDS, 20);
  assert.equal(clampChatRounds('40'), 40);
  assert.equal(clampChatRounds(' 35 '), 35);
  assert.equal(clampChatRounds('0'), 1);
  assert.equal(clampChatRounds('-5'), 1);
  assert.equal(clampChatRounds('500'), 100);
  assert.equal(clampChatRounds('12.6'), 13);
});
