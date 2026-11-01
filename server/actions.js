// What the chat helper is allowed to do. It works through these and nothing else, so it
// has no way to run a command that wasn't approved.
import { findApp } from './agent.js';
import { tailLog } from './logs.js';

const CRASH_WATCH_MS = 3000;
const LOG_BYTES_FOR_HELPER = 3000;

export function helperActions({ store, supervisor: sup, crashWatchMs = CRASH_WATCH_MS }) {
  const overview = () => store.apps.map((a) => {
    const v = sup.view(a);
    const ports = v.services.flatMap((s) => s.ports);
    return `- ${a.name}: ${v.status}${ports.length ? `, ports ${ports.join(', ')}` : ''}${a.approved ? '' : ', plan not approved'}`;
  }).join('\n') || '(no apps yet)';

  // Waits long enough to catch an app that dies straight away, so the helper reports
  // what actually happened rather than just that it tried.
  const report = async (app, results) => {
    if (results.some((r) => r.message === 'waking up')) {
      await new Promise((r) => { setTimeout(r, crashWatchMs); });
      await sup.tick();
    }
    const summary = sup.view(app).services.map((s) => {
      const result = results.find((x) => x.service === s.name);
      if (s.status === 'crashed' || s.status === 'blocked') return `${s.name} ${s.status}: ${s.lastLine || s.error}`;
      if (s.status === 'running') return `${s.name} running${s.ports.length ? ` on port ${s.ports.join(', ')}` : ''}`;
      return `${s.name} ${result?.message || s.status}`;
    });
    return `${app.name}: ${summary.join('; ')}`;
  };

  const tools = {
    start_app: async (app) => report(app, await sup.start(app.id)),
    restart_app: async (app) => report(app, await sup.restart(app.id)),
    stop_app: async (app) => {
      await sup.stop(app.id);
      return `${app.name} has stopped.`;
    },
    get_logs: (app) => (app.plan?.services || [])
      .map((s) => `[${s.name}]\n${tailLog(sup.logPath(app.id, s.name), LOG_BYTES_FOR_HELPER) || '(no logs)'}`)
      .join('\n') || '(no logs)',
  };

  return {
    names: () => store.apps.map((a) => a.name),
    overview,
    async run(tool, args) {
      if (tool === 'list_apps') return overview();
      if (!tools[tool]) return `Unknown tool ${tool}.`;
      const app = findApp(store.apps, args.app);
      if (!app) return `No single app matches "${args.app}". Apps: ${store.apps.map((a) => a.name).join(', ')}`;
      try {
        return await tools[tool](app);
      } catch (err) {
        return `Could not do that: ${err.message}`;
      }
    },
  };
}
