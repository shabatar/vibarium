// The AI agents, driven by a scripted model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { diagnose, helper, safePath, scout } from '../../server/agent.js';
import { ReviewQueue } from '../../server/reviews.js';
import { Store } from '../../server/store.js';
import { tempDir, waitFor, write } from '../helpers.js';

const scripted = (replies, seen = []) => ({
  models: () => Promise.resolve([{ name: 'm', sizeGb: 5, tools: true }]),
  chat: (args) => {
    seen.push(args);
    const next = replies.shift();
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  },
});
const call = (name, args) => ({ content: '', tool_calls: [{ function: { name, arguments: args } }] });
const submit = (command = 'npm start') => call('submit_plan', { summary: 's', services: [{ name: 'web', cwd: '.', command }] });
const toolResults = (seen) => seen.at(-1).messages.filter((m) => m.role === 'tool').map((m) => m.content);

test('scout reads files, lists folders and hides what it should', async (t) => {
  const root = tempDir(t);
  write(root, {
    'package.json': { scripts: { start: 'x' } }, 'big.txt': 'y'.repeat(20000), 'image.bin': Buffer.from([1, 0, 2]).toString('latin1'), 'src/a.js': '',
    'node_modules/x/i.js': '',
  });
  const seen = [];
  const replies = [
    call('list_dir', { path: '.' }), call('read_file', { path: 'big.txt' }), call('read_file', { path: 'image.bin' }),
    call('read_file', { path: 'nope.txt' }), call('read_file', {}), call('mystery', {}), call('list_dir', '{"path":"src"}'), submit(),
  ];
  const steps = [];
  const out = await scout({ ollama: scripted(replies, seen), appDir: root, model: 'm', onStep: (s) => steps.push(s.kind) });
  assert.equal(out.source, 'agent');
  assert.equal(out.model, 'm');
  const results = toolResults(seen);
  assert.match(results[0], /package\.json/);
  assert.doesNotMatch(results[0], /node_modules/);
  assert.match(results[1], /cut off, file is 20000 bytes/);
  assert.ok(results[1].length < 13000);
  assert.match(results[2], /binary/);
  assert.match(results[3], /does not exist/);
  assert.match(results[4], /Error/);
  assert.match(results[5], /Unknown tool/);
  assert.match(results[6], /a\.js/);
  assert.deepEqual([steps[0], steps.at(-1)], ['start', 'done']);
});

test('scout nudges a model that only chats, and understands a plan written as text', async (t) => {
  const root = tempDir(t);
  write(root, { 'package.json': { scripts: { start: 'x' } } });
  const seen = [];
  const replies = [
    { content: 'Let me think about that.' },
    { content: '```json\n{"summary":"s","services":[{"name":"web","cwd":".","command":"npm start"}]}\n```' },
  ];
  const out = await scout({ ollama: scripted(replies, seen), appDir: root, model: 'm' });
  assert.equal(out.source, 'agent');
  assert.ok(seen[1].messages.some((m) => m.role === 'user' && /calling a tool/.test(m.content)), 'it was nudged');
});

test('scout gives up gracefully: no models, no Ollama, repeated bad plans, endless chat, a broken model', async (t) => {
  const root = tempDir(t);
  write(root, { 'package.json': { scripts: { start: 'x' } } });
  const offline = { models: () => Promise.reject(new Error('refused')) };
  assert.match((await scout({ ollama: offline, appDir: root })).note, /not running/);
  const noTools = { models: () => Promise.resolve([{ name: 'e', tools: false }]) };
  assert.match((await scout({ ollama: noTools, appDir: root })).note, /No local model/);
  const bad = () => submit('npm run nope');
  assert.match((await scout({ ollama: scripted([bad(), bad(), bad()]), appDir: root, model: 'm' })).note, /kept failing/);
  const chatty = Array.from({ length: 12 }, () => ({ content: 'hmm' }));
  assert.match((await scout({ ollama: scripted(chatty), appDir: root, model: 'm' })).note, /did not finish/);
  const broken = await scout({ ollama: scripted([new Error('out of memory')]), appDir: root, model: 'm' });
  assert.match(broken.note, /out of memory/);
  assert.equal(broken.source, 'heuristic');
});

test('scout reports when even a best guess is impossible', async (t) => {
  const root = tempDir(t);
  write(root, { 'notes.txt': '' });
  const out = await scout({ ollama: scripted([new Error('nope')]), appDir: root, model: 'm' });
  assert.equal(out.plan, null);
  assert.equal(out.source, 'none');
});

test('the owner\'s hint reaches the model', async (t) => {
  const root = tempDir(t);
  write(root, { 'package.json': { scripts: { start: 'x' } } });
  const seen = [];
  await scout({ ollama: scripted([submit()], seen), appDir: root, model: 'm', hint: 'use make dev' });
  assert.match(seen[0].messages[1].content, /use make dev/);
});

test('secret files and folders stay closed, normal ones open', (t) => {
  const root = tempDir(t);
  write(root, {
    '.env.production': 'x', '.npmrc': 'x', 'config/credentials.json': 'x', 'deploy/service-account.json': 'x', 'infra/terraform.tfstate': 'x',
    'secrets/thing.txt': 'x', '.ssh/config': 'x', 'keys.pem': 'x', 'src/app.js': 'x', '.env.sample': 'x',
  });
  for (const closed of ['.env.production', '.npmrc', 'config/credentials.json', 'deploy/service-account.json', 'infra/terraform.tfstate', 'secrets/thing.txt', 'secrets', '.ssh/config', 'keys.pem']) {
    assert.throws(() => safePath(root, closed), /secrets/, closed);
  }
  for (const open of ['src/app.js', '.env.sample', 'config']) assert.ok(safePath(root, open), open);
});

test('the helper runs tools, feeds back results, and stops if the model loops', async () => {
  const runs = [];
  const actions = {
    names: () => ['cute'],
    overview: () => '- cute: stopped',
    run: (tool, args) => { runs.push([tool, args.app]); return Promise.resolve(tool === 'get_logs' ? 'logs' : 'cute: running'); },
  };
  const seen = [];
  const out = await helper({
    ollama: scripted([call('start_app', { app: 'cute' }), call('get_logs', { app: 'cute' }), { content: 'Started it.' }], seen),
    model: 'm', history: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }], message: 'start cute', actions,
  });
  assert.equal(out.reply, 'Started it.');
  assert.deepEqual(runs, [['start_app', 'cute'], ['get_logs', 'cute']]);
  assert.deepEqual(out.did.map((d) => d.tool), ['start_app'], 'reading logs is not an action');
  assert.equal(out.did[0].ok, true);
  assert.match(seen[0].messages[1].content, /cute: stopped/);

  const failing = { ...actions, run: () => Promise.resolve('cute: web crashed: boom') };
  const crashed = await helper({ ollama: scripted([call('start_app', { app: 'cute' }), { content: 'ok' }]), model: 'm', history: [], message: 'x', actions: failing });
  assert.equal(crashed.did[0].ok, false, 'a crash is not marked as success');

  const loop = Array.from({ length: 6 }, () => call('list_apps', {}));
  const stuck = await helper({ ollama: scripted(loop), model: 'm', history: [], message: 'x', actions });
  assert.match(stuck.reply, /tangled/);

  const silent = await helper({ ollama: scripted([{ content: '' }]), model: 'm', history: [], message: 'x', actions });
  assert.equal(silent.reply, 'All done.');
  await assert.rejects(helper({ ollama: { models: () => Promise.resolve([]) }, history: [], message: 'x', actions }), /No local model/);
});

test('diagnosis passes on the log and declared packages', async () => {
  const seen = [];
  const out = await diagnose({
    ollama: scripted([{ content: ' Add the package. ' }], seen), model: 'm', appName: 'cute',
    service: { name: 'web', command: 'npm start', status: 'crashed', error: 'Exited with code 1.' }, logs: 'Cannot find module x', declared: 'none',
  });
  assert.equal(out.text, 'Add the package.');
  assert.match(seen[0].messages[1].content, /Cannot find module x/);
  assert.match(seen[0].messages[1].content, /declared in the project: none/);
  await assert.rejects(diagnose({ ollama: { models: () => Promise.resolve([]) }, logs: '', service: {} }), /No local model/);
});

function queueFor(t, chat) {
  const root = tempDir(t);
  const appDir = write(path.join(root, 'cute'), { 'package.json': { scripts: { start: 'x' } } });
  const store = new Store(path.join(root, 'data'));
  const app = { id: 'a1', name: 'cute', path: appDir, approved: true, plan: { services: [] } };
  store.apps.push(app);
  const forgot = [];
  const queue = new ReviewQueue({
    store,
    ollama: { models: () => Promise.resolve([{ name: 'm', sizeGb: 5, tools: true }]), chat },
    supervisor: { forget: (id) => forgot.push(id) },
    onChange: () => {},
  });
  return { queue, app, store, forgot };
}

test('a finished review replaces the plan, and it needs approving again', async (t) => {
  const { queue, app, forgot } = queueFor(t, () => Promise.resolve(submit()));
  queue.enqueue(app);
  await waitFor(() => app.review.state === 'done', 3000, 'review');
  assert.equal(app.approved, false);
  assert.equal(app.planSource, 'agent');
  assert.equal(app.plan.services[0].resolves, 'x');
  assert.deepEqual(forgot, ['a1']);
});

test('cancelling a review keeps the plan you had', async (t) => {
  const hang = ({ signal }) => new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });
  const { queue, app } = queueFor(t, hang);
  const before = app.plan;
  queue.enqueue(app);
  await waitFor(() => app.review.state === 'running', 2000, 'running');
  queue.cancel(app);
  await waitFor(() => app.review.state === 'cancelled', 2000, 'cancelled');
  assert.equal(app.plan, before);
  assert.equal(app.approved, true);
});

test('removing an app mid-review does not bring it back', async (t) => {
  let release;
  const { queue, app, store } = queueFor(t, () => new Promise((r) => { release = () => r(submit()); }));
  queue.enqueue(app);
  await waitFor(() => release, 2000, 'model called');
  store.apps = [];
  store.save();
  release();
  await waitFor(() => !queue.active, 2000, 'finished');
  assert.deepEqual(store.apps, []);
  assert.equal(JSON.parse(fs.readFileSync(store.file, 'utf8')).apps.length, 0);
});

test('reviews run one at a time and skip apps that have gone', async (t) => {
  let running = 0;
  let peak = 0;
  const slow = async () => {
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((r) => { setTimeout(r, 20); });
    running -= 1;
    return submit();
  };
  const { queue, app, store } = queueFor(t, slow);
  const other = { ...app, id: 'a2', name: 'other', plan: null };
  const gone = { ...app, id: 'a3', name: 'gone', plan: null };
  store.apps.push(other, gone);
  queue.enqueue(app);
  queue.enqueue(gone);
  queue.enqueue(other);
  store.apps = store.apps.filter((a) => a !== gone);
  await waitFor(() => other.review.state === 'done', 3000, 'all reviewed');
  assert.equal(peak, 1);
  assert.equal(gone.review.state, 'queued');
});

test('a re-review that fails keeps your plan and your approval', async (t) => {
  const { queue, app } = queueFor(t, () => Promise.reject(new Error('out of memory')));
  const mine = { summary: '', services: [{ name: 'web', cwd: '.', command: 'make dev' }] };
  app.plan = mine;
  app.planSource = 'you';
  queue.enqueue(app);
  await waitFor(() => app.review.state === 'failed', 3000, 'review failed');
  assert.equal(app.plan, mine);
  assert.equal(app.approved, true);
  assert.equal(app.planSource, 'you');
  assert.match(app.review.note, /left as it was/);
});

test('a failed action is not shown as a success', async () => {
  const actions = { names: () => [], overview: () => '', run: () => Promise.resolve('No single app matches "web". Apps: a, b') };
  const out = await helper({ ollama: scripted([call('stop_app', { app: 'web' }), { content: 'ok' }]), model: 'm', history: [], message: 'x', actions });
  assert.equal(out.did[0].ok, false);
});
