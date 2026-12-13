import { llamaServer, llamaFetch } from './models/current.js';

// The slots of ONE llama-server: the watched one (models/current.js llamaServer() — the
// llama-server in use, else the first in Models). Everything here belongs to that server, so when
// it changes (a switch between two llama-servers, an edited address) it is all dropped: slot ids
// pinned to conversations would otherwise go to the new server as id_slot, and its context window
// would be read from the old server's slots.

// Bidirectional maps: conversationId <-> slotId
const conversationSlotMap = new Map();  // convId → slotId
const slotConversationMap = new Map();  // slotId → convId

let cachedSlots = [];
let healthStatus = { status: 'unknown' };
let healthTimer = null;
let slotsTimer = null;
let watchedUrl;            // the server everything above describes (undefined: not looked yet)

const currentUrl = () => llamaServer()?.url ?? null;

/** Drop what belongs to the previous server when the watched one has changed. → the current URL. */
function followServer() {
  const url = currentUrl();
  if (url === watchedUrl) return url;
  if (watchedUrl !== undefined) {
    conversationSlotMap.clear();
    slotConversationMap.clear();
    cachedSlots = [];
    healthStatus = { status: 'unknown' };
  }
  watchedUrl = url;
  return url;
}

/** Ask the watched server; an answer that arrives after it changed is not kept. */
async function fetchSlots() {
  const url = followServer();
  try {
    const res = await llamaFetch('/slots');
    if (!res.ok) throw new Error(`slots ${res.status}`);
    const list = await res.json();
    if (currentUrl() === url) cachedSlots = list;
  } catch { /* keep the last reading */ }
  followServer();
  return cachedSlots;
}

async function checkHealth() {
  const url = followServer();
  let status;
  try {
    const res = await llamaFetch('/health');
    status = await res.json();
  } catch {
    status = { status: 'error' };
  }
  if (currentUrl() === url) healthStatus = status;
  followServer();
  return healthStatus;
}

function getCachedSlots() {
  followServer();
  return cachedSlots;
}

function getHealth() {
  followServer();
  return healthStatus;
}

function assignSlot(convId) {
  followServer();
  // Already assigned?
  if (conversationSlotMap.has(convId)) {
    return conversationSlotMap.get(convId);
  }

  // Find an idle slot not currently mapped
  for (const slot of cachedSlots) {
    if (!slotConversationMap.has(slot.id) && !slot.is_processing) {
      conversationSlotMap.set(convId, slot.id);
      slotConversationMap.set(slot.id, convId);
      return slot.id;
    }
  }

  return null; // no idle slot available
}

function releaseSlot(convId) {
  const slotId = conversationSlotMap.get(convId);
  if (slotId != null) {
    conversationSlotMap.delete(convId);
    slotConversationMap.delete(slotId);
  }
}

function pinConversation(convId, slotId) {
  // Release any previous mapping for this conversation
  releaseSlot(convId);
  // Release any previous conversation on this slot
  const prevConv = slotConversationMap.get(slotId);
  if (prevConv) conversationSlotMap.delete(prevConv);

  conversationSlotMap.set(convId, slotId);
  slotConversationMap.set(slotId, convId);
}

function unpinConversation(convId) {
  releaseSlot(convId);
}

// Context window of a slot, as llama-server reports it. The tool loop needs this to know
// how much room it has left before the prompt hits the wall.
function getSlotContextSize(slotId) {
  followServer();
  // No slot assigned means llama-server picks one, so fall back to the smallest window on offer
  // rather than the entry's maxContext guess — undershooting the real limit is the safe direction here.
  const slot = cachedSlots.find(s => s.id === slotId);
  if (slot?.n_ctx) return slot.n_ctx;
  const sizes = cachedSlots.map(s => s.n_ctx).filter(Boolean);
  return sizes.length ? Math.min(...sizes) : (llamaServer()?.maxContext ?? 131072);
}

function getSlotForConversation(convId) {
  followServer();
  return conversationSlotMap.get(convId) ?? null;
}

function getConversationForSlot(slotId) {
  followServer();
  return slotConversationMap.get(slotId) ?? null;
}

function startPolling() {
  // Initial fetch
  checkHealth();
  fetchSlots();

  healthTimer = setInterval(checkHealth, 5000);
  slotsTimer = setInterval(fetchSlots, 3000);
}

function stopPolling() {
  if (healthTimer) clearInterval(healthTimer);
  if (slotsTimer) clearInterval(slotsTimer);
  healthTimer = null;
  slotsTimer = null;
}

export default {
  fetchSlots, checkHealth, getCachedSlots, getHealth,
  assignSlot, releaseSlot, getSlotContextSize,
  pinConversation, unpinConversation,
  getSlotForConversation, getConversationForSlot,
  startPolling, stopPolling,
};
