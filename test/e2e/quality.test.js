// Accessibility and layout, checked on real pages in both themes and at phone width.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { freePort } from '../helpers.js';
import { addAndStart, addApp, card, closeDrawer, launchBrowser, serverApp, startVibarium, writeApp } from './harness.js';

const axePath = createRequire(import.meta.url).resolve('axe-core/axe.min.js');
const reducedMotion = '*, *::before, *::after { animation: none !important; transition: none !important; }';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

async function audit(page, label) {
  await page.addStyleTag({ content: reducedMotion });
  await page.addScriptTag({ path: axePath });
  const { violations } = await page.evaluate(() => window.axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'best-practice'] }));
  const serious = violations.filter((v) => ['serious', 'critical', 'moderate'].includes(v.impact));
  const summary = serious.map((v) => `${v.id} (${v.impact}): ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`);
  assert.deepEqual(summary, [], `${label} has accessibility problems`);
}

for (const colorScheme of ['light', 'dark']) {
  test(`accessibility in ${colorScheme} mode`, async (t) => {
    if (!browser) { t.skip('Chrome is not installed'); return; }
    const port = await freePort();
    const { root, page } = await startVibarium(t, browser, { colorScheme, bypassCSP: true });
    await page.getByRole('heading', { name: 'Your vibarium is empty' }).waitFor();
    await audit(page, 'the empty page');

    await addApp(page, writeApp(root, 'waiting', serverApp(await freePort())), 'waiting');
    await addAndStart(page, writeApp(root, 'running-app', serverApp(port)), 'running-app');
    await audit(page, 'the overview tab');
    await page.getByRole('tab', { name: 'Logs' }).click();
    await audit(page, 'the logs tab');
    await page.getByRole('tab', { name: 'Run plan' }).click();
    await audit(page, 'the plan tab');
    await closeDrawer(page);
    await audit(page, 'the app grid');

    await page.locator('#settingsBtn').click();
    await audit(page, 'settings');
    await page.getByRole('button', { name: 'Done' }).click();
    await page.keyboard.press('Meta+k');
    await audit(page, 'the palette');
  });
}

test('phone width: everything fits without sideways scrolling', async (t) => {
  if (!browser) { t.skip('Chrome is not installed'); return; }
  const { root, page } = await startVibarium(t, browser, { viewport: { width: 390, height: 780 } });
  const noOverflow = async (where) => {
    const off = await page.evaluate(() => {
      const w = window.innerWidth;
      const bad = [...document.querySelectorAll('body *')].filter((e) => {
        const b = e.getBoundingClientRect();
        return b.width && b.right > w + 1 && !e.closest('svg') && !e.closest('.logs') && !e.closest('[hidden]');
      });
      return { scrolls: document.documentElement.scrollWidth > w, bad: bad.slice(0, 5).map((e) => `${e.tagName}.${e.className}`) };
    });
    assert.deepEqual(off, { scrolls: false, bad: [] }, where);
  };
  await page.getByRole('heading', { name: 'Your vibarium is empty' }).waitFor();
  await noOverflow('empty page');
  await addAndStart(page, writeApp(root, 'a-rather-long-application-name-here', serverApp(await freePort())), 'a-rather-long-application-name-here');
  await noOverflow('drawer');
  await page.getByRole('tab', { name: 'Logs' }).click();
  await noOverflow('logs');
  await page.getByRole('tab', { name: 'Run plan' }).click();
  await noOverflow('plan');
  await closeDrawer(page);
  await noOverflow('grid');
  assert.equal(await card(page, 'a-rather-long-application-name-here').isVisible(), true);
  await page.getByRole('button', { name: 'Add apps', exact: true }).click();
  await noOverflow('add dialog');
});
