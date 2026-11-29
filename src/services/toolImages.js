// Pictures a tool hands to the chat: kept in memory only, served at /api/tool-image/<token>.<ext>,
// gone after two hours or when the app restarts. Nothing is written to disk. The token is random
// and appears only in the conversation that asked for the picture.
//
// First user: Mail's "picture" action (an image attached to a letter). A tool result is a string
// capped at 50,000 characters, so the picture itself cannot travel in it: the result carries the
// address for the page, and `_modelImages: [token]` for the chat loop, which attaches the picture
// to the model's next request when the model reads images.
import { randomBytes } from 'crypto';

export const IMAGE_TTL_MS = 2 * 60 * 60 * 1000;
export const MAX_IMAGES = 24;
export const MAX_TOTAL_BYTES = 80 * 1024 * 1024;
export const MODEL_IMAGE_MAX_BYTES = 5 * 1024 * 1024; // larger pictures are shown to the user only

const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

/** What the bytes are, whatever the sender called them: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | null. */
export function sniffImage(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

export function createImageStore({ now = () => Date.now(), ttlMs = IMAGE_TTL_MS, maxImages = MAX_IMAGES, maxBytes = MAX_TOTAL_BYTES } = {}) {
  const items = new Map(); // token → { buffer, mimeType, name, at }
  const prune = () => {
    const t = now();
    for (const [k, v] of items) if (t - v.at > ttlMs) items.delete(k);
    let total = 0;
    for (const v of items.values()) total += v.buffer.length;
    for (const [k, v] of items) { // oldest first
      if (items.size <= maxImages && total <= maxBytes) break;
      items.delete(k); total -= v.buffer.length;
    }
  };
  return {
    /** → { token, url, mimeType } or null when the bytes are not a PNG, JPEG, GIF or WebP picture. */
    put(buffer, name = '') {
      const mimeType = sniffImage(buffer);
      if (!mimeType) return null;
      const token = randomBytes(16).toString('hex');
      items.set(token, { buffer, mimeType, name: String(name).slice(0, 200), at: now() });
      prune();
      return { token, url: `/api/tool-image/${token}.${EXT[mimeType]}`, mimeType };
    },
    get(token) {
      prune();
      return items.get(String(token || '').replace(/\.[a-z]+$/i, '')) || null;
    },
    get size() { return items.size; },
  };
}

const store = createImageStore();
export const putImage = (buffer, name) => store.put(buffer, name);
export const getImage = (token) => store.get(token);

/** The `image_url` parts for the model, from the tokens a tool result named (at most 2, each within the size cap). */
export function modelImageParts(tokens, lookup = getImage) {
  const parts = [];
  for (const t of Array.isArray(tokens) ? tokens.slice(0, 2) : []) {
    const img = lookup(t);
    if (img && img.buffer.length <= MODEL_IMAGE_MAX_BYTES) parts.push({ type: 'image_url', image_url: { url: `data:${img.mimeType};base64,${img.buffer.toString('base64')}` } });
  }
  return parts;
}
