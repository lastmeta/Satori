// Back and what is open over the page (src/ui/historyentries.js): the phone's Menu and the Models tab's Sort list, at a
// phone's width, each opened by a tap, Back the browser's own. Back closes it and the page stays, on the first page too;
// closed by any way, the next Back is the page's; a page opened from it goes back to where it was opened; a page loaded
// anew has nothing open.
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fakeSatori } from '../test/fake-satori.js';
import { openApp, reloadApp, loaded, LOAD_TIMEOUT } from './load.js';
import { stubCentral } from './stub.js';

const [A, B] = JSON.parse(readFileSync(new URL('../test/fixtures/alias-parity.json', import.meta.url))).vectors;
const PASS = 'a long test passphrase';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

const list = (page) => page.locator('[data-test=tab-menu-list]');
const tap = (page, id) => page.locator(`[data-test=${id}]`).tap();
const openMenu = async (page) => {
  await tap(page, 'tab-menu');
  await expect(list(page)).toBeVisible();
};
const sorts = (page) => page.locator('[data-test=models-sort-menu]');
const openSort = async (page) => {
  await tap(page, 'models-sort');
  await expect(sorts(page).locator('[aria-checked=true]')).toBeFocused(); // open, the keyboard on the current choice
};
const go = (page, where) => page.evaluate((w) => window.satori.go(w), where);
const scrolled = (page) => page.evaluate(() => Math.round(scrollY));
/** A step in the history has landed, and the browser has put back what it keeps for the entry. */
const settled = (page) => page.waitForTimeout(300);
const back = async (page) => { await page.goBack(); await settled(page); };
/** Whether the Satori phone app's web view would hand a Back to the page, or take it itself. */
const canGoBack = (page) => page.evaluate(() => navigation.canGoBack);
/** On screen: this tab, the Menu and the Sort list closed. */
async function shows(page, tab) {
  await expect(page.locator('body')).toHaveAttribute('data-tab', tab);
  await expect(list(page)).toBeHidden();
  await expect(sorts(page)).toBeHidden();
}
const setUp = (page, words) => page.evaluate(([p, w]) => window.satori.setup({ passphrase: p, walletWords: w }), [PASS, words]);

/** Set up on the first page, with nothing behind it in the history. */
test.beforeEach(async ({ context, page }) => {
  await stubCentral(context, { rpc: fakeSatori({ round: 20741, hour: 9 }).rpc });
  expect(await openApp(page)).toBe('setup');
  await setUp(page, A.words);
  await expect(page.locator('[data-test=tab-menu]')).toBeVisible({ timeout: LOAD_TIMEOUT });
  expect(await canGoBack(page)).toBe(false);
});

test('B1: Back with the Menu open closes it; the page, its scroll and what is typed on it stay', async ({ page }) => {
  await go(page, 'settings');
  await page.locator('details', { has: page.locator('form.relays-form') }).locator('summary').first().tap();
  const relays = page.locator('form.relays-form textarea');
  await relays.fill('wss://typed.example');
  await page.evaluate(() => scrollTo(0, 200));
  await openMenu(page);
  await page.evaluate(() => scrollTo(0, 400)); // a finger scrolls the page under the Menu
  await back(page);
  await shows(page, 'settings');
  await expect(page).toHaveURL(/#settings$/);
  expect(await scrolled(page)).toBe(400);
  await expect(relays).toHaveValue('wss://typed.example');
  await back(page);
  await shows(page, 'home');
});

test('Menu › Help shows Settings’ Help card, from another page and from Settings itself; Back goes to the page before', async ({ page }) => {
  const help = page.locator('[data-test=help]');
  await openMenu(page);
  await tap(page, 'menu-help');
  await settled(page);
  await shows(page, 'settings');
  await expect(help.locator('h2')).toBeInViewport();
  await back(page);
  await shows(page, 'home');
  await go(page, 'settings');
  await page.evaluate(() => scrollTo(0, 0));
  await expect(help.locator('h2')).not.toBeInViewport();
  await openMenu(page);
  await tap(page, 'menu-help');
  await settled(page);
  await shows(page, 'settings');
  await expect(help.locator('h2')).toBeInViewport();
  await back(page);
  await shows(page, 'home');
});

test('B2: on the first page, Back closes the Menu and the site is not left', async ({ page }) => {
  await openMenu(page);
  expect(await canGoBack(page)).toBe(true); // so the phone app's web view hands the Back to the page
  await back(page);
  expect(new URL(page.url()).pathname).toBe('/');
  await shows(page, 'home');
  expect(await canGoBack(page)).toBe(false); // and takes the next one itself
});

test('B3: closed by any way, the next Back is the page before', async ({ page }) => {
  // on the first page: nothing is left for Back once it is closed
  for (const close of ['outside', 'button', 'Escape']) {
    await openMenu(page);
    if (close === 'outside') await tap(page, 'health-title');
    else if (close === 'button') await tap(page, 'tab-menu');
    else await page.keyboard.press('Escape');
    await expect(list(page)).toBeHidden();
    await expect.poll(() => canGoBack(page), close).toBe(false);
  }
  const closes = {
    'a tap outside': () => page.locator('[data-test=wallet-tab] h2').first().tap(),
    'the Menu button': () => tap(page, 'tab-menu'),
    'Escape': () => page.keyboard.press('Escape'),
    'the row of the page on screen': () => tap(page, 'tab-wallet'),
    'Back': () => page.goBack(),
  };
  for (const [how, close] of Object.entries(closes)) {
    await go(page, 'wallet');
    await openMenu(page);
    await page.evaluate(() => scrollTo(0, 120));
    await close();
    await settled(page);
    await shows(page, 'wallet');
    expect(await scrolled(page), how).toBe(120);
    await back(page);
    await shows(page, 'home');
  }
  // the bar's Home, a tap outside that opens a page: one Back to the page it was tapped on
  await go(page, 'wallet');
  await openMenu(page);
  await tap(page, 'tab-home');
  await shows(page, 'home');
  await back(page);
  await shows(page, 'wallet');
  await back(page);
  await shows(page, 'home');
  // Forward after a Back that closed it: the same page, no Menu, and Back is still the page's
  await go(page, 'wallet');
  await openMenu(page);
  await back(page);
  await page.goForward();
  await settled(page);
  await shows(page, 'wallet');
  await back(page);
  await shows(page, 'home');
});

test('B4: a row opens its page, and one Back returns to the page the Menu was opened on', async ({ page }) => {
  await go(page, 'wallet');
  await openMenu(page);
  await tap(page, 'tab-settings');
  await shows(page, 'settings');
  await back(page);
  await shows(page, 'wallet');
  await page.goForward(); // and Forward is the row's page: the Menu left no entry between them
  await settled(page);
  await shows(page, 'settings');
  await back(page);
  await back(page);
  await shows(page, 'home');
});

test('B4: opened with no address on the Game, where it was left: Back returns to the Game', async ({ context, page }) => {
  await go(page, 'game');
  await page.close();
  const again = await context.newPage(); // the app opened anew: nothing behind it in the history
  expect(await openApp(again, '/')).toBe('home');
  await shows(again, 'game');
  await openMenu(again);
  await back(again);
  await shows(again, 'game');
  await openMenu(again);
  await tap(again, 'tab-wallet');
  await shows(again, 'wallet');
  await back(again);
  await shows(again, 'game');
});

test('B5: a page loaded anew while the Menu stood open: closed, and Back is the page before', async ({ page }) => {
  await go(page, 'wallet');
  await openMenu(page);
  await reloadApp(page);
  await settled(page);
  await shows(page, 'wallet');
  await back(page);
  await shows(page, 'home');
});

test('B5: a wallet switched while the Menu stood open: closed, and no Back that changes nothing', async ({ page }) => {
  const reloading = async (fn) => {
    const next = page.waitForEvent('load', { timeout: LOAD_TIMEOUT });
    await fn();
    await next;
    return loaded(page);
  };
  expect(await reloading(() => page.evaluate(() => window.satori.addWallet()))).toBe('setup');
  await setUp(page, B.words);
  await expect(page.locator('[data-test=tab-menu]')).toBeVisible({ timeout: LOAD_TIMEOUT });
  await go(page, 'home');
  await go(page, 'wallet');
  await openMenu(page);
  expect(await reloading(() => page.evaluate(() => window.satori.switchWallet(1)))).toBe('home');
  await settled(page);
  await shows(page, 'wallet');
  await back(page);
  await shows(page, 'home');
});

test('B1 (the Sort list): Back closes it; the page and its scroll stay', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 420 }); // short, so the Models tab scrolls
  await go(page, 'models');
  await openSort(page);
  await page.evaluate(() => scrollTo(0, 90));
  const y = await scrolled(page);
  expect(y).toBeGreaterThan(0);
  await back(page);
  await shows(page, 'models');
  expect(await scrolled(page)).toBe(y);
  await back(page);
  await shows(page, 'home');
});

test('B2 (the Sort list): on the first page, Back closes it and the site is not left', async ({ context, page }) => {
  await page.close();
  const again = await context.newPage(); // the app opened anew on Models: nothing behind it
  expect(await openApp(again, '/#models')).toBe('home');
  expect(await canGoBack(again)).toBe(false);
  await openSort(again);
  expect(await canGoBack(again)).toBe(true);
  await back(again);
  await shows(again, 'models');
  expect(await canGoBack(again)).toBe(false);
});

test('B3 (the Sort list): closed by any way, the next Back is the page before', async ({ page }) => {
  const closes = {
    'a tap outside': () => tap(page, 'engine-title'),
    'the Sort button': () => tap(page, 'models-sort'),
    'Escape': () => page.keyboard.press('Escape'),
    'a choice': () => tap(page, 'models-sort-name'),
    'Back': () => page.goBack(),
  };
  for (const [how, close] of Object.entries(closes)) {
    await go(page, 'models');
    await openSort(page);
    await close();
    await settled(page);
    await expect(sorts(page), how).toBeHidden();
    await shows(page, 'models');
    await back(page);
    await shows(page, 'home');
  }
});

// the list closes as the finger lands; the page opens at the click, a tap's step back maybe not yet landed
test('B4 (the Sort list): a tap outside it that opens a page, and one Back returns to where it was open', async ({ page }) => {
  for (let i = 0; i < 3; i++) {
    await go(page, 'models');
    await openSort(page);
    await tap(page, 'tab-home');
    await settled(page);
    await shows(page, 'home');
    await expect(page).toHaveURL(/#home$/);
    await back(page);
    await shows(page, 'models');
    await back(page);
    await shows(page, 'home');
  }
});

test('one opened as the other closes, in one tap: one entry over the page, for the one that stands', async ({ page }) => {
  await go(page, 'models');
  const entries = () => page.evaluate(() => history.length);
  const before = await entries();
  // the Menu's button with the Sort list open
  await openSort(page);
  await tap(page, 'tab-menu');
  await settled(page);
  await expect(list(page)).toBeVisible();
  await expect(sorts(page)).toBeHidden();
  expect(await entries()).toBe(before + 1);
  await back(page);
  await shows(page, 'models');
  // and the Sort button with the Menu open
  await openMenu(page);
  await tap(page, 'models-sort');
  await settled(page);
  await expect(sorts(page)).toBeVisible();
  await expect(list(page)).toBeHidden();
  expect(await entries()).toBe(before + 1);
  await back(page);
  await shows(page, 'models');
  await back(page);
  await shows(page, 'home');
});

test('the site sends you Home while the Menu is open: one Back still goes to the page before', async ({ context, page }) => {
  await go(page, 'wallet');
  await page.evaluate(() => history.pushState(null, '', '#admin')); // a link to a page that is not this wallet's
  let release;
  const held = new Promise((r) => { release = r; });
  await context.route('**/rpc', async (route) => { await held; await route.fallback(); }); // whose it is, not read yet
  await reloadApp(page);
  await expect(page.locator('body')).toHaveAttribute('data-tab', 'admin');
  await openMenu(page);
  release();
  await expect(page.locator('body')).toHaveAttribute('data-tab', 'home', { timeout: LOAD_TIMEOUT });
  await tap(page, 'tab-menu'); // closed
  await settled(page);
  await shows(page, 'home');
  await expect(page).toHaveURL(/#home$/);
  await back(page);
  await shows(page, 'wallet');
});

test('a notification tapped while the Menu is open: its page, one Back to where it was, Forward to it again', async ({ page }) => {
  await go(page, 'wallet');
  await openMenu(page);
  await page.evaluate(() => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { open: '/#settings' } })));
  await settled(page);
  await shows(page, 'settings');
  await back(page);
  await shows(page, 'wallet');
  await page.goForward();
  await settled(page);
  await shows(page, 'settings');
});
