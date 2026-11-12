// The details panel for one app.
import { critter, scenery, skyFor } from './critter.js';
import { $, morph } from './dom.js';
import { ago, busyAttr, esc, memory, portLink, portUrl } from './format.js';
import { closeLogStream, startLogStream } from './logs.js';
import { LABELS, allPorts, appById, isUp, statusOf, ui } from './state.js';

export function openDrawer(id, tab = 'overview') {
  ui.returnFocus = id;
  ui.openId = id;
  ui.tab = tab;
  ui.editing = false;
  ui.logService = null;
  ui.logFilter = '';
  ui.errorsOnly = false;
  closeLogStream();
  $('drawer').hidden = false;
  $('drawerShade').hidden = false;
  for (const el of [$('top'), $('main'), $('chat')]) el.inert = true;
  morph($('drawer'), '');
  renderDrawer();
  $('drawer').querySelector('[data-act="close"]')?.focus();
}

export function closeDrawer() {
  ui.openId = null;
  closeLogStream();
  $('drawer').hidden = true;
  $('drawerShade').hidden = true;
  for (const el of [$('top'), $('main'), $('chat')]) el.inert = false;
  document.querySelector(`[data-open="${ui.returnFocus}"]`)?.focus({ preventScroll: true });
}

const copyBtn = (text) => `<button class="tiny" data-act="copy" data-text="${esc(text)}" aria-label="Copy">Copy</button>`;

export function flagsHtml(flags) {
  if (!flags?.length) return '';
  return `<ul class="flags">${flags.map((f) => `<li class="${esc(f.level)}"><span aria-hidden="true">${f.level === 'warn' ? '⚠️' : 'ℹ️'}</span><span>${esc(f.text)}</span></li>`).join('')}</ul>`;
}

function portConflict(app, s) {
  const owner = s.portTakenBy;
  if (!owner) return '';
  const who = owner.appName || owner.name;
  return `<div class="callout mb"><p>Port ${Number(s.expectedPort)} is in use by <strong>${esc(who)}</strong> (pid ${Number(owner.pid)}), so this can't start.</p>
    <div class="svc-actions"><button class="soft small" data-act="free-port" data-id="${app.id}" data-svc="${esc(s.name)}" data-who="${esc(who)}" data-port="${Number(s.expectedPort)}">Stop ${esc(who)}</button></div></div>`;
}

function serviceHtml(app, s) {
  const pillClass = s.status === 'running' ? 'running'
    : ['crashed', 'blocked'].includes(s.status) ? 'crashed'
      : ['starting', 'setup', 'stopping'].includes(s.status) ? 'starting' : '';
  const rows = [
    ['Command', `<code>${esc(s.command)}</code>${copyBtn(s.command)}`],
    s.resolves ? ['Runs', `<code>${esc(s.resolves)}</code>`] : null,
    s.setup ? ['Setup', `<code>${esc(s.setup)}</code> <span class="muted">${s.setupDone ? '(done)' : '(runs first)'}</span>`] : null,
    ['Folder', `<code>${esc(s.cwd)}</code>`],
    s.ports.length ? ['Ports', s.ports.map(portLink).join(' ')] : s.expectedPort ? ['Port', `<span class="muted">expects :${Number(s.expectedPort)}</span>`] : null,
    s.startedAt ? ['Uptime', esc(ago(s.startedAt))] : null,
    s.pids.length ? ['Usage', `${esc(memory(s.memMb))} · ${esc(s.cpu)}% CPU`] : null,
    s.processes.length ? ['Processes', s.processes.map((p) => `<code>${esc(p.name)}</code> <span class="muted">${Number(p.pid)}</span>`).join(', ')] : null,
    s.containers.length ? ['Containers', s.containers.map((c) => `<code>${esc(c)}</code>`).join(', ')] : null,
  ].filter(Boolean);
  const up = ['running', 'starting', 'setup'].includes(s.status);
  const busy = ui.busy.has(app.id);
  const multi = app.services.length > 1;
  const dx = ui.diagnosis[`${app.id}/${s.name}`];
  const failed = ['crashed', 'blocked'].includes(s.status) || s.waitingForPort;
  return `
    <section class="panel" data-k="svc-${esc(s.name)}">
      <h3>${esc(s.name)} <span class="pill ${pillClass}">${esc(LABELS[s.status] || s.status)}</span>${s.elsewhere ? '<span class="pill" title="Started from a terminal or another app">Started elsewhere</span>' : ''}</h3>
      ${s.status === 'crashed' ? `<div class="callout bad mb"><p>${esc(s.retrying ? `${s.error} Trying again (${s.retrying.attempt} of ${s.retrying.of})…` : s.gaveUp ? `${s.error} Gave up after 3 retries.` : s.error)}</p>${s.lastLine ? `<div class="crash-line">${esc(s.lastLine)}</div>` : ''}</div>` : ''}
      ${s.status === 'blocked' && !s.portTakenBy ? `<p class="bad-text">${esc(s.error)}</p>` : ''}
      ${s.status === 'setup' || s.status === 'starting' ? `<p class="muted mb">${s.status === 'setup' ? 'Installing what it needs. This only happens once.' : s.expectedPort ? `Waiting for it to open port ${Number(s.expectedPort)}…` : 'Getting ready…'}${s.lastLine ? `<br><code>${esc(s.lastLine)}</code>` : ''}</p>` : ''}
      ${s.note ? `<p class="muted mb">${esc(s.note)}</p>` : ''}
      ${s.waitingForPort ? `<p class="muted mb">It's alive but hasn't opened port ${Number(s.expectedPort)}. The logs may say why.</p>` : ''}
      ${portConflict(app, s)}
      ${s.elsewhere ? '<p class="muted mb">Vibarium can see and stop this, but its output goes wherever it was started. Restart it here to get logs.</p>' : ''}
      <dl class="kv">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('')}</dl>
      <div class="svc-actions">
        ${multi && app.approved && !up && s.status !== 'stopping' ? `<button class="soft small" data-act="start-svc" data-id="${app.id}" data-svc="${esc(s.name)}" ${busyAttr(busy)}>Start ${esc(s.name)}</button>` : ''}
        ${up && multi ? `<button class="soft small" data-act="stop-svc" data-id="${app.id}" data-svc="${esc(s.name)}" ${busyAttr(busy)}>Stop ${esc(s.name)}</button>` : ''}
        ${up && multi && app.approved ? `<button class="ghost small" data-act="restart-svc" data-id="${app.id}" data-svc="${esc(s.name)}" ${busyAttr(busy)}>Restart</button>` : ''}
        <button class="ghost small" data-act="show-logs" data-svc="${esc(s.name)}">Logs</button>
        ${failed ? `<button class="${dx === 'loading' ? 'ghost small is-busy' : 'ghost small'}" data-act="diagnose" data-id="${app.id}" data-svc="${esc(s.name)}" ${busyAttr(dx === 'loading')}>${dx === 'loading' ? 'Thinking…' : 'Ask AI why'}</button>` : ''}
      </div>
      ${diagnosisHtml(dx)}
    </section>`;
}

// What Vibarium worked out from the facts, and the AI's take when it had one.
export function diagnosisHtml(dx) {
  if (!dx || dx === 'loading') return '';
  const clues = dx.clues?.length ? `<p><strong>What the facts say:</strong></p><ul class="clues">${dx.clues.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>` : '';
  const ai = dx.text ? `<p class="dx-text"><strong>The AI's best guess:</strong>\n${esc(dx.text)}</p>` : '';
  const note = dx.note ? `<p class="muted">${esc(dx.note)}</p>` : '';
  return clues || ai ? `<div class="callout busy mt">${clues}${ai}${note}</div>` : '';
}

// The last stop left something running: what, why, and what you can do about it.
function stopProblemHtml(app) {
  const problem = app.stopProblem;
  if (!problem) return '';
  const dx = ui.diagnosis[`${app.id}/:stop`];
  const n = problem.leftovers.length;
  const items = problem.leftovers.map((l) => `<li><code>${esc(l.name)}</code> <span class="muted">${l.pid ? `pid ${Number(l.pid)}` : 'container'}${l.ports?.length ? ` · :${l.ports.map(Number).join(', :')}` : ''}</span><br><span>${esc(l.reason)}</span></li>`).join('');
  return `<div class="callout bad" data-k="stop-problem">
    <p><strong>${esc(app.name)} didn't fully stop.</strong> ${n === 1 ? 'One thing is' : `${n} things are`} still running:</p>
    <ul class="leftovers">${items}</ul>
    <div class="svc-actions">
      <button class="soft small" data-act="stop" data-id="${app.id}" ${busyAttr(ui.busy.has(app.id))}>Stop again</button>
      <button class="${dx === 'loading' ? 'ghost small is-busy' : 'ghost small'}" data-act="explain-stop" data-id="${app.id}" ${busyAttr(dx === 'loading')}>${dx === 'loading' ? 'Thinking…' : 'Ask AI why'}</button>
    </div>
    ${diagnosisHtml(dx)}
  </div>`;
}

function toggle(app, opt, label, help) {
  return `<label class="toggle"><input type="checkbox" data-opt="${opt}" data-id="${app.id}" ${app[opt] ? 'checked' : ''}><span class="track"></span><span><b>${esc(label)}</b><small>${esc(help)}</small></span></label>`;
}

function overviewTab(app) {
  const parts = [];
  const status = statusOf(app);
  if (status === 'reviewing') parts.push(reviewPanel(app));
  parts.push(stopProblemHtml(app));
  if (status === 'needs-approval' || status === 'no-plan') {
    parts.push(`<div class="callout" data-k="ask"><p>${status === 'no-plan' ? "The AI couldn't work out how to run this. You can tell it more, or write the plan yourself." : 'A plan is ready. Check the commands before anything runs.'}</p>
      <div class="svc-actions"><button class="primary small" data-act="tab" data-tab="plan">Open the plan</button></div></div>`);
  }
  if (app.summary) parts.push(`<p data-k="sum">${esc(app.summary)}</p>`);
  parts.push(...app.services.map((s) => serviceHtml(app, s)));
  if (app.strays.length) {
    parts.push(`<section class="panel" data-k="strays"><h3>Also running here</h3>
      <p class="muted mb">Started outside Vibarium, from this folder. Stop stops these too.</p>
      <dl class="kv">${app.strays.map((e) => `<dt><code>${esc(e.name)}</code></dt><dd>${e.ports.map(portLink).join(' ')} <span class="muted">${e.pid ? `pid ${Number(e.pid)}` : 'container'}</span></dd>`).join('')}</dl></section>`);
  }
  parts.push(`<section class="panel" data-k="opts"><h3>Options</h3>
    ${toggle(app, 'autoStart', 'Start with Vibarium', 'Starts this app whenever Vibarium opens.')}
    ${toggle(app, 'keepAwake', 'Restart if it crashes', 'Tries up to 3 times, then stops and tells you.')}
    ${toggle(app, 'pinned', 'Pin to the top', 'Keeps it first in the list.')}
  </section>`);
  parts.push(`<section class="panel" data-k="about"><dl class="kv">
    <dt>Folder</dt><dd><code>${esc(app.path)}</code>${copyBtn(app.path)}</dd>
    ${app.stack.length ? `<dt>Built with</dt><dd>${esc(app.stack.join(', '))}</dd>` : ''}
    <dt>Added</dt><dd>${esc(new Date(app.addedAt).toLocaleDateString())}</dd>
    <dt>Plan by</dt><dd>${esc(planSource(app))}</dd>
    </dl>
    <div class="svc-actions">
      <button class="ghost small" data-act="reveal" data-id="${app.id}">Finder</button>
      <button class="ghost small" data-act="open-in" data-id="${app.id}" data-target="terminal">Terminal</button>
      ${ui.state.tools.editor ? `<button class="ghost small" data-act="open-in" data-id="${app.id}" data-target="editor">${esc(ui.state.tools.editor)}</button>` : ''}
      <a class="ghost small" href="/api/apps/${app.id}/export" download>Export config</a>
      <button class="ghost small" data-act="rename" data-id="${app.id}">Rename</button>
      <button class="danger small" data-act="remove" data-id="${app.id}">Remove</button>
    </div></section>`);
  return parts.join('');
}

function planSource(app) {
  if (app.planSource === 'agent') return `Local AI (${app.planModel})`;
  if (app.planSource === 'heuristic') return 'Best guess, no AI';
  if (app.planSource === 'you') return 'You';
  if (app.planSource === 'import') return 'Imported file';
  return 'No plan yet';
}

const STEP_ICON = { start: '🐾', look: '👀', read: '📖', retry: '🤔', done: '✅', fallback: '🪄' };

function reviewPanel(app) {
  const r = app.review;
  if (!r) return '';
  const active = r.state === 'running' || r.state === 'queued';
  const steps = (r.steps || []).map((s) => `<li><span class="tick" aria-hidden="true">${STEP_ICON[s.kind] || '·'}</span><span>${esc(s.text)}</span></li>`).join('');
  return `<section class="panel" data-k="review"><h3>${active ? (r.state === 'queued' ? 'Waiting for the AI' : `Reviewing… ${ago(r.startedAt)}`) : 'What the AI did'}</h3>
    ${active && r.state === 'running' ? '<p class="muted mb">Usually under a minute. It only reads files, and it never opens .env files or keys.</p>' : ''}
    ${steps ? `<ul class="steps">${steps}</ul>` : ''}
    ${r.note ? `<p class="muted mt">${esc(r.note)}</p>` : ''}
    ${active ? `<div class="svc-actions"><button class="ghost small" data-act="cancel-review" data-id="${app.id}">Cancel</button></div>` : ''}</section>`;
}

function planTab(app) {
  if (statusOf(app) === 'reviewing') return reviewPanel(app);
  if (ui.editing) return planEditor(app);
  const parts = [];
  if (app.services.length) {
    const warned = app.concerns || app.services.some((s) => s.flags.some((f) => f.level === 'warn'));
    if (app.concerns) parts.push(`<div class="callout bad" data-k="concerns"><p><strong>The AI is worried:</strong> ${esc(app.concerns)}</p></div>`);
    if (!app.approved) {
      parts.push(`<div class="callout" data-k="check"><p><strong>${warned ? 'Worth a closer look.' : 'Do these look right?'}</strong> These exact commands will run on your computer. AI can get things wrong and project files can mislead it, so nothing runs until you say so.</p></div>`);
    }
    if (app.planSource === 'heuristic') parts.push(`<div class="callout busy" data-k="guess"><p>${esc(app.review?.note || 'No AI looked at this.')} This is a best guess from the project files.</p></div>`);
    if (app.summary) parts.push(`<p data-k="sum">${esc(app.summary)}</p>`);
    parts.push(app.services.map((s) => `<section class="panel" data-k="plan-${esc(s.name)}"><h3>${esc(s.name)}</h3><dl class="kv">
      <dt>Run</dt><dd><code>${esc(s.command)}</code>${copyBtn(s.command)}</dd>
      ${s.resolves ? `<dt>Which runs</dt><dd><code>${esc(s.resolves)}</code></dd>` : ''}
      <dt>In folder</dt><dd><code>${esc(s.cwd)}</code></dd>
      ${s.setup ? `<dt>Once, first</dt><dd><code>${esc(s.setup)}</code>${s.setupDone ? ' <span class="muted">(already done)</span>' : ''}</dd>` : ''}
      ${s.expectedPort ? `<dt>Port</dt><dd>${Number(s.expectedPort)}</dd>` : ''}
    </dl>${flagsHtml(s.flags)}
    ${s.scripts.map((script) => `<details class="script"><summary>Read ${esc(script.file)}</summary><pre>${esc(script.text)}</pre></details>`).join('')}</section>`).join(''));
    parts.push(`<div class="svc-actions" data-k="plan-act">
      ${!app.approved ? `<button class="primary" data-act="approve-start" data-id="${app.id}" data-hash="${esc(app.planHash)}">Approve and start</button><button class="soft" data-act="approve" data-id="${app.id}" data-hash="${esc(app.planHash)}">Just approve</button>` : ''}
      <button class="ghost" data-act="edit-plan">Edit</button></div>`);
  } else {
    parts.push(`<div class="callout bad" data-k="noplan"><p>${esc(app.review?.state === 'cancelled' ? 'Review cancelled.' : app.review?.note || 'No plan yet.')}</p></div>
      <div class="svc-actions" data-k="plan-act"><button class="primary" data-act="edit-plan">Write the plan myself</button></div>`);
  }
  parts.push(`<section class="panel" data-k="again"><h3>Ask the AI again</h3>
    <label class="field">Anything it should know? (optional)<input id="reviewHint" placeholder="e.g. it starts with make dev"></label>
    <div class="svc-actions"><button class="soft small" data-act="review" data-id="${app.id}">Review again</button></div></section>`);
  if (app.review?.steps?.length) parts.push(reviewPanel(app));
  return parts.join('');
}

function planEditor(app) {
  const list = app.services.length ? app.services : [{ name: 'app', cwd: '.', command: '', setup: '', expectedPort: '' }];
  return `<form id="planForm" class="field-stack" data-keep data-k="edit">
    <p class="muted">Saving counts as approval, since these are your own words.</p>
    ${list.map((s) => `<section class="panel plan-svc">
      <div class="field-row">
        <label class="field">Name<input name="name" value="${esc(s.name)}" required></label>
        <label class="field">Folder<input name="cwd" class="mono" value="${esc(s.cwd)}"></label>
        <label class="field">Port<input name="port" inputmode="numeric" value="${esc(s.expectedPort ?? '')}"></label>
      </div>
      <div class="field-stack">
        <label class="field">Command<input name="command" class="mono" value="${esc(s.command)}" required></label>
        <label class="field">Setup, run once first (optional)<input name="setup" class="mono" value="${esc(s.setup ?? '')}"></label>
      </div>
      <div class="svc-actions"><button type="button" class="ghost small" data-act="drop-svc">Remove service</button></div>
    </section>`).join('')}
    <div class="svc-actions">
      <button class="primary" type="submit">Save</button>
      <button class="ghost" type="button" data-act="add-svc">Add a service</button>
      <button class="ghost" type="button" data-act="cancel-edit">Cancel</button>
    </div></form>`;
}

function logsTab(app) {
  const { services } = app;
  if (!services.length) return '<p class="muted" data-k="nologs">No services yet, so no logs yet.</p>';
  const current = services.find((s) => s.name === ui.logService)?.name || services[0].name;
  ui.logService = current;
  const svc = services.find((s) => s.name === current);
  return `<div class="logs-wrap" data-k="logs">
    <div class="logs-bar">
      ${services.length > 1 ? `<div class="seg" role="group" aria-label="Service">${services.map((s) => `<button data-act="log-svc" data-svc="${esc(s.name)}" aria-pressed="${s.name === current}">${esc(s.name)}</button>`).join('')}</div>` : ''}
      <input type="search" id="logFilter" placeholder="Filter…" aria-label="Filter logs">
      <button class="ghost small errors-toggle" data-act="errors-only" aria-pressed="${ui.errorsOnly}">Errors</button>
      <button class="ghost small" data-act="copy-logs">Copy</button>
      <button class="ghost small" data-act="clear-logs" data-id="${app.id}">Clear</button>
    </div>
    ${svc.elsewhere ? `<div class="callout"><p>This was started outside Vibarium, so its output goes wherever it was started.</p>${app.approved ? `<div class="svc-actions"><button class="soft small" data-act="restart" data-id="${app.id}">Restart it here to get logs</button></div>` : ''}</div>` : ''}
    <div class="logs-box">
      <pre class="logs" id="logs" tabindex="0" data-keep></pre>
      <button class="jump" id="logJump" data-keep hidden>↓ Latest</button>
    </div>
  </div>`;
}

export function renderDrawer() {
  const app = ui.openId && appById(ui.openId);
  if (!app) { if (ui.openId) closeDrawer(); return; }
  const status = statusOf(app);
  const busy = ui.busy.has(app.id);
  const open = allPorts(app)[0];
  let action = '';
  if (status === 'stopping') {
    action = '<button class="soft is-busy" disabled>Stopping</button>';
  } else if (status !== 'reviewing' && isUp(app)) {
    action = `${open ? `<a class="primary" href="${portUrl(open)}" target="_blank" rel="noopener noreferrer">Open ↗</a>` : ''}
      <button class="soft" data-act="stop" data-id="${app.id}" ${busyAttr(busy)}>Stop</button>
      ${app.approved ? `<button class="ghost" data-act="restart" data-id="${app.id}" ${busyAttr(busy)}>Restart</button>` : ''}`;
  } else if (app.approved && status !== 'reviewing') {
    action = `<button class="${busy ? 'primary is-busy' : 'primary'}" data-act="start" data-id="${app.id}" ${busyAttr(busy)}>${status === 'crashed' ? 'Try again' : 'Start'}</button>`;
  }
  const panel = ui.tab === 'overview' ? overviewTab(app) : ui.tab === 'plan' ? planTab(app) : logsTab(app);

  morph($('drawer'), `
    <div class="drawer-hero sky-${skyFor(status)}" data-k="hero">
      ${scenery(app.name, status)}
      <button class="pet" data-act="pet" aria-label="Pet ${esc(app.name)}">${critter(app.name, status)}</button>
      <button class="close" data-act="close" aria-label="Close">×</button>
    </div>
    <div class="drawer-head" data-k="head">
      <div class="drawer-title">
        <h2>${esc(app.name)}</h2>
        <span class="pill ${esc(status)}">${esc(LABELS[status] || status)}</span>
      </div>
      <div class="drawer-actions">${action}</div>
    </div>
    <div class="tabs" role="tablist" data-k="tabs">
      ${[['overview', 'Overview'], ['logs', 'Logs'], ['plan', 'Run plan']].map(([k, label]) => `<button class="tab" role="tab" aria-selected="${ui.tab === k}" data-act="tab" data-tab="${k}">${label}${k === 'plan' && !app.approved && app.services.length ? '<span class="badge" title="Waiting for your OK"></span>' : ''}</button>`).join('')}
    </div>
    <div class="tabpanel" data-k="panel-${ui.tab}-${app.id}${ui.editing ? '-edit' : ''}">${panel}</div>`);

  if (ui.tab === 'logs' && ui.logService) {
    const k = `${app.id}/${ui.logService}`;
    if (ui.logStreamKey !== k) startLogStream(app);
  } else {
    closeLogStream();
  }
}
