// The live log view.
import { $ } from './dom.js';
import { esc } from './format.js';
import { api, toast, ui } from './state.js';

export function closeLogStream() {
  ui.logStream?.close();
  ui.logStream = null;
  ui.logStreamKey = null;
}

const LOG_ERROR = /\b(error|exception|traceback|fatal|failed|panic)\b/i;
const LOG_WARN = /\b(warn|warning|deprecated)\b/i;
const LOCAL_URL = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1):\d+[^\s"'<>)]*/g;

function logLine(line) {
  const cls = line.startsWith('── vibarium') ? 'sys-line' : LOG_ERROR.test(line) ? 'err-line' : LOG_WARN.test(line) ? 'warn-line' : '';
  // Find links before escaping, so an escaped character can't end up inside a URL.
  let safe = '';
  let last = 0;
  for (const match of line.matchAll(LOCAL_URL)) {
    const url = esc(match[0]);
    safe += `${esc(line.slice(last, match.index))}<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`;
    last = match.index + match[0].length;
  }
  safe += esc(line.slice(last));
  return cls ? `<span class="${cls}">${safe}</span>` : safe;
}

export function logLines() {
  let lines = ui.logText.split('\n');
  if (ui.errorsOnly) lines = lines.filter((l) => LOG_ERROR.test(l));
  if (ui.logFilter) {
    const q = ui.logFilter.toLowerCase();
    lines = lines.filter((l) => l.toLowerCase().includes(q));
  }
  return lines;
}

export function paintLogs() {
  const el = $('logs');
  if (!el) return;
  const filtered = ui.errorsOnly || ui.logFilter;
  const lines = logLines().slice(-4000);
  el.innerHTML = lines.map(logLine).join('\n') || (filtered ? 'Nothing matches.' : 'Nothing logged yet. Output shows up here once the app starts.');
  if (ui.follow) el.scrollTop = el.scrollHeight;
  syncJump();
}

// New lines are appended, so anything you've selected stays selected.
function appendLogs(chunk) {
  const el = $('logs');
  if (!el) return;
  if (!ui.logText.trim() || ui.errorsOnly || ui.logFilter) { ui.logText += chunk; paintLogs(); return; }
  ui.logText += chunk;
  if (ui.logText.length > 2_000_000) { ui.logText = ui.logText.slice(-1_000_000); paintLogs(); return; }
  el.insertAdjacentHTML('beforeend', chunk.split('\n').map(logLine).join('\n'));
  if (ui.follow) el.scrollTop = el.scrollHeight;
  syncJump();
}

function syncJump() {
  const jump = $('logJump');
  if (jump) jump.hidden = ui.follow;
}

export async function startLogStream(app) {
  const service = ui.logService;
  const k = `${app.id}/${service}`;
  closeLogStream();
  ui.logStreamKey = k;
  ui.logText = '';
  ui.follow = true;
  paintLogs();
  const qs = `service=${encodeURIComponent(service)}`;
  try {
    const { text } = await api('GET', `apps/${app.id}/logs?${qs}`);
    if (ui.logStreamKey !== k) return;
    ui.logText = text;
    paintLogs();
  } catch (err) {
    toast(err.message, { bad: true });
    return;
  }
  const es = new EventSource(`/api/apps/${app.id}/logs?${qs}&stream=1`);
  es.onmessage = (e) => appendLogs(JSON.parse(e.data));
  ui.logStream = es;
  const el = $('logs');
  if (el) {
    el.onscroll = () => {
      ui.follow = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      syncJump();
    };
  }
  const jump = $('logJump');
  if (jump) jump.onclick = () => { ui.follow = true; const l = $('logs'); l.scrollTop = l.scrollHeight; syncJump(); };
}
