// ── State ──────────────────────────────────────────────
const state = {
  currentConversationId: localStorage.getItem('activeConversationId') || null,
  conversations: [],
  healthy: false,
  maxContext: 131072,
  pendingImages: [], // { dataUrl, mimeType, name }
  appletsEnabled: true, // always on
  autorunEnabled: localStorage.getItem('autorunEnabled') === 'true', // default false
  unattendedEnabled: localStorage.getItem('unattendedEnabled') === 'true', // default false — agents may stop to ask
  thinkEnabled: localStorage.getItem('thinkEnabled') !== 'false', // default true
  sessionType: null, // current session color: 'blue'|'cyan'|'amber'|'coral'|'sgreen'|'navy'|'lavender'
  sessionColors: JSON.parse(localStorage.getItem('sessionColors') || '{}'), // convId → sessionType
  location: '', // from server config (LOCATION env var)
  compactColors: new Set(), // colors that have compact prompts configured
  listMode: false, // bullet list editing mode
  reviewEnabled: localStorage.getItem('reviewEnabled') === 'true', // pause after each task step
  precisionEnabled: localStorage.getItem('precisionEnabled') === 'true', // strict computation mode
  retainEnabled: localStorage.getItem('retainEnabled') === 'true', // send the model's reasoning back as context (default off)
  citeEnabled: localStorage.getItem('citeEnabled') !== 'false', // default true — code-citation discipline for doc writes and wiki indexing
  sidebarFilter: localStorage.getItem('sidebarFilter') || 'all', // sidebar color filter: 'all' | session color
  sidebarPin: ['all', 'pinned', 'unpinned'].includes(localStorage.getItem('sidebarPin')) ? localStorage.getItem('sidebarPin') : 'all', // sidebar pin filter; composes with color and title
  sidebarQuery: '', // sidebar title filter (keyword, case-insensitive); composes with the color filter, not persisted
  sessionTitles: {}, // session color → saved prompt title (for filter chip tooltips)
  obsidianEnabled: false, // Obsidian Export plugin on → sidebar rows get a "Save to Obsidian" button
};

// Session colors in top-bar button order — drives the sidebar filter strip
const SESSION_ORDER = ['blue', 'cyan', 'amber', 'coral', 'sgreen', 'navy', 'lavender', 'purple', 'hotpink', 'sky'];

// Render Cite-mode warnings as a small amber-tinted block above the diff
// preview. Each warning is a one-liner with line number, snippet, and reason.
// Soft signal — never blocks the write, just decorates the tool result.
function renderCiteWarnings(warnings) {
  if (!Array.isArray(warnings) || warnings.length === 0) return null;
  const wrap = document.createElement('div');
  wrap.className = 'mt-1 mb-1 px-2 py-1 border border-amber-700/40 bg-amber-950/20 rounded text-xs';
  const header = document.createElement('div');
  header.className = 'text-amber-400 font-semibold mb-0.5';
  header.textContent = `⚠ Cite warnings (${warnings.length})`;
  wrap.appendChild(header);
  for (const w of warnings) {
    const item = document.createElement('div');
    item.className = 'text-amber-200/80 leading-snug';
    const lineLabel = w.line ? `L${w.line}: ` : '';
    const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    item.innerHTML = `<span class="text-amber-500">${esc(lineLabel)}</span><span class="text-zinc-400">${esc(w.snippet)}</span> <span class="text-amber-500/60">— ${esc(w.reason)}</span>`;
    wrap.appendChild(item);
  }
  return wrap;
}

// Colorize diff text — lines starting with +/-/@@ get green/red/cyan
function colorizeDiff(text) {
  return text.split('\n').map(line => {
    const esc = line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    if (line.startsWith('+')) return `<span class="text-green-500">${esc}</span>`;
    if (line.startsWith('-')) return `<span class="text-red-400">${esc}</span>`;
    if (line.startsWith('@@')) return `<span class="text-cyan-500">${esc}</span>`;
    return `<span class="text-zinc-400">${esc}</span>`;
  }).join('\n');
}

// Dark session colors that are unreadable on dark backgrounds → lighter text variants
function textSafeColor(color) {
  const lightMap = { '#1b2a4a': '#6B8FBF' };
  return lightMap[(color || '').toLowerCase()] || color;
}

let _elapsedInterval = null;
function startElapsedTimer(t0 = Date.now()) {
  const tick = () => {
    elapsedTimer.textContent = fmtElapsed(Math.floor((Date.now() - t0) / 1000));
  };
  // The speed is known only when the answer ends
  speedLabel.textContent = '… tok/s';
  speedLabel.title = 'Generation speed appears when the answer is finished';
  tick();
  clearInterval(_elapsedInterval);
  _elapsedInterval = setInterval(tick, 1000);
}
function stopElapsedTimer() {
  clearInterval(_elapsedInterval);
  _elapsedInterval = null;
}

// The timer and the speed figure next to the Context bar are always on screen, so the top bar
// keeps its layout: "0s" and "0 tok/s" until the conversation has a finished turn, then that
// turn's time and speed. Kept per conversation for the life of the page (convId → { elapsed
// seconds, speed }), so switching back shows the conversation's own last turn.
const turnStats = new Map();
const fmtElapsed = (s) => (s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`);
function noteTurnSpeed(convId, speed) {
  turnStats.set(convId, { ...(turnStats.get(convId) || {}), speed: speed || null });
}
function endTurnStats(convId) {
  const live = liveStreams.get(convId);
  if (!live) return;
  turnStats.set(convId, { ...(turnStats.get(convId) || {}), elapsed: Math.floor((Date.now() - live.startedAt) / 1000) });
}
function showTurnStats() {
  const st = turnStats.get(state.currentConversationId) || {};
  elapsedTimer.textContent = fmtElapsed(st.elapsed || 0);
  updateSpeedLabel(st.speed || null, st.elapsed != null);
}

// ── Live streams ──────────────────────────────────────
// One entry per conversation with a turn in flight: convId → { controller, startedAt, nodes }.
// A stream belongs to its conversation, not to the screen: switching away or starting a new chat
// leaves it running (since #41 the server keeps a turn going when its connection closes too, and a
// reloaded page attaches to it again: reattachTurn), its bubbles (`nodes`)
// keep filling off-screen and showConversation() puts them back on return. Everything shared —
// Send/Stop, the elapsed timer, the context bar, scrolling, re-renders — is touched only by the
// stream of the conversation on screen. Before 2026-11-10 there was a single
// state.abortController: switching aborted the turn (answer and tool results lost), and a second
// stream's start or end reset the first one's controls and wiped its bubble.
const liveStreams = new Map();

function beginStream(convId, nodes, startedAt = Date.now()) {
  const stream = { controller: new AbortController(), startedAt, nodes };
  liveStreams.set(convId, stream);
  noteTurnSpeed(convId, null);   // the previous turn's speed does not describe this one
  syncStreamUi();
  renderSidebar();
  return stream;
}

// Point Send / Stop / the elapsed timer at the conversation on screen.
function syncStreamUi() {
  const live = liveStreams.get(state.currentConversationId);
  const locked = !state.currentConversationId || !state.sessionType;
  sendBtn.disabled = locked || !!live;
  stopBtn.classList.toggle('hidden', !live);
  if (live) startElapsedTimer(live.startedAt);
  else { stopElapsedTimer(); showTurnStats(); }
  syncApprovalMarker();
}

// After a turn ends, replace its live bubbles with the stored messages. A stopped turn is stored
// a moment after its connection closes (later still when a tool was mid-run), so while the server
// still holds the empty placeholder the live bubbles stay on screen and we ask again.
async function settleConversation(convId) {
  try {
    for (let attempt = 0; attempt < 10; attempt++) {
      const conv = await api.getConversation(convId);
      if (state.currentConversationId !== convId || liveStreams.has(convId) || !conv?.messages) return;
      const last = conv.messages[conv.messages.length - 1];
      if (!(last && last.role === 'assistant' && last.content === '')) {
        renderMessages(conv.messages);
        updateContextBar(conv.tokenCount);
        return;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  } catch {}
}

// Render a conversation's stored messages. If it has a turn in flight, that turn's live bubbles
// replace the server's stored pair (user message + empty assistant placeholder).
function showConversation(convId, messages) {
  const live = liveStreams.get(convId);
  if (!live) { renderMessages(messages); return; }
  const last = messages[messages.length - 1];
  const hasPlaceholder = last && last.role === 'assistant' && last.content === '';
  renderMessages(hasPlaceholder ? messages.slice(0, -2) : messages);
  for (const node of live.nodes) responseArea.appendChild(node);
  responseArea.scrollTop = responseArea.scrollHeight;
}

// #41: a conversation whose turn — a chat turn or a task pipeline run — still runs on the server — the page was reloaded, or left the
// conversation before this page loaded — gets its live bubbles back: the stored messages without
// the turn's pair (user message + empty placeholder), then the turn's stream, read as if just sent.
// → true when it reattached.
function reattachTurn(convId, conv) {
  if (!conv?.running || liveStreams.has(convId) || state.currentConversationId !== convId) return false;
  const msgs = conv.messages || [];
  const last = msgs[msgs.length - 1];
  const hasPlaceholder = last && last.role === 'assistant' && last.content === '';
  const user = hasPlaceholder ? msgs[msgs.length - 2] : null;
  renderMessages(hasPlaceholder ? msgs.slice(0, user ? -2 : -1) : msgs);
  const text = user ? (typeof user.content === 'object' ? user.content.text : user.content) : '';
  const images = user && typeof user.content === 'object' ? user.content.images : undefined;
  if (conv.runningKind === 'tasks') sendTasks(null, text, { reattach: true, startedAt: conv.runningSince });
  else sendMessage(text, images, { reattach: true, showUser: !!user && !user.hidden, startedAt: conv.runningSince });
  return true;
}

// The sidebar's "working" dot of a turn no page watches (after a reload) goes when the turn ends:
// the list is asked again while one runs.
setInterval(() => {
  if ((state.conversations || []).some(c => c.running && !liveStreams.has(c.id))) refreshSidebar().catch(() => {});
}, 5000);

function flashMsg(text) {
  let el = document.getElementById('flash-msg');
  if (!el) {
    el = document.createElement('div');
    el.id = 'flash-msg';
    el.className = 'text-red-500 text-sm mt-2 transition-opacity duration-300';
    document.getElementById('empty-state').appendChild(el);
  }
  el.textContent = text;
  el.style.opacity = '1';
  clearTimeout(el._timer);
  el._timer = setTimeout(() => { el.style.opacity = '0'; }, 2000);
}

// Small bottom-right toast for actions outside the Plugins panel (e.g. Save to Obsidian)
function showToast(message, isError = false, ms = 5000) {
  let el = document.getElementById('app-toast');
  if (el) el.remove();
  el = document.createElement('div');
  el.id = 'app-toast';
  el.textContent = message;
  Object.assign(el.style, {
    position: 'fixed', right: '16px', bottom: '16px', zIndex: '60', maxWidth: '420px',
    padding: '10px 14px', borderRadius: '8px', fontSize: '13px', lineHeight: '1.4',
    background: isError ? '#7f1d1d' : '#1e3a5f', color: isError ? '#fecaca' : '#bfdbfe',
    border: `1px solid ${isError ? '#991b1b' : '#3b5e8f'}`, boxShadow: '0 4px 16px rgba(0,0,0,.4)',
    wordBreak: 'break-all',
  });
  document.body.appendChild(el);
  setTimeout(() => { if (el.parentElement) el.remove(); }, ms);
}

function requireSession() {
  if (!state.currentConversationId || !state.sessionType) {
    flashMsg('Create a session first');
    return false;
  }
  return true;
}

// ── DOM refs ──────────────────────────────────────────
const sidebar = document.getElementById('conversation-list');
const convFilter = document.getElementById('conv-filter');
const convSearchInput = document.getElementById('conv-search-input');
const convSearchClear = document.getElementById('conv-search-clear');
const newChatButtons = document.querySelectorAll('.session-btn');
const responseArea = document.getElementById('response-area');
const emptyState = document.getElementById('empty-state');
const form = document.getElementById('prompt-form');
const input = document.getElementById('prompt-input');

// Size the prompt textarea to its content (capped at 200px) — unless the user has
// dragged the pane to a fixed height, in which case the textarea just fills it.
// Without that guard every input event pinned a tall pane's textarea to 200px.
function autosizeInput() {
  if (form.style.height) {
    input.style.height = '100%';
    return;
  }
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 200) + 'px';
}
const sendBtn = document.getElementById('send-btn');
const stopBtn = document.getElementById('stop-btn');
const approvalBtn = document.getElementById('approval-btn');

// Approval prompts still waiting for an answer, per conversation (the prompt elements). An approval
// can arrive at any point of a long turn — during an agent run, the chat's own call — and the user
// may be scrolled away or on another chat: the marker next to Stop says one is waiting and takes
// them to it. (2026-12-12: a project-switch prompt waited 80 s above 15 minutes of agent blocks.)
const pendingApprovals = new Map();
function notePendingApproval(convId, el, waiting) {
  const set = pendingApprovals.get(convId) || new Set();
  if (waiting) set.add(el); else set.delete(el);
  if (set.size) pendingApprovals.set(convId, set); else pendingApprovals.delete(convId);
  syncApprovalMarker();
}
function syncApprovalMarker() {
  const set = pendingApprovals.get(state.currentConversationId);
  const waiting = [...(set || [])].filter((el) => el.isConnected);
  approvalBtn.classList.toggle('hidden', !waiting.length);
  approvalBtn.title = waiting.length > 1 ? `${waiting.length} approvals waiting — click to show the first` : 'Waiting for your approval — click to show it';
}
approvalBtn.addEventListener('click', () => {
  const el = [...(pendingApprovals.get(state.currentConversationId) || [])].find((e) => e.isConnected);
  if (!el) return syncApprovalMarker();
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.querySelector('button')?.focus({ preventScroll: true });
});
const llmDot = document.getElementById('llm-dot');
const llmLabel = document.getElementById('llm-label');
const llmToggle = document.getElementById('llm-toggle');
const llmDropdown = document.getElementById('llm-dropdown');
const slotsToggle = document.getElementById('slots-toggle');
const slotsSummary = document.getElementById('slots-summary');
const slotPanel = document.getElementById('slot-panel');
const slotCards = document.getElementById('slot-cards');
const contextBar = document.getElementById('context-bar');
const contextLabel = document.getElementById('context-label');
const elapsedTimer = document.getElementById('elapsed-timer');
const speedLabel = document.getElementById('speed-label');

// Generation speed of the answer just finished, next to the Context bar. `speed` is the
// usage event's `speed` object (llama backend only; the last round of the turn). The Llama
// Dashboard shows the same figures across answers.
function updateSpeedLabel(speed, hadTurn = false) {
  if (!speed || speed.gen == null) {
    speedLabel.textContent = '0 tok/s';
    speedLabel.title = hadTurn
      ? 'No speed reported for the last answer (stopped early, or not the llama backend)'
      : 'Generation speed of the last answer — none yet in this conversation';
    return;
  }
  const n = (v) => Number(v || 0).toLocaleString('en-US');
  const all = (speed.promptN || 0) + (speed.cacheN || 0);
  const lines = [
    `Generation: ${speed.gen} tokens/s over ${n(speed.genN)} tokens (last round of this answer)`,
    `Prompt: ${n(speed.promptN)} tokens read${speed.prompt != null ? ` at ${n(Math.round(speed.prompt))} tokens/s` : ''}, ${n(speed.cacheN)} from cache${all ? ` (${Math.round((speed.cacheN / all) * 100)}%)` : ''}`,
  ];
  if (speed.draftN) lines.push(`Draft tokens accepted: ${n(speed.draftAccepted)} of ${n(speed.draftN)} (${Math.round((speed.draftAccepted / speed.draftN) * 100)}%)`);
  speedLabel.textContent = `${Math.round(speed.gen)} tok/s`;
  speedLabel.title = lines.join('\n');
}
const inetDot = document.getElementById('inet-dot');
const inetLabel = document.getElementById('inet-label');
const toolUsageToggle = document.getElementById('tool-usage-toggle');
const toolUsageCount = document.getElementById('tool-usage-count');
const toolUsageDropdown = document.getElementById('tool-usage-dropdown');
const pluginStatusContainer = document.getElementById('plugin-status-container');
const imageInput = document.getElementById('image-input');
const attachBtn = document.getElementById('attach-btn');
const imagePreviewStrip = document.getElementById('image-preview-strip');
const autorunToggle = document.getElementById('autorun-toggle');
const unattendedToggle = document.getElementById('unattended-toggle');
const thinkToggle = document.getElementById('think-toggle');
const reviewToggle = document.getElementById('review-toggle');
const reviewToggleLabel = document.getElementById('review-toggle-label');
const precisionToggle = document.getElementById('precision-toggle');
const citeToggle = document.getElementById('cite-toggle');
const taskmasterBtn = document.getElementById('taskmaster-btn');
const savePromptBtn = document.getElementById('save-prompt-btn');
const saveSessionBtn = document.getElementById('save-session-btn');
const sessionList = document.getElementById('session-list');
const sessionsToggle = document.getElementById('sessions-toggle');
const sessionsDropdown = document.getElementById('sessions-dropdown');
const saveCompactBtn = document.getElementById('save-compact-btn');
const compactList = document.getElementById('compact-list');
const compactsToggle = document.getElementById('compacts-toggle');
const compactsDropdown = document.getElementById('compacts-dropdown');
const clearPromptBtn = document.getElementById('clear-prompt-btn');
const listModeBtn = document.getElementById('list-mode-btn');
const taskList = document.getElementById('task-list');
const tasksToggle = document.getElementById('tasks-toggle');
const tasksDropdown = document.getElementById('tasks-dropdown');
const promptList = document.getElementById('prompt-list');
const promptsToggle = document.getElementById('prompts-toggle');
const promptsDropdown = document.getElementById('prompts-dropdown');
const templateList = document.getElementById('template-list');
const templatesToggle = document.getElementById('templates-toggle');
const templatesDropdown = document.getElementById('templates-dropdown');
const pluginsToggle = document.getElementById('plugins-toggle');
const pluginConfigPanel = document.getElementById('plugin-config-panel');
const pluginConfigList = document.getElementById('plugin-config-list');
const pluginConfigClose = document.getElementById('plugin-config-close');

// ── Extra session buttons expand/collapse ────────────
{
  const expandBtn = document.getElementById('session-expand');
  const extraBtns = document.getElementById('session-extra');
  const expanded = localStorage.getItem('sessionExpanded') === 'true';
  if (expanded) {
    extraBtns.classList.remove('hidden');
    extraBtns.classList.add('flex');
    expandBtn.textContent = '‹';
  }
  expandBtn.addEventListener('click', () => {
    const show = extraBtns.classList.contains('hidden');
    extraBtns.classList.toggle('hidden', !show);
    extraBtns.classList.toggle('flex', show);
    expandBtn.textContent = show ? '‹' : '›';
    localStorage.setItem('sessionExpanded', show);
  });
}

// ── Refine prompt from reasoning ─────────────────────
function addRefineButton(details, getPrompt, getReasoning) {
  const btn = document.createElement('button');
  btn.textContent = 'Refine';
  btn.title = 'Improve your prompt, not the answer: the AI reads its thought process for this turn, finds where your request left it guessing or struggling, and puts a sharper version of your prompt in the input box for you to review. Nothing is sent. Shows "Already optimal" when there is nothing to improve.';
  Object.assign(btn.style, {
    fontSize: '10px', padding: '1px 8px', borderRadius: '4px', marginLeft: '8px',
    background: '#3f3f46', color: '#a1a1aa', border: 'none', cursor: 'pointer',
    verticalAlign: 'middle',
  });
  btn.addEventListener('mouseenter', () => { btn.style.background = '#52525b'; btn.style.color = '#e4e4e7'; });
  btn.addEventListener('mouseleave', () => { btn.style.background = '#3f3f46'; btn.style.color = '#a1a1aa'; });
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    const prompt = getPrompt();
    const reasoning = getReasoning();
    if (!prompt || !reasoning || reasoning.length < 20) return;
    const origText = btn.textContent;
    btn.textContent = '…';
    btn.style.pointerEvents = 'none';
    try {
      const res = await fetch(`/api/conversations/${state.currentConversationId}/refine`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt, reasoning }),
      });
      if (!res.ok) return;
      const { refined, changed } = await res.json();
      if (changed) {
        input.value = refined;
        autosizeInput();
        input.focus();
        btn.textContent = 'Loaded';
      } else {
        btn.textContent = 'Already optimal';
      }
      setTimeout(() => { btn.textContent = origText; }, 2000);
    } catch {
      btn.textContent = origText;
    } finally {
      btn.style.pointerEvents = 'auto';
    }
  });
  details.querySelector('summary').appendChild(btn);
}

// ── Stop button ─────────────────────────────────────
// #41: Stop is a request of its own — closing the stream no longer stops a turn (a reload must not).
// The server stores what the turn did and ends the stream; only when it has no turn to stop is the
// stream dropped here.
stopBtn.addEventListener('click', async () => {
  const convId = state.currentConversationId;
  const live = liveStreams.get(convId);
  if (!live) return;
  try {
    const r = await fetch(`/api/conversations/${convId}/stop`, { method: 'POST' });
    if (!(await r.json()).stopped) live.controller.abort();
  } catch { live.controller.abort(); }
});

// ── Click-to-copy word from assistant messages ───────
responseArea.addEventListener('click', (e) => {
  const sel = window.getSelection();
  if (sel && sel.toString().trim().length > 0) return; // text was selected, don't interfere
  // Skip buttons, summaries, interactive elements, and their children
  if (e.target.closest('button, summary, a, details > summary, iframe, svg, .refine-btn, input, textarea, label')) return;
  // Only capture from assistant bubbles (not user bubbles or other elements)
  const node = e.target.closest && e.target.closest('.justify-start > div');
  if (!node || !responseArea.contains(node)) return;
  // Find the text node and offset at click position
  let textNode, offset;
  if (document.caretPositionFromPoint) {
    const pos = document.caretPositionFromPoint(e.clientX, e.clientY);
    if (!pos || !pos.offsetNode) return;
    textNode = pos.offsetNode; offset = pos.offset;
  } else if (document.caretRangeFromPoint) {
    const range = document.caretRangeFromPoint(e.clientX, e.clientY);
    if (!range) return;
    textNode = range.startContainer; offset = range.startOffset;
  } else return;
  if (textNode.nodeType !== Node.TEXT_NODE) return;
  const text = textNode.textContent;
  // Find word boundaries (non-space chars around click position)
  let start = offset, end = offset;
  while (start > 0 && text[start - 1] !== ' ' && text[start - 1] !== '\n') start--;
  while (end < text.length && text[end] !== ' ' && text[end] !== '\n') end++;
  const word = text.slice(start, end).trim();
  if (!word) return;
  // Insert word at cursor position in textarea (or append with space)
  const curPos = input.selectionStart || input.value.length;
  const before = input.value.slice(0, curPos);
  const after = input.value.slice(curPos);
  const spaceBefore = before.length && !before.endsWith(' ') && !before.endsWith('\n') ? ' ' : '';
  input.value = before + spaceBefore + word + after;
  input.focus();
  const newPos = curPos + spaceBefore.length + word.length;
  input.selectionStart = input.selectionEnd = newPos;
});

// ── API layer ─────────────────────────────────────────
const api = {
  async listConversations() {
    const res = await fetch('/api/conversations');
    return res.json();
  },
  async createConversation(title) {
    const res = await fetch('/api/conversations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title }),
    });
    return res.json();
  },
  async getConversation(id) {
    const res = await fetch(`/api/conversations/${id}`);
    return res.json();
  },
  async deleteConversation(id) {
    await fetch(`/api/conversations/${id}`, { method: 'DELETE' });
  },
  async updateTitle(id, title) {
    const res = await fetch(`/api/conversations/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  },
  async checkHealth() {
    const res = await fetch('/api/health');
    return { ok: res.ok, data: await res.json() };
  },
  async fetchSlots() {
    const res = await fetch('/api/slots');
    return res.json();
  },
  async pinSlot(conversationId, slotId) {
    await fetch('/api/slots/pin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId, slotId }),
    });
  },
  async unpinSlot(conversationId) {
    await fetch('/api/slots/unpin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId }),
    });
  },
  async pinConversation(id) {
    const res = await fetch(`/api/conversations/${id}/pin`, { method: 'POST' });
    return res.json();
  },
  async exportObsidian(id) {
    // The session colour is browser state; it rides along so the note lands in the colour subfolder
    const color = state.sessionColors[id] || null;
    const res = await fetch(`/api/conversations/${id}/obsidian`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ color }),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, ...data };
  },
  async unpinConversation(id) {
    const res = await fetch(`/api/conversations/${id}/unpin`, { method: 'POST' });
    return res.json();
  },
  async compactConversation(id) {
    const color = state.sessionColors[id] || null;
    const res = await fetch(`/api/conversations/${id}/compact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ color }),
    });
    return res.json();
  },
};

// ── Sidebar ───────────────────────────────────────────
async function refreshSidebar() {
  state.conversations = await api.listConversations();
  renderSidebar();
}

function sessionColorValue(type) {
  return getComputedStyle(document.documentElement).getPropertyValue(`--btn-${type}`).trim();
}

function setSidebarFilter(value) {
  state.sidebarFilter = value;
  localStorage.setItem('sidebarFilter', value);
  renderSidebar();
}

// Title filter box under the color chips. The input lives outside #conversation-list, which
// renderSidebar() wipes on every refresh, so typing is never interrupted by a title update.
function setSidebarQuery(value) {
  state.sidebarQuery = value;
  if (convSearchInput.value !== value) convSearchInput.value = value;
  convSearchClear.classList.toggle('hidden', !value);
  renderSidebar();
}
convSearchInput.addEventListener('input', () => setSidebarQuery(convSearchInput.value));
convSearchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); setSidebarQuery(''); convSearchInput.blur(); }
});
convSearchClear.addEventListener('click', () => { setSidebarQuery(''); convSearchInput.focus(); });

// Pin filter button at the end of the title-filter row: all → pinned only → not pinned → all.
// Composes with the color chips and the title box; persisted like the color filter.
const convPinFilter = document.getElementById('conv-pin-filter');
const PIN_FILTER_NEXT = { all: 'pinned', pinned: 'unpinned', unpinned: 'all' };
const PIN_PATH = 'M16 2L20.5 6.5L18 9L19 16L14 11L8 17V19H6V17L12 11L7 6L14 7L16.5 4.5Z';
function renderPinFilter() {
  const mode = state.sidebarPin;
  const filled = mode === 'pinned';
  convPinFilter.innerHTML =
    `<svg width="14" height="14" viewBox="0 0 24 24" fill="${filled ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="${filled ? 1 : 2}" aria-hidden="true"><path d="${PIN_PATH}"/>`
    + (mode === 'unpinned' ? '<path d="M3 3L21 21" stroke-width="2.5" stroke-linecap="round"/>' : '') + '</svg>';
  convPinFilter.style.color = mode === 'all' ? '#52525b' : '#fbbf24';
  convPinFilter.title = mode === 'pinned' ? 'Showing pinned conversations only — click for not pinned'
    : mode === 'unpinned' ? 'Showing conversations that are not pinned — click for all'
    : 'Showing all conversations — click for pinned only';
  convPinFilter.setAttribute('aria-pressed', mode === 'all' ? 'false' : 'true');
}
function setSidebarPin(mode) {
  state.sidebarPin = mode;
  localStorage.setItem('sidebarPin', mode);
  renderSidebar();
}
convPinFilter.addEventListener('click', () => setSidebarPin(PIN_FILTER_NEXT[state.sidebarPin] || 'all'));
function sidebarPinMatches(conv) {
  return state.sidebarPin === 'all' || (state.sidebarPin === 'pinned') === !!conv.pinned;
}

function sidebarQueryMatches(conv) {
  const q = state.sidebarQuery.trim().toLowerCase();
  return !q || String(conv.title || '').toLowerCase().includes(q);
}

// Tab-like chip strip above the conversation list. Only colors that actually
// have conversations get a chip, so the strip stays one row wide even though
// ten session colors exist. Hidden entirely when there's nothing to filter.
function renderConvFilter(counts) {
  const colors = SESSION_ORDER.filter(c => counts[c]);
  if (colors.length < 2) {
    convFilter.style.display = 'none';
    convFilter.innerHTML = '';
    return;
  }
  convFilter.style.display = 'flex';
  convFilter.innerHTML = '';

  const total = state.conversations.length;
  const chips = [];

  const makeChip = (value, active) => {
    const chip = document.createElement('button');
    chip.className = 'filter-chip' + (active ? ' filter-chip-active' : '');
    chip.setAttribute('role', 'tab');
    chip.setAttribute('aria-selected', active ? 'true' : 'false');
    chip.tabIndex = active ? 0 : -1;
    chip.dataset.filter = value;
    // Clicking the active chip clears back to All — tab feel, one-click escape
    chip.addEventListener('click', () => {
      setSidebarFilter(active && value !== 'all' ? 'all' : value);
    });
    chips.push(chip);
    convFilter.appendChild(chip);
    return chip;
  };

  const allChip = makeChip('all', state.sidebarFilter === 'all');
  allChip.innerHTML = `<span>All</span><span class="text-zinc-500">${total}</span>`;
  allChip.dataset.tip = 'All conversations';

  for (const color of colors) {
    const active = state.sidebarFilter === color;
    const chip = makeChip(color, active);
    const c = sessionColorValue(color);
    const swatch = document.createElement('span');
    swatch.className = 'filter-swatch';
    swatch.style.backgroundColor = c;
    const count = document.createElement('span');
    count.textContent = counts[color];
    count.style.color = active ? textSafeColor(c) : '';
    chip.appendChild(swatch);
    chip.appendChild(count);
    if (active) chip.style.borderBottomColor = c;
    chip.dataset.tip = state.sessionTitles[color] || `${color} sessions`;
  }

  // Arrow-key navigation across the tablist
  convFilter.onkeydown = (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const idx = chips.findIndex(c => c === document.activeElement);
    const next = chips[(idx + (e.key === 'ArrowRight' ? 1 : -1) + chips.length) % chips.length];
    if (next) setSidebarFilter(next.dataset.filter);
  };
}

// A title being renamed in the sidebar must survive a refresh: renderSidebar() wipes the list,
// and a turn finishing in any conversation refreshes it. While a title is being edited the
// redraw is held and runs once the edit ends.
let sidebarRenderHeld = false;
function sidebarEditing() {
  return !!sidebar.querySelector('[contenteditable="true"]');
}
function releaseSidebarRender() {
  if (sidebarRenderHeld && !sidebarEditing()) renderSidebar();
}

// Rename a conversation in place: pencil button or double-click on the title. Enter or clicking
// away saves, Escape cancels, an empty title keeps the old one.
function renameConversation(conv, titleSpan) {
  if (titleSpan.isContentEditable) return;
  // The title span also holds the "Working…" dot; edit the text alone
  titleSpan.textContent = conv.title;
  titleSpan.style.textOverflow = 'clip';
  let saved = false;
  startTitleEdit(titleSpan, async (newTitle) => {
    if (saved) return;
    saved = true;
    const before = conv.title;
    conv.title = newTitle;            // shown at once; the server's version replaces it below
    try {
      await api.updateTitle(conv.id, newTitle);
    } catch (err) {
      conv.title = before;
      showToast(`Could not rename: ${err.message}`, true);
    }
    sidebarRenderHeld = true;
    await refreshSidebar();
  });
  // Cancelled or unchanged: nothing was saved, but the row still has to be redrawn (dot,
  // ellipsis) and any refresh that arrived meanwhile applied
  const done = () => setTimeout(() => { sidebarRenderHeld = true; releaseSidebarRender(); }, 0);
  titleSpan.addEventListener('blur', done, { once: true });
  titleSpan.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === 'Escape') done(); });
}

function renderSidebar() {
  if (sidebarEditing()) { sidebarRenderHeld = true; return; }
  sidebarRenderHeld = false;
  // Count per color first — the filter strip needs totals, and a filter whose
  // last conversation was just deleted has to fall back to All.
  const counts = {};
  for (const conv of state.conversations) {
    const c = state.sessionColors[conv.id];
    if (c) counts[c] = (counts[c] || 0) + 1;
  }
  if (state.sidebarFilter !== 'all' && !counts[state.sidebarFilter]) {
    state.sidebarFilter = 'all';
    localStorage.setItem('sidebarFilter', 'all');
  }
  renderConvFilter(counts);

  const byColor = state.sidebarFilter === 'all'
    ? state.conversations
    : state.conversations.filter(c => state.sessionColors[c.id] === state.sidebarFilter);
  const query = state.sidebarQuery.trim();
  const pinMode = state.sidebarPin;
  renderPinFilter();
  const visible = byColor.filter(c => sidebarPinMatches(c) && (!query || sidebarQueryMatches(c)));

  sidebar.innerHTML = '';
  if (!visible.length && (state.sidebarFilter !== 'all' || query || pinMode !== 'all')) {
    const empty = document.createElement('div');
    empty.className = 'px-3 py-4 text-xs text-zinc-500';
    const pinPart = pinMode === 'pinned' ? 'pinned ' : pinMode === 'unpinned' ? 'unpinned ' : '';
    const colorPart = pinPart + (state.sidebarFilter !== 'all' ? `${state.sidebarFilter} ` : '');
    empty.textContent = query
      ? `No ${colorPart}conversations with “${query}” in the title. `
      : `No ${colorPart}conversations. `;
    const clear = document.createElement('button');
    clear.className = 'text-indigo-400 hover:underline cursor-pointer';
    if (query) {
      clear.textContent = 'Clear search';
      clear.addEventListener('click', () => { setSidebarQuery(''); convSearchInput.focus(); });
    } else if (pinMode !== 'all') {
      clear.textContent = state.sidebarFilter !== 'all' ? 'Show pinned and unpinned' : 'Show all';
      clear.addEventListener('click', () => setSidebarPin('all'));
    } else {
      clear.textContent = 'Show all';
      clear.addEventListener('click', () => setSidebarFilter('all'));
    }
    empty.appendChild(clear);
    sidebar.appendChild(empty);
    return;
  }

  for (const conv of visible) {
    const item = document.createElement('div');
    const isActive = conv.id === state.currentConversationId;
    item.className = `group flex items-center gap-2 py-3 cursor-pointer border-b border-zinc-800/50 transition-colors ${
      isActive ? 'bg-zinc-800/70' : 'hover:bg-zinc-900'
    }`;

    // Color strip on left edge matching session color
    const convSession = state.sessionColors[conv.id];
    const strip = document.createElement('div');
    strip.className = 'self-stretch w-1 shrink-0 rounded-r';
    if (convSession) {
      const c = getComputedStyle(document.documentElement).getPropertyValue(`--btn-${convSession}`).trim();
      if (c) strip.style.backgroundColor = c;
    }
    item.appendChild(strip);

    const title = document.createElement('span');
    title.className = 'flex-1 text-sm truncate pl-3 ' + (isActive ? 'text-zinc-100' : 'text-zinc-400');
    title.textContent = conv.title;
    if (liveStreams.has(conv.id) || conv.running) {
      const dot = document.createElement('span');
      dot.className = 'animate-pulse';
      dot.title = 'Working…';
      dot.style.cssText = 'display:inline-block;width:6px;height:6px;border-radius:50%;background:#818cf8;margin-right:6px;vertical-align:middle';
      title.prepend(dot);
    }
    if (convSession) {
      const c = getComputedStyle(document.documentElement).getPropertyValue(`--btn-${convSession}`).trim();
      if (c) title.style.color = textSafeColor(c);
    }

    title.title = 'Double-click to rename';
    title.addEventListener('dblclick', (e) => { e.stopPropagation(); renameConversation(conv, title); });

    const renameBtn = document.createElement('button');
    renameBtn.className = 'text-zinc-600 hover:text-zinc-200 text-xs px-1 opacity-0 group-hover:opacity-100 transition-opacity shrink-0 cursor-pointer';
    renameBtn.textContent = '✎';
    renameBtn.title = 'Rename';
    renameBtn.addEventListener('click', (e) => { e.stopPropagation(); renameConversation(conv, title); });

    const pinBtn = document.createElement('button');
    pinBtn.className = conv.pinned
      ? 'text-amber-400 px-1 shrink-0 cursor-pointer'
      : 'text-zinc-600 hover:text-amber-400 px-1 opacity-0 group-hover:opacity-100 transition-opacity shrink-0 cursor-pointer';
    const pinSvg = conv.pinned
      ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1"><path d="M16 2L20.5 6.5L18 9L19 16L14 11L8 17V19H6V17L12 11L7 6L14 7L16.5 4.5Z"/></svg>'
      : '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 2L20.5 6.5L18 9L19 16L14 11L8 17V19H6V17L12 11L7 6L14 7L16.5 4.5Z"/></svg>';
    pinBtn.innerHTML = pinSvg;
    pinBtn.title = conv.pinned ? 'Unpin (remove persistence)' : 'Pin (persist across restarts)';
    pinBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      e.preventDefault();
      if (conv.pinned) {
        await api.unpinConversation(conv.id);
      } else {
        await api.pinConversation(conv.id);
      }
      await refreshSidebar();
    });

    const delBtn = document.createElement('button');
    delBtn.className = 'text-zinc-600 hover:text-red-400 text-xs px-1 opacity-0 group-hover:opacity-100 transition-opacity shrink-0';
    delBtn.textContent = '✕';
    let confirmTimeout = null;
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (delBtn.dataset.confirm) {
        clearTimeout(confirmTimeout);
        deleteConversation(conv.id);
      } else {
        delBtn.dataset.confirm = '1';
        delBtn.textContent = 'Delete?';
        delBtn.className = 'text-red-400 text-xs px-2 py-0.5 rounded bg-red-400/10 shrink-0 font-medium';
        confirmTimeout = setTimeout(() => {
          delete delBtn.dataset.confirm;
          delBtn.textContent = '✕';
          delBtn.className = 'text-zinc-600 hover:text-red-400 text-xs px-1 opacity-0 group-hover:opacity-100 transition-opacity shrink-0';
        }, 3000);
      }
    });

    // Compact button — for conversations with messages AND a compact prompt for this color
    let compactBtn = null;
    const convColor = state.sessionColors[conv.id];
    if ((conv.messageCount || 0) > 0 && convColor && state.compactColors.has(convColor)) {
      compactBtn = document.createElement('button');
      compactBtn.className = 'text-zinc-600 hover:text-cyan-400 px-1 opacity-0 group-hover:opacity-100 transition-opacity shrink-0 cursor-pointer';
      compactBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 7h16M4 12h16M4 17h10"/></svg>';
      compactBtn.title = 'Compact — LLM summarizes conversation';
      let compactConfirmTimeout = null;
      compactBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (compactBtn.dataset.confirm) {
          clearTimeout(compactConfirmTimeout);
          compactBtn.textContent = '...';
          compactBtn.disabled = true;
          await api.compactConversation(conv.id);
          if (conv.id === state.currentConversationId) {
            const updated = await api.getConversation(conv.id);
            showConversation(conv.id, updated.messages);
            updateContextBar(updated.tokenCount);
          }
          await refreshSidebar();
        } else {
          compactBtn.dataset.confirm = '1';
          compactBtn.innerHTML = '<span class="text-red-400 text-xs font-medium">Compact?</span>';
          compactConfirmTimeout = setTimeout(() => {
            delete compactBtn.dataset.confirm;
            compactBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 7h16M4 12h16M4 17h10"/></svg>';
          }, 3000);
        }
      });
    }

    // Save to Obsidian — only while the Obsidian Export plugin is on. Manual only: nothing syncs by itself
    let obsBtn = null;
    if (state.obsidianEnabled && (conv.messageCount || 0) > 0) {
      obsBtn = document.createElement('button');
      obsBtn.className = 'text-zinc-600 hover:text-violet-400 px-1 opacity-0 group-hover:opacity-100 transition-opacity shrink-0 cursor-pointer';
      obsBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l7 4v10l-7 4-7-4V7z"/><path d="M12 3v18M5 7l7 4 7-4"/></svg>';
      obsBtn.title = 'Save to Obsidian';
      obsBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        obsBtn.disabled = true;
        obsBtn.style.opacity = '0.5';
        try {
          const r = await api.exportObsidian(conv.id);
          if (r.ok) showToast(`Saved to Obsidian: ${r.path}${r.moved ? ' (moved)' : ''}`);
          else showToast(r.error || 'Obsidian export failed', true);
        } finally {
          obsBtn.disabled = false;
          obsBtn.style.opacity = '';
        }
      });
    }

    item.addEventListener('click', () => switchConversation(conv.id));
    item.appendChild(title);
    item.appendChild(renameBtn);
    if (obsBtn) item.appendChild(obsBtn);
    if (compactBtn) item.appendChild(compactBtn);
    item.appendChild(pinBtn);
    item.appendChild(delBtn);
    sidebar.appendChild(item);
  }
}

async function switchConversation(id) {
  if (id === state.currentConversationId) return;
  // A turn in flight in the conversation being left keeps running — see liveStreams.

  state.currentConversationId = id;
  persistActiveConversation();
  // Restore session color for this conversation
  const savedType = sessionColorOf(id);
  state.sessionType = savedType;
  const color = savedType ? getComputedStyle(document.documentElement).getPropertyValue(`--btn-${savedType}`).trim() : '';
  input.style.borderColor = color || '';
  updateInputLock();
  renderSidebar();

  const conv = await api.getConversation(id);
  if (state.currentConversationId !== id) return; // switched again while loading
  if (!reattachTurn(id, conv)) showConversation(id, conv.messages);
  updateContextBar(conv.tokenCount);
}

async function deleteConversation(id) {
  liveStreams.get(id)?.controller.abort();
  await api.deleteConversation(id);
  delete state.sessionColors[id];
  localStorage.setItem('sessionColors', JSON.stringify(state.sessionColors));
  if (state.currentConversationId === id) {
    state.currentConversationId = null;
    state.sessionType = null;
    input.style.borderColor = '';
    persistActiveConversation();
    updateInputLock();
    showEmptyState();
  }
  refreshSidebar();
}

function showEmptyState() {
  responseArea.innerHTML = '';
  responseArea.appendChild(emptyState);
  emptyState.classList.remove('hidden');
  updateContextBar(0);
}

// ── Markdown rendering ───────────────────────────────
marked.setOptions({
  highlight: (code, lang) => {
    if (lang === 'mermaid') return code; // don't highlight mermaid, render later
    if (typeof hljs === 'undefined') return code;
    if (lang && hljs.getLanguage(lang)) {
      try { return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value; } catch {}
    }
    try { return hljs.highlightAuto(code).value; } catch {}
    return code;
  },
  breaks: true,
  gfm: true,
});

// Initialize Mermaid with dark theme
if (typeof mermaid !== 'undefined') {
  mermaid.initialize({
    startOnLoad: false,
    theme: 'dark',
    themeVariables: {
      darkMode: true,
      background: '#18181b',
      primaryColor: '#6366f1',
      primaryTextColor: '#e4e4e7',
      lineColor: '#71717a',
    },
  });
}

let _mermaidId = 0;

// ── Applet extraction & rendering ─────────────────────
// Mirrors src/services/applets.js. The final render tolerates a closing tag that is missing or
// cut short at the very end of the text (2026-10-31: a 19K dashboard ended in `</applet`, the
// model dropped the last `>`, and the HTML rendered as sanitized markdown). Partial renders
// during streaming use the strict form so a half-streamed applet is not turned into an iframe.
const APPLET_RE = /<applet\s+type=["']([^"']*)["'][^>]*>([\s\S]*?)(?:<\/applet>|$)/gi;
const APPLET_CLOSED_RE = /<applet\s+type=["']([^"']*)["'][^>]*>([\s\S]*?)<\/applet>/gi;
const APPLET_TRAILING_CLOSER_RE = /<(?:\/(?:a(?:p(?:p(?:l(?:e(?:t)?)?)?)?)?)?)?$/i;
const MAX_APPLET_SIZE = 50 * 1024; // 50KB
const THOUGHT_LABEL = 'Thought process';
const THOUGHT_HTML = `<span class="mr-1">💭</span> ${THOUGHT_LABEL}`;
const WORKING_HTML = '<summary class="cursor-pointer select-none text-zinc-500 hover:text-zinc-400"><span class="mr-1">⏳</span> Working...</summary>';

function extractApplets(text, { partial = false } = {}) {
  const applets = [];
  const cleaned = text.replace(partial ? APPLET_CLOSED_RE : APPLET_RE, (_match, type, html) => {
    const idx = applets.length;
    applets.push({ type: type.toLowerCase(), html: html.trim().replace(APPLET_TRAILING_CLOSER_RE, '').trim() });
    return `<div data-applet="${idx}"></div>`;
  });
  return { cleaned, applets };
}

// ── Applet diagnostics (Troubleshoot button) ──────────
// What goes wrong inside an applet happens in the browser, where the model can never look: a
// SyntaxError leaves it on "Loading…", a /files/ fetch 404s, a chart renders three screens tall.
// Every applet iframe gets this reporter first in its <head>; it posts uncaught errors, rejected
// promises, console.error, failed resource loads and non-OK fetches to the page (20 at most).
// The page keeps them per iframe and the Troubleshoot button puts them in the prompt.
const APPLET_DIAG_SCRIPT = `<script>(function(){var n=0;function send(k,m){if(n++>=20)return;try{parent.postMessage({type:'applet-diag',kind:k,message:String(m).slice(0,300)},'*');}catch(e){}}
window.addEventListener('error',function(e){var t=e.target;if(t&&t!==window&&(t.src||t.href)){send('load failed',(t.tagName||'').toLowerCase()+' '+(t.src||t.href));}else{send('error',e.message||'unknown error');}},true);
window.addEventListener('unhandledrejection',function(e){send('unhandled rejection',(e.reason&&e.reason.message)||e.reason);});
var ce=console.error;console.error=function(){send('console.error',[].slice.call(arguments).join(' '));return ce.apply(console,arguments);};
var f=window.fetch;if(f)window.fetch=function(u){var url=typeof u==='string'?u:(u&&u.url)||'';return f.apply(this,arguments).then(function(r){if(!r.ok)send('fetch',r.status+' '+url);return r;},function(err){send('fetch','failed '+url+': '+(err&&err.message));throw err;});};
})();<\/script>`;
const _appletDiag = new WeakMap(); // iframe → ['kind: message', …]

window.addEventListener('message', (e) => {
  if (!e.data || e.data.type !== 'applet-diag') return;
  document.querySelectorAll('.applet-iframe').forEach((iframe) => {
    if (iframe.contentWindow !== e.source) return;
    const list = _appletDiag.get(iframe) || [];
    const line = `${String(e.data.kind).slice(0, 40)}: ${String(e.data.message).slice(0, 300)}`;
    if (list.length < 20 && !list.includes(line)) list.push(line);
    _appletDiag.set(iframe, list);
  });
});

// Fill the prompt with a troubleshooting request for one applet: what the browser saw, and the
// conversation_read call that shows the model the code it wrote (history only carries
// a one-line placeholder). Text already typed in the prompt becomes the problem line.
function troubleshootApplet(iframe) {
  const row = iframe.closest('[data-msg-index]');
  const bubbleFrames = row ? [...row.querySelectorAll('.applet-iframe')] : [iframe];
  const call = { what: 'applet' };
  if (row) call.message = Number(row.dataset.msgIndex);
  if (bubbleFrames.length > 1) call.applet = bubbleFrames.indexOf(iframe);

  const report = (_appletDiag.get(iframe) || []).map((l) => `- ${l}`);
  if (report.length === 0) report.push('- no JavaScript errors or failed requests reported');
  const height = Math.round(iframe.getBoundingClientRect().height);
  report.push(`- rendered ${height}px tall`);
  try {
    const doc = iframe.contentDocument;
    const text = (doc.body.innerText || '').trim().replace(/\s+/g, ' ');
    report.push(`- visible text: ${text.length} chars${text ? ` — starts "${text.slice(0, 120)}"` : ''}`);
    const canvases = doc.querySelectorAll('canvas').length;
    if (canvases) report.push(`- ${canvases} canvas element(s)`);
  } catch {}

  const problem = input.value.trim();
  if (state.listMode) toggleListMode(false); // the report's "- " lines are not a task list
  // An empty problem line gets a placeholder (selected, so typing replaces it) and the model is
  // told to ask rather than guess. 2026-11-10: sent with "Problem:" blank, the model took the
  // only number in the report — 6,338px tall in a 652px chat area — for the defect and rebuilt a
  // working dashboard as a fixed 620px box, which the host then clipped.
  const PLACEHOLDER = '<describe what is wrong>';
  const lead = 'Troubleshoot the applet in your earlier answer.\n\nProblem: ';
  const rules = [
    'How applets are hosted: the iframe grows to the full height of its content and the chat scrolls, so a tall applet is normal. html/body are forced to height:auto with no scrolling of their own — never give the page a fixed height or an inner scroll region.',
    `First call conversation_read ${JSON.stringify(call)} to see the exact code you wrote. Fix only the problem described above and change nothing else; if no problem is described, ask me what is wrong instead of guessing from the report. Then output the complete corrected applet.`,
  ];
  input.value = `${lead}${problem || PLACEHOLDER}\n\nBrowser report (facts, not necessarily defects):\n${report.join('\n')}\n\n${rules.join('\n\n')}`;
  autosizeInput();
  input.focus();
  if (problem) input.setSelectionRange(lead.length + problem.length, lead.length + problem.length);
  else input.setSelectionRange(lead.length, lead.length + PLACEHOLDER.length);
}

// Troubleshoot button on an assistant bubble: same flow as troubleshootApplet() for any answer,
// good runs included. The prompt text is built by troubleshoot.js (window.Troubleshoot): the
// message index, the text selected in the bubble, a turn report and the conversation_read call.
// A saved prompt titled "Troubleshoot" (Prompts menu) replaces the closing guidance paragraph,
// so the wording can be tuned without touching code. Nothing is sent until the user submits.
async function troubleshootMessage(wrapper, bubble, turn) {
  const sel = window.getSelection();
  const selection = sel && sel.rangeCount && bubble.contains(sel.anchorNode) && bubble.contains(sel.focusNode)
    ? sel.toString().trim() : '';
  const problem = input.value.trim();
  let guidance = '';
  try {
    const prompts = await (await fetch('/api/prompts')).json();
    const custom = prompts.find((p) => (p.title || '').trim().toLowerCase() === 'troubleshoot');
    if (custom) guidance = custom.text || '';
  } catch {}
  if (state.listMode) toggleListMode(false); // the report's "- " lines are not a task list
  const built = window.Troubleshoot.buildPrompt({
    message: Number(wrapper.dataset.msgIndex), problem, selection, turn, guidance,
  });
  input.value = built.text;
  autosizeInput();
  input.focus();
  input.setSelectionRange(built.selectStart, built.selectEnd);
}

// `full: true` builds the copy shown by the Full screen button: sized for the whole screen
// instead of the chat area, scrolling inside its frame, and returned bare (no button row).
function createAppletIframe(applet, { full = false } = {}) {
  let html = applet.html;

  // Validate: html type applets are always valid; others need <script>, <svg>, <canvas>, or <img>
  if (applet.type !== 'html' && !/<script[\s>]|<svg[\s>]|<canvas[\s>]|<img[\s>]/i.test(html)) {
    // Fallback: collapsible code block
    const details = document.createElement('details');
    details.className = 'applet-fallback';
    details.innerHTML = `<summary style="cursor:pointer;color:#a1a1aa;font-size:0.8125rem;margin:0.5rem 0">Applet (${applet.type}) — click to view source</summary><pre style="background:#18181b;border:1px solid #3f3f46;border-radius:0.5rem;padding:1rem;overflow-x:auto;font-size:0.8125rem;color:#e4e4e7"><code></code></pre>`;
    details.querySelector('code').textContent = html;
    return details;
  }

  // Size cap
  if (html.length > MAX_APPLET_SIZE) {
    const div = document.createElement('div');
    div.style.cssText = 'color:#ef4444;font-size:0.8125rem;padding:0.5rem';
    div.textContent = `Applet too large (${(html.length / 1024).toFixed(1)}KB > 50KB limit)`;
    return div;
  }

  // Inject Chart.js for chartjs type if missing
  if (applet.type === 'chartjs' && !html.includes('/lib/chart.min.js')) {
    html = html.replace(/<head>/i, '<head>\n<script src="/lib/chart.min.js"><\/script>');
    // If no <head> tag, prepend
    if (!/<head>/i.test(html)) {
      html = `<head><script src="/lib/chart.min.js"><\/script></head>\n${html}`;
    }
  }

  // Fit cap: the tallest a chart, SVG or image may render, from the visible chat area's height
  // (applet-fit.js). 2026-11-10: a Chart.js canvas with height="340" rendered 1,763px tall in a
  // 625px chat area, because responsive mode scaled the canvas's own 300×340 ratio to the bubble
  // width. SVGs and images get a max-height; Chart.js gets a plugin that wraps an oversized
  // chart in a fixed-height box before its first resize.
  const fit = window.AppletFit;
  // Full screen: the cap comes from the screen (92% of its height), not from the chat area
  const fitCap = !fit ? 0
    : full ? Math.max(240, Math.round((window.screen?.height || window.innerHeight) * 0.92))
    : fit.capFor(document.getElementById('response-area')?.clientHeight);
  const fitStyle = fitCap ? fit.styleFor(fitCap) : '';
  const fitScript = fitCap && html.includes('/lib/chart.min.js') ? fit.chartScriptFor(fitCap) : '';

  // Inject style reset to prevent scrollbars inside iframe. In the chat the frame grows to its
  // content and the chat scrolls; full screen the frame is the screen, so it scrolls inside.
  const fullStyle = full
    ? 'html,body{overflow-y:auto!important}body{padding:16px;box-sizing:border-box}' + (applet.type === 'svg' ? 'body{text-align:center}' : '')
    : '';
  const iframeReset = '<style>html,body{margin:0;height:auto!important;min-height:0!important;max-height:none!important;overflow-x:auto;overflow-y:hidden}img,svg{max-width:100%;height:auto}@media print{*{-webkit-print-color-adjust:exact;print-color-adjust:exact}}' + fitStyle + fullStyle + '</style>' + APPLET_DIAG_SCRIPT + fitScript;
  if (html.includes('<head>')) {
    html = html.replace(/<head>/i, '<head>' + iframeReset);
  } else if (html.includes('<html>')) {
    html = html.replace(/<html>/i, '<html><head>' + iframeReset + '</head>');
  } else {
    html = iframeReset + html;
  }

  // Inject auto-resize script if no postMessage present
  if (!html.includes('postMessage')) {
    const resizeScript = `<script>
var _lastH=0,_rszTimer=0;function _rsz(){clearTimeout(_rszTimer);_rszTimer=setTimeout(_rszNow,50);}
function _rszNow(){var d=document.documentElement,b=document.body,h=Math.max(b.scrollHeight,b.offsetHeight,d.scrollHeight)+2;document.querySelectorAll('svg').forEach(function(s){var r=s.getBoundingClientRect();var bot=r.top+r.height;if(bot>h)h=Math.ceil(bot)+2;});if(Math.abs(h-_lastH)<2)return;_lastH=h;window.parent.postMessage({type:'resize',height:h},'*');}
new ResizeObserver(_rsz).observe(document.body);
window.addEventListener('load',function(){setTimeout(_rszNow,100);});
document.querySelectorAll('img').forEach(i=>{i._rsz=1;i.complete?_rsz():i.addEventListener('load',_rsz);});
new MutationObserver(()=>{document.querySelectorAll('img').forEach(i=>{if(!i._rsz){i._rsz=1;i.addEventListener('load',_rsz);}});}).observe(document.body,{childList:true,subtree:true});
<\/script>`;
    html = html.replace(/<\/body>/i, resizeScript + '</body>');
    if (!/<\/body>/i.test(html)) html += resizeScript;
  }

  const iframe = document.createElement('iframe');
  // allow-modals: without it window.print() inside the frame does nothing and reports nothing —
  // the applet's Print button below, and any print button the model writes, rely on it.
  iframe.sandbox = 'allow-scripts allow-same-origin allow-modals';
  iframe.srcdoc = html;
  if (full) {
    // Not '.applet-iframe': the resize listener must leave this frame at the screen's height
    iframe.className = 'applet-iframe-full';
    iframe.style.cssText = 'width:100%;height:100%;border:none;display:block';
    return iframe;
  }
  iframe.className = 'applet-iframe';
  iframe.style.cssText = 'width:100%;height:500px;border:none;border-radius:0.5rem;overflow:hidden;display:block';
  iframe.addEventListener('load', () => {
    try {
      const doc = iframe.contentDocument;
      let h = Math.max(doc.body.scrollHeight, doc.documentElement.scrollHeight) + 2;
      doc.querySelectorAll('svg').forEach(s => { const r = s.getBoundingClientRect(); const bot = r.top + r.height; if (bot > h) h = Math.ceil(bot) + 2; });
      if (h > 100) iframe.style.height = Math.min(h, 20000) + 'px';
    } catch {}
  });

  const saveBtn = document.createElement('button');
  saveBtn.className = 'bg-amber-600 hover:bg-amber-500 text-white text-xs font-bold px-3 py-1 rounded mt-1 transition-colors';
  saveBtn.textContent = 'Save as Template';
  saveBtn.addEventListener('click', async () => {
    const name = prompt('Template name:');
    if (!name) return;
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving\u2026';
    try {
      const res = await fetch('/api/templates', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, type: applet.type, html: applet.html }),
      });
      const saved = await res.json();
      if (!res.ok) throw new Error(saved.error || res.statusText);
      saveBtn.className = 'bg-emerald-600 text-white text-xs font-bold px-3 py-1 rounded mt-1';
      refreshTemplates();
      if (saved.review?.status === 'pending') {
        // The raw template is saved; the LLM review runs server-side and rewrites it in place.
        saveBtn.textContent = 'Saved \u2713 \u00b7 reviewing\u2026';
        saveBtn.classList.add('animate-pulse');
        const review = await waitForTemplateReview(saved.id);
        saveBtn.classList.remove('animate-pulse');
        saveBtn.textContent = describeTemplateReview(review);
        saveBtn.title = (review?.issues || []).concat(review?.reason ? ['Kept the original: ' + review.reason] : []).join('\n');
        refreshTemplates();
      } else {
        saveBtn.textContent = 'Saved \u2713';
      }
    } catch (err) {
      saveBtn.textContent = 'Save failed';
      saveBtn.title = err.message || '';
      saveBtn.disabled = false;
    }
  });

  const wrapper = document.createElement('div');
  wrapper.className = 'applet-wrapper';
  // Troubleshoot: hands the model the browser's view of this applet plus the way to read its code
  const fixBtn = document.createElement('button');
  fixBtn.className = 'bg-zinc-700 hover:bg-zinc-600 text-zinc-200 text-xs font-bold px-3 py-1 rounded mt-1 ml-2 transition-colors';
  fixBtn.textContent = 'Troubleshoot';
  fixBtn.title = 'Fill the prompt with a fix request: the errors the browser saw in this applet, and an instruction to read its code back. Describe what is wrong, then send.';
  fixBtn.addEventListener('click', () => troubleshootApplet(iframe));

  // Full screen: a fresh copy of the applet, alone on the screen
  const fullBtn = document.createElement('button');
  fullBtn.className = 'bg-zinc-700 hover:bg-zinc-600 text-zinc-200 text-xs font-bold px-3 py-1 rounded mt-1 ml-2 transition-colors';
  fullBtn.textContent = 'Full screen';
  fullBtn.title = 'Show this applet alone on the whole screen. It is loaded again, so it fetches fresh data. Esc returns to the chat.';
  fullBtn.addEventListener('click', () => openAppletFullscreen(applet));

  // Print: the applet as it is on screen now (its own colors kept), nothing of the chat around it
  const printBtn = document.createElement('button');
  printBtn.className = 'bg-zinc-700 hover:bg-zinc-600 text-zinc-200 text-xs font-bold px-3 py-1 rounded mt-1 ml-2 transition-colors';
  printBtn.textContent = 'Print';
  printBtn.title = 'Print this applet (or save it as PDF) as it looks now, without the chat around it.';
  printBtn.addEventListener('click', () => {
    try { iframe.contentWindow.focus(); iframe.contentWindow.print(); } catch { /* frame not loaded yet */ }
  });

  wrapper.appendChild(iframe);
  wrapper.appendChild(saveBtn);
  wrapper.appendChild(fixBtn);
  wrapper.appendChild(fullBtn);
  wrapper.appendChild(printBtn);
  return wrapper;
}

// Full screen button: the applet alone on the screen, nothing of the app around it.
// The chat copy is sized for the chat (frame as tall as its content, charts capped to the chat
// area), so stretching it would show one screenful with no scrolling and a small chart. A second
// copy is built for the screen instead — it starts over and re-fetches its data — inside an
// overlay that is put into the browser's fullscreen mode. If the browser refuses fullscreen the
// overlay still covers the whole page. Esc, or the ✕, closes it; the chat copy is untouched.
function openAppletFullscreen(applet) {
  closeAppletFullscreen();
  const overlay = document.createElement('div');
  overlay.id = 'applet-fullscreen';
  overlay.style.cssText = 'position:fixed;inset:0;z-index:200;background:#18181b';
  const frame = createAppletIframe(applet, { full: true });
  const closeBtn = document.createElement('button');
  closeBtn.textContent = '✕';
  closeBtn.title = 'Back to the chat (Esc)';
  closeBtn.setAttribute('aria-label', 'Close full screen');
  closeBtn.style.cssText = 'position:absolute;top:10px;right:14px;z-index:1;width:32px;height:32px;border-radius:8px;'
    + 'background:rgba(39,39,42,.7);color:#d4d4d8;font-size:16px;line-height:1;cursor:pointer;opacity:.35;transition:opacity .15s';
  closeBtn.addEventListener('mouseenter', () => { closeBtn.style.opacity = '1'; });
  closeBtn.addEventListener('mouseleave', () => { closeBtn.style.opacity = '.35'; });
  closeBtn.addEventListener('click', closeAppletFullscreen);
  overlay.appendChild(frame);
  overlay.appendChild(closeBtn);
  document.body.appendChild(overlay);
  // Keyboard focus is inside the frame once the user clicks it; in real fullscreen the browser
  // handles Esc itself, this covers the fill-the-window fallback
  frame.addEventListener('load', () => {
    try { frame.contentWindow.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeAppletFullscreen(); }); } catch {}
    // Twice: once for what is there at load, once after scripts have drawn and fullscreen settled
    setTimeout(() => fitAppletToScreen(frame), 150);
    setTimeout(() => fitAppletToScreen(frame), 900);
  });
  if (overlay.requestFullscreen) {
    overlay.requestFullscreen().then(() => { overlay.dataset.native = '1'; }).catch(() => {});
  }
}

// A small fixed-size applet (a clock, a gauge, one card) would sit in the top corner of the
// screen. When everything the applet draws is narrower AND shorter than the screen it is
// enlarged to fill it (at most 4×) and centred vertically. Content that already spans the width
// — responsive charts, dashboards — is left at its own size and scrolls if it is taller.
function fitAppletToScreen(frame) {
  try {
    const doc = frame.contentDocument;
    const body = doc?.body;
    if (!body || !frame.isConnected) return;
    body.style.zoom = '';
    body.style.paddingTop = '';
    const vw = frame.clientWidth, vh = frame.clientHeight;
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (const el of body.children) {
      if (/^(SCRIPT|STYLE|LINK|TEMPLATE)$/.test(el.tagName)) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      left = Math.min(left, r.left); right = Math.max(right, r.right);
      top = Math.min(top, r.top); bottom = Math.max(bottom, r.bottom);
    }
    const w = right - left, h = bottom - top;
    if (!(w > 0 && h > 0) || h >= vh - 32) return;            // taller than the screen: scrolls as is
    // The body's 16px padding is zoomed with it, hence w + 34 / h + 34
    let zoom = w < vw * 0.9 ? Math.min(vw / (w + 34), vh / (h + 34), 4) : 1;
    const root = doc.documentElement;
    for (let i = 0; i < 6; i++) {
      const z = zoom > 1.05 ? Math.round(zoom * 100) / 100 : 1;
      body.style.zoom = z > 1 ? String(z) : '';
      // padding is inside the zoomed body, so it is scaled too
      body.style.setProperty('padding-top', Math.round(Math.max(16, (vh - h * z) / 2 / z)) + 'px', 'important');
      // Enlarging narrows the layout (screen width / zoom); if the content re-wrapped and now
      // overflows the screen, back off and try again
      if (z === 1 || (root.scrollHeight <= vh + 2 && root.scrollWidth <= vw + 2)) break;
      zoom *= 0.88;
    }
  } catch { /* cross-origin or gone: leave it as rendered */ }
}

function closeAppletFullscreen() {
  const overlay = document.getElementById('applet-fullscreen');
  if (!overlay) return;
  const native = document.fullscreenElement === overlay;
  overlay.remove();
  if (native && document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
}
// Leaving the browser's fullscreen mode (Esc, F11, switching window) closes the view
document.addEventListener('fullscreenchange', () => {
  const overlay = document.getElementById('applet-fullscreen');
  if (!overlay) return;
  if (overlay.dataset.native && !document.fullscreenElement) { overlay.remove(); return; }
  // Entered fullscreen: the frame just changed size
  const frame = overlay.querySelector('iframe');
  if (frame) setTimeout(() => fitAppletToScreen(frame), 200);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.getElementById('applet-fullscreen')) { e.preventDefault(); closeAppletFullscreen(); }
});

// Poll a saved template until its LLM review leaves 'pending' (a local model can take a few
// minutes on a long template). Resolves to the review object, or null when polling gave up.
async function waitForTemplateReview(id, { intervalMs = 2000, maxMs = 10 * 60 * 1000 } = {}) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, intervalMs));
    try {
      const res = await fetch(`/api/templates/${id}`);
      if (res.status === 404) return null;
      const t = await res.json();
      if (t.review && t.review.status !== 'pending') return t.review;
    } catch {}
  }
  return null;
}

function describeTemplateReview(review) {
  if (!review) return 'Saved ✓ · review still running';
  if (review.status === 'done') {
    if (!review.changed) return 'Saved ✓ · reviewed, no changes';
    const n = review.issues?.length || 0;
    return `Saved ✓ · reviewed, ${n ? `${n} issue${n === 1 ? '' : 's'} fixed` : 'improved'}`;
  }
  if (review.status === 'failed') return 'Saved ✓ · review failed, original kept';
  return 'Saved ✓';
}

// Global resize listener for applet iframes (registered once)
const _iframeResizeTimers = new WeakMap();
window.addEventListener('message', (e) => {
  if (!e.data || e.data.type !== 'resize' || typeof e.data.height !== 'number') return;
  const MAX_IFRAME_H = 20000;
  document.querySelectorAll('.applet-iframe').forEach(iframe => {
    if (iframe.contentWindow !== e.source) return;
    // Never size the iframe below its content. The style reset forces html/body to
    // height:auto and overflow-y:hidden, so an applet that posts less than it renders is
    // clipped with no scrollbar. 2026-11-10: a "fixed" dashboard set body{height:620px} with
    // an inner scroll region and posted 620 — the reset undid the height, the content stayed
    // 6,338px, and the iframe showed the first 620px of it.
    let wanted = e.data.height;
    try { wanted = Math.max(wanted, iframe.contentDocument.body.scrollHeight + 2); } catch {}
    const height = Math.max(100, Math.min(MAX_IFRAME_H, wanted));
    const current = parseInt(iframe.style.height) || 0;
    if (Math.abs(current - height) < 2) return;
    // Debounce per-iframe to batch rapid resize messages
    clearTimeout(_iframeResizeTimers.get(iframe));
    _iframeResizeTimers.set(iframe, setTimeout(() => {
      iframe.style.height = height + 'px';
      iframe.style.overflow = wanted > MAX_IFRAME_H ? 'auto' : 'hidden';
    }, 30));
  });
});

function renderFormattedContent(text, container, { renderMermaid = false, partial = false } = {}) {
  // Extract applets BEFORE DOMPurify (which strips <applet> tags)
  const { cleaned, applets } = extractApplets(text, { partial });

  const raw = marked.parse(cleaned);
  container.innerHTML = DOMPurify.sanitize(raw);
  container.classList.add('markdown-body');

  // Replace placeholders with applet iframes
  if (applets.length > 0) {
    applets.forEach((applet, idx) => {
      const placeholder = container.querySelector(`[data-applet="${idx}"]`);
      if (placeholder) {
        placeholder.replaceWith(createAppletIframe(applet));
      }
    });
    // Ensure bubble fills width for applets — remove max-width constraint
    const bubble = container.parentElement;
    if (bubble) {
      bubble.classList.remove('max-w-[85%]');
      bubble.classList.add('w-full');
    }
  }

  if (renderMermaid && typeof mermaid !== 'undefined') {
    container.querySelectorAll('code.language-mermaid').forEach(async (codeEl) => {
      const pre = codeEl.parentElement;
      let source = codeEl.textContent;
      // Auto-convert pie charts with negative values to xychart-beta bar charts
      if (/^\s*pie\b/i.test(source)) {
        const entries = [...source.matchAll(/"([^"]+)"\s*:\s*([-\d.]+)/g)];
        if (entries.some(m => parseFloat(m[2]) < 0)) {
          const labels = entries.map(m => `"${m[1]}"`).join(', ');
          const values = entries.map(m => m[2]).join(', ');
          const titleMatch = source.match(/title\s+(.+)/i);
          const title = titleMatch ? titleMatch[1].trim() : 'Chart';
          source = `xychart-beta\n    title "${title}"\n    x-axis [${labels}]\n    bar [${values}]`;
          codeEl.textContent = source;
        }
      }
      const id = `mermaid-${++_mermaidId}`;
      try {
        const { svg } = await mermaid.render(id, source);
        const div = document.createElement('div');
        div.className = 'mermaid-chart';
        div.innerHTML = svg;
        pre.replaceWith(div);
      } catch (err) {
        console.warn('Mermaid render failed:', err.message || err);
        const errDiv = document.createElement('div');
        errDiv.className = 'mermaid-error';
        errDiv.textContent = `⚠ Mermaid: ${err.message || err}`;
        pre.after(errDiv);
      }
    });
  }
}

// Throttle state per container: two conversations can stream at once.
const _renderState = new WeakMap(); // container → { timer, last }
const RENDER_INTERVAL = 80;

// Fold a completed step's output into a collapsed <details>, in place.
// Pipeline steps each emit a full formatted answer; left expanded they stack into an
// unreadable wall and bury the final result. Folding on completion keeps the task
// checklist legible — the content is still in the DOM, one click away.
// Returns the <details> so the caller can re-open the last step (that one IS the answer).
function foldStepOutput(parent, span, label = 'Output') {
  if (!span || span.tagName === 'DETAILS' || !span.textContent.trim()) return null;
  span.classList.remove('max-h-60', 'overflow-y-auto', 'slim-scrollbar');
  const details = document.createElement('details');
  details.className = 'mb-2 text-xs';
  const summary = document.createElement('summary');
  summary.className = 'cursor-pointer select-none text-zinc-500 hover:text-zinc-400' + (span.classList.contains('ml-3') ? ' ml-3' : '');
  summary.textContent = label;
  details.appendChild(summary);
  parent.insertBefore(details, span);
  details.appendChild(span);
  return details;
}

// Streaming renders: the text is still growing, so only fully closed applets become iframes.
function scheduleRender(text, container) {
  let rs = _renderState.get(container);
  if (!rs) _renderState.set(container, rs = { timer: null, last: 0 });
  const now = Date.now();
  clearTimeout(rs.timer);
  if (now - rs.last >= RENDER_INTERVAL) {
    rs.last = now;
    renderFormattedContent(text, container, { partial: true });
    return;
  }
  rs.timer = setTimeout(() => {
    rs.last = Date.now();
    renderFormattedContent(text, container, { partial: true });
  }, RENDER_INTERVAL - (now - rs.last));
}

// ── Extract image URLs from tool results ──────────────
const IMG_URL_RE = /https?:\/\/\S+\.(?:jpg|jpeg|png|gif|webp|svg|bmp)(?:\?\S*)?/gi;
function extractImageUrls(obj, depth = 0) {
  if (!obj || depth > 5) return [];
  const urls = new Set();
  if (typeof obj === 'string') {
    for (const m of obj.matchAll(IMG_URL_RE)) urls.add(m[0]);
  } else if (Array.isArray(obj)) {
    for (const item of obj) {
      for (const u of extractImageUrls(item, depth + 1)) urls.add(u);
    }
  } else if (typeof obj === 'object') {
    for (const [key, val] of Object.entries(obj)) {
      if (key.startsWith('_') && key !== '_images') continue; // skip _markdown etc. but keep _images
      for (const u of extractImageUrls(val, depth + 1)) urls.add(u);
    }
  }
  return [...urls];
}

// ── Messages ──────────────────────────────────────────
function renderMessages(messages) {
  responseArea.innerHTML = '';
  emptyState.classList.add('hidden');
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const text = typeof msg.content === 'object' ? msg.content.text : msg.content;
    const images = typeof msg.content === 'object' ? msg.content.images : undefined;
    const reasoning = typeof msg.content === 'object' ? msg.content.reasoning : undefined;
    const toolUses = typeof msg.content === 'object' ? msg.content.toolUses : undefined;
    const taskRun = typeof msg.content === 'object' ? msg.content.taskRun : undefined;
    appendMessage(msg.role, text, images, { reasoning, toolUses, taskRun, msgIndex: i });
  }
  // Agents (agent-runs.js): a summary of each turn's agent runs under its answer — the live blocks
  // are gone once the turn is re-rendered from the server.
  window.AgentRuns?.drawSummaries?.(state.currentConversationId, messages);
}

async function regenerateFrom(wrapper, overrideText) {
  const msgIndex = parseInt(wrapper.dataset.msgIndex, 10);
  if (isNaN(msgIndex)) return;
  const convId = state.currentConversationId;
  const conv = await api.getConversation(convId);
  const msg = conv.messages[msgIndex];
  if (!msg || msg.role !== 'user') return;
  const stored = typeof msg.content === 'object' ? msg.content.text : msg.content;
  const text = overrideText !== undefined ? overrideText : stored;
  const images = typeof msg.content === 'object' ? msg.content.images : undefined;
  // Truncate backend messages from this point
  await fetch(`/api/conversations/${convId}/messages`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fromIndex: msgIndex }),
  });
  // Remove DOM elements from this wrapper onward
  while (wrapper.nextSibling) wrapper.nextSibling.remove();
  wrapper.remove();
  // Detect task list and re-run through task pipeline
  const tasks = parseTaskList(text);
  if (tasks.length > 1) {
    await sendTasks(tasks, text);
  } else {
    await sendMessage(text, images);
  }
  // Re-render with proper msgIndex on all bubbles
  const updated = await api.getConversation(convId);
  if (state.currentConversationId === convId) showConversation(convId, updated.messages);
}

// Turn a user bubble into an inline editor; Enter regenerates with the edited text
function startBubbleEdit(wrapper, bubble, btnRow) {
  if (bubble.dataset.editing) return;
  const textNode = [...bubble.childNodes].find((n) => n.nodeType === Node.TEXT_NODE);
  if (!textNode) return;
  bubble.dataset.editing = '1';
  btnRow.classList.add('hidden');
  const prevWidth = bubble.style.width;
  bubble.style.width = '100%'; // max-w-[85%] still caps it — just gives room to type

  const ta = document.createElement('textarea');
  ta.className = 'w-full bg-zinc-900/60 border border-indigo-500/40 rounded-lg px-2 py-1 text-sm text-zinc-100 leading-relaxed outline-none resize-none slim-scrollbar';
  ta.value = textNode.textContent;

  const hint = document.createElement('div');
  hint.className = 'mt-1 text-[10px] text-zinc-500 select-none';
  hint.textContent = 'Enter to regenerate · Shift+Enter newline · Esc cancel';

  const autosize = () => {
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 400) + 'px';
  };

  const cancel = () => {
    ta.replaceWith(textNode);
    hint.remove();
    bubble.style.width = prevWidth;
    delete bubble.dataset.editing;
    btnRow.classList.remove('hidden');
  };

  ta.addEventListener('input', autosize);
  ta.addEventListener('click', (e) => e.stopPropagation());
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      cancel();
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const value = ta.value.trim();
      if (!value) return;
      hint.remove();
      regenerateFrom(wrapper, value);
    }
  });

  textNode.replaceWith(ta);
  ta.insertAdjacentElement('afterend', hint);
  autosize();
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
}

// Pipeline hand-off clipped to MAX_PREV_RESULT_CHARS: the step that ran on this context never
// saw the sections named here. Rendered live from {context_truncated} and again from the
// stored taskRun entry, so the gap stays visible after a reload.
function contextTruncatedNote(info) {
  const el = document.createElement('div');
  el.className = 'context-truncated-note text-amber-400 text-xs mt-1 mb-2 ml-3';
  const summary = `⚠ Previous output cut to ${info.cap.toLocaleString()} of ${info.from.toLocaleString()} chars (MAX_PREV_RESULT_CHARS).`;
  const parts = [summary];
  if (info.cut) parts.push(`Cut inside: ${info.cut}.`);
  if (info.dropped && info.dropped.length) parts.push(`Not seen by this step (${info.dropped.length}): ${info.dropped.join(' · ')}.`);
  el.textContent = parts.join(' ');
  el.title = 'Raise MAX_PREV_RESULT_CHARS in .env, or make the subtasks terser.';
  return el;
}

function appendMessage(role, text, images, meta = {}) {
  emptyState.classList.add('hidden');
  const wrapper = document.createElement('div');
  wrapper.className = 'flex ' + (role === 'user' ? 'justify-end' : 'justify-start');
  if (meta.msgIndex !== undefined) wrapper.dataset.msgIndex = meta.msgIndex;

  const bubble = document.createElement('div');
  if (role === 'user') {
    bubble.className = 'relative group max-w-[85%] bg-indigo-600/20 border border-indigo-500/30 text-zinc-100 rounded-xl px-4 py-3 text-sm leading-relaxed whitespace-pre-wrap';
  } else if (role === 'error') {
    bubble.className = 'max-w-[85%] bg-red-600/10 border border-red-500/30 text-red-400 rounded-xl px-4 py-3 text-sm leading-relaxed';
  } else {
    bubble.className = 'group max-w-[95%] bg-zinc-800/60 border border-zinc-700/50 text-zinc-200 rounded-xl px-4 py-3 text-sm leading-relaxed break-words';
  }

  // Edit + regenerate buttons on user bubbles
  if (role === 'user' && meta.msgIndex !== undefined) {
    const btnRow = document.createElement('div');
    btnRow.className = 'absolute top-1 right-1.5 flex gap-0.5';
    const btnClass = 'opacity-0 group-hover:opacity-50 hover:!opacity-100 text-zinc-300 hover:text-indigo-300 transition-opacity text-xs leading-none p-1';

    const editBtn = document.createElement('button');
    editBtn.className = btnClass;
    editBtn.textContent = '✎';
    editBtn.title = 'Edit & regenerate — Enter to send, Esc to cancel';
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      startBubbleEdit(wrapper, bubble, btnRow);
    });

    const regenBtn = document.createElement('button');
    regenBtn.className = btnClass;
    regenBtn.textContent = '↻';
    regenBtn.title = 'Regenerate from here';
    regenBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      regenerateFrom(wrapper);
    });

    btnRow.appendChild(editBtn);
    btnRow.appendChild(regenBtn);
    bubble.appendChild(btnRow);
  }

  // Render images in user bubbles
  if (role === 'user' && images && images.length > 0) {
    const imgGrid = document.createElement('div');
    imgGrid.className = 'msg-image-grid mb-2';
    for (const img of images) {
      const imgEl = document.createElement('img');
      imgEl.src = img.dataUrl || `data:${img.mimeType};base64,${img.base64}`;
      imgEl.className = 'msg-image-thumb';
      imgEl.addEventListener('click', () => {
        const overlay = document.createElement('div');
        overlay.className = 'image-overlay';
        const full = document.createElement('img');
        full.src = imgEl.src;
        full.className = 'image-overlay-img';
        overlay.appendChild(full);
        overlay.addEventListener('click', () => overlay.remove());
        document.body.appendChild(overlay);
      });
      imgGrid.appendChild(imgEl);
    }
    bubble.appendChild(imgGrid);
  }

  // Render stored reasoning block (collapsed)
  if (role === 'assistant' && meta.reasoning) {
    const details = document.createElement('details');
    details.className = 'mb-2 text-zinc-500 text-xs';
    const summary = document.createElement('summary');
    summary.className = 'cursor-pointer select-none text-zinc-500 hover:text-zinc-400';
    summary.textContent = THOUGHT_LABEL;
    const body = document.createElement('pre');
    body.className = 'mt-1 whitespace-pre-wrap text-zinc-600 max-h-60 overflow-y-auto slim-scrollbar';
    body.textContent = meta.reasoning;
    details.appendChild(summary);
    details.appendChild(body);
    bubble.appendChild(details);
    // Refine button — get preceding user message prompt from server
    if (meta.msgIndex !== undefined && meta.msgIndex > 0) {
      const reasoning = meta.reasoning;
      const msgIdx = meta.msgIndex;
      addRefineButton(details, () => {
        // Fetch synchronously from cached conversation data isn't possible,
        // so we grab text node content from the DOM (skip regen button text)
        const prevWrapper = responseArea.querySelector(`[data-msg-index="${msgIdx - 1}"]`);
        if (!prevWrapper) return '';
        const bubble = prevWrapper.querySelector('.whitespace-pre-wrap');
        if (!bubble) return '';
        // Get only text node content, skip button children
        let text = '';
        for (const node of bubble.childNodes) {
          if (node.nodeType === Node.TEXT_NODE) text += node.textContent;
        }
        return text.trim();
      }, () => reasoning);
    }
  }

  // Render stored tool uses (collapsed)
  if (role === 'assistant' && meta.toolUses && meta.toolUses.length > 0) {
    const container = document.createElement('div');
    container.className = 'tool-use-container';
    for (const tu of meta.toolUses) {
      const detail = document.createElement('details');
      detail.className = 'mb-2 text-zinc-500 text-xs';
      const summary = document.createElement('summary');
      summary.className = 'cursor-pointer select-none text-zinc-500 hover:text-zinc-400';
      let sourcesTag = '';
      if (tu.name === 'web_search') {
        try {
          const parsed = JSON.parse(tu.result);
          if (parsed.sources) sourcesTag = ` <span class="text-zinc-600">— ${parsed.sources}</span>`;
        } catch {}
      }
      summary.innerHTML = `<span class="mr-1">🔧</span> Used <strong>${tu.name}</strong>${sourcesTag}`;
      const body = document.createElement('pre');
      body.className = 'mt-1 whitespace-pre-wrap text-zinc-600 max-h-40 overflow-y-auto slim-scrollbar';
      body.textContent = tu.result;
      detail.appendChild(summary);
      detail.appendChild(body);
      container.appendChild(detail);
      // Collapsible image thumbnails for stored tool results
      try {
        const parsedTu = JSON.parse(tu.result);
        const tuImageUrls = extractImageUrls(parsedTu);
        if (tuImageUrls.length > 0) {
          const imgDetail = document.createElement('details');
          imgDetail.className = 'mb-2 border-t border-zinc-800 pt-2';
          const imgSummary = document.createElement('summary');
          imgSummary.className = 'text-xs text-zinc-400 cursor-pointer hover:text-zinc-300 transition-colors select-none';
          imgSummary.textContent = `📷 Photos (${tuImageUrls.slice(0, 12).length})`;
          imgDetail.appendChild(imgSummary);
          const imgGrid = document.createElement('div');
          imgGrid.className = 'msg-image-grid mt-2';
          for (const url of tuImageUrls.slice(0, 12)) {
            const img = document.createElement('img');
            img.src = url;
            img.className = 'msg-image-thumb';
            img.loading = 'lazy';
            img.alt = '';
            img.addEventListener('click', () => {
              const overlay = document.createElement('div');
              overlay.className = 'image-overlay';
              const full = document.createElement('img');
              full.src = url;
              full.className = 'image-overlay-img';
              overlay.appendChild(full);
              overlay.addEventListener('click', () => overlay.remove());
              document.body.appendChild(overlay);
            });
            img.addEventListener('error', () => img.remove());
            imgGrid.appendChild(img);
          }
          imgDetail.appendChild(imgGrid);
          container.appendChild(imgDetail);
        }
      } catch {}
    }
    bubble.appendChild(container);
  }

  // Render stored task run with per-step reasoning + tool uses
  if (role === 'assistant' && meta.taskRun && meta.taskRun.length > 0) {
    const outputFolds = []; // every step's folded output; the last one is re-opened below
    for (let ti = 0; ti < meta.taskRun.length; ti++) {
      const tr = meta.taskRun[ti];
      const taskHeader = document.createElement('div');
      taskHeader.className = 'text-xs font-medium text-indigo-400 border-b border-zinc-700 pb-1 mb-2' + (ti > 0 ? ' mt-3' : '');
      taskHeader.textContent = `Task ${ti + 1}/${meta.taskRun.length}: ${tr.text}`;
      bubble.appendChild(taskHeader);

      const renderStepBlocks = (step) => {
        // Hand-off clipped to MAX_PREV_RESULT_CHARS — this step never saw the named sections
        if (step.contextTruncated) {
          bubble.appendChild(contextTruncatedNote(step.contextTruncated));
        }
        // Reasoning (collapsed)
        if (step.reasoning) {
          const details = document.createElement('details');
          details.className = 'mb-2 text-zinc-500 text-xs';
          const summary = document.createElement('summary');
          summary.className = 'cursor-pointer select-none text-zinc-500 hover:text-zinc-400';
          summary.textContent = THOUGHT_LABEL;
          const body = document.createElement('pre');
          body.className = 'mt-1 whitespace-pre-wrap text-zinc-600 max-h-60 overflow-y-auto slim-scrollbar';
          body.textContent = step.reasoning;
          details.appendChild(summary);
          details.appendChild(body);
          bubble.appendChild(details);
        }
        // Tool uses (collapsed)
        if (step.toolUses && step.toolUses.length > 0) {
          const container = document.createElement('div');
          container.className = 'tool-use-container';
          for (const tu of step.toolUses) {
            const detail = document.createElement('details');
            detail.className = 'mb-2 text-zinc-500 text-xs';
            const summary = document.createElement('summary');
            summary.className = 'cursor-pointer select-none text-zinc-500 hover:text-zinc-400';
            summary.innerHTML = `<span class="mr-1">🔧</span> Used <strong>${tu.name}</strong>`;
            const body = document.createElement('pre');
            body.className = 'mt-1 whitespace-pre-wrap text-zinc-600 max-h-40 overflow-y-auto slim-scrollbar';
            body.textContent = tu.result;
            detail.appendChild(summary);
            detail.appendChild(body);
            container.appendChild(detail);
          }
          bubble.appendChild(container);
        }
        // Content (collapsed — see foldStepOutput; the final step is re-opened after the loop)
        if (step.result) {
          const contentSpan = document.createElement('span');
          bubble.appendChild(contentSpan);
          renderFormattedContent(step.result, contentSpan, { renderMermaid: true });
          const fold = foldStepOutput(bubble, contentSpan);
          if (fold) outputFolds.push(fold);
        }
      };

      if (tr.subtasks) {
        for (let si = 0; si < tr.subtasks.length; si++) {
          const st = tr.subtasks[si];
          const subHeader = document.createElement('div');
          subHeader.className = 'text-xs font-medium text-indigo-400/70 border-b border-zinc-700/50 pb-1 mb-2 mt-2 ml-3';
          subHeader.textContent = `Subtask ${si + 1}/${tr.subtasks.length}: ${st.text}`;
          bubble.appendChild(subHeader);
          renderStepBlocks(st);
        }
        if (tr.error) {
          const errDiv = document.createElement('div');
          errDiv.className = 'text-red-400 text-xs mt-1';
          errDiv.textContent = `Error: ${tr.error}`;
          bubble.appendChild(errDiv);
        }
      } else {
        renderStepBlocks(tr);
        if (tr.error) {
          const errDiv = document.createElement('div');
          errDiv.className = 'text-red-400 text-xs mt-1';
          errDiv.textContent = `Error: ${tr.error}`;
          bubble.appendChild(errDiv);
        }
      }
    }
    // The final step's output is the answer — the rest stay folded
    if (outputFolds.length > 0) outputFolds[outputFolds.length - 1].open = true;
  } else if (role === 'assistant' && text) {
    const contentSpan = document.createElement('span');
    bubble.appendChild(contentSpan);
    renderFormattedContent(text, contentSpan, { renderMermaid: true });
  } else if (text) {
    const textNode = document.createTextNode(text);
    bubble.appendChild(textNode);
  }
  // Troubleshoot (any answer): shown on hover, always shown on a failed turn
  if (role === 'assistant' && meta.msgIndex !== undefined && (text || (meta.taskRun && meta.taskRun.length))) {
    const turn = { text: text || '', toolUses: meta.toolUses, taskRun: meta.taskRun, reasoning: meta.reasoning };
    const row = document.createElement('div');
    row.className = 'flex justify-end mt-1';
    // Print: this answer alone, rendered again from its markdown as a black-on-white document
    // (print.js). Applets are left out — each has its own Print button.
    if (window.Printer && window.Printer.hasPrintableText(text)) {
      const printBtn = document.createElement('button');
      printBtn.className = 'opacity-0 group-hover:opacity-100 text-zinc-400 hover:text-zinc-200 transition-opacity text-xs leading-none p-1 mr-2';
      printBtn.textContent = 'Print';
      printBtn.title = 'Print this answer (or save it as PDF) as a clean document: text, tables and pictures, without the chat around it.';
      printBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        try { window.Printer.printMarkdown(text); } catch (err) { showToast?.(err.message); }
      });
      row.appendChild(printBtn);
    }
    const tsBtn = document.createElement('button');
    tsBtn.className = (window.Troubleshoot.turnFailed(turn) ? 'opacity-100' : 'opacity-0 group-hover:opacity-100')
      + ' text-red-400 transition-opacity text-xs leading-none p-1';
    tsBtn.textContent = 'Troubleshoot';
    tsBtn.title = 'Fill the prompt with a check/fix request for this answer: what its tools did, and an instruction to read their results back. Select text in the answer first to point at one part. Say what to check, then send.';
    // keep the user's text selection alive through the click — it becomes "Part in question"
    tsBtn.addEventListener('mousedown', (e) => e.preventDefault());
    tsBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      troubleshootMessage(wrapper, bubble, turn);
    });
    row.appendChild(tsBtn);
    bubble.appendChild(row);
  }
  wrapper.appendChild(bubble);
  responseArea.appendChild(wrapper);
  responseArea.scrollTop = responseArea.scrollHeight;
  return bubble;
}

// A link to the markdown printer (/print.html?file=…) or to another site (an Amazon product page, a
// search result) opens in its own tab: followed in place it would replace the app and stop every
// running turn.
document.addEventListener('click', (e) => {
  const a = e.target.closest && e.target.closest('#response-area a[href]');
  if (!a || !/^(\/print\.html(\?|$)|https?:\/\/)/i.test(a.getAttribute('href') || '')) return;
  e.preventDefault();
  e.stopPropagation();
  window.open(a.getAttribute('href'), '_blank', 'noopener');
}, true);

// ── Streaming ─────────────────────────────────────────
// The editable part of an approval prompt (`confirm_command.edit`): one box per field, filled with
// what the assistant wrote. What the boxes hold when the user approves is what the tool uses.
function buildConfirmEdit(edit) {
  const el = document.createElement('div');
  el.style.cssText = 'display:grid;grid-template-columns:max-content 1fr;gap:6px 10px;align-items:start;margin-bottom:10px';
  const boxes = [];
  for (const f of edit.fields || []) {
    const label = document.createElement('label');
    label.textContent = f.label || f.key;
    label.style.cssText = 'color:#a1a1aa;padding-top:5px';
    const box = document.createElement(f.multiline ? 'textarea' : 'input');
    if (!f.multiline) box.type = 'text';
    box.value = f.value || '';
    box.spellcheck = true;
    box.setAttribute('aria-label', f.label || f.key);
    box.style.cssText = 'width:100%;box-sizing:border-box;background:#18181b;color:#e4e4e7;border:1px solid #3f3f46;border-radius:6px;padding:5px 8px;font:inherit;font-size:13px;line-height:1.45';
    if (f.multiline) {
      box.rows = Math.max(6, Math.min(24, (f.value || '').split('\n').length + 2));
      box.style.resize = 'vertical';
      box.style.fontFamily = 'ui-monospace, SFMono-Regular, Menlo, monospace';
    }
    // Keys typed here are the letter's, not the page's shortcuts
    box.addEventListener('keydown', (e) => e.stopPropagation());
    const id = 'confirm-edit-' + Math.random().toString(36).slice(2, 9);
    box.id = id; label.htmlFor = id;
    el.appendChild(label);
    el.appendChild(box);
    boxes.push({ key: f.key, box, original: f.value || '' });
  }
  // A third answer: say what the assistant should change and get a new version to approve.
  let onRevise = null;
  if (edit.revise) {
    const label = document.createElement('label');
    label.textContent = edit.revise.label || 'Ask for changes';
    label.style.cssText = 'color:#a1a1aa;padding-top:5px';
    const cell = document.createElement('div');
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:6px';
    const ask = document.createElement('input');
    ask.type = 'text';
    ask.placeholder = edit.revise.placeholder || '';
    ask.maxLength = 1000;
    ask.setAttribute('aria-label', edit.revise.label || 'Ask for changes');
    ask.style.cssText = 'flex:1;min-width:0;background:#18181b;color:#e4e4e7;border:1px solid #3f3f46;border-radius:6px;padding:5px 8px;font:inherit;font-size:13px';
    const go = document.createElement('button');
    go.type = 'button';
    go.textContent = 'Rewrite';
    go.title = 'The assistant changes the letter as you say and shows it again. Nothing is saved yet.';
    go.style.cssText = 'padding:4px 12px;border:1px solid #3f3f46;border-radius:6px;color:#93c5fd;font-weight:500;white-space:nowrap';
    const send = (text) => { const t = (text || '').trim(); if (t && onRevise) onRevise(t); else ask.focus(); };
    go.addEventListener('click', () => send(ask.value));
    ask.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); send(ask.value); } });
    row.appendChild(ask); row.appendChild(go);
    cell.appendChild(row);
    if ((edit.revise.suggestions || []).length) {
      const chips = document.createElement('div');
      chips.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin-top:6px';
      for (const s of edit.revise.suggestions) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.textContent = s;
        chip.style.cssText = 'padding:2px 10px;border:1px solid #3f3f46;border-radius:999px;color:#a1a1aa;font-size:12px';
        chip.addEventListener('click', () => send(s));
        chips.appendChild(chip);
      }
      cell.appendChild(chips);
    }
    const id = 'confirm-ask-' + Math.random().toString(36).slice(2, 9);
    ask.id = id; label.htmlFor = id;
    el.appendChild(label);
    el.appendChild(cell);
    boxes.revise = cell;
  }
  return {
    el,
    set onRevise(fn) { onRevise = fn; },
    approveLabel: edit.approveLabel || 'Approve',
    denyLabel: edit.denyLabel || 'Deny',
    values: () => Object.fromEntries(boxes.map(b => [b.key, b.box.value])),
    changed: () => boxes.some(b => b.box.value !== b.original),
    lock: () => {
      boxes.forEach(b => { b.box.readOnly = true; b.box.style.opacity = '0.75'; });
      if (boxes.revise) boxes.revise.querySelectorAll('input, button').forEach(n => { n.disabled = true; n.style.opacity = '0.5'; });
    },
  };
}

// `reattach` (#41): the turn already runs on the server (the page was reloaded or came back to the
// conversation): read GET /stream — its events so far, then live — instead of sending a message.
// `showUser`: draw the stored user message (not for a hidden session-init one).
async function sendMessage(content, images, { sessionInit = false, reattach = false, showUser = true, startedAt } = {}) {
  const convId = state.currentConversationId;
  if (!convId || liveStreams.has(convId)) return;

  const firstNode = responseArea.children.length;
  if (showUser) appendMessage('user', content, images);
  const bubble = appendMessage('assistant', '');
  const stream = beginStream(convId, [...responseArea.children].slice(firstNode), startedAt || Date.now());
  const visible = () => state.currentConversationId === convId;
  const scrollDown = () => { if (visible()) responseArea.scrollTop = responseArea.scrollHeight; };

  // Create a collapsed reasoning block inside the bubble
  const reasoningDetails = document.createElement('details');
  reasoningDetails.className = 'mb-2 text-zinc-500 text-xs';
  const reasoningSummary = document.createElement('summary');
  reasoningSummary.className = 'cursor-pointer select-none text-zinc-500 hover:text-zinc-400';
  reasoningSummary.textContent = 'Thinking…';
  const reasoningBody = document.createElement('pre');
  reasoningBody.className = 'mt-1 whitespace-pre-wrap text-zinc-600 max-h-60 overflow-y-auto slim-scrollbar';
  reasoningDetails.appendChild(reasoningSummary);
  reasoningDetails.appendChild(reasoningBody);

  const contentSpan = document.createElement('span');
  bubble.textContent = '';
  bubble.appendChild(contentSpan);

  // Tool use indicator container (inserted before content)
  const toolUseContainer = document.createElement('div');
  toolUseContainer.className = 'tool-use-container';

  let hasReasoning = false;
  let hasToolUse = false;

  let accumulated = '';
  let accumulatedReasoning = '';

  try {
    const res = reattach ? await fetch(`/api/conversations/${convId}/stream`, { signal: stream.controller.signal }) : await fetch(`/api/conversations/${convId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content,
        images: images ? images.map(i => ({ mimeType: i.mimeType, base64: i.base64 })) : undefined,
        applets: state.appletsEnabled,
        autorun: state.autorunEnabled,
        unattended: state.unattendedEnabled,
        precision: state.precisionEnabled,
        cite: state.citeEnabled,
        retain: state.retainEnabled,
        session: state.sessionColors[convId] || null,
        sessionInit: sessionInit || false,
      }),
      signal: stream.controller.signal,
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    if (res.status === 204) return;   // reattach: the turn ended meanwhile — the finally shows it stored
    // The agents' blocks of this turn come back into the new bubble (agent-runs.js).
    if (reattach) window.AgentRuns?.redraw?.(convId);

    // sessionInit flag consumed by POST body above
    // Refresh slots shortly after backend assigns slot
    setTimeout(refreshSlots, 500);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop();

      for (const part of parts) {
        for (const line of part.split('\n')) {
          if (!line.startsWith('data: ')) continue;
          const payload = line.slice(6).trim();
          if (payload === '[DONE]') continue;
          try {
            const data = JSON.parse(payload);
            if (data.reasoning && state.thinkEnabled) {
              if (!hasReasoning) {
                hasReasoning = true;
                reasoningDetails.open = true;
                bubble.insertBefore(reasoningDetails, contentSpan);
              }
              accumulatedReasoning += data.reasoning;
              reasoningBody.textContent = accumulatedReasoning;
              scrollDown();
            }
            if (data.tool_content && state.thinkEnabled) {
              // Show LLM's text during tool rounds so user knows it's not hung
              if (!hasToolUse) {
                hasToolUse = true;
                bubble.insertBefore(toolUseContainer, contentSpan);
              }
              if (!toolUseContainer._thinkingEl) {
                const el = document.createElement('details');
                el.className = 'mb-2 text-zinc-500 text-xs';
                el.open = true;
                el.innerHTML = WORKING_HTML;
                const body = document.createElement('pre');
                body.className = 'mt-1 whitespace-pre-wrap text-zinc-600 max-h-40 overflow-y-auto slim-scrollbar';
                el.appendChild(body);
                toolUseContainer.appendChild(el);
                toolUseContainer._thinkingEl = body;
              }
              toolUseContainer._thinkingEl.textContent += data.tool_content;
              scrollDown();
            }
            if (data.tool_status && state.thinkEnabled) {
              // Show inline status for slow operations (prebook, book, cancel)
              if (!hasToolUse) {
                hasToolUse = true;
                bubble.insertBefore(toolUseContainer, contentSpan);
              }
              // Remove previous status if any
              const prev = toolUseContainer.querySelector('.tool-status-msg');
              if (prev) prev.remove();
              const statusEl = document.createElement('div');
              statusEl.className = 'tool-status-msg text-xs text-indigo-400 py-1 animate-pulse';
              statusEl.textContent = data.tool_status;
              toolUseContainer.appendChild(statusEl);
              scrollDown();
            }
            if (data.tool_use) {
              // Update source dir label when project is switched
              if (data.tool_use.name === 'source_project') {
                try {
                  const r = JSON.parse(data.tool_use.result);
                  if (r.switched || r.current) {
                    // The new folder's test command comes with it: ask the server for both.
                    fetch('/api/config').then(x => x.json()).then(c => state.showProject?.(c.sourceDir, c.project)).catch(() => {});
                  }
                } catch {}
              }
              // Clear status and "Working..." indicators when a tool result arrives
              const statusMsg = toolUseContainer.querySelector('.tool-status-msg');
              if (statusMsg) statusMsg.remove();
              if (toolUseContainer._thinkingEl) {
                const thinkDetails = toolUseContainer._thinkingEl.closest('details');
                thinkDetails.open = false;
                thinkDetails.querySelector('summary').innerHTML = THOUGHT_HTML;
                delete toolUseContainer._thinkingEl;
              }
              trackToolUse(data.tool_use.name);
              if (!state.thinkEnabled) {
                // Skip rendering tool use details
              } else {
              if (!hasToolUse) {
                hasToolUse = true;
                bubble.insertBefore(toolUseContainer, contentSpan);
              }
              const detail = document.createElement('details');
              detail.className = 'mb-2 text-zinc-500 text-xs';
              const summary = document.createElement('summary');
              summary.className = 'cursor-pointer select-none text-zinc-500 hover:text-zinc-400';
              let sourcesTag = '';
              if (data.tool_use.name === 'web_search') {
                try {
                  const parsed = JSON.parse(data.tool_use.result);
                  if (parsed.sources) sourcesTag = ` <span class="text-zinc-600">— ${parsed.sources}</span>`;
                } catch {}
              }
              // Parse result to check for _markdown and build summary info
              let parsedResult = null;
              try { parsedResult = JSON.parse(data.tool_use.result); } catch {}

              // Build richer summary line with key metadata
              let metaTag = '';
              if (parsedResult && !parsedResult.error) {
                const counts = [];
                if (parsedResult.totalCount != null) counts.push(`${parsedResult.totalCount} items`);
                else if (parsedResult.totalPositions != null) counts.push(`${parsedResult.totalPositions} positions`);
                else if (parsedResult.totalPairs != null) counts.push(`${parsedResult.totalPairs} pairs`);
                // Source tool metadata
                if (parsedResult.path && parsedResult._diff) {
                  counts.push(parsedResult.path);
                  if (parsedResult.linesRemoved) counts.push(`-${parsedResult.linesRemoved}`);
                  if (parsedResult.linesAdded) counts.push(`+${parsedResult.linesAdded}`);
                  if (parsedResult.deleted) counts.push('deleted');
                  if (parsedResult.created) counts.push('created');
                }
                if (counts.length) metaTag = ` <span class="text-zinc-600">— ${counts.join(', ')}</span>`;
              }
              summary.innerHTML = `<span class="mr-1">🔧</span> Used <strong>${data.tool_use.name}</strong>${sourcesTag}${metaTag}`;

              // Raw JSON goes inside the collapsible
              const body = document.createElement('pre');
              body.className = 'mt-1 whitespace-pre-wrap text-zinc-600 max-h-40 overflow-y-auto slim-scrollbar';
              body.textContent = data.tool_use.result;
              detail.appendChild(summary);
              detail.appendChild(body);

              // Render _diff as color-coded diff block
              if (parsedResult?._diff) {
                // Cite warnings render above the diff so the human approver sees them first
                const citeBlock = renderCiteWarnings(parsedResult._citeWarnings);
                if (citeBlock) detail.appendChild(citeBlock);
                const diffPre = document.createElement('pre');
                diffPre.className = 'mt-1 whitespace-pre-wrap text-xs max-h-60 overflow-y-auto slim-scrollbar';
                diffPre.innerHTML = colorizeDiff(parsedResult._diff);
                detail.appendChild(diffPre);
                body.style.display = 'none'; // hide raw JSON when diff is shown
              }

              // Render _markdown tables inside the collapsible details (user can expand to see)
              if (parsedResult?._markdown) {
                const mdDiv = document.createElement('div');
                mdDiv.className = 'mt-2 text-sm border-t border-zinc-800 pt-2';
                renderFormattedContent(parsedResult._markdown, mdDiv);
                detail.appendChild(mdDiv);
              }

              // Detect image URLs in tool results and render as collapsible thumbnails
              const imageUrls = extractImageUrls(parsedResult);
              if (imageUrls.length > 0) {
                const imgDetail = document.createElement('details');
                imgDetail.className = 'mt-2 border-t border-zinc-800 pt-2';
                const imgSummary = document.createElement('summary');
                imgSummary.className = 'text-xs text-zinc-400 cursor-pointer hover:text-zinc-300 transition-colors select-none';
                imgSummary.textContent = `📷 Photos (${imageUrls.slice(0, 12).length})`;
                imgDetail.appendChild(imgSummary);
                const imgGrid = document.createElement('div');
                imgGrid.className = 'msg-image-grid mt-2';
                for (const url of imageUrls.slice(0, 12)) {
                  const img = document.createElement('img');
                  img.src = url;
                  img.className = 'msg-image-thumb';
                  img.loading = 'lazy';
                  img.alt = '';
                  img.addEventListener('click', () => {
                    const overlay = document.createElement('div');
                    overlay.className = 'image-overlay';
                    const full = document.createElement('img');
                    full.src = url;
                    full.className = 'image-overlay-img';
                    overlay.appendChild(full);
                    overlay.addEventListener('click', () => overlay.remove());
                    document.body.appendChild(overlay);
                  });
                  img.addEventListener('error', () => img.remove());
                  imgGrid.appendChild(img);
                }
                imgDetail.appendChild(imgGrid);
                toolUseContainer.appendChild(imgDetail);
              }

              toolUseContainer.appendChild(detail);

              scrollDown();
            } // end else (thinkEnabled)
            } // end if (data.tool_use)
            if (data.confirm_command) {
              if (!hasToolUse) {
                hasToolUse = true;
                bubble.insertBefore(toolUseContainer, contentSpan);
              }
              const confirmDiv = document.createElement('div');
              confirmDiv.className = 'my-2 p-3 bg-zinc-900 border border-zinc-700 rounded-lg text-xs';
              const cmdText = data.confirm_command.command;
              // An approval the user may edit first (a letter before it is saved to Drafts)
              const editForm = data.confirm_command.edit ? buildConfirmEdit(data.confirm_command.edit) : null;
              const hasDiff = !editForm && (cmdText.includes('\n---') || cmdText.includes('\n@@'));
              const shownText = editForm ? (data.confirm_command.edit.intro || '') : cmdText;
              const cmdHtml = hasDiff ? colorizeDiff(cmdText) : shownText.replace(/&/g, '&amp;').replace(/</g, '&lt;');
              confirmDiv.innerHTML = `
                <div class="text-zinc-400 mb-2">${editForm ? 'Review and edit before it is saved:' : hasDiff ? 'Review changes:' : 'Run command:'}</div>
                <pre class="${hasDiff || editForm ? '' : 'text-amber-400 '}mb-2 whitespace-pre-wrap text-xs">${cmdHtml}</pre>
                <div class="flex gap-2">
                  <button class="cmd-approve px-3 py-1 rounded font-medium" style="color:#4ade80">✓ Approve</button>
                  <button class="cmd-deny px-3 py-1 rounded font-medium" style="color:#f87171">✕ Deny</button>
                </div>`;
              if (editForm) {
                confirmDiv.insertBefore(editForm.el, confirmDiv.querySelector('.flex'));
                confirmDiv.querySelector('.cmd-approve').textContent = '✓ ' + editForm.approveLabel;
                confirmDiv.querySelector('.cmd-deny').textContent = '✕ ' + editForm.denyLabel;
              }
              // At the end of the bubble, below any agent blocks: the tool area sits near the top, and
              // during an agent run everything the user is watching is far below it.
              bubble.appendChild(confirmDiv);
              notePendingApproval(convId, confirmDiv, true);
              scrollDown();

              const approveBtn = confirmDiv.querySelector('.cmd-approve');
              const denyBtn = confirmDiv.querySelector('.cmd-deny');
              let answered = false;
              const respond = async (approved, revise) => {
                if (answered) return;
                answered = true;
                document.removeEventListener('keydown', onEnter);
                notePendingApproval(convId, confirmDiv, false);
                approveBtn.disabled = true;
                denyBtn.disabled = true;
                const values = editForm ? editForm.values() : undefined;
                if (editForm) editForm.lock();
                const done = revise ? 'Asked the assistant: ' + revise.replace(/&/g, '&amp;').replace(/</g, '&lt;')
                  : editForm ? (approved ? (editForm.changed() ? 'Approved with your changes' : 'Approved') : 'Not saved') : (approved ? 'Approved' : 'Denied');
                confirmDiv.querySelector('.flex').innerHTML = `<span class="${revise ? 'text-blue-300' : approved ? 'text-green-400' : 'text-red-400'}">${done}</span>`;
                await fetch(`/api/conversations/${convId}/confirm`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(revise ? { approved: false, values, revise } : editForm && approved ? { approved, values } : { approved }),
                });
              };
              if (editForm) editForm.onRevise = (text) => respond(false, text);
              approveBtn.addEventListener('click', () => respond(true));
              denyBtn.addEventListener('click', () => respond(false));
              const onEnter = (e) => {
                // Enter approves only while this conversation is the one on screen — and never an
                // approval with text to edit: Enter there is a new line in the letter.
                if (e.key === 'Enter' && visible() && !editForm) { e.preventDefault(); respond(true); }
              };
              document.addEventListener('keydown', onEnter);
            }
            if (data.content) {
              // Collapse the "Working..." indicator when final content arrives
              if (toolUseContainer._thinkingEl) {
                const thinkDetails = toolUseContainer._thinkingEl.closest('details');
                thinkDetails.open = false;
                thinkDetails.querySelector('summary').innerHTML = THOUGHT_HTML;
                delete toolUseContainer._thinkingEl;
              }
              if (hasReasoning && reasoningSummary.textContent !== THOUGHT_LABEL) {
                reasoningSummary.textContent = THOUGHT_LABEL;
                addRefineButton(reasoningDetails, () => content, () => accumulatedReasoning);
              }
              accumulated += data.content;
              scheduleRender(accumulated, contentSpan);
              scrollDown();
            }
            if (data.usage) {
              // context_tokens = measured prompt + last completion (what the slot holds); total_tokens is a fallback
              const total = data.usage.context_tokens || data.usage.total_tokens || data.usage.prompt_tokens + data.usage.completion_tokens || 0;
              noteTurnSpeed(convId, data.usage.speed);   // shown when the turn ends (syncStreamUi)
              if (visible()) updateContextBar(total);
            }
            if (data.error) {
              bubble.textContent = `[Error: ${data.error}]`;
              bubble.className = 'max-w-[85%] bg-red-600/10 border border-red-500/30 text-red-400 rounded-xl px-4 py-3 text-sm leading-relaxed';
            }
          } catch { /* skip malformed */ }
        }
      }
    }
  } catch (err) {
    if (err.name !== 'AbortError') {
      bubble.textContent = `[Error: ${err.message}]`;
      bubble.className = 'max-w-[85%] bg-red-600/10 border border-red-500/30 text-red-400 rounded-xl px-4 py-3 text-sm leading-relaxed';
    }
  } finally {
    endTurnStats(convId);
    liveStreams.delete(convId);
    pendingApprovals.delete(convId);
    syncStreamUi();
    renderSidebar(); // drop the "working" dot now; the stored turn may take a moment to settle
    if (visible()) {
      if (accumulated) renderFormattedContent(accumulated, contentSpan, { renderMermaid: true });
      input.focus();
      // Re-render from server data so regen buttons appear on user messages
      await settleConversation(convId);
    }
    // Refresh sidebar to pick up auto-title, slots to clear active state
    refreshSidebar();
    refreshSlots();
  }
}

// ── Task processor ────────────────────────────────────
function parseTaskList(text) {
  const lines = text.split('\n');
  const tasks = [];
  let current = null;
  for (const line of lines) {
    const topMatch = line.match(/^- (.+)/);
    const subMatch = line.match(/^ {2,}- (.+)/);
    if (subMatch && current) {
      current.subtasks.push(subMatch[1].trim());
    } else if (topMatch) {
      current = { text: topMatch[1].trim(), subtasks: [] };
      tasks.push(current);
    }
  }
  // Simplify: tasks with no subtasks → just the text string
  return tasks.map(t => t.subtasks.length > 0 ? t : t.text);
}

// `reattach` (#41): the run already goes on on the server — read GET /stream (its events so far,
// a review or approval still waiting, then live) instead of starting it. As sendMessage().
async function sendTasks(tasks, displayText, { reattach = false, startedAt } = {}) {
  const convId = state.currentConversationId;
  if (!convId || liveStreams.has(convId)) return;

  const firstNode = responseArea.children.length;
  appendMessage('user', displayText);
  const bubble = appendMessage('assistant', '');
  const stream = beginStream(convId, [...responseArea.children].slice(firstNode), startedAt || Date.now());
  const visible = () => state.currentConversationId === convId;
  const scrollDown = () => { if (visible()) responseArea.scrollTop = responseArea.scrollHeight; };

  bubble.textContent = '';
  const taskSections = new Map(); // index → { header, toolContainer, contentSpan }
  let currentSection = null;
  let lastOutputFold = null; // most recently folded step — re-opened at the end, it is the answer


  try {
    const res = reattach ? await fetch(`/api/conversations/${convId}/stream`, { signal: stream.controller.signal }) : await fetch(`/api/conversations/${convId}/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tasks,
        applets: state.appletsEnabled,
        autorun: state.autorunEnabled,
        unattended: state.unattendedEnabled,
        precision: state.precisionEnabled,
        cite: state.citeEnabled,
        retain: state.retainEnabled,
        session: state.sessionColors[convId] || null,
        review: state.reviewEnabled,
      }),
      signal: stream.controller.signal,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    if (res.status === 204) return;   // reattach: the run ended meanwhile — the finally shows it stored
    if (reattach) window.AgentRuns?.redraw?.(convId);

    setTimeout(refreshSlots, 500);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop();

      for (const part of parts) {
        for (const line of part.split('\n')) {
          if (!line.startsWith('data: ')) continue;
          const payload = line.slice(6).trim();
          if (payload === '[DONE]') continue;
          try {
            const data = JSON.parse(payload);

            // ── Task lifecycle events ──
            if (data.task_start) {
              const { index, total, text, subtasks } = data.task_start;
              const section = document.createElement('div');
              section.className = 'task-section mt-3 first:mt-0';
              const header = document.createElement('div');
              header.className = 'text-xs font-medium text-indigo-400 border-b border-zinc-700 pb-1 mb-2';
              header.textContent = `Task ${index + 1}/${total}: ${text}`;
              section.appendChild(header);

              const toolContainer = document.createElement('div');
              toolContainer.className = 'tool-use-container';
              section.appendChild(toolContainer);

              const contentSpan = document.createElement('span');
              // Capped while live — a verbose step scrolls inside its own box instead of
              // shoving the rest of the transcript off screen.
              contentSpan.className = 'block max-h-60 overflow-y-auto slim-scrollbar';
              section.appendChild(contentSpan);

              bubble.appendChild(section);
              currentSection = { section, header, toolContainer, contentSpan, accumulated: '', accumulatedReasoning: '', hasReasoning: false, reasoningDetails: null, reasoningBody: null };
              taskSections.set(index, currentSection);
              scrollDown();
            }

            if (data.subtask_start && currentSection) {
              const { subtaskIndex, total, text } = data.subtask_start;
              const subHeader = document.createElement('div');
              subHeader.className = 'text-xs text-zinc-400 ml-3 mt-2 mb-1';
              subHeader.textContent = `  Subtask ${subtaskIndex + 1}/${total}: ${text}`;
              // Append, don't splice. Inserting before the previous contentSpan stacked each
              // new subtask above the last, so headers clustered and outputs came out reversed.
              // Appending keeps the run chronological: the active subtask is always at the bottom.
              currentSection.section.appendChild(subHeader);
              // Reset per-subtask accumulators
              currentSection.accumulated = '';
              currentSection.accumulatedReasoning = '';
              // Create fresh content span for this subtask
              const newContentSpan = document.createElement('span');
              newContentSpan.className = 'ml-3 block max-h-60 overflow-y-auto slim-scrollbar';
              currentSection.section.appendChild(newContentSpan);
              currentSection.contentSpan = newContentSpan;
              scrollDown();
            }

            if (data.subtask_complete) {
              // Finalize subtask content rendering, then fold it away
              if (currentSection && currentSection.accumulated && currentSection.contentSpan.tagName !== 'DETAILS') {
                renderFormattedContent(currentSection.accumulated, currentSection.contentSpan);
                const fold = foldStepOutput(currentSection.section, currentSection.contentSpan);
                if (fold) {
                  lastOutputFold = fold;
                  // The span now lives inside the <details>; subtask_start inserts the next
                  // subtask relative to this node, so it must stay a child of section.
                  currentSection.contentSpan = fold;
                }
              }
            }

            if (data.task_complete) {
              // Finalize task content rendering, then fold it away.
              // For a task with subtasks this fires right after the last subtask_complete, when
              // contentSpan is already that subtask's <details> — rendering into it would wipe
              // the fold, and its content is already final. Skip.
              if (currentSection && currentSection.accumulated && currentSection.contentSpan.tagName !== 'DETAILS') {
                renderFormattedContent(currentSection.accumulated, currentSection.contentSpan);
                const fold = foldStepOutput(currentSection.section, currentSection.contentSpan);
                if (fold) {
                  lastOutputFold = fold;
                  currentSection.contentSpan = fold;
                }
              }
              if (currentSection?.hasReasoning && currentSection.reasoningDetails) {
                currentSection.reasoningDetails.querySelector('summary').textContent = THOUGHT_LABEL;
              }
              currentSection = null;
            }

            if (data.task_review) {
              // Pause for user review — show Continue/Retry buttons + comment input
              const reviewDiv = document.createElement('div');
              reviewDiv.className = 'my-2 ml-1';
              const commentInput = document.createElement('input');
              commentInput.type = 'text';
              commentInput.placeholder = 'Add guidance for next step...';
              Object.assign(commentInput.style, {
                width: '100%', marginBottom: '6px', padding: '5px 10px',
                fontSize: '12px', background: '#27272a', color: '#e4e4e7',
                border: '1px solid #3f3f46', borderRadius: '6px', outline: 'none',
              });
              commentInput.addEventListener('focus', () => { commentInput.style.borderColor = '#6366f1'; });
              commentInput.addEventListener('blur', () => { commentInput.style.borderColor = '#3f3f46'; });
              const btnRow = document.createElement('div');
              btnRow.className = 'flex gap-2';
              const continueBtn = document.createElement('button');
              continueBtn.className = 'px-3 py-1 bg-green-600/20 text-green-400 border border-green-500/30 rounded text-xs hover:bg-green-600/30';
              continueBtn.textContent = 'Continue';
              const retryBtn = document.createElement('button');
              retryBtn.className = 'px-3 py-1 bg-amber-600/20 text-amber-400 border border-amber-500/30 rounded text-xs hover:bg-amber-600/30';
              retryBtn.textContent = 'Retry';
              btnRow.appendChild(continueBtn);
              btnRow.appendChild(retryBtn);
              reviewDiv.appendChild(commentInput);
              reviewDiv.appendChild(btnRow);
              bubble.appendChild(reviewDiv);
              scrollDown();
              commentInput.focus();
              const respond = async (action) => {
                const comment = commentInput.value.trim();
                reviewDiv.remove();
                await fetch(`/api/conversations/${convId}/task-review`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ action, comment: action === 'continue' ? comment : '' }),
                });
              };
              continueBtn.addEventListener('click', () => respond('continue'));
              retryBtn.addEventListener('click', () => respond('retry'));
              commentInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') { e.preventDefault(); respond('continue'); }
              });
            }

            if (data.context_truncated) {
              const note = contextTruncatedNote(data.context_truncated);
              if (currentSection) {
                currentSection.section.appendChild(note);
              } else {
                bubble.appendChild(note);
              }
              scrollDown();
            }

            if (data.task_error) {
              const errDiv = document.createElement('div');
              errDiv.className = 'text-red-400 text-sm mt-2';
              errDiv.textContent = `Error: ${data.task_error.error}`;
              if (currentSection) {
                currentSection.section.appendChild(errDiv);
              } else {
                bubble.appendChild(errDiv);
              }
            }

            // ── Standard streaming events (routed to current section) ──
            if (data.reasoning && currentSection && state.thinkEnabled) {
              if (!currentSection.hasReasoning) {
                currentSection.hasReasoning = true;
                const details = document.createElement('details');
                details.className = 'mb-2 text-zinc-500 text-xs';
                details.open = true;
                const summary = document.createElement('summary');
                summary.className = 'cursor-pointer select-none text-zinc-500 hover:text-zinc-400';
                summary.textContent = 'Thinking…';
                const body = document.createElement('pre');
                body.className = 'mt-1 whitespace-pre-wrap text-zinc-600 max-h-60 overflow-y-auto slim-scrollbar';
                details.appendChild(summary);
                details.appendChild(body);
                currentSection.section.insertBefore(details, currentSection.toolContainer);
                currentSection.reasoningDetails = details;
                currentSection.reasoningBody = body;
              }
              currentSection.accumulatedReasoning += data.reasoning;
              currentSection.reasoningBody.textContent = currentSection.accumulatedReasoning;
              scrollDown();
            }

            if (data.tool_content && currentSection && state.thinkEnabled) {
              if (!currentSection.toolContainer._thinkingEl) {
                const el = document.createElement('details');
                el.className = 'mb-2 text-zinc-500 text-xs';
                el.open = true;
                el.innerHTML = WORKING_HTML;
                const body = document.createElement('pre');
                body.className = 'mt-1 whitespace-pre-wrap text-zinc-600 max-h-40 overflow-y-auto slim-scrollbar';
                el.appendChild(body);
                currentSection.toolContainer.appendChild(el);
                currentSection.toolContainer._thinkingEl = body;
              }
              currentSection.toolContainer._thinkingEl.textContent += data.tool_content;
              scrollDown();
            }

            if (data.tool_status && currentSection && state.thinkEnabled) {
              const prev = currentSection.toolContainer.querySelector('.tool-status-msg');
              if (prev) prev.remove();
              const statusEl = document.createElement('div');
              statusEl.className = 'tool-status-msg text-xs text-indigo-400 py-1 animate-pulse';
              statusEl.textContent = data.tool_status;
              currentSection.toolContainer.appendChild(statusEl);
              scrollDown();
            }

            if (data.tool_use && currentSection) {
              // Clean up thinking element
              if (currentSection.toolContainer._thinkingEl) {
                const thinkDetails = currentSection.toolContainer._thinkingEl.closest('details');
                thinkDetails.open = false;
                thinkDetails.querySelector('summary').innerHTML = THOUGHT_HTML;
                delete currentSection.toolContainer._thinkingEl;
              }
              // Remove status messages
              currentSection.toolContainer.querySelectorAll('.tool-status-msg').forEach(el => el.remove());

              if (state.thinkEnabled) {
                const detail = document.createElement('details');
                detail.className = 'mb-1 text-zinc-500 text-xs';
                const summary = document.createElement('summary');
                summary.className = 'cursor-pointer select-none text-zinc-500 hover:text-zinc-400';
                summary.textContent = `Used ${data.tool_use.name}`;
                detail.appendChild(summary);
                const pre = document.createElement('pre');
                pre.className = 'mt-1 whitespace-pre-wrap text-zinc-600 max-h-40 overflow-y-auto slim-scrollbar';
                let citeBlock = null;
                try {
                  const parsed = JSON.parse(data.tool_use.result);
                  if (parsed._diff) {
                    pre.innerHTML = colorizeDiff(parsed._diff);
                    citeBlock = renderCiteWarnings(parsed._citeWarnings);
                  } else if (parsed._markdown) {
                    pre.textContent = parsed._markdown.slice(0, 2000);
                  } else {
                    pre.textContent = JSON.stringify(parsed, null, 2).slice(0, 2000);
                  }
                } catch {
                  pre.textContent = String(data.tool_use.result).slice(0, 2000);
                }
                if (citeBlock) detail.appendChild(citeBlock);
                detail.appendChild(pre);
                currentSection.toolContainer.appendChild(detail);
              }
              scrollDown();
            }

            if (data.confirm_command && currentSection) {
              const confirmDiv = document.createElement('div');
              confirmDiv.className = 'my-2 p-2 bg-zinc-800 border border-amber-500/30 rounded-lg text-sm';
              const editForm = data.confirm_command.edit ? buildConfirmEdit(data.confirm_command.edit) : null;
              const head = document.createElement('div');
              head.className = 'text-amber-400 text-xs mb-1';
              head.textContent = editForm ? 'Review and edit before it is saved:' : 'Confirm command:';
              const shown = document.createElement('pre');
              shown.className = 'text-zinc-300 text-xs whitespace-pre-wrap mb-2';
              shown.textContent = editForm ? (data.confirm_command.edit.intro || '') : data.confirm_command.command;
              confirmDiv.appendChild(head);
              confirmDiv.appendChild(shown);
              if (editForm) confirmDiv.appendChild(editForm.el);
              const btnRow = document.createElement('div');
              btnRow.className = 'flex gap-2';
              const approveBtn = document.createElement('button');
              approveBtn.className = 'px-3 py-1 bg-green-600/20 text-green-400 border border-green-500/30 rounded text-xs hover:bg-green-600/30';
              approveBtn.textContent = editForm ? editForm.approveLabel : 'Approve';
              const denyBtn = document.createElement('button');
              denyBtn.className = 'px-3 py-1 bg-red-600/20 text-red-400 border border-red-500/30 rounded text-xs hover:bg-red-600/30';
              denyBtn.textContent = editForm ? editForm.denyLabel : 'Deny';
              btnRow.appendChild(approveBtn);
              btnRow.appendChild(denyBtn);
              confirmDiv.appendChild(btnRow);
              currentSection.section.insertBefore(confirmDiv, currentSection.contentSpan);
              notePendingApproval(convId, confirmDiv, true);
              const respond = async (approved, revise) => {
                notePendingApproval(convId, confirmDiv, false);
                await fetch(`/api/conversations/${convId}/confirm`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(revise ? { approved: false, values: editForm.values(), revise } : editForm && approved ? { approved, values: editForm.values() } : { approved }),
                });
                confirmDiv.remove();
              };
              if (editForm) editForm.onRevise = (text) => respond(false, text);
              approveBtn.addEventListener('click', () => respond(true));
              denyBtn.addEventListener('click', () => respond(false));
            }

            if (data.content && currentSection) {
              // Clean up thinking element on first content
              if (currentSection.toolContainer._thinkingEl) {
                const thinkDetails = currentSection.toolContainer._thinkingEl.closest('details');
                thinkDetails.open = false;
                thinkDetails.querySelector('summary').innerHTML = THOUGHT_HTML;
                delete currentSection.toolContainer._thinkingEl;
              }
              // If the previous step already folded, contentSpan points at its <details>.
              // Never render into that — it would destroy the summary. Start a fresh span.
              if (currentSection.contentSpan.tagName === 'DETAILS') {
                const span = document.createElement('span');
                span.className = 'block max-h-60 overflow-y-auto slim-scrollbar';
                currentSection.section.insertBefore(span, currentSection.contentSpan.nextSibling);
                currentSection.contentSpan = span;
              }
              currentSection.accumulated += data.content;
              scheduleRender(currentSection.accumulated, currentSection.contentSpan);
              scrollDown();
            }

            if (data.usage) {
              const total = data.usage.context_tokens || data.usage.total_tokens || (data.usage.prompt_tokens + data.usage.completion_tokens) || 0;
              noteTurnSpeed(convId, data.usage.speed);   // shown when the turn ends (syncStreamUi)
              if (visible()) updateContextBar(total);
            }

            if (data.error) {
              const errDiv = document.createElement('div');
              errDiv.className = 'text-red-400 text-sm mt-2';
              errDiv.textContent = `Error: ${data.error}`;
              bubble.appendChild(errDiv);
            }

          } catch { /* skip malformed */ }
        }
      }
    }
  } catch (err) {
    if (err.name !== 'AbortError') {
      bubble.textContent = `[Error: ${err.message}]`;
      bubble.className = 'max-w-[85%] bg-red-600/10 border border-red-500/30 text-red-400 rounded-xl px-4 py-3 text-sm leading-relaxed';
    }
  } finally {
    // Final render pass for any remaining section
    for (const [, sec] of taskSections) {
      // Skip folded steps — contentSpan points at the <details>, already rendered
      if (sec.accumulated && sec.contentSpan.tagName !== 'DETAILS') {
        renderFormattedContent(sec.accumulated, sec.contentSpan, { renderMermaid: true });
      }
    }
    // The last step's output is the actual answer — leave it open
    if (lastOutputFold) lastOutputFold.open = true;
    endTurnStats(convId);
    liveStreams.delete(convId);
    pendingApprovals.delete(convId);
    syncStreamUi();
    renderSidebar(); // drop the "working" dot now; the stored turn may take a moment to settle
    if (visible()) {
      input.focus();
      await settleConversation(convId);
    }
    refreshSidebar();
    refreshSlots();
  }
}

// ── Context bar ───────────────────────────────────────
function updateContextBar(tokens) {
  state.lastTokenCount = tokens;
  const pct = Math.min(100, (tokens / state.maxContext) * 100);
  contextBar.style.width = pct + '%';

  // Format token count
  const fmt = tokens >= 1000 ? (tokens / 1000).toFixed(1) + 'K' : String(tokens);
  const max = (state.maxContext / 1000).toFixed(0) + 'K';
  contextLabel.textContent = `${fmt} / ${max}`;

  // Color shift
  contextBar.classList.remove('bg-indigo-500', 'bg-amber-500', 'bg-red-500');
  if (pct > 90) contextBar.classList.add('bg-red-500');
  else if (pct > 75) contextBar.classList.add('bg-amber-500');
  else contextBar.classList.add('bg-indigo-500');
}

// ── Health polling ────────────────────────────────────
let llmBackends = [];

async function pollLLM() {
  try {
    const res = await fetch('/api/health/llm');
    const { ok, backend, backends } = await res.json();
    state.healthy = ok;
    llmDot.className = `inline-block w-2 h-2 rounded-full ${ok ? 'bg-green-500 pulse-dot' : 'bg-red-500'}`;
    llmLabel.textContent = backend || 'LLM';
    llmToggle.className = `flex items-center gap-1 transition-colors ${ok ? 'text-green-500 hover:text-green-400' : 'text-red-400 hover:text-red-300'}`;
    if (backends) llmBackends = backends;
  } catch {
    state.healthy = false;
    llmDot.className = 'inline-block w-2 h-2 rounded-full bg-red-500';
    llmLabel.textContent = 'LLM';
    llmToggle.className = 'flex items-center gap-1 transition-colors text-red-400 hover:text-red-300';
  }
}

function renderLLMDropdown() {
  llmDropdown.innerHTML = '';
  for (const b of llmBackends) {
    const item = document.createElement('button');
    if (!b.configured) {
      // In Models but not usable yet (no API key): opens the Models panel on it.
      item.className = 'w-full text-left px-3 py-1.5 text-xs transition-colors text-zinc-500 hover:bg-zinc-700';
      item.textContent = `${b.label} — set up…`;
      item.addEventListener('click', () => { llmDropdown.classList.add('hidden'); window.ModelsPanel?.open(b.id); });
      llmDropdown.appendChild(item);
      continue;
    }
    item.className = `w-full text-left px-3 py-1.5 text-xs transition-colors ${
      b.active
        ? 'text-indigo-400 bg-indigo-500/10'
        : 'text-zinc-300 hover:bg-zinc-700'
    }`;
    item.textContent = b.label + (b.active ? ' \u2713' : '');
    if (!b.active) {
      item.addEventListener('click', () => switchLLMBackend(b.id));
    }
    llmDropdown.appendChild(item);
  }
  if (window.ModelsPanel) {
    const manage = document.createElement('button');
    manage.className = 'w-full text-left px-3 py-1.5 text-xs transition-colors text-zinc-400 hover:bg-zinc-700 border-t border-zinc-700 mt-1';
    manage.textContent = 'Models…';
    manage.addEventListener('click', () => { llmDropdown.classList.add('hidden'); window.ModelsPanel.open(); });
    llmDropdown.appendChild(manage);
  }
}

async function switchLLMBackend(backendId) {
  llmDropdown.classList.add('hidden');
  llmDot.className = 'inline-block w-2 h-2 rounded-full bg-zinc-600 animate-pulse';
  llmLabel.textContent = 'Switching\u2026';
  llmToggle.className = 'flex items-center gap-1 transition-colors text-zinc-500';
  try {
    await fetch('/api/health/llm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ backend: backendId }),
    });
  } catch { /* pollLLM will pick up the state */ }
  await pollLLM();
}

llmToggle.addEventListener('click', (e) => {
  e.stopPropagation();
  const isOpen = !llmDropdown.classList.contains('hidden');
  llmDropdown.classList.toggle('hidden');
  if (!isOpen) renderLLMDropdown();
});

llmDropdown.addEventListener('click', (e) => e.stopPropagation());

// ── Internet check ────────────────────────────────────
async function pollInternet() {
  try {
    const res = await fetch('/api/health/internet');
    const { ok } = await res.json();
    inetDot.className = `inline-block w-2 h-2 rounded-full ${ok ? 'bg-green-500 pulse-dot' : 'bg-red-500'}`;
    inetLabel.textContent = ok ? 'Internet' : 'Offline';
    inetLabel.className = ok ? 'text-green-500' : 'text-red-400';
  } catch {
    inetDot.className = 'inline-block w-2 h-2 rounded-full bg-red-500';
    inetLabel.textContent = 'Offline';
    inetLabel.className = 'text-red-400';
  }
}

document.addEventListener('click', () => {
  toolUsageDropdown.classList.add('hidden');
  llmDropdown.classList.add('hidden');
  // Close all dynamic plugin panels
  Object.values(pluginElements).forEach(el => { if (el.panel) el.panel.classList.add('hidden'); });
});

// ── Tool usage tracking ─────────────────────────────
const toolUsageCounts = {};

function trackToolUse(name) {
  toolUsageCounts[name] = (toolUsageCounts[name] || 0) + 1;
  const total = Object.values(toolUsageCounts).reduce((a, b) => a + b, 0);
  toolUsageCount.textContent = total;
  toolUsageToggle.classList.remove('hidden');
}

function renderToolUsageDropdown() {
  toolUsageDropdown.innerHTML = '';
  const entries = Object.entries(toolUsageCounts).sort((a, b) => b[1] - a[1]);
  if (!entries.length) {
    // The icon is always shown (count 0), so the empty list needs a line of its own
    const item = document.createElement('div');
    item.className = 'px-3 py-1.5 text-xs text-zinc-500';
    item.textContent = 'No tools used yet';
    toolUsageDropdown.appendChild(item);
  }
  for (const [name, count] of entries) {
    const item = document.createElement('div');
    item.className = 'px-3 py-1.5 text-xs flex justify-between gap-4';
    item.innerHTML = `<span class="text-zinc-400">${name}</span><span class="text-zinc-500">${count}</span>`;
    toolUsageDropdown.appendChild(item);
  }
}

toolUsageToggle.addEventListener('click', (e) => {
  e.stopPropagation();
  const isOpen = !toolUsageDropdown.classList.contains('hidden');
  toolUsageDropdown.classList.toggle('hidden');
  if (!isOpen) renderToolUsageDropdown();
});

toolUsageDropdown.addEventListener('click', (e) => e.stopPropagation());

// ── Plugin status system (dynamic dots + generic auth) ──
const pluginElements = {};  // group → { wrapper, dot, toggle, panel, panelContent }
const pluginIntervals = []; // interval IDs for cleanup

function updatePluginDot(group, state) {
  const el = pluginElements[group];
  if (!el) return;
  const colors = {
    ok:     { dot: 'bg-green-500 pulse-dot', text: 'text-green-500' },
    unauth: { dot: 'bg-amber-500',           text: 'text-amber-500 hover:text-amber-400 transition-colors' },
    error:  { dot: 'bg-red-500',             text: 'text-red-400' },
    unconfigured: { dot: 'bg-zinc-600',      text: 'text-zinc-500 hover:text-zinc-300 transition-colors' },
  };
  const c = colors[state] || colors.error;
  el.dot.className = `inline-block w-2 h-2 rounded-full ${c.dot}`;
  el.toggle.className = c.text;
  el.toggle.textContent = el.label;
}

function renderPluginAuthPanel(group, panelContent, state, help) {
  if (state === 'unconfigured') {
    panelContent.innerHTML = '<div class="text-xs text-zinc-400"></div>';
    panelContent.firstChild.textContent = help || 'Not configured.';
    return;
  }
  if (state === 'ok') {
    panelContent.innerHTML = `
      <div class="text-xs text-green-400 mb-1">Connected</div>
      <button class="plugin-disconnect-btn w-full bg-zinc-700 hover:bg-zinc-600 text-zinc-300 text-xs font-medium px-3 py-1.5 rounded transition-colors">
        Disconnect &amp; Reconnect
      </button>`;
    panelContent.querySelector('.plugin-disconnect-btn').addEventListener('click', async () => {
      await fetch(`/api/plugins/${group}/auth/disconnect`, { method: 'POST' });
      await pollPluginStatuses();
    });
    return;
  }
  panelContent.innerHTML = `
    <div class="plugin-auth-step1">
      <div class="text-xs text-zinc-400 mb-2">Connect your account (read-only)</div>
      <button class="plugin-auth-btn w-full bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium px-3 py-1.5 rounded transition-colors">
        Open Authorization
      </button>
    </div>
    <div class="plugin-auth-step2 hidden mt-2">
      <div class="text-xs text-zinc-400 mb-2">Paste the verifier code:</div>
      <div class="flex gap-2">
        <input class="plugin-auth-input flex-1 bg-zinc-900 text-zinc-100 text-xs px-2 py-1.5 rounded border border-zinc-600 outline-none focus:border-zinc-400" type="text" placeholder="Verifier code">
        <button class="plugin-auth-submit bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium px-3 py-1.5 rounded transition-colors">
          Connect
        </button>
      </div>
      <div class="plugin-auth-error text-red-400 text-xs mt-1 hidden"></div>
    </div>`;

  panelContent.querySelector('.plugin-auth-btn').addEventListener('click', async () => {
    const btn = panelContent.querySelector('.plugin-auth-btn');
    btn.textContent = 'Opening…';
    btn.disabled = true;
    try {
      const res = await fetch(`/api/plugins/${group}/auth/start`, { method: 'POST' });
      const data = await res.json();
      if (data.error) throw new Error(data.error);
      if (data.url) window.open(data.url, '_blank');
      panelContent.querySelector('.plugin-auth-step2').classList.remove('hidden');
      btn.textContent = data.url ? 'Opened — paste code below' : (data.message || 'Enter code below');
    } catch (err) {
      btn.textContent = 'Failed — try again';
      btn.disabled = false;
    }
  });

  panelContent.querySelector('.plugin-auth-submit').addEventListener('click', async () => {
    const input = panelContent.querySelector('.plugin-auth-input').value.trim();
    const errEl = panelContent.querySelector('.plugin-auth-error');
    if (!input) return;
    errEl.classList.add('hidden');
    try {
      const res = await fetch(`/api/plugins/${group}/auth/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input }),
      });
      const data = await res.json();
      if (data.error) throw new Error(data.error);
      const el = pluginElements[group];
      if (el?.panel) el.panel.classList.add('hidden');
      await pollPluginStatuses();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });
}

function createPluginStatusElement(plugin) {
  const wrapper = document.createElement('div');
  wrapper.className = 'relative flex items-center gap-2';

  const dot = document.createElement('span');
  dot.className = 'inline-block w-2 h-2 rounded-full bg-zinc-600';

  const toggle = document.createElement('button');
  toggle.className = 'text-zinc-500 hover:text-zinc-300 transition-colors';
  toggle.textContent = plugin.label;

  wrapper.appendChild(dot);
  wrapper.appendChild(toggle);

  let panel = null, panelContent = null;
  if (plugin.hasAuth) {
    panel = document.createElement('div');
    panel.className = 'hidden absolute top-full left-0 mt-1 bg-zinc-800 border border-zinc-700 rounded-lg shadow-lg p-3 z-50 min-w-[260px]';
    panelContent = document.createElement('div');
    panel.appendChild(panelContent);
    wrapper.appendChild(panel);
    panel.addEventListener('click', (e) => e.stopPropagation());

    toggle.addEventListener('click', async (e) => {
      e.stopPropagation();
      const isOpen = !panel.classList.contains('hidden');
      // close all other plugin panels
      Object.values(pluginElements).forEach(el => { if (el.panel) el.panel.classList.add('hidden'); });
      if (!isOpen) {
        panel.classList.remove('hidden');
        const statuses = await (await fetch('/api/plugins/status')).json();
        const s = statuses.find(p => p.group === plugin.group);
        renderPluginAuthPanel(plugin.group, panelContent, s?.state, s?.help);
      }
    });
  }

  pluginElements[plugin.group] = {
    wrapper, dot, toggle, panel, panelContent,
    label: plugin.label, hasAuth: plugin.hasAuth,
  };

  return wrapper;
}

async function pollPluginStatuses() {
  try {
    const statuses = await (await fetch('/api/plugins/status')).json();
    // Handle managed: true plugins
    for (const plugin of statuses) {
      if (!plugin.managed) continue;
      if (plugin.state === null) {
        // hidden — remove element if it exists
        if (pluginElements[plugin.group]) {
          pluginElements[plugin.group].wrapper.remove();
          delete pluginElements[plugin.group];
        }
        continue;
      }
      // create element if first time
      if (!pluginElements[plugin.group]) {
        const el = createPluginStatusElement(plugin);
        pluginStatusContainer.appendChild(el);
      }
      updatePluginDot(plugin.group, plugin.state);
    }
    // Remove elements for plugins no longer in response
    const activeGroups = new Set(statuses.filter(p => p.managed && p.state !== null).map(p => p.group));
    for (const group of Object.keys(pluginElements)) {
      if (!activeGroups.has(group)) {
        pluginElements[group].wrapper.remove();
        delete pluginElements[group];
      }
    }
  } catch {}
}

async function initPluginStatuses() {
  await pollPluginStatuses();
  // Set up per-plugin polling based on intervals
  try {
    const statuses = await (await fetch('/api/plugins/status')).json();
    const intervals = new Set();
    for (const p of statuses) {
      if (p.managed && p.interval > 0) intervals.add(p.interval);
    }
    for (const ms of intervals) {
      pluginIntervals.push(setInterval(pollPluginStatuses, ms));
    }
  } catch {}
}

// ── Slot panel ────────────────────────────────────────
let slotPanelOpen = false;

async function refreshSlots() {
  try {
    const slotsData = await api.fetchSlots();
    if (slotsData.length === 0) {
      slotsToggle.classList.add('hidden');
      return;
    }
    slotsToggle.classList.remove('hidden');
    const active = slotsData.filter(s => s.is_processing);
    if (active.length === 0) {
      slotsSummary.textContent = 'all idle';
    } else {
      const ids = active.map(s => `#${s.id}`).join(', ');
      slotsSummary.textContent = `${ids} active`;
    }

    // Update max context from actual slot data
    const maxCtx = slotsData[0]?.n_ctx;
    if (maxCtx && maxCtx !== state.maxContext) {
      state.maxContext = maxCtx;
      updateContextBar(state.lastTokenCount || 0);
    }

    if (slotPanelOpen) renderSlotCards(slotsData);
  } catch {
    slotsToggle.classList.add('hidden');
  }
}

function renderSlotCards(slotsData) {
  slotCards.innerHTML = '';
  for (const slot of slotsData) {
    const card = document.createElement('div');
    card.className = 'bg-zinc-800 border border-zinc-700 rounded-lg p-3 text-xs min-w-[160px]';

    const stateLabel = !slot.is_processing ? 'Idle' : 'Processing';
    const stateColor = !slot.is_processing ? 'text-green-400' : 'text-amber-400';

    let cacheHtml = '';
    if (slot.n_ctx) {
      // Tokens the slot holds. Older llama-server builds sent n_past; current ones send
      // n_prompt_tokens (+ n_prompt_tokens_cache) and the tokens generated so far in next_token.
      // Reading n_past alone left the bar at 0 on every current build.
      const generated = (Array.isArray(slot.next_token) ? slot.next_token[0] : slot.next_token)?.n_decoded || 0;
      const used = slot.n_past ?? ((slot.n_prompt_tokens || 0) + generated);
      const reused = slot.n_prompt_tokens_cache;
      const pct = Math.min(100, (used / slot.n_ctx) * 100);
      const tip = reused != null ? ` title="${reused} of the last prompt's ${slot.n_prompt_tokens || 0} tokens came from the cache"` : '';
      cacheHtml = `
        <div class="mt-2"${tip}>
          <div class="flex justify-between text-zinc-500 mb-1">
            <span>Cache</span><span>${used}/${slot.n_ctx}</span>
          </div>
          <div class="w-full h-1.5 bg-zinc-700 rounded-full overflow-hidden">
            <div class="h-full bg-indigo-500 rounded-full" style="width:${pct}%"></div>
          </div>
        </div>`;
    }

    const convName = slot.conversationId
      ? (state.conversations.find(c => c.id === slot.conversationId)?.title || 'Unknown')
      : 'None';

    card.innerHTML = `
      <div class="flex items-center justify-between mb-1">
        <span class="font-medium text-zinc-300">Slot ${slot.id}</span>
        <span class="${stateColor}">${stateLabel}</span>
      </div>
      <div class="text-zinc-500">Conv: <span class="text-zinc-400">${convName}</span></div>
      ${cacheHtml}
      <div class="mt-2 flex gap-1">
        ${slot.conversationId
          ? `<button data-action="unpin" data-conv="${slot.conversationId}" class="text-zinc-500 hover:text-zinc-300 transition-colors">Unpin</button>`
          : state.currentConversationId
            ? `<button data-action="pin" data-slot="${slot.id}" class="text-zinc-500 hover:text-zinc-300 transition-colors">Pin current</button>`
            : ''
        }
      </div>`;

    slotCards.appendChild(card);
  }

  // Attach pin/unpin handlers
  slotCards.querySelectorAll('[data-action="pin"]').forEach(btn => {
    btn.addEventListener('click', async () => {
      await api.pinSlot(state.currentConversationId, parseInt(btn.dataset.slot));
      refreshSlots();
    });
  });
  slotCards.querySelectorAll('[data-action="unpin"]').forEach(btn => {
    btn.addEventListener('click', async () => {
      await api.unpinSlot(btn.dataset.conv);
      refreshSlots();
    });
  });
}

slotsToggle.addEventListener('click', () => {
  slotPanelOpen = !slotPanelOpen;
  slotPanel.classList.toggle('hidden', !slotPanelOpen);
  if (slotPanelOpen) refreshSlots();
});

// ── Session color helpers ─────────────────────────────
// A conversation's color: this browser's copy, else the one the server keeps (conv.session), which
// is then remembered here. Without it the input stays locked, e.g. in a browser whose localStorage
// never saw the conversation created (another browser, cleared storage).
function sessionColorOf(id) {
  if (state.sessionColors[id]) return state.sessionColors[id];
  const server = state.conversations.find(c => c.id === id)?.session;
  if (!server) return null;
  state.sessionColors[id] = server;
  localStorage.setItem('sessionColors', JSON.stringify(state.sessionColors));
  return server;
}

function applySessionColor(type) {
  state.sessionType = type;
  // Persist color for current conversation
  if (state.currentConversationId && type) {
    state.sessionColors[state.currentConversationId] = type;
    localStorage.setItem('sessionColors', JSON.stringify(state.sessionColors));
    // A new chat is not pinned: don't let it vanish behind "pinned only"
    const current = state.conversations.find(c => c.id === state.currentConversationId);
    if (state.sidebarPin === 'pinned' && !current?.pinned) { state.sidebarPin = 'all'; localStorage.setItem('sidebarPin', 'all'); }
    // Don't let a new chat vanish behind an unrelated color filter
    if (state.sidebarFilter !== 'all' && state.sidebarFilter !== type) {
      state.sidebarFilter = type;
      localStorage.setItem('sidebarFilter', type);
    }
  }
  const color = type ? getComputedStyle(document.documentElement).getPropertyValue(`--btn-${type}`).trim() : '';
  input.style.borderColor = color || '';
  updateInputLock();
  renderSidebar();
}

function persistActiveConversation() {
  if (state.currentConversationId) {
    localStorage.setItem('activeConversationId', state.currentConversationId);
  } else {
    localStorage.removeItem('activeConversationId');
  }
}

function updateInputLock() {
  const locked = !state.currentConversationId || !state.sessionType;
  input.disabled = locked;
  input.placeholder = locked ? 'Select or create a session to start…' : 'Type your message…';
  syncStreamUi();
  // syncStreamUi() also puts this conversation's own last time and speed next to the Context bar
}

// ── Event handlers ────────────────────────────────────
newChatButtons.forEach(btn => {
  btn.addEventListener('click', async () => {
    const sessionType = btn.dataset.session;
    const conv = await api.createConversation();
    state.currentConversationId = conv.id;
    persistActiveConversation();
    applySessionColor(sessionType);
    await refreshSidebar();
    renderMessages([]);
    updateContextBar(0);

    // Auto-load and submit saved session prompt for this color
    try {
      const sessions = await (await fetch('/api/sessions')).json();
      const match = sessions.find(s => s.color === sessionType);
      if (match) {
        const vars = extractPromptVariables(match.text);
        // Disable Think for session init prompt
        const wasThinkEnabled = state.thinkEnabled;
        state.thinkEnabled = false;
        thinkToggle.checked = false;
        if (vars.length > 0) {
          showPromptVarsModal(match.text, vars);
          const modal = document.getElementById('prompt-vars-modal');
          modal._restoreThink = wasThinkEnabled;
        } else {
          const text = expandPromptMacros(match.text);
          await sendMessage(text, null, { sessionInit: true });
          state.thinkEnabled = wasThinkEnabled;
          thinkToggle.checked = wasThinkEnabled;
          return;
        }
      }
    } catch {}

    input.focus();
  });
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  // Must have an active session to send
  if (!requireSession()) return;
  if (liveStreams.has(state.currentConversationId)) return; // this conversation is still answering
  const content = input.value.trim();
  const images = state.pendingImages.length > 0 ? [...state.pendingImages] : null;
  if (!content && !images) return;
  input.value = '';
  input.style.height = 'auto';
  clearPendingImages();
  // List mode: parse bullets into structured tasks and run task processor
  if (state.listMode) {
    const tasks = parseTaskList(content);
    if (tasks.length > 0) {
      toggleListMode(false);
      await sendTasks(tasks, content);
      return;
    }
  }
  await sendMessage(content, images);
});

// Auto-resize textarea + list mode auto-detection
input.addEventListener('input', () => {
  autosizeInput();
  if (state.listMode) {
    // Exit list mode if textarea no longer has any bullets
    if (!input.value.includes('- ')) toggleListMode(false);
  } else {
    // Auto-activate list mode if content looks like a bullet list (e.g. pasted)
    const lines = input.value.trimStart().split('\n');
    if (lines.length >= 2 && lines[0].startsWith('- ') && lines.filter(l => l.match(/^( {2,})?- /)).length === lines.filter(l => l.trim()).length) {
      toggleListMode(true);
    }
  }
});

// Ctrl+Enter / Cmd+Enter to submit
input.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    form.requestSubmit();
    return;
  }

  // ── List mode keyboard handling ──
  if (state.listMode) {
    const pos = input.selectionStart;
    const val = input.value;
    const beforeCursor = val.slice(0, pos);
    const lastNewline = beforeCursor.lastIndexOf('\n');
    const lineStart = lastNewline + 1;
    const linePrefix = val.slice(lineStart, pos);
    // Detect current indent: count leading spaces before "- "
    const indentMatch = val.slice(lineStart).match(/^( *)-/);
    const currentIndent = indentMatch ? indentMatch[1] : '';

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      // New bullet at same indent level
      input.value = val.slice(0, pos) + '\n' + currentIndent + '- ' + val.slice(pos);
      const newPos = pos + 1 + currentIndent.length + 2;
      input.selectionStart = input.selectionEnd = newPos;
      input.dispatchEvent(new Event('input'));
    } else if (e.key === 'Tab' && !e.shiftKey) {
      e.preventDefault();
      // Indent: add 2 spaces at line start (only allow 1 level = 2 spaces)
      if (currentIndent.length < 2 && lineStart > 0) {
        input.value = val.slice(0, lineStart) + '  ' + val.slice(lineStart);
        input.selectionStart = input.selectionEnd = pos + 2;
        input.dispatchEvent(new Event('input'));
      }
    } else if (e.key === 'Tab' && e.shiftKey) {
      e.preventDefault();
      // Outdent: remove 2 leading spaces
      if (currentIndent.length >= 2) {
        input.value = val.slice(0, lineStart) + val.slice(lineStart + 2);
        input.selectionStart = input.selectionEnd = pos - 2;
        input.dispatchEvent(new Event('input'));
      }
    } else if (e.key === 'Backspace') {
      // Indented empty bullet "  - " → outdent to "- " first
      if (linePrefix.match(/^ +- $/)) {
        e.preventDefault();
        if (currentIndent.length >= 2) {
          // Outdent
          input.value = val.slice(0, lineStart) + val.slice(lineStart + 2);
          input.selectionStart = input.selectionEnd = pos - 2;
        } else if (lineStart === 0) {
          // First line top-level empty bullet — exit list mode
          input.value = val.slice(pos);
          input.selectionStart = input.selectionEnd = 0;
          toggleListMode(false);
        } else {
          // Remove "\n- "
          input.value = val.slice(0, lineStart - 1) + val.slice(pos);
          input.selectionStart = input.selectionEnd = lineStart - 1;
        }
        input.dispatchEvent(new Event('input'));
      }
    }
  }
});

// ── List mode ─────────────────────────────────────────
function toggleListMode(force) {
  state.listMode = typeof force === 'boolean' ? force : !state.listMode;
  listModeBtn.classList.toggle('text-indigo-400', state.listMode);
  listModeBtn.classList.toggle('text-zinc-500', !state.listMode);
  updateListModeSaveButtons();
  if (state.listMode) {
    // Prefix first bullet if textarea is empty or doesn't start with "- "
    if (!input.value.startsWith('- ')) {
      const prev = input.value;
      input.value = '- ' + prev;
      input.selectionStart = input.selectionEnd = input.value.length;
    }
    input.focus();
  }
}

function updateListModeSaveButtons() {
  const disabled = state.listMode;
  saveSessionBtn.disabled = disabled;
  saveCompactBtn.disabled = disabled;
  saveSessionBtn.style.opacity = disabled ? '0.3' : '';
  saveCompactBtn.style.opacity = disabled ? '0.3' : '';
}

listModeBtn.addEventListener('click', () => toggleListMode());

// ── Image handling ────────────────────────────────────
function addPendingImage(file) {
  const reader = new FileReader();
  reader.onload = () => {
    const dataUrl = reader.result;
    const base64 = dataUrl.split(',')[1];
    const mimeType = file.type || 'image/png';
    state.pendingImages.push({ dataUrl, base64, mimeType, name: file.name });
    renderImagePreviews();
  };
  reader.readAsDataURL(file);
}

function renderImagePreviews() {
  imagePreviewStrip.innerHTML = '';
  if (state.pendingImages.length === 0) {
    imagePreviewStrip.classList.add('hidden');
    return;
  }
  imagePreviewStrip.classList.remove('hidden');
  state.pendingImages.forEach((img, idx) => {
    const thumb = document.createElement('div');
    thumb.className = 'image-preview-thumb';
    const imgEl = document.createElement('img');
    imgEl.src = img.dataUrl;
    const removeBtn = document.createElement('button');
    removeBtn.className = 'image-preview-remove';
    removeBtn.textContent = '✕';
    removeBtn.addEventListener('click', () => {
      state.pendingImages.splice(idx, 1);
      renderImagePreviews();
    });
    thumb.appendChild(imgEl);
    thumb.appendChild(removeBtn);
    imagePreviewStrip.appendChild(thumb);
  });
}

function clearPendingImages() {
  state.pendingImages = [];
  imagePreviewStrip.innerHTML = '';
  imagePreviewStrip.classList.add('hidden');
  imageInput.value = '';
}

attachBtn.addEventListener('click', () => imageInput.click());


// Autorun toggle
autorunToggle.checked = state.autorunEnabled;
autorunToggle.addEventListener('change', () => {
  state.autorunEnabled = autorunToggle.checked;
  localStorage.setItem('autorunEnabled', state.autorunEnabled);
});

// Unattended toggle: nobody answers questions during the turn, so agents never stop to ask.
// Independent of Autorun (approvals still wait for someone unless Autorun is on too).
unattendedToggle.checked = state.unattendedEnabled;
unattendedToggle.addEventListener('change', () => {
  state.unattendedEnabled = unattendedToggle.checked;
  localStorage.setItem('unattendedEnabled', state.unattendedEnabled);
});

// Think toggle
thinkToggle.checked = state.thinkEnabled;
thinkToggle.addEventListener('change', () => {
  state.thinkEnabled = thinkToggle.checked;
  localStorage.setItem('thinkEnabled', state.thinkEnabled);
});

// Review toggle (visible only in list mode)
reviewToggle.checked = state.reviewEnabled;
reviewToggle.addEventListener('change', () => {
  state.reviewEnabled = reviewToggle.checked;
  localStorage.setItem('reviewEnabled', state.reviewEnabled);
});

// Retain toggle (reasoning_content sent back to the model; Think shows it, Retain keeps it)
const retainToggle = document.getElementById('retain-toggle');
retainToggle.checked = state.retainEnabled;
retainToggle.addEventListener('change', () => {
  state.retainEnabled = retainToggle.checked;
  localStorage.setItem('retainEnabled', state.retainEnabled);
});

// Precision toggle
precisionToggle.checked = state.precisionEnabled;
precisionToggle.addEventListener('change', () => {
  state.precisionEnabled = precisionToggle.checked;
  localStorage.setItem('precisionEnabled', state.precisionEnabled);
});

// Cite toggle (code-citation discipline for docs writes and wiki indexing)
citeToggle.checked = state.citeEnabled;
citeToggle.addEventListener('change', () => {
  state.citeEnabled = citeToggle.checked;
  localStorage.setItem('citeEnabled', state.citeEnabled);
});

// Taskmaster action button — decompose current prompt into task list
taskmasterBtn.addEventListener('click', async () => {
  if (!requireSession()) return;
  const content = input.value.trim();
  if (!content) return;
  try {
    taskmasterBtn.classList.add('animate-pulse', 'text-violet-400');
    taskmasterBtn.disabled = true;
    const res = await fetch(`/api/conversations/${state.currentConversationId}/decompose`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: content }),
    });
    const data = await res.json();
    if (data.error) throw new Error(data.error);
    if (data.single) return; // too simple to decompose
    input.value = data.tasks;
    autosizeInput();
    if (!state.listMode) toggleListMode(true);
    input.focus();
  } catch (err) {
    console.error('Taskmaster decompose failed:', err);
  } finally {
    taskmasterBtn.classList.remove('animate-pulse', 'text-violet-400');
    taskmasterBtn.disabled = false;
  }
});

imageInput.addEventListener('change', () => {
  for (const file of imageInput.files) {
    addPendingImage(file);
  }
  imageInput.value = '';
});

// Paste image from clipboard
input.addEventListener('paste', (e) => {
  const items = e.clipboardData?.items;
  if (!items) return;
  for (const item of items) {
    if (item.type.startsWith('image/')) {
      e.preventDefault();
      addPendingImage(item.getAsFile());
    }
  }
});

// Drag and drop
form.addEventListener('dragover', (e) => {
  e.preventDefault();
  form.classList.add('drag-over');
});
form.addEventListener('dragleave', () => {
  form.classList.remove('drag-over');
});
form.addEventListener('drop', (e) => {
  e.preventDefault();
  form.classList.remove('drag-over');
  for (const file of e.dataTransfer.files) {
    if (file.type.startsWith('image/')) {
      addPendingImage(file);
    }
  }
});

// ── Prompt Library ────────────────────────────────────
promptsToggle.addEventListener('click', (e) => {
  e.stopPropagation();
  templatesDropdown.classList.add('hidden');
  sessionsDropdown.classList.add('hidden');
  compactsDropdown.classList.add('hidden');
  tasksDropdown.classList.add('hidden');
  promptsDropdown.classList.toggle('hidden');
});
promptsDropdown.addEventListener('click', (e) => e.stopPropagation());

// ── Templates dropdown ──────────────────────────────────
templatesToggle.addEventListener('click', (e) => {
  e.stopPropagation();
  promptsDropdown.classList.add('hidden');

  sessionsDropdown.classList.add('hidden');
  compactsDropdown.classList.add('hidden');
  tasksDropdown.classList.add('hidden');
  templatesDropdown.classList.toggle('hidden');
  if (!templatesDropdown.classList.contains('hidden')) refreshTemplates();
});
templatesDropdown.addEventListener('click', (e) => e.stopPropagation());

// ── Sessions dropdown ──────────────────────────────────
sessionsToggle.addEventListener('click', (e) => {
  e.stopPropagation();
  promptsDropdown.classList.add('hidden');

  templatesDropdown.classList.add('hidden');
  compactsDropdown.classList.add('hidden');
  tasksDropdown.classList.add('hidden');
  sessionsDropdown.classList.toggle('hidden');
  if (!sessionsDropdown.classList.contains('hidden')) refreshSessions();
});
sessionsDropdown.addEventListener('click', (e) => e.stopPropagation());

// ── Compacts dropdown ──────────────────────────────────
compactsToggle.addEventListener('click', (e) => {
  e.stopPropagation();
  promptsDropdown.classList.add('hidden');

  sessionsDropdown.classList.add('hidden');
  templatesDropdown.classList.add('hidden');
  tasksDropdown.classList.add('hidden');
  compactsDropdown.classList.toggle('hidden');
  if (!compactsDropdown.classList.contains('hidden')) refreshCompacts();
});
compactsDropdown.addEventListener('click', (e) => e.stopPropagation());

// ── Tasks dropdown ──────────────────────────────────
tasksToggle.addEventListener('click', (e) => {
  e.stopPropagation();
  promptsDropdown.classList.add('hidden');

  sessionsDropdown.classList.add('hidden');
  compactsDropdown.classList.add('hidden');
  templatesDropdown.classList.add('hidden');
  tasksDropdown.classList.toggle('hidden');
  if (!tasksDropdown.classList.contains('hidden')) refreshTasks();
});
tasksDropdown.addEventListener('click', (e) => e.stopPropagation());

function renderCompacts(compacts) {
  compactList.innerHTML = '';
  if (!compacts.length) {
    compactList.innerHTML = '<div class="px-3 py-2 text-xs text-zinc-500">No compact prompts saved yet</div>';
    return;
  }
  let dragSrcEl = null;

  for (const c of compacts) {
    const item = document.createElement('div');
    item.className = 'group flex items-center gap-1 px-3 py-2 cursor-pointer border-b border-zinc-800/50 hover:bg-zinc-900 transition-colors';
    item.dataset.id = c.id;

    const grip = document.createElement('span');
    grip.className = 'cursor-grab text-zinc-600 hover:text-zinc-400 text-xs select-none shrink-0';
    grip.textContent = '⠿';
    grip.addEventListener('mousedown', () => { item.draggable = true; });
    grip.addEventListener('mouseup', () => { item.draggable = false; });

    item.addEventListener('dragstart', (e) => {
      dragSrcEl = item;
      item.style.opacity = '0.4';
      e.dataTransfer.effectAllowed = 'move';
    });
    item.addEventListener('dragend', () => {
      item.style.opacity = '1';
      item.draggable = false;
      dragSrcEl = null;
      compactList.querySelectorAll('[data-id]').forEach(el => el.classList.remove('border-t-indigo-500'));
    });
    item.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      item.classList.add('border-t-indigo-500');
    });
    item.addEventListener('dragleave', () => {
      item.classList.remove('border-t-indigo-500');
    });
    item.addEventListener('drop', async (e) => {
      e.preventDefault();
      item.classList.remove('border-t-indigo-500');
      if (dragSrcEl === item) return;
      compactList.insertBefore(dragSrcEl, item);
      const ids = [...compactList.querySelectorAll('[data-id]')].map(el => el.dataset.id);
      await fetch('/api/compacts/reorder', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      });
    });

    const titleSpan = document.createElement('span');
    titleSpan.className = 'flex-1 text-xs';
    titleSpan.textContent = c.title || c.text.slice(0, 60);
    const cssVar = getComputedStyle(document.documentElement).getPropertyValue(`--btn-${c.color}`).trim();
    if (cssVar) titleSpan.style.color = textSafeColor(cssVar);

    const editBtn = document.createElement('button');
    editBtn.className = 'text-zinc-600 hover:text-zinc-300 text-xs px-1 opacity-0 group-hover:opacity-100 transition-opacity shrink-0';
    editBtn.textContent = '✎';
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      startTitleEdit(titleSpan, async (newTitle) => {
        await fetch(`/api/compacts/${c.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: newTitle }),
        });
      });
    });

    const delBtn = document.createElement('button');
    delBtn.className = 'text-zinc-600 hover:text-red-400 text-xs px-1 opacity-0 group-hover:opacity-100 transition-opacity shrink-0';
    delBtn.textContent = '✕';
    delBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await fetch(`/api/compacts/${c.id}`, { method: 'DELETE' });
      refreshCompacts();
    });

    item.addEventListener('click', () => {
      compactsDropdown.classList.add('hidden');
      if (!requireSession()) return;
      input.value = c.text;
      autosizeInput();
      input.focus();
    });

    item.appendChild(grip);
    item.appendChild(titleSpan);
    item.appendChild(editBtn);
    item.appendChild(delBtn);
    compactList.appendChild(item);
  }
}

async function refreshCompacts() {
  try {
    const compacts = await (await fetch('/api/compacts')).json();
    state.compactColors = new Set(compacts.map(c => c.color));
    renderCompacts(compacts);
  } catch {}
}

function startTitleEdit(titleSpan, onSave) {
  const orig = titleSpan.textContent;
  titleSpan.contentEditable = 'true';
  titleSpan.classList.add('bg-zinc-800', 'rounded', 'px-1', 'outline-none', 'ring-1', 'ring-zinc-600');
  titleSpan.focus();
  const range = document.createRange();
  range.selectNodeContents(titleSpan);
  range.collapse(false);
  getSelection().removeAllRanges();
  getSelection().addRange(range);

  const stopClick = (e) => e.stopPropagation();
  const finish = (save) => {
    titleSpan.contentEditable = 'false';
    titleSpan.classList.remove('bg-zinc-800', 'rounded', 'px-1', 'outline-none', 'ring-1', 'ring-zinc-600');
    titleSpan.removeEventListener('click', stopClick);
    const newTitle = titleSpan.textContent.trim();
    if (save && newTitle && newTitle !== orig) {
      onSave(newTitle);
    } else {
      titleSpan.textContent = orig;
    }
  };
  titleSpan.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  titleSpan.addEventListener('blur', () => finish(true), { once: true });
  titleSpan.addEventListener('click', stopClick);
}

function renderSessions(sessions) {
  sessionList.innerHTML = '';
  let dragSrcEl = null;

  for (const s of sessions) {
    const item = document.createElement('div');
    item.className = 'group flex items-center gap-1 px-3 py-2 cursor-pointer border-b border-zinc-800/50 hover:bg-zinc-900 transition-colors';
    item.dataset.id = s.id;

    const grip = document.createElement('span');
    grip.className = 'cursor-grab text-zinc-600 hover:text-zinc-400 text-xs select-none shrink-0';
    grip.textContent = '⠿';
    grip.addEventListener('mousedown', () => { item.draggable = true; });
    grip.addEventListener('mouseup', () => { item.draggable = false; });

    item.addEventListener('dragstart', (e) => {
      dragSrcEl = item;
      item.style.opacity = '0.4';
      e.dataTransfer.effectAllowed = 'move';
    });
    item.addEventListener('dragend', () => {
      item.style.opacity = '1';
      item.draggable = false;
      dragSrcEl = null;
      sessionList.querySelectorAll('[data-id]').forEach(el => el.classList.remove('border-t-indigo-500'));
    });
    item.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      item.classList.add('border-t-indigo-500');
    });
    item.addEventListener('dragleave', () => {
      item.classList.remove('border-t-indigo-500');
    });
    item.addEventListener('drop', async (e) => {
      e.preventDefault();
      item.classList.remove('border-t-indigo-500');
      if (dragSrcEl === item) return;
      sessionList.insertBefore(dragSrcEl, item);
      const ids = [...sessionList.querySelectorAll('[data-id]')].map(el => el.dataset.id);
      await fetch('/api/sessions/reorder', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      });
    });

    const titleSpan = document.createElement('span');
    titleSpan.className = 'flex-1 text-xs';
    titleSpan.textContent = s.title || s.text.slice(0, 60);
    const cssVar = getComputedStyle(document.documentElement).getPropertyValue(`--btn-${s.color}`).trim();
    if (cssVar) titleSpan.style.color = textSafeColor(cssVar);

    const editBtn = document.createElement('button');
    editBtn.className = 'text-zinc-600 hover:text-zinc-300 text-xs px-1 opacity-0 group-hover:opacity-100 transition-opacity shrink-0';
    editBtn.textContent = '✎';
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      startTitleEdit(titleSpan, async (newTitle) => {
        await fetch(`/api/sessions/${s.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: newTitle }),
        });
      });
    });

    const delBtn = document.createElement('button');
    delBtn.className = 'text-zinc-600 hover:text-red-400 text-xs px-1 opacity-0 group-hover:opacity-100 transition-opacity shrink-0';
    delBtn.textContent = '✕';
    delBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await fetch(`/api/sessions/${s.id}`, { method: 'DELETE' });
      refreshSessions();
    });

    item.addEventListener('click', () => {
      sessionsDropdown.classList.add('hidden');
      if (!requireSession()) return;
      const vars = extractPromptVariables(s.text);
      if (vars.length > 0) {
        showPromptVarsModal(s.text, vars);
      } else {
        input.value = expandPromptMacros(s.text);
        autosizeInput();
        input.focus();
      }
    });

    item.appendChild(grip);
    item.appendChild(titleSpan);
    item.appendChild(editBtn);
    item.appendChild(delBtn);
    sessionList.appendChild(item);
  }
}

async function refreshSessions() {
  try {
    const sessions = await (await fetch('/api/sessions')).json();
    renderSessions(sessions);
    // Update session button tooltips
    state.sessionTitles = {};
    for (const s of sessions) {
      if (s.color) state.sessionTitles[s.color] = s.title || s.text.slice(0, 60);
    }
    for (const btn of newChatButtons) {
      const color = btn.dataset.session;
      const tip = state.sessionTitles[color];
      if (tip) {
        btn.dataset.tip = tip;
      } else {
        delete btn.dataset.tip;
      }
    }
    renderSidebar(); // refresh filter chip tooltips
  } catch {}
}

function renderTemplates(templates) {
  templateList.innerHTML = '';
  if (!templates.length) {
    templateList.innerHTML = '<div class="px-3 py-2 text-xs text-zinc-500">No templates saved yet</div>';
    return;
  }
  let dragSrcEl = null;

  for (const t of templates) {
    const item = document.createElement('div');
    item.className = 'group flex items-center gap-1 px-3 py-2 cursor-pointer border-b border-zinc-800/50 hover:bg-zinc-900 transition-colors';
    item.dataset.id = t.id;

    const grip = document.createElement('span');
    grip.className = 'cursor-grab text-zinc-600 hover:text-zinc-400 text-xs select-none shrink-0';
    grip.textContent = '⠿';
    grip.addEventListener('mousedown', () => { item.draggable = true; });
    grip.addEventListener('mouseup', () => { item.draggable = false; });

    item.addEventListener('dragstart', (e) => {
      dragSrcEl = item;
      item.style.opacity = '0.4';
      e.dataTransfer.effectAllowed = 'move';
    });
    item.addEventListener('dragend', () => {
      item.style.opacity = '1';
      item.draggable = false;
      dragSrcEl = null;
      templateList.querySelectorAll('[data-id]').forEach(el => el.classList.remove('border-t-indigo-500'));
    });
    item.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      item.classList.add('border-t-indigo-500');
    });
    item.addEventListener('dragleave', () => {
      item.classList.remove('border-t-indigo-500');
    });
    item.addEventListener('drop', async (e) => {
      e.preventDefault();
      item.classList.remove('border-t-indigo-500');
      if (dragSrcEl === item) return;
      templateList.insertBefore(dragSrcEl, item);
      const ids = [...templateList.querySelectorAll('[data-id]')].map(el => el.dataset.id);
      await fetch('/api/templates/reorder', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      });
    });

    const nameSpan = document.createElement('span');
    nameSpan.className = 'flex-1 text-xs text-zinc-300';
    nameSpan.textContent = t.name;

    const typeSpan = document.createElement('span');
    typeSpan.className = 'text-zinc-600 text-xs shrink-0';
    typeSpan.textContent = t.type;

    // LLM review state (see services/templateReview.js): ⏳ running, ✓ applied, ! kept original.
    const reviewSpan = document.createElement('span');
    reviewSpan.className = 'text-xs shrink-0 px-1';
    const rv = t.review;
    if (rv?.status === 'pending') {
      reviewSpan.textContent = '⏳';
      reviewSpan.className += ' text-amber-400 animate-pulse';
      reviewSpan.title = 'LLM review running';
    } else if (rv?.status === 'done') {
      reviewSpan.textContent = rv.changed ? '✓' : '·';
      reviewSpan.className += ' text-emerald-500';
      reviewSpan.title = rv.changed
        ? 'Reviewed — fixed:\n' + (rv.issues || []).join('\n')
        : 'Reviewed — no changes needed';
    } else if (rv?.status === 'failed') {
      reviewSpan.textContent = '!';
      reviewSpan.className += ' text-red-400';
      reviewSpan.title = 'Review kept the original: ' + (rv.reason || 'unknown') + '\nClick ⚡ to retry';
    }

    const editBtn = document.createElement('button');
    editBtn.className = 'text-zinc-600 hover:text-zinc-300 text-xs px-1 opacity-0 group-hover:opacity-100 transition-opacity shrink-0';
    editBtn.textContent = '✎';
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      startTitleEdit(nameSpan, async (newName) => {
        await fetch(`/api/templates/${t.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: newName }),
        });
      });
    });

    const optBtn = document.createElement('button');
    optBtn.className = 'text-zinc-600 hover:text-amber-400 text-xs px-1 opacity-0 group-hover:opacity-100 transition-opacity shrink-0';
    optBtn.textContent = '\u26A1';
    optBtn.title = 'Review template with LLM (runs automatically on save; click to run again)';
    optBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      optBtn.textContent = '\u23F3';
      optBtn.classList.add('animate-pulse');
      try {
        const res = await fetch(`/api/templates/${t.id}/optimize`, { method: 'POST' });
        const data = await res.json();
        if (data.ok) {
          optBtn.textContent = '\u2713';
          optBtn.classList.remove('animate-pulse');
          optBtn.className = 'text-emerald-400 text-xs px-1 shrink-0';
          optBtn.disabled = true;
          optBtn.title = data.template?.review?.changed ? 'Reviewed and updated' : 'Reviewed \u2014 no changes needed';
        } else {
          optBtn.textContent = '\u26A1';
          optBtn.classList.remove('animate-pulse');
          optBtn.title = 'Review kept the original: ' + (data.error || 'unknown');
          console.error('Template review failed:', data.error);
        }
      } catch {
        optBtn.textContent = '\u26A1';
        optBtn.classList.remove('animate-pulse');
      }
      refreshTemplates();
    });

    const delBtn = document.createElement('button');
    delBtn.className = 'text-zinc-600 hover:text-red-400 text-xs px-1 opacity-0 group-hover:opacity-100 transition-opacity shrink-0';
    delBtn.textContent = '\u2715';
    delBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await fetch(`/api/templates/${t.id}`, { method: 'DELETE' });
      refreshTemplates();
    });

    item.addEventListener('click', () => {
      if (!requireSession()) return;
      const tag = `[template: ${t.name}]`;
      const pos = input.selectionStart || input.value.length;
      input.value = input.value.slice(0, pos) + tag + input.value.slice(pos);
      autosizeInput();
      input.focus();
      templatesDropdown.classList.add('hidden');
    });

    item.appendChild(grip);
    item.appendChild(nameSpan);
    item.appendChild(typeSpan);
    item.appendChild(reviewSpan);
    // Author's notes to the assistant — kept out of the HTML the model copies (services/templates.js)
    if (t.notes) {
      const notesSpan = document.createElement('span');
      notesSpan.className = 'text-xs shrink-0 px-1 text-zinc-500 cursor-help';
      notesSpan.textContent = '☰';
      notesSpan.title = 'Notes for the assistant:\n' + t.notes;
      item.appendChild(notesSpan);
    }
    item.appendChild(editBtn);
    item.appendChild(optBtn);
    item.appendChild(delBtn);
    templateList.appendChild(item);
  }
}

async function refreshTemplates() {
  try {
    const templates = await (await fetch('/api/templates')).json();
    renderTemplates(templates);
  } catch {}
}

document.addEventListener('click', (e) => {
  if (e.target !== promptsToggle) promptsDropdown.classList.add('hidden');
  if (e.target !== templatesToggle) templatesDropdown.classList.add('hidden');
  if (e.target !== sessionsToggle) sessionsDropdown.classList.add('hidden');
  if (e.target !== compactsToggle) compactsDropdown.classList.add('hidden');
  if (e.target !== tasksToggle) tasksDropdown.classList.add('hidden');
});

// ── Plugin Config Panel ─────────────────────────────
pluginsToggle.addEventListener('click', (e) => {
  e.stopPropagation();
  const showing = !pluginConfigPanel.classList.contains('hidden');
  // Close other dropdowns

  promptsDropdown.classList.add('hidden');
  sessionsDropdown.classList.add('hidden');
  compactsDropdown.classList.add('hidden');
  tasksDropdown.classList.add('hidden');
  templatesDropdown.classList.add('hidden');
  if (showing) {
    pluginConfigPanel.classList.add('hidden');
    if (pluginLiveTimer) { clearInterval(pluginLiveTimer); pluginLiveTimer = null; }
  } else {
    pluginConfigPanel.classList.remove('hidden');
    refreshPluginConfig();
    if (!pluginLiveTimer) pluginLiveTimer = setInterval(pollPluginCards, 4000);
  }
});

pluginConfigClose.addEventListener('click', () => {
  pluginConfigPanel.classList.add('hidden');
  if (pluginLiveTimer) { clearInterval(pluginLiveTimer); pluginLiveTimer = null; }
});

async function refreshPluginConfig() {
  try {
    const plugins = await (await fetch('/api/plugins')).json();
    renderPluginConfig(plugins);
  } catch {}
}

function showPluginToast(message, isError = false) {
  const existing = document.getElementById('plugin-toast');
  if (existing) existing.remove();
  const toast = document.createElement('div');
  toast.id = 'plugin-toast';
  toast.textContent = message;
  Object.assign(toast.style, {
    marginBottom: '12px',
    padding: '10px 14px',
    background: isError ? '#7f1d1d' : '#1e3a5f',
    color: isError ? '#fecaca' : '#bfdbfe',
    border: `1px solid ${isError ? '#991b1b' : '#3b5e8f'}`,
    borderRadius: '8px',
    fontSize: '13px',
    lineHeight: '1.4',
  });
  pluginConfigList.parentElement.insertBefore(toast, pluginConfigList);
  setTimeout(() => { if (toast.parentElement) toast.remove(); }, 6000);
}

function renderPluginHelper(p, help) {
  const box = document.createElement('div');
  Object.assign(box.style, {
    marginTop: '8px', padding: '10px 12px', borderRadius: '8px',
    background: '#1c1c1e', border: '1px solid #3f3f46', fontSize: '12px', color: '#a1a1aa',
  });
  if (help.title) {
    const h = document.createElement('div');
    Object.assign(h.style, { color: '#e4e4e7', fontWeight: '500', marginBottom: '6px' });
    h.textContent = help.title;
    box.appendChild(h);
  }
  if (Array.isArray(help.steps) && help.steps.length) {
    const ol = document.createElement('ol');
    Object.assign(ol.style, { margin: '0 0 8px 0', paddingLeft: '18px', listStyle: 'decimal', lineHeight: '1.5' });
    for (const step of help.steps) {
      const li = document.createElement('li');
      li.textContent = step;
      ol.appendChild(li);
    }
    box.appendChild(ol);
  }
  if (help.path) {
    const code = document.createElement('code');
    Object.assign(code.style, {
      display: 'block', marginBottom: '8px', padding: '4px 8px', borderRadius: '4px',
      background: '#27272a', color: '#d4d4d8', fontSize: '11px', wordBreak: 'break-all', userSelect: 'all',
    });
    code.textContent = help.path;
    box.appendChild(code);
  }
  if (Array.isArray(help.buttons) && help.buttons.length) {
    const row = document.createElement('div');
    Object.assign(row.style, { display: 'flex', flexWrap: 'wrap', gap: '6px' });
    for (const b of help.buttons) {
      const btn = document.createElement('button');
      Object.assign(btn.style, {
        fontSize: '12px', padding: '4px 10px', borderRadius: '6px', cursor: 'pointer',
        background: '#3730a3', color: '#e0e7ff', border: '1px solid #4f46e5',
      });
      btn.textContent = b.label;
      if (b.title) btn.title = b.title;
      btn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        btn.disabled = true;
        btn.style.opacity = '0.6';
        try {
          if (b.copy !== undefined) {
            try {
              await navigator.clipboard.writeText(b.copy);
              showPluginToast(`Copied ${b.copy}`);
            } catch {
              showPluginToast(`Clipboard blocked — select the path shown on the card and copy it by hand`, true);
            }
            return;
          }
          const res = await fetch(`/api/plugins/${p.group}/action/${b.id}`, { method: 'POST' });
          const result = await res.json().catch(() => ({}));
          const failed = !(res.ok && result.ok !== false);
          const text = result.message || result.error || (failed ? `${b.label} failed` : 'Done');
          showPluginToast(text, failed);
          // The toast is at the top of the panel; a card further down shows the answer here too
          // (2026-11-28: Test connection on the Mail card looked like it did nothing).
          let line = box.querySelector('[data-action-result]');
          if (!line) {
            line = document.createElement('div');
            line.dataset.actionResult = '1';
            Object.assign(line.style, { marginTop: '8px', fontSize: '12px', lineHeight: '1.4' });
            box.appendChild(line);
          }
          line.style.color = failed ? '#fca5a5' : '#86efac';
          line.textContent = `${b.label}: ${text}`;
        } finally {
          btn.disabled = false;
          btn.style.opacity = '1';
        }
      });
      row.appendChild(btn);
    }
    box.appendChild(row);
  }
  return box;
}

// While the panel is open, re-fetch the card list every few seconds and re-render only when
// a live field changed (status line, helper block, enabled state). This is what turns the
// Browser Search card green — and drops its install guide — the moment the extension
// connects, without the user reloading anything. Config controls are left alone otherwise.
let pluginLiveKey = '';
let pluginLiveTimer = null;
function pluginLiveSnapshot(plugins) {
  return JSON.stringify(plugins.map(pl => [pl.group, pl.enabled, pl.supersededBy, pl.cardStatus, pl.cardActions, pl.config?.list || null]));
}
async function pollPluginCards() {
  if (pluginConfigPanel.classList.contains('hidden')) return;
  try {
    const plugins = await (await fetch('/api/plugins')).json();
    const key = pluginLiveSnapshot(plugins);
    if (key === pluginLiveKey) return;
    // A live status that ticks (Books: "Indexing 37/212") must not re-render the panel under a
    // text field the user is typing in; the next poll after they leave it catches up.
    const focused = document.activeElement;
    if (focused && pluginConfigList.contains(focused) && focused.tagName === 'INPUT' && focused.type !== 'checkbox') return;
    const before = JSON.parse(pluginLiveKey || '[]');
    pluginLiveKey = key;
    renderPluginConfig(plugins);
    // Toast when a card's status line flips to ok (e.g. "Extension connected")
    for (const pl of plugins) {
      const prev = before.find(x => x[0] === pl.group);
      if (prev && prev[3] && !prev[3].ok && pl.cardStatus?.ok) showPluginToast(`${pl.label}: ${pl.cardStatus.text}`);
      // Multi-step background work ("Step 1 of 2 — …"): toast when the step changes or the last one ends
      const stepOf = (t) => (String(t || '').match(/^Step (\d+) of \d+/) || [])[1] || null;
      const was = stepOf(prev?.[3]?.text), now = stepOf(pl.cardStatus?.text);
      if (was !== now && (was || now) && pl.cardStatus?.text) showPluginToast(`${pl.label}: ${pl.cardStatus.text}`, /^Could not/.test(pl.cardStatus.text));
    }
  } catch {}
}

// The Agents icon shows only while the Agents plugin is on (2026-12-15): off, it opened a panel
// for a feature that does nothing; the switch is in Plugins, the icon before it. The whole box,
// not just the button, so no gap is left (as the Supervisor icon did before it became a tab).
function syncAgentsIcon(plugins) {
  const box = document.getElementById('agents-icon');
  if (box) box.style.display = plugins.some(pl => pl.group === 'agents' && pl.enabled) ? '' : 'none';
}

function syncObsidianFlag(plugins) {
  const on = plugins.some(pl => pl.group === 'obsidian' && pl.enabled);
  if (on !== state.obsidianEnabled) {
    state.obsidianEnabled = on;
    renderSidebar();
  }
}

// Read-only list on a plugin card, declared by configUi() → { list: { title?, emptyText?, colorFilter?,
// items: [{ title, text, color?, meta? }] } }. `color` is a session color name: the row gets a painted
// swatch ("N/A" without one). With colorFilter, a chip strip filters by color — "All" by default, one
// chip per color present, plus "N/A" when both colored and uncolored items exist; clicking the active
// chip returns to All. The choice is kept per card for the page's lifetime (panel re-renders keep it).
// With `search`, a box filters rows by title and text as you type (case-insensitive; every word must
// match; Escape or ✕ clears) and composes with the color chips. An item's optional `flag` (+ `flagTip`)
// is an amber note ahead of its date. With `deletable`, each row (it needs an `id`) shows a ✕ on hover:
// the first click arms it ("Delete?", disarms after 4 s or when the pointer leaves the row), the second
// POSTs /api/plugins/:group/list/delete { id } and drops the row.
const pluginListFilter = {}; // group → 'all' | color | 'none'
const pluginListQuery = {};  // group → search text
function renderPluginList(p, container) {
  const list = p.config.list;
  const items = Array.isArray(list.items) ? list.items : [];
  const box = document.createElement('div');
  Object.assign(box.style, { marginTop: '10px' });
  container.appendChild(box);

  const swatchFor = (color, size = 12) => {
    const sw = document.createElement('span');
    const value = color ? sessionColorValue(color) : '';
    if (value) {
      Object.assign(sw.style, { display: 'inline-block', width: `${size + 6}px`, height: `${size}px`, borderRadius: '3px', background: value, flex: 'none' });
      sw.title = color;
    } else {
      Object.assign(sw.style, { fontSize: '10px', color: '#71717a', flex: 'none', minWidth: `${size + 6}px` });
      sw.textContent = color || 'N/A'; // an unknown color name is shown as text
      sw.title = color ? color : 'No color: shown in every chat';
    }
    return sw;
  };

  const draw = () => {
    box.textContent = '';
    const counts = {};
    for (const it of items) counts[it.color || 'none'] = (counts[it.color || 'none'] || 0) + 1;
    const colors = Object.keys(counts).filter(c => c !== 'none');
    let filter = pluginListFilter[p.group] || 'all';
    if (filter !== 'all' && !counts[filter]) filter = pluginListFilter[p.group] = 'all';

    const head = document.createElement('div');
    Object.assign(head.style, { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginBottom: '6px' });
    const title = document.createElement('span');
    Object.assign(title.style, { fontSize: '12px', color: '#a1a1aa', marginRight: '6px' });
    title.textContent = list.title || 'Items';
    head.appendChild(title);
    if (list.colorFilter && colors.length) {
      const chip = (value, label, color) => {
        const active = filter === value;
        const b = document.createElement('button');
        b.type = 'button';
        Object.assign(b.style, {
          display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '11px', padding: '2px 8px',
          borderRadius: '999px', cursor: 'pointer', color: active ? '#e4e4e7' : '#a1a1aa',
          background: active ? '#3f3f46' : 'transparent', border: `1px solid ${active ? '#71717a' : '#3f3f46'}`,
        });
        if (color) b.appendChild(swatchFor(color, 9));
        const t = document.createElement('span');
        t.textContent = label;
        b.appendChild(t);
        b.title = value === 'all' ? 'Show every item' : value === 'none' ? 'Items without a color' : `${value} only`;
        b.addEventListener('click', () => { pluginListFilter[p.group] = active && value !== 'all' ? 'all' : value; draw(); });
        head.appendChild(b);
      };
      chip('all', `All ${items.length}`);
      for (const c of colors) chip(c, String(counts[c]), c);
      if (counts.none) chip('none', `N/A ${counts.none}`);
    }
    box.appendChild(head);

    // Search box: lives outside rowsBox, which is all that is redrawn while typing.
    const rowsBox = document.createElement('div');
    if (list.search && items.length) {
      const wrap = document.createElement('div');
      Object.assign(wrap.style, { position: 'relative', marginBottom: '6px' });
      const input = document.createElement('input');
      input.type = 'text';
      input.placeholder = 'Search name or text…';
      input.value = pluginListQuery[p.group] || '';
      Object.assign(input.style, {
        width: '100%', boxSizing: 'border-box', fontSize: '12px', padding: '4px 26px 4px 8px', borderRadius: '6px',
        background: '#27272a', color: '#e4e4e7', border: '1px solid #3f3f46', outline: 'none',
      });
      const clear = document.createElement('button');
      clear.type = 'button';
      clear.textContent = '✕';
      clear.title = 'Clear search';
      Object.assign(clear.style, { position: 'absolute', right: '6px', top: '50%', transform: 'translateY(-50%)', fontSize: '11px', color: '#a1a1aa', background: 'none', border: 'none', cursor: 'pointer' });
      const sync = () => { clear.style.display = input.value ? '' : 'none'; };
      const set = (v) => { pluginListQuery[p.group] = v; input.value = v; sync(); drawRows(); };
      input.addEventListener('input', () => { pluginListQuery[p.group] = input.value; sync(); drawRows(); });
      input.addEventListener('keydown', (e) => { if (e.key === 'Escape' && input.value) { e.stopPropagation(); set(''); } });
      clear.addEventListener('click', () => { set(''); input.focus(); });
      sync();
      wrap.append(input, clear);
      box.appendChild(wrap);
    }
    box.appendChild(rowsBox);

    function drawRows() {
    rowsBox.textContent = '';
    const words = (pluginListQuery[p.group] || '').toLowerCase().split(/\s+/).filter(Boolean);
    const byColor = filter === 'all' ? items : items.filter(it => (it.color || 'none') === filter);
    const shown = !words.length ? byColor : byColor.filter(it => {
      const hay = `${it.title || ''} ${it.text || ''}`.toLowerCase();
      return words.every(w => hay.includes(w));
    });
    if (!shown.length) {
      const empty = document.createElement('div');
      Object.assign(empty.style, { fontSize: '12px', color: '#71717a' });
      empty.textContent = items.length ? 'No match.' : (list.emptyText || 'Nothing here yet.');
      rowsBox.appendChild(empty);
      return;
    }
    if (shown.length !== items.length) {
      const count = document.createElement('div');
      Object.assign(count.style, { fontSize: '11px', color: '#71717a', marginBottom: '4px' });
      count.textContent = `${shown.length} of ${items.length}`;
      rowsBox.appendChild(count);
    }
    const rows = document.createElement('div');
    Object.assign(rows.style, { maxHeight: '260px', overflowY: 'auto', border: '1px solid #3f3f46', borderRadius: '6px' });
    shown.forEach((it, i) => {
      const row = document.createElement('div');
      Object.assign(row.style, {
        display: 'grid', gridTemplateColumns: `28px minmax(90px, 200px) minmax(0, 1fr) max-content${list.deletable ? ' max-content' : ''}`, columnGap: '10px',
        alignItems: 'center', padding: '5px 8px', fontSize: '12px', borderTop: i ? '1px solid #27272a' : 'none',
      });
      row.appendChild(swatchFor(it.color));
      const name = document.createElement('span');
      Object.assign(name.style, { color: '#e4e4e7', fontWeight: '600', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' });
      name.textContent = it.title || '';
      name.title = it.title || '';
      const text = document.createElement('span');
      Object.assign(text.style, { color: '#a1a1aa', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' });
      text.textContent = it.text || '';
      text.title = it.text || '';
      const meta = document.createElement('span');
      Object.assign(meta.style, { color: '#71717a', fontSize: '11px' });
      if (it.flag) {
        const flag = document.createElement('span');
        Object.assign(flag.style, { color: '#d97706', marginRight: '8px' });
        flag.textContent = it.flag;
        flag.title = it.flagTip || '';
        meta.appendChild(flag);
      }
      meta.appendChild(document.createTextNode(it.meta || ''));
      row.append(name, text, meta);
      if (list.deletable && it.id) {
        const del = document.createElement('button');
        del.type = 'button';
        Object.assign(del.style, { fontSize: '11px', background: 'none', border: 'none', cursor: 'pointer', padding: '0 2px', minWidth: '14px', textAlign: 'right' });
        let armed = false, timer = null;
        const paint = () => {
          del.textContent = armed ? 'Delete?' : '✕';
          del.title = armed ? 'Click again to delete for good' : 'Delete';
          del.style.color = armed ? '#ef4444' : '#a1a1aa';
          del.style.fontWeight = armed ? '600' : '400';
          del.style.visibility = armed || row.matches(':hover') ? 'visible' : 'hidden';
        };
        const disarm = () => { armed = false; clearTimeout(timer); paint(); };
        row.addEventListener('mouseenter', paint);
        row.addEventListener('mouseleave', disarm);
        del.addEventListener('click', async () => {
          if (!armed) { armed = true; paint(); timer = setTimeout(disarm, 4000); return; }
          clearTimeout(timer);
          del.disabled = true;
          try {
            const res = await fetch(`/api/plugins/${p.group}/list/delete`, {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: it.id }),
            });
            const result = await res.json().catch(() => ({}));
            if (!res.ok) { showPluginToast(result.error || 'Could not delete', true); del.disabled = false; disarm(); return; }
            const at = items.indexOf(it);
            if (at !== -1) items.splice(at, 1);
            showPluginToast(result.message || 'Deleted');
            draw();                 // chip counts and rows from what is left
            pollPluginCards();      // status line, list-size note, "not listed" flags
          } catch (err) {
            showPluginToast(err.message, true);
            del.disabled = false;
            disarm();
          }
        });
        paint();
        row.appendChild(del);
      }
      rows.appendChild(row);
    });
    rowsBox.appendChild(rows);
    }
    drawRows();
  };
  draw();
}

// Generic per-plugin fields declared by configUi() → { fields: [{ key, label, type, options?, placeholder?, note?, disabled?, min?, max?, step?, group?, value? }] }.
// type: 'select' | 'text' | 'boolean' | 'number' | 'password' (write-only, see below). Each change POSTs { config: { [key]: value } } to the
// card's own group, or to `group` when the field edits another group's entry (the fetch cap lives on
// `web` and is also shown on the Browser Search card); `value` then supplies the current value.
// Open/closed state of each card's disclosure row (see renderPluginFields), remembered across reloads.
let pluginMoreOpen = {};
try { pluginMoreOpen = JSON.parse(localStorage.getItem('pluginMoreOpen') || '{}') || {}; } catch { pluginMoreOpen = {}; }

function renderPluginFields(p, container) {
  // One grid per card — label · control, with the note on its own full-width line beneath — so
  // every checkbox, select and input lines up in the same column however long the labels get
  // (Browser Search has six fields, the Tab Fetch ones with 40-char labels), and notes read as
  // one or two lines instead of a squeezed third column. Rows were independent flex lines with a
  // 120px label slot.
  const grid = document.createElement('div');
  Object.assign(grid.style, {
    display: 'grid', gridTemplateColumns: 'max-content minmax(0, 1fr)',
    columnGap: '14px', rowGap: '2px', alignItems: 'center', marginTop: '0', marginBottom: '6px', // the section above already pads 12px under its divider
  });
  container.appendChild(grid);
  // Fields marked `more: true` sit behind one disclosure row (configUi().more = { label, summary?,
  // open? }): a real button with aria-expanded, a chevron that turns, and a one-line summary of
  // what is inside while it is closed. They stay in the same grid, so labels still line up. The
  // user's choice is remembered per card; until they make one the plugin's `open` decides (the
  // Mail card opens itself while the account is not set up).
  const more = p.config.more || null;
  const mainFields = p.config.fields.filter(f => !(more && f.more));
  const moreFields = more ? p.config.fields.filter(f => f.more) : [];
  const folded = [];
  let moreOpen = false;
  const addMoreRow = () => {
    const saved = pluginMoreOpen[p.group];
    moreOpen = typeof saved === 'boolean' ? saved : !!more.open;
    const btn = document.createElement('button');
    btn.type = 'button';
    Object.assign(btn.style, {
      gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: '8px', width: '100%',
      padding: '5px 6px', margin: '2px 0 6px -6px', borderRadius: '6px', cursor: 'pointer',
      background: 'transparent', border: 'none', color: '#d4d4d8', fontSize: '12px', textAlign: 'left',
    });
    const chevron = document.createElement('span');
    chevron.textContent = '›';
    chevron.setAttribute('aria-hidden', 'true');
    Object.assign(chevron.style, { display: 'inline-block', width: '10px', fontSize: '15px', lineHeight: '1', color: '#a1a1aa', transition: 'transform 120ms ease' });
    const label = document.createElement('span');
    label.textContent = more.label || 'More settings';
    label.style.fontWeight = '500';
    const summary = document.createElement('span');
    Object.assign(summary.style, { color: '#71717a', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: '0' });
    summary.textContent = more.summary || '';
    btn.append(chevron, label, summary);
    const paint = () => {
      btn.setAttribute('aria-expanded', String(moreOpen));
      btn.title = moreOpen ? 'Hide these settings' : 'Show these settings';
      chevron.style.transform = moreOpen ? 'rotate(90deg)' : 'none';
      summary.style.display = moreOpen ? 'none' : '';
      for (const el of folded) el.style.display = moreOpen ? '' : 'none';
    };
    btn.addEventListener('mouseenter', () => { btn.style.background = '#27272a'; });
    btn.addEventListener('mouseleave', () => { btn.style.background = 'transparent'; });
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      moreOpen = !moreOpen;
      pluginMoreOpen[p.group] = moreOpen;
      try { localStorage.setItem('pluginMoreOpen', JSON.stringify(pluginMoreOpen)); } catch { /* private mode */ }
      paint();
    });
    grid.appendChild(btn);
    return paint;
  };
  let paintMore = null;
  for (const f of [...mainFields, ...moreFields]) {
    if (f.more && more && !paintMore) paintMore = addMoreRow();
    const inMore = !!(f.more && more);
    const lbl = document.createElement('span');
    Object.assign(lbl.style, { fontSize: '12px', color: '#a1a1aa', maxWidth: '340px' });
    lbl.textContent = f.label || f.key;
    grid.appendChild(lbl);
    if (inMore) folded.push(lbl);
    const cell = document.createElement('div');
    cell.className = 'flex items-center';
    const row = cell; // controls append here
    const save = async (value) => {
      const res = await fetch(`/api/plugins/${f.group || p.group}/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ config: { [f.key]: value } }),
      });
      const result = await res.json().catch(() => ({}));
      if (!res.ok && result.error) showPluginToast(result.error, true);
      else if (result.warning) showPluginToast(`⚠ ${result.warning}`, true);
      else if (result.notice) showPluginToast(result.notice);
      refreshPluginConfig();
    };
    const current = f.value !== undefined ? f.value : p.config[f.key];
    const ctlStyle = {
      fontSize: '12px', padding: '3px 8px', borderRadius: '6px',
      background: '#27272a', color: '#e4e4e7', border: '1px solid #3f3f46', outline: 'none',
    };
    if (f.type === 'select') {
      const sel = document.createElement('select');
      Object.assign(sel.style, { ...ctlStyle, cursor: 'pointer', maxWidth: '420px' });
      for (const o of f.options || []) {
        const opt = document.createElement('option');
        opt.value = o.value;
        opt.textContent = o.label ?? o.value;
        if (String(o.value) === String(current ?? '')) opt.selected = true;
        sel.appendChild(opt);
      }
      sel.disabled = !!f.disabled;
      sel.addEventListener('change', () => save(sel.value));
      row.appendChild(sel);
    } else if (f.type === 'boolean') {
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = !!current;
      Object.assign(cb.style, { accentColor: '#6366f1', cursor: 'pointer' });
      cb.disabled = !!f.disabled;
      cb.addEventListener('change', () => save(cb.checked));
      row.appendChild(cb);
    } else if (f.type === 'password') {
      // Write-only: the box is always empty (the server never sends the value back; `f.saved`
      // says whether one is stored), and a typed value is sent once on Enter / leaving the box.
      const inp = document.createElement('input');
      inp.type = 'password';
      inp.autocomplete = 'new-password';
      inp.spellcheck = false;
      inp.placeholder = f.placeholder || (f.saved ? 'saved — type a new one to replace' : '');
      Object.assign(inp.style, { ...ctlStyle, width: '260px' });
      inp.disabled = !!f.disabled;
      inp.addEventListener('change', () => {
        const value = inp.value;
        inp.value = '';
        if (value.trim()) save(value);
      });
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); inp.blur(); } });
      row.appendChild(inp);
      if (f.saved) {
        const ok = document.createElement('span');
        Object.assign(ok.style, { fontSize: '11px', color: '#4ade80', marginLeft: '8px' });
        ok.textContent = 'saved';
        row.appendChild(ok);
      }
    } else {
      const inp = document.createElement('input');
      const isNumber = f.type === 'number';
      inp.type = isNumber ? 'number' : 'text';
      if (isNumber) {
        if (f.min !== undefined) inp.min = f.min;
        if (f.max !== undefined) inp.max = f.max;
        if (f.step !== undefined) inp.step = f.step;
      }
      inp.value = current ?? '';
      inp.placeholder = f.placeholder || '';
      Object.assign(inp.style, { ...ctlStyle, width: isNumber ? '110px' : '260px' });
      inp.disabled = !!f.disabled;
      const commit = () => { if (inp.value !== String(current ?? '')) save(inp.value.trim()); };
      inp.addEventListener('change', commit);
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); inp.blur(); } });
      row.appendChild(inp);
    }
    grid.appendChild(cell);
    if (inMore) folded.push(cell);
    const note = document.createElement('div');
    // A field without a note still gets this row as the gap to the next field — a smaller one.
    Object.assign(note.style, { fontSize: '11px', color: '#71717a', lineHeight: '1.35', gridColumn: '1 / -1', marginBottom: f.note ? '8px' : '4px' });
    note.textContent = f.note || '';
    grid.appendChild(note);
    if (inMore) folded.push(note);
  }
  if (paintMore) paintMore();
}

function renderPluginConfig(plugins) {
  pluginLiveKey = pluginLiveSnapshot(plugins);
  syncObsidianFlag(plugins);
  syncAgentsIcon(plugins);
  pluginConfigList.innerHTML = '';
  if (plugins.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'text-zinc-500 text-sm text-center py-8';
    empty.textContent = 'No configurable plugins found.';
    pluginConfigList.appendChild(empty);
    return;
  }
  // Map group → label for translating dependency names to human-readable labels
  const labelByGroup = Object.fromEntries(plugins.map(pl => [pl.group, pl.label]));
  for (const p of plugins) {
    const card = document.createElement('div');
    card.className = 'p-4 bg-zinc-800/80 border border-zinc-700/50 rounded-xl transition-colors';

    // Top row: label + toggle
    const topRow = document.createElement('div');
    topRow.className = 'flex items-center justify-between';

    const info = document.createElement('div');
    info.className = 'flex flex-col gap-1 min-w-0';

    const label = document.createElement('span');
    label.className = 'text-sm font-medium truncate';
    label.style.color = p.enabled ? '#e4e4e7' : '#71717a';
    label.textContent = p.label;
    if (p.experimental) {
      const exp = document.createElement('span');
      exp.style.cssText = 'color:#ef4444;font-weight:600;margin-left:8px';
      exp.textContent = 'Experimental';
      label.appendChild(exp);
    }

    const desc = document.createElement('span');
    desc.className = 'text-xs';
    desc.style.color = '#a1a1aa';
    desc.textContent = p.description;

    info.appendChild(label);
    if (p.description) info.appendChild(desc);
    if (p.sessionOnly) {
      const once = document.createElement('span');
      once.className = 'text-xs';
      once.style.color = '#71717a';
      once.textContent = 'Turns off whenever the app restarts — enable it again each time you want it.';
      info.appendChild(once);
    }

    // Dependency lines
    if (p.dependencies && p.dependencies.length > 0) {
      const deps = document.createElement('span');
      deps.className = 'text-xs';
      deps.style.color = '#71717a';
      deps.textContent = 'Requires: ' + p.dependencies.map(d => labelByGroup[d] || d).join(', ');
      info.appendChild(deps);
    }
    if (p.dependents && p.dependents.length > 0) {
      const dependents = document.createElement('span');
      dependents.className = 'text-xs';
      dependents.style.color = '#71717a';
      dependents.textContent = 'Required by: ' + p.dependents.map(d => labelByGroup[d] || d).join(', ');
      info.appendChild(dependents);
    }

    // Supersession lines: what this plugin replaces, or what is currently replacing it
    const superseded = Array.isArray(p.supersededBy) && p.supersededBy.length > 0;
    if (p.supersedes && p.supersedes.length > 0) {
      const sup = document.createElement('span');
      sup.className = 'text-xs';
      sup.style.color = '#71717a';
      sup.textContent = 'Replaces while enabled: ' + p.supersedes.map(d => labelByGroup[d] || d).join(', ');
      info.appendChild(sup);
    }
    if (superseded) {
      const by = document.createElement('span');
      by.className = 'text-xs';
      by.style.color = '#d97706';
      const names = p.supersededBy.map(d => labelByGroup[d] || d).join(', ');
      by.textContent = `Replaced by ${names} — disable it to use this plugin again`;
      info.appendChild(by);
    }

    // Live status line supplied by the plugin (e.g. "Extension connected v0.2.1")
    if (p.cardStatus && p.cardStatus.text) {
      const st = document.createElement('span');
      st.className = 'text-xs';
      st.style.color = p.cardStatus.ok ? '#22c55e' : '#d97706';
      st.textContent = (p.cardStatus.ok ? '● ' : '○ ') + p.cardStatus.text;
      info.appendChild(st);
    }

    // Plugin-supplied helper block (e.g. the Browser Search extension install guide):
    // numbered steps, the folder path, and buttons that either copy text or call
    // POST /api/plugins/:group/action/:id on the server.
    if (p.cardActions && (p.cardActions.steps?.length || p.cardActions.buttons?.length)) {
      info.appendChild(renderPluginHelper(p, p.cardActions));
    }

    // Tool list
    const toolList = document.createElement('div');
    Object.assign(toolList.style, { marginTop: '8px', display: 'flex', flexWrap: 'wrap', gap: '4px' });
    for (const t of p.tools) {
      const chip = document.createElement('span');
      Object.assign(chip.style, {
        fontSize: '11px', padding: '2px 8px', borderRadius: '4px',
        background: p.enabled ? '#27272a' : '#1c1c1e',
        color: p.enabled ? '#a1a1aa' : '#52525b',
        cursor: 'default',
      });
      chip.textContent = t.name;
      chip.title = t.description;
      toolList.appendChild(chip);
    }
    info.appendChild(toolList);

    // Slider switch. A superseded plugin shows its SAVED position grayed out and inert:
    // it comes back in that state when the superseder is disabled.
    const sliderOn = superseded ? !!p.configEnabled : p.enabled;
    const toggle = document.createElement('button');
    Object.assign(toggle.style, {
      width: '44px', height: '24px', borderRadius: '9999px', position: 'relative',
      flexShrink: '0', transition: 'background 0.2s', cursor: 'pointer', border: 'none',
      background: sliderOn ? '#6366f1' : '#3f3f46', marginLeft: '16px',
    });
    const knob = document.createElement('span');
    Object.assign(knob.style, {
      position: 'absolute', top: '3px', width: '18px', height: '18px',
      borderRadius: '9999px', background: 'white', transition: 'left 0.2s',
      left: sliderOn ? '22px' : '3px',
    });
    toggle.appendChild(knob);
    if (superseded) {
      toggle.disabled = true;
      toggle.style.opacity = '0.35';
      toggle.style.cursor = 'not-allowed';
      toggle.title = `Disable ${p.supersededBy.map(d => labelByGroup[d] || d).join(', ')} first`;
      card.style.opacity = '0.6';
    }

    toggle.addEventListener('click', async () => {
      if (superseded) return;
      toggle.style.opacity = '0.5';
      toggle.style.pointerEvents = 'none';
      try {
        const res = await fetch(`/api/plugins/${p.group}/toggle`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: !p.enabled }),
        });
        const result = await res.json().catch(() => ({}));
        if (res.ok) {
          let msg = '';
          if (result.cascadedOn && result.cascadedOn.length > 0) {
            const names = result.cascadedOn.map(g => labelByGroup[g] || g).join(', ');
            msg = `Enabled ${p.label}. Also enabled with it: ${names}.`;
          } else if (result.cascadedOff && result.cascadedOff.length > 0) {
            const names = result.cascadedOff.map(g => labelByGroup[g] || g).join(', ');
            msg = `Disabled ${p.label}. Also disabled (depended on it): ${names}. Re-enable ${names} to restore both.`;
          } else if (result.superseded && result.superseded.length > 0) {
            const names = result.superseded.map(g => labelByGroup[g] || g).join(', ');
            msg = `Enabled ${p.label}. ${names} is paused while it is on — all web searches now go through the browser extension.`;
          } else if (result.restored && result.restored.length > 0) {
            const names = result.restored.map(g => labelByGroup[g] || g).join(', ');
            msg = `Disabled ${p.label}. ${names} is active again.`;
          }
          // Plugin-supplied warning (e.g. enabled with no extension connected) takes the error style
          if (result.warning) {
            showPluginToast(msg ? `${msg} ⚠ ${result.warning}` : `⚠ ${result.warning}`, true);
          } else if (msg) {
            showPluginToast(msg);
          }
          await refreshPluginConfig();
          pollPluginStatuses();
        } else if (result.error) {
          showPluginToast(result.error, true);
        }
      } finally {
        toggle.style.opacity = '1';
        toggle.style.pointerEvents = 'auto';
      }
    });

    topRow.appendChild(info);
    topRow.appendChild(toggle);
    card.appendChild(topRow);

    // Per-plugin config: optional mode dropdown + optional engine checkboxes, driven by the
    // plugin's configUi() descriptor (web: both; browser: engines only).
    const hasModes = Array.isArray(p.config?.modes) && p.config.modes.length > 0;
    const hasEngines = Array.isArray(p.config?.availableEngines) && p.config.availableEngines.length > 0;
    const hasFields = Array.isArray(p.config?.fields) && p.config.fields.length > 0;
    if (p.config && p.enabled && (hasModes || hasEngines || hasFields)) {
      const configSection = document.createElement('div');
      Object.assign(configSection.style, { marginTop: '12px', paddingTop: '12px', borderTop: '1px solid #3f3f46' });

      // Generic fields (select / text / boolean) declared by the plugin
      if (hasFields) renderPluginFields(p, configSection);

      // Read-only item list declared by the plugin (Memories)
      if (p.config.list) renderPluginList(p, configSection);

      // Mode dropdown
      if (hasModes) {
      const modeRow = document.createElement('div');
      modeRow.className = 'flex items-center gap-3';
      const modeLabel = document.createElement('span');
      Object.assign(modeLabel.style, { fontSize: '12px', color: '#a1a1aa', minWidth: '80px' });
      modeLabel.textContent = 'Fetch mode';
      const modeSelect = document.createElement('select');
      Object.assign(modeSelect.style, {
        fontSize: '12px', padding: '3px 8px', borderRadius: '6px',
        background: '#27272a', color: '#e4e4e7', border: '1px solid #3f3f46',
        cursor: 'pointer', outline: 'none',
      });
      for (const m of p.config.modes) {
        const opt = document.createElement('option');
        opt.value = m;
        opt.textContent = m;
        if (m === p.config.mode) opt.selected = true;
        modeSelect.appendChild(opt);
      }
      modeSelect.addEventListener('change', async () => {
        const newMode = modeSelect.value;
        const engines = [...(p.config.engines || [])];
        await fetch(`/api/plugins/${p.group}/toggle`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: newMode, engines }),
        });
        refreshPluginConfig();
      });
      modeRow.appendChild(modeLabel);
      modeRow.appendChild(modeSelect);
      configSection.appendChild(modeRow);
      }

      // Engine checkboxes
      if (hasEngines) {
      const engRow = document.createElement('div');
      Object.assign(engRow.style, { marginTop: hasModes ? '10px' : '0' });
      const engLabel = document.createElement('span');
      Object.assign(engLabel.style, { fontSize: '12px', color: '#a1a1aa', display: 'block', marginBottom: '6px' });
      engLabel.textContent = 'Search engines';
      engRow.appendChild(engLabel);

      const checkboxRow = document.createElement('div');
      checkboxRow.className = 'flex items-center gap-4';

      for (const eng of p.config.availableEngines) {
        if (eng.available === false) continue; // Hide engines whose API key is missing
        const wrapper = document.createElement('label');
        wrapper.className = 'flex items-center gap-1.5 cursor-pointer';
        const cb = document.createElement('input');
        // engineMode 'single' (Browser Search) renders radios: one engine, no merging/chaining.
        const single = p.config.engineMode === 'single';
        cb.type = single ? 'radio' : 'checkbox';
        if (single) cb.name = `engine-${p.group}`;
        cb.checked = (p.config.engines || []).includes(eng.id);
        Object.assign(cb.style, { accentColor: '#6366f1', cursor: 'pointer' });

        const lbl = document.createElement('span');
        Object.assign(lbl.style, { fontSize: '12px', color: '#d4d4d8' });
        lbl.textContent = eng.label;

        cb.addEventListener('change', async () => {
          const engines = [];
          for (const box of checkboxRow.querySelectorAll('input[type="checkbox"], input[type="radio"]')) {
            if (box.checked) engines.push(box.dataset.engine);
          }
          await fetch(`/api/plugins/${p.group}/toggle`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ engines }),
          });
          refreshPluginConfig();
        });

        cb.dataset.engine = eng.id;
        wrapper.appendChild(cb);
        wrapper.appendChild(lbl);
        checkboxRow.appendChild(wrapper);
      }

      engRow.appendChild(checkboxRow);
      configSection.appendChild(engRow);
      }
      card.appendChild(configSection);
    }

    pluginConfigList.appendChild(card);
  }
}


function expandPromptMacros(text) {
  const now = new Date();
  return text
    .replace(/\{\$date\}/gi, now.toLocaleDateString('en-CA'))
    .replace(/\{\$time\}/gi, now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true }))
    .replace(/\{\$year\}/gi, String(now.getFullYear()))
    .replace(/\{\$month\}/gi, now.toLocaleDateString('en-US', { month: 'long' }))
    .replace(/\{\$day\}/gi, now.toLocaleDateString('en-US', { weekday: 'long' }))
    .replace(/\{\$location\}/gi, state.location);
}

// ── Prompt Variables ─────────────────────────────────
const builtinMacros = new Set(['date', 'time', 'year', 'month', 'day', 'location']);

function extractPromptVariables(text) {
  const vars = [];
  const seen = new Set();
  const re = /\{\$(\w+)(?::(\w+))?\}/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const name = m[1];
    if (builtinMacros.has(name.toLowerCase()) || seen.has(name)) continue;
    seen.add(name);
    const type = (m[2] || 'string').toLowerCase();
    vars.push({ name, type, placeholder: m[0] });
  }
  return vars;
}

function variableInputType(type) {
  switch (type) {
    case 'date': return 'date';
    case 'daterange': return 'daterange';
    case 'month': return 'month';
    default: return 'text';
  }
}

function humanLabel(name) {
  return name.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ');
}

function showPromptVarsModal(promptText, vars) {
  const modal = document.getElementById('prompt-vars-modal');
  const fields = document.getElementById('prompt-vars-fields');
  fields.innerHTML = '';
  // Destroy any previous flatpickr instances
  if (modal._flatpickrInstances) {
    modal._flatpickrInstances.forEach(fp => fp.destroy());
  }
  modal._flatpickrInstances = [];

  for (const v of vars) {
    const wrapper = document.createElement('div');
    const label = document.createElement('label');
    label.className = 'block text-xs text-zinc-400 mb-1';
    label.textContent = humanLabel(v.name) + (v.type !== 'string' ? ` (${v.type})` : '');
    wrapper.appendChild(label);

    const inputType = variableInputType(v.type);

    if (inputType === 'daterange') {
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.placeholder = 'Select date range...';
      inp.className = 'w-full bg-zinc-900 border border-zinc-600 rounded px-3 py-1.5 text-sm text-zinc-200 focus:border-indigo-500 outline-none cursor-pointer';
      inp.dataset.varName = v.name;
      inp.dataset.varType = 'daterange';
      inp.readOnly = true;
      wrapper.appendChild(inp);
      // Initialize flatpickr after DOM insertion
      setTimeout(() => {
        const fp = flatpickr(inp, {
          mode: 'range',
          dateFormat: 'Y-m-d',
          allowInput: false,
          static: true,
          appendTo: wrapper,
        });
        modal._flatpickrInstances.push(fp);
      }, 0);
    } else if (inputType === 'date') {
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.placeholder = 'Select date...';
      inp.className = 'w-full bg-zinc-900 border border-zinc-600 rounded px-3 py-1.5 text-sm text-zinc-200 focus:border-indigo-500 outline-none cursor-pointer';
      inp.dataset.varName = v.name;
      inp.readOnly = true;
      wrapper.appendChild(inp);
      setTimeout(() => {
        const fp = flatpickr(inp, {
          dateFormat: 'Y-m-d',
          allowInput: false,
          static: true,
          appendTo: wrapper,
        });
        modal._flatpickrInstances.push(fp);
      }, 0);
    } else if (inputType === 'month') {
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.placeholder = 'Select month...';
      inp.className = 'w-full bg-zinc-900 border border-zinc-600 rounded px-3 py-1.5 text-sm text-zinc-200 focus:border-indigo-500 outline-none cursor-pointer';
      inp.dataset.varName = v.name;
      inp.dataset.varType = 'month';
      inp.readOnly = true;
      wrapper.appendChild(inp);
      setTimeout(() => {
        const fp = flatpickr(inp, {
          dateFormat: 'Y-m',
          allowInput: false,
          static: true,
          appendTo: wrapper,
          plugins: [],
          disableMobile: true,
          onChange: function(selectedDates, dateStr, instance) {
            // flatpickr doesn't have a native month-only mode, so we use default with day hidden via CSS
          },
        });
        modal._flatpickrInstances.push(fp);
      }, 0);
    } else {
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.className = 'w-full bg-zinc-900 border border-zinc-600 rounded px-3 py-1.5 text-sm text-zinc-200 focus:border-indigo-500 outline-none';
      inp.dataset.varName = v.name;
      wrapper.appendChild(inp);
    }

    fields.appendChild(wrapper);
  }

  modal.classList.remove('hidden');
  const firstInput = fields.querySelector('input');
  if (firstInput && !firstInput.readOnly) firstInput.focus();

  // Store prompt text on modal for submit handler
  modal._promptText = promptText;
  modal._vars = vars;
}

function collectVarValues() {
  const fields = document.getElementById('prompt-vars-fields');
  const values = {};
  const inputs = fields.querySelectorAll('input[data-var-name]');
  for (const inp of inputs) {
    const name = inp.dataset.varName;
    if (inp.dataset.varType === 'daterange') {
      // flatpickr range mode stores "YYYY-MM-DD to YYYY-MM-DD" in the value
      const parts = inp.value.split(' to ');
      values[name] = { from: parts[0] || '', to: parts[1] || '' };
    } else {
      values[name] = inp.value;
    }
  }
  return values;
}

function substituteVars(text, vars, values) {
  let result = text;
  for (const v of vars) {
    const val = values[v.name];
    let replacement = '';
    if (v.type === 'daterange' && val && typeof val === 'object') {
      replacement = [val.from, val.to].filter(Boolean).join(' to ');
    } else if (v.type === 'month' && val) {
      // flatpickr gives YYYY-MM or YYYY-MM-DD, format to "March 2026"
      const parts = val.split('-');
      const d = new Date(parseInt(parts[0]), parseInt(parts[1]) - 1);
      replacement = d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
    } else {
      replacement = val || '';
    }
    // Replace all occurrences of this variable (with or without type suffix)
    const escaped = v.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    result = result.replace(new RegExp(`\\{\\$${escaped}(?::\\w+)?\\}`, 'g'), replacement);
  }
  return result;
}

// Modal event handlers
document.getElementById('prompt-vars-cancel').addEventListener('click', () => {
  const modal = document.getElementById('prompt-vars-modal');
  if (modal._flatpickrInstances) modal._flatpickrInstances.forEach(fp => fp.destroy());
  modal._flatpickrInstances = [];
  modal.classList.add('hidden');
});

document.getElementById('prompt-vars-clear').addEventListener('click', () => {
  const fields = document.getElementById('prompt-vars-fields');
  fields.querySelectorAll('input').forEach(inp => inp.value = '');
  const firstInput = fields.querySelector('input');
  if (firstInput) firstInput.focus();
});

document.getElementById('prompt-vars-submit').addEventListener('click', () => {
  const modal = document.getElementById('prompt-vars-modal');
  const values = collectVarValues();
  let text = substituteVars(modal._promptText, modal._vars, values);
  text = expandPromptMacros(text);
  const restoreThink = modal._restoreThink;
  if (modal._flatpickrInstances) modal._flatpickrInstances.forEach(fp => fp.destroy());
  modal._flatpickrInstances = [];
  modal._restoreThink = undefined;
  modal.classList.add('hidden');
  if (restoreThink !== undefined) {
    // Session init with variables — auto-submit, then restore Think
    sendMessage(text, null, { sessionInit: true }).then(() => {
      state.thinkEnabled = restoreThink;
      thinkToggle.checked = restoreThink;
    });
  } else if (state.currentConversationId && state.sessionType) {
    input.value = text;
    autosizeInput();
    input.focus();
  }
});

// Close modal on Escape
document.getElementById('prompt-vars-modal').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const modal = document.getElementById('prompt-vars-modal');
    if (modal._flatpickrInstances) modal._flatpickrInstances.forEach(fp => fp.destroy());
    modal._flatpickrInstances = [];
    // Restore Think if cancelled during session init
    if (modal._restoreThink !== undefined) {
      state.thinkEnabled = modal._restoreThink;
      thinkToggle.checked = modal._restoreThink;
      modal._restoreThink = undefined;
    }
    modal.classList.add('hidden');
  }
  if (e.key === 'Enter') {
    e.preventDefault();
    document.getElementById('prompt-vars-submit').click();
  }
});

async function refreshPrompts() {
  try {
    const prompts = await (await fetch('/api/prompts')).json();
    renderPrompts(prompts);
  } catch {}
}

function renderPrompts(prompts) {
  promptList.innerHTML = '';
  let dragSrcEl = null;

  for (const p of prompts) {
    const item = document.createElement('div');
    item.className = 'group flex items-center gap-1 px-3 py-2 border-b border-zinc-800/50 hover:bg-zinc-900 transition-colors cursor-pointer';
    item.dataset.id = p.id;

    // Drag grip handle — only this enables dragging
    const grip = document.createElement('span');
    grip.className = 'cursor-grab text-zinc-600 hover:text-zinc-400 text-xs select-none shrink-0';
    grip.textContent = '⠿';
    grip.addEventListener('mousedown', () => { item.draggable = true; });
    grip.addEventListener('mouseup', () => { item.draggable = false; });

    item.addEventListener('dragstart', (e) => {
      dragSrcEl = item;
      item.style.opacity = '0.4';
      e.dataTransfer.effectAllowed = 'move';
    });
    item.addEventListener('dragend', () => {
      item.style.opacity = '1';
      item.draggable = false;
      dragSrcEl = null;
      promptList.querySelectorAll('[data-id]').forEach(el => el.classList.remove('border-t-indigo-500'));
    });
    item.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      item.classList.add('border-t-indigo-500');
    });
    item.addEventListener('dragleave', () => {
      item.classList.remove('border-t-indigo-500');
    });
    item.addEventListener('drop', async (e) => {
      e.preventDefault();
      item.classList.remove('border-t-indigo-500');
      if (dragSrcEl === item) return;
      promptList.insertBefore(dragSrcEl, item);
      const ids = [...promptList.querySelectorAll('[data-id]')].map(el => el.dataset.id);
      await fetch('/api/prompts/reorder', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      });
    });

    const titleSpan = document.createElement('span');
    titleSpan.className = 'flex-1 text-xs text-zinc-300';
    titleSpan.textContent = p.title || p.text.slice(0, 60);

    const editBtn = document.createElement('button');
    editBtn.className = 'text-zinc-600 hover:text-zinc-300 text-xs px-1 opacity-0 group-hover:opacity-100 transition-opacity shrink-0';
    editBtn.textContent = '✎';
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      startTitleEdit(titleSpan, async (newTitle) => {
        await fetch(`/api/prompts/${p.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: newTitle }),
        });
      });
    });

    const delBtn = document.createElement('button');
    delBtn.className = 'text-zinc-600 hover:text-red-400 text-xs px-1 opacity-0 group-hover:opacity-100 transition-opacity shrink-0';
    delBtn.textContent = '✕';
    delBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await fetch(`/api/prompts/${p.id}`, { method: 'DELETE' });
      refreshPrompts();
    });

    item.addEventListener('click', () => {
      if (!requireSession()) return;
      const vars = extractPromptVariables(p.text);
      if (vars.length > 0) {
        showPromptVarsModal(p.text, vars);
      } else {
        input.value = expandPromptMacros(p.text);
        autosizeInput();
        input.focus();
      }
    });

    item.appendChild(grip);
    item.appendChild(titleSpan);
    item.appendChild(editBtn);
    item.appendChild(delBtn);
    promptList.appendChild(item);
  }
}

// ── Tasks ─────────────────────────────────────────────
async function refreshTasks() {
  try {
    const tasks = await (await fetch('/api/tasks')).json();
    renderTasks(tasks);
  } catch {}
}

function renderTasks(tasks) {
  taskList.innerHTML = '';
  let dragSrcEl = null;

  for (const t of tasks) {
    const item = document.createElement('div');
    item.className = 'group flex items-center gap-1 px-3 py-2 border-b border-zinc-800/50 hover:bg-zinc-900 transition-colors cursor-pointer';
    item.dataset.id = t.id;

    const grip = document.createElement('span');
    grip.className = 'cursor-grab text-zinc-600 hover:text-zinc-400 text-xs select-none shrink-0';
    grip.textContent = '⠿';
    grip.addEventListener('mousedown', () => { item.draggable = true; });
    grip.addEventListener('mouseup', () => { item.draggable = false; });

    item.addEventListener('dragstart', (e) => {
      dragSrcEl = item;
      item.style.opacity = '0.4';
      e.dataTransfer.effectAllowed = 'move';
    });
    item.addEventListener('dragend', () => {
      item.style.opacity = '1';
      item.draggable = false;
      dragSrcEl = null;
      taskList.querySelectorAll('[data-id]').forEach(el => el.classList.remove('border-t-indigo-500'));
    });
    item.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      item.classList.add('border-t-indigo-500');
    });
    item.addEventListener('dragleave', () => {
      item.classList.remove('border-t-indigo-500');
    });
    item.addEventListener('drop', async (e) => {
      e.preventDefault();
      item.classList.remove('border-t-indigo-500');
      if (dragSrcEl === item) return;
      taskList.insertBefore(dragSrcEl, item);
      const ids = [...taskList.querySelectorAll('[data-id]')].map(el => el.dataset.id);
      await fetch('/api/tasks/reorder', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      });
    });

    const titleSpan = document.createElement('span');
    titleSpan.className = 'flex-1 text-xs text-zinc-300';
    titleSpan.textContent = t.title || t.text.slice(0, 60);

    const editBtn = document.createElement('button');
    editBtn.className = 'text-zinc-600 hover:text-zinc-300 text-xs px-1 opacity-0 group-hover:opacity-100 transition-opacity shrink-0';
    editBtn.textContent = '✎';
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      startTitleEdit(titleSpan, async (newTitle) => {
        await fetch(`/api/tasks/${t.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: newTitle }),
        });
      });
    });

    const delBtn = document.createElement('button');
    delBtn.className = 'text-zinc-600 hover:text-red-400 text-xs px-1 opacity-0 group-hover:opacity-100 transition-opacity shrink-0';
    delBtn.textContent = '✕';
    delBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await fetch(`/api/tasks/${t.id}`, { method: 'DELETE' });
      refreshTasks();
    });

    item.addEventListener('click', () => {
      if (!requireSession()) return;
      // Load task text into input and activate list mode
      const prevHeight = input.offsetHeight;
      input.value = t.text;
      const trimmed = t.text.trimStart();
      if (trimmed.includes('- ') && !state.listMode) toggleListMode(true);
      // Keep current height — only grow if content needs more space, never shrink.
      // A user-sized pane is left alone: the textarea fills it and scrolls.
      if (form.style.height) {
        autosizeInput();
      } else {
        input.style.height = 'auto';
        const needed = input.scrollHeight;
        input.style.height = Math.max(prevHeight, needed) + 'px';
      }
      input.focus();
      tasksDropdown.classList.add('hidden');
    });

    item.appendChild(grip);
    item.appendChild(titleSpan);
    item.appendChild(editBtn);
    item.appendChild(delBtn);
    taskList.appendChild(item);
  }
}

clearPromptBtn.addEventListener('click', () => {
  input.value = '';
  input.style.height = 'auto';
  if (state.listMode) toggleListMode(false);
  input.focus();
});

savePromptBtn.addEventListener('click', async () => {
  const text = input.value.trim();
  if (!text) return;
  const origHTML = savePromptBtn.innerHTML;
  savePromptBtn.disabled = true;
  savePromptBtn.style.opacity = '0.5';
  try {
    const endpoint = state.listMode ? '/api/tasks' : '/api/prompts';
    await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    input.value = '';
    input.style.height = 'auto';
    if (state.listMode) {
      toggleListMode(false);
      refreshTasks();
    } else {
      refreshPrompts();
    }
  } finally {
    savePromptBtn.disabled = false;
    savePromptBtn.style.opacity = '';
    savePromptBtn.innerHTML = origHTML;
  }
});

function showOverwriteConfirm(label) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    Object.assign(overlay.style, {
      position: 'fixed', inset: '0', zIndex: '200',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      background: 'rgba(0,0,0,0.6)',
    });
    const card = document.createElement('div');
    Object.assign(card.style, {
      background: '#27272a', border: '1px solid #3f3f46', borderRadius: '12px',
      padding: '20px 24px', maxWidth: '360px', width: '100%',
      boxShadow: '0 8px 32px rgba(0,0,0,0.5)',
    });
    const msg = document.createElement('div');
    Object.assign(msg.style, { color: '#e4e4e7', fontSize: '14px', marginBottom: '16px', lineHeight: '1.5' });
    msg.textContent = `A ${label} prompt already exists for this session. Overwrite it?`;
    const btnRow = document.createElement('div');
    Object.assign(btnRow.style, { display: 'flex', justifyContent: 'flex-end', gap: '8px' });
    const cancelBtn = document.createElement('button');
    Object.assign(cancelBtn.style, {
      padding: '6px 16px', fontSize: '13px', borderRadius: '6px', cursor: 'pointer',
      border: '1px solid #3f3f46', background: 'transparent', color: '#a1a1aa',
    });
    cancelBtn.textContent = 'Cancel';
    const confirmBtn = document.createElement('button');
    Object.assign(confirmBtn.style, {
      padding: '6px 16px', fontSize: '13px', borderRadius: '6px', cursor: 'pointer',
      border: 'none', background: '#dc2626', color: '#fff',
    });
    confirmBtn.textContent = 'Overwrite';
    btnRow.appendChild(cancelBtn);
    btnRow.appendChild(confirmBtn);
    card.appendChild(msg);
    card.appendChild(btnRow);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    const close = (result) => { overlay.remove(); resolve(result); };
    cancelBtn.addEventListener('click', () => close(false));
    confirmBtn.addEventListener('click', () => close(true));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(false); });
  });
}

saveSessionBtn.addEventListener('click', async () => {
  const text = input.value.trim();
  if (!text || !state.sessionType) return;
  // Check if session prompt already exists for this color
  try {
    const sessions = await (await fetch('/api/sessions')).json();
    const existing = sessions.find(s => s.color === state.sessionType);
    if (existing) {
      const ok = await showOverwriteConfirm('session');
      if (!ok) return;
    }
  } catch {}
  const origHTML = saveSessionBtn.innerHTML;
  saveSessionBtn.disabled = true;
  saveSessionBtn.style.opacity = '0.5';
  try {
    await fetch('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, color: state.sessionType }),
    });
    input.value = '';
    input.style.height = 'auto';
    refreshSessions();
  } finally {
    saveSessionBtn.disabled = false;
    saveSessionBtn.style.opacity = '';
    saveSessionBtn.innerHTML = origHTML;
  }
});

saveCompactBtn.addEventListener('click', async () => {
  const text = input.value.trim();
  if (!text || !state.sessionType) return;
  // Check if compact prompt already exists for this color
  try {
    const compacts = await (await fetch('/api/compacts')).json();
    const existing = compacts.find(c => c.color === state.sessionType);
    if (existing) {
      const ok = await showOverwriteConfirm('compact');
      if (!ok) return;
    }
  } catch {}
  const origHTML = saveCompactBtn.innerHTML;
  saveCompactBtn.disabled = true;
  saveCompactBtn.style.opacity = '0.5';
  try {
    await fetch('/api/compacts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, color: state.sessionType }),
    });
    input.value = '';
    input.style.height = 'auto';
    await refreshCompacts();
    renderSidebar();
  } finally {
    saveCompactBtn.disabled = false;
    saveCompactBtn.style.opacity = '';
    saveCompactBtn.innerHTML = origHTML;
  }
});

// ── Resize divider (chat/prompt) ──────────────────────
{
  const divider = document.getElementById('resize-divider');
  const form = document.getElementById('prompt-form');
  let dragging = false;
  let startY, startH;
  divider.addEventListener('mousedown', (e) => {
    e.preventDefault();
    dragging = true;
    startY = e.clientY;
    startH = form.offsetHeight;
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';
  });
  document.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const delta = startY - e.clientY;
    const newH = Math.max(80, Math.min(window.innerHeight * 0.6, startH + delta));
    form.style.height = newH + 'px';
    input.style.height = '100%'; // drop any content-sized pixel height so the textarea follows the pane
  });
  document.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    localStorage.setItem('promptFormHeight', form.style.height);
  });
  const saved = localStorage.getItem('promptFormHeight');
  if (saved) form.style.height = saved;
}

// ── Resize divider (sidebar) ─────────────────────────
{
  const divider = document.getElementById('sidebar-divider');
  const sidebar = document.getElementById('sidebar');
  let dragging = false;
  let startX, startW;
  divider.addEventListener('mousedown', (e) => {
    e.preventDefault();
    dragging = true;
    startX = e.clientX;
    startW = sidebar.offsetWidth;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  });
  document.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const delta = e.clientX - startX;
    const newW = Math.max(150, Math.min(window.innerWidth * 0.4, startW + delta));
    sidebar.style.width = newW + 'px';
  });
  document.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    localStorage.setItem('sidebarWidth', sidebar.style.width);
  });
  const savedW = localStorage.getItem('sidebarWidth');
  if (savedW) sidebar.style.width = savedW;
}

// ── Init ──────────────────────────────────────────────
(async function init() {
  try {
    const cfg = await (await fetch('/api/config')).json();
    state.location = cfg.location || '';
    {
      // Project button: the folder the chat and its agents work in, and that folder's test command —
      // both kept in data/projects.json across restarts (services/projects.js).
      const projBtn = document.getElementById('project-btn');
      const TEST_SOURCE = {
        project: 'set for this folder',
        env: 'SOURCE_TEST from .env',
        detected: 'worked out from the folder',
      };
      const showProject = (dir, project) => {
        state.sourceDir = dir ? dir.replace(/^\/home\/[^/]+/, '~') : '';
        state.projectTest = project?.test || { command: null, source: null };
        const t = state.projectTest;
        projBtn.title = dir
          ? `Project: ${state.sourceDir}\nTests: ${t.command ? `${t.command} (${TEST_SOURCE[t.source] || t.source})` : 'none found — click to set one'}`
          : 'Select project directory';
        projBtn.classList.toggle('text-amber-400', !!dir && !t.command);
      };
      showProject(cfg.sourceDir, cfg.project);
      state.showProject = showProject;
      projBtn.classList.remove('hidden');

      let pop = null;
      const closePop = () => { pop?.remove(); pop = null; document.removeEventListener('mousedown', outside, true); };
      const outside = (e) => { if (pop && !pop.contains(e.target) && e.target !== projBtn && !projBtn.contains(e.target)) closePop(); };
      const esc = (v) => String(v ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
      const testLine = (t) => t.command
        ? `<span style="color:#a1a1aa">Runs <code>${esc(t.command)}</code> — ${esc(TEST_SOURCE[t.source] || t.source)}.</span>`
        : '<span style="color:#f59e0b">None found: agents will have to guess how to run the tests. Enter the command you run them with — any shell command (crystal spec, bundle exec rspec, ./run_tests.sh…).</span>';
      const openPop = () => {
        closePop();
        const t = state.projectTest || {};
        const own = t.source === 'project' ? t.command : '';
        pop = document.createElement('div');
        pop.id = 'project-popover';
        pop.style.cssText = 'position:fixed;z-index:60;width:440px;padding:12px;background:#18181b;border:1px solid #3f3f46;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.5);font-size:12px;color:#e4e4e7;';
        pop.innerHTML = `
          <button data-k="close" title="Close (Esc)" aria-label="Close" style="position:absolute;top:6px;right:8px;color:#71717a;font-size:16px;line-height:1;padding:2px 4px">×</button>
          <label style="display:block;color:#a1a1aa;margin-bottom:3px">Project folder</label>
          <div style="display:flex;gap:6px;margin-bottom:10px">
            <input data-k="dir" type="text" value="${esc(state.sourceDir)}" style="flex:1;background:#09090b;border:1px solid #3f3f46;border-radius:4px;padding:4px 6px;color:#e4e4e7">
            <button data-k="switch" style="padding:4px 10px;border-radius:4px;background:#27272a;border:1px solid #3f3f46">Switch</button>
          </div>
          <label style="display:block;color:#a1a1aa;margin-bottom:3px">Test command for this folder</label>
          <div style="display:flex;gap:6px">
            <input data-k="test" type="text" value="${esc(own)}" placeholder="${esc(t.command && t.source !== 'project' ? `blank = ${t.command}` : 'blank = worked out from the folder')}" style="flex:1;background:#09090b;border:1px solid #3f3f46;border-radius:4px;padding:4px 6px;color:#e4e4e7">
            <button data-k="save" style="padding:4px 10px;border-radius:4px;background:#27272a;border:1px solid #3f3f46">Save</button>
          </div>
          <div data-k="info" style="margin-top:6px;line-height:1.45">${testLine(t)}</div>
          <div data-k="err" style="margin-top:6px;color:#f87171"></div>`;
        document.body.appendChild(pop);
        const r = projBtn.getBoundingClientRect();
        // The button sits low in the input area: open upward when there is no room below.
        const h = pop.offsetHeight;
        pop.style.top = `${r.bottom + 6 + h < window.innerHeight ? r.bottom + 6 : Math.max(8, r.top - 6 - h)}px`;
        pop.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - 456))}px`;
        const $ = (k) => pop.querySelector(`[data-k="${k}"]`);
        const fail = (m) => { $('err').textContent = m; };
        const post = async (url, body) => {
          const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
          return data;
        };
        const flash = () => { projBtn.classList.add('text-green-400'); setTimeout(() => projBtn.classList.remove('text-green-400'), 1500); };
        $('switch').addEventListener('click', async () => {
          const dir = $('dir').value.trim();
          if (!dir) return fail('Enter a folder.');
          // Done: close and say so (reopening it looked as if nothing had happened). A folder with no
          // test command found says that too, since that line is no longer on screen.
          try {
            const d = await post('/api/config/source-dir', { path: dir }); showProject(d.current, d.project); flash(); closePop();
            const t = d.project?.test || {};
            const head = `Project: ${state.sourceDir}${t.command ? ` · tests: ${t.command}` : ' · no test command found — set one with this button'}`;
            showToast(d.agentsNote ? `${head}. No agents yet — set them up in the Agents panel.` : head, false, d.agentsNote ? 9000 : 6000);
          }
          catch (e) { fail(e.message); }
        });
        $('save').addEventListener('click', async () => {
          try {
            const d = await post('/api/config/project-test', { test: $('test').value }); showProject(d.sourceDir, d.project); flash(); closePop();
            const t = d.project?.test || {};
            showToast(t.command ? `Tests: ${t.command} (${TEST_SOURCE[t.source] || t.source})` : 'No test command for this folder', false, 5000);
          }
          catch (e) { fail(e.message); }
        });
        $('dir').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('switch').click(); });
        $('test').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('save').click(); });
        pop.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePop(); });
        $('close').addEventListener('click', closePop);
        document.addEventListener('mousedown', outside, true);
      };
      projBtn.addEventListener('click', () => (pop ? closePop() : openPop()));
    }
    {
      const termBtn = document.getElementById('terminal-btn');
      if (cfg.terminal) {
        termBtn.disabled = false;
        termBtn.className = 'text-zinc-500 hover:text-zinc-300 transition-colors px-2 py-0.5 cursor-pointer';
        termBtn.title = 'Terminal in project directory';
        termBtn.addEventListener('click', () => fetch('/api/terminal', { method: 'POST' }));
      }
    }
  } catch {}
  await refreshSidebar();
  // Restore active session from localStorage
  if (state.currentConversationId) {
    const exists = state.conversations.find(c => c.id === state.currentConversationId);
    if (exists) {
      const savedType = sessionColorOf(state.currentConversationId);
      state.sessionType = savedType;
      const color = savedType ? getComputedStyle(document.documentElement).getPropertyValue(`--btn-${savedType}`).trim() : '';
      input.style.borderColor = color || '';
      renderSidebar();
      const conv = await api.getConversation(state.currentConversationId);
      if (!reattachTurn(state.currentConversationId, conv)) renderMessages(conv.messages);
      updateContextBar(conv.tokenCount);
    } else {
      // Conversation no longer exists on server
      state.currentConversationId = null;
      state.sessionType = null;
      persistActiveConversation();
    }
  }
  updateInputLock();
  refreshPrompts();
  refreshSessions();
  await refreshCompacts();
  renderSidebar();
  refreshTasks();
  pollLLM();
  setInterval(pollLLM, 5000);
  pollInternet();
  setInterval(pollInternet, 30000);
  initPluginStatuses();
  fetch('/api/plugins').then(r => r.json()).then(plugins => { syncObsidianFlag(plugins); syncAgentsIcon(plugins); }).catch(() => {});
  refreshSlots();
  setInterval(refreshSlots, 5000);
})();
