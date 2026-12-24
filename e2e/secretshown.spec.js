// What the site says to the Satori app on Android (src/ui/secretshown.js): 'secret:on' while a secret is on the
// screen, 'secret:off' once it is not, by the object the app's web view gives the page (stood in for here). A browser
// has no such object: nothing is said, and nothing goes wrong.
import { expect, test } from '@playwright/test';
import { LOAD_TIMEOUT } from './load.js';
import { stubCentral } from './stub.js';

const PASS = 'correct horse battery';

const screen = (page) => page.evaluate(() => document.body.dataset.screen);
const visible = (loc) => loc.filter({ visible: true });
const said = (page) => page.evaluate(() => window.said);
/** The last thing said, waited for: 'off' comes once the page has drawn without the secret. */
const last = (page) => expect.poll(async () => (await said(page)).at(-1));
/** Everything said so far is taken: two frames on, nothing more has been. */
async function quiet(page, n) {
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))));
  expect(await said(page)).toHaveLength(n);
}
const shim = () => {
  window.said = [];
  window.satoriGoPort = { postMessage: (text) => window.said.push(text), onmessage: null };
};
const errorsOf = (page) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // the stub central's 404s and aborted calls are the browser's own lines, not the page's
  page.on('console', (m) => { if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) errors.push(m.text()); });
  return errors;
};

async function start(context, page) {
  await stubCentral(context);
  await page.goto('/');
  await expect.poll(() => screen(page), { timeout: LOAD_TIMEOUT }).toBe('setup');
}

async function createWallet(page) {
  await page.getByRole('button', { name: 'Create a wallet' }).click();
  const words = await visible(page.locator('ol.words li')).allTextContents();
  await page.getByRole('button', { name: 'I wrote them down' }).click();
  return words;
}

async function finishCreate(page) {
  await visible(page.getByLabel('Passphrase', { exact: true })).fill(PASS);
  await page.getByLabel('Repeat passphrase').fill(PASS);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect.poll(() => screen(page), { timeout: LOAD_TIMEOUT }).toBe('home');
}

test('in the app: on at Create\'s words and their check, at Import\'s field, at every backup shown and the forgotten passphrase\'s form; off when each leaves the screen', async ({ context, page }) => {
  await context.addInitScript(shim);
  await start(context, page);
  await quiet(page, 0); // nothing secret yet, nothing said

  // Import's field takes the words in clear.
  await page.getByRole('button', { name: /^Import/ }).first().click();
  await last(page).toBe('secret:on');
  await page.getByRole('button', { name: 'Back', exact: true }).filter({ visible: true }).click();
  await last(page).toBe('secret:off');

  // Create: the words, then their check, one stay; off at the passphrase.
  await page.getByRole('button', { name: 'Create a wallet' }).click();
  await last(page).toBe('secret:on');
  await page.getByRole('button', { name: 'I wrote them down' }).click();
  await quiet(page, 3);
  await page.getByRole('button', { name: 'Skip for now' }).click();
  await last(page).toBe('secret:off');
  await finishCreate(page);
  await quiet(page, 4);

  // Settings › Backup: the prompt shows nothing; what it shows does, until Hide, another tab, or Lock.
  const show = async (button) => {
    await page.getByRole('button', { name: button, exact: true }).click();
    await page.getByLabel('Wallet passphrase to show the backup').fill(PASS);
    await page.locator('[data-test=backup-prompt]').getByRole('button', { name: 'Show' }).click();
    await expect(page.locator('[data-test=backup-key]')).toBeVisible();
  };
  const hide = () => page.getByRole('button', { name: 'Hide', exact: true }).click();
  await page.evaluate(() => window.satori.go('settings'));
  await page.getByRole('button', { name: 'Wallet words', exact: true }).click();
  await quiet(page, 4);
  await page.locator('[data-test=backup-prompt]').getByRole('button', { name: 'Cancel' }).click();
  for (const button of ['Wallet words', 'Alias key', 'Nostr key']) {
    await show(button);
    await last(page).toBe('secret:on');
    await hide();
    await last(page).toBe('secret:off');
  }
  await show('Nostr key');
  await last(page).toBe('secret:on');
  await page.evaluate(() => window.satori.go('home'));
  await last(page).toBe('secret:off'); // still shown, on a tab that is not on the screen
  await page.evaluate(() => window.satori.go('settings'));
  await last(page).toBe('secret:on');
  await page.evaluate(() => window.satori.lock()); // the site's own lock takes what was shown away
  await last(page).toBe('secret:off');

  // The forgotten passphrase's form takes the words or the key in clear.
  await page.evaluate(() => window.satori.go('wallet'));
  await page.locator('[data-test=forgot-passphrase]').click();
  await last(page).toBe('secret:on');
  await page.locator('[data-test=reset-form]').getByRole('button', { name: 'Cancel' }).click();
  await last(page).toBe('secret:off');

  const all = await said(page);
  expect(all).toEqual(all.map((_, i) => (i % 2 ? 'secret:off' : 'secret:on'))); // nothing else, and never twice
});

test('in a browser: the same screens, no object made and no error', async ({ context, page }) => {
  const errors = errorsOf(page);
  await start(context, page);
  const words = await createWallet(page);
  expect(words).toHaveLength(24);
  await page.getByRole('button', { name: 'Skip for now' }).click();
  await finishCreate(page);
  expect(await page.evaluate(() => 'satoriGoPort' in window)).toBe(false);
  expect(errors).toEqual([]);
});
