/**
 * The chat's tool loop limits that `.env` can change. Pure.
 *
 * CHAT_MAX_TOOL_ROUNDS (2026-12-13): the chat's tool rounds in one turn were fixed at 20. In the abc
 * run (a C project built with agents) the chat ran out of rounds while fixing and testing the code
 * itself, with a fix applied but not yet checked. Agents keep their own per-agent limit (maxRounds).
 */
export const DEFAULT_CHAT_TOOL_ROUNDS = 20;
export const CHAT_TOOL_ROUNDS_RANGE = [1, 100];

/** CHAT_MAX_TOOL_ROUNDS from .env → whole rounds within 1–100; anything unreadable is the default. */
export function clampChatRounds(raw) {
  const n = Math.round(Number(raw));
  if (raw == null || String(raw).trim() === '' || !Number.isFinite(n)) return DEFAULT_CHAT_TOOL_ROUNDS;
  return Math.min(CHAT_TOOL_ROUNDS_RANGE[1], Math.max(CHAT_TOOL_ROUNDS_RANGE[0], n));
}
