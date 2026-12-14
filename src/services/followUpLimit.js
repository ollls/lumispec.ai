// How many rounds of agent calls the chat may make for one user message (#28 in
// Improving_the_agents_Lumispec.md).
//
// Why (2026-12-14, abc1 kvstore run, Agents only): after the user's five items were done, the chat
// went on by itself — "final verification", "final adjudication", "final cleanup", each a Lead run
// plus a Tester run — until the user pressed Stop. Nothing ended the sequence but the chat deciding
// it was satisfied.
//
// What counts: a ROUND of the chat with at least one `agent` call. The chat's loop builds one tool
// context per round and runs that round's calls with it, so the context object tells rounds apart;
// several agents called in one round are one round. The first round is the work; up to `followUps`
// more are allowed; past that the `agent` tool refuses and tells the chat to answer the user.
// Calls inside an agent run (Lead's team, Before / After) are the agent's, never counted here.
// The turn is found from the conversation's last user message, so the chat loop is not touched.

export const DEFAULT_FOLLOW_UPS = 2;
export const FOLLOW_UPS_RANGE = Object.freeze([0, 10]);
const MAX_TURNS = 100;

/** A key for the user message the chat is answering, or null. Pure. */
export function turnKeyOf(conv) {
  const msgs = conv?.messages;
  if (!Array.isArray(msgs)) return null;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === 'user') return `${conv.id}:${i}:${msgs[i].sentAt || ''}`;
  }
  return null;
}

/** The card's value as a whole number in range, else the default. Pure. */
export function followUpsOf(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_FOLLOW_UPS;
  return Math.min(FOLLOW_UPS_RANGE[1], Math.max(FOLLOW_UPS_RANGE[0], Math.floor(n)));
}

export function limitMessage(followUps) {
  return `Limit reached: this message already had ${1 + followUps} round${followUps ? 's' : ''} of agent runs (the first and ${followUps} follow-up${followUps === 1 ? '' : 's'}). Do not call an agent again. Answer the user now: what was done and verified, what is left or failed, and what you would run next — the user decides whether to go on.`;
}

/** Rounds of agent calls per user message. `admit()` → { ok, round } or { ok: false, error }. */
export function createFollowUpCounter() {
  const turns = new Map();   // turnKey → { rounds: WeakSet<round token>, n }
  return {
    admit(turnKey, roundToken, followUps = DEFAULT_FOLLOW_UPS) {
      if (!turnKey || !roundToken || typeof roundToken !== 'object') return { ok: true, round: 0 };
      let t = turns.get(turnKey);
      if (!t) {
        t = { rounds: new WeakSet(), n: 0 };
        turns.set(turnKey, t);
        while (turns.size > MAX_TURNS) turns.delete(turns.keys().next().value);
      }
      if (t.rounds.has(roundToken)) return { ok: true, round: t.n };   // another call of the same round
      if (t.n >= 1 + followUps) return { ok: false, error: limitMessage(followUps) };
      t.rounds.add(roundToken);
      t.n++;
      return { ok: true, round: t.n };
    },
  };
}
