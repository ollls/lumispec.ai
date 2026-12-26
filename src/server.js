import { killActive } from './services/shellRun.js';
import express from 'express';
import { fileURLToPath } from 'url';
import { dirname, join, resolve, extname } from 'path';
import { exec } from 'child_process';
import { stat, readdir } from 'fs/promises';
import { createReadStream, existsSync } from 'fs';
import config from './config.js';
import { projectTest, switchProject, agentsNote } from './tools/plugin-source.js';
import { saveTest } from './services/projects.js';
import conversationRoutes from './routes/conversations.js';
import slotRoutes from './routes/slots.js';
import healthRoutes from './routes/health.js';
import promptRoutes from './routes/prompts.js';
import toolRoutes from './routes/tools.js';
import templateRoutes from './routes/templates.js';
import sessionRoutes from './routes/sessions.js';
import taskRoutes from './routes/tasks.js';
import { noteRunFlags } from './services/runFlags.js';
import taskProcessorRoutes from './routes/taskProcessor.js';
import pluginRoutes from './routes/plugins.js';
import llamaRoutes from './routes/llama.js';
import agentRoutes, { closeEventStreams } from './routes/agents.js';
import modelRoutes from './routes/models.js';
import supervisorRoutes from './routes/supervisor.js';
import { retireAppWideAgents } from './services/agents.js';
import slots from './services/slots.js';
import browserBridge from './services/browserBridge.js';
import { getImage } from './services/toolImages.js';
import { loadPlugins } from './services/tools.js';
import { clientFor, openModelStore, scrubKeys } from './services/models/index.js';
import { installLogScrub } from './services/logScrub.js';
import { localGuard, isLoopbackName } from './services/localGuard.js';
import { seedDataDefaults } from './services/dataDefaults.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// No API key in the terminal or a saved log, whatever prints it (services/logScrub.js).
installLogScrub(scrubKeys);

// Prompts, templates, sessions and tasks start as copies of defaults/ (services/dataDefaults.js).
{
  const seeded = seedDataDefaults();
  if (seeded.length) console.log(`[data] started ${seeded.map(n => `data/${n}`).join(', ')} from defaults/`);
}

// The models and their keys: `.models` (the Models menu), or — on the first start after the update
// — the LLAMA_* / CLAUDE_* / LLM_BACKEND lines of .env, moved there once. Before anything answers.
try {
  const models = openModelStore().status();
  if (models.migratedFrom.length) console.log(`[models] moved ${models.migratedFrom.join(', ')} from .env to .models`);
  else if (!models.saved) console.log('[models] no .models yet: llama-server on http://localhost:8080 until one is set up in the Models menu');
  for (const w of models.warnings) console.warn(`[models] ${w}`);
  for (const p of models.problems) console.error(`[models] ${p} — the Models menu will not save until .models is fixed by hand`);
} catch (err) {
  console.error(`[models] .models could not be opened (${err.message}); running on the defaults`);
}

const app = express();

// Loopback names only, and no state change from another site (services/localGuard.js): first, so it
// covers the pages, the API and the applets alike.
app.use(localGuard({ bindHost: config.host }));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(join(__dirname, 'public')));

// Flags of a turn that tools read but the loops do not carry (Unattended): noted before either turn route runs.
app.post(['/api/conversations/:id/messages', '/api/conversations/:id/tasks'], noteRunFlags);

// The turns in flight (their SSE responses), so a shutdown knows when the browser bridge may close:
// it stays up for a running turn's searches, and no longer than that.
const turnsInFlight = new Set();
let onTurnsDone = null;
app.post(['/api/conversations/:id/messages', '/api/conversations/:id/tasks'], (req, res, next) => {
  turnsInFlight.add(res);
  res.on('close', () => { turnsInFlight.delete(res); onTurnsDone?.(); });
  next();
});
app.use('/api/conversations', conversationRoutes);
app.use('/api/slots', slotRoutes);
app.use('/api/health', healthRoutes);
app.use('/api/prompts', promptRoutes);
app.use('/api/tools', toolRoutes);
app.use('/api/templates', templateRoutes);
app.use('/api/sessions', sessionRoutes);
app.use('/api/tasks', taskRoutes);
app.use('/api/conversations', taskProcessorRoutes);
app.use('/api/plugins', pluginRoutes);
app.use('/api/llama', llamaRoutes);
app.use('/api/agents', agentRoutes);
app.use('/api/models', modelRoutes);
app.use('/api/supervisor', supervisorRoutes);

// Serve project directory files (follows source_project switches)
app.use('/files', (req, res, next) => {
  if (!config.sourceDir) return res.status(404).json({ error: 'No source directory configured' });
  express.static(resolve(config.sourceDir))(req, res, next);
});

// List data files in source directory (optionally filtered by substring in ?match=)
app.get('/api/files', async (_req, res) => {
  if (!config.sourceDir) return res.status(404).json({ error: 'No source directory configured' });
  try {
    const dir = resolve(config.sourceDir);
    const entries = await readdir(dir);
    // Only expose data files, not directories or sensitive files
    const dataExts = new Set(['.csv', '.json', '.html', '.txt', '.md', '.png', '.jpg', '.svg']);
    const hidden = new Set(['.env', '.env.example', '.claudeignore', 'package-lock.json']);
    let files = entries.filter(f => {
      if (f.startsWith('.') || hidden.has(f)) return false;
      const ext = f.slice(f.lastIndexOf('.'));
      return dataExts.has(ext);
    });
    // Case-insensitive: templates ask for ?match=AMD while the files are amd_intraday.json (2026-11-06)
    const match = String(_req.query.match || '').toLowerCase();
    if (match) files = files.filter(f => f.toLowerCase().includes(match));
    res.json(files.sort());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Proxy Yahoo Finance chart data for applets (their iframes can't hit Yahoo directly —
// no CORS headers). Only the chart endpoint, whitelisted ranges, GET only.
app.get('/api/yahoo', async (req, res) => {
  const symbol = String(req.query.symbol || '').trim();
  const range = String(req.query.range || '2y');
  const interval = String(req.query.interval || '1d');
  if (!/^[A-Za-z^.=]{1,12}$/.test(symbol)) return res.status(400).json({ error: 'Invalid symbol' });
  if (!/^(1d|5d|1mo|3mo|6mo|1y|2y|5y|10y|max)$/.test(range)) return res.status(400).json({ error: 'Invalid range' });
  if (!/^(1d|1wk|1mo)$/.test(interval)) return res.status(400).json({ error: 'Invalid interval' });
  try {
    const url = 'https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(symbol) +
      '?range=' + range + '&interval=' + interval;
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36' } });
    const body = await r.text();
    res.status(r.status).type('application/json').send(body);
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// A picture a tool handed to the chat (services/toolImages.js): memory only, random token, images only
app.get('/api/tool-image/:file', (req, res) => {
  const img = getImage(req.params.file);
  if (!img) return res.status(404).type('text/plain').send('This picture is no longer kept (two hours, or the app restarted). Ask for it again.');
  res.set({ 'Content-Type': img.mimeType, 'Content-Length': img.buffer.length, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline' });
  res.end(img.buffer);
});

// The project folder's test command and where it comes from (project / env / detected / null).
// projectMd: the folder has a PROJECT.md (the chat's PROJECT.md toggle is shown only then).
const projectInfo = () => (config.sourceDir ? { test: projectTest(config.sourceDir), projectMd: existsSync(join(config.sourceDir, 'PROJECT.md')) } : { test: { command: null, source: null }, projectMd: false });

app.get('/api/config', (_req, res) => {
  res.json({ location: config.location, terminal: !!config.terminal, sourceDir: config.sourceDir || '', project: projectInfo() });
});

// Set (or with an empty `test` remove) the current project folder's test command: any shell command.
app.post('/api/config/project-test', (req, res) => {
  if (!config.sourceDir) return res.status(400).json({ error: 'No project folder is set.' });
  try {
    saveTest(config.sourceDir, req.body?.test ?? '');
    res.json({ sourceDir: config.sourceDir, project: projectInfo() });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

app.post('/api/config/source-dir', async (req, res) => {
  const { path: targetPath } = req.body;
  if (!targetPath?.trim()) return res.status(400).json({ error: 'path is required' });
  const expanded = targetPath.startsWith('~') ? targetPath.replace('~', process.env.HOME || '') : targetPath;
  const full = resolve(expanded);
  try {
    const s = await stat(full);
    if (!s.isDirectory()) return res.status(400).json({ error: `Not a directory: ${full}` });
  } catch (err) {
    if (err.code === 'ENOENT') return res.status(400).json({ error: `Directory not found: ${full}` });
    return res.status(500).json({ error: err.message });
  }
  const prev = config.sourceDir;
  switchProject(full);
  res.json({ switched: true, previous: prev || '', current: full, project: projectInfo(), ...agentsNote(full) });
});

app.post('/api/terminal', (_req, res) => {
  if (!config.terminal) return res.status(400).json({ error: 'TERMINAL not configured in .env' });
  const cwd = config.sourceDir ? resolve(config.sourceDir) : process.env.HOME;
  const term = config.terminal;
  // Terminal-specific working directory flags
  const cwdFlags = {
    'cosmic-term': `-w "${cwd}"`,
    'kitty': `-d "${cwd}"`,
    'alacritty': `--working-directory "${cwd}"`,
  };
  const bin = term.split('/').pop(); // handle full paths like /usr/bin/cosmic-term
  const flag = cwdFlags[bin] || `--working-directory="${cwd}"`;
  exec(`${term} ${flag}`, (err) => {
    if (err) console.warn('[terminal]', err.message);
  });
  res.json({ ok: true, cwd });
});

// File proxy — serves local files by absolute path
// Allowed MIME type prefixes (extend as needed)
const PROXY_ALLOWED = ['image/'];
app.get('/api/file', async (req, res) => {
  const filePath = req.query.path;
  if (!filePath) return res.status(400).json({ error: 'Missing ?path= parameter' });
  const resolved = resolve(filePath);
  const ext = extname(resolved).toLowerCase();
  const mimeMap = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
    '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.avif': 'image/avif',
    '.pdf': 'application/pdf', '.json': 'application/json',
    '.txt': 'text/plain', '.csv': 'text/csv', '.html': 'text/html',
    '.md': 'text/markdown', '.xml': 'text/xml',
    '.mp4': 'video/mp4', '.webm': 'video/webm',
    '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  };
  const mime = mimeMap[ext];
  if (!mime) return res.status(403).json({ error: `File type ${ext} not allowed` });
  if (!PROXY_ALLOWED.some(prefix => mime.startsWith(prefix))) {
    return res.status(403).json({ error: `MIME type ${mime} not in allowed list` });
  }
  try {
    const info = await stat(resolved);
    if (!info.isFile()) return res.status(400).json({ error: 'Not a file' });
    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Length', info.size);
    res.setHeader('Cache-Control', 'private, max-age=300');
    createReadStream(resolved).pipe(res);
  } catch (e) {
    res.status(404).json({ error: 'File not found' });
  }
});

app.get('/', (_req, res) => {
  res.sendFile(join(__dirname, 'views', 'index.html'));
});

// Load tool plugins before starting the server
await loadPlugins();
// Agents live in each project now (.lumispec/agents): the old app-wide ones go to data/agents.old, once.
try {
  const moved = retireAppWideAgents();
  if (moved.length) console.log(`[agents] ${moved.length} app-wide agent(s) moved to data/agents.old (agents live in each project's .lumispec/agents now): ${moved.join(', ')}`);
} catch (err) { console.warn(`[agents] could not move the old agents: ${err.message}`); }
// Read the selected model's tool-call format before the first prompt is built (services/models/).
const modelAtStart = clientFor();
const toolFormatAtStart = await modelAtStart.refreshToolFormat({ force: true });
const infoAtStart = modelAtStart.toolFormatInfo();
console.log(`[tools] tool-call format: ${toolFormatAtStart}${infoAtStart.framing ? ` in ${infoAtStart.framing}` : ''} (${infoAtStart.source})`);

const server = app.listen(config.port, config.host, () => {
  if (isLoopbackName(config.host)) console.log(`LLM Workbench running at http://localhost:${config.port}`);
  else console.warn(`LLM Workbench running at http://${config.host}:${config.port} — HOST opens it to the network: anyone who reaches this port can run commands, read files and use the API keys in .models through it. There is no login.`);
  slots.startPolling();
});

// WebSocket endpoint for the Browser Search Chrome extension (same port, path /ws/browser)
browserBridge.attach(server);

// Graceful shutdown (also what `node --watch` sends on a file change). Stop accepting new
// connections but keep the browser bridge alive until the in-flight SSE turns have finished:
// closing it first rejected every pending browser search with "Bridge closed" and left the rest
// of the turn without an extension while the new process took over. Hard cap so a client that
// never closes its stream cannot keep the old process alive forever.
// Ctrl-C: the same for tool subprocesses, which no longer share the terminal's process group
process.on('SIGINT', () => { killActive(); process.exit(130); });

process.on('SIGTERM', () => {
  slots.stopPolling();
  killActive();   // tool subprocesses run in their own process groups: end them with the app
  const forceExit = setTimeout(() => { browserBridge.close(); process.exit(0); }, 90_000);
  forceExit.unref();
  // server.close() waits for every open connection, and `node --watch` starts the new process only
  // once this one has exited: with a page and the extension connected, every source edit left the
  // app unreachable for 50–90 s (2026-12-12). So: end the streams that never end by themselves (the
  // agents' live progress; the page reconnects to the new process), close the extension's bridge
  // as soon as no turn is running (it used to wait the whole 90 s even with none), and keep closing
  // keep-alive connections that go idle (a page's polls, a finished turn's socket).
  closeEventStreams();
  const closeBridgeWhenIdle = () => { if (!turnsInFlight.size) { onTurnsDone = null; browserBridge.close(); } };
  onTurnsDone = closeBridgeWhenIdle;
  closeBridgeWhenIdle();
  setInterval(() => server.closeIdleConnections(), 500).unref();
  server.close(() => {
    clearTimeout(forceExit);
    browserBridge.close();
    process.exit(0);
  });
});
