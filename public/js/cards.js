// The grid of apps.
import { critter, scenery, skyFor, logo } from './critter.js';
import { $, morph } from './dom.js';
import { ago, busyAttr, esc, memory, plural, portLink, portUrl, shortPath, tildify } from './format.js';
import { ATTENTION, FILTERS, LABELS, allPorts, bestModel, isUp, statusOf, ui } from './state.js';

function cardNote(app, status) {
  if (app.missing) return { bad: true, text: 'This folder has gone missing.' };
  if (status === 'reviewing') {
    if (app.review?.state === 'queued') return { text: 'Waiting for its turn with the AI.' };
    return { text: app.review?.steps?.at(-1)?.text || 'Having a look around…' };
  }
  if (status === 'starting') {
    const s = app.services.find((x) => x.lastLine);
    return s ? { log: true, text: s.lastLine } : { text: 'Getting ready…' };
  }
  const bad = app.services.find((s) => s.status === 'crashed' || s.status === 'blocked');
  if (bad) {
    if (bad.retrying) return { bad: true, text: `Crashed. Trying again (${bad.retrying.attempt} of ${bad.retrying.of})…` };
    return { bad: true, log: bad.status === 'crashed' && !!bad.lastLine, text: bad.status === 'crashed' ? (bad.lastLine || bad.error) : bad.error };
  }
  if (status === 'needs-approval') return { log: true, text: app.services.map((s) => s.command).join('  ·  ') };
  if (status === 'no-plan') {
    if (app.review?.state === 'cancelled') return { text: 'Review cancelled. Run it again or write the plan yourself.' };
    return { bad: true, text: app.review?.note || "Couldn't work out how to run this." };
  }
  const taken = app.services.find((s) => s.portTakenBy);
  if (taken) return { text: `Port ${taken.expectedPort} is in use by ${taken.portTakenBy.appName || taken.portTakenBy.name}.` };
  if (app.services.some((s) => s.elsewhere) || app.strays.length) {
    return { text: app.approved ? 'Started outside Vibarium.' : 'Started outside Vibarium. Its plan is waiting for your OK.' };
  }
  return app.summary ? { text: app.summary } : null;
}

function habitat(app, status, extra = '') {
  return `<div class="habitat sky-${skyFor(status)}">
    ${scenery(app.name, status)}
    <button class="pet" data-act="pet" aria-label="Pet ${esc(app.name)}" title="Pet ${esc(app.name)}">${critter(app.name, status)}</button>
    ${extra}
  </div>`;
}

function cardAction(app, status, ports) {
  const busy = ui.busy.has(app.id);
  const id = app.id;
  const name = esc(app.name);
  const bad = app.services.find((s) => s.status === 'crashed');
  if (status === 'reviewing') return `<button class="ghost small" data-act="cancel-review" data-id="${id}" aria-label="Cancel review of ${name}">Cancel</button>`;
  if (status === 'needs-approval') return `<button class="primary small" data-act="openplan" data-id="${id}" aria-label="Review plan for ${name}">Review plan</button>`;
  if (status === 'no-plan') return `<button class="soft small" data-act="openplan" data-id="${id}">Help it out</button>`;
  if (status === 'stopping') return '<button class="soft small is-busy" disabled>Stopping</button>';
  if (status === 'starting') return `<button class="soft small" data-act="stop" data-id="${id}" aria-label="Stop ${name}">Stop</button>`;
  if (isUp(app)) {
    return `${ports[0] ? `<a class="primary small" href="${portUrl(ports[0])}" target="_blank" rel="noopener noreferrer" aria-label="Open ${name}">Open ↗</a>` : ''}
      <button class="soft small" data-act="stop" data-id="${id}" ${busyAttr(busy)} aria-label="Stop ${name}">Stop</button>
      ${app.stopProblem ? `<button class="ghost small" data-act="explain-stop" data-id="${id}" aria-label="Why is ${name} still running?">Why still on?</button>`
    : app.approved ? `<button class="ghost small" data-act="restart" data-id="${id}" ${busyAttr(busy)} aria-label="Restart ${name}">Restart</button>` : ''}`;
  }
  if (bad) {
    return `<button class="primary small" data-act="start" data-id="${id}" ${busyAttr(busy)} aria-label="Try ${name} again">Try again</button>
      <button class="ghost small" data-act="ask-why" data-id="${id}" data-svc="${esc(bad.name)}" aria-label="Ask AI why ${name} crashed">Ask AI why</button>`;
  }
  return `<button class="${busy ? 'primary small is-busy' : 'primary small'}" data-act="start" data-id="${id}" ${busyAttr(busy)} aria-label="Start ${name}">Start</button>`;
}

function cardHtml(app) {
  const status = statusOf(app);
  const running = app.services.filter((s) => s.status === 'running');
  const mem = running.reduce((n, s) => n + s.memMb, 0);
  const started = running.map((s) => s.startedAt).filter(Boolean);
  const ports = allPorts(app);
  const meta = [
    ...ports.map(portLink),
    mem ? `<span>${memory(mem)}</span>` : '',
    started.length ? `<span>up ${ago(Math.min(...started))}</span>` : '',
    app.services.length > 1 ? `<span>${running.length}/${app.services.length} services</span>` : '',
  ].filter(Boolean).join('');
  const note = cardNote(app, status);
  const action = cardAction(app, status, ports);

  return `
    <article class="card" data-k="${app.id}" data-open="${app.id}" tabindex="0" aria-label="${esc(app.name)}, ${esc(LABELS[status] || status)}">
      ${habitat(app, status, `<span class="pill ${esc(status)}">${esc(LABELS[status] || status)}</span>${app.pinned ? '<span class="pin" title="Pinned">📌</span>' : ''}`)}
      <div class="card-body">
        <div class="card-title"><h2>${esc(app.name)}</h2></div>
        <div class="card-path" title="${esc(app.path)}">${esc(shortPath(app.path))}</div>
        ${app.stack.length ? `<div class="chips-row">${app.stack.map((c) => `<span class="chip">${esc(c)}</span>`).join('')}</div>` : ''}
        ${meta ? `<div class="card-meta">${meta}</div>` : ''}
        ${note ? `<div class="card-note ${note.bad ? 'bad' : ''} ${note.log ? 'log' : ''}">${esc(note.text)}</div>` : ''}
        <div class="card-actions">${action}</div>
      </div>
    </article>`;
}

function visibleApps() {
  const pred = FILTERS.find(([k]) => k === ui.filter)[2];
  const q = ui.query.trim().toLowerCase();
  return ui.state.apps
    .filter((a) => pred(statusOf(a)))
    .filter((a) => !q || a.name.toLowerCase().includes(q) || a.path.toLowerCase().includes(q) || a.stack.some((s) => s.toLowerCase().includes(q)))
    .map((a, i) => [a, i])
    .sort(([a, i], [b, j]) => (b.pinned - a.pinned) || (i - j))
    .map(([a]) => a);
}

function renderToolbar() {
  const { apps } = ui.state;
  if (apps.length < 2) { morph($('toolbar'), ''); return; }
  const pills = FILTERS.map(([k, label, pred]) => {
    const n = apps.filter((a) => pred(statusOf(a))).length;
    if (k !== 'all' && k !== ui.filter && !n) return '';
    return `<button class="filter" data-k="f-${k}" data-act="filter" data-filter="${k}" aria-pressed="${ui.filter === k}">${label}<span class="n">${n}</span></button>`;
  }).join('');
  const up = apps.some(isUp);
  const startable = apps.some((a) => a.approved && !isUp(a) && a.status === 'stopped');
  morph($('toolbar'), `${pills}
    ${startable ? '<button class="filter" data-k="start-all" data-act="start-all">Start all</button>' : ''}
    ${up ? '<button class="filter" data-k="stop-all" data-act="stop-all">Stop all</button>' : ''}
    ${apps.length >= 6 ? `<input type="search" data-k="q" id="appSearch" placeholder="Filter apps…" aria-label="Filter apps">` : ''}`);
}

function renderBanner() {
  const waiting = ui.state.apps.filter((a) => a.status === 'needs-approval');
  const html = waiting.length
    ? `<div class="banner"><span>${waiting.length === 1 ? `${esc(waiting[0].name)} is` : `${waiting.length} apps are`} ready to go. Check the commands before anything runs.</span>
       <button class="primary small" data-act="${waiting.length === 1 ? 'openplan' : 'review-all'}" data-id="${waiting[0].id}">Review ${waiting.length === 1 ? 'plan' : 'all'}</button></div>`
    : '';
  morph($('banner'), html);
}

function renderEmpty() {
  const near = ui.suggest || [];
  const box = $('empty');
  if (ui.state.apps.length || !ui.loaded) { morph(box, ''); return; }
  morph(box, `<div class="welcome">
    <div class="jar-big" aria-hidden="true">${logo('stopped')}</div>
    <h2>Your vibarium is empty</h2>
    <p>Bring in your apps, and start or stop any of them from here.</p>
    <div class="how">
      <div><strong>1. Add a folder</strong>One app, or a folder full of them.</div>
      <div><strong>2. AI looks it over</strong>A local model works out how to run each one.</div>
      <div><strong>3. You say OK</strong>Check the commands once, then it's one click.</div>
    </div>
    ${near.length ? `<div class="nearby">${near.map((s) => `<div class="nearby-row" data-k="${esc(s.path)}"><span><strong>${esc(tildify(s.path))}</strong><span class="muted"> · ${plural(s.count, 'app')} found</span></span>
      <button class="primary small" data-act="add-from" data-path="${esc(s.path)}">Bring them in</button></div>`).join('')}</div>` : ''}
    <button class="${near.length ? 'ghost' : 'primary'}" data-act="add">Choose another folder</button>
  </div>`);
}

export function renderGrid() {
  const { apps } = ui.state;
  const shown = visibleApps();
  morph($('grid'), shown.length || !apps.length ? shown.map(cardHtml).join('') : `<div class="none" data-k="none">Nothing here. <button class="tiny" data-act="clear-filter">Show all apps</button></div>`);
  renderEmpty();
  renderBanner();
  renderToolbar();

  const count = (pred) => apps.filter((a) => pred(a.status)).length;
  const bits = [];
  if (!apps.length) bits.push('A cosy home for your apps');
  else {
    const up = count((s) => ['running', 'partial', 'starting'].includes(s));
    const down = count((s) => s === 'stopped');
    if (up || !down) bits.push(`${up} running`);
    if (down) bits.push(`${down} stopped`);
  }
  const crashed = count((s) => s === 'crashed');
  if (crashed) bits.push(`${crashed} crashed`);
  const ask = count((s) => s === 'needs-approval');
  if (ask) bits.push(`${ask} waiting for you`);
  const looking = count((s) => s === 'reviewing');
  if (looking) bits.push(`${looking} being reviewed`);
  $('tally').textContent = bits.join(' · ');

  const needs = apps.filter((a) => ATTENTION.includes(a.status)).length;
  document.title = needs ? `(${needs}) Vibarium` : 'Vibarium';

  const { online } = ui.state.ollama;
  $('ollamaDot').className = `dot ${online ? 'on' : 'off'}`;
  $('ollamaLabel').textContent = online ? (ui.state.settings.scoutModel || bestModel() || 'No models') : 'Ollama is off';
}
