// The server's console without the API keys: every console.log / info / warn / error / debug line
// is formatted as Node would print it, then passed through `scrub` (models/current.js scrubKeys:
// the stored keys' values and anything shaped like an Anthropic key become their masked hint).
// Why (2026-12-13, Models step 8): the keys moved from .env into .models, which the app reads and
// sends; a request or error printed whole (an upstream body, a debug line) must not put one in the
// terminal or a saved log. Tested in test/localGuard.test.js.

import { format } from 'node:util';

const METHODS = ['log', 'info', 'warn', 'error', 'debug'];

/** Wrap `target`'s console methods once. → a function that puts the originals back (tests). */
export function installLogScrub(scrub, target = console) {
  if (target.__scrubbed) return target.__scrubbed;
  const originals = {};
  for (const m of METHODS) {
    const original = target[m];
    originals[m] = original;
    target[m] = (...args) => {
      let line;
      try { line = scrub(format(...args)); } catch { line = format(...args); }
      original.call(target, line);
    };
  }
  const restore = () => { Object.assign(target, originals); delete target.__scrubbed; };
  target.__scrubbed = restore;
  return restore;
}
