// The JSON API. Every route is a line in the table at the bottom.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { diagnose, helper } from './agent.js';
import { crashClues, describeLeftovers, stopClues } from './investigate.js';
import { applyOptions, assessConfig, buildExport, describeAssessment } from './config.js';
import { HttpError, SECURITY_HEADERS, readJsonBody, startEventStream } from './http.js';
import { followLog, tailLog } from './logs.js';
import { annotate, planHash, setupLooksDone, validatePlan } from './plan.js';
import { discover, stackOf, suggestions } from './scanner.js';
import { inside } from './system.js';

const run = promisify(execFile);
const LOG_TAIL_BYTES = 256 * 1024;
const DIAGNOSIS_LOG_BYTES = 6000;
const CHAT_TIMEOUT_MS = 180000;
const DIAGNOSIS_TIMEOUT_MS = 120000;
const FOLDER_PICKER_TIMEOUT_MS = 300000;
const MAX_NAME = 60;
const MAX_HINT = 500;
const MAX_MESSAGE = 4000;

const expandHome = (p) => (p === '~' || p.startsWith('~/') ? path.join(process.env.HOME, p.slice(1)) : p);
const uniqueName = (wanted, taken) => {
  const names = new Set(taken.map((n) => n.toLowerCase()));
  let name = wanted;
  for (let n = 2; names.has(name.toLowerCase()); n += 1) name = `${wanted}-${n}`;
  return name;
};

const friendlyAiError = (err) => (err.name === 'TimeoutError' || err.name === 'AbortError'
  ? new HttpError(504, 'The model took too long to answer. Try again, or pick a smaller one in Settings.')
  : new HttpError(502, err.message));

export function createRoutes({ store, supervisor: sup, ollama, reviews, actions, selfRoot, editor, refreshOllama, ollamaOnline, state, pushState, addClient, quit = () => {} }) {
  const hasOwnProcesses = (app) => sup.view(app).services
    .some((s) => !s.elsewhere && ['setup', 'starting', 'running', 'stopping'].includes(s.status));

  const requireIdle = (app, doing) => {
    if (reviews.isBusy(app)) throw new HttpError(409, `${app.name} is being reviewed. Try again once that's done.`);
    if (hasOwnProcesses(app)) throw new HttpError(409, `Stop ${app.name} before ${doing}.`);
  };

  const requireOllama = async (message) => {
    await refreshOllama();
    if (!ollamaOnline()) throw new HttpError(503, message);
  };

  const conflictOnError = async (work) => {
    try {
      return await work();
    } catch (err) {
      throw new HttpError(409, err.message);
    }
  };

  const createApp = (real, name) => {
    const app = {
      id: randomUUID().slice(0, 8),
      name: uniqueName(name || path.basename(real), store.apps.map((a) => a.name)),
      path: real,
      addedAt: Date.now(),
      stack: stackOf(real),
      plan: null,
      approved: false,
    };
    store.apps.push(app);
    return app;
  };

  function addApp(requested) {
    let real;
    try {
      real = fs.realpathSync(path.resolve(expandHome(requested)));
    } catch {
      throw new HttpError(404, `Can't find ${requested}`);
    }
    if (!fs.statSync(real).isDirectory()) throw new HttpError(400, `Not a folder: ${requested}`);
    if (inside(selfRoot, real)) throw new HttpError(400, 'Vibarium cannot manage itself.');
    const existing = store.apps.find((a) => a.path === real);
    if (existing) return existing;
    const app = createApp(real);
    store.save();
    reviews.enqueue(app);
    return app;
  }

  const stringList = (value, message) => {
    if (!Array.isArray(value) || !value.length || value.some((v) => typeof v !== 'string')) throw new HttpError(400, message);
    return value;
  };

  const importContext = () => ({
    apps: store.apps,
    isSelf: (real) => inside(selfRoot, real),
  });

  function assessImport(config) {
    try {
      return assessConfig(config, importContext());
    } catch (err) {
      throw new HttpError(400, err.message);
    }
  }

  // Imported plans always wait for approval, whatever the file says.
  function applyImport(items, chosen) {
    const outcome = { added: 0, updated: 0, unchanged: 0, skipped: [], reviewing: 0 };
    const seenPaths = new Set();
    for (const item of items) {
      if (!chosen.has(item.index)) continue;
      if (item.action === 'skip') {
        outcome.skipped.push({ name: item.name, reason: item.reason });
        continue;
      }
      if (seenPaths.has(item.path)) {
        outcome.skipped.push({ name: item.name, reason: 'That folder is listed twice in this file.' });
        continue;
      }
      seenPaths.add(item.path);
      let app = store.app(item.appId);
      if (item.action === 'keep') {
        applyOptions(app, item.options);
        outcome.unchanged += 1;
        continue;
      }
      if (app && (reviews.isBusy(app) || hasOwnProcesses(app))) {
        outcome.skipped.push({ name: item.name, reason: 'Stop it first, then import again.' });
        continue;
      }
      const isNew = !app;
      app = app || createApp(item.path, item.name);
      applyOptions(app, item.options);
      if (item.plan) {
        sup.forget(app.id);
        app.plan = item.plan;
        app.approved = false;
        app.planSource = 'import';
        app.planModel = null;
      } else if (isNew) {
        reviews.enqueue(app);
        outcome.reviewing += 1;
      }
      outcome[isNew ? 'added' : 'updated'] += 1;
    }
    store.save();
    pushState();
    return outcome;
  }

  function sendExport(res, apps, filenameHint) {
    const date = new Date().toISOString().slice(0, 10);
    const safeHint = filenameHint ? `-${filenameHint.replace(/[^\w.-]+/g, '-')}` : '';
    res.writeHead(200, {
      'content-type': 'application/json',
      'content-disposition': `attachment; filename="vibarium-config${safeHint}-${date}.json"`,
      'cache-control': 'no-store',
      ...SECURITY_HEADERS,
    });
    res.end(JSON.stringify(buildExport(apps), null, 2));
  }

  const handlers = {
    getState: () => state(),

    events: ({ req, res }) => addClient(req, res),

    pickFolder: async () => {
      const script = 'POSIX path of (choose folder with prompt "Pick an app, or a folder full of apps")';
      try {
        // "tell me to activate" brings the picker in front of the browser.
        const { stdout } = await run('osascript', ['-e', 'tell me to activate', '-e', script], { timeout: FOLDER_PICKER_TIMEOUT_MS });
        return { path: stdout.trim() };
      } catch {
        return { path: null }; // cancelled
      }
    },

    getSuggestions: () => {
      const known = new Set(store.apps.map((a) => a.path));
      const found = suggestions([path.dirname(selfRoot)])
        .map((s) => ({ path: s.path, count: s.apps.filter((a) => !inside(selfRoot, a) && !known.has(a)).length }))
        .filter((s) => s.count > 0);
      return { found };
    },

    startOllama: () => {
      execFile('open', ['-a', 'Ollama'], () => {});
      return { ok: true };
    },

    scan: ({ body }) => {
      if (typeof body.path !== 'string' || !body.path) throw new HttpError(400, 'Which folder?');
      const abs = path.resolve(expandHome(body.path));
      if (!fs.existsSync(abs)) throw new HttpError(404, `Can't find ${body.path}`);
      let found;
      try {
        found = discover(abs);
      } catch (err) {
        throw new HttpError(400, err.message);
      }
      return {
        root: abs,
        found: found.filter((f) => !inside(selfRoot, f)).map((f) => ({
          path: f,
          name: path.basename(f),
          stack: stackOf(f),
          already: store.apps.some((a) => a.path === fs.realpathSync(f)),
        })),
      };
    },

    addApps: ({ body }) => ({
      added: stringList(body.paths, 'Nothing to add.').map(addApp).map((a) => a.id),
    }),

    putSettings: ({ body }) => {
      for (const key of ['scoutModel', 'chatModel']) {
        if (key in body) store.settings[key] = typeof body[key] === 'string' && body[key] ? body[key] : null;
      }
      store.save();
      pushState();
      return store.settings;
    },

    chat: async ({ body }) => {
      if (typeof body.message !== 'string' || !body.message.trim()) throw new HttpError(400, 'Say something first.');
      await requireOllama('Ollama is not running. Start it and I can help.');
      try {
        const out = await helper({
          ollama,
          model: store.settings.chatModel,
          history: Array.isArray(body.history) ? body.history : [],
          message: body.message.slice(0, MAX_MESSAGE),
          actions,
          signal: AbortSignal.timeout(CHAT_TIMEOUT_MS),
        });
        pushState();
        return out;
      } catch (err) {
        throw friendlyAiError(err);
      }
    },

    stopAll: async () => ({ stopped: await sup.stopAll() }),

    // Answer first, then shut down, so the page hears back.
    quit: ({ res }) => {
      res.once('finish', () => setTimeout(quit, 50));
      return { ok: true };
    },

    exportAll: ({ res }) => sendExport(res, store.apps),

    previewImport: ({ body }) => ({ items: assessImport(body.config).map(describeAssessment) }),

    applyImport: ({ body }) => {
      const items = assessImport(body.config);
      if (!Array.isArray(body.indexes)) throw new HttpError(400, 'Which apps?');
      return applyImport(items, new Set(body.indexes));
    },

    exportApp: ({ res, app }) => sendExport(res, [app], app.name),

    removeApp: ({ app }) => {
      if (hasOwnProcesses(app)) throw new HttpError(409, `Stop ${app.name} first.`);
      reviews.cancel(app);
      sup.forget(app.id);
      store.apps = store.apps.filter((a) => a !== app);
      store.save();
      fs.rmSync(path.join(store.dir, 'logs', app.id), { recursive: true, force: true });
      pushState();
      return { ok: true };
    },

    start: ({ app, body }) => conflictOnError(async () => ({ results: await sup.start(app.id, body.service) })),

    restart: ({ app, body }) => conflictOnError(async () => ({ results: await sup.restart(app.id, body.service) })),

    stop: ({ app, body }) => sup.stop(app.id, body.service),

    review: ({ app, body }) => {
      if (reviews.isBusy(app)) throw new HttpError(409, 'Already looking at it.');
      if (hasOwnProcesses(app)) throw new HttpError(409, `Stop ${app.name} before reviewing it again.`);
      reviews.enqueue(app, typeof body.hint === 'string' ? body.hint.slice(0, MAX_HINT) : null);
      return { ok: true };
    },

    cancelReview: ({ app }) => {
      reviews.cancel(app);
      return { ok: true };
    },

    freePort: ({ app, body }) => conflictOnError(() => sup.freePort(app.id, body.service)),

    putOptions: ({ app, body }) => {
      applyOptions(app, body);
      store.save();
      pushState();
      return { ok: true };
    },

    openIn: ({ app, body }) => {
      const targets = { terminal: 'Terminal', editor };
      if (!targets[body.target]) throw new HttpError(400, 'Open it in what?');
      execFile('open', ['-a', targets[body.target], app.path], () => {});
      return { ok: true };
    },

    openOwnLogs: () => {
      const file = path.join(store.dir, 'vibarium.log');
      if (!fs.existsSync(file)) fs.writeFileSync(file, '', { mode: 0o600 });
      execFile('open', [file], () => {});
      return { ok: true };
    },

    reveal: ({ app }) => {
      execFile('open', [app.path], () => {});
      return { ok: true };
    },

    // The hash proves the person approved the plan they were looking at, in case the
    // plan changed while the button was on its way.
    approve: ({ app, body }) => {
      if (!app.plan) throw new HttpError(409, 'Nothing to approve yet.');
      if (reviews.isBusy(app)) throw new HttpError(409, `${app.name} is being reviewed. Try again once that's done.`);
      if (body.planHash !== planHash(app.plan)) {
        throw new HttpError(409, 'The plan has changed. Have another look at it.');
      }
      app.approved = true;
      store.save();
      pushState();
      return { ok: true };
    },

    putPlan: ({ app, body }) => {
      requireIdle(app, 'changing its plan');
      const checked = validatePlan(app.path, { summary: app.plan?.summary || '', concerns: app.plan?.concerns || '', ...body });
      if (checked.errors) throw new HttpError(422, checked.errors.join(' '));
      checked.plan.services = checked.plan.services.map((svc) => {
        const old = app.plan?.services?.find((s) => s.name === svc.name);
        const setupDone = (old?.setupDone && old.setup === svc.setup) || setupLooksDone(path.join(app.path, svc.cwd), svc.setup);
        return annotate(app.path, { ...svc, setupDone });
      });
      sup.forget(app.id);
      app.plan = checked.plan;
      app.planSource = 'you';
      app.approved = true; // you wrote it, so it needs no second approval
      store.save();
      pushState();
      return { ok: true };
    },

    putName: ({ app, body }) => {
      if (typeof body.name !== 'string' || !body.name.trim()) throw new HttpError(400, 'A name, please.');
      app.name = uniqueName(body.name.trim().slice(0, MAX_NAME), store.apps.filter((a) => a !== app).map((a) => a.name));
      store.save();
      pushState();
      return { ok: true };
    },

    clearLogs: ({ app, body }) => {
      const file = sup.logPath(app.id, String(body.service || ''));
      if (fs.existsSync(file)) fs.truncateSync(file, 0);
      return { ok: true };
    },

    getLogs: ({ req, res, app, url }) => {
      const service = url.searchParams.get('service');
      if (!service) throw new HttpError(400, 'Which service?');
      const file = sup.logPath(app.id, service);
      if (!url.searchParams.get('stream')) return { text: tailLog(file, LOG_TAIL_BYTES) };
      startEventStream(res);
      const stop = followLog(file, (chunk) => res.write(`data: ${JSON.stringify(chunk)}\n\n`));
      req.on('close', stop);
      return undefined;
    },

    // Why a service failed, or why a stop left things running. Clues come from the facts
    // and work without AI. With Ollama on, the model also reads the log and project files.
    diagnose: async ({ app, body }) => {
      const view = sup.view(app);
      const kind = body.kind === 'stop' ? 'stop' : 'crash';
      const problem = kind === 'stop' ? view.stopProblem : null;
      if (kind === 'stop' && !problem) throw new HttpError(409, 'Everything from the last stop has gone now.');
      const service = view.services.find((s) => s.name === (body.service || problem?.service)) || (kind === 'stop' ? view.services[0] : null);
      if (!service) throw new HttpError(404, 'No such service.');
      const logs = tailLog(sup.logPath(app.id, service.name), DIAGNOSIS_LOG_BYTES);
      let declared = null;
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(app.path, service.cwd, 'package.json'), 'utf8'));
        declared = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).join(', ') || 'none';
      } catch { /* not a Node service */ }
      const clues = kind === 'stop' ? stopClues(problem) : crashClues({ service, logs, declared });

      await refreshOllama();
      if (!ollamaOnline()) {
        if (clues.length) return { text: null, clues, model: null, note: 'Ollama is off, so this is only what the facts say.' };
        throw new HttpError(503, 'Ollama is not running.');
      }
      if (kind === 'crash' && !logs.trim() && !clues.length) throw new HttpError(409, 'No logs to look at yet.');
      try {
        const out = await diagnose({
          ollama,
          model: store.settings.chatModel,
          appName: app.name,
          appDir: app.path,
          service,
          logs,
          declared,
          clues,
          kind,
          leftovers: describeLeftovers(problem),
          signal: AbortSignal.timeout(DIAGNOSIS_TIMEOUT_MS),
        });
        return { ...out, clues };
      } catch (err) {
        throw friendlyAiError(err);
      }
    },
  };

  // Method, path and handler. Routes under apps/:id get the app looked up for them.
  const table = [
    ['GET', 'state', handlers.getState],
    ['GET', 'events', handlers.events],
    ['GET', 'suggestions', handlers.getSuggestions],
    ['GET', 'export', handlers.exportAll],
    ['POST', 'import/preview', handlers.previewImport],
    ['POST', 'import', handlers.applyImport],
    ['POST', 'pick-folder', handlers.pickFolder],
    ['POST', 'ollama-start', handlers.startOllama],
    ['POST', 'scan', handlers.scan],
    ['POST', 'apps', handlers.addApps],
    ['PUT', 'settings', handlers.putSettings],
    ['POST', 'chat', handlers.chat],
    ['POST', 'stop-all', handlers.stopAll],
    ['POST', 'quit', handlers.quit],
    ['POST', 'logs/open', handlers.openOwnLogs],
    ['DELETE', 'apps/:id', handlers.removeApp],
    ['GET', 'apps/:id/export', handlers.exportApp],
    ['POST', 'apps/:id/start', handlers.start],
    ['POST', 'apps/:id/restart', handlers.restart],
    ['POST', 'apps/:id/stop', handlers.stop],
    ['POST', 'apps/:id/review', handlers.review],
    ['POST', 'apps/:id/review/cancel', handlers.cancelReview],
    ['POST', 'apps/:id/free-port', handlers.freePort],
    ['PUT', 'apps/:id/options', handlers.putOptions],
    ['POST', 'apps/:id/open', handlers.openIn],
    ['POST', 'apps/:id/reveal', handlers.reveal],
    ['POST', 'apps/:id/approve', handlers.approve],
    ['PUT', 'apps/:id/plan', handlers.putPlan],
    ['PUT', 'apps/:id/name', handlers.putName],
    ['POST', 'apps/:id/logs/clear', handlers.clearLogs],
    ['GET', 'apps/:id/logs', handlers.getLogs],
    ['POST', 'apps/:id/diagnose', handlers.diagnose],
  ].map(([method, pattern, handler]) => ({ method, parts: pattern.split('/'), handler }));

  const match = (method, parts) => table.find((route) => route.method === method
    && route.parts.length === parts.length
    && route.parts.every((p, i) => p.startsWith(':') || p === parts[i]));

  // Resolves to the JSON to send, or undefined when the handler answered for itself.
  return async function handle(req, res, url) {
    const parts = url.pathname.split('/').filter(Boolean).slice(1);
    const route = match(req.method, parts);
    if (!route) throw new HttpError(404, 'Not found.');
    const app = route.parts[1] === ':id' ? store.app(parts[1]) : null;
    if (route.parts[1] === ':id' && !app) throw new HttpError(404, 'No such app.');
    const body = req.method === 'GET' ? {} : await readJsonBody(req);
    return route.handler({ req, res, url, app, body });
  };
}
