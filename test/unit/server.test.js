import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createVibarium } from '../../server/server.js';
import { Store } from '../../server/store.js';
import { tempDir, write, waitFor } from '../helpers.js';

const approve = async (call, id) => {
  const app = (await call('GET', 'state')).body.apps.find((a) => a.id === id);
  return call('POST', `apps/${id}/approve`, { planHash: app.planHash });
};

async function boot(t) {
  const root = tempDir(t);
  const store = new Store(path.join(root, 'data'));
  store.settings.ollamaUrl = 'http://127.0.0.1:9'; // no AI in these tests
  const vibarium = createVibarium({ port: 0, store });
  const port = await vibarium.listen();
  t.after(() => vibarium.close());
  const call = async (method, url, body, headers = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/${url}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: method === 'GET' ? undefined : JSON.stringify(body || {}),
    });
    return { status: res.status, body: await res.json() };
  };
  return { root, port, vibarium, call };
}

function rawRequest(port, opts, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, ...opts }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end(body);
  });
}

test('other websites cannot drive the API', async (t) => {
  const { port } = await boot(t);
  const json = { 'content-type': 'application/json' };
  const post = (headers) => rawRequest(port, { method: 'POST', path: '/api/stop-all', headers }, '{}');

  assert.equal(await post({ ...json, origin: 'https://evil.example' }), 403, 'foreign origin');
  assert.equal(await post({ ...json, origin: 'null' }), 403, 'sandboxed origin');
  assert.equal(await post({ ...json, host: 'evil.example' }), 403, 'dns rebinding');
  assert.equal(await post({ 'content-type': 'text/plain' }), 415, 'simple form post');
  assert.equal(await post({ ...json, origin: `http://localhost:${port}` }), 200, 'our own page');

  const get = (headers) => rawRequest(port, { method: 'GET', path: '/api/state', headers });
  assert.equal(await get({ 'sec-fetch-site': 'cross-site' }), 403, 'cross-site read');
  assert.equal(await get({ host: 'evil.example' }), 403, 'rebinding read');

  const page = await rawRequest(port, { method: 'GET', path: '/', headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' } });
  assert.equal(page, 200, 'following a link to the page still works');
});

test('only 127.0.0.1 is bound', async (t) => {
  const { vibarium } = await boot(t);
  assert.equal(vibarium.server.address().address, '127.0.0.1');
});

test('with Ollama off an app still gets a best-guess plan, which needs approval', async (t) => {
  const { root, call } = await boot(t);
  const appDir = write(path.join(root, 'apps', 'cute'), { 'package.json': { scripts: { start: 'node s.js' } }, 's.js': '' });

  const scan = await call('POST', 'scan', { path: path.join(root, 'apps') });
  assert.deepEqual(scan.body.found.map((f) => f.name), ['cute']);

  const { body: { added: [id] } } = await call('POST', 'apps', { paths: [appDir] });
  const app = await waitFor(async () => {
    const a = (await call('GET', 'state')).body.apps.find((x) => x.id === id);
    return a.status === 'needs-approval' ? a : null;
  }, 8000, 'plan');
  assert.equal(app.planSource, 'heuristic');
  assert.equal(app.services[0].command, 'npm start');

  assert.equal((await call('POST', `apps/${id}/start`)).status, 409);
  assert.equal((await approve(call, id)).status, 200);

  const again = await call('POST', 'apps', { paths: [appDir] });
  assert.equal(again.body.added[0], id, 'adding twice keeps one entry');
});

test('a bad plan edit is refused, a good one counts as approved', async (t) => {
  const { root, call } = await boot(t);
  const appDir = write(path.join(root, 'cute'), { 'package.json': { scripts: { start: 'x' } } });
  const { body: { added: [id] } } = await call('POST', 'apps', { paths: [appDir] });
  await waitFor(async () => (await call('GET', 'state')).body.apps[0].status === 'needs-approval', 8000, 'plan');

  const bad = await call('PUT', `apps/${id}/plan`, { services: [{ name: 'w', cwd: '/etc', command: 'ls' }] });
  assert.equal(bad.status, 422);
  const good = await call('PUT', `apps/${id}/plan`, { services: [{ name: 'w', cwd: '.', command: 'sleep 1' }] });
  assert.equal(good.status, 200);
  const app = (await call('GET', 'state')).body.apps[0];
  assert.equal(app.approved, true);
  assert.equal(app.planSource, 'you');
});

test('removing an app leaves its files alone', async (t) => {
  const { root, call } = await boot(t);
  const appDir = write(path.join(root, 'cute'), { 'package.json': { scripts: { start: 'x' } } });
  const { body: { added: [id] } } = await call('POST', 'apps', { paths: [appDir] });
  await waitFor(async () => (await call('GET', 'state')).body.apps[0].status === 'needs-approval', 8000, 'plan');
  assert.equal((await call('DELETE', `apps/${id}`)).status, 200);
  assert.equal((await call('GET', 'state')).body.apps.length, 0);
  assert.ok(fs.existsSync(path.join(appDir, 'package.json')));
});

test('Vibarium will not manage itself', async (t) => {
  const { call } = await boot(t);
  const res = await call('POST', 'apps', { paths: [path.resolve(import.meta.dirname, '..', '..')] });
  assert.equal(res.status, 400);
});

test('pin, start-with-Vibarium and keep-running are saved', async (t) => {
  const { root, call } = await boot(t);
  const appDir = write(path.join(root, 'cute'), { 'package.json': { scripts: { start: 'x' } } });
  const { body: { added: [id] } } = await call('POST', 'apps', { paths: [appDir] });
  await call('PUT', `apps/${id}/options`, { pinned: true, keepAwake: true, approved: true, path: '/etc' });
  const app = (await call('GET', 'state')).body.apps[0];
  assert.equal(app.pinned, true);
  assert.equal(app.keepAwake, true);
  assert.equal(app.autoStart, false);
  assert.equal(app.approved, false, 'options cannot be used to approve a plan');
  assert.equal(app.path, appDir);
});

test('logs can be cleared, and a service name cannot climb out of the logs folder', async (t) => {
  const { root, call, vibarium } = await boot(t);
  const appDir = write(path.join(root, 'cute'), { 'package.json': { scripts: { start: 'x' } } });
  const { body: { added: [id] } } = await call('POST', 'apps', { paths: [appDir] });
  const logFile = vibarium.supervisor.logPath(id, 'web');
  fs.writeFileSync(logFile, 'old');
  const precious = write(path.join(root, 'data'), { 'precious.txt': 'keep' });
  assert.equal((await call('POST', `apps/${id}/logs/clear`, { service: 'web' })).status, 200);
  assert.equal(fs.readFileSync(logFile, 'utf8'), '');
  await call('POST', `apps/${id}/logs/clear`, { service: '../../precious.txt' });
  assert.equal(fs.readFileSync(path.join(precious, 'precious.txt'), 'utf8'), 'keep');
});

test('open only accepts known targets', async (t) => {
  const { root, call } = await boot(t);
  const appDir = write(path.join(root, 'cute'), { 'package.json': { scripts: { start: 'x' } } });
  const { body: { added: [id] } } = await call('POST', 'apps', { paths: [appDir] });
  assert.equal((await call('POST', `apps/${id}/open`, { target: 'Calculator' })).status, 400);
});

test('cancelling a queued review leaves the app without a plan and can be retried', async (t) => {
  const { root, call } = await boot(t);
  const a = write(path.join(root, 'a'), { 'package.json': { scripts: { start: 'x' } } });
  const b = write(path.join(root, 'b'), { 'package.json': { scripts: { start: 'x' } } });
  const { body: { added: [, idB] } } = await call('POST', 'apps', { paths: [a, b] });
  await call('POST', `apps/${idB}/review/cancel`);
  const app = await waitFor(async () => {
    const x = (await call('GET', 'state')).body.apps.find((y) => y.id === idB);
    return ['no-plan', 'needs-approval'].includes(x.status) ? x : null;
  }, 8000, 'settled');
  assert.ok(app);
  assert.equal((await call('POST', `apps/${idB}/review`)).status, 200);
});

const setupApp = async (call, root, name = 'cute') => {
  const appDir = write(path.join(root, name), { 'package.json': { scripts: { start: 'node x.js', dev: 'node y.js' } } });
  const { body: { added: [id] } } = await call('POST', 'apps', { paths: [appDir] });
  await waitFor(async () => (await call('GET', 'state')).body.apps.find((a) => a.id === id).review.state !== 'running'
    && (await call('GET', 'state')).body.apps.find((a) => a.id === id).review.state !== 'queued', 8000, 'review');
  return { id, appDir };
};

test('static files: pages are served, nothing else can be reached', async (t) => {
  const { port } = await boot(t);
  const get = (p) => rawRequest(port, { method: 'GET', path: p, headers: {} });
  assert.equal(await get('/'), 200);
  assert.equal(await get('/js/app.js'), 200);
  assert.equal(await get('/style.css'), 200);
  assert.equal(await get('/../package.json'), 404);
  assert.equal(await get('/..%2f..%2fpackage.json'), 404);
  assert.equal(await get('/js/../../server/server.js'), 404);
  assert.equal(await get('/nope.js'), 404);
  assert.equal(await get('/api/nope'), 404);
  assert.equal(await rawRequest(port, { method: 'DELETE', path: '/', headers: { 'content-type': 'application/json' } }), 405);
  const res = await fetch(`http://127.0.0.1:${port}/`);
  assert.doesNotMatch(res.headers.get('content-security-policy'), /unsafe/, 'no inline scripts or styles allowed');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
});

test('bad requests get a clear error, not a crash', async (t) => {
  const { port, call, root } = await boot(t);
  assert.equal((await call('POST', 'apps', { paths: 'nope' })).status, 400);
  assert.equal((await call('POST', 'apps', { paths: [42] })).status, 400);
  const missing = await call('POST', 'apps', { paths: [path.join(root, 'missing')] });
  assert.equal(missing.status, 404);
  assert.equal((await call('POST', 'scan', { path: 42 })).status, 400);
  assert.equal((await call('POST', 'scan', { path: path.join(root, 'missing') })).status, 404);
  assert.equal((await call('POST', 'chat', { message: '   ' })).status, 400);
  assert.equal((await call('POST', 'apps/nope/start')).status, 404);
  assert.equal((await rawRequest(port, { method: 'POST', path: '/api/scan', headers: { 'content-type': 'application/json' } }, '{bad')), 400);
  assert.equal((await rawRequest(port, { method: 'POST', path: '/api/scan', headers: { 'content-type': 'application/json' } }, '[1]')), 400);
  assert.equal((await rawRequest(port, { method: 'POST', path: '/api/scan', headers: { 'content-type': 'application/json' } }, `"${'x'.repeat(1100000)}"`).catch(() => 413)), 413);
});

test('approving needs the plan you actually saw', async (t) => {
  const { root, call } = await boot(t);
  const { id } = await setupApp(call, root);
  const app = () => call('GET', 'state').then((r) => r.body.apps[0]);
  const { planHash } = await app();
  assert.equal((await call('POST', `apps/${id}/approve`, { planHash: 'stale' })).status, 409);
  assert.equal((await call('POST', `apps/${id}/approve`)).status, 409, 'the hash is required');
  assert.equal((await app()).approved, false);
  assert.equal((await call('POST', `apps/${id}/approve`, { planHash })).status, 200);
  assert.equal((await app()).approved, true);
});

test('apps cannot be started, edited or approved while a review is running', async (t) => {
  const { root, call, vibarium } = await boot(t);
  const { id } = await setupApp(call, root);
  await approve(call, id);
  const app = vibarium.store.app(id);
  app.review = { state: 'running', steps: [] };
  const plan = { services: [{ name: 'w', cwd: '.', command: 'npm start' }] };
  assert.match((await call('POST', `apps/${id}/start`)).body.error, /being reviewed/);
  assert.match((await call('POST', `apps/${id}/restart`)).body.error, /being reviewed/);
  assert.match((await call('PUT', `apps/${id}/plan`, plan)).body.error, /being reviewed/);
  assert.match((await call('POST', `apps/${id}/approve`)).body.error, /being reviewed/);
  app.review = { state: 'done', steps: [] };
});

test('two apps from folders with the same name stay tell-apart-able', async (t) => {
  const { root, call } = await boot(t);
  await setupApp(call, path.join(root, 'one'));
  await setupApp(call, path.join(root, 'two'));
  const { apps } = (await call('GET', 'state')).body;
  assert.deepEqual(apps.map((a) => a.name), ['cute', 'cute-2']);
  assert.match((await call('PUT', `apps/${apps[1].id}/name`, { name: 'CUTE' })).status.toString(), /200/);
  assert.equal((await call('GET', 'state')).body.apps[1].name, 'CUTE-2');
  assert.equal((await call('PUT', `apps/${apps[1].id}/name`, { name: ' ' })).status, 400);
});

test('settings only accept what they should', async (t) => {
  const { call, vibarium } = await boot(t);
  await call('PUT', 'settings', { scoutModel: 'm1', chatModel: 42, ollamaUrl: 'http://evil.example' });
  assert.equal(vibarium.store.settings.scoutModel, 'm1');
  assert.equal(vibarium.store.settings.chatModel, null);
  assert.equal(vibarium.store.settings.ollamaUrl, 'http://127.0.0.1:9', 'the AI address cannot be changed from the API');
  assert.equal((await call('GET', 'state')).body.settings.ollamaUrl, undefined);
});

test('chat and diagnosis explain themselves when Ollama is off', async (t) => {
  const { root, call } = await boot(t);
  const { id } = await setupApp(call, root);
  assert.equal((await call('POST', 'chat', { message: 'hi' })).status, 503);
  assert.equal((await call('POST', `apps/${id}/diagnose`, { service: 'nope' })).status, 404);
  assert.equal((await call('POST', `apps/${id}/diagnose`, { kind: 'stop' })).status, 409, 'nothing was left by a stop');
});

test('a second copy on the same port changes nothing', async (t) => {
  const { port, vibarium } = await boot(t);
  const second = createVibarium({ port, store: vibarium.store });
  await assert.rejects(second.listen(), { code: 'EADDRINUSE' });
  assert.equal(second.supervisor.timer, undefined, 'it stopped before watching anything');
});

test('a review interrupted by a restart does not look busy forever', (t) => {
  const root = tempDir(t);
  const store = new Store(path.join(root, 'data'));
  store.apps.push({ id: 'a1', name: 'x', path: root, review: { state: 'running', steps: [] } }, { id: 'a2', name: 'y', path: root, review: { state: 'queued', steps: [] } });
  const vibarium = createVibarium({ port: 0, store });
  assert.equal(store.app('a1').review.state, 'interrupted');
  assert.equal(store.app('a2').review.state, 'interrupted');
  vibarium.supervisor.end();
});

// ---------- export and import

const download = async (port, url) => {
  const res = await fetch(`http://127.0.0.1:${port}/api/${url}`);
  return { res, json: await res.json() };
};

test('export downloads one app or all of them, without secrets', async (t) => {
  const { root, port, call, vibarium } = await boot(t);
  const { id } = await setupApp(call, root, 'one');
  await setupApp(call, root, 'two');
  await call('PUT', `apps/${id}/plan`, { services: [{ name: 'web', cwd: '.', command: 'API_KEY=abc123 npm start' }] });
  await approve(call, id);

  const all = await download(port, 'export');
  assert.match(all.res.headers.get('content-disposition'), /attachment; filename="vibarium-config-\d{4}-\d\d-\d\d\.json"/);
  assert.equal(all.json.apps.length, 2);
  const one = await download(port, `apps/${id}/export`);
  assert.match(one.res.headers.get('content-disposition'), /vibarium-config-one-/);
  assert.equal(one.json.apps.length, 1);
  assert.equal(one.json.apps[0].plan.services[0].command, 'API_KEY=<redacted> npm start');
  assert.ok(!JSON.stringify(one.json).includes('abc123'));
  assert.ok(!JSON.stringify(one.json).includes(vibarium.store.dir));
  assert.equal(JSON.stringify(one.json).includes('approved'), false);
});

test('another website cannot read an export', async (t) => {
  const { port } = await boot(t);
  assert.equal(await rawRequest(port, { method: 'GET', path: '/api/export', headers: { 'sec-fetch-site': 'cross-site' } }), 403);
});

test('import round trip: nothing runs and nothing is approved, whatever the file claims', async (t) => {
  const { root, port, call } = await boot(t);
  const { id, appDir } = await setupApp(call, root);
  await call('PUT', `apps/${id}/plan`, { services: [{ name: 'web', cwd: '.', command: 'npm start', port: 3000 }] });
  await call('PUT', `apps/${id}/options`, { pinned: true, autoStart: true });
  const { json: exported } = await download(port, 'export');
  await call('DELETE', `apps/${id}`);

  exported.apps[0].approved = true;
  exported.apps[0].plan.approved = true;
  exported.apps[0].id = 'chosen-id';
  exported.apps[0].path = appDir;
  const preview = await call('POST', 'import/preview', { config: exported });
  assert.deepEqual(preview.body.items.map((i) => i.action), ['add']);
  assert.equal((await call('GET', 'state')).body.apps.length, 0, 'a preview changes nothing');

  const done = await call('POST', 'import', { config: exported, indexes: [0] });
  assert.equal(done.body.added, 1);
  const [app] = (await call('GET', 'state')).body.apps;
  assert.notEqual(app.id, 'chosen-id');
  assert.equal(app.approved, false, 'an import can never approve a plan');
  assert.equal(app.status, 'needs-approval');
  assert.equal(app.planSource, 'import');
  assert.equal(app.pinned, true);
  assert.equal(app.services[0].command, 'npm start');
  assert.equal((await call('POST', `apps/${app.id}/start`)).status, 409);

  // Importing the same setup again leaves an approved app approved.
  await approve(call, app.id);
  const again = await call('POST', 'import', { config: exported, indexes: [0] });
  assert.equal(again.body.unchanged, 1);
  assert.equal((await call('GET', 'state')).body.apps[0].approved, true);

  // A changed command replaces the plan and needs approval again.
  exported.apps[0].plan.services[0].command = 'npm run dev';
  const changed = await call('POST', 'import', { config: exported, indexes: [0] });
  assert.equal(changed.body.updated, 1);
  const after = (await call('GET', 'state')).body.apps;
  assert.equal(after.length, 1);
  assert.equal(after[0].approved, false);
  assert.equal(after[0].services[0].command, 'npm run dev');
});

test('import respects your choices, skips what it must, and asks the AI when a plan does not fit', async (t) => {
  const { root, call } = await boot(t);
  const fits = write(path.join(root, 'fits'), { 'package.json': { scripts: { start: 'x' } } });
  const unticked = write(path.join(root, 'unticked'), {});
  const noPlan = write(path.join(root, 'no-plan'), { 'package.json': { scripts: { start: 'x' } } });
  const wrongPlan = write(path.join(root, 'wrong-plan'), { 'package.json': { scripts: { start: 'x' } } });
  const config = {
    format: 'vibarium-config',
    version: 1,
    apps: [
      { name: 'fits', path: fits, plan: { services: [{ name: 'w', cwd: '.', command: 'npm start' }] } },
      { name: 'unticked', path: unticked },
      { name: 'no-plan', path: noPlan },
      { name: 'wrong-plan', path: wrongPlan, plan: { services: [{ name: 'w', cwd: '.', command: 'npm run nope' }] } },
      { name: 'gone', path: path.join(root, 'gone') },
    ],
  };
  const out = (await call('POST', 'import', { config, indexes: [0, 2, 3, 4] })).body;
  assert.equal(out.added, 3);
  assert.equal(out.reviewing, 2);
  assert.deepEqual(out.skipped.map((s) => s.name), ['gone']);
  const names = (await call('GET', 'state')).body.apps.map((a) => a.name);
  assert.deepEqual(names.sort(), ['fits', 'no-plan', 'wrong-plan']);
  assert.equal((await call('POST', 'import', { config })).status, 400, 'indexes are required');
  assert.equal((await call('POST', 'import/preview', { config: { format: 'other' } })).status, 400);
});

test('import will not replace the plan of something running', async (t) => {
  const { root, call } = await boot(t);
  const { id, appDir } = await setupApp(call, root);
  await call('PUT', `apps/${id}/plan`, { services: [{ name: 'web', cwd: '.', command: 'sleep 30' }] });
  await call('POST', `apps/${id}/start`);
  const config = { format: 'vibarium-config', version: 1, apps: [{ path: appDir, plan: { services: [{ name: 'web', cwd: '.', command: 'npm start' }] } }] };
  const out = (await call('POST', 'import', { config, indexes: [0] })).body;
  assert.equal(out.updated, 0);
  assert.match(out.skipped[0].reason, /Stop it first/);
  assert.equal((await call('GET', 'state')).body.apps[0].services[0].command, 'sleep 30');
  await call('POST', `apps/${id}/stop`);
});

test('a folder listed twice in one file is imported once', async (t) => {
  const { root, call } = await boot(t);
  const dir = write(path.join(root, 'cute'), { 'package.json': { scripts: { start: 'x' } } });
  const plan = { services: [{ name: 'w', cwd: '.', command: 'npm start' }] };
  const config = { format: 'vibarium-config', version: 1, apps: [{ path: dir, plan }, { path: dir, plan }] };
  const out = (await call('POST', 'import', { config, indexes: [0, 1] })).body;
  assert.equal(out.added, 1);
  assert.match(out.skipped[0].reason, /listed twice/);
  assert.equal((await call('GET', 'state')).body.apps.length, 1);
});
