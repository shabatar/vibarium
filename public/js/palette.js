// The ⌘K command palette.
import { critter } from './critter.js';
import { restartApp, startApp, startEverything, stopApp, stopEverything } from './actions.js';
import { openAdd, openReviewAll, openSettings } from './dialogs.js';
import { $ } from './dom.js';
import { openDrawer } from './drawer.js';
import { esc, portUrl } from './format.js';
import { LABELS, allPorts, isUp, ui } from './state.js';
import { pickImportFile } from './transfer.js';

function paletteItems() {
  const { apps } = ui.state;
  const items = [];
  for (const a of apps) {
    const mini = critter(a.name, a.status);
    items.push({ label: a.name, hint: LABELS[a.status] || a.status, mini, run: () => openDrawer(a.id) });
    if (a.status !== 'reviewing') {
      if (isUp(a)) {
        items.push({ label: `Stop ${a.name}`, mini, run: () => stopApp(a.id) });
        if (a.approved) items.push({ label: `Restart ${a.name}`, mini, run: () => restartApp(a.id) });
        const port = allPorts(a)[0];
        if (port) items.push({ label: `Open ${a.name}`, hint: `:${port}`, mini, run: () => window.open(portUrl(port), '_blank', 'noopener') });
      } else if (a.approved) {
        items.push({ label: `Start ${a.name}`, mini, run: () => startApp(a.id) });
      }
      items.push({ label: `Logs for ${a.name}`, mini, run: () => openDrawer(a.id, 'logs') });
    }
  }
  items.push({ label: 'Add apps', hint: 'N', run: () => openAdd() });
  if (apps.some(isUp)) items.push({ label: 'Stop all apps', run: stopEverything });
  if (apps.some((a) => a.approved && !isUp(a))) items.push({ label: 'Start all apps', run: startEverything });
  if (apps.some((a) => a.status === 'needs-approval')) items.push({ label: 'Review waiting plans', run: openReviewAll });
  items.push({ label: 'Settings', run: openSettings });
  items.push({ label: 'Export config', run: () => { window.location.href = '/api/export'; } });
  items.push({ label: 'Import config', run: pickImportFile });
  items.push({ label: 'Ask the AI', hint: '/', run: () => $('chatInput').focus() });
  return items;
}

export function openPalette() {
  const d = $('palette');
  if (d.open) { d.close(); return; }
  d.innerHTML = `<input id="palInput" placeholder="Search apps and actions…" aria-label="Search" autocomplete="off" role="combobox" aria-controls="palList" aria-expanded="true">
    <ul id="palList" role="listbox"></ul>
    <div class="foot"><span><kbd>↑</kbd> <kbd>↓</kbd> move</span><span><kbd>↵</kbd> do it</span><span><kbd>esc</kbd> close</span></div>`;
  const items = paletteItems();
  let shown = [];
  let sel = 0;
  const go = (item) => { d.close(); item?.run(); };
  const paint = () => {
    const q = $('palInput').value.trim().toLowerCase();
    // With no query, list each app once rather than every action.
    shown = (q ? items.filter((i) => i.label.toLowerCase().includes(q)) : items.filter((i) => !/^(Stop|Restart|Open|Start|Logs for) /.test(i.label) || /all apps/.test(i.label))).slice(0, 30);
    sel = Math.min(sel, Math.max(0, shown.length - 1));
    $('palList').innerHTML = shown.map((i, n) => `<li role="option" data-n="${n}" aria-selected="${n === sel}">${i.mini ? `<span class="mini">${i.mini}</span>` : ''}<span class="lbl">${esc(i.label)}</span>${i.hint ? `<small>${esc(i.hint)}</small>` : ''}</li>`).join('') || '<li aria-disabled="true"><span class="lbl muted">Nothing matches.</span></li>';
    $('palList').querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  };
  $('palInput').oninput = () => { sel = 0; paint(); };
  $('palInput').onkeydown = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); sel = Math.min(sel + 1, shown.length - 1); paint(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(sel - 1, 0); paint(); }
    if (e.key === 'Enter') { e.preventDefault(); go(shown[sel]); }
  };
  $('palList').onclick = (e) => { const li = e.target.closest('[data-n]'); if (li) go(shown[+li.dataset.n]); };
  d.onclick = (e) => { if (e.target === d) d.close(); };
  d.showModal();
  paint();
  $('palInput').focus();
}
