import { Router } from 'express';
import conversations from '../services/conversations.js';
import slots from '../services/slots.js';
import { clientFor } from '../services/models/index.js';
import { fitToolResultsToContext, trimOldToolResults } from '../services/toolResultLimits.js';
import { beginTurn, isRunning, sendEvent, waitFor, askApproval, attach, endTurn } from '../services/liveTurns.js';
import { getSystemPrompt, getDatetimeStamp, parseToolCalls, detectArgFixes, capToolCalls, droppedCallsNote, executeTool, requestConfirmation, confirmPayload, cancelConfirmation, isToolGroupEnabled } from '../services/tools.js';
import { evalPredicates, logRouteDecision } from '../services/routeLog.js';
import { repairMessage, toolReminder as toolFormatReminder, stripToolCallBlocks } from '../services/toolFormat.js';
import { recordTimings } from '../services/llamaDashboard.js';
import config from '../config.js';
import { truncatePrevResult } from '../services/pipelineContext.js';

const router = Router();

const MAX_TOOL_ROUNDS = 20;
const MAX_REPAIR_ROUNDS = 3; // consecutive unparseable-tool-call retries before giving up on tools (mirrors conversations.js)
const MAX_SAME_TOOL_REPEATS = 3;
const MAX_PARALLEL_TOOLS = 4;
// How much of the previous step's output a step may receive. This is the pipeline's ONLY
// channel between steps, and unlike the tool-loop context budget it does not scale with the
// slot's n_ctx — a bigger --ctx-size buys nothing here. Tune via MAX_PREV_RESULT_CHARS.
const MAX_PREV_RESULT_CHARS = config.pipeline.maxPrevResultChars;

// Review pause mechanism — pending promises per conversation
const pendingReviews = new Map(); // convId → { resolve }

function requestReview(convId) {
  return new Promise((resolve) => {
    pendingReviews.set(convId, { resolve });
  });
}

function resolveReview(convId, action, comment) {
  const pending = pendingReviews.get(convId);
  if (!pending) return false;
  pendingReviews.delete(convId);
  pending.resolve({ action, comment: comment || '' });
  return true;
}

function cancelReview(convId) {
  const pending = pendingReviews.get(convId);
  if (pending) {
    pendingReviews.delete(convId);
    pending.resolve({ action: 'continue', comment: '' }); // unblock on abort
  }
}

// Review response endpoint
router.post('/:id/task-review', (req, res) => {
  const { action, comment } = req.body;
  if (!action || !['continue', 'retry'].includes(action)) {
    return res.status(400).json({ error: 'action must be continue or retry' });
  }
  const resolved = resolveReview(req.params.id, action, comment);
  if (!resolved) return res.status(404).json({ error: 'No pending review' });
  res.json({ ok: true });
});

router.post('/:id/tasks', async (req, res) => {
  const conv = conversations.get(req.params.id);
  if (!conv) return res.status(404).json({ error: 'Not found' });

  const { tasks, applets, autorun, review, precision, cite, retain } = req.body;
  console.log(`[task-processor] autorun=${autorun} cite=${!!cite} retain=${!!retain}`);
  if (req.body.session) conversations.setSession(conv.id, req.body.session);
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return res.status(400).json({ error: 'tasks array required' });
  }
  // One turn at a time per conversation, chat or pipeline (services/liveTurns.js).
  if (isRunning(conv.id)) return res.status(409).json({ error: 'A turn is still running in this conversation.', running: true });

  // Normalize tasks: string → {text}, ensure subtasks array
  const normalizedTasks = tasks.map(t => {
    if (typeof t === 'string') return { text: t, subtasks: [] };
    return { text: t.text, subtasks: t.subtasks || [] };
  });

  // Store user message as the task list text
  const taskListText = normalizedTasks.map(t => {
    let line = `- ${t.text}`;
    if (t.subtasks.length > 0) {
      line += '\n' + t.subtasks.map(s => `  - ${s}`).join('\n');
    }
    return line;
  }).join('\n');
  conversations.addMessage(conv.id, 'user', taskListText);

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

  // The run outlives this connection (#41, 2026-12-15, as the chat's): closing the page only stops
  // it watching; Stop (POST /api/conversations/:id/stop) aborts it and releases what waits on the
  // user — approvals, agent runs, the review between tasks. A page that comes back attaches
  // (GET /api/conversations/:id/stream).
  const turn = beginTurn(conv.id, { kind: 'tasks', onStop: () => { cancelConfirmation(conv.id); cancelReview(conv.id); } });
  attach(turn, res, { replay: false });
  const abortController = turn.abort;

  // One model and one tool-call syntax for the whole run (services/models/), as in the chat loop:
  // a backend switch mid-run cannot split the pipeline's steps across two models.
  let model, fmt, systemPrompt;
  try {
    model = clientFor();
    fmt = await model.refreshToolFormat();
    systemPrompt = getSystemPrompt({ applets: !!applets, precision: !!precision, cite: !!cite, session: conv.session || null, model, toolFormat: fmt });
  } catch (err) {
    conversations.updateMessageContent(conv.id, msgIndex, { text: `[Error: ${err.message || 'Task processing failed'}]` });
    sendEvent(turn, { error: err.message || 'Task processing failed' });
    endTurn(turn);
    return;
  }
  const taskRunResults = [];
  let prev = { result: null, files: [] }; // output from immediately preceding step
  let totalUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  // totalUsage sums every step and round — a measure of work, not of context. Each step runs in
  // its own isolated context, so the bar shows the LAST step's measured context (what the slot
  // holds now) and the peak is reported alongside. Summing used to show 84K on a 64K slot.
  let lastContextTokens = 0;
  let peakContextTokens = 0;
  const trackContext = (result) => {
    if (result?.contextTokens > 0) {
      lastContextTokens = result.contextTokens;
      peakContextTokens = Math.max(peakContextTokens, result.contextTokens);
    }
  };

  // Count total steps (tasks + subtasks) for progress
  let totalSteps = 0;
  for (const t of normalizedTasks) {
    totalSteps += t.subtasks.length > 0 ? t.subtasks.length : 1;
  }

  try {
    for (let ti = 0; ti < normalizedTasks.length; ti++) {
      if (abortController.signal.aborted) break;

      const task = normalizedTasks[ti];
      const hasSubtasks = task.subtasks.length > 0;
      const prevBeforeTask = { result: prev.result, files: [...prev.files] }; // deep copy for retry

      if (hasSubtasks) {
        // Parent task with subtasks — parent is a label, execute subtasks sequentially
        sendEvent(turn, { task_start: { index: ti, total: normalizedTasks.length, text: task.text, subtasks: task.subtasks } });

        const subtaskResults = [];
        const subtaskFiles = [];

        for (let si = 0; si < task.subtasks.length; si++) {
          if (abortController.signal.aborted) break;

          sendEvent(turn, { subtask_start: { taskIndex: ti, subtaskIndex: si, total: task.subtasks.length, text: task.subtasks[si] } });

          const result = await processOneStep(task.subtasks[si], prev, {
            systemPrompt, model, fmt, slotId, abortController, autorun: !!autorun, cite: !!cite, retain: !!retain, conv, turn,
            stepLabel: `Subtask ${si + 1}/${task.subtasks.length} of Task ${ti + 1}`,
            allTasks: normalizedTasks, parentText: task.text,
            step: { task: ti, subtask: si },
          });

          if (result.error) {
            sendEvent(turn, { task_error: { index: ti, subtaskIndex: si, error: result.error } });
            // Store partial results and stop
            taskRunResults.push({ text: task.text, subtasks: subtaskResults, error: result.error });
            storeAndFinish();
            return;
          }

          subtaskResults.push({ text: task.subtasks[si], result: result.content, toolUses: result.toolUses, reasoning: result.reasoning, contextTruncated: result.contextTruncated || undefined });
          addUsage(totalUsage, result.usage);
          trackContext(result);
          if (result.savedFiles) subtaskFiles.push(...result.savedFiles);

          sendEvent(turn, { subtask_complete: { taskIndex: ti, subtaskIndex: si } });
        }

        taskRunResults.push({ text: task.text, subtasks: subtaskResults });
        // Merge subtask results for next task
        prev = {
          result: subtaskResults.map(s => `## ${s.text}\n\n${s.result}`).join('\n\n---\n\n'),
          files: subtaskFiles,
        };
        sendEvent(turn, { task_complete: { index: ti } });

        // Review pause (if enabled and not last task)
        if (review && ti < normalizedTasks.length - 1) {
          const answered = waitFor(turn, { task_review: { index: ti } });
          const reviewResult = await requestReview(conv.id).finally(answered);
          if (reviewResult.action === 'retry') {
            // Re-run all subtasks for this group
            taskRunResults.pop();
            subtaskResults.length = 0;
            prev = prevBeforeTask;
            ti--;
            continue;
          }
          if (reviewResult.comment) {
            prev = { result: (prev.result || '') + `\n\n---\n\nUser guidance: ${reviewResult.comment}`, files: prev.files };
          }
        }

      } else {
        // Simple task — no subtasks
        sendEvent(turn, { task_start: { index: ti, total: normalizedTasks.length, text: task.text } });

        const result = await processOneStep(task.text, prev, {
          systemPrompt, model, fmt, slotId, abortController, autorun: !!autorun, cite: !!cite, retain: !!retain, conv, turn,
          stepLabel: `Task ${ti + 1}/${normalizedTasks.length}`,
          allTasks: normalizedTasks,
          step: { task: ti, subtask: null },
        });

        if (result.error) {
          sendEvent(turn, { task_error: { index: ti, error: result.error } });
          taskRunResults.push({ text: task.text, error: result.error });
          storeAndFinish();
          return;
        }

        taskRunResults.push({ text: task.text, result: result.content, toolUses: result.toolUses, reasoning: result.reasoning, contextTruncated: result.contextTruncated || undefined });
        addUsage(totalUsage, result.usage);
        trackContext(result);
        prev = { result: result.content, files: result.savedFiles || [] };

        sendEvent(turn, { task_complete: { index: ti } });

        // Review pause (if enabled and not last task)
        if (review && ti < normalizedTasks.length - 1) {
          const answered = waitFor(turn, { task_review: { index: ti } });
          const reviewResult = await requestReview(conv.id).finally(answered);
          if (reviewResult.action === 'retry') {
            // Re-run this task
            taskRunResults.pop();
            prev = prevBeforeTask;
            ti--;
            continue;
          }
          if (reviewResult.comment) {
            prev = { result: (prev.result || '') + `\n\n---\n\nUser guidance: ${reviewResult.comment}`, files: prev.files };
          }
        }
      }
    }

    if (totalUsage.total_tokens > 0) {
      const contextTokens = lastContextTokens || totalUsage.total_tokens;
      conversations.setTokenCount(conv.id, contextTokens);
      sendEvent(turn, { usage: { ...totalUsage, context_tokens: contextTokens, peak_context_tokens: peakContextTokens } });
    }

  } catch (err) {
    if (err.name !== 'AbortError') {
      sendEvent(turn, { error: err.message || 'Task processing failed' });
    }
  }

  try {
    storeAndFinish();
  } finally {
    endTurn(turn);   // every page watching gets [DONE]; the conversation takes a new message again
  }

  function storeAndFinish() {
    // Stopped mid-run (Stop, or the conversation deleted — since #41 a reload no longer stops it): completed tasks are stored as
    // usual, and the task that was running is recorded as stopped — the same shape as a step
    // error — instead of leaving an empty or silently short message.
    if (abortController.signal.aborted && taskRunResults.length < normalizedTasks.length) {
      taskRunResults.push({ text: normalizedTasks[taskRunResults.length].text, error: 'Stopped before this task finished.' });
    }

    // Build combined text for backward-compatible rendering
    const textParts = [];
    for (let i = 0; i < taskRunResults.length; i++) {
      const tr = taskRunResults[i];
      if (tr.subtasks) {
        textParts.push(`### Task ${i + 1}/${normalizedTasks.length}: ${tr.text}`);
        for (const st of tr.subtasks) {
          textParts.push(`#### ${st.text}\n\n${st.result}`);
        }
        if (tr.error) textParts.push(`\n**Error:** ${tr.error}`);
      } else {
        textParts.push(`### Task ${i + 1}/${normalizedTasks.length}: ${tr.text}\n\n${tr.result || ''}`);
        if (tr.error) textParts.push(`\n**Error:** ${tr.error}`);
      }
    }

    const stored = {
      text: textParts.join('\n\n---\n\n'),
      taskRun: taskRunResults,
    };
    conversations.updateMessageContent(conv.id, msgIndex, stored);

    // Auto-title
    const updated = conversations.get(conv.id);
    if (updated && updated.title === 'New conversation') {
      const title = `Tasks: ${normalizedTasks.map(t => t.text).join(', ')}`.slice(0, 120);
      conversations.updateTitle(conv.id, title);
    }
  }
});

// Process one task/subtask step with full tool loop
async function processOneStep(taskText, prev, { systemPrompt, model, fmt = 'json', slotId, abortController, autorun, cite, retain = false, conv, turn, stepLabel, allTasks, parentText = '', step = null }) {
  const { result: prevResult } = prev;
  const savedFiles = [...prev.files];
  console.log(`[task-processor] ${stepLabel}: "${taskText.slice(0, 80)}" | prevResult: ${prevResult ? prevResult.length + ' chars' : 'none'} | savedFiles: ${savedFiles.length}`);

  // Build pipeline-aware system prompt — hide future tasks to prevent working ahead
  const pipelinePreamble = `\n\n## Task Pipeline
You are executing ${stepLabel} in a sequential pipeline of ${allTasks.length} total tasks. Another step will handle the rest — you do NOT know what comes next.

CRITICAL RULES:
- Complete ONLY the current task described below. STOP when it is done. Do NOT anticipate or work on anything beyond what is explicitly asked.
- If previous step output is provided, it contains ALL data gathered so far. USE it directly — do NOT re-fetch or re-search for information already present in the output.
- Produce a thorough, complete, data-rich output. Your output is the ONLY context the next step will receive — include all relevant details, numbers, names, and raw data.
- If your task is to transform, filter, or visualize data — work with the data provided, do not gather new data unless the provided data is clearly insufficient for the task.
- When tools save data to files (CSV, JSON, etc.), ALWAYS include the exact filename in your output (e.g. "Data saved to optionchains_12345.csv"). The next step can read these files via run_python. Prefer referencing saved files over embedding large data in your response.
- For financial/tabular data: save results to file first, then summarize key findings. Include both the filename AND a brief summary so the next step has the file path for detailed processing and the summary for context.`;

  const llmMessages = [{ role: 'system', content: systemPrompt + pipelinePreamble }];

  // Build context sections
  const contextParts = [];
  // Set when the hand-off was clipped: { from, cap, cut, dropped, notice }. Logged, streamed
  // as {context_truncated}, stored on the step's taskRun entry, and spelled out to the model
  // at the top of its previous-output block — a tail marker alone went unnoticed (2026-11-03).
  let contextTruncated = null;
  if (prevResult) {
    const clip = truncatePrevResult(prevResult, MAX_PREV_RESULT_CHARS);
    if (clip.truncated) {
      contextTruncated = { from: clip.from, cap: clip.cap, cut: clip.cut, dropped: clip.dropped, notice: clip.notice };
      console.warn(`[task-processor] ${stepLabel}: ${clip.notice} (MAX_PREV_RESULT_CHARS=${MAX_PREV_RESULT_CHARS})`);
      sendEvent(turn, { context_truncated: contextTruncated });
    }
    contextParts.push(`## Previous Step Output\n\n${clip.text}`);
  }
  if (savedFiles.length > 0) {
    contextParts.push(`## Available Data Files\nThese files were saved by previous steps. Use run_python with pd.read_csv() to access them:\n${savedFiles.map(f => `- **${f.filename}** (from ${f.tool})`).join('\n')}`);
  }
  if (parentText) {
    contextParts.push(`## Parent Task\n${parentText}`);
  }

  const userContent = contextParts.length > 0
    ? `${contextParts.join('\n\n')}\n\n---\n\n## Current Task\n\n${taskText}`
    : taskText;
  // Date/time stamp on the step's user message, not the system prompt — keeps the prefix stable.
  llmMessages.push({ role: 'user', content: `${userContent}\n\n${getDatetimeStamp()}` });

  let accumulatedReasoning = '';
  const toolUses = [];
  // Retain: attach the round's own reasoning as reasoning_content — same helper as conversations.js.
  // Reasoning stays inside the step; prev.result between steps is content only.
  const asAssistant = (content, reasoning) =>
    retain && reasoning ? { role: 'assistant', content, reasoning_content: reasoning } : { role: 'assistant', content };
  const toolCallSigCounts = {};
  const toolCallSigs = new Set();
  let repairRounds = 0;
  let forcedAnswerPrompt = 'You have used all available tool rounds. Provide your best answer now. Do NOT call any tools.';

  // Tracked for route logging only — this loop has no finance guard, unlike conversations.js:467.
  // Records where missingChains/fabricatedGreeks are true but the edge is 'end' ARE the drift.
  const financeEnabled = isToolGroupEnabled('finance');
  let hadChainData = false;
  let hadExpiryCall = false;

  // streamRound — same pattern as conversations.js
  async function streamRound(messages, isToolRound = false) {
    const chunks = model.stream(messages, {
      slotId,
      signal: abortController.signal,
    });
    let content = '';
    let reasoning = '';
    let usage = null;
    let finishReason = null;
    let suppressToolContent = false;
    let toolContentBuffer = '';
    let toolContentFlushed = false;

    for await (const chunk of chunks) {
      if (chunk.choices?.[0]?.finish_reason) finishReason = chunk.choices[0].finish_reason;
      const delta = chunk.choices?.[0]?.delta;
      if (delta?.reasoning_content) {
        accumulatedReasoning += delta.reasoning_content;
        reasoning += delta.reasoning_content;
        sendEvent(turn, { reasoning: delta.reasoning_content });
      }
      if (delta?.content) {
        content += delta.content;
        if (isToolRound && !suppressToolContent) {
          if (/\{"name"\s*:/.test(content) || /<tool_call>|<function\s*=/i.test(content)) {
            suppressToolContent = true;
            toolContentBuffer = '';
          } else if (!toolContentFlushed) {
            toolContentBuffer += delta.content;
            const trimmed = toolContentBuffer.trimStart();
            if (trimmed.length > 30 && !/^\s*[{<]/.test(trimmed)) {
              sendEvent(turn, { tool_content: toolContentBuffer });
              toolContentFlushed = true;
              toolContentBuffer = '';
            }
          } else {
            sendEvent(turn, { tool_content: delta.content });
          }
        }
      }
      const timings = chunk.timings || chunk.usage;
      if (timings) {
        const prompt = timings.prompt_n ?? timings.prompt_tokens ?? 0;
        const predicted = timings.predicted_n ?? timings.completion_tokens ?? 0;
        usage = { prompt_tokens: prompt, completion_tokens: predicted, total_tokens: prompt + predicted };
        const speed = recordTimings(chunk.timings);   // Llama Dashboard; null off llama
        if (speed) usage.speed = speed;
      }
    }

    if (isToolRound && !suppressToolContent && toolContentBuffer) {
      sendEvent(turn, { tool_content: toolContentBuffer });
    }

    return { content, reasoning, usage, finishReason };
  }

  let finalContent = '';
  let lastUsage = null;
  // Context budget — same wall as the chat loop (see conversations.js), with a sharper failure
  // mode: a step that runs out of room returns nothing, and its output IS the next step's only
  // context, so an unguarded overflow poisons everything downstream.
  const ctxLimit = model.contextLimit({ slotId });   // the model's window: llama slot n_ctx, Claude its maxContext (Models)
  const CTX_WIND_DOWN = 0.8;
  let promptTokens = 0;
  let lastFinishReason = null;
  let ctxWindDown = false;

  try {
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      // Out of headroom: trim the oldest tool results and make this round terminal.
      promptTokens = await model.countTokens(llmMessages);
      if (!ctxWindDown && promptTokens > ctxLimit * CTX_WIND_DOWN) {
        ctxWindDown = true;
        // Pass 1 trims results older than the newest three; if the newest are what blew the budget
        // (one 428K-char tree, 2026-11-08) every result is cut to descending caps until the prompt
        // fits under 90% of the slot — otherwise llama-server answers 400 to the wind-down request.
        const fit = await fitToolResultsToContext(llmMessages, { count: (m) => model.countTokens(m), target: ctxLimit * 0.9, trimOld: trimOldToolResults });
        const freed = fit.freed;
        promptTokens = fit.promptTokens;
        if (fit.passes) console.warn(`[task-processor] round ${round + 1}: newest tool results cut too (${fit.passes} pass(es)) to fit the context`);
        console.warn(`[task-processor] ${stepLabel}: prompt hit the context budget — trimmed ${freed} chars of old tool results, now ${promptTokens}/${ctxLimit} tokens, forcing step output`);
        sendEvent(turn, { tool_status: '⚠ Context nearly full — wrapping up this step with the data gathered so far' });
        llmMessages.push({
          role: 'user',
          content: `CONTEXT LIMIT REACHED (${promptTokens} of ${ctxLimit} tokens). This is your LAST round for this step — older tool results above have been trimmed to free room. Write your step output NOW from the data you already have. Do NOT call any tools. Name any file you saved, and state plainly what is missing so the next step can pick it up.`,
        });
      }

      const result = await streamRound(llmMessages, true);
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
        loop: 'pipeline',
        model,
        format: fmt,
        step,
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

      // Wind-down round: whatever came back is this step's output. Tool calls are not executed
      // here — there is no context left to feed their results back into.
      if (ctxWindDown) {
        logRoute('end', 'ctx-budget');
        console.warn(`[task-processor] ${stepLabel}: wind-down round returned ${result.content.length} chars${toolCallsFound.length ? ` (ignoring ${toolCallsFound.length} tool call(s))` : ''}`);
        finalContent = result.content;
        break;
      }

      if (toolCallsFound.length > 0) {
        // Track repeat tool calls
        for (const tc of toolCallsFound) {
          const sig = tc.name + ':' + JSON.stringify(tc.arguments || {});
          if (toolCallSigs.has(sig)) {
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
          const overName = overLimit[0].name;
          const overSig = overName + ':' + JSON.stringify(overLimit[0].arguments || {});
          const overCount = toolCallSigCounts[overSig];
          logRoute('force', 'repeat-limit');

          // Execute remaining allowed tools
          const allowedCalls = toolCallsFound.filter(tc => {
            const sig = tc.name + ':' + JSON.stringify(tc.arguments || {});
            return (toolCallSigCounts[sig] || 0) <= MAX_SAME_TOOL_REPEATS;
          });
          if (allowedCalls.length > 0) {
            const context = buildToolContext(autorun, cite, conv, turn, model);
            const results = await Promise.all(allowedCalls.map(tc => executeTool(tc.name, tc.arguments, context)));
            for (let i = 0; i < allowedCalls.length; i++) {
              toolUses.push({ name: allowedCalls[i].name, result: results[i] });
              sendEvent(turn, { tool_use: { name: allowedCalls[i].name, result: results[i] } });
            }
          }

          llmMessages.push(asAssistant(result.content, result.reasoning));
          llmMessages.push({ role: 'user', content: `Tool "${overName}" called ${overCount} times with identical arguments and is now DISABLED. Provide your final answer NOW using the results you have. Do NOT call any tools.` });
          const forceResult = await streamRound(llmMessages, true);
          if (forceResult.usage) lastUsage = forceResult.usage;
          lastFinishReason = forceResult.finishReason;
          finalContent = stripToolCallBlocks(forceResult.content).replace(/<think>[\s\S]*?<\/think>/g, '').trim();
          break;
        }

        // Cap parallel tool calls — duplicates collapse, dropped calls are named in the results message
        const { kept: cappedCalls, dropped: droppedCalls } = capToolCalls(toolCallsFound, MAX_PARALLEL_TOOLS);
        toolCallsFound.length = 0;
        toolCallsFound.push(...cappedCalls);

        logRoute('tools');
        repairRounds = 0;
        // Execute tools
        const context = buildToolContext(autorun, cite, conv, turn, model);
        const results = await Promise.all(toolCallsFound.map(tc => executeTool(tc.name, tc.arguments, context)));

        // Mirrors conversations.js:453-456 — tracked for route logging, not acted on here
        for (const tc of toolCallsFound) {
          if (tc.arguments?.action === 'optionchains') hadChainData = true;
          if (tc.arguments?.action === 'optionexpiry') hadExpiryCall = true;
        }

        const resultParts = [];
        for (let i = 0; i < toolCallsFound.length; i++) {
          toolUses.push({ name: toolCallsFound[i].name, result: results[i] });
          sendEvent(turn, { tool_use: { name: toolCallsFound[i].name, result: results[i] } });
          resultParts.push(buildToolResultText(toolCallsFound[i].name, results[i]));
        }

        llmMessages.push(asAssistant(result.content, result.reasoning));
        const roundsLeft = MAX_TOOL_ROUNDS - round - 1;
        llmMessages.push({ role: 'user', content: resultParts.join('\n\n') + droppedCallsNote(droppedCalls, MAX_PARALLEL_TOOLS) + `\n\nRounds left: ${roundsLeft}. ${toolFormatReminder(fmt)}` });

      } else {
        // No tool calls — check for unparseable ones. Mirrors conversations.js: the tag test gates
        // both branches so they stay disjoint, and each defect gets the message that fits it.
        const hasApplet = /<applet[\s>]/i.test(result.content);
        const hasToolCallTag = /<tool_call|<invoke[\s>]|<function\s*=/i.test(result.content);
        const unparseable = !hasApplet && (hasToolCallTag || /\{"name"\s*:\s*"/.test(result.content));
        if (unparseable && ++repairRounds > MAX_REPAIR_ROUNDS) {
          console.warn(`[task-loop] ${MAX_REPAIR_ROUNDS} consecutive unparseable tool calls, giving up on tools for this step`);
          logRoute('end', 'repair-limit');
          llmMessages.push(asAssistant(result.content, result.reasoning));
          forcedAnswerPrompt = `Your last ${repairRounds} tool calls could not be parsed and were never executed. Do NOT call any tools. Answer now using only the information already gathered, and say plainly which lookups did not happen.`;
          break;
        }
        if (!hasApplet && !hasToolCallTag && /\{"name"\s*:\s*"/.test(result.content)) {
          logRoute('repair', 'bare-json');
          llmMessages.push(asAssistant(result.content, result.reasoning));
          llmMessages.push({ role: 'user', content: repairMessage(fmt, 'bare-json', result.content) });
          continue;
        }
        if (!hasApplet && hasToolCallTag) {
          logRoute('repair', 'malformed-tag');
          llmMessages.push(asAssistant(result.content, result.reasoning));
          llmMessages.push({ role: 'user', content: repairMessage(fmt, 'malformed-tag', result.content) });
          continue;
        }
        logRoute('end');
        finalContent = result.content;
        break;
      }
    }

    // Force answer if loop exhausted
    if (!finalContent) {
      llmMessages.push({ role: 'user', content: forcedAnswerPrompt });
      promptTokens = await model.countTokens(llmMessages);
      const forced = await streamRound(llmMessages, true);
      if (forced.usage) lastUsage = forced.usage;
      lastFinishReason = forced.finishReason;
      finalContent = forced.content;
    }

    // Clean up final content
    if (finalContent) {
      finalContent = finalContent.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
      finalContent = stripToolCallBlocks(finalContent).trim();
      if (/^\s*\{"name"\s*:/.test(finalContent) && finalContent.replace(/\s/g, '').endsWith('}}')) {
        finalContent = '';
      }
    }

    // A "length" finish means the step ran out of context mid-sentence. Downstream steps read
    // this output as fact, so mark the seam rather than passing a sentence that just stops.
    if (finalContent && lastFinishReason === 'length') {
      // The cap and its setting are the model's own (its Max answer tokens in Models).
      if (model.hitCompletionCap(lastUsage)) {
        console.warn(`[task-processor] ${stepLabel}: output truncated at the per-answer cap (${lastUsage.completion_tokens} generated, ${model.maxCompletionTokensSetting}=${model.maxCompletionTokens})`);
        finalContent += `\n\n---\n⚠ **Step output cut off at the per-answer limit** (${lastUsage.completion_tokens} tokens generated, cap ${model.maxCompletionTokens}). Anything the step had left to say is missing from this output.`;
      } else {
        console.warn(`[task-processor] ${stepLabel}: output truncated at the context limit (${promptTokens}/${ctxLimit} tokens)`);
        finalContent += `\n\n---\n⚠ **Step output cut off at the context limit** (${promptTokens} of ${ctxLimit} tokens). Anything the step had left to say is missing from this output.`;
      }
    }

    // Extract saved filenames from tool results
    const stepFiles = [];
    for (const tu of toolUses) {
      try {
        const parsed = JSON.parse(tu.result);
        if (parsed._autoSaved && parsed.savedFile?.filename) {
          stepFiles.push({ filename: parsed.savedFile.filename, tool: tu.name, note: parsed._note || '' });
        }
      } catch {}
    }

    // No output, no exception: the prompt filled the slot (llama-server answers 200 with an
    // empty message and finish_reason "length"), or the safety strip removed content that was
    // only a bare tool call. This step's output is the next step's ONLY context, so an empty
    // one is a pipeline failure, not a quiet pass-through — stop and say why.
    if (!finalContent) {
      const detail = lastFinishReason === 'length'
        ? `prompt reached ${promptTokens} of ${ctxLimit} tokens — no room left to write it`
        : 'the model returned no content';
      const errMsg = `Step produced no output after ${toolUses.length} tool call(s): ${detail}. The next step would have received nothing, so the pipeline stopped here.${stepFiles.length ? ` Files saved by this step are still on disk: ${stepFiles.map(f => f.filename).join(', ')}.` : ''}`;
      console.warn(`[task-processor] ${stepLabel}: ${errMsg}`);
      return { error: errMsg, content: '', usage: lastUsage, contextTokens: stepContext(), toolUses, savedFiles: stepFiles, reasoning: accumulatedReasoning, contextTruncated };
    }

    // Stream final content for this step
    console.log(`[task-processor] step done: "${taskText.slice(0, 40)}" → ${finalContent.length} chars`);
    sendEvent(turn, { content: finalContent });

    return { content: finalContent, usage: lastUsage, contextTokens: stepContext(), toolUses, savedFiles: stepFiles, reasoning: accumulatedReasoning, contextTruncated };

  } catch (err) {
    if (err.name === 'AbortError') throw err;
    return { error: err.message || 'LLM request failed', content: '', usage: lastUsage, contextTokens: stepContext(), toolUses, savedFiles: [], contextTruncated };
  }

  // Context this step ended with: last measured prompt + tokens generated in that round.
  function stepContext() {
    if (promptTokens > 0) return promptTokens + (lastUsage?.completion_tokens || 0);
    return lastUsage?.total_tokens || 0;
  }
}

function buildToolContext(autorun, cite, conv, turn, model) {
  return {
    conversationId: conv.id,
    model,   // the run's model (mail's picture action asks it whether it sees images)
    session: conv.session || null,
    autorun,
    cite,
    confirmFn: (command, options) => {
      const asked = askApproval(turn, confirmPayload(command, options));
      return requestConfirmation(conv.id, command, options).finally(asked);
    },
  };
}

function buildToolResultText(toolName, result) {
  try {
    const parsed = JSON.parse(result);
    if (parsed._autoSaved && parsed.savedFile) {
      const { _markdown, ...summary } = parsed;
      return `Tool "${toolName}" result: ${JSON.stringify(summary)}`;
    }
    if (parsed._markdown) {
      const { _markdown, ...summary } = parsed;
      const mdLines = _markdown.split('\n');
      let truncatedMd = _markdown;
      const dataRowStart = mdLines.findIndex(l => l.startsWith('|')) + 2;
      if (dataRowStart > 1) {
        const dataRows = mdLines.slice(dataRowStart).filter(l => l.startsWith('|'));
        if (dataRows.length > 30) {
          truncatedMd = mdLines.slice(0, dataRowStart + 30).join('\n') + `\n... (${dataRows.length - 30} more rows)`;
        }
      }
      return truncatedMd + (Object.keys(summary).length ? '\n\n' + JSON.stringify(summary) : '');
    }
    if (parsed._images || parsed._rateMap || parsed._diff || parsed._citeWarnings || parsed._modelImages) {
      const { _images, _rateMap, _diff, _citeWarnings, _modelImages, ...rest } = parsed; // a pipeline step does not receive pictures; the page still shows them
      if (_modelImages) rest.youSeeIt = false;
      if (_images) rest.imageCount = Array.isArray(_images) ? _images.length : 0;
      if (_rateMap) rest.rateCount = Object.keys(_rateMap).length;
      return `Tool "${toolName}" result: ${JSON.stringify(rest)}`;
    }
    if (parsed.error) {
      return `⚠ TOOL ERROR — "${toolName}" FAILED: ${parsed.error}. You MUST acknowledge this error to the user. Do NOT report success.`;
    }
    if (parsed.denied) {
      return `⚠ DENIED — "${toolName}": ${parsed.message}. The operation was NOT performed.`;
    }
  } catch {}
  return `Tool "${toolName}" result: ${result}`;
}

function addUsage(total, usage) {
  if (!usage) return;
  total.prompt_tokens += usage.prompt_tokens || 0;
  total.completion_tokens += usage.completion_tokens || 0;
  total.total_tokens += usage.total_tokens || 0;
  // Speed is not summed: the top bar shows the most recent step's last round, like the chat loop
  if (usage.speed) total.speed = usage.speed;
}

export default router;
