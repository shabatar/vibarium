import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Store } from '../../server/store.js';
import { Supervisor, commandSignature, matchesSignature } from '../../server/processes.js';
import { freePort, tempDir, waitFor, write } from '../helpers.js';

const serverJs = (port) => `
  const http = require('http');
  console.log('hello from the app');
  console.error('a warning');
  http.createServer((_, r) => r.end('ok')).listen(${port}, '127.0.0.1', () => console.log('listening'));
`;

function setup(t, plan) {
  const root = tempDir(t);
  const appDir = write(path.join(root, 'myapp'), {});
  const store = new Store(path.join(root, 'data'));
  const app = { id: 'a1', name: 'myapp', path: appDir, addedAt: 1, approved: true, plan };
  store.apps.push(app);
  const sup = new Supervisor(store);
  t.after(async () => { await sup.stop('a1').catch(() => {}); sup.end(); });
  return { store, sup, app, appDir, root };
}

const svc = (over) => ({ name: 'web', cwd: '.', command: 'node server.js', setup: null, port: null, ...over });

test('start, detect the port, capture logs, stop', async (t) => {
  const port = await freePort();
  const { sup, app, appDir } = setup(t, { services: [svc({ port })] });
  write(appDir, { 'server.js': serverJs(port) });

  await sup.start('a1');
  const view = await waitFor(async () => {
    await sup.tick();
    const v = sup.view(app);
    return v.status === 'running' && v.services[0].ports.includes(port) ? v : null;
  }, 15000, 'running');
  assert.equal(view.services[0].elsewhere, false);
  assert.ok(view.services[0].memMb > 0);
  assert.equal(await (await fetch(`http://127.0.0.1:${port}`)).text(), 'ok');

  const log = fs.readFileSync(sup.logPath('a1', 'web'), 'utf8');
  assert.match(log, /hello from the app/);
  assert.match(log, /a warning/);

  await sup.stop('a1');
  assert.equal(sup.view(app).status, 'stopped');
  await assert.rejects(fetch(`http://127.0.0.1:${port}`));
});

test('an unapproved plan refuses to run', async (t) => {
  const { sup, app } = setup(t, { services: [svc({ command: 'node -e 0' })] });
  app.approved = false;
  await assert.rejects(sup.start('a1'), /approval/);
  assert.equal(sup.view(app).status, 'needs-approval');
});

test('restart on an unapproved plan leaves a running app alone', async (t) => {
  const port = await freePort();
  const { sup, app, appDir } = setup(t, { services: [svc({ port })] });
  write(appDir, { 'server.js': serverJs(port) });
  app.approved = false;
  const outside = spawn('node', ['server.js'], { cwd: appDir, stdio: 'ignore' });
  t.after(() => outside.kill('SIGKILL'));
  await waitFor(async () => { await sup.tick(); return sup.view(app).services[0].elsewhere; }, 10000, 'detection');

  await assert.rejects(sup.restart('a1'), /approval/);
  assert.equal(await (await fetch(`http://127.0.0.1:${port}`)).text(), 'ok');
});

test('a crash is reported with its exit code', async (t) => {
  const { sup, app } = setup(t, { services: [svc({ command: 'echo boom && exit 3' })] });
  await sup.start('a1');
  const view = await waitFor(async () => {
    await sup.tick();
    const v = sup.view(app);
    return v.status === 'crashed' ? v : null;
  }, 10000, 'crash');
  assert.equal(view.services[0].exitCode, 3);
  assert.match(fs.readFileSync(sup.logPath('a1', 'web'), 'utf8'), /boom/);
});

test('a one-shot that exits cleanly is finished, not crashed', async (t) => {
  const { sup, app } = setup(t, { services: [svc({ command: 'true' })] });
  await sup.start('a1');
  await waitFor(async () => {
    await sup.tick();
    return sup.view(app).services[0].status === 'exited';
  }, 10000, 'exit');
});

test('setup runs once before the app, and a failed setup stops it there', async (t) => {
  const { sup, app, appDir } = setup(t, {
    services: [svc({ setup: 'echo installed >> setup.txt', command: 'sleep 30' })],
  });
  await sup.start('a1');
  await waitFor(async () => { await sup.tick(); return sup.view(app).services[0].status === 'running'; }, 15000, 'running');
  await sup.stop('a1');
  await sup.start('a1');
  await waitFor(async () => { await sup.tick(); return sup.view(app).services[0].status === 'running'; }, 15000, 'running again');
  assert.equal(fs.readFileSync(path.join(appDir, 'setup.txt'), 'utf8').trim(), 'installed');
  await sup.stop('a1');

  app.plan.services[0] = svc({ setup: 'exit 7', command: 'echo should-not-run > ran.txt' });
  await sup.start('a1');
  const v = await waitFor(async () => { await sup.tick(); const x = sup.view(app); return x.status === 'crashed' ? x : null; }, 10000, 'setup fail');
  assert.match(v.services[0].error, /Setup failed/);
  assert.equal(fs.existsSync(path.join(appDir, 'ran.txt')), false);
});

test('stop reaches grandchildren and hard-kills what ignores SIGTERM', async (t) => {
  const { sup, app, appDir } = setup(t, { services: [svc({ command: 'sh wrapper.sh' })] });
  write(appDir, {
    'wrapper.sh': "trap '' TERM\nsleep 300 &\necho $! > kid.pid\nwhile :; do sleep 1; done\n",
  });
  await sup.start('a1');
  const kidFile = path.join(appDir, 'kid.pid');
  const kid = +(await waitFor(() => fs.existsSync(kidFile) && fs.readFileSync(kidFile, 'utf8').trim(), 5000, 'kid'));
  await sup.stop('a1');
  assert.throws(() => process.kill(kid, 0), /ESRCH/);
  assert.equal(sup.view(app).status, 'stopped');
});

test('a server started outside Vibarium is seen, labelled, and can be stopped', async (t) => {
  const port = await freePort();
  const { sup, app, appDir } = setup(t, { services: [svc({ port })] });
  write(appDir, { 'server.js': serverJs(port) });
  const outside = spawn('node', ['server.js'], { cwd: appDir, stdio: 'ignore' });
  t.after(() => outside.kill('SIGKILL'));

  const view = await waitFor(async () => {
    await sup.tick();
    const v = sup.view(app);
    return v.services[0].elsewhere && v.services[0].ports.includes(port) ? v : null;
  }, 10000, 'external detection');
  assert.equal(view.status, 'running');
  assert.ok(view.services[0].ports.includes(port));

  const [res] = await sup.start('a1');
  assert.match(res.message, /outside Vibarium/);

  await sup.stop('a1');
  await waitFor(() => outside.exitCode !== null || outside.signalCode !== null, 8000, 'outside exit');
  assert.equal(sup.view(app).status, 'stopped');
});

test('a taken port blocks the start with a clear reason', async (t) => {
  const port = await freePort();
  const { sup, app, root } = setup(t, { services: [svc({ port, command: 'sleep 30' })] });
  // Started from a folder that isn't this app, so it's somebody else's process.
  const other = write(path.join(root, 'other'), { 's.js': serverJs(port) });
  const squatter = spawn('node', ['s.js'], { cwd: other, stdio: 'ignore' });
  t.after(() => squatter.kill('SIGKILL'));
  await waitFor(async () => { await sup.tick(); return sup.portOwner(port); }, 8000, 'squatter');

  const [res] = await sup.start('a1');
  assert.equal(res.ok, false);
  assert.match(res.message, new RegExp(`Port ${port} is taken`));
  assert.equal(sup.view(app).status, 'crashed');
});

test('apps survive Vibarium restarting and are picked back up', async (t) => {
  const port = await freePort();
  const { sup, store, app, appDir } = setup(t, { services: [svc({ port })] });
  write(appDir, { 'server.js': serverJs(port) });
  await sup.start('a1');
  await waitFor(async () => { await sup.tick(); return sup.view(app).services[0].ports.includes(port); }, 15000, 'running');
  const { pid } = sup.rt.get('a1/web');
  sup.persist();
  sup.end();

  const again = new Supervisor(new Store(store.dir));
  const appAgain = again.store.app('a1');
  t.after(async () => { await again.stop('a1').catch(() => {}); again.end(); });
  await again.tick();
  const v = again.view(appAgain);
  assert.equal(v.status, 'running');
  assert.equal(v.services[0].elsewhere, false, 'still ours, so logs still work');
  assert.ok(v.services[0].pids.includes(pid));

  await again.stop('a1');
  await assert.rejects(fetch(`http://127.0.0.1:${port}`));
});

test('a worker with no port, started elsewhere, is still seen and can be stopped', async (t) => {
  const { sup, app, appDir } = setup(t, { services: [svc({ command: 'node worker.js' })] });
  write(appDir, { 'worker.js': 'setInterval(() => {}, 1000);' });
  const worker = spawn('node', ['worker.js'], { cwd: appDir, stdio: 'ignore' });
  t.after(() => worker.kill('SIGKILL'));

  const view = await waitFor(async () => {
    await sup.tick();
    const v = sup.view(app);
    return v.services[0].elsewhere ? v : null;
  }, 10000, 'worker detection');
  assert.equal(view.status, 'running');
  assert.deepEqual(view.services[0].ports, []);

  await sup.stop('a1');
  await waitFor(() => worker.exitCode !== null || worker.signalCode !== null, 8000, 'worker exit');
});

test('an unrelated process in the same folder is not mistaken for the app', async (t) => {
  const { sup, app, appDir } = setup(t, { services: [svc({ command: 'node worker.js' })] });
  write(appDir, { 'other.js': 'setInterval(() => {}, 1000);', 'worker.js': '' });
  const other = spawn('node', ['other.js'], { cwd: appDir, stdio: 'ignore' });
  const reader = spawn('tail', ['-f', 'worker.js'], { cwd: appDir, stdio: 'ignore' });
  t.after(() => { other.kill('SIGKILL'); reader.kill('SIGKILL'); });
  await new Promise((r) => { setTimeout(r, 400); });
  await sup.tick();
  assert.equal(sup.view(app).status, 'stopped');
});

test('a listener whose command names the app folder counts, even from another cwd', async (t) => {
  const port = await freePort();
  const { sup, app, appDir, root } = setup(t, { services: [svc({ port })] });
  write(appDir, { 'server.js': serverJs(port) });
  const elsewhere = write(path.join(root, 'elsewhere'), {});
  const proc = spawn('node', [path.join(appDir, 'server.js')], { cwd: elsewhere, stdio: 'ignore' });
  t.after(() => proc.kill('SIGKILL'));
  const v = await waitFor(async () => {
    await sup.tick();
    const x = sup.view(app);
    return x.services[0].ports.includes(port) ? x : null;
  }, 10000, 'path match');
  assert.equal(v.services[0].elsewhere, true);
});

test('keep running restarts a crash, then gives up instead of looping forever', async (t) => {
  const { sup, app, appDir } = setup(t, { services: [svc({ command: 'echo run >> runs.txt && exit 1' })] });
  app.keepAwake = true;
  await sup.start('a1');
  const v = await waitFor(async () => {
    await sup.tick();
    const x = sup.view(app);
    return x.services[0].gaveUp ? x : null;
  }, 40000, 'giving up');
  assert.equal(v.status, 'crashed');
  assert.equal(fs.readFileSync(path.join(appDir, 'runs.txt'), 'utf8').trim().split('\n').length, 4, 'first run plus 3 retries');
});

test('stopping an app cancels a pending restart', async (t) => {
  const { sup, app, appDir } = setup(t, { services: [svc({ command: 'echo run >> runs.txt && exit 1' })] });
  app.keepAwake = true;
  await sup.start('a1');
  await waitFor(async () => { await sup.tick(); return sup.view(app).services[0].retrying; }, 10000, 'retry scheduled');
  await sup.stop('a1');
  await new Promise((r) => { setTimeout(r, 2500); });
  await sup.tick();
  assert.equal(sup.view(app).status, 'stopped');
  assert.equal(fs.readFileSync(path.join(appDir, 'runs.txt'), 'utf8').trim().split('\n').length, 1);
});

test('a crash reports the line that explains it, not just the exit code', async (t) => {
  const { sup, app } = setup(t, { services: [svc({ command: "echo 'Error: Cannot find module x'; echo '    at foo'; echo bye; exit 1" })] });
  await sup.start('a1');
  const v = await waitFor(async () => {
    await sup.tick();
    const x = sup.view(app);
    return x.status === 'crashed' ? x : null;
  }, 10000, 'crash');
  assert.match(v.services[0].lastLine, /Cannot find module x/);
});

test('free port stops the process holding it, and the app can then start', async (t) => {
  const port = await freePort();
  const { sup, app, root } = setup(t, { services: [svc({ port, command: 'sleep 30' })] });
  const other = write(path.join(root, 'other'), { 's.js': serverJs(port) });
  const squatter = spawn('node', ['s.js'], { cwd: other, stdio: 'ignore' });
  t.after(() => squatter.kill('SIGKILL'));
  await waitFor(async () => { await sup.tick(); return sup.portOwner(port); }, 8000, 'squatter');
  const [res] = await sup.start('a1');
  assert.equal(res.ok, false);

  const out = await sup.freePort('a1', 'web');
  assert.equal(out.freed, 'node');
  await waitFor(() => squatter.exitCode !== null || squatter.signalCode !== null, 8000, 'squatter exit');
  const [again] = await sup.start('a1');
  assert.equal(again.ok, true);
  assert.equal(sup.view(app).services[0].error, null);
});

test('command signatures avoid things ps cannot match', () => {
  assert.equal(commandSignature('node worker.js'), 'worker.js');
  assert.equal(commandSignature('./run.sh'), 'run.sh');
  assert.equal(commandSignature('npm run dev'), 'npm run dev');
  assert.equal(commandSignature('yarn dev'), 'yarn dev');
  assert.equal(commandSignature('cargo run'), 'cargo run');
  assert.equal(commandSignature('PORT=1 node a.js'), 'a.js');
  assert.equal(commandSignature('a && b'), null);
  assert.equal(commandSignature(''), null);
});

test('a start right after a port frees up is not fooled by a status check already running', async (t) => {
  const port = await freePort();
  const { sup, app, root } = setup(t, { services: [svc({ port, command: 'sleep 30' })] });
  const other = write(path.join(root, 'other'), { 's.js': serverJs(port) });
  const squatter = spawn('node', ['s.js'], { cwd: other, stdio: 'ignore' });
  t.after(() => squatter.kill('SIGKILL'));
  await waitFor(async () => { await sup.tick(); return sup.portOwner(port); }, 8000, 'squatter');

  const inFlight = sup.tick();
  squatter.kill('SIGKILL');
  await waitFor(() => squatter.signalCode !== null, 3000, 'squatter exit');
  const [res] = await sup.start('a1');
  await inFlight;
  assert.equal(res.ok, true, res.message);
  assert.notEqual(sup.view(app).services[0].status, 'blocked');
});

test('restarting twice in a row keeps working, without tripping over its own port', async (t) => {
  const port = await freePort();
  const { sup, app, appDir } = setup(t, { services: [svc({ port })] });
  write(appDir, { 'server.js': serverJs(port) });
  await sup.start('a1');
  const listening = () => waitFor(async () => { await sup.tick(); return sup.view(app).services[0].ports.includes(port); }, 15000, 'listening');
  await listening();
  for (let i = 0; i < 2; i++) {
    sup.tick();
    const [res] = await sup.restart('a1');
    assert.equal(res.ok, true, res.message);
    await listening();
  }
});

test('a process is not claimed just because its path contains a common word', async (t) => {
  const { sup, app, appDir } = setup(t, { services: [svc({ command: 'yarn dev' })] });
  write(appDir, { 'dev/tool.js': 'setInterval(() => {}, 1000);' });
  const tool = spawn('node', ['dev/tool.js'], { cwd: appDir, stdio: 'ignore' });
  t.after(() => tool.kill('SIGKILL'));
  await new Promise((r) => { setTimeout(r, 400); });
  await sup.tick();
  assert.equal(sup.view(app).status, 'stopped');
  assert.equal(matchesSignature('node worker.js', 'worker.js'), true);
  assert.equal(matchesSignature('/usr/bin/node /x/worker.js --a', 'worker.js'), true);
  assert.equal(matchesSignature('node my-worker.js', 'worker.js'), false);
  assert.equal(matchesSignature('node worker.js.map', 'worker.js'), false);
});

test('stop all also cancels a crash restart that is waiting to happen', async (t) => {
  const { sup, app, appDir } = setup(t, { services: [svc({ command: 'echo run >> runs.txt && exit 1' })] });
  app.keepAwake = true;
  await sup.start('a1');
  await waitFor(async () => { await sup.tick(); return sup.view(app).services[0].retrying; }, 10000, 'retry scheduled');
  await sup.stopAll();
  await new Promise((r) => { setTimeout(r, 2500); });
  await sup.tick();
  assert.equal(fs.readFileSync(path.join(appDir, 'runs.txt'), 'utf8').trim().split('\n').length, 1);
});

test('switching restarts off during the wait cancels the restart', async (t) => {
  const { sup, app, appDir } = setup(t, { services: [svc({ command: 'echo run >> runs.txt && exit 1' })] });
  app.keepAwake = true;
  await sup.start('a1');
  await waitFor(async () => { await sup.tick(); return sup.view(app).services[0].retrying; }, 10000, 'retry scheduled');
  app.keepAwake = false;
  await new Promise((r) => { setTimeout(r, 2500); });
  await sup.tick();
  assert.equal(fs.readFileSync(path.join(appDir, 'runs.txt'), 'utf8').trim().split('\n').length, 1);
  assert.equal(sup.view(app).status, 'crashed');
});

test('an app picked up after a restart that then dies counts as crashed, and can restart', async (t) => {
  const { sup, store, app, appDir } = setup(t, { services: [svc({ command: 'sleep 60' })] });
  await sup.start('a1');
  await waitFor(async () => { await sup.tick(); return sup.view(app).services[0].status === 'running'; }, 10000, 'running');
  const { pid } = sup.rt.get('a1/web');
  sup.persist();
  sup.end();

  const again = new Supervisor(new Store(store.dir));
  const appAgain = again.store.app('a1');
  appAgain.keepAwake = true;
  appAgain.plan.services[0].command = 'echo restarted >> restarted.txt; sleep 60';
  t.after(async () => { await again.stop('a1').catch(() => {}); again.end(); });
  await again.begin();
  process.kill(-pid, 'SIGKILL');
  const crashed = await waitFor(async () => { await again.tick(); const s = again.view(appAgain).services[0]; return s.retrying ? s : null; }, 10000, 'crash noticed');
  assert.match(crashed.error, /stopped unexpectedly/);
  await waitFor(async () => { await again.tick(); return fs.existsSync(path.join(appDir, 'restarted.txt')); }, 10000, 'restarted');
});

// A dev watcher: runs the server and starts it again whenever it exits.
const watcherJs = (script) => `
  const { spawn } = require('child_process');
  const run = () => spawn(process.execPath, [${JSON.stringify(script)}], { stdio: 'ignore', cwd: __dirname }).on('exit', run);
  run();
`;

test('stopping an app started elsewhere also stops the watcher that would restart it', async (t) => {
  const port = await freePort();
  const { sup, app, appDir } = setup(t, { services: [svc({ port, command: 'node watcher.js' })] });
  write(appDir, { 'server.js': serverJs(port), 'watcher.js': watcherJs('server.js') });
  const outside = spawn('node', ['watcher.js'], { cwd: appDir, stdio: 'ignore' });
  t.after(() => outside.kill('SIGKILL'));

  await waitFor(async () => {
    await sup.tick();
    return sup.view(app).services[0].ports.includes(port);
  }, 10000, 'external detection');
  // The watcher counts as part of the app, not just the server under it.
  assert.ok(sup.view(app).services[0].pids.includes(outside.pid));

  const out = await sup.stop('a1');
  assert.deepEqual(out.leftovers, []);
  await waitFor(() => outside.exitCode !== null || outside.signalCode !== null, 8000, 'watcher exit');
  await assert.rejects(fetch(`http://127.0.0.1:${port}`));
  assert.equal(sup.view(app).status, 'stopped');
});

test('a worker that detaches itself is still seen as the app, and stopped with it', async (t) => {
  const { sup, app, appDir } = setup(t, { services: [svc({ command: 'node launcher.js' })] });
  write(appDir, {
    'launcher.js': "require('child_process').spawn(process.execPath, ['worker.js'], { detached: true, stdio: 'ignore' }).unref();",
    'worker.js': "require('fs').writeFileSync('worker.pid', String(process.pid)); setInterval(() => {}, 1000);",
  });
  await sup.start('a1');
  const pidFile = path.join(appDir, 'worker.pid');
  const worker = +(await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim(), 5000, 'worker'));
  t.after(() => { try { process.kill(worker, 'SIGKILL'); } catch { /* gone */ } });

  const v = await waitFor(async () => {
    await sup.tick();
    const view = sup.view(app);
    return view.services[0].pids.includes(worker) && view.services[0].status === 'running' ? view : null;
  }, 8000, 'worker counted');
  assert.equal(v.services[0].note, null);

  const out = await sup.stop('a1');
  assert.deepEqual(out.leftovers, []);
  assert.throws(() => process.kill(worker, 0), /ESRCH/);
  assert.equal(sup.view(app).status, 'stopped');
});

test('something outside the app that keeps restarting it is reported, not hidden', async (t) => {
  const port = await freePort();
  const { sup, app, appDir, root } = setup(t, { services: [svc({ port })] });
  write(appDir, { 'server.js': serverJs(port) });
  write(root, { 'keeper.js': watcherJs(path.join(appDir, 'server.js')).replace('cwd: __dirname', `cwd: ${JSON.stringify(appDir)}`) });
  // The keeper lives outside the app, so Vibarium must not climb up to it.
  const keeper = spawn('node', ['keeper.js'], { cwd: root, stdio: 'ignore' });
  t.after(() => keeper.kill('SIGKILL'));

  await waitFor(async () => {
    await sup.tick();
    return sup.view(app).services[0].ports.includes(port);
  }, 10000, 'external detection');

  const out = await sup.stop('a1');
  assert.equal(keeper.exitCode, null, 'the keeper outside the app is left alone');
  assert.ok(out.leftovers.length > 0);
  const left = out.leftovers.find((l) => l.parent.pid === keeper.pid);
  assert.ok(left, 'the restarted server is named');
  assert.match(left.reason, /restarts it/);
  assert.equal(left.canStop, false);
  assert.ok(sup.view(app).stopProblem.leftovers.length > 0);

  keeper.kill('SIGKILL');
  await sup.stop('a1');
  assert.equal(sup.view(app).stopProblem, null);
});
