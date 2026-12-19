import { writeFile, unlink } from 'fs/promises';
import { join, resolve } from 'path';
import { spawn } from 'child_process';
import config from '../config.js';
import { fixPythonBooleans, fixEscapedNewlines, tagLineCount } from './index.js';
import { clipOutput, OUTPUT_MAX_CHARS, STDERR_MAX_CHARS } from '../services/toolResultLimits.js';
import { killTree, track, describeTimeout } from '../services/shellRun.js';
import { findLlamaStop, llamaStopWarning, LLAMA_STOP_DENIED } from '../services/llamaGuard.js';
import { findMailboxAccess, mailboxWarning, MAILBOX_DENIED } from '../services/mailGuard.js';
import { getPythonEnv, toolEnv, missingModuleHint, pythonEnvPromptLine } from '../services/pythonEnv.js';

// Which Python (services/pythonEnv.js): PYTHON_VENV's interpreter, or python3 on PATH. Probed once.
const pythonEnv = () => getPythonEnv(config.python.venvPath);

const PROMPT = `## Code Execution
- You are a LOCAL assistant running on the user's machine. You have real shell access via the source_run tool. When the user asks you to run commands, install packages, list files, or perform any shell operation — use source_run. NEVER say you cannot run commands or don't have access to the user's system.
- You are running on the local llama-server. NEVER stop, kill or restart it, and never free its GPU memory, from a tool (pkill, kill, systemctl, a script that does it): the answer you are writing cannot be finished without it. For work that needs the GPU to itself or takes longer than ${describeTimeout(config.toolTimeoutSec)} (benchmarking other models, long builds), write the script, give the user the exact command to run, and read its output in a later turn.
- run_python code quality — MANDATORY rules:
  1. FORBIDDEN: iterrows(), itertuples(), for-loops over DataFrame rows, iloc[0] inside loops. Use ONLY vectorized pandas: groupby().agg(), merge(), df[condition]['col'].sum(). Any script using iterrows WILL FAIL.
  2. Keep scripts under 40 lines. One task per script.
  3. Pick ONE output: print() a short summary OR save a file. Not both.
  4. Before submitting: mentally verify every string literal, bracket, quote, and f-string brace. A syntax error wastes an entire tool round.
- run_python error handling: If a script fails, DO NOT retry with the same approach. First run a small diagnostic script (e.g. print columns, print dtypes, print first row) to understand the data, then fix the actual issue. Maximum 1 retry after diagnosis.
- WHEN TO USE run_python vs direct answer: USE run_python for: any calculation involving more than 3 numbers, aggregations (sum, avg, count, group-by), data with more than 10 rows, date math, filtering/sorting data, or any question where getting the wrong number would be harmful. ANSWER DIRECTLY for: single value lookups, qualitative questions, comparing 2-3 values, or explaining what data means. RULE OF THUMB: if you need to count, sum, or iterate — use Python. Never do mental math on financial data.`;

export default {
  group: 'execution',
  routing: [],
  // The interpreter line is resolved per prompt build from the cached probe (first build probes).
  prompt: () => `${PROMPT}\n${pythonEnvPromptLine(pythonEnv())}`,
  tools: {
    run_python: {
      description: 'Execute a Python script in the source project directory. Requires user approval. Requires "code" (Python source). The script runs in the current source project directory (same as source_read/source_write).\n\nOutput rules:\n- Quick answers (single number, short list, yes/no) → print() to console.\n- Reports, tables, formatted results → print() a summary.\n- ALWAYS print() something so the user sees immediate feedback.\n- Keep scripts concise. Use pandas for CSV processing when appropriate.',
      parameters: { code: 'string' },
      execute: async ({ code }, context) => {
        const t0 = Date.now();
        const elapsed = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
        if (!code?.trim()) return { error: 'code is required' };
        if (!context?.confirmFn) return { error: 'No confirmation channel available' };

        let approved = true;
        // Stopping llama-server ends the turn that asked for it: always the user's call, Autorun or not
        const stop = await findLlamaStop(code, { scripts: false });
        const mailbox = stop ? null : await findMailboxAccess(code, { scripts: false });
        if (stop) {
          approved = await context.confirmFn(`${llamaStopWarning(stop)}\n\nPython script:\n${code}`);
          if (!approved) return { denied: true, message: LLAMA_STOP_DENIED };
        } else if (mailbox) {
          // The mailbox is reached through the mail tool only: a script that signs in by itself always asks
          approved = await context.confirmFn(`${mailboxWarning(mailbox)}\n\nPython script:\n${code}`);
          if (!approved) return { denied: true, message: MAILBOX_DENIED };
        } else if (context.autorun) {
          console.log(`[run_python] autorun enabled, skipping confirmation (${elapsed()})`);
        } else {
          console.log(`[run_python] requesting user confirmation...`);
          approved = await context.confirmFn(`Python script:\n${code}`);
          console.log(`[run_python] confirmation ${approved ? 'approved' : 'denied'} (${elapsed()})`);
        }
        if (!approved) return { denied: true, message: 'User denied Python execution.' };

        code = fixPythonBooleans(code);
        // Fix double-escaping: LLM sometimes produces a backslash + real newline
        code = fixEscapedNewlines(code);

        const projectDir = resolve(context?.projectDir || config.sourceDir || process.env.HOME);   // an agent's own folder first
        const tmpFile = join(projectDir, '.tmp_script.py');
        await writeFile(tmpFile, code, 'utf-8');

        const env = pythonEnv();
        if (env.kind === 'missing') { await unlink(tmpFile).catch(() => {}); return { error: `No Python interpreter: ${env.note}` }; }
        const pythonBin = env.bin;
        console.log(`[run_python] spawning: ${pythonBin} ${tmpFile} cwd=${projectDir} (timeout=${config.toolTimeoutSec}s) (${elapsed()})`);
        const TIMEOUT_MS = config.toolTimeoutSec * 1000;
        const { exitCode, stdout, stderr, timedOut } = await new Promise((resolve) => {
          let out = '', err = '', resolved = false;
          const finish = (result) => { if (!resolved) { resolved = true; resolve(result); } };
          // Own process group, so the timeout ends the script AND whatever it started (services/shellRun.js)
          const proc = track(spawn(pythonBin, [tmpFile], {
            cwd: projectDir,
            env: toolEnv(env), // the venv "activated": PATH + VIRTUAL_ENV, so subprocess calls see it too
            stdio: ['ignore', 'pipe', 'pipe'],
            detached: process.platform !== 'win32',
          }));
          const killTimer = setTimeout(() => {
            console.warn(`[run_python] TIMEOUT after ${TIMEOUT_MS / 1000}s — killing pid ${proc.pid}`);
            killTree(proc, 'SIGKILL');
            finish({ exitCode: 137, stdout: out, stderr: err + `\n[run_python] Process killed: exceeded ${config.toolTimeoutSec}s timeout`, timedOut: true });
          }, TIMEOUT_MS);
          proc.stdout.on('data', (d) => { if (out.length < 2 * 1024 * 1024) out += d; });
          proc.stderr.on('data', (d) => { if (err.length < 2 * 1024 * 1024) err += d; });
          proc.on('close', (code) => { clearTimeout(killTimer); finish({ exitCode: code ?? 1, stdout: out, stderr: err, timedOut: false }); });
          proc.on('error', (e) => { clearTimeout(killTimer); finish({ exitCode: 1, stdout: '', stderr: e.message, timedOut: false }); });
        });
        console.log(`[run_python] process exited: code=${exitCode} timedOut=${timedOut} stdout=${stdout.length}B stderr=${stderr.length}B (${elapsed()})`);
        await unlink(tmpFile).catch(() => {});

        const result = { exitCode, stdout: tagLineCount(stdout, OUTPUT_MAX_CHARS) };
        if (timedOut) result.timedOut = true;
        if (stderr) result.stderr = clipOutput(stderr, STDERR_MAX_CHARS);
        // A missing module gets the install command for THIS interpreter, so the model does not guess at pip
        const hint = missingModuleHint(stderr, env);
        if (hint) result.hint = hint;
        console.log(`[run_python] done (${elapsed()})`);
        return result;
      },
    },
  },
};
