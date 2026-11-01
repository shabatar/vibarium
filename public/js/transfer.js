// Exporting and importing project setups. Commands in an imported file come from outside,
// so they're shown before anything happens, and every plan still has to be approved.
import { flagsHtml } from './drawer.js';
import { modal } from './dialogs.js';
import { esc, plural, tildify } from './format.js';
import { $ } from './dom.js';
import { api, toast } from './state.js';

const MAX_FILE_BYTES = 900 * 1024; // leaves room within the server's request limit

const ACTION_LABELS = {
  add: 'New',
  update: 'Replaces its plan',
  keep: 'Already set up',
  skip: "Can't import",
};

export function pickImportFile() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,application/json';
  input.hidden = true;
  input.onchange = () => {
    if (input.files[0]) readImportFile(input.files[0]);
    input.remove();
  };
  document.body.append(input); // some browsers ignore a file picker that isn't on the page
  input.click();
}

async function readImportFile(file) {
  if (file.size > MAX_FILE_BYTES) {
    toast('That file is too big to be a Vibarium config.', { bad: true });
    return;
  }
  let config;
  try {
    config = JSON.parse(await file.text());
  } catch {
    toast("That file isn't valid JSON.", { bad: true });
    return;
  }
  try {
    const { items } = await api('POST', 'import/preview', { config });
    showPreview(config, items);
  } catch (err) {
    toast(err.message, { bad: true });
  }
}

function itemHtml(item) {
  const importable = item.action !== 'skip';
  const risky = item.concerns || item.services.some((s) => s.flags.some((f) => f.level === 'warn'));
  const checked = importable && !risky && item.action !== 'keep';
  return `<li><label>
    <input type="checkbox" value="${item.index}" ${importable ? '' : 'disabled'} ${checked ? 'checked' : ''}>
    <span class="grow">
      <strong>${esc(item.name)}</strong> <span class="chip">${esc(ACTION_LABELS[item.action])}</span>
      ${item.path ? `<span class="cmd">${esc(tildify(item.path))}</span>` : ''}
      ${item.reason ? `<span class="muted block">${esc(item.reason)}</span>` : ''}
      ${item.planProblem ? `<span class="muted block">Its plan doesn't fit this folder, so the AI will look it over instead: ${esc(item.planProblem)}</span>` : ''}
      ${item.concerns ? `<ul class="flags"><li class="warn"><span aria-hidden="true">⚠️</span><span>${esc(item.concerns)}</span></li></ul>` : ''}
      ${item.services.map((s) => `<span class="cmd">${esc(s.setup ? `${s.setup}  →  ` : '')}${esc(s.command)}</span>${flagsHtml(s.flags.filter((f) => f.level === 'warn'))}`).join('')}
    </span></label></li>`;
}

function showPreview(config, items) {
  const d = modal();
  d.onclose = null;
  if (!items.length) {
    toast('That file has no apps in it.');
    return;
  }
  d.innerHTML = `<h2>Import ${plural(items.length, 'app')}</h2>
    <p class="muted">Nothing runs from this. Each imported plan still waits for your OK. Anything flagged starts unticked.</p>
    <div class="dialog-body"><ul class="queue" id="importList">${items.map(itemHtml).join('')}</ul></div>
    <div class="dialog-foot"><button class="ghost" type="button" id="iCancel">Cancel</button><button class="primary" type="button" id="iGo">Import</button></div>`;
  d.showModal();
  $('iGo').focus();
  $('iCancel').onclick = () => d.close();
  $('iGo').onclick = async () => {
    const indexes = [...d.querySelectorAll('#importList input:checked')].map((i) => Number(i.value));
    if (!indexes.length) {
      toast('Tick at least one.', { bad: true });
      return;
    }
    try {
      const out = await api('POST', 'import', { config, indexes });
      d.close();
      const done = out.added + out.updated + out.unchanged;
      const first = out.skipped[0];
      if (first) toast(`Imported ${plural(done, 'app')}. Skipped ${first.name}: ${first.reason}`, { bad: true });
      else toast(`Imported ${plural(done, 'app')}.${out.added + out.updated ? ' Check their plans before starting them.' : ''}`);
    } catch (err) {
      toast(err.message, { bad: true });
    }
  };
}
