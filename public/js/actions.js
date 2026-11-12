// Things you can do to an app.
import { confirmBox } from './dialogs.js';
import { openDrawer } from './drawer.js';
import { plural } from './format.js';
import { render } from './render.js';
import { act, api, appById, isUp, toast, ui } from './state.js';

export function startApp(id, service) {
  ui.watching.add(id);
  return act(id, () => api('POST', `apps/${id}/start`, { service }).then(reportResults), { status: service ? undefined : 'starting' });
}

export function stopApp(id, service) {
  const app = appById(id);
  const name = app?.name;
  return act(id, async () => {
    const out = await api('POST', `apps/${id}/stop`, { service });
    if (out.leftovers?.length) {
      const what = out.leftovers.length === 1 ? 'one process is' : `${out.leftovers.length} processes are`;
      toast(`${name} didn't fully stop: ${what} still running.`, { bad: true, action: { label: 'Why?', fn: () => explainStop(id) } });
    } else if (!service && app?.approved) {
      toast(`${name} stopped`, { action: { label: 'Undo', fn: () => startApp(id) } });
    }
  }, { status: service ? undefined : 'stopping' });
}

export function restartApp(id, service) {
  ui.watching.add(id);
  return act(id, () => api('POST', `apps/${id}/restart`, { service }).then(reportResults), { status: service ? undefined : 'starting' });
}

function reportResults(out) {
  const failed = out.results?.filter((r) => !r.ok) || [];
  if (failed.length) toast(failed.map((r) => r.message).join(' '), { bad: true });
  return out;
}

export async function stopEverything() {
  const up = ui.state.apps.filter(isUp);
  const elsewhere = up.some((a) => a.strays.length || a.services.some((s) => s.elsewhere));
  const yes = await confirmBox({
    title: `Stop ${plural(up.length, 'app')}?`,
    body: `${up.map((a) => a.name).join(', ')}.${elsewhere ? ' This includes apps started outside Vibarium.' : ''}`,
    confirm: 'Stop them all',
    danger: true,
  });
  if (!yes) return;
  await act('all', () => api('POST', 'stop-all'), { okText: 'All stopped.' });
}

export function startEverything() {
  const list = ui.state.apps.filter((a) => a.approved && !isUp(a));
  for (const a of list) startApp(a.id);
  toast(list.length ? `Starting ${plural(list.length, 'app')}…` : 'Nothing to start.');
}

// Opens the app and asks why its last stop left things running.
export function explainStop(id) {
  if (ui.openId !== id) openDrawer(id);
  diagnose(id, null, 'stop');
}

// The answer is { text, clues, note, model }: clues come from the facts, text from the AI.
export function diagnose(id, service, kind = 'crash') {
  const k = kind === 'stop' ? `${id}/:stop` : `${id}/${service}`;
  ui.diagnosis[k] = 'loading';
  render();
  api('POST', `apps/${id}/diagnose`, { service, kind }).then((answer) => {
    ui.diagnosis[k] = answer;
  }).catch((err) => {
    delete ui.diagnosis[k];
    toast(err.message, { bad: true });
  }).finally(render);
}
