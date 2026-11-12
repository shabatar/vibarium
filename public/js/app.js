// Entry point: wires up events and starts listening for state.
import { logo } from './critter.js';
import { diagnose, explainStop, restartApp, startApp, startEverything, stopApp, stopEverything } from './actions.js';
import { renderGrid } from './cards.js';
import { renderChat, sendChat } from './chat.js';
import { applyTheme, confirmBox, loadSuggestions, openAdd, openReviewAll, openSettings, promptBox } from './dialogs.js';
import { $ } from './dom.js';
import { closeDrawer, openDrawer, renderDrawer } from './drawer.js';
import { portUrl } from './format.js';
import { logLines, paintLogs } from './logs.js';
import { openPalette } from './palette.js';
import { render } from './render.js';
import { act, allPorts, api, appById, prefs, toast, ui } from './state.js';

function collectPlan() {
  const services = [...document.querySelectorAll('.plan-svc')].map((el) => {
    const get = (n) => el.querySelector(`[name="${n}"]`).value.trim();
    return { name: get('name'), cwd: get('cwd') || '.', command: get('command'), setup: get('setup'), port: get('port') };
  });
  return { services };
}

function pet(btn) {
  btn.classList.remove('petted');
  void btn.offsetWidth;
  btn.classList.add('petted');
  btn.insertAdjacentHTML('beforeend', '<span class="heart" aria-hidden="true">💖</span>');
  setTimeout(() => { btn.classList.remove('petted'); btn.querySelector('.heart')?.remove(); }, 900);
}

const ACTIONS = {
  close: closeDrawer,
  add: () => openAdd(),
  'add-from': (d) => openAdd(d.path),
  pet: (d, el) => pet(el),
  filter: (d) => { ui.filter = d.filter; render(); },
  'clear-filter': () => { ui.filter = 'all'; ui.query = ''; const s = $('appSearch'); if (s) s.value = ''; render(); },
  'start-all': startEverything,
  'stop-all': stopEverything,
  'review-all': openReviewAll,
  tab: (d) => {
    ui.tab = d.tab;
    ui.editing = false;
    // The filter box empties when you leave the logs, so the filter has to go with it.
    ui.logFilter = '';
    ui.errorsOnly = false;
    renderDrawer();
  },
  start: (d) => startApp(d.id),
  stop: (d) => stopApp(d.id),
  restart: (d) => restartApp(d.id),
  'start-svc': (d) => startApp(d.id, d.svc),
  'stop-svc': (d) => stopApp(d.id, d.svc),
  'restart-svc': (d) => restartApp(d.id, d.svc),
  openplan: (d) => openDrawer(d.id, 'plan'),
  approve: (d) => act(d.id, () => api('POST', `apps/${d.id}/approve`, { planHash: d.hash }), { okText: 'Approved.' }),
  'approve-start': async (d) => {
    try {
      await api('POST', `apps/${d.id}/approve`, { planHash: d.hash });
      ui.tab = 'overview';
      startApp(d.id);
    } catch (err) { toast(err.message, { bad: true }); }
  },
  review: (d) => act(d.id, () => api('POST', `apps/${d.id}/review`, { hint: $('reviewHint')?.value.trim() })),
  'cancel-review': (d) => act(d.id, () => api('POST', `apps/${d.id}/review/cancel`)),
  reveal: (d) => act(d.id, () => api('POST', `apps/${d.id}/reveal`)),
  'open-in': (d) => act(d.id, () => api('POST', `apps/${d.id}/open`, { target: d.target })),
  rename: async (d) => {
    const name = await promptBox({ title: 'Rename this app', value: appById(d.id)?.name });
    if (name) act(d.id, () => api('PUT', `apps/${d.id}/name`, { name }));
  },
  remove: async (d) => {
    const app = appById(d.id);
    const yes = await confirmBox({
      title: `Remove ${app.name}?`,
      body: "Vibarium forgets it and its logs. Your project files aren't touched.",
      confirm: 'Remove',
      danger: true,
    });
    if (yes) {
      act(d.id, async () => { await api('DELETE', `apps/${d.id}`); closeDrawer(); loadSuggestions(); }, { okText: `Removed ${app.name}.` });
    }
  },
  'free-port': async (d) => {
    const yes = await confirmBox({
      title: `Stop ${d.who}?`,
      body: `It's using port ${d.port}. Unsaved work in it could be lost.`,
      confirm: `Stop ${d.who}`,
      danger: true,
    });
    if (!yes) return;
    // Freeing the port was only ever a step towards starting this app, so carry on and do it.
    const freed = await act(d.id, () => api('POST', `apps/${d.id}/free-port`, { service: d.svc }), { status: 'starting' });
    if (freed) startApp(d.id, appById(d.id)?.services.length > 1 ? d.svc : undefined);
  },
  'show-logs': (d) => { ui.logService = d.svc; ui.tab = 'logs'; renderDrawer(); },
  'log-svc': (d) => { ui.logService = d.svc; renderDrawer(); },
  'errors-only': () => { ui.errorsOnly = !ui.errorsOnly; renderDrawer(); paintLogs(); },
  copy: async (d) => {
    try { await navigator.clipboard.writeText(d.text); toast('Copied.'); } catch { toast("Couldn't copy.", { bad: true }); }
  },
  'copy-logs': async () => {
    try { await navigator.clipboard.writeText(logLines().join('\n')); toast('Copied.'); } catch { toast("Couldn't copy.", { bad: true }); }
  },
  'clear-logs': async (d) => {
    try {
      await api('POST', `apps/${d.id}/logs/clear`, { service: ui.logService });
      ui.logText = '';
      paintLogs();
    } catch (err) { toast(err.message, { bad: true }); }
  },
  diagnose: (d) => diagnose(d.id, d.svc),
  'ask-why': (d) => { openDrawer(d.id); diagnose(d.id, d.svc); },
  'explain-stop': (d) => explainStop(d.id),
  'edit-plan': () => { ui.editing = true; renderDrawer(); },
  'cancel-edit': () => { ui.editing = false; renderDrawer(); },
  'add-svc': (d, el) => {
    const form = el.closest('form');
    const clone = form.querySelector('.plan-svc').cloneNode(true);
    clone.querySelectorAll('input').forEach((i) => { i.value = i.name === 'cwd' ? '.' : ''; });
    form.insertBefore(clone, el.closest('.svc-actions'));
    clone.querySelector('input').focus();
  },
  'drop-svc': (d, el) => {
    const all = el.closest('form').querySelectorAll('.plan-svc');
    if (all.length > 1) el.closest('.plan-svc').remove(); else toast('A plan needs at least one service.', { bad: true });
  },
  'chat-chip': (d) => { sendChat(d.text); },
  'clear-chat': () => { ui.chat = []; prefs.set('chat', []); renderChat(); },
};

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-act]');
  if (btn) {
    if (btn.disabled) return;
    e.stopPropagation();
    // A copy, because the page can update this button while an action is still running.
    ACTIONS[btn.dataset.act]?.({ ...btn.dataset }, btn);
    return;
  }
  if (e.target.closest('a, button, input, label')) return;
  const card = e.target.closest('[data-open]');
  if (card && !window.getSelection()?.toString()) openDrawer(card.dataset.open);
});

const typing = (el) => el?.matches?.('input, textarea, select, [contenteditable]');

document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); return; }
  if (document.querySelector('dialog[open]')) return;
  if (e.key === 'Escape') {
    if (ui.openId) closeDrawer();
    else if (document.activeElement === $('chatInput')) $('chatInput').blur();
    return;
  }
  if (e.key === 'Enter' && e.target.matches?.('[data-open]')) { openDrawer(e.target.dataset.open); return; }
  if (typing(e.target) || e.metaKey || e.ctrlKey || e.altKey || ui.openId) return;
  if (e.key === '/') { e.preventDefault(); $('chatInput').focus(); }
  if (e.key.toLowerCase() === 'n') { e.preventDefault(); openAdd(); }
});

document.addEventListener('submit', async (e) => {
  if (e.target.id !== 'planForm') return;
  e.preventDefault();
  const id = ui.openId;
  try {
    await api('PUT', `apps/${id}/plan`, collectPlan());
    ui.editing = false;
    ui.tab = 'overview';
    render();
    toast('Plan saved.');
  } catch (err) { toast(err.message, { bad: true }); }
});

document.addEventListener('input', (e) => {
  if (e.target.id === 'logFilter') { ui.logFilter = e.target.value; paintLogs(); }
  if (e.target.id === 'appSearch') { ui.query = e.target.value; renderGrid(); }
});

document.addEventListener('change', (e) => {
  const opt = e.target.dataset?.opt;
  if (!opt) return;
  api('PUT', `apps/${e.target.dataset.id}/options`, { [opt]: e.target.checked }).catch((err) => toast(err.message, { bad: true }));
});

$('addBtn').onclick = () => openAdd();
$('settingsBtn').onclick = openSettings;
$('paletteBtn').onclick = openPalette;
$('logsBtn').onclick = () => api('POST', 'logs/open').catch((err) => toast(err.message, { bad: true }));
$('quitBtn').onclick = async () => {
  const yes = await confirmBox({ title: 'Quit Vibarium?', body: 'Your apps keep running. Run npm start to open Vibarium again.', confirm: 'Quit', danger: true });
  if (!yes) return;
  try {
    await api('POST', 'quit');
  } catch (err) {
    toast(err.message, { bad: true });
    return;
  }
  events.close();
  $('offline').hidden = true;
  $('closed').hidden = false;
};
$('drawerShade').onclick = closeDrawer;
$('chatInput').onfocus = () => { ui.chatFocused = true; renderChat(); };
// Wait a beat, so clicking a suggestion registers before the chips disappear.
$('chatInput').onblur = () => { setTimeout(() => { ui.chatFocused = false; renderChat(); }, 150); };
$('chatForm').onsubmit = (e) => {
  e.preventDefault();
  const text = $('chatInput').value.trim();
  if (!text || ui.chatBusy) return;
  $('chatInput').value = '';
  sendChat(text);
};



function noticeChanges() {
  for (const app of ui.state.apps) {
    const before = ui.prev.get(app.id);
    if (before && before !== app.status) {
      if (app.status === 'crashed' && before !== 'crashed') {
        ui.watching.delete(app.id);
        const bad = app.services.find((s) => s.status === 'crashed');
        if (bad) {
          toast(`${app.name} crashed`, { bad: true, action: { label: 'See why', fn: () => openDrawer(app.id) } });
          if (ui.notify && document.hidden && 'Notification' in window && Notification.permission === 'granted') {
            const n = new Notification(`${app.name} crashed`, { body: bad.lastLine || bad.error || '' });
            n.onclick = () => { window.focus(); openDrawer(app.id); n.close(); };
          }
        }
      } else if (app.status === 'running' && ui.watching.has(app.id)) {
        ui.watching.delete(app.id);
        const port = allPorts(app)[0];
        if (ui.openId !== app.id) {
          toast(`${app.name} is running`, port ? { action: { label: 'Open ↗', fn: () => window.open(portUrl(port), '_blank', 'noopener') } } : {});
        }
      }
    }
    ui.prev.set(app.id, app.status);
  }
}


applyTheme();
$('brandMark').innerHTML = logo('running');
loadSuggestions();

const events = new EventSource('/api/events');
events.addEventListener('state', (e) => {
  ui.state = JSON.parse(e.data);
  ui.loaded = true;
  $('offline').hidden = true;
  noticeChanges();
  render();
});
events.onerror = () => { if (ui.loaded) $('offline').hidden = false; };
// Keep timers ticking ("up 5m", "Reviewing… 12s") between server updates.
setInterval(() => { if (!document.hidden) render(); }, 1000);
