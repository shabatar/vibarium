// Shared UI state and the helpers every view uses.
import { $ } from './dom.js';
import { esc } from './format.js';
import { render } from './render.js';

export const LABELS = {
  running: 'Running', partial: 'Partly running', stopped: 'Stopped', starting: 'Starting', stopping: 'Stopping',
  crashed: 'Crashed', reviewing: 'AI is reviewing', 'needs-approval': 'Needs your OK', 'no-plan': 'Needs help',
  setup: 'Installing', blocked: 'Blocked', exited: 'Finished',
};

export const ATTENTION = ['crashed', 'needs-approval', 'no-plan'];
export const FILTERS = [
  ['all', 'All', () => true],
  ['running', 'Running', (s) => ['running', 'partial', 'starting'].includes(s)],
  ['stopped', 'Stopped', (s) => s === 'stopped'],
  ['attention', 'Needs you', (s) => ATTENTION.includes(s)],
];

export const prefs = {
  get(k, fallback) {
    try { const v = localStorage.getItem(`vibarium.${k}`); return v === null ? fallback : JSON.parse(v); } catch { return fallback; }
  },
  set(k, v) {
    try { localStorage.setItem(`vibarium.${k}`, JSON.stringify(v)); } catch { /* private window: just don't remember */ }
  },
};

export const ui = {
  state: { apps: [], settings: {}, ollama: { online: false, models: [] }, tools: {} },
  loaded: false,
  filter: 'all',
  query: '',
  openId: null,
  tab: 'overview',
  editing: false,
  logService: null,
  logStream: null,
  logStreamKey: null,
  logText: '',
  logFilter: '',
  errorsOnly: false,
  follow: true,
  diagnosis: {},
  busy: new Set(),
  pending: {},
  settling: {},
  watching: new Set(),
  prev: new Map(),
  chat: prefs.get('chat', []),
  chatBusy: false,
  chatFocused: false,
  suggest: null,
  notify: prefs.get('notify', false),
  theme: prefs.get('theme', 'auto'),
  returnFocus: null,
};



export async function api(method, url, body) {
  const res = await fetch(`/api/${url}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Something went wrong (${res.status}).`);
  return data;
}

export function toast(text, { bad = false, action = null, ms } = {}) {
  const t = $('toast');
  t.className = bad ? 'toast bad' : 'toast';
  t.innerHTML = `<span>${esc(text)}</span>${action ? `<button id="toastAction">${esc(action.label)}</button>` : ''}`;
  t.hidden = false;
  if (action) {
    $('toastAction').onclick = () => { t.hidden = true; action.fn(); };
  }
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, ms ?? (action ? 7000 : bad ? 6000 : 2800));
}

// Runs an action with its buttons busy. `status` shows the expected state straight away,
// before the server confirms it.
export async function act(id, fn, { status, okText } = {}) {
  if (ui.busy.has(id)) return undefined;
  ui.busy.add(id);
  if (status) ui.pending[id] = status;
  render();
  try {
    const out = await fn();
    if (okText) toast(okText);
    // The server's update may still be on its way. Hold the expected state until it
    // lands, so a restart doesn't flash "Stopped" on its way to "Running".
    if (status) ui.settling[id] = Date.now() + SETTLE_MS;
    return out;
  } catch (err) {
    delete ui.pending[id];
    toast(err.message, { bad: true });
    return undefined;
  } finally {
    ui.busy.delete(id);
    render();
  }
}

const SETTLE_MS = 4000;
const CONFIRMS = {
  starting: ['starting', 'running', 'partial', 'crashed', 'needs-approval', 'no-plan'],
  stopping: ['stopped', 'crashed', 'needs-approval', 'no-plan', 'reviewing'],
};

export function settlePending() {
  for (const id of Object.keys(ui.pending)) {
    if (ui.busy.has(id)) continue;
    const app = appById(id);
    const confirmed = app && CONFIRMS[ui.pending[id]]?.includes(app.status);
    if (!app || confirmed || !ui.settling[id] || Date.now() > ui.settling[id]) {
      delete ui.pending[id];
      delete ui.settling[id];
    }
  }
}



export const appById = (id) => ui.state.apps.find((a) => a.id === id);
export const statusOf = (app) => ui.pending[app.id] || app.status;
export const allPorts = (app) => [...new Set(app.services.flatMap((s) => s.ports))];
export const isUp = (app) => app.strays.length > 0 || app.services.some((s) => s.retrying || ['running', 'starting', 'setup'].includes(s.status));

export const bestModel = () => ui.state.ollama.defaultModel || null;
