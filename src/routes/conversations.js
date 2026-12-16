import { Router } from 'express';
import conversations from '../services/conversations.js';
import { replaceApplets, appletPlaceholder, echoedAppletPlaceholder, APPLET_PLACEHOLDER_REPAIR } from '../services/applets.js';
import slots from '../services/slots.js';
import { clientFor } from '../services/models/index.js';
import { modelImageParts } from '../services/toolImages.js';
import { fitToolResultsToContext, trimOldToolResults } from '../services/toolResultLimits.js';
import { getSystemPrompt, getDatetimeStamp, parseToolCalls, detectArgFixes, capToolCalls, droppedCallsNote, executeTool, requestConfirmation, confirmPayload, resolveConfirmation, cancelConfirmation, isToolGroupEnabled, getTaskmasterPrompt } from '../services/tools.js';
import { getTemplateByName } from '../services/templates.js';
import { expandTemplateTags, TEMPLATE_TAG_RE } from '../services/templateExpansion.js';
import config from '../config.js';
import { getCompactByColor } from '../services/compacts.js';
import { evalPredicates, logRouteDecision } from '../services/routeLog.js';
import { repairMessage, toolReminder as toolFormatReminder, stripToolCallBlocks } from '../services/toolFormat.js';
import { recordTimings } from '../services/llamaDashboard.js';
import { looksLikeChainQuote } from '../services/chainQuote.js';
import { beginTurn, turnOf, isRunning, sendEvent, askApproval, attach, stopTurn, endTurn } from '../services/liveTurns.js';

const router = Router();

/**
 * Conversation title from the user's message as typed: the first sentence, 120 chars max. A
 * message that is only template tags becomes "Template: <name>" (pure, tested in test/autoTitle.test.js).
 */
export function autoTitle(text) {
  const t = String(text || '').trim();
  if (!t) return '';
  const tags = [...t.matchAll(TEMPLATE_TAG_RE)].map(m => m[1].trim());
  if (tags.length && t.replace(TEMPLATE_TAG_RE, '').trim() === '') return `Template: ${tags.join(', ')}`;
  const firstSentence = t.match(/^[^.!?\n]+[.!?]?/)?.[0]?.trim() || t;
  return firstSentence.length > 120 ? firstSentence.slice(0, 120) + '…' : firstSentence;
}

/**
 * A title typed by the user (sidebar rename): whitespace runs become one space, 120 chars max —
 * the auto-title limit. Returns '' when nothing is left (pure, tested in test/autoTitle.test.js).
 */
export function normalizeTitle(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, 120).trim();
}

// List conversation summaries
router.get('/', (_req, res) => {
  res.json(conversations.list().map(c => ({ ...c, running: isRunning(c.id) })));
});

// Create conversation
router.post('/', (req, res) => {
  const conv = conversations.create(req.body.title);
  res.status(201).json(conv);
});

// Get conversation with messages
router.get('/:id', (req, res) => {
  const conv = conversations.get(req.params.id);
  if (!conv) return res.status(404).json({ error: 'Not found' });
  const turn = turnOf(conv.id);
  res.json({ ...conv, running: !!turn, ...(turn ? { runningSince: turn.startedAt, runningKind: turn.kind } : {}) });
});

// Delete conversation
router.delete('/:id', (req, res) => {
  const conv = conversations.get(req.params.id);
  if (!conv) return res.status(404).json({ error: 'Not found' });
  stopTurn(req.params.id);   // its turn ends with it
  slots.releaseSlot(req.params.id);
  conversations.remove(req.params.id);
  res.status(204).end();
});

// Update title
router.patch('/:id', (req, res) => {
  const title = normalizeTitle(req.body?.title);
  if (!title) return res.status(400).json({ error: 'A title cannot be empty' });
  const conv = conversations.updateTitle(req.params.id, title);
  if (!conv) return res.status(404).json({ error: 'Not found' });
  res.json(conv);
});

// Pin conversation (persist to disk)
router.post('/:id/pin', (req, res) => {
  const conv = conversations.pin(req.params.id);
  if (!conv) return res.status(404).json({ error: 'Not found' });
  res.json(conv);
});

// Unpin conversation (remove from disk)
router.post('/:id/unpin', (req, res) => {
  const conv = conversations.unpin(req.params.id);
  if (!conv) return res.status(404).json({ error: 'Not found' });
  res.json(conv);
});

// Export conversation to the Obsidian vault now (pinned or not). Body: { color? }.
router.post('/:id/obsidian', async (req, res) => {
  const conv = conversations.get(req.params.id);
  if (!conv) return res.status(404).json({ error: 'Not found' });
  if (!isToolGroupEnabled('obsidian')) return res.status(400).json({ error: 'Obsidian Export plugin is disabled' });
  if (req.body?.color) conversations.setSession(conv.id, req.body.color);
  try {
    const { exportNow } = await import('../tools/plugin-obsidian.js');
    const result = await exportNow(conv);
    res.json({ ok: true, path: result.path, moved: result.moved || null, attachments: result.attachments.length });
  } catch (err) {
    if (err.message === 'no vault configured') return res.status(409).json({ error: 'no vault configured — set OBSIDIAN_VAULT or pick a vault on the Obsidian plugin card' });
    console.error('[obsidian] export failed:', err.message);
    res.status(500).json({ error: 'Export failed: ' + err.message });
  }
});

// Compact conversation — LLM summarizes, replaces messages
router.post('/:id/compact', async (req, res) => {
  const conv = conversations.get(req.params.id);
  if (!conv) return res.status(404).json({ error: 'Not found' });
  if (conv.messages.length < 2) return res.status(400).json({ error: 'Nothing to compact' });

  // Build conversation text for summarization
  const transcript = conv.messages.map(m => {
    const text = typeof m.content === 'object' ? m.content.text : m.content;
    // Include tool uses summary for assistant messages
    const tools = typeof m.content === 'object' && m.content.toolUses
      ? '\n[Tools used: ' + m.content.toolUses.map(t => t.name).join(', ') + ']'
      : '';
    return `${m.role.toUpperCase()}: ${(text || '').slice(0, 2000)}${tools}`;
  }).join('\n\n');

  try {
    const { color } = req.body || {};
    const compactPrompt = color ? getCompactByColor(color) : null;
    if (!compactPrompt) return res.status(400).json({ error: 'No compact prompt configured for this session color' });

    const { content: summary } = await clientFor().complete([
      { role: 'system', content: compactPrompt.text },
      { role: 'user', content: transcript.slice(0, 12000) },
    ], { signal: AbortSignal.timeout(60000), maxTokens: 2000 });

    let cleaned = (summary || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    if (!cleaned) return res.status(500).json({ error: 'LLM returned empty summary' });

    const result = conversations.compact(conv.id, cleaned);
    res.json({ ok: true, messageCount: 1, summary: cleaned.slice(0, 200) + '...' });
  } catch (err) {
    console.error('[compact] failed:', err.message);
    res.status(500).json({ error: 'Compaction failed: ' + err.message });
  }
});

// Confirm/deny a pending command
router.post('/:id/confirm', (req, res) => {
  const { approved, values, revise } = req.body || {};
  const resolved = resolveConfirmation(req.params.id, !!approved, values, revise);
  if (!resolved) return res.status(404).json({ error: 'No pending confirmation' });
  res.json({ ok: true });
});

// #41 (2026-12-15): a turn no longer ends with the page's connection (services/liveTurns.js).
// Stop is a request of its own; a page that comes back attaches to the turn still running.
router.post('/:id/stop', (req, res) => {
  res.json({ ok: true, stopped: stopTurn(req.params.id) });
});

// The turn in flight as a stream: its events so far, the approvals waiting, then live, then [DONE].
// 204 when nothing runs in the conversation.
router.get('/:id/stream', (req, res) => {
  const turn = turnOf(req.params.id);
  if (!turn) return res.status(204).end();
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  attach(turn, res, { replay: true });
});

// Truncate messages from a given index onward (for regenerate)
router.delete('/:id/messages', (req, res) => {
  const { fromIndex } = req.body;
  if (typeof fromIndex !== 'number' || fromIndex < 0) {
    return res.status(400).json({ error: 'fromIndex required' });
  }
  const conv = conversations.truncateMessages(req.params.id, fromIndex);
  if (!conv) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true, messageCount: conv.messages.length });
});

// Send message + stream response
router.post('/:id/messages', async (req, res) => {
  const conv = conversations.get(req.params.id);
  if (!conv) return res.status(404).json({ error: 'Not found' });

  let content = (req.body.content || '').trim();
  const images = req.body.images; // [{ mimeType, base64 }]
  const applets = !!req.body.applets;
  const autorun = !!req.body.autorun;
  const precision = !!req.body.precision;
  const cite = !!req.body.cite;
  const retain = !!req.body.retain; // send the model's own reasoning back as reasoning_content
  const sessionInit = !!req.body.sessionInit;
  // Session color of this chat (browser state); kept on the conversation for Memories' color match.
  if (req.body.session) conversations.setSession(conv.id, req.body.session);
  if (!content && (!images || images.length === 0)) {
    return res.status(400).json({ error: 'Content is required' });
  }
  // One turn at a time per conversation: a page that lost track of one (a reload) attaches to it.
  if (isRunning(conv.id)) return res.status(409).json({ error: 'A turn is still running in this conversation.', running: true });

  // Store user message BEFORE template expansion (keep display clean)
  const displayContent = content;
  const storedContent = images && images.length > 0
    ? { text: displayContent, images }
    : displayContent;
  const userMsg = conversations.addMessage(conv.id, 'user', storedContent, { hidden: sessionInit });

  // Expand [template: name] tags — inject saved applet HTML + instruction block (services/templateExpansion.js)
  content = expandTemplateTags(content, getTemplateByName, (line) => console.log(line));

  // Resolve slot
  let slotId = slots.getSlotForConversation(conv.id);
  if (slotId == null) slotId = slots.assignSlot(conv.id);
  if (slotId != null) conversations.setSlot(conv.id, slotId);

  // SSE headers
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  // Add assistant placeholder
  const assistantMsg = conversations.addMessage(conv.id, 'assistant', '');
  const msgIndex = conv.messages.length - 1;

  // The turn outlives this connection (#41): closing the page only stops it watching. Stop
  // (POST /:id/stop) aborts it and ends its approvals and agent runs (cancelConfirmation).
  const turn = beginTurn(conv.id, { onStop: () => cancelConfirmation(conv.id) });
  attach(turn, res, { replay: false });
  const emit = (obj) => sendEvent(turn, obj);
  const abortController = turn.abort;

  // Declared outside the try so the catch can still see the work done before the throw.
  // llama-server dying mid-stream (GPU fault, OOM, restart) lands here with rounds of tool
  // results already gathered — those are the expensive part of the turn and must survive.
  let accumulatedReasoning = '';
  let lastRoundReasoning = '';   // reasoning of the most recent streamRound call only
  const toolUses = [];

  // Assistant message for the LLM array. With Retain on, the round's own reasoning is attached as
  // reasoning_content so the template renders it as that round's <think> block and the KV prefix
  // matches what the model generated. Every push site pushes the most recent round's content, so
  // lastRoundReasoning is the right default.
  const asAssistant = (content, reasoning = lastRoundReasoning) =>
    retain && reasoning ? { role: 'assistant', content, reasoning_content: reasoning } : { role: 'assistant', content };

  try {
    // Build messages with system prompt for tool support
    // The model for this whole turn (services/models/): picked once, so a backend switch mid-turn
    // cannot split one turn across two models. Its tool-call syntax is read once here too, so a
    // model swapped mid-turn cannot mix the prompt's format with the repair messages'.
    const model = clientFor();
    const fmt = await model.refreshToolFormat();
    const systemPrompt = getSystemPrompt({ applets, precision, cite, session: conv.session || null, model, toolFormat: fmt });

    // Convert stored messages to OpenAI format (handle vision + structured assistant content)
    // Earlier user messages are re-stamped from their sentAt, byte-identical to when they were
    // sent, so the slot's KV cache prefix keeps matching. Messages without sentAt (older pinned
    // conversations) are sent as stored.
    const stampUser = (text, msg) => msg.sentAt ? `${text}\n\n${getDatetimeStamp(new Date(msg.sentAt))}` : text;
    const historyMessages = conv.messages.slice(0, -1).map(msg => {
      if (msg.role === 'user' && typeof msg.content === 'object' && msg.content.images) {
        const parts = [];
        if (msg.content.text) {
          parts.push({ type: 'text', text: stampUser(msg.content.text, msg) });
        }
        for (const img of msg.content.images) {
          parts.push({
            type: 'image_url',
            image_url: { url: `data:${img.mimeType};base64,${img.base64}` },
          });
        }
        return { role: 'user', content: parts };
      }
      if (msg.role === 'assistant') {
        const text = typeof msg.content === 'object' && msg.content.text
          ? msg.content.text : typeof msg.content === 'string' ? msg.content : '';
        const stripped = replaceApplets(text, (type) => appletPlaceholder(type));
        // Retain: the stored turn reasoning (all rounds concatenated) rides along as reasoning_content,
        // which the chat template renders as this turn's <think> block. Off: content only, as before.
        const reasoning = retain && typeof msg.content === 'object' ? msg.content.reasoning : undefined;
        return reasoning ? { role: 'assistant', content: stripped, reasoning_content: reasoning } : { role: 'assistant', content: stripped };
      }
      if (msg.role === 'user' && typeof msg.content === 'string') {
        return { role: 'user', content: stampUser(msg.content, msg) };
      }
      return msg;
    });

    // Use expanded content (with template HTML) for the current user message
    // History stores unexpanded version for clean display, but LLM needs the expanded one
    // The date/time stamp goes on the newest message only (not stored, not in the system prompt),
    // so earlier turns stay byte-identical and the slot's KV cache prefix keeps matching.
    const stamped = `${content}\n\n${getDatetimeStamp(new Date(userMsg.sentAt))}`;
    const currentUserMsg = images && images.length > 0
      ? { role: 'user', content: [{ type: 'text', text: stamped }, ...images.map(img => ({ type: 'image_url', image_url: { url: `data:${img.mimeType};base64,${img.base64}` } }))] }
      : { role: 'user', content: stamped };
    const llmMessages = [
      { role: 'system', content: systemPrompt },
      ...historyMessages.slice(0, -1),
      currentUserMsg,
    ];

    // Stream one LLM round: forwards reasoning chunks to client in real-time,
    // buffers content for tool-call detection, returns { content, usage }.
    // When isToolRound=true, streams content tokens as {tool_content} events for user feedback.
    async function streamRound(messages, opts, isToolRound = false) {
      let content = '';
      let reasoning = '';
      let usage = null;
      let finishReason = null;
      let suppressToolContent = false;
      let toolContentBuffer = '';   // buffer tool_content until we know it's not a tool call
      let toolContentFlushed = false; // true once buffer has been flushed (safe to stream directly)

      for await (const chunk of model.stream(messages, opts)) {
        if (chunk.choices?.[0]?.finish_reason) finishReason = chunk.choices[0].finish_reason;
        const delta = chunk.choices?.[0]?.delta;
        if (delta?.reasoning_content) {
          accumulatedReasoning += delta.reasoning_content;
          reasoning += delta.reasoning_content;
          emit({ reasoning: delta.reasoning_content });
        }
        if (delta?.content) {
          content += delta.content;
          // During tool rounds, stream content so user sees progress instead of dead screen
          // But suppress streaming once content looks like a JSON tool call (bare or tagged)
          if (isToolRound && !suppressToolContent) {
            if (/\{"name"\s*:/.test(content) || /<tool_call>|<function\s*=/i.test(content)) {
              suppressToolContent = true;
              toolContentBuffer = ''; // discard buffered content — it was part of the tool call
            } else if (!toolContentFlushed) {
              // Buffer content until we're confident it's not a tool call
              toolContentBuffer += delta.content;
              const trimmed = toolContentBuffer.trimStart();
              // If buffered content starts with { or < it might be a tool call — keep buffering
              // Once we have 30+ chars of non-JSON/non-tag text, flush and stream normally
              if (trimmed.length > 30 && !/^\s*[{<]/.test(trimmed)) {
                emit({ tool_content: toolContentBuffer });
                toolContentFlushed = true;
                toolContentBuffer = '';
              }
            } else {
              emit({ tool_content: delta.content });
            }
          }
        }
        // Usage: llama-server sends timings, OpenAI sends usage
        const timings = chunk.timings || chunk.usage;
        if (timings) {
          const prompt = timings.prompt_n ?? timings.prompt_tokens ?? 0;
          const predicted = timings.predicted_n ?? timings.completion_tokens ?? 0;
          usage = { prompt_tokens: prompt, completion_tokens: predicted, total_tokens: prompt + predicted };
          const speed = recordTimings(chunk.timings);   // Llama Dashboard; null off llama
          if (speed) usage.speed = speed;
        }
      }

      // Flush any remaining buffered tool_content (short non-tool-call text)
      if (isToolRound && !suppressToolContent && toolContentBuffer) {
        emit({ tool_content: toolContentBuffer });
      }

      lastRoundReasoning = reasoning;
      return { content, reasoning, usage, finishReason };
    }

    const MAX_TOOL_ROUNDS = config.chatMaxToolRounds;   // CHAT_MAX_TOOL_ROUNDS in .env, default 20
    const MAX_SAME_TOOL_REPEATS = 3;
    const MAX_PARALLEL_TOOLS = 4;
    // Consecutive unparseable-tool-call retries before giving up on tools for this turn. The
    // retry message rarely helps once the model is stuck in a shape (2026-10-29: 17 identical
    // malformed rounds in a row), and each retry is a full LLM call.
    const MAX_REPAIR_ROUNDS = 3;
    let repairRounds = 0;           // consecutive repair rounds; reset by any executed tool round
    let placeholderRepaired = false; // one retry per turn for an answer that echoes the applet placeholder
    let forcedAnswerPrompt = 'You have used all available tool rounds. Now provide your best answer using the information you have gathered so far. Do NOT call any tools.';
    // Context budget. Every round appends its tool results to llmMessages, so a long tool run
    // walks the prompt into the slot's context wall. llama-server does NOT error there: it
    // returns 200 with finish_reason "length" and an empty message, which surfaced as a blank
    // bubble (2026-08-25: 17 rounds, 18 tool results, prompt 63999 of 64000, answer lost).
    // MAX_TOOL_ROUNDS bounds rounds; this bounds tokens.
    const ctxLimit = model.contextLimit({ slotId });   // the model's window: llama slot n_ctx, Claude its maxContext (Models)
    const CTX_WIND_DOWN = 0.8;      // start winding down at 80% of the slot
    let promptTokens = 0;           // true size of the prompt for the round about to run
    let lastFinishReason = null;    // "length" means the answer was cut off by the context wall
    let ctxWindDown = false;        // true once the "answer now" instruction has been injected
    let finalContent = '';
    let lastUsage = null;
    const toolCallSigCounts = {}; // track repeat counts per unique signature (name+args)
    const toolCallSigs = new Set(); // track unique tool+args signatures for dedup
    const financeEnabled = isToolGroupEnabled('finance');
    let hadChainData = false;        // whether any optionchains call has completed
    let hadExpiryCall = false;       // whether optionexpiry was called (signals options analysis)

    // A round's tool results as the model sees them: each is recorded for the page (toolUses + SSE),
    // then compacted (page-only keys stripped, long tables cut, errors made unmissable).
    // Used by the normal round and by the repeat-limit round.
    const resultsForModel = (calls, results) => {
      const resultParts = [];
      const roundImages = [];
      for (let i = 0; i < calls.length; i++) {
        toolUses.push({ name: calls[i].name, result: results[i] });
        emit({ tool_use: { name: calls[i].name, result: results[i] } });
        // Send clean data to LLM: compact summaries to minimize context bloat
        let llmResult = results[i];
        try {
          const parsed = JSON.parse(results[i]);
          if (parsed._autoSaved && parsed.savedFile) {
            // Large result auto-saved — send only summary + filename (no preview table)
            const { _markdown, ...summary } = parsed;
            llmResult = JSON.stringify(summary);
          } else if (parsed._markdown) {
            const { _markdown, ...summary } = parsed;
            // Truncate markdown tables to reduce context: keep header + first 30 data rows
            const mdLines = _markdown.split('\n');
            let truncatedMd = _markdown;
            const dataRowStart = mdLines.findIndex(l => l.startsWith('|')) + 2; // skip header + separator
            if (dataRowStart > 1) {
              const dataRows = mdLines.slice(dataRowStart).filter(l => l.startsWith('|'));
              if (dataRows.length > 30) {
                truncatedMd = mdLines.slice(0, dataRowStart + 30).join('\n') + `\n... (${dataRows.length - 30} more rows)`;
              }
            }
            llmResult = truncatedMd + (Object.keys(summary).length ? '\n\n' + JSON.stringify(summary) : '');
          }
          // Strip heavy or UI-only data from LLM context (kept for frontend via SSE).
          // _citeWarnings is the diff-preview claim highlighter output — purely a UI
          // affordance for the human approver, not something the LLM should reason about.
          if (parsed._images || parsed._rateMap || parsed._diff || parsed._citeWarnings || parsed._tier || parsed._modelImages) {
            const { _images, _rateMap, _diff, _citeWarnings, _tier, _modelImages, ...rest } = parsed;
            // A picture a tool wants the model to look at (Mail's "picture"): attached to this round's results below
            if (_modelImages) roundImages.push(...modelImageParts(_modelImages));
            if (_images) rest.imageCount = Array.isArray(_images) ? _images.length : 0;
            if (_rateMap) rest.rateCount = Object.keys(_rateMap).length;
            llmResult = JSON.stringify(rest);
          }
        } catch {}
        // Make errors impossible to ignore — prefix with ⚠ ERROR
        try {
          const p = JSON.parse(llmResult);
          if (p.error) {
            resultParts.push(`⚠ TOOL ERROR — "${calls[i].name}" FAILED: ${p.error}. You MUST acknowledge this error to the user. Do NOT report success.`);
          } else if (p.denied) {
            resultParts.push(`⚠ DENIED — "${calls[i].name}": ${p.message}. The operation was NOT performed.`);
          } else {
            resultParts.push(`Tool "${calls[i].name}" result: ${llmResult}`);
          }
        } catch {
          resultParts.push(`Tool "${calls[i].name}" result: ${llmResult}`);
        }
      }
      return { parts: resultParts, images: roundImages };
    };

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      // Out of headroom: trim the oldest tool results to make room and tell the model to
      // answer with what it has. The next round is terminal — see the ctxWindDown break below.
      promptTokens = await model.countTokens(llmMessages);
      if (!ctxWindDown && promptTokens > ctxLimit * CTX_WIND_DOWN) {
        ctxWindDown = true;
        // Pass 1 trims results older than the newest three; if the newest are what blew the budget
        // (one 428K-char tree, 2026-11-08) every result is cut to descending caps until the prompt
        // fits under 90% of the slot — otherwise llama-server answers 400 to the wind-down request.
        const fit = await fitToolResultsToContext(llmMessages, { count: (m) => model.countTokens(m), target: ctxLimit * 0.9, trimOld: trimOldToolResults });
        const freed = fit.freed;
        promptTokens = fit.promptTokens;
        if (fit.passes) console.warn(`[tool-loop] round ${round + 1}: newest tool results cut too (${fit.passes} pass(es)) to fit the context`);
        console.warn(`[tool-loop] round ${round + 1}: prompt hit the context budget — trimmed ${freed} chars of old tool results, now ${promptTokens}/${ctxLimit} tokens, forcing final answer`);
        emit({ tool_status: '⚠ Context nearly full — wrapping up with the data gathered so far' });
        llmMessages.push({
          role: 'user',
          content: `CONTEXT LIMIT REACHED (${promptTokens} of ${ctxLimit} tokens). This is your LAST round — older tool results above have been trimmed to free room. Write your final answer NOW from the data you already have. Do NOT call any tools. If something is incomplete, say so explicitly instead of fetching more.`,
        });
      }

      // Stream content as tool_content so user sees progress during generation
      const result = await streamRound(llmMessages, {
        slotId,
        signal: abortController.signal,
      }, true);

      if (result.usage) lastUsage = result.usage;
      lastFinishReason = result.finishReason;

      const outputFixes = [];
      const toolCallsFound = parseToolCalls(result.content, outputFixes, fmt);
      outputFixes.push(...detectArgFixes(toolCallsFound));
      // Route logging (observation only — the if-chain below still decides).
      // Captured before the parallel cap mutates toolCallsFound.
      const roundToolCallCount = toolCallsFound.length;
      const roundSigs = toolCallsFound.map(tc => tc.name + ':' + JSON.stringify(tc.arguments || {}));
      const logRoute = (edge, reason = null) => void logRouteDecision({
        run: conv.id,
        loop: 'chat',
        model,
        format: fmt,
        step: null,
        round,
        edge,
        reason,
        content: result.content,
        fixes: outputFixes,
        ctx: {
          prompt: promptTokens,
          limit: ctxLimit,
          completion: result.usage?.completion_tokens ?? null,
          finish: result.finishReason ?? null,
          speed: result.usage?.speed ?? null,
        },
        pred: evalPredicates({
          content: result.content,
          toolCallCount: roundToolCallCount,
          callSigs: roundSigs,
          sigCounts: toolCallSigCounts,
          maxRepeats: MAX_SAME_TOOL_REPEATS,
          hadChainData,
          hadExpiryCall,
          toolUseCount: toolUses.length,
          financeEnabled,
          round,
          maxRounds: MAX_TOOL_ROUNDS,
        }),
        state: {
          sigCounts: { ...toolCallSigCounts },
          hadChainData,
          hadExpiryCall,
          toolUseCount: toolUses.length,
          financeEnabled,
          round,
          maxRounds: MAX_TOOL_ROUNDS,
        },
      });

      // Wind-down round: whatever came back is the answer. Tool calls are not executed here —
      // there is no context left to feed their results back into.
      if (ctxWindDown) {
        logRoute('end', 'ctx-budget');
        console.warn(`[tool-loop] round ${round + 1}: wind-down round returned ${result.content.length} chars${toolCallsFound.length ? ` (ignoring ${toolCallsFound.length} tool call(s))` : ''}`);
        finalContent = result.content;
        break;
      }

      if (toolCallsFound.length === 0 && /\{"name"\s*:/.test(result.content)) {
        console.warn(`[tool-loop] round ${round + 1}: parseToolCalls returned empty but content has {"name":. Content length: ${result.content.length}. First 500 chars:\n${result.content.slice(0, 500)}\n...Last 200 chars:\n${result.content.slice(-200)}`);
      }
      if (toolCallsFound.length > 0) {
        // Check for repeated identical tool calls (prevents retry loops)
        // Count by unique signature (name+args) so distinct queries (e.g. different expiry dates) are independent
        // Identical copies inside ONE reply count once: they are run once (capToolCalls collapses
        // them), so they are not retries. 2026-12-15: Claude wrote one source_run 7 times and one
        // conversation_read 6 times in a single reply; counted per copy, that tripped the repeat
        // limit before anything had run, and the turn ended with "the app disabled that command".
        for (const sig of new Set(toolCallsFound.map(tc => tc.name + ':' + JSON.stringify(tc.arguments || {})))) {
          if (toolCallSigs.has(sig)) {
            // Exact duplicate call — count against the repeat limit for THIS signature
            toolCallSigCounts[sig] = (toolCallSigCounts[sig] || 1) + 1;
          } else {
            toolCallSigs.add(sig);
          }
        }
        const overLimit = toolCallsFound.filter(tc => {
          const sig = tc.name + ':' + JSON.stringify(tc.arguments || {});
          return (toolCallSigCounts[sig] || 0) > MAX_SAME_TOOL_REPEATS;
        });
        if (overLimit.length > 0) {
          const overSig = overLimit[0].name + ':' + JSON.stringify(overLimit[0].arguments || {});
          const overName = overLimit[0].name;
          const overCount = toolCallSigCounts[overSig];
          console.warn(`[tool-loop] tool "${overName}" called ${overCount} times, forcing final answer`);
          logRoute('force', 'repeat-limit');
          // Filter out over-limit tools; execute remaining tools if any
          const { kept: allowedCalls, dropped: droppedAllowed } = capToolCalls(toolCallsFound.filter(tc => {
            const sig = tc.name + ':' + JSON.stringify(tc.arguments || {});
            return (toolCallSigCounts[sig] || 0) <= MAX_SAME_TOOL_REPEATS;
          }), MAX_PARALLEL_TOOLS);
          let ranText = '';
          let ranImages = [];
          if (allowedCalls.length > 0) {
            console.log(`[tool-loop] executing ${allowedCalls.length} non-overlimit tool(s): ${allowedCalls.map(tc => tc.name).join(', ')}`);
            const context = {
          conversationId: conv.id,
          model,   // the turn's model (mail's picture action asks it whether it sees images)
          session: conv.session || null,
              autorun,
              cite,
              confirmFn: (command, options) => {
                const asked = askApproval(turn, confirmPayload(command, options));
                return requestConfirmation(conv.id, command, options).finally(asked);
              },
            };
            const results = await Promise.all(
              allowedCalls.map(tc => executeTool(tc.name, tc.arguments, context))
            );
            // The model answers from these: before 2026-12-15 they reached the page only, and the
            // model told the user it had no output while the output was on screen.
            const fed = resultsForModel(allowedCalls, results);
            ranText = fed.parts.join('\n\n') + droppedCallsNote(droppedAllowed, MAX_PARALLEL_TOOLS) + '\n\n';
            ranImages = fed.images;
          }
          const blockedNames = [...new Set(overLimit.map(tc => tc.name))];
          const blockedWhat = blockedNames.length > 1 ? `Tools ${blockedNames.map(n => `"${n}"`).join(', ')} have` : `Tool "${overName}" has`;
          llmMessages.push(asAssistant(result.content, result.reasoning));
          const forceText = `${ranText}${blockedWhat} been called ${overCount} times with identical arguments and ${blockedNames.length > 1 ? 'those calls are' : 'is'} now DISABLED for that call. You MUST provide your final answer NOW using the results you have so far${ranText ? ', including the results above' : ''}. Do NOT call any tools. If there was an error, explain what went wrong.`;
          llmMessages.push({ role: 'user', content: ranImages.length ? [{ type: 'text', text: forceText }, ...ranImages.slice(0, 2)] : forceText });
          // Give LLM ONE final chance to answer, then break regardless
          const forceResult = await streamRound(llmMessages, { slotId, signal: abortController.signal }, true);
          if (forceResult.usage) lastUsage = forceResult.usage;
          // Strip any tool calls from this forced response
          finalContent = stripToolCallBlocks(forceResult.content)
            .replace(/<think>[\s\S]*?<\/think>/g, '')
            .trim();
          break;
        }

        // Cap parallel tool calls to prevent context blowup from massive combined results.
        // Duplicates collapse first; whatever is dropped is named in this round's results message.
        const { kept: cappedCalls, dropped: droppedCalls } = capToolCalls(toolCallsFound, MAX_PARALLEL_TOOLS);
        if (droppedCalls.length) {
          console.warn(`[tool-loop] round ${round + 1}: capping ${toolCallsFound.length} tool calls to ${MAX_PARALLEL_TOOLS} (dropped: ${droppedCalls.map(tc => tc.name).join(', ')})`);
        }
        toolCallsFound.length = 0;
        toolCallsFound.push(...cappedCalls);
        logRoute('tools');
        repairRounds = 0;
        // Execute all tool calls in parallel
        const toolNames = toolCallsFound.map(tc => tc.name).join(', ');
        console.log(`[tool-loop] round ${round + 1}: executing ${toolCallsFound.length} tool(s): ${toolNames}`);
        const roundStart = Date.now();
        const context = {
          conversationId: conv.id,
          model,   // the turn's model (mail's picture action asks it whether it sees images)
          session: conv.session || null,
          autorun,
          cite,
          confirmFn: (command, options) => {
            const asked = askApproval(turn, confirmPayload(command, options));
            return requestConfirmation(conv.id, command, options).finally(asked);
          },
        };
        // Send status indicators for slow operations (booking tools)
        for (const tc of toolCallsFound) {
          const statusMessages = {
            'booking:prebook': '🔒 Pre-booking rate...',
            'booking:book': '📝 Completing reservation...',
            'booking:cancel': '❌ Cancelling booking...',
          };
          const statusKey = `${tc.name}:${tc.arguments?.action}`;
          if (statusMessages[statusKey]) {
            emit({ tool_status: statusMessages[statusKey] });
          }
        }
        const results = await Promise.all(
          toolCallsFound.map(tc => executeTool(tc.name, tc.arguments, context))
        );
        console.log(`[tool-loop] round ${round + 1}: all tools finished in ${((Date.now() - roundStart) / 1000).toFixed(1)}s`);
        const { parts: resultParts, images: roundImages } = resultsForModel(toolCallsFound, results);
        llmMessages.push(asAssistant(result.content, result.reasoning));
        const roundsLeft = MAX_TOOL_ROUNDS - round - 1;

        // Track chain completions and nudge LLM toward next step (finance group only)
        let directive = '';
        if (financeEnabled) {
          for (const tc of toolCallsFound) {
            if (tc.arguments?.action === 'optionchains') hadChainData = true;
            if (tc.arguments?.action === 'optionexpiry') hadExpiryCall = true;
          }
          if (hadExpiryCall && !hadChainData) {
            directive = ' NOW call optionchains (with strikePriceNear) for the expiries you need. Do NOT re-fetch quote or optionexpiry.';
          }
        }

        const toolReminder = `\n\nRounds left: ${roundsLeft}.${directive} ${toolFormatReminder(fmt)}`;
        const resultsText = resultParts.join('\n\n') + droppedCallsNote(droppedCalls, MAX_PARALLEL_TOOLS) + toolReminder;
        llmMessages.push({ role: 'user', content: roundImages.length ? [{ type: 'text', text: resultsText }, ...roundImages.slice(0, 2)] : resultsText });
      } else {
        // Final answer — no tool call found by parser
        // Finance-specific guards: chain continuation + fabrication detection (only when finance group enabled)
        if (financeEnabled) {
          // If LLM fetched optionexpiry (signals options analysis) but never called optionchains, force continuation
          if (!hadChainData && round < MAX_TOOL_ROUNDS - 1 && hadExpiryCall) {
            console.warn(`[tool-loop] round ${round + 1}: LLM stopped after prep data without fetching option chains — forcing continuation`);
            logRoute('repair', 'missing-chains');
            llmMessages.push(asAssistant(result.content, result.reasoning));
            llmMessages.push({ role: 'user', content: 'You have NOT completed the task. You fetched quote/expiry data but did not fetch the option chain data needed for analysis. Call optionchains NOW with saveAs, strikePriceNear, and the expiry dates from the optionexpiry results above. Example:\n<tool_call>\n{"name": "etrade_account", "arguments": {"action": "optionchains", "symbol": "MU", "expiryYear": 2026, "expiryMonth": 4, "expiryDay": 17, "strikePriceNear": 406, "saveAs": "MU_chain_apr17.csv"}}\n</tool_call>' });
            continue;
          }
          // Detect fabricated option data: LLM presents chain quotes without ever calling optionchains.
          // Only armed when NO tool ran this turn — an answer built on transactions, positions, or a
          // run_python pass over a saved chain CSV is grounded in real data, not fabricated.
          // See looksLikeChainQuote(): it wants an actual chain row (2+ quote fields), so prose like
          // "theta is front-loaded ... $16.64" or a tax table with "call premium income" no longer trips it.
          if (!hadChainData && toolUses.length === 0 && round < MAX_TOOL_ROUNDS - 1) {
            const chainQuoteLine = looksLikeChainQuote(result.content);
            if (chainQuoteLine) {
              console.warn(`[tool-loop] round ${round + 1}: LLM appears to have fabricated option data without calling optionchains — forcing tool use. Trigger line: ${chainQuoteLine}`);
              logRoute('repair', 'fabricated-greeks');
              llmMessages.push(asAssistant(result.content, result.reasoning));
              llmMessages.push({ role: 'user', content: 'STOP. You are presenting option prices, Greeks, or strike data WITHOUT having fetched real data via the etrade_account tool. This data is fabricated. You MUST call etrade_account with action "optionchains" to get real data before presenting any option analysis. First call optionexpiry to get available dates, then optionchains with the expiry you need.' });
              continue;
            }
          }
        }
        // Detect unparseable tool calls and retry the round. Two distinct defects, two messages:
        // the tag is missing (bare-json), or the tag is there but its JSON is broken/truncated
        // (malformed-tag). The tag test gates both, so they are disjoint — without it bare-json
        // matched first and told the model "not wrapped" about calls that were wrapped.
        // Skip both if content contains applet blocks (HTML/JS may have {"name": patterns)
        const hasApplet = /<applet[\s>]/i.test(result.content);
        // An <invoke> block the parser could not read (no name attribute) is a tool attempt too.
        const hasToolCallTag = /<tool_call|<invoke[\s>]|<function\s*=/i.test(result.content);
        const unparseable = !hasApplet && (hasToolCallTag || /\{"name"\s*:\s*"/.test(result.content));
        if (unparseable && ++repairRounds > MAX_REPAIR_ROUNDS) {
          console.warn(`[tool-loop] round ${round + 1}: ${MAX_REPAIR_ROUNDS} consecutive unparseable tool calls, giving up on tools for this turn`);
          logRoute('end', 'repair-limit');
          llmMessages.push(asAssistant(result.content, result.reasoning));
          forcedAnswerPrompt = `Your last ${repairRounds} tool calls could not be parsed and were never executed. Do NOT call any tools. Answer now using only the information already gathered, and say plainly which lookups did not happen.`;
          break;
        }
        if (!hasApplet && !hasToolCallTag && /\{"name"\s*:\s*"/.test(result.content)) {
          console.warn(`[tool-loop] response contains bare JSON tool call with no <tool_call> tag. Content (last 200 chars): ...${result.content.slice(-200)}`);
          logRoute('repair', 'bare-json');
          llmMessages.push(asAssistant(result.content, result.reasoning));
          llmMessages.push({ role: 'user', content: repairMessage(fmt, 'bare-json', result.content) });
          continue;
        }
        if (!hasApplet && hasToolCallTag) {
          console.warn(`[tool-loop] response contains <tool_call> tag but parseToolCalls found nothing. Content (first 500 chars):\n${result.content.slice(0, 500)}`);
          logRoute('repair', 'malformed-tag');
          // Malformed tool call — ask LLM to retry with valid JSON instead of treating as final answer
          llmMessages.push(asAssistant(result.content, result.reasoning));
          llmMessages.push({ role: 'user', content: repairMessage(fmt, 'malformed-tag', result.content) });
          continue;
        }
        // The answer writes the history placeholder ("[An applet … was displayed here …]") where an
        // applet should be — copied from its own earlier turns. Ask once for the real block.
        if (!placeholderRepaired && round < MAX_TOOL_ROUNDS - 1 && echoedAppletPlaceholder(result.content)) {
          placeholderRepaired = true;
          console.warn(`[tool-loop] round ${round + 1}: answer echoes the applet history placeholder instead of an applet — asking for the real block`);
          logRoute('repair', 'applet-placeholder');
          llmMessages.push(asAssistant(result.content, result.reasoning));
          llmMessages.push({ role: 'user', content: APPLET_PLACEHOLDER_REPAIR });
          continue;
        }
        logRoute('end');
        finalContent = result.content;
        break;
      }
    }

    // If tool loop exhausted without a final answer, force LLM to respond without tools.
    // Not after a wind-down: that round already WAS the forced answer, and re-asking would push
    // another message onto a prompt that is already at the wall. Empty there means empty.
    if (!finalContent && !ctxWindDown) {
      console.warn(`[tool-loop] no final content after ${MAX_TOOL_ROUNDS} rounds, forcing answer`);
      llmMessages.push({ role: 'user', content: forcedAnswerPrompt });
      promptTokens = await model.countTokens(llmMessages);
      const forced = await streamRound(llmMessages, {
        slotId,
        signal: abortController.signal,
      }, true);
      if (forced.usage) lastUsage = forced.usage;
      lastFinishReason = forced.finishReason;

      // If the LLM STILL emitted a tool call, try one last execution
      const lastChanceCalls = parseToolCalls(forced.content, null, fmt);
      if (lastChanceCalls.length > 0) {
        console.warn(`[tool-loop] forced answer still contains tool call(s): ${lastChanceCalls.map(c => c.name).join(', ')}, executing last chance`);
        const context = {
          conversationId: conv.id,
          model,   // the turn's model (mail's picture action asks it whether it sees images)
          session: conv.session || null,
          autorun,
          cite,
          confirmFn: (command, options) => {
            const asked = askApproval(turn, confirmPayload(command, options));
            return requestConfirmation(conv.id, command, options).finally(asked);
          },
        };
        const results = await Promise.all(
          lastChanceCalls.map(tc => executeTool(tc.name, tc.arguments, context))
        );
        for (let i = 0; i < lastChanceCalls.length; i++) {
          toolUses.push({ name: lastChanceCalls[i].name, result: results[i] });
          emit({ tool_use: { name: lastChanceCalls[i].name, result: results[i] } });
        }
        // One final round for the answer
        llmMessages.push(asAssistant(forced.content, forced.reasoning));
        const resultParts = lastChanceCalls.map((tc, i) => `Tool "${tc.name}" result: ${results[i]}`);
        llmMessages.push({ role: 'user', content: resultParts.join('\n\n') + '\n\nNow provide your final answer. Do NOT call any tools.' });
        const final2 = await streamRound(llmMessages, { slotId, signal: abortController.signal }, true);
        finalContent = final2.content;
        if (final2.usage) lastUsage = final2.usage;
        lastFinishReason = final2.finishReason;
      } else {
        finalContent = forced.content;
      }
    }

    // Safety net: if finalContent still looks like a bare tool call, try parsing and executing it
    // This catches edge cases where the tool loop somehow failed to parse a valid tool call
    // Skipped after a wind-down: executing these would append results to a prompt with no room
    // for them and burn another round, which is the exact failure the wind-down exists to avoid.
    // The tool-call strip below still removes them from the answer.
    if (finalContent && !ctxWindDown && !/<applet[\s>]/i.test(finalContent) && /\{"name"\s*:\s*"/.test(finalContent)) {
      // Strip <think> blocks that might interfere with parsing
      const stripped = finalContent.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
      const safetyCalls = parseToolCalls(stripped, null, fmt);
      if (safetyCalls.length > 0) {
        console.warn(`[safety-net] finalContent contains unparsed tool call(s): ${safetyCalls.map(c => c.name).join(', ')} — executing`);
        const context = {
          conversationId: conv.id,
          model,   // the turn's model (mail's picture action asks it whether it sees images)
          session: conv.session || null,
          autorun,
          cite,
          confirmFn: (command, options) => {
            const asked = askApproval(turn, confirmPayload(command, options));
            return requestConfirmation(conv.id, command, options).finally(asked);
          },
        };
        const results = await Promise.all(
          safetyCalls.map(tc => executeTool(tc.name, tc.arguments, context))
        );
        for (let i = 0; i < safetyCalls.length; i++) {
          toolUses.push({ name: safetyCalls[i].name, result: results[i] });
          emit({ tool_use: { name: safetyCalls[i].name, result: results[i] } });
        }
        // One more round for the actual answer — with a timeout to prevent hanging
        llmMessages.push(asAssistant(finalContent));
        const resultParts = safetyCalls.map((tc, i) => `Tool "${tc.name}" result: ${results[i]}`);
        llmMessages.push({ role: 'user', content: resultParts.join('\n\n') + '\n\nNow provide your final answer based on the tool results above. Do NOT call any more tools — this is your LAST chance to respond.' });
        try {
          const safetyAbort = AbortController ? new AbortController() : abortController;
          const safetyTimeout = setTimeout(() => safetyAbort.abort(), 60000);
          const safetyRound = await streamRound(llmMessages, { slotId, signal: safetyAbort.signal }, true);
          clearTimeout(safetyTimeout);
          finalContent = safetyRound.content;
          if (safetyRound.usage) lastUsage = safetyRound.usage;
          lastFinishReason = safetyRound.finishReason;
        } catch (e) {
          console.warn(`[safety-net] streamRound failed/timed out: ${e.message}`);
          // Use tool results as final content since the LLM won't answer
          finalContent = resultParts.join('\n\n');
        }
      }
    }

    // Strip tool call artifacts from final content (tagged, bare JSON, and think blocks)
    if (finalContent) {
      finalContent = finalContent.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
      finalContent = stripToolCallBlocks(finalContent).trim();
      // Strip bare JSON tool calls that are the ONLY content (not embedded in explanation)
      if (/^\s*\{"name"\s*:/.test(finalContent) && finalContent.replace(/\s/g, '').endsWith('}}')) {
        console.warn(`[safety-net] finalContent is bare JSON tool call, stripping`);
        finalContent = '';
      }
    }

    // A "length" finish means the model ran out of context mid-sentence. Say so rather than
    // handing back a paragraph that just stops.
    if (finalContent && lastFinishReason === 'length') {
      // The cap and its setting are the model's own (its Max answer tokens in Models).
      if (model.hitCompletionCap(lastUsage)) {
        console.warn(`[tool-loop] answer truncated at the per-answer cap (${lastUsage.completion_tokens} generated, ${model.maxCompletionTokensSetting}=${model.maxCompletionTokens})`);
        finalContent += `\n\n---\n⚠ **Answer cut off at the per-answer limit** (${lastUsage.completion_tokens} tokens generated, cap ${model.maxCompletionTokens}). Ask for the rest, or raise \`${model.maxCompletionTokensSetting}\` in the Models menu.`;
      } else {
        console.warn(`[tool-loop] answer truncated at the context limit (${promptTokens}/${ctxLimit} tokens)`);
        finalContent += `\n\n---\n⚠ **Answer cut off at the context limit** (${promptTokens} of ${ctxLimit} tokens). Ask a narrower follow-up or start a fresh conversation to get the rest.`;
      }
    }

    // Send final content as a single event
    if (finalContent) {
      const stored = { text: finalContent };
      if (accumulatedReasoning) stored.reasoning = accumulatedReasoning;
      if (toolUses.length > 0) stored.toolUses = toolUses;
      conversations.updateMessageContent(conv.id, msgIndex, stored);
      emit({ content: finalContent });
    } else {
      // No answer, no exception: llama-server returns 200 with an empty message when the prompt
      // fills the slot (finish_reason "length"), and the safety net strips content that was only
      // a bare tool call. Either way the turn is dead — say so and keep the tool results so the
      // work is still on screen, instead of leaving a blank bubble.
      const detail = lastFinishReason === 'length'
        ? `prompt reached ${promptTokens} of ${ctxLimit} tokens — no room left to answer`
        : 'the model returned no content';
      const errMsg = `Empty response after ${toolUses.length} tool call(s): ${detail}. Tool results are kept below. Retry with a narrower question, or start a fresh conversation.`;
      console.warn(`[tool-loop] ${errMsg}`);
      const stored = { text: `[Error: ${errMsg}]` };
      if (accumulatedReasoning) stored.reasoning = accumulatedReasoning;
      if (toolUses.length > 0) stored.toolUses = toolUses;
      conversations.updateMessageContent(conv.id, msgIndex, stored);
      emit({ error: errMsg });
    }

    if (lastUsage) {
      // Context bar = what the slot actually holds after this turn: the last round's measured
      // prompt (countPromptTokens, via /tokenize) plus the tokens generated in that round.
      // NOT timings.total_tokens — prompt_n is tokens *processed*, which with KV-cache reuse reads
      // ~80 for a 40K conversation, so the bar used to under-report after every cached turn.
      const contextTokens = promptTokens > 0
        ? promptTokens + (lastUsage.completion_tokens || 0)
        : lastUsage.total_tokens;
      conversations.setTokenCount(conv.id, contextTokens);
      emit({ usage: { ...lastUsage, context_tokens: contextTokens } });
    }
  } catch (err) {
    if (err.name !== 'AbortError') {
      // Store the same shape as the success path. A bare string here would discard every tool
      // result and the reasoning trace — the most costly part of the turn, and the part the
      // user most wants back when the backend dies partway through.
      const errMsg = err.message || 'LLM request failed';
      const detail = toolUses.length
        ? `${errMsg} — ${toolUses.length} tool result(s) gathered before the failure are kept below.`
        : errMsg;
      const stored = { text: `[Error: ${detail}]` };
      if (accumulatedReasoning) stored.reasoning = accumulatedReasoning;
      if (toolUses.length > 0) stored.toolUses = toolUses;
      console.warn(`[tool-loop] request failed after ${toolUses.length} tool call(s): ${errMsg}`);
      conversations.updateMessageContent(conv.id, msgIndex, stored);
      emit({ error: detail });
    } else {
      // Stopped (the Stop button, or the conversation deleted — since #41 a reload no longer stops a turn). The placeholder used to stay an
      // empty string: every tool result and the reasoning were lost, and the empty assistant turn
      // was replayed in the history of later requests. Keep the work, mark the turn as stopped.
      const kept = toolUses.length ? ` ${toolUses.length} tool result(s) gathered before the stop are kept.` : '';
      const stored = { text: `[Stopped before an answer was written.${kept}]` };
      if (accumulatedReasoning) stored.reasoning = accumulatedReasoning;
      if (toolUses.length > 0) stored.toolUses = toolUses;
      console.warn(`[tool-loop] turn stopped after ${toolUses.length} tool call(s)`);
      conversations.updateMessageContent(conv.id, msgIndex, stored);
    }
  } finally {
    endTurn(turn);   // every page watching gets [DONE]; the conversation takes a new message again
  }

  // Auto-title from the first visible user message as typed (skip session init prompts).
  // `displayContent`, not `content`: after expansion a [template: X] message starts with the
  // instruction block, and every template run used to be titled "Use this saved HTML applet…".
  if (!sessionInit) {
    const updated = conversations.get(conv.id);
    if (updated && updated.title === 'New conversation') {
      const title = autoTitle(displayContent);
      if (title) conversations.updateTitle(conv.id, title);
    }
  }
});

// Decompose prompt into task list (Taskmaster)
router.post('/:id/decompose', async (req, res) => {
  const { prompt } = req.body;
  if (!prompt) return res.status(400).json({ error: 'prompt required' });
  try {
    const taskmasterPrompt = await getTaskmasterPrompt();
    const { content: raw } = await clientFor().complete([
      { role: 'system', content: taskmasterPrompt },
      { role: 'user', content: prompt },
    ], { signal: AbortSignal.timeout(30000), maxTokens: 1024, temperature: 0.3 });
    let tasks = raw?.trim() || '';
    // Strip think blocks
    tasks = tasks.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    if (!tasks) return res.json({ tasks: `- ${prompt}`, single: true });
    // Strip wrapping code fences if LLM added them
    tasks = tasks.replace(/^```(?:markdown)?\n?/i, '').replace(/\n?```$/i, '').trim();
    // Validate: must contain at least one bullet
    if (!tasks.includes('- ')) {
      return res.json({ tasks: `- ${prompt}`, single: true });
    }
    // Count top-level tasks
    const topLevel = tasks.split('\n').filter(l => /^- /.test(l)).length;
    res.json({ tasks, single: topLevel <= 1 });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Refine prompt using reasoning trace
router.post('/:id/refine', async (req, res) => {
  const { prompt, reasoning } = req.body;
  if (!prompt || !reasoning) return res.status(400).json({ error: 'prompt and reasoning required' });
  try {
    const { content: raw } = await clientFor().complete([
      { role: 'system', content: `You are a prompt refinement assistant. You will receive a user's original prompt and the LLM reasoning trace it produced. Analyze the reasoning to identify where the LLM struggled, hedged, made assumptions, or lacked clarity due to the prompt.

Rules:
- If the prompt is already clear and effective, return it UNCHANGED
- If it can be improved, return ONLY the improved prompt text — no explanations, no preamble, no quotes
- The improved prompt must not exceed 3x the length of the original
- Preserve the user's intent and tone
- Focus on: specificity, removing ambiguity, adding missing context the reasoning had to guess at
- Do NOT add instructions about formatting or response structure unless the original had them
- Do NOT wrap your response in quotes or backticks` },
      { role: 'user', content: `Original prompt:\n${prompt}\n\nReasoning trace:\n${reasoning.slice(0, 4000)}` },
    ], { signal: AbortSignal.timeout(30000), maxTokens: 1000 });
    let refined = raw?.trim() || '';
    // Strip think blocks
    refined = refined.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    if (!refined) return res.json({ refined: prompt, changed: false });
    // Strip wrapping quotes if LLM added them
    refined = refined.replace(/^["'`]+|["'`]+$/g, '').trim();
    const changed = refined.toLowerCase() !== prompt.toLowerCase();
    res.json({ refined, changed });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
