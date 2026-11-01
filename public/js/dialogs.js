// Confirmations, adding apps, reviewing plans and settings.
import { critter } from './critter.js';
import { startApp } from './actions.js';
import { $ } from './dom.js';
import { flagsHtml, openDrawer } from './drawer.js';
import { esc, plural, tildify } from './format.js';
import { render } from './render.js';
import { api, bestModel, prefs, toast, ui } from './state.js';
import { pickImportFile } from './transfer.js';

export const modal = () => $('modal');

export function confirmBox({ title, body, confirm = 'OK', danger = false }) {
  return new Promise((resolve) => {
    const d = modal();
    d.innerHTML = `<h2>${esc(title)}</h2><p class="muted">${esc(body)}</p>
      <div class="dialog-foot"><button class="ghost" id="mNo">Cancel</button><button class="${danger ? 'danger' : 'primary'}" id="mYes">${esc(confirm)}</button></div>`;
    d.onclose = () => resolve(d.returnValue === 'yes');
    d.returnValue = '';
    $('mNo').onclick = () => d.close('');
    $('mYes').onclick = () => d.close('yes');
    d.showModal();
    $('mYes').focus();
  });
}

export function promptBox({ title, value, confirm = 'Save' }) {
  return new Promise((resolve) => {
    const d = modal();
    d.innerHTML = `<h2>${esc(title)}</h2><form id="mForm" class="dialog-body"><input class="text-input" id="mInput" value="${esc(value)}" aria-label="${esc(title)}" required>
      <div class="dialog-foot mt-sm"><button type="button" class="ghost" id="mNo">Cancel</button><button class="primary" type="submit">${esc(confirm)}</button></div></form>`;
    let answer = null;
    d.onclose = () => resolve(answer);
    $('mNo').onclick = () => d.close();
    $('mForm').onsubmit = (e) => { e.preventDefault(); answer = $('mInput').value.trim() || null; d.close(); };
    d.showModal();
    $('mInput').select();
  });
}



export async function loadSuggestions() {
  try {
    ui.suggest = (await api('GET', 'suggestions')).found;
  } catch { ui.suggest = []; }
  render();
}

export function openAdd(path) {
  const d = modal();
  d.onclose = null;
  const near = (ui.suggest || []);
  d.innerHTML = `
    <h2>Add apps</h2>
    <p class="muted">One app, or a folder full of them.</p>
    <div class="dialog-body">
      ${near.length && !path ? `<div><div class="section-label">Found nearby</div><div class="nearby">${near.map((s) => `<div class="nearby-row"><span><strong>${esc(tildify(s.path))}</strong><span class="muted"> · ${plural(s.count, 'app')}</span></span><button class="soft small" type="button" data-scan="${esc(s.path)}">Look inside</button></div>`).join('')}</div></div>` : ''}
      <form id="scanForm" class="dialog-row">
        <input id="scanPath" class="text-input mono" placeholder="~/some/folder" autocomplete="off" aria-label="Folder path" value="${esc(path ? tildify(path) : '')}">
        <button class="soft" type="button" id="pickBtn">Browse…</button>
        <button class="primary" type="submit">Look</button>
      </form>
      <div id="scanResults" aria-live="polite"></div>
    </div>
    <div class="dialog-foot" id="addFoot"><button class="ghost" type="button" id="addCancel">Close</button></div>`;
  d.showModal();
  $('scanPath').focus();
  $('addCancel').onclick = () => d.close();
  d.querySelectorAll('[data-scan]').forEach((b) => { b.onclick = () => { $('scanPath').value = tildify(b.dataset.scan); scan(b.dataset.scan); }; });
  $('pickBtn').onclick = async () => {
    const box = $('scanResults');
    box.innerHTML = '<p class="muted">Waiting for you in the folder picker…</p>';
    try {
      const { path: picked } = await api('POST', 'pick-folder');
      if (picked) { $('scanPath').value = tildify(picked); scan(picked); } else box.innerHTML = '';
    } catch (err) { box.innerHTML = `<p class="bad-text">${esc(err.message)}</p>`; }
  };
  $('scanForm').onsubmit = (e) => { e.preventDefault(); scan($('scanPath').value.trim()); };
  if (path) scan(path);
}

async function scan(path) {
  if (!path) return;
  const box = $('scanResults');
  box.innerHTML = '<p class="muted">Looking inside…</p>';
  $('addFoot').innerHTML = '<button class="ghost" type="button" id="addCancel">Close</button>';
  $('addCancel').onclick = () => modal().close();
  let out;
  try {
    out = await api('POST', 'scan', { path });
  } catch (err) {
    box.innerHTML = `<p class="bad-text">${esc(err.message)}</p>`;
    return;
  }
  if (!out.found.length) {
    box.innerHTML = `<p class="muted mb">No apps found in there. If you know it's one, you can still add it.</p>
      <button class="soft small" id="addAnyway">Add this folder anyway</button>`;
    $('addAnyway').onclick = () => addPaths([out.root]);
    return;
  }
  const fresh = out.found.filter((f) => !f.already);
  box.innerHTML = `<div class="section-label"><span>Found ${plural(out.found.length, 'app')}</span>${fresh.length > 1 ? '<button class="tiny" type="button" id="toggleAll">Select none</button>' : ''}</div>
    <ul class="found">${out.found.map((f) => `<li><label>
      <input type="checkbox" value="${esc(f.path)}" ${f.already ? 'disabled' : 'checked'}>
      <span class="mini">${critter(f.name, f.already ? 'running' : 'stopped')}</span>
      <span class="txt"><span class="nm">${esc(f.name)}${f.stack.map((c) => `<span class="chip">${esc(c)}</span>`).join('')}${f.already ? ' <span class="muted">already here</span>' : ''}</span><span class="pth">${esc(tildify(f.path))}</span></span>
    </label></li>`).join('')}</ul>`;
  const foot = $('addFoot');
  foot.innerHTML = `<button class="ghost" type="button" id="addCancel">Close</button>${fresh.length ? '<button class="primary" type="button" id="addGo"></button>' : ''}`;
  $('addCancel').onclick = () => modal().close();
  if (!fresh.length) return;
  const boxes = () => [...box.querySelectorAll('input:not(:disabled)')];
  const sync = () => {
    const n = boxes().filter((i) => i.checked).length;
    $('addGo').textContent = n ? `Add ${plural(n, 'app')}` : 'Add apps';
    $('addGo').disabled = !n;
    if ($('toggleAll')) $('toggleAll').textContent = n ? 'Select none' : 'Select all';
  };
  box.onchange = sync;
  if ($('toggleAll')) {
    $('toggleAll').onclick = () => {
      const anyOn = boxes().some((i) => i.checked);
      boxes().forEach((i) => { i.checked = !anyOn; });
      sync();
    };
  }
  $('addGo').onclick = () => addPaths(boxes().filter((i) => i.checked).map((i) => i.value));
  sync();
  $('addGo').focus();
}

async function addPaths(paths) {
  try {
    await api('POST', 'apps', { paths });
    modal().close();
    toast(ui.state.ollama.online ? 'The AI is taking a look. You can keep going.' : "Added. Ollama is off, so these are best guesses.");
    loadSuggestions();
  } catch (err) {
    toast(err.message, { bad: true });
  }
}



export function openReviewAll() {
  const waiting = ui.state.apps.filter((a) => a.status === 'needs-approval');
  if (!waiting.length) return;
  const d = modal();
  d.onclose = null;
  d.innerHTML = `<h2>Review ${plural(waiting.length, 'plan')}</h2>
    <p class="muted">These commands will run on your computer. Anything flagged starts unticked.</p>
    <div class="dialog-body"><ul class="queue">${waiting.map((a) => {
      const warned = a.concerns || a.services.some((s) => s.flags.some((f) => f.level === 'warn'));
      return `<li><label><input type="checkbox" value="${a.id}" ${warned ? '' : 'checked'}>
        <span class="grow"><strong>${esc(a.name)}</strong>
        ${a.concerns ? `<ul class="flags"><li class="warn"><span aria-hidden="true">⚠️</span><span>${esc(a.concerns)}</span></li></ul>` : ''}
        ${a.services.map((s) => `<span class="cmd">${esc(s.setup && !s.setupDone ? `${s.setup}  →  ` : '')}${esc(s.command)}</span>${flagsHtml(s.flags.filter((f) => f.level === 'warn'))}`).join('')}
        </span></label><div class="svc-actions mt-sm"><button class="tiny" type="button" data-see="${a.id}">See details</button></div></li>`;
    }).join('')}</ul></div>
    <div class="dialog-foot"><button class="ghost" type="button" id="qCancel">Not now</button>
      <button class="soft" type="button" id="qApprove">Approve</button>
      <button class="primary" type="button" id="qStart">Approve and start</button></div>`;
  // Approve what's on screen, even if a plan changes while this dialog is open.
  const hashes = new Map(waiting.map((a) => [a.id, a.planHash]));
  d.showModal();
  $('qStart').focus();
  $('qCancel').onclick = () => d.close();
  d.querySelectorAll('[data-see]').forEach((b) => { b.onclick = () => { d.close(); openDrawer(b.dataset.see, 'plan'); }; });
  const run = async (thenStart) => {
    const ids = [...d.querySelectorAll('.queue input:checked')].map((i) => i.value);
    if (!ids.length) { toast('Tick at least one.', { bad: true }); return; }
    d.close();
    try {
      await Promise.all(ids.map((id) => api('POST', `apps/${id}/approve`, { planHash: hashes.get(id) })));
      if (thenStart) ids.forEach((id) => startApp(id));
      else toast(`Approved ${plural(ids.length, 'app')}.`);
    } catch (err) { toast(err.message, { bad: true }); }
  };
  $('qApprove').onclick = () => run(false);
  $('qStart').onclick = () => run(true);
}



export function applyTheme() {
  if (ui.theme === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = ui.theme;
}

export function openSettings() {
  const d = modal();
  d.onclose = null;
  const { online, models } = ui.state.ollama;
  const { scoutModel, chatModel } = ui.state.settings;
  const usable = models.filter((m) => m.tools);
  const opts = (sel) => `<option value="">Automatic (${esc(bestModel() || 'none')})</option>${usable.map((m) => `<option value="${esc(m.name)}" ${m.name === sel ? 'selected' : ''}>${esc(m.name)} · ${m.sizeGb} GB</option>`).join('')}`;
  d.innerHTML = `
    <h2>Settings</h2>
    <form class="dialog-body" id="settingsForm">
      ${online
    ? `<p class="muted">Ollama is running with ${plural(models.length, 'model')}. Nothing leaves your computer.</p>`
    : `<div class="callout"><p>Ollama is off. Vibarium still works, but new apps get a best guess instead of an AI review, and chat is unavailable.</p><div class="svc-actions"><button class="soft small" type="button" id="startOllama">Start Ollama</button></div></div>`}
      ${online && !usable.length ? '<div class="callout"><p>None of your models can use tools. Try <code>ollama pull qwen3.6</code>.</p></div>' : ''}
      <label class="field">AI that reviews new apps<select name="scoutModel" ${online ? '' : 'disabled'}>${opts(scoutModel)}</select></label>
      <label class="field">AI in the chat box<select name="chatModel" ${online ? '' : 'disabled'}>${opts(chatModel)}</select></label>
      <div><div class="section-label">Appearance</div>
        <div class="seg" role="group" aria-label="Appearance">${[['auto', 'Automatic'], ['light', 'Light'], ['dark', 'Dark']].map(([k, l]) => `<button type="button" data-theme-pick="${k}" aria-pressed="${ui.theme === k}">${l}</button>`).join('')}</div>
      </div>
      <div><div class="section-label">Your projects</div>
        <p class="muted mb">Save your app setups to a file, or bring them in from one. Secrets in commands are removed, and logs aren't included.</p>
        <div class="dialog-row"><a class="soft small" href="/api/export" download>Export config</a><button class="ghost small" type="button" id="importBtn">Import config…</button></div>
      </div>
      <label class="toggle"><input type="checkbox" id="notifyToggle" ${ui.notify ? 'checked' : ''}><span class="track"></span><span><b>Tell me when an app crashes</b><small>A desktop notification, while this tab is in the background.</small></span></label>
      <div class="dialog-foot mt-sm"><button class="primary" type="submit">Done</button></div>
    </form>`;
  d.showModal();
  if ($('startOllama')) {
    $('startOllama').onclick = async () => {
      try { await api('POST', 'ollama-start'); toast('Starting Ollama…'); d.close(); } catch (err) { toast(err.message, { bad: true }); }
    };
  }
  d.querySelectorAll('[data-theme-pick]').forEach((b) => {
    b.onclick = () => {
      ui.theme = b.dataset.themePick;
      prefs.set('theme', ui.theme);
      applyTheme();
      d.querySelectorAll('[data-theme-pick]').forEach((x) => x.setAttribute('aria-pressed', x === b));
    };
  });
  $('importBtn').onclick = () => { d.close(); pickImportFile(); };
  $('notifyToggle').onchange = async (e) => {
    let on = e.target.checked;
    if (on && 'Notification' in window && Notification.permission !== 'granted') {
      on = (await Notification.requestPermission()) === 'granted';
      if (!on) toast('Your browser blocked notifications for this page.', { bad: true });
    }
    e.target.checked = on;
    ui.notify = on;
    prefs.set('notify', on);
  };
  $('settingsForm').onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    try {
      if (online) await api('PUT', 'settings', { scoutModel: f.get('scoutModel'), chatModel: f.get('chatModel') });
      d.close();
    } catch (err) { toast(err.message, { bad: true }); }
  };
}
