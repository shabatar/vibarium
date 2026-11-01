// Runs the real server and a real headless Chrome against throwaway apps and data.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createVibarium } from '../../server/server.js';
import { Store } from '../../server/store.js';
import { startFakeOllama } from './fake-ollama.js';

export async function launchBrowser() {
  try {
    return await chromium.launch({ channel: 'chrome', headless: true });
  } catch (err) {
    // A developer without Chrome gets a clear skip. In CI that would hide real failures.
    if (process.env.CI) throw err;
    return null;
  }
}

export function writeApp(root, name, files) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, file), typeof body === 'string' ? body : JSON.stringify(body));
  }
  return fs.realpathSync(dir);
}

export const serverApp = (port) => ({
  'package.json': { name: 'web-app', scripts: { start: 'node server.js' } },
  'server.js': `require('http').createServer((q, r) => r.end('hello')).listen(${port}, '127.0.0.1', () => console.log('listening on http://localhost:${port}'));
console.warn('warning: this is a test');
setInterval(() => console.log('tick'), 500);`,
});

export const crashingApp = {
  'package.json': { name: 'broken', scripts: { start: 'node bot.js' } },
  'bot.js': "console.error(\"Error: Cannot find module 'some-package'\"); process.exit(1);",
};

// One Vibarium per test, with its own data, so tests can't affect each other.
export async function startVibarium(t, browser, { colorScheme = 'light', viewport = { width: 1280, height: 800 }, bypassCSP = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vibarium-e2e-')));
  const ollama = await startFakeOllama();
  const store = new Store(path.join(root, 'data'));
  store.settings.ollamaUrl = ollama.url;
  const vibarium = createVibarium({ port: 0, store });
  const port = await vibarium.listen();
  const context = await browser.newContext({ colorScheme, viewport, acceptDownloads: true, bypassCSP });
  const page = await context.newPage();

  const problems = [];
  page.on('console', (msg) => { if (msg.type() === 'error') problems.push(msg.text()); });
  page.on('pageerror', (err) => problems.push(String(err)));

  t.after(async () => {
    await context.close();
    for (const app of store.apps) await vibarium.supervisor.stop(app.id).catch(() => {});
    vibarium.close();
    ollama.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const url = `http://localhost:${port}`;
  await page.goto(url);
  return { root, url, page, store, vibarium, problems };
}

export const card = (page, name) => page.locator('.card', { has: page.locator('h2', { hasText: new RegExp(`^${name}$`) }) });

// Adds through the real dialog, and waits until the AI's plan is ready.
export async function addApp(page, dir, name) {
  await page.getByRole('button', { name: 'Add apps', exact: true }).click();
  await page.locator('#scanPath').fill(dir);
  await page.getByRole('button', { name: 'Look', exact: true }).click();
  await page.locator('#addGo').click();
  await card(page, name).locator('.pill', { hasText: 'Needs your OK' }).waitFor();
}

// Adds an app and goes through approval, leaving it running.
export async function addAndStart(page, dir, name) {
  await addApp(page, dir, name);
  await card(page, name).getByRole('button', { name: `Review plan for ${name}` }).click();
  await page.getByRole('button', { name: 'Approve and start' }).click();
  await page.locator('.drawer-title .pill', { hasText: 'Running' }).waitFor();
}

export async function closeDrawer(page) {
  await page.keyboard.press('Escape');
  await page.locator('#drawer').waitFor({ state: 'hidden' });
}
