import { clampToolTimeout } from './services/shellRun.js';
import { clampChatRounds } from './services/chatLimits.js';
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
  // Where the server listens: loopback only unless HOST says otherwise (services/localGuard.js).
  host: process.env.HOST?.trim() || '127.0.0.1',
  // The models (llama-server addresses, Claude models, their keys and limits) are not here: they are
  // in `.models`, edited in the Models menu (services/models/store.js). 2026-12-13: LLAMA_URL,
  // LLAMA_MAX_*, CLAUDE_* and LLM_BACKEND are moved there from .env once, at the first start.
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
  // The chat's tool rounds in one turn (1–100, default 20); agents have their own maxRounds
  chatMaxToolRounds: clampChatRounds(process.env.CHAT_MAX_TOOL_ROUNDS),
  terminal: process.env.TERMINAL || '',
  etrade: {
    consumerKey: process.env.ETRADE_CONSUMER_KEY || '',
    consumerSecret: process.env.ETRADE_CONSUMER_SECRET || '',
    sandbox: process.env.ETRADE_SANDBOX === 'true',
  },
};
