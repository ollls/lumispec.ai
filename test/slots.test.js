// The slot monitor follows the watched llama-server (models/current.js llamaServer()): what it knows
// about one server — slots, pinned conversations, health — is dropped when another is watched.
import { test, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import slots from '../src/services/slots.js';
import { modelStore } from '../src/services/models/index.js';
import { useTestModels, resetModels } from './helpers/models.js';

const realFetch = globalThis.fetch;
const SERVERS = {
  'http://localhost:8080': [{ id: 0, n_ctx: 65536, is_processing: false }, { id: 1, n_ctx: 65536, is_processing: false }],
  'http://localhost:8081': [{ id: 0, n_ctx: 262144, is_processing: false }],
};
let asked;
let hold = null;     // a promise /slots waits on (a poll in flight during a switch)

beforeEach(() => {
  asked = [];
  hold = null;
  useTestModels();
  modelStore().add({ kind: 'llama', name: 'Big', url: 'http://localhost:8081' });
  globalThis.fetch = async (url) => {
    const u = new URL(String(url));
    asked.push(u.href);
    if (u.pathname === '/slots') {
      if (hold) await hold;
      return new Response(JSON.stringify(SERVERS[u.origin]), { status: 200 });
    }
    return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
  };
});
afterEach(() => { globalThis.fetch = realFetch; });
after(() => { resetModels(); });

test('slots, pins and windows are the watched server\'s, and are dropped when it changes', async () => {
  modelStore().setActive('llama');
  await slots.fetchSlots();
  assert.equal(slots.getSlotContextSize(0), 65536);
  assert.equal(slots.assignSlot('conv-a'), 0);
  assert.equal(slots.assignSlot('conv-b'), 1);
  assert.equal(slots.getSlotForConversation('conv-a'), 0);

  modelStore().setActive('big');                 // the other llama-server is in use now
  assert.equal(slots.getSlotForConversation('conv-a'), null, 'no slot of the old server is sent to the new one');
  assert.deepEqual(slots.getCachedSlots(), []);
  assert.equal(slots.getSlotContextSize(0), 131072, 'before the first poll: the entry\'s own maxContext');
  await slots.fetchSlots();
  assert.equal(asked.at(-1), 'http://localhost:8081/slots');
  assert.equal(slots.getSlotContextSize(0), 262144);
  assert.equal(slots.assignSlot('conv-a'), 0);
  assert.equal(slots.assignSlot('conv-b'), null, 'the new server has one slot');

  modelStore().setActive('claude');              // Claude in use: the first llama-server is watched
  await slots.fetchSlots();
  assert.equal(asked.at(-1), 'http://localhost:8080/slots');
  assert.equal(slots.getSlotForConversation('conv-a'), null);
});

test('a poll that answers after the switch is not kept', async () => {
  modelStore().setActive('llama');
  await slots.fetchSlots();
  let release;
  hold = new Promise(r => { release = r; });
  const inFlight = slots.fetchSlots();           // asks :8080
  modelStore().setActive('big');
  slots.getCachedSlots();                        // a turn reads the slots meanwhile: :8081 is watched now
  release();
  await inFlight;
  assert.deepEqual(slots.getCachedSlots(), [], ':8080\'s slots are not taken for :8081\'s');
  hold = null;
  await slots.fetchSlots();
  assert.equal(slots.getSlotContextSize(0), 262144);
});

test('no llama-server in Models: nothing is asked, health is an error', async () => {
  modelStore().setActive('claude');
  modelStore().remove('llama');
  modelStore().remove('big');
  asked.length = 0;
  assert.deepEqual(await slots.fetchSlots(), []);
  assert.equal((await slots.checkHealth()).status, 'error');
  assert.deepEqual(asked, []);
});
