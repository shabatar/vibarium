// The things that go wrong in real use: damaged files, reused process ids, odd environments.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { helperActions } from '../../server/actions.js';
import { followLog, tailLog } from '../../server/logs.js';
import { Ollama, ollamaUrlFromEnv, pickModel } from '../../server/ollama.js';
import { validatePlan } from '../../server/plan.js';
import { Supervisor, childEnv } from '../../server/processes.js';
import { Store } from '../../server/store.js';
import { ago, esc, memory, plural, shortPath, tildify } from '../../public/js/format.js';
import { tempDir, waitFor, write } from '../helpers.js';

const mode = (p) => (fs.statSync(p).mode & 0o777).toString(8);

test('data stays private to this user, including files from older versions', (t) => {
  const dir = path.join(tempDir(t), 'data');
  write(dir, { 'vibarium.json': JSON.stringify({ apps: [] }), 'logs/a1/web.log': 'secret output' });
  fs.chmodSync(path.join(dir, 'vibarium.json'), 0o644);
  fs.chmodSync(path.join(dir, 'logs/a1/web.log'), 0o644);
  fs.chmodSync(dir, 0o755);

  const store = new Store(dir);
  assert.equal(mode(dir), '700');
  assert.equal(mode(path.join(dir, 'vibarium.json')), '600');
  assert.equal(mode(path.join(dir, 'logs/a1/web.log')), '600');
  assert.equal(mode(path.join(dir, 'logs/a1')), '700');
  store.save();
  assert.equal(mode(path.join(dir, 'vibarium.json')), '600', 'stays private after saving');
});

test('a damaged data file is kept for rescue, and Vibarium still starts', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'vibarium.json'), '{ not json');
  const error = t.mock.method(console, 'error', () => {});
  const store = new Store(dir);
  assert.deepEqual(store.apps, []);
  const rescued = fs.readdirSync(dir).find((f) => f.includes('.corrupt-'));
  assert.equal(fs.readFileSync(path.join(dir, rescued), 'utf8'), '{ not json');
  assert.equal(error.mock.callCount(), 1);
});

test('data of the wrong shape counts as damaged too', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'vibarium.json'), '{"apps":"nope"}');
  t.mock.method(console, 'error', () => {});
  assert.deepEqual(new Store(dir).apps, []);
});

test('settings saved by an older version gain any new defaults', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'vibarium.json'), '{"apps":[],"settings":{"scoutModel":"m"}}');
  const store = new Store(dir);
  assert.equal(store.settings.scoutModel, 'm');
  assert.match(store.settings.ollamaUrl, /11434/);
  assert.deepEqual(store.state.running, {});
});

test('a saved process id now used by another program is never adopted or signalled', async (t) => {
  const dir = tempDir(t);
  const appDir = write(path.join(dir, 'app'), {});
  const bystander = spawn('sleep', ['30'], { stdio: 'ignore' });
  t.after(() => bystander.kill('SIGKILL'));
  const store = new Store(path.join(dir, 'data'));
  store.apps.push({ id: 'a1', name: 'app', path: appDir, approved: true, plan: { services: [{ name: 'web', cwd: '.', command: 'sleep 30', port: null }] } });
  store.state.running = { 'a1/web': { pid: bystander.pid, startedAt: Date.now() - 1000 } };

  const sup = new Supervisor(store);
  t.after(() => sup.end());
  await sup.begin();
  assert.equal(sup.rt.has('a1/web'), false);
  await sup.stop('a1');
  assert.equal(bystander.exitCode, null);
  assert.equal(bystander.signalCode, null, 'the bystander is still alive');
});

test('a saved process id from long ago is not trusted, even if it leads a group', async (t) => {
  const dir = tempDir(t);
  const appDir = write(path.join(dir, 'app'), {});
  const leader = spawn('sleep', ['30'], { stdio: 'ignore', detached: true });
  t.after(() => leader.kill('SIGKILL'));
  const store = new Store(path.join(dir, 'data'));
  store.apps.push({ id: 'a1', name: 'app', path: appDir, approved: true, plan: { services: [{ name: 'web', cwd: '.', command: 'sleep 30', port: null }] } });
  store.state.running = { 'a1/web': { pid: leader.pid, startedAt: Date.now() - 86400000 } };
  const sup = new Supervisor(store);
  t.after(() => sup.end());
  await sup.begin();
  assert.equal(sup.rt.has('a1/web'), false);
});

test('managed apps do not inherit npm settings or Vibarium configuration', () => {
  const env = childEnv({
    PATH: '/bin', HOME: '/h', npm_config_prefix: '/x', npm_lifecycle_event: 'start', INIT_CWD: '/x', VIBARIUM_DATA: '/x', NPM_TOKEN_NOT_CONFIG: 'kept',
  });
  assert.equal(env.PATH, '/bin');
  assert.equal(env.npm_config_prefix, undefined);
  assert.equal(env.npm_lifecycle_event, undefined);
  assert.equal(env.INIT_CWD, undefined);
  assert.equal(env.VIBARIUM_DATA, undefined);
  assert.equal(env.PYTHONUNBUFFERED, '1');
});

test('a plan is refused cleanly when its folder has gone', (t) => {
  const missing = path.join(tempDir(t), 'gone');
  assert.match(validatePlan(missing, { services: [{ name: 'w', cwd: '.', command: 'x' }] }).errors[0], /can't be found/);
});

test('logs: tail, follow, trimming and missing files are all handled', async (t) => {
  const file = path.join(tempDir(t), 'a.log');
  assert.equal(tailLog(file, 100), '');
  fs.writeFileSync(file, '\u001b[31mred\u001b[0m\r\nline\n');
  assert.equal(tailLog(file, 5), 'line\n');
  assert.match(tailLog(file, 100), /^red/);

  const chunks = [];
  const stop = followLog(file, (c) => chunks.push(c));
  t.after(stop);
  fs.appendFileSync(file, 'more\n');
  await waitFor(() => chunks.join('').includes('more'), 3000, 'new output');
  fs.truncateSync(file, 0);
  await new Promise((r) => { setTimeout(r, 700); });
  fs.appendFileSync(file, 'after\n');
  await waitFor(() => chunks.join('').includes('after'), 3000, 'output after trim');
  fs.rmSync(file);
  await new Promise((r) => { setTimeout(r, 700); });
});

test('Ollama: its address setting, model listing and errors', async (t) => {
  assert.equal(ollamaUrlFromEnv('0.0.0.0:11434'), 'http://127.0.0.1:11434');
  assert.equal(ollamaUrlFromEnv('http://box.local:1234'), 'http://box.local:1234');
  assert.equal(ollamaUrlFromEnv('127.0.0.1'), 'http://127.0.0.1:11434');
  assert.equal(ollamaUrlFromEnv(''), null);
  assert.equal(ollamaUrlFromEnv('http://'), null);

  const bodies = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/api/tags') {
      res.end(JSON.stringify({ models: [
        { name: 'thinker', size: 5e9, capabilities: ['tools', 'thinking'] },
        { name: 'gpt-oss:20b', size: 14e9, capabilities: ['tools', 'thinking'] },
        { name: 'plain', size: 4e9, capabilities: ['tools'] },
        { name: 'embed', size: 3e8, capabilities: ['embedding'] },
      ] }));
      return;
    }
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      bodies.push(body);
      if (body.model === 'broken') { res.statusCode = 500; res.end('model exploded'); return; }
      res.end(JSON.stringify({ message: { content: 'hi' } }));
    });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  t.after(() => server.close());
  const ollama = new Ollama(() => `http://127.0.0.1:${server.address().port}`);

  const models = await ollama.models();
  assert.equal(pickModel(models), 'gpt-oss:20b');
  assert.equal(pickModel([{ name: 'tiny', sizeGb: 0.4, tools: true }]), 'tiny');
  assert.equal(pickModel([{ name: 'embed', sizeGb: 1, tools: false }]), null);

  await ollama.chat({ model: 'thinker', messages: [] });
  await ollama.chat({ model: 'gpt-oss:20b', messages: [] });
  await ollama.chat({ model: 'plain', messages: [] });
  assert.equal(bodies[0].think, false);
  assert.equal(bodies[1].think, 'low', 'this one can only turn it down');
  assert.equal('think' in bodies[2], false);
  await assert.rejects(ollama.chat({ model: 'broken', messages: [] }), /model exploded/);
});

test('the helper can only do what it is allowed to, and reports what really happened', async (t) => {
  const root = tempDir(t);
  const appDir = write(path.join(root, 'cute'), {});
  const store = new Store(path.join(root, 'data'));
  const service = (command) => ({ name: 'web', cwd: '.', command, setup: null, port: null });
  store.apps.push(
    { id: 'a1', name: 'cute', path: appDir, approved: true, plan: { services: [service('echo oops; exit 2')] } },
    { id: 'a2', name: 'locked', path: appDir, approved: false, plan: { services: [service('sleep 30')] } },
  );
  const supervisor = new Supervisor(store);
  t.after(() => supervisor.end());
  await supervisor.begin();
  const actions = helperActions({ store, supervisor, crashWatchMs: 1500 });

  assert.deepEqual(actions.names(), ['cute', 'locked']);
  assert.match(actions.overview(), /locked: needs-approval/);
  assert.match(await actions.run('list_apps', {}), /plan not approved/);
  assert.match(await actions.run('start_app', { app: 'cute' }), /web crashed: oops/, 'a start that dies is reported as such');
  assert.match(await actions.run('start_app', { app: 'locked' }), /Could not do that: .*approval/);
  assert.match(await actions.run('restart_app', { app: 'locked' }), /Could not do that/);
  assert.match(await actions.run('stop_app', { app: 'banana' }), /No single app matches/);
  assert.match(await actions.run('run_shell', { app: 'cute' }), /Unknown tool/);
  assert.match(await actions.run('get_logs', { app: 'cute' }), /oops/);
  assert.match(await actions.run('stop_app', { app: 'cute' }), /has stopped/);
});

test('text helpers keep markup out and read naturally', () => {
  assert.equal(esc(`<img src=x onerror="a('b')">&`), '&lt;img src=x onerror=&quot;a(&#39;b&#39;)&quot;&gt;&amp;');
  assert.equal(esc(null), '');
  assert.equal(tildify('/Users/someone/code'), '~/code');
  assert.equal(shortPath('/Users/someone/code/app'), '~/code/app');
  assert.equal(shortPath('/Users/someone/a/very/long/path/that/goes/on/and/on/app'), '…/on/app');
  assert.equal(plural(1, 'app'), '1 app');
  assert.equal(plural(2, 'app'), '2 apps');
  assert.equal(memory(512), '512 MB');
  assert.equal(memory(2048), '2.0 GB');
  assert.equal(ago(null), '');
  assert.equal(ago(Date.now() - 5000), '5s');
  assert.equal(ago(Date.now() - 120000), '2m');
  assert.equal(ago(Date.now() - 3700000), '1h 1m');
  assert.equal(ago(Date.now() - 90000000), '1d 1h');
});
