/**
 * The user's own message, carried word for word in the task of an agent the chat calls.
 *
 * An agent sees only the task the chat writes, and the chat writes it in its own words. 2026-12-25,
 * test34 and test36: the user wrote "--json … levels with no lines left out"; the chat's task — to
 * Coder Solo, then to Planner — said "Levels with zero matching lines are NOT left out — every one of
 * the four keys is always present". The Planner specified that, the Coders built it, the Tester passed
 * it: every agent after the chat had only the chat's wording. So the message goes into the task by
 * code, after what the chat wrote, with the rule that its words stand. Pure.
 */
import { userWords } from './tester/hint.js';

export const USER_MESSAGE_HEADING = "## The user's message, word for word";

const RULE = "The task above is the chat's wording of this message, written for you: it says which part is yours and may add what the message leaves out. Where it states a requirement differently from the message — changed, widened, narrowed or turned around — the message's words stand. Where words of the message can be read two ways, take the reading the task took and say in your answer that you did.";

/**
 * The task with the user's message added — or the task as it is: when there is no message worth
 * adding (userWords(): a Continue text or a hint, a few words, a message the task already holds word
 * for word) or the task already has the section.
 */
export function withUserMessage(task, message) {
  const text = String(task ?? '');
  if (text.includes(USER_MESSAGE_HEADING)) return text;
  const said = userWords(message, text);
  return said ? `${text.trimEnd()}\n\n${USER_MESSAGE_HEADING}\n${said}\n\n${RULE}` : text;
}

/** True when a request carries the user's message (the section above). Pure. */
export const hasUserMessage = (request) => String(request ?? '').includes(USER_MESSAGE_HEADING);
