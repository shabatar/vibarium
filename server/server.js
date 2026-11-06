#!/usr/bin/env node
// Vibarium's entry point: the local server, live updates and startup. Bound to 127.0.0.1.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import util from 'node:util';
import { helperActions } from './actions.js';
import { HttpError, guardRequest, sendJson, serveStatic, startEventStream } from './http.js';
import { Ollama, ollamaUrlFromEnv, pickModel } from './ollama.js';
import { planHash } from './plan.js';
import { Supervisor } from './processes.js';
import { ReviewQueue } from './reviews.js';
import { createRoutes } from './routes.js';
import { Store } from './store.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(HERE, '..', 'public');
const SELF_ROOT = path.resolve(HERE, '..');
const PORT = Number(process.env.VIBARIUM_PORT || 4848);
const OLLAMA_CHECK_MS = 15000;
const HEARTBEAT_MS = 25000;
const EDITORS = ['Cursor', 'Visual Studio Code', 'Zed', 'Windsurf', 'Sublime Text', 'WebStorm', 'PyCharm', 'IntelliJ IDEA'];

const findEditor = () => EDITORS.find((name) => [
  `/Applications/${name}.app`,
  path.join(process.env.HOME, 'Applications', `${name}.app`),
].some((p) => fs.existsSync(p))) || null;

export function createVibarium({ port = PORT, store = new Store(), turnMs, onQuit } = {}) {
  const supervisor = new Supervisor(store);
  const ollama = new Ollama(() => ollamaUrlFromEnv() || store.settings.ollamaUrl);
  const clients = new Set();
  const editor = findEditor();
  let ollamaInfo = { online: false, models: [] };
  let lastState = '';

  const publicApp = (app) => ({
    id: app.id,
    name: app.name,
    path: app.path,
    addedAt: app.addedAt,
    stack: app.stack || [],
    pinned: !!app.pinned,
    autoStart: !!app.autoStart,
    keepAwake: !!app.keepAwake,
    approved: !!app.approved,
    planHash: app.plan ? planHash(app.plan) : null,
    summary: app.plan?.summary || '',
    concerns: app.plan?.concerns || null,
    planSource: app.planSource || null,
    planModel: app.planModel || null,
    review: app.review || null,
    missing: !fs.existsSync(app.path),
    ...supervisor.view(app),
  });

  const state = () => ({
    apps: store.apps.map(publicApp),
    settings: { scoutModel: store.settings.scoutModel, chatModel: store.settings.chatModel },
    ollama: { ...ollamaInfo, defaultModel: pickModel(ollamaInfo.models) },
    tools: { editor },
  });

  const broadcast = (event, data) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) res.write(payload);
  };

  const pushState = () => {
    const current = state();
    const json = JSON.stringify(current);
    if (json === lastState) return;
    lastState = json;
    broadcast('state', current);
  };
  supervisor.on('change', pushState);

  const refreshOllama = async () => {
    try {
      ollamaInfo = { online: true, models: await ollama.models() };
    } catch {
      ollamaInfo = { online: false, models: [] };
    }
  };

  const reviews = new ReviewQueue({ store, ollama, supervisor, onChange: pushState, turnMs });
  reviews.recoverInterrupted();

  const addClient = (req, res) => {
    startEventStream(res);
    res.write(`event: state\ndata: ${JSON.stringify(state())}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
  };

  const handleApi = createRoutes({
    store,
    supervisor,
    ollama,
    reviews,
    actions: helperActions({ store, supervisor }),
    selfRoot: SELF_ROOT,
    editor,
    refreshOllama,
    ollamaOnline: () => ollamaInfo.online,
    state,
    pushState,
    addClient,
    quit: () => (onQuit ? onQuit() : vibarium.close()),
  });

  const server = http.createServer(async (req, res) => {
    const actualPort = server.address().port;
    try {
      guardRequest(req, actualPort);
      const url = new URL(req.url, `http://localhost:${actualPort}`);
      if (!url.pathname.startsWith('/api/')) {
        serveStatic(PUBLIC, url.pathname, req, res);
        return;
      }
      const out = await handleApi(req, res, url);
      if (out !== undefined) sendJson(res, 200, out);
    } catch (err) {
      if (!(err instanceof HttpError)) console.error(`${req.method} ${req.url.split('?')[0]} failed:`, err);
      if (res.headersSent) { res.end(); return; }
      sendJson(res, err.status || 500, { error: err instanceof HttpError ? err.message : 'Something went wrong. The details are in the server log.' });
    }
  });

  const timers = [];

  const vibarium = {
    server,
    supervisor,
    store,
    ollama,
    reviews,
    async listen() {
      // Claim the port before anything else, so a second copy changes nothing.
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
      });
      await refreshOllama();
      await supervisor.begin();
      for (const app of store.apps) {
        // Apps still running from last time are left alone by start().
        if (app.autoStart && app.approved) {
          supervisor.start(app.id).catch((err) => console.error(`Could not start ${app.name}:`, err.message));
        }
      }
      const heartbeat = setInterval(() => broadcast('ping', {}), HEARTBEAT_MS);
      const ollamaCheck = setInterval(async () => { await refreshOllama(); pushState(); }, OLLAMA_CHECK_MS);
      heartbeat.unref();
      ollamaCheck.unref();
      timers.push(heartbeat, ollamaCheck);
      return server.address().port;
    },
    close() {
      supervisor.end();
      timers.forEach(clearInterval);
      for (const client of clients) client.end();
      server.closeAllConnections();
      server.close();
    },
  };
  return vibarium;
}

const LOG_MAX_BYTES = 5 * 1024 * 1024;

// Copy everything Vibarium prints into a file, so the Logs button has something to show.
function keepLog(dir) {
  const file = path.join(dir, 'vibarium.log');
  try {
    if (fs.statSync(file).size > LOG_MAX_BYTES) fs.truncateSync(file, 0);
  } catch { /* no log yet */ }
  for (const level of ['log', 'warn', 'error']) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      original(...args);
      const text = args.map((a) => (typeof a === 'string' ? a : util.inspect(a))).join(' ');
      try {
        fs.appendFileSync(file, `${new Date().toISOString()} ${text}\n`, { mode: 0o600 });
      } catch { /* logging must never take Vibarium down */ }
    };
  }
}

function main() {
  const url = `http://localhost:${PORT}`;
  const shouldOpen = process.argv.includes('--open');
  const openBrowser = () => { if (shouldOpen) execFile('open', [url], () => {}); };
  if (process.platform !== 'darwin') console.warn('Vibarium is only tested on macOS. Some features may not work here.');

  process.on('unhandledRejection', (err) => console.error('Unhandled problem:', err));
  const vibarium = createVibarium({ onQuit: () => quit() });
  keepLog(vibarium.store.dir);
  vibarium.listen().then(() => {
    console.log(`🫙 Vibarium is at ${url}`);
    console.log(`   Data lives in ${vibarium.store.dir}`);
    openBrowser();
  }).catch((err) => {
    if (err.code === 'EADDRINUSE') {
      console.log(`🫙 Vibarium is already running at ${url}`);
      openBrowser();
      process.exit(0);
    }
    console.error(err);
    process.exit(1);
  });

  const quit = () => {
    console.log('\n🫙 Vibarium is closing. Your apps keep running and will be here when you come back.');
    vibarium.close();
    process.exit(0);
  };
  process.on('SIGINT', quit);
  process.on('SIGTERM', quit);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
