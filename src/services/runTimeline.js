/**
 * #20 (2026-12-14): one conversation's agent runs as one timeline — who called whom with which
 * brief, each test and its result, each commit, each refused or timed-out command, what came into
 * the project, and how each run ended — in time order, indented by who called whom.
 *
 * Why: reading a run meant joining three logs by hand, and the tool log's order misleads (it writes
 * an `agent` call when it ENDS): live reading of runb01 went wrong twice. The run records already
 * hold everything, each run with its real task and its events; this only lays them out. Pure.
 *
 * Entry: { at, runId, agent, depth, kind, text, detail? }
 *   kind: start | test | commit | refused | timeout | brought | end
 */

const BRIEF_CHARS = 300;
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const hms = (iso) => `${String(iso).slice(11, 19)}Z`;
const dayOf = (iso) => String(iso).slice(0, 10);

/**
 * A tool result as the run record keeps it. A long one is cut at 4,000 characters ("… [N chars]") and
 * no longer parses: its leading fields (command, exitCode, passed, error, timedOut) are read from the
 * text — they come first — and stdout from what is left.
 */
export function parse(result) {
  const s = String(result ?? '');
  try { return JSON.parse(s); } catch {}
  const str = (k) => { const m = new RegExp(`"${k}":"((?:[^"\\\\]|\\\\.)*)"`).exec(s); if (!m) return undefined; try { return JSON.parse(`"${m[1]}"`); } catch { return m[1]; } };
  const num = (k) => { const m = new RegExp(`"${k}":(-?\\d+)`).exec(s); return m ? Number(m[1]) : undefined; };
  const bool = (k) => { const m = new RegExp(`"${k}":(true|false)`).exec(s); return m ? m[1] === 'true' : undefined; };
  const out = { command: str('command'), exitCode: num('exitCode'), passed: bool('passed'), error: str('error'), timedOut: bool('timedOut') };
  const so = /"stdout":"((?:[^"\\]|\\.)*)/.exec(s.replace(/… \[\d+ chars\]$/, ''));
  if (so) { try { out.stdout = JSON.parse(`"${so[1].replace(/\\$/, '')}"`); } catch { out.stdout = so[1]; } }
  return Object.values(out).some(v => v !== undefined) ? out : null;
}

/** The line of a test's output that says how it went: the last one naming a pass, fail or error; else the last line. */
export function testLine(out) {
  const lines = String(out || '').split('\n').map(l => l.trim()).filter(Boolean);
  const said = [...lines].reverse().find(l => /\b(pass(ed|es)?|fail(ed|ures?|s)?|errors?|ok|not ok|tests?)\b/i.test(l));
  return clip(said || lines.at(-1) || '', 160);
}

/** One tool_use event → a timeline entry, or null for the calls that are not milestones. */
function eventEntry(e) {
  // A result the run record dropped keeps a brief (agentRuns.briefOf): read that. With neither,
  // say so — never read an absent result as a failure (2026-12-15: a passing test showed "failed").
  const r = e.result != null ? parse(e.result) : e.brief ? { ...e.brief, stdout: e.brief.head } : null;
  if (!r && e.result == null) {
    if (e.name === 'source_test') return { kind: 'test', text: `test${e.args?.path ? ` ${e.args.path}` : ''} → result not kept` };
    if (e.name === 'source_git' && /^commit\b/.test(oneLine(e.args?.command ?? ''))) return { kind: 'commit', text: `commit (result not kept): ${clip(oneLine(e.args.command), 120)}` };
    return null;
  }
  const cmd = oneLine(e.args?.command ?? '');
  if (e.name === 'source_test') {
    if (r?.error) return { kind: 'test', text: `test could not run: ${clip(oneLine(r.error), 160)}` };
    const passed = r?.passed ?? (r?.exitCode === 0);
    // `unchanged`: the last result handed back, nothing was run (testRerun.js). Said, so that two
    // such lines are not read as two failing runs (2026-12-25, tmp1: "failed" twice, one second apart).
    const how = (passed ? 'passed' : `failed${r?.exitCode != null ? ` (exit ${r.exitCode})` : ''}`) + (r?.unchanged ? ', not run again (nothing changed in the folder)' : '');
    const line = passed || r?.unchanged ? '' : testLine(`${r?.stdout || ''}\n${r?.stderr || ''}`);
    return { kind: 'test', text: `test ${r?.command || e.args?.path || ''} → ${how}${line ? `: ${line}` : ''}`.replace(/\s+→/, ' →') };
  }
  if (e.name === 'source_git' && /^commit\b/.test(cmd) && r && !r.error && r.exitCode === 0) {
    const m = /\[[^\]\s]+ ([0-9a-f]{6,})\] (.*)/.exec(r.stdout || '');
    return { kind: 'commit', text: m ? `commit ${m[1]} "${clip(m[2], 120)}"` : `commit: ${clip(cmd, 120)}` };
  }
  if (/^Blocked:/.test(String(r?.error || ''))) return { kind: 'refused', text: `refused: ${clip(cmd || e.name, 100)} — ${clip(oneLine(r.error).replace(/^Blocked: agent "[^"]*" /, ''), 140)}` };
  if (r?.timedOut) return { kind: 'timeout', text: `timed out: ${clip(cmd || e.name, 140)}` };
  return null;
}

/**
 * The timeline of `runs` (full run records, any order). → entries in time order. Runs whose caller
 * is not among them (the chat) are at depth 0; a member or a Before/After one deeper than its caller.
 */
export function runTimeline(runs = []) {
  const byId = new Map(runs.map(r => [r.id, r]));
  const depthOf = (r, seen = new Set()) => {
    const p = r.parentRunId && byId.get(r.parentRunId);
    if (!p || seen.has(p.id)) return 0;
    seen.add(r.id);
    return depthOf(p, seen) + 1;
  };
  const out = [];
  for (const r of runs) {
    if (!r.startedAt) continue;
    const t0 = Date.parse(r.startedAt);
    const depth = depthOf(r);
    const parent = r.parentRunId ? byId.get(r.parentRunId) : null;
    const base = { runId: r.id, agent: r.agent, depth };
    const by = r.stage ? `${r.stage} ${r.stageOf || parent?.agent || 'an agent'}` : parent ? `called by ${parent.agent}` : 'called by the chat';
    const brief = String(r.task || '');
    out.push({ ...base, at: r.startedAt, kind: 'start', text: `${r.agent} started (${by}): ${clip(oneLine(brief), BRIEF_CHARS)}`, detail: brief });
    for (const e of r.events || []) {
      const at = new Date(t0 + (e.t || 0)).toISOString();
      if (e.type === 'tool_use') {
        const x = eventEntry(e);
        if (x) out.push({ ...base, at, ...x });
      } else if (e.type === 'status' && /came into the project|Report only|nothing applied|changed nothing in the project|could not be brought/i.test(e.text || '')) {
        out.push({ ...base, at, kind: 'brought', text: oneLine(e.text) });
      }
    }
    if (r.status !== 'running') {
      const end = r.durationMs != null ? new Date(t0 + r.durationMs).toISOString() : r.startedAt;
      const how = r.ended === 'answer' ? 'answered' : `ended: ${r.ended || r.status}`;
      const answer = String(r.answer || '');
      out.push({
        ...base, at: end, kind: 'end',
        text: `${r.agent} ${how} after ${r.rounds ?? 0} rounds, ${r.toolCalls ?? 0} tool calls${r.failedCalls ? ` (${r.failedCalls} failed)` : ''}${r.error ? ` — ${clip(oneLine(r.error), 160)}` : ''}${answer ? `: ${clip(oneLine(answer), 200)}` : ''}`,
        ...(answer ? { detail: answer } : {}),
      });
    } else {
      out.push({ ...base, at: new Date(t0 + (r.elapsedMs || 0)).toISOString(), kind: 'running', text: `${r.agent} still running: round ${r.rounds ?? 0}, ${r.toolCalls ?? 0} tool calls` });
    }
  }
  // Time order; at the same moment a start before its own events, an end after them.
  const rank = { start: 0, running: 2, end: 3 };
  return out.sort((a, b) => a.at.localeCompare(b.at) || (rank[a.kind] ?? 1) - (rank[b.kind] ?? 1));
}

const MARK = { start: '▶', test: '·', commit: '·', refused: '!', timeout: '!', brought: '·', end: '■', running: '…' };

/**
 * The timeline as plain text, one line per entry, indented by depth. Times are UTC and say so on
 * every line (`22:22:20Z`), and a line `── 2026-12-25 (UTC) ──` starts each day. Pure.
 * Why (2026-12-24, tmp1): the times were bare `HH:MM:SS`. The Supervisor, told the logs are UTC but
 * reading the last 40 lines beside git's `-0500` commit times, took "22:22:20" for local time and
 * reported the last run five hours late; and a run that went past midnight UTC (22:22 → 03:47) read
 * as a jump back in time. The mark is on each line because readers take the end of the text (`tail`).
 * The page shows the entries in the browser's local time instead (agents-panel.js).
 */
export function timelineText(entries = []) {
  const out = [];
  let day = null;
  for (const e of entries) {
    if (dayOf(e.at) !== day) { day = dayOf(e.at); out.push(`── ${day} (UTC) ──`); }
    out.push(`${hms(e.at)} ${'  '.repeat(e.depth)}${MARK[e.kind] || '·'} ${e.kind === 'start' || e.kind === 'end' || e.kind === 'running' ? '' : `${e.agent} · `}${e.text}`);
  }
  return out.join('\n');
}
