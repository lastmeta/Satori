// The Satori app on Android shows this site under a bar of its own and takes that bar out while the site's is drawn
// (src/ui/appbar.js): in an app that says it can, the bar has a fourth button, Wallet, and the app is told when the
// bar comes and goes and when the button is pressed. An older app, and a browser, get neither.
import { expect, test } from '@playwright/test';
import { LOAD_TIMEOUT } from './load.js';
import { stubCentral } from './stub.js';

const PASS = 'correct horse battery';
const screen = (page) => page.evaluate(() => document.body.dataset.screen);
const barWords = (page) => page.evaluate(() => (window.said ?? []).filter((t) => t.startsWith('bar:')));
const app = (can) => {
  window.said = [];
  window.satoriGoPort = { postMessage: (text) => window.said.push(text), onmessage: null };
  if (can) window.satoriAppBar = true;
};

async function toHome(context, page, atSetup) {
  await stubCentral(context);
  await page.goto('/');
  await expect.poll(() => screen(page), { timeout: LOAD_TIMEOUT }).toBe('setup');
  await expect.poll(() => barWords(page)).toEqual(atSetup); // Setup has no bar
  await page.evaluate((passphrase) => window.satori.setup({ passphrase }), PASS);
  await expect.poll(() => screen(page), { timeout: LOAD_TIMEOUT }).toBe('home');
}

test.use({ viewport: { width: 411, height: 800 } });

test('in the app: the bar says it is up, and its fourth button, at the right end, goes back to the wallet', async ({ context, page }) => {
  await context.addInitScript(app, true);
  await toHome(context, page, ['bar:off']);
  await expect.poll(() => barWords(page)).toEqual(['bar:off', 'bar:on']);

  const items = page.locator('nav.tabbar > *');
  await expect(items).toHaveText(['Game', 'Home', 'Menu', 'Wallet'], { useInnerText: true });
  const boxes = await Promise.all([0, 1, 2, 3].map((i) => items.nth(i).boundingBox()));
  for (const b of boxes) expect(b.y).toBe(boxes[0].y); // one row
  expect(boxes[3].x + boxes[3].width).toBeGreaterThan(400);

  await page.locator('[data-test=tab-app-wallet]').click();
  expect(await barWords(page)).toEqual(['bar:off', 'bar:on', 'bar:wallet']);

  // a window as wide as a computer's has its tabs on top, and no bar
  await page.setViewportSize({ width: 1100, height: 800 });
  await expect.poll(() => barWords(page)).toEqual(['bar:off', 'bar:on', 'bar:wallet', 'bar:off']);
  await page.setViewportSize({ width: 411, height: 800 });
  await expect.poll(() => barWords(page)).toEqual(['bar:off', 'bar:on', 'bar:wallet', 'bar:off', 'bar:on']);

  // a new page says how its own bar stands from its first look, then as it comes
  await page.reload();
  await expect.poll(() => screen(page), { timeout: LOAD_TIMEOUT }).toBe('home');
  await expect.poll(() => barWords(page)).toEqual(['bar:off', 'bar:on']);
});

for (const [where, can] of [['an older app', false], ['a browser', null]]) {
  test(`${where}: three buttons, and nothing is said of the bar`, async ({ context, page }) => {
    if (can !== null) await context.addInitScript(app, can);
    await toHome(context, page, []);
    await expect(page.locator('nav.tabbar > *')).toHaveText(['Game', 'Home', 'Menu'], { useInnerText: true });
    expect(await barWords(page)).toEqual([]);
  });
}
