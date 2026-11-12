// Walks through Vibarium the way a person would, in a real browser.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { freePort } from '../helpers.js';
import { addAndStart, addApp, card, closeDrawer, crashingApp, launchBrowser, serverApp, startVibarium, writeApp } from './harness.js';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());
const flow = (name, fn) => test(name, async (t) => {
  if (!browser) { t.skip('Chrome is not installed'); return; }
  await fn(t);
});

flow('first run: a calm empty page with nothing hidden left showing', async (t) => {
  const { page, problems } = await startVibarium(t, browser);
  await page.getByRole('heading', { name: 'Your vibarium is empty' }).waitFor();
  assert.equal(await page.locator('#drawer').isVisible(), false, 'the closed drawer stays closed');
  assert.equal(await page.locator('#toast').isVisible(), false);
  assert.equal(await page.locator('#offline').isVisible(), false);
  assert.deepEqual(problems, [], 'no console errors or CSP violations');
});

flow('add, review, approve, run, see logs, stop, undo', async (t) => {
  const port = await freePort();
  const { root, page, problems } = await startVibarium(t, browser);
  const dir = writeApp(root, 'web-app', serverApp(port));

  await addApp(page, dir, 'web-app');
  assert.equal(await page.locator('.banner').isVisible(), true);
  await assert.rejects(fetch(`http://127.0.0.1:${port}`), 'nothing runs before approval');

  await card(page, 'web-app').getByRole('button', { name: 'Review plan for web-app' }).click();
  await page.getByText('These exact commands will run on your computer.').waitFor();
  await page.locator('.kv code', { hasText: 'node server.js' }).first().waitFor(); // what npm start really runs
  await page.getByRole('button', { name: 'Approve and start' }).click();
  await page.locator('.drawer-title .pill', { hasText: 'Running' }).waitFor();
  await page.locator('.kv a', { hasText: `:${port}` }).waitFor();
  assert.equal(await (await fetch(`http://127.0.0.1:${port}`)).text(), 'hello');

  await page.getByRole('tab', { name: 'Logs' }).click();
  const logs = page.locator('#logs');
  await logs.getByText('listening on').waitFor();
  await logs.locator('.warn-line').first().waitFor();
  assert.equal(await logs.getByRole('link', { name: `http://localhost:${port}` }).count(), 1, 'local links are clickable');
  const before2 = (await logs.innerText()).split('\n').length;
  await page.waitForFunction((n) => document.getElementById('logs').innerText.split('\n').length > n, before2);

  await page.locator('#logFilter').fill('warning');
  assert.match(await logs.innerText(), /^warning: this is a test\s*$/);
  await page.waitForTimeout(3000);
  assert.equal(await page.locator('#logFilter').inputValue(), 'warning', 'live updates leave what you typed alone');
  await page.locator('#logFilter').fill('');

  await closeDrawer(page);
  const webCard = card(page, 'web-app');
  await webCard.getByRole('button', { name: 'Stop web-app' }).click();
  await page.locator('#toast', { hasText: 'web-app stopped' }).waitFor();
  await webCard.locator('.pill', { hasText: 'Stopped' }).waitFor();
  await assert.rejects(fetch(`http://127.0.0.1:${port}`));

  await page.locator('#toastAction').click();
  await webCard.locator('.pill', { hasText: 'Running' }).waitFor();
  assert.deepEqual(problems, []);
});

flow('restarting goes straight through, without flashing Stopped', async (t) => {
  const port = await freePort();
  const { root, page } = await startVibarium(t, browser);
  await addAndStart(page, writeApp(root, 'web-app', serverApp(port)), 'web-app');
  const seen = await page.evaluate(async () => {
    const pill = () => document.querySelector('.drawer-title .pill').innerText;
    const statuses = [];
    document.querySelector('.drawer-actions [data-act="restart"]').click();
    const started = Date.now();
    await new Promise((r) => { setTimeout(r, 30); });
    while (Date.now() - started < 12000) {
      const now = pill();
      if (statuses.at(-1) !== now) statuses.push(now);
      if (now === 'Running' && statuses.length > 1) break;
      await new Promise((r) => { setTimeout(r, 30); });
    }
    return statuses;
  });
  assert.deepEqual(seen, ['Starting', 'Running']);
});

flow('a crash shows the reason, and the AI can explain it', async (t) => {
  const { root, page } = await startVibarium(t, browser);
  const dir = writeApp(root, 'broken', crashingApp);
  await addApp(page, dir, 'broken');
  await card(page, 'broken').getByRole('button', { name: 'Review plan for broken' }).click();
  await page.getByRole('button', { name: 'Approve and start' }).click();
  await page.locator('.drawer-title .pill', { hasText: 'Crashed' }).waitFor();
  await page.locator('.crash-line', { hasText: "Cannot find module 'some-package'" }).waitFor();
  await page.locator('.tabpanel').getByRole('button', { name: 'Ask AI why' }).click();
  await page.getByText("The AI's best guess:").waitFor();
  await page.locator('.dx-text', { hasText: 'Fix: add it' }).waitFor();
  await page.locator('.clues', { hasText: '"some-package"' }).waitFor();
  await closeDrawer(page);
  await card(page, 'broken').locator('.card-note.bad', { hasText: 'Cannot find module' }).waitFor();
  assert.match(await page.title(), /^\(1\) Vibarium$/);
});

flow('a taken port can be freed, and the app then starts on its own', async (t) => {
  const port = await freePort();
  const { root, page } = await startVibarium(t, browser);
  const dir = writeApp(root, 'web-app', serverApp(port));
  const holder = (await import('node:http')).createServer((q, r) => r.end('squat'));
  await addApp(page, dir, 'web-app');
  await card(page, 'web-app').getByRole('button', { name: 'Review plan for web-app' }).click();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.locator('#planForm [name="port"]').fill(String(port));
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('button', { name: 'Start', exact: true }).waitFor();

  const squat = writeApp(root, 'squat', { 's.js': `require('http').createServer((q, r) => r.end('squat')).listen(${port}, '127.0.0.1');` });
  const { spawn } = await import('node:child_process');
  const proc = spawn('node', ['s.js'], { cwd: squat, stdio: 'ignore' });
  t.after(() => { proc.kill('SIGKILL'); holder.close(); });
  await page.waitForFunction(() => document.querySelector('[data-act="free-port"]'), null, { timeout: 15000 });

  await page.locator('[data-act="free-port"]').click();
  await page.locator('#mYes').click();
  await page.locator('.drawer-title .pill', { hasText: 'Running' }).waitFor({ timeout: 15000 });
  await page.locator('.kv a', { hasText: `:${port}` }).waitFor({ timeout: 15000 });
  assert.equal(await (await fetch(`http://127.0.0.1:${port}`)).text(), 'hello');
});

flow('plans can be edited: mistakes are explained, and work in progress survives updates', async (t) => {
  const { root, page } = await startVibarium(t, browser);
  await addApp(page, writeApp(root, 'web-app', serverApp(await freePort())), 'web-app');
  await card(page, 'web-app').getByRole('button', { name: 'Review plan for web-app' }).click();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const command = page.locator('#planForm [name="command"]');
  await command.fill('node missing.js');
  await page.waitForTimeout(3000);
  assert.equal(await command.inputValue(), 'node missing.js');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.locator('#toast', { hasText: 'missing.js does not exist' }).waitFor();
  await command.fill('node server.js');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.locator('#toast', { hasText: 'Plan saved.' }).waitFor();
  await page.locator('.tabpanel .kv code', { hasText: 'node server.js' }).first().waitFor();
});

flow('rename, pin and remove work, and removing leaves the project alone', async (t) => {
  const { root, page } = await startVibarium(t, browser);
  const dir = writeApp(root, 'web-app', serverApp(await freePort()));
  await addApp(page, dir, 'web-app');
  await card(page, 'web-app').click();
  await page.locator('[data-opt="pinned"]').check({ force: true });
  await page.getByRole('button', { name: 'Rename' }).click();
  await page.locator('#mInput').fill('moth');
  await page.locator('#mForm button[type="submit"]').click();
  await page.locator('.drawer-title h2', { hasText: 'moth' }).waitFor();
  await page.getByRole('button', { name: 'Remove' }).click();
  await page.locator('#mNo').click();
  await page.locator('.drawer-title h2', { hasText: 'moth' }).waitFor();
  await page.getByRole('button', { name: 'Remove' }).click();
  await page.locator('#mYes').click();
  await page.getByRole('heading', { name: 'Your vibarium is empty' }).waitFor();
  assert.ok(fs.existsSync(path.join(dir, 'package.json')));
});

flow('keyboard: the palette finds and does things, and focus goes back where it was', async (t) => {
  const port = await freePort();
  const { root, page } = await startVibarium(t, browser);
  await addAndStart(page, writeApp(root, 'web-app', serverApp(port)), 'web-app');
  await closeDrawer(page);
  assert.match(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), /^web-app/, 'focus returns to the card');

  await page.keyboard.press('Meta+k');
  await page.locator('#palInput').fill('stop web');
  await page.keyboard.press('Enter');
  await card(page, 'web-app').locator('.pill', { hasText: 'Stopped' }).waitFor();

  await page.keyboard.press('/');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'chatInput');
  await page.keyboard.press('Escape');
  await page.keyboard.press('n');
  await page.locator('#scanPath').waitFor();
});

flow('chat: the helper acts on approved apps and says what happened', async (t) => {
  const port = await freePort();
  const { root, page } = await startVibarium(t, browser);
  await addAndStart(page, writeApp(root, 'web-app', serverApp(port)), 'web-app');
  await closeDrawer(page);
  await page.locator('#chatInput').fill('stop web-app');
  await page.keyboard.press('Enter');
  await page.locator('.bubble.bot .did', { hasText: 'web-app has stopped' }).waitFor();
  await card(page, 'web-app').locator('.pill', { hasText: 'Stopped' }).waitFor();
  assert.equal(await page.locator('#chatInput').getAttribute('placeholder'), 'Ask: “start web-app and stop everything else”');
});

flow('export then import in a fresh Vibarium: secrets stay out, and nothing runs without approval', async (t) => {
  const first = await startVibarium(t, browser);
  const dir = writeApp(first.root, 'web-app', serverApp(await freePort()));
  await addApp(first.page, dir, 'web-app');
  await card(first.page, 'web-app').getByRole('button', { name: 'Review plan for web-app' }).click();
  await first.page.getByRole('button', { name: 'Edit', exact: true }).click();
  await first.page.locator('#planForm [name="command"]').fill('API_KEY=abc123 npm start');
  await first.page.getByRole('button', { name: 'Save', exact: true }).click();
  await first.page.locator('#toast', { hasText: 'Plan saved.' }).waitFor();

  const [download] = await Promise.all([
    first.page.waitForEvent('download'),
    first.page.getByRole('link', { name: 'Export config' }).click(),
  ]);
  assert.match(download.suggestedFilename(), /^vibarium-config-web-app-\d{4}-\d\d-\d\d\.json$/);
  const file = path.join(first.root, 'exported.json');
  await download.saveAs(file);
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(!text.includes('abc123'));
  assert.ok(text.includes('<redacted>'));

  const second = await startVibarium(t, browser);
  await second.page.getByRole('button', { name: 'Local AI and appearance' }).or(second.page.locator('#settingsBtn')).click();
  const [chooser] = await Promise.all([second.page.waitForEvent('filechooser'), second.page.locator('#importBtn').click()]);
  await chooser.setFiles(file);
  const row = second.page.locator('#importList li');
  await row.getByText('secret was removed').waitFor();
  assert.equal(await row.locator('input').isChecked(), false, 'flagged imports start unticked');
  await row.locator('input').check();
  await second.page.locator('#iGo').click();
  const imported = card(second.page, 'web-app');
  await imported.locator('.pill', { hasText: 'Needs your OK' }).waitFor();
  await imported.getByRole('button', { name: 'Review plan for web-app' }).click();
  await second.page.getByText('Imported file', { exact: false }).or(second.page.getByRole('button', { name: 'Approve and start' })).first().waitFor();
});

flow('a bad import file gets a clear message', async (t) => {
  const { root, page } = await startVibarium(t, browser);
  const file = path.join(root, 'not-config.json');
  fs.writeFileSync(file, '{"hello":"there"}');
  await page.locator('#settingsBtn').click();
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('#importBtn').click()]);
  await chooser.setFiles(file);
  await page.locator('#toast', { hasText: "doesn't look like a Vibarium config" }).waitFor();
});

flow('text from apps and the AI cannot run as code', async (t) => {
  const { root, page, store, vibarium, problems } = await startVibarium(t, browser);
  const nasty = '<img src=x onerror="window.pwned=1">';
  const dir = writeApp(root, 'plain', {
    'package.json': { scripts: { start: "node -e \"console.error('<img src=x onerror=window.pwned=1>'); process.exit(1)\"" } },
  });
  store.apps.push({
    id: 'evil1', name: nasty, path: dir, addedAt: 1, stack: [nasty], approved: true,
    plan: { summary: nasty, concerns: nasty, services: [{ name: 'web', cwd: '.', command: 'npm start', setup: null, port: null, flags: [{ level: 'warn', text: nasty }], resolves: nasty }] },
  });
  await vibarium.supervisor.start('evil1');
  await page.locator('.card .pill', { hasText: 'Crashed' }).waitFor({ timeout: 15000 });
  await page.locator('.card').first().click();
  await page.getByRole('tab', { name: 'Run plan' }).click();
  await page.getByRole('tab', { name: 'Logs' }).click();
  await page.locator('#logs').getByText('onerror=window.pwned').waitFor();
  assert.equal(await page.evaluate(() => window.pwned), undefined);
  assert.equal(await page.locator('#drawer img, .card img').count(), 0);
  assert.deepEqual(problems, []);
});

flow('log links stay clean when the text around them needs escaping', async (t) => {
  const port = await freePort();
  const { root, page } = await startVibarium(t, browser);
  const app = serverApp(port);
  app['server.js'] += `\nconsole.log('<http://localhost:${port}/a?x=1&y=2> "http://127.0.0.1:${port}/b"');`;
  await addAndStart(page, writeApp(root, 'web-app', app), 'web-app');
  await page.getByRole('tab', { name: 'Logs' }).click();
  await page.locator(`#logs a[href="http://localhost:${port}/a?x=1&y=2"]`).waitFor();
  await page.locator(`#logs a[href="http://127.0.0.1:${port}/b"]`).waitFor();
});

flow('leaving the logs clears the filter, so nothing stays hidden', async (t) => {
  const { root, page } = await startVibarium(t, browser);
  await addAndStart(page, writeApp(root, 'web-app', serverApp(await freePort())), 'web-app');
  await page.getByRole('tab', { name: 'Logs' }).click();
  await page.locator('#logs').getByText('listening on').waitFor();
  await page.locator('#logFilter').fill('nothing-matches-this');
  await page.locator('#logs').getByText('Nothing matches.').waitFor();
  await page.getByRole('tab', { name: 'Overview' }).click();
  await page.getByRole('tab', { name: 'Logs' }).click();
  await page.locator('#logs').getByText('listening on').waitFor();
  assert.equal(await page.locator('#logFilter').inputValue(), '');
});

flow('losing the server says so, instead of showing stale information as fact', async (t) => {
  const { page, vibarium } = await startVibarium(t, browser);
  await page.getByRole('heading', { name: 'Your vibarium is empty' }).waitFor();
  vibarium.close();
  await page.locator('#offline').waitFor({ timeout: 10000 });
});
