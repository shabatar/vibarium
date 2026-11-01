// Things you can do to an app.
import { confirmBox } from './dialogs.js';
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
    await api('POST', `apps/${id}/stop`, { service });
    if (!service && app?.approved) {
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

export function diagnose(id, service) {
  const k = `${id}/${service}`;
  ui.diagnosis[k] = 'loading';
  render();
  api('POST', `apps/${id}/diagnose`, { service }).then(({ text }) => {
    ui.diagnosis[k] = text;
  }).catch((err) => {
    delete ui.diagnosis[k];
    toast(err.message, { bad: true });
  }).finally(render);
}
