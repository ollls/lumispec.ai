import { clampToolTimeout } from './services/shellRun.js';
import { config as dotenvConfig } from 'dotenv';
import { existsSync } from 'fs';
import { startFolder } from './services/projects.js';

if (!existsSync('.env')) {
  console.error('Error: .env file not found.');
  console.error('Run: cp .env.example .env');
  console.error('Then edit .env with your settings.');
  process.exit(1);
}

dotenvConfig();

export default {
  port: parseInt(process.env.PORT || '3000', 10),
  llama: {
    baseUrl: process.env.LLAMA_URL || 'http://localhost:8080',
    maxContextTokens: parseInt(process.env.LLAMA_MAX_CONTEXT || '131072', 10),
    // Per-answer cap on generated tokens (reasoning + content) for every streaming completion.
    // 0 disables. A single answer used to be allowed to run to the context wall: on 2026-11-07
    // one round generated ~30K tokens over 3.5 minutes before its first tool call.
    maxCompletionTokens: parseInt(process.env.LLAMA_MAX_COMPLETION_TOKENS || '24576', 10),
  },
  pipeline: {
    // Chars of the previous step's output a task-pipeline step is allowed to receive.
    // Absolute, not derived from n_ctx: raising --ctx-size does NOT raise this.
    maxPrevResultChars: parseInt(process.env.MAX_PREV_RESULT_CHARS || '32000', 10),
  },
  chromePath: process.env.CHROME_PATH || '',
  browserSearch: {
    // Optional shared secret the Chrome extension must send as ?token= on /ws/browser
    token: process.env.BROWSER_SEARCH_TOKEN || '',
    // How long a search / fetch waits for the extension before falling back (ms)
    timeoutMs: parseInt(process.env.BROWSER_SEARCH_TIMEOUT_MS || '25000', 10),
    // Optional browser executable the Install helper launches for chrome://extensions
    // (default: first of google-chrome, chromium, brave-browser, microsoft-edge found on PATH)
    browserCommand: process.env.BROWSER_SEARCH_BROWSER || '',
  },
  tavily: {
    apiKey: process.env.TAVILY_API_KEY || '',
  },
  keiro: {
    apiKey: process.env.KEIRO_API_KEY || '',
    baseUrl: process.env.KEIRO_BASE_URL || 'https://kierolabs.space/api',
  },
  python: {
    venvPath: process.env.PYTHON_VENV || '',
  },
  liteapi: {
    apiKey: process.env.LITEAPI_KEY || '',
  },
  claude: {
    apiKey: process.env.CLAUDE_API_KEY || '',
    model: process.env.CLAUDE_MODEL || 'claude-sonnet-5-5',
    maxTokens: parseInt(process.env.CLAUDE_MAX_TOKENS || '8192', 10),
    // The context budget on Claude (the tool loops wind down at 80% of it). The models take far
    // more (1M on current ones); this bounds what one long tool run sends — and pays — per round.
    maxContext: parseInt(process.env.CLAUDE_MAX_CONTEXT || '200000', 10),
    // Prompt caching (services/models/claude.js withPromptCache): on unless CLAUDE_PROMPT_CACHE=0.
    promptCache: process.env.CLAUDE_PROMPT_CACHE !== '0',
  },
  llm: {
    backend: process.env.LLM_BACKEND || 'llama', // 'llama' or 'claude'
  },
  routeLog: process.env.ROUTE_LOG === '1',
  // Tool-call syntax the system prompt asks for (services/toolFormat.js): 'auto' (default) reads the
  // loaded model's chat template from llama-server's /props; 'json' or 'xml' forces one.
  toolCallFormat: process.env.TOOL_CALL_FORMAT || 'auto',
  // LLM review of every template saved via "Save as Template" (services/templateReview.js).
  // On by default; TEMPLATE_AUTO_REVIEW=0 keeps saves raw (the ⚡ button still reviews on demand).
  templateAutoReview: process.env.TEMPLATE_AUTO_REVIEW !== '0',
  obsidian: {
    // Optional vault path; overrides the vault picked on the Obsidian plugin card and the
    // registry lookup (for a vault on a share, or a server without Obsidian installed)
    vault: process.env.OBSIDIAN_VAULT || '',
  },
  location: process.env.LOCATION || '',
  // The folder the chat works in: the one last chosen (data/projects.json) while it exists, else
  // SOURCE_DIR. `envSourceDir` stays what .env says: source_project "reset" goes back to it.
  sourceDir: startFolder(process.env.SOURCE_DIR || ''),
  envSourceDir: process.env.SOURCE_DIR || '',
  sourceTest: process.env.SOURCE_TEST || '',
  // Seconds one source_run / source_test / run_python call may take before it is ended (10–600)
  toolTimeoutSec: clampToolTimeout(process.env.TOOL_TIMEOUT_SEC),
  terminal: process.env.TERMINAL || '',
  etrade: {
    consumerKey: process.env.ETRADE_CONSUMER_KEY || '',
    consumerSecret: process.env.ETRADE_CONSUMER_SECRET || '',
    sandbox: process.env.ETRADE_SANDBOX === 'true',
  },
};
