// Several wallets in one app (docs/design/wallets.md#several-wallets), in Chrome with the stub central: one active at a
// time, a database each. Add opens Setup on an empty database; a wallet already in the app is refused at setup, with a
// way back; Switch reloads with the other wallet; Remove (asked first) deletes a wallet that is not in use, its file too.
// A forgotten passphrase is set anew by the wallet's own words, as a person who has lost it finds her way (docs/design/keys.md#a-forgotten-passphrase).
// A wallet imported from words lists its sub-wallets and switches to one (docs/design/wallets.md#sub-wallets).
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { HDKey } from '@scure/bip32';
import { mnemonicToSeedSync } from '@scure/bip39';
import { bytesToHex } from '@noble/hashes/utils';
import { loaded, openApp, LOAD_TIMEOUT } from './load.js';
import { dropDeviceKey, opfsDigest, refuseMove } from './opfs.js';
import { stubCentral } from './stub.js';
import { fakeSatori, E18 } from '../test/fake-satori.js';
import { evmAddress } from '../src/keys/keys.js';
import { evrmoreAddress } from '../src/keys/hd.js';

const fx = JSON.parse(readFileSync(new URL('../test/fixtures/alias-parity.json', import.meta.url)));
const [A, B] = fx.vectors;
const PASS = 'a long test passphrase';
const SHOTS = process.env.SHOTS ? 'docs/screenshots' : null;

const status = (page) => page.evaluate(() => window.satori.status());
const wallets = (page) => page.evaluate(() => window.satori.wallets());
/** `fn` makes the page reload (the switch, Add): wait for the new page to start. → its screen */
async function reloading(page, fn) {
  const next = page.waitForEvent('load', { timeout: LOAD_TIMEOUT });
  await fn();
  await next;
  return loaded(page);
}
const opfsFiles = (page) => page.evaluate(async () => {
  const names = [];
  for await (const [name] of (await navigator.storage.getDirectory()).entries()) names.push(name);
  return names.filter((n) => n.endsWith('.duckdb')).sort();
});
/** A finger on the Wallets list (synthetic touches): row `from` pressed, held `hold` ms, moved past row `to`'s middle, let go. */
const touchDrag = (page, from, to, hold) => page.evaluate(async ([from, to, hold]) => {
  const rows = [...document.querySelectorAll('[data-test=wallet-row]')];
  const a = rows[from].getBoundingClientRect();
  const b = rows[to].getBoundingClientRect();
  const x = a.left + a.width / 2;
  const [y0, y1] = [a.top + a.height / 2, b.top + b.height * (to > from ? 0.75 : 0.25)];
  const target = document.elementFromPoint(x, y0);
  const fire = (type, y) => {
    const t = new Touch({ identifier: 1, target, clientX: x, clientY: y });
    target.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: type === 'touchend' ? [] : [t], changedTouches: [t] }));
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  fire('touchstart', y0);
  await wait(hold);
  for (let i = 1; i <= 8; i++) { fire('touchmove', y0 + ((y1 - y0) * i) / 8); await wait(16); }
  fire('touchend', y1);
}, [from, to, hold]);
const setupWith = (page, words) => page.evaluate(([p, w]) => window.satori.setup({ passphrase: p, walletWords: w }), [PASS, words]);

test('two wallets: Add, a wallet already in the app refused with a way back, Switch, Remove; each its own database', async ({ context, page }) => {
  test.setTimeout(240_000);
  const stub = await stubCentral(context);
  expect(await openApp(page)).toBe('setup');
  expect((await setupWith(page, A.words)).wallet).toBe(A.ethAddress);
  expect(await wallets(page)).toEqual({ active: 1, wallets: [{ id: 1, address: A.ethAddress, name: null, nameAuto: false, active: true }] }); // no list yet: one wallet

  // Add a wallet (the Wallet tab): Setup on an empty database, the first wallet offered as the way back
  await page.evaluate(() => { location.hash = '#wallet'; });
  await expect(page.locator('[data-test=wallet-row]')).toHaveCount(1);
  expect(await reloading(page, () => page.locator('[data-test=add-wallet]').click())).toBe('setup');
  await expect(page.locator('[data-test=wallet-back]')).toHaveText(`${A.ethAddress.slice(0, 6)}…${A.ethAddress.slice(-4)}`);
  const second = await setupWith(page, B.words);
  expect([second.screen, second.wallet]).toEqual(['home', B.ethAddress]);
  const aliasB = second.alias;
  expect(await wallets(page)).toEqual({ active: 2, wallets: [{ id: 1, address: A.ethAddress, name: null, nameAuto: false, active: false }, { id: 2, address: B.ethAddress, name: null, nameAuto: false, active: true }] });
  expect(await opfsFiles(page)).toEqual(['satori-2.duckdb', 'satori-mvp.duckdb']);
  await expect.poll(() => stub.registered.length).toBe(2); // each wallet registers its own alias
  expect(stub.registered[1]['alias-pubkey']).not.toBe(stub.registered[0]['alias-pubkey']);

  // A wallet already in the app: refused at setup; the way back opens it again
  expect(await reloading(page, () => page.evaluate(() => window.satori.addWallet()))).toBe('setup');
  await expect(setupWith(page, A.words)).rejects.toThrow('This wallet is already in this app');
  expect((await status(page)).screen).toBe('setup');
  await expect(page.locator('[data-test=wallet-back]')).toHaveCount(2);
  expect(await reloading(page, () => page.locator('[data-test=wallet-back]').first().click())).toBe('home');
  expect((await status(page)).wallet).toBe(A.ethAddress);
  expect((await wallets(page)).wallets.map((w) => [w.id, w.address, w.active])).toEqual([[1, A.ethAddress, true], [2, B.ethAddress, false], [3, null, false]]);

  // Switch (the Wallet tab) to the second: its own keys and data again
  await page.evaluate(() => { location.hash = '#wallet'; });
  const rows = page.locator('[data-test=wallet-row]');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0).locator('[data-test=wallet-in-use]')).toBeVisible();
  await expect(rows.nth(2)).toContainText('Not set up yet');
  if (SHOTS) {
    const size = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('[data-test=wallets]').screenshot({ path: `${SHOTS}/wallets-phone.png` });
    await page.setViewportSize(size);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('[data-test=wallets]').screenshot({ path: test.info().outputPath('wallets-card.png') });

  // Reorder: a row dragged up or down, the order kept for the next visit
  const order = async () => (await wallets(page)).wallets.map((w) => w.id);
  await expect(page.locator('[data-test=wallet-order-hint]')).toBeVisible();
  const [top, third] = [await rows.nth(0).boundingBox(), await rows.nth(2).boundingBox()];
  await page.mouse.move(third.x + third.width / 2, third.y + third.height / 2);
  await page.mouse.down();
  await page.mouse.move(third.x + third.width / 2, (top.y + third.y) / 2 + 10, { steps: 4 });
  await page.locator('[data-test=wallets]').screenshot({ path: test.info().outputPath('wallets-dragging.png') });
  await page.mouse.move(third.x + third.width / 2, top.y + 4, { steps: 4 });
  await page.mouse.up();
  await expect.poll(order).toEqual([3, 1, 2]);
  await expect(rows.nth(0)).toContainText('Not set up yet');
  expect((await status(page)).wallet).toBe(A.ethAddress); // the drop pressed nothing: no switch
  await touchDrag(page, 0, 1, 0); // a swipe: the page's scroll, no reorder
  await page.waitForTimeout(500);
  expect(await order()).toEqual([3, 1, 2]);
  await touchDrag(page, 0, 1, 450); // pressed and held, then dragged
  await expect.poll(order).toEqual([1, 3, 2]);
  await page.reload();
  expect(await loaded(page)).toBe('home');
  await page.evaluate(() => { location.hash = '#wallet'; });
  await expect(rows.nth(1)).toContainText('Not set up yet');
  expect(await order()).toEqual([1, 3, 2]);
  await expect(page.evaluate(() => window.satori.orderWallets([1, 2]))).rejects.toThrow("each of this app's wallets once");
  expect((await page.evaluate(() => window.satori.orderWallets([1, 2, 3]))).wallets.map((w) => w.id)).toEqual([1, 2, 3]);
  await expect(rows.nth(2)).toContainText('Not set up yet');

  expect(await reloading(page, () => rows.nth(1).locator('[data-test=wallet-switch]').click())).toBe('home');
  const b = await status(page);
  expect([b.wallet, b.alias, b.unlocked]).toEqual([B.ethAddress, aliasB, false]);

  // Remove: asked first; Cancel keeps it; the one in use can't be
  await page.evaluate(() => { location.hash = '#wallet'; });
  await rows.nth(0).locator('[data-test=wallet-remove]').click();
  await expect(page.locator('[data-test=wallet-remove-confirm]')).toContainText('never deleted');
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator('[data-test=wallet-remove-confirm]')).toBeHidden();
  await expect(page.evaluate(() => window.satori.removeWallet(2))).rejects.toThrow(/switch to another first/);
  // that wallet's own passphrase is asked, checked against its file: wrong, nothing removed
  await expect(page.evaluate(() => window.satori.removeWallet(1))).rejects.toThrow("The wallet's passphrase is needed");
  await rows.nth(0).locator('[data-test=wallet-remove]').click();
  // the question is reading that wallet's file: a removal right behind it waits its turn, never the browser's "open already"
  await expect(page.evaluate(() => window.satori.removeWallet(1))).rejects.toThrow("The wallet's passphrase is needed");
  const pass = page.locator('[data-test=wallet-remove-pass]');
  await expect(pass).toBeVisible({ timeout: 30_000 }); // that wallet's file opened to read its keys: seconds on a busy box
  await expect(page.locator('[data-test=wallet-remove-confirm]')).toContainText("Enter that wallet's passphrase to remove it.");
  await pass.fill('not its passphrase');
  await page.locator('[data-test=wallet-remove-yes]').click();
  await expect(page.locator('[data-test=wallets-error]')).toHaveText('Wrong passphrase', { timeout: 30_000 });
  await expect(rows).toHaveCount(3);
  await pass.fill(PASS);
  await page.locator('[data-test=wallet-remove-yes]').click();
  await expect(rows).toHaveCount(2, { timeout: 30_000 });
  expect(await page.evaluate(() => window.satori.removeWallet(3))).toEqual({ active: 2, wallets: [{ id: 2, address: B.ethAddress, name: null, nameAuto: false, active: true }] });
  // the first wallet's file set aside, never deleted (its keys may be ones its words can't bring back); the unfinished one had none
  expect(await opfsFiles(page)).toEqual(['satori-2.duckdb']);
  const all = await page.evaluate(async () => { const n = []; for await (const [k] of (await navigator.storage.getDirectory()).entries()) n.push(k); return n; });
  expect(all.filter((n) => /^satori-mvp\.duckdb\.removed-/.test(n))).toHaveLength(1);

  // a reload keeps the second wallet
  await page.reload();
  expect(await loaded(page)).toBe('home');
  expect((await status(page)).wallet).toBe(B.ethAddress);
});

test('renaming refused: a wallet removed on the screen keeps its file whole under the set-aside name, and its number starts empty', async ({ context, page }) => {
  test.setTimeout(240_000);
  await refuseMove(context);
  await stubCentral(context);
  expect(await openApp(page)).toBe('setup');
  await setupWith(page, A.words);
  expect(await reloading(page, () => page.evaluate(() => window.satori.addWallet()))).toBe('setup');
  await setupWith(page, B.words);
  expect(await reloading(page, () => page.evaluate(() => window.satori.switchWallet(1)))).toBe('home');
  const files = () => page.evaluate(async () => {
    const names = [];
    for await (const [name] of (await navigator.storage.getDirectory()).entries()) names.push(name);
    return names.sort();
  });
  const before = await files();
  const second = await opfsDigest(page, 'satori-2.duckdb');
  // no room for the copy: the Remove line says so with the cause, and the wallet and its files are as they were
  await page.evaluate(() => {
    const open = FileSystemFileHandle.prototype.createWritable;
    FileSystemFileHandle.prototype.createWritable = function (...args) {
      return this.name.includes('.removed-') ? Promise.reject(new DOMException('no room left', 'QuotaExceededError')) : open.apply(this, args);
    };
    window.roomAgain = () => { FileSystemFileHandle.prototype.createWritable = open; };
  });
  await page.evaluate(() => { location.hash = '#wallet'; });
  const rows = page.locator('[data-test=wallet-row]');
  await rows.nth(1).locator('[data-test=wallet-remove]').click();
  const pass = page.locator('[data-test=wallet-remove-pass]');
  await expect(pass).toBeVisible({ timeout: 30_000 });
  await pass.fill(PASS);
  await page.locator('[data-test=wallet-remove-yes]').click();
  await expect(page.locator('[data-test=wallets-error]')).toContainText('no room left', { timeout: 60_000 });
  await expect(rows).toHaveCount(2);
  expect(await files()).toEqual(before);
  expect(await opfsDigest(page, 'satori-2.duckdb')).toBe(second);

  await page.evaluate(() => window.roomAgain());
  await pass.fill(PASS);
  await page.locator('[data-test=wallet-remove-yes]').click();
  await expect(rows).toHaveCount(1, { timeout: 60_000 });
  const after = await files();
  expect(after.filter((n) => n === 'satori-2.duckdb' || n === 'satori-2.duckdb.wal' || n.endsWith('.crswap'))).toEqual([]);
  const aside = after.filter((n) => n.startsWith('satori-2.duckdb.removed-'));
  expect(aside).toHaveLength(1);
  expect(await opfsDigest(page, aside[0])).toBe(second);

  // its number again: an empty database, not the removed wallet's
  expect(await reloading(page, () => page.evaluate(() => window.satori.addWallet()))).toBe('setup');
  expect((await wallets(page)).active).toBe(2);
  expect((await setupWith(page, B.words)).wallet).toBe(B.ethAddress);
});

test("sub-wallets: 12 words list their keys, derive 20 more and switch to one, still one wallet; Create's has none", async ({ context, page }) => {
  test.setTimeout(240_000);
  await stubCentral(context);
  const WORDS = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'; // BIP-39's test words
  const pub = (path) => bytesToHex(HDKey.fromMasterSeed(mnemonicToSeedSync(WORDS)).derive(path).publicKey);
  expect(await openApp(page)).toBe('setup');
  const made = (await page.evaluate((p) => window.satori.setup({ passphrase: p }), PASS)).wallet; // Create: a new wallet
  await page.evaluate(() => { location.hash = '#wallet'; });
  await expect(page.locator('[data-test=wallets]')).toBeVisible();
  await expect(page.locator('[data-test=sub-wallets]')).toBeHidden();

  // Import's 12 words, on the Setup screen, as a second wallet
  expect(await reloading(page, () => page.locator('[data-test=add-wallet]').click())).toBe('setup');
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await page.locator('[data-test=import-wallet]').fill(WORDS);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Passphrase', { exact: true }).filter({ visible: true }).fill(PASS);
  await page.getByLabel('Repeat passphrase').fill(PASS);
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(page.locator('body')).toHaveAttribute('data-screen', 'home', { timeout: LOAD_TIMEOUT });
  expect((await status(page)).wallet).toBe(evmAddress(pub("m/44'/60'/0'/0/0")));
  await page.evaluate(() => { location.hash = '#wallet'; });
  const card = page.locator('[data-test=sub-wallets]');
  const rows = card.locator('[data-test=sub-wallet-row]');
  await expect(rows).toHaveCount(21);
  const shows = async (n, label, path, use) => {
    const r = rows.nth(n);
    await expect(r.locator('[data-test=sub-wallet-label]')).toHaveText(label);
    await expect(r.locator('[data-test=sub-wallet-path]')).toHaveText(path);
    await expect(r.locator(`[data-test=sub-wallet-${use}]`)).toHaveCount(1);
  };
  await shows(0, 'The key Import made', "m/44'/60'/0'/0/0", 'in-use');
  await shows(1, 'Receive 0', "m/44'/175'/0'/0/0", 'switch');
  await shows(2, 'Change 0', "m/44'/175'/0'/1/0", 'switch');
  await shows(3, 'Receive 1', "m/44'/175'/0'/0/1", 'switch');
  const change0 = pub("m/44'/175'/0'/1/0");
  await expect(rows.nth(2).locator('[data-test=sub-wallet-evrmore]')).toHaveAttribute('title', evrmoreAddress(change0));
  await expect(rows.nth(2).locator('[data-test=sub-wallet-address]')).toHaveAttribute('title', evmAddress(change0));
  await page.setViewportSize({ width: 390, height: 844 });
  await card.screenshot({ path: test.info().outputPath('sub-wallets-card.png') });

  await card.locator('[data-test=sub-wallet-more]').click(); // Derive 20 more
  await expect(rows).toHaveCount(41);
  await shows(40, 'Change 19', "m/44'/175'/0'/1/19", 'switch');

  // Switch to Change 0: asked first, with the passphrase; a wrong one refused
  await rows.nth(2).locator('[data-test=sub-wallet-switch]').click();
  const confirm = card.locator('[data-test=sub-wallet-confirm]');
  await expect(confirm).toContainText(`Switch to Change 0, ${evmAddress(change0).slice(0, 6)}`);
  await confirm.screenshot({ path: test.info().outputPath('sub-wallets-confirm.png') });
  await card.locator('[data-test=sub-wallet-pass]').fill('not the passphrase');
  await card.locator('[data-test=sub-wallet-yes]').click();
  await expect(card.locator('[data-test=sub-wallets-error]')).toHaveText('Wrong passphrase', { timeout: 30_000 });
  await card.locator('[data-test=sub-wallet-pass]').fill(PASS);
  expect(await reloading(page, () => card.locator('[data-test=sub-wallet-yes]').click())).toBe('home');
  expect((await status(page)).wallet).toBe(evmAddress(change0));
  await page.evaluate(() => { location.hash = '#wallet'; });
  await expect(rows).toHaveCount(41);
  await shows(2, 'Change 0', "m/44'/175'/0'/1/0", 'in-use');
  await shows(0, 'The key Import made', "m/44'/60'/0'/0/0", 'switch');
  // one wallet still, its address the key's now
  expect((await wallets(page)).wallets.map((w) => [w.id, w.address, w.active])).toEqual([[1, made, false], [2, evmAddress(change0), true]]);
  await expect(page.locator('[data-test=wallets] [data-test=wallet-row]')).toHaveCount(2);
});

const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const NEW = 'a new passphrase';
const ACTION = { timeout: 30_000 }; // a passphrase's rounds, twice: seconds on a busy box
/** The reset form filled as a person does, and sent. */
async function resetWith(page, words, pass = NEW, again = pass) {
  const f = page.locator('[data-test=reset-form]');
  await f.locator('textarea').fill(words);
  await f.locator('[name=pass1]').fill(pass);
  await f.locator('[name=pass2]').fill(again);
  await f.locator('[data-test=reset-yes]').click();
}

const MISREAD = A.words.replace(/\S+$/, 'became'); // "become" misread
const NAMED = 'Not a word a wallet uses: “became”. Check its spelling.';
const HERE = 'This wallet is already in this app: switch to it. If its passphrase is forgotten, its words or private key set a new one there. Words typed there are kept, so the app looks under their other addresses too.';
/** A shot at phone width in each theme. */
async function shots(page, name) {
  for (const theme of ['light', 'dark']) {
    await page.evaluate((t) => window.satori.setTheme(t), theme);
    await page.screenshot({ path: test.info().outputPath(`${name}-${theme}.png`) });
  }
}
/** Everything this origin keeps outside its database files: both storages, the history's state, the app's IndexedDB. */
const keptText = (page) => page.evaluate(async () => {
  const idb = await new Promise((done) => { const r = indexedDB.open('satori'); r.onsuccess = () => done(r.result); });
  const values = await new Promise((done) => { const r = idb.transaction('app').objectStore('app').getAll(); r.onsuccess = () => done(r.result); });
  idb.close();
  return JSON.stringify([{ ...localStorage }, { ...sessionStorage }, history.state, values]);
});

test('a forgotten passphrase, on a phone: her words at Import are answered at Continue and carried into the form that sets a new one, and a stake goes through with it', async ({ context, page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 411, height: 850 });
  const { s, rpc } = fakeSatori({ round: 20741, hour: 9 });
  await stubCentral(context, { rpc });
  const heard = []; // the console and every address the page had
  page.on('console', (m) => heard.push(m.text()));
  page.on('framenavigated', (f) => heard.push(decodeURIComponent(f.url())));
  expect(await openApp(page)).toBe('setup');
  const { alias } = await setupWith(page, A.words);
  await page.locator('[data-test=app-wallet]').click(); // the header's address: the Wallet tab
  expect(await reloading(page, () => page.locator('[data-test=add-wallet]').click())).toBe('setup');

  await page.getByRole('button', { name: 'Import', exact: true }).click();
  const enter = async (text) => {
    await page.locator('[data-test=import-wallet]').fill(text);
    await page.getByRole('button', { name: 'Continue' }).click();
  };
  const alert = page.locator('.setup [role=alert]').filter({ visible: true });
  const noReset = page.locator('[data-test=no-reset]');
  // a wallet already here: answered at Continue, no passphrase asked
  await enter(A.words);
  await expect(alert).toHaveText(HERE, { timeout: LOAD_TIMEOUT }); // that wallet's file is read for its kind first
  await expect(noReset).toBeHidden();
  await expect.soft(page.getByRole('button', { name: 'Continue' })).not.toHaveClass(/primary/); // the switch is the way on
  await shots(page, 'at-continue');
  // one word misread is named
  await enter(MISREAD);
  await expect(alert).toHaveText(NAMED);
  await expect(page.locator('[data-test=already-reset]').filter({ visible: true })).toHaveCount(0);
  await shots(page, 'named-word');
  // another wallet's words go on: Choose a passphrase says there is no reset, and has a way back
  await enter(B.words);
  await expect(noReset).toHaveText("Nobody can reset it for you: forget it, and the wallet's words or private key are the way back. Settings › Backup shows them.");
  await page.locator('[data-test=pass-back]').click();

  // one tap: that wallet opens in this page, on the form, holding what she typed
  await enter(A.words);
  // the list of wallets would not write: said, and Setup goes on working (the next tap does it)
  await page.evaluate(() => {
    window.idbPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = () => { throw new Error('the list would not write'); };
  });
  await page.locator('[data-test=already-reset]').filter({ visible: true }).click();
  await expect(alert).toHaveText('the list would not write');
  await page.evaluate(() => { IDBObjectStore.prototype.put = window.idbPut; });
  await page.locator('[data-test=already-reset]').filter({ visible: true }).click();
  const panel = page.locator('[data-test=reset-panel]');
  const field = page.locator('[data-test=reset-form] textarea');
  const form = page.locator('[data-test=reset-form]');
  await expect(panel).toHaveAttribute('data-open', 'true', { timeout: LOAD_TIMEOUT });
  await expect(field).toHaveValue(A.words);
  await expect(form.locator('[name=pass1]')).toBeFocused();
  await expect(panel).toBeInViewport();
  await expect(panel).toContainText(short(A.ethAddress));
  expect((await status(page)).wallet).toBe(A.ethAddress);
  await page.waitForTimeout(400); // eased open
  await shots(page, 'form-holding');
  // held in the page's memory alone: not stored, not in an address, not in the console
  const words = A.words.split(' ');
  for (const where of [await keptText(page), decodeURIComponent(page.url()), ...heard]) {
    expect(where).not.toContain(words.slice(0, 3).join(' '));
    expect(where).not.toContain(words.slice(-3).join(' '));
  }

  // two passphrases that differ: said there, her words still in the form; then set, typed once
  const error = page.locator('[data-test=reset-error]');
  await form.locator('[name=pass1]').fill(NEW);
  await form.locator('[name=pass2]').fill('another one');
  await form.locator('[data-test=reset-yes]').click();
  await expect(error).toHaveText('The passphrases differ.');
  await expect(field).toHaveValue(A.words);
  await form.locator('[name=pass2]').fill(NEW);
  await form.locator('[data-test=reset-yes]').click();
  await expect(page.locator('[data-test=reset-done]')).toHaveText('New passphrase set. The wallet is unlocked.', ACTION);
  await expect(panel).toHaveAttribute('data-open', 'false');
  await expect(field).toHaveValue(''); // done: gone
  // the entry, the alias and the data are the same; the unfinished entry stays
  expect(await status(page)).toMatchObject({ wallet: A.ethAddress, alias, unlocked: true });
  expect((await wallets(page)).wallets.map((w) => [w.id, w.address, w.active])).toEqual([[1, A.ethAddress, true], [2, null, false]]);

  // the form left for another tab: what was typed goes
  const openForm = async () => {
    await page.evaluate(() => { location.hash = '#wallet'; });
    await page.locator('[data-test=forgot-passphrase]').click();
    await expect(panel).toHaveAttribute('data-open', 'true');
    await expect(field).toBeFocused();
  };
  await openForm();
  await field.fill(A.words);
  await page.evaluate(() => { location.hash = '#home'; });
  await expect(panel).toHaveAttribute('data-open', 'false');
  await expect(field).toHaveValue('');
  // a field she goes to while the form eases open stays hers: what she types is not pulled back to the words
  await page.evaluate(async () => {
    document.querySelector('[data-test=forgot-passphrase]').click();
    await new Promise(requestAnimationFrame);
    document.querySelector('[data-test=reset-form] [name=pass2]').focus(); // at once
    await new Promise((done) => setTimeout(done, 600)); // past the easing
  });
  await page.keyboard.insertText(NEW);
  await expect(form.locator('[name=pass2]')).toHaveValue(NEW);
  await expect(field).toHaveValue('');
  await panel.getByRole('button', { name: 'Cancel' }).click();
  await expect(panel).toHaveAttribute('data-open', 'false');
  // on the form too: a word misread is named, and another wallet's words are refused
  await openForm();
  await resetWith(page, MISREAD);
  await expect(error).toHaveText(NAMED, ACTION);
  await resetWith(page, B.words);
  await expect(error).toHaveText(`That is not this wallet's: only the words or private key of ${short(A.ethAddress)} set its passphrase.`, ACTION);
  await page.screenshot({ path: test.info().outputPath('reset-refused.png') });
  await panel.getByRole('button', { name: 'Cancel' }).click();

  // a wallet action's own prompt: the old passphrase refused, with the way back; the new one goes through
  rpc.eth[A.ethAddress.toLowerCase()] = E18;
  s.balance[A.ethAddress.toLowerCase()] = 100n * E18;
  rpc.eth[alias.toLowerCase()] = E18;
  await page.evaluate(() => window.satori.lock());
  await page.evaluate(() => { location.hash = '#wallet'; });
  await page.locator('[data-test=wallet-tab]').getByRole('button', { name: 'Stake with this app' }).click();
  const prompt = page.locator('[data-unlock-for=wallet-stake]');
  await prompt.locator('input').fill(PASS);
  await prompt.getByRole('button', { name: 'Unlock' }).click();
  await expect(prompt.locator('[role=alert]')).toHaveText('Wrong passphrase', ACTION);
  await expect(prompt.locator('[data-test=forgot]')).toContainText("Forgot it? The wallet's words or private key set a new one.");
  await page.waitForTimeout(400);
  await page.screenshot({ path: test.info().outputPath('wrong-passphrase.png') });
  await prompt.locator('input').fill(NEW);
  await prompt.getByRole('button', { name: 'Unlock' }).click();
  await expect.poll(() => s.delegateOf[A.ethAddress.toLowerCase()], { timeout: 60_000 }).toBe(alias.toLowerCase());
});

test('a wallet already here whose database will not open: its failure said as a reload would say it, nothing of the wallet Setup was for', async ({ context, page }) => {
  test.setTimeout(240_000);
  await stubCentral(context);
  expect(await openApp(page)).toBe('setup');
  await setupWith(page, A.words);
  expect(await reloading(page, () => page.evaluate(() => window.satori.addWallet()))).toBe('setup');
  await setupWith(page, B.words);
  // Setup reached from the second wallet's "Import the wallet again" (this browser's key gone); the first's file damaged
  await dropDeviceKey(page);
  await page.reload();
  expect(await loaded(page)).toBe('fatal');
  await page.locator('[data-test=import-again]').click();
  const againNotice = page.locator('[data-test=import-again-notice]');
  await expect(againNotice).toContainText(B.ethAddress);
  await page.evaluate(async () => { // 64 bytes over the file's header, as e2e/wal.spec.js
    const h = await (await navigator.storage.getDirectory()).getFileHandle('satori-mvp.duckdb');
    const w = await h.createWritable({ keepExistingData: true });
    await w.seek(4096 + 8);
    await w.write(new Uint8Array(64).fill(0xab));
    await w.close();
  });

  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await page.locator('[data-test=import-wallet]').fill(A.words);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.locator('[data-test=already-reset]').filter({ visible: true }).click();
  await expect(page.locator('body')).toHaveAttribute('data-screen', 'damaged', { timeout: LOAD_TIMEOUT });
  await expect(page.locator('[data-test=damaged-error]')).toContainText('The database file could not be opened');
  await expect(page.locator('[data-test=import-wallet]')).toHaveValue(''); // what she typed is nowhere
  await page.getByRole('button', { name: 'Set aside and start again' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-screen', 'setup', { timeout: LOAD_TIMEOUT });
  await expect(page.locator('[data-test=set-aside-notice]')).toContainText('satori-mvp.duckdb.corrupt-');
  await expect(againNotice).toBeHidden(); // that was the second wallet's
  expect((await setupWith(page, A.words)).wallet).toBe(A.ethAddress);
});

test('every prompt that answers Wrong passphrase goes on with the way back; Settings › Help', async ({ context, page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 411, height: 850 });
  await stubCentral(context);
  const WORDS = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'; // 12: it has sub-wallets
  expect(await openApp(page)).toBe('setup');
  await setupWith(page, WORDS);
  const panel = page.locator('[data-test=reset-panel]');
  /** `at`'s own prompt given a wrong passphrase: the line, and its button opens the form. */
  const wrongAt = async (tab, at, send) => {
    await page.evaluate((t) => { location.hash = t; }, tab);
    const box = page.locator(at);
    await send(box);
    await expect(box.getByRole('alert')).toHaveText('Wrong passphrase', ACTION);
    await box.locator('[data-test=forgot] button').click();
    await expect(panel).toHaveAttribute('data-open', 'true');
    await expect(panel).toBeInViewport();
    await panel.getByRole('button', { name: 'Cancel' }).click();
    await expect(panel).toHaveAttribute('data-open', 'false');
  };
  await wrongAt('#settings', '#settings-keys', async (box) => {
    await box.locator('form.unlock input').fill('not it');
    await box.locator('[data-test=unlock]').click();
  });
  await wrongAt('#settings', '#settings-backup', async (box) => {
    await box.getByRole('button', { name: 'Wallet words' }).click();
    await box.locator('[data-test=backup-prompt] input').fill('not it');
    await box.getByRole('button', { name: 'Show', exact: true }).click();
  });
  await wrongAt('#wallet', '[data-test=sub-wallets]', async (box) => {
    await box.locator('[data-test=sub-wallet-switch]').first().click();
    await box.locator('[data-test=sub-wallet-pass]').fill('not it');
    await box.locator('[data-test=sub-wallet-yes]').click();
  });
  await wrongAt('#service', '[data-test=alias-offchain]', async (box) => {
    await box.locator('[data-test=alias-offchain-key]').fill(B.words);
    await box.locator('[data-test=alias-offchain-pass]').fill('not it');
    await box.locator('[data-test=alias-offchain-use]').click();
  });
  // an error that is no wrong passphrase has no such line
  await page.evaluate(() => { location.hash = '#service'; });
  await page.locator('[data-test=alias-offchain-key]').fill('no key');
  await page.locator('[data-test=alias-offchain-pass]').fill(PASS);
  await page.locator('[data-test=alias-offchain-use]').click();
  await expect(page.locator('[data-test=alias-offchain-error]')).toContainText('That is 2 words', ACTION);
  await expect(page.locator('[data-test=alias-offchain] [data-test=forgot]')).toBeHidden();

  // the Wallet tab offers it with nothing typed; the form has a word for someone with neither words nor key
  await page.evaluate(() => { location.hash = '#wallet'; });
  await page.locator('[data-test=forgot-passphrase]').click();
  await expect(panel).toBeInViewport();
  await expect(panel.locator('[data-test=reset-neither]')).toHaveText('Without its words or key nobody can open this wallet, Satori neither. “Add a wallet”, on the Wallet tab, starts a new one.');
  await page.waitForTimeout(400); // eased open
  await shots(page, 'neither');

  // Help
  const help = page.locator('[data-test=help]');
  await expect(help.locator('a')).toHaveAttribute('href', 'https://discord.gg/va6FK77R3F');
  await expect(help).toContainText('Nobody from Satori will ever ask for your words or your passphrase.');
  await expect(help.locator('[data-test=help-lost]')).toHaveText('Lost a phone with this app? Its wallet stays locked behind your passphrase, but whoever can open the app there can predict as you and change where your rewards go. If that phone had no lock, or the passphrase is a weak one, move your SATORI to a new wallet.');
  // Leaving Satori: folded until asked; open, three answers, on a phone's width and within its screen
  const leaving = help.locator('[data-test=leaving]');
  await expect(leaving).not.toHaveAttribute('open');
  await expect(leaving.locator('p').first()).toBeHidden();
  await leaving.locator('summary', { hasText: 'Leaving Satori' }).click();
  await expect(leaving.locator('p')).toHaveText([
    'Stop. In This device, press Daily reminder › Off, even if it already shows Off (that also drops a Game reminder). Then close every Satori tab and window. While one is open the app goes on reaching the Satori Service and its relays, whatever is paused.',
    "Off this device. Stop first. Save each wallet's words and private key (Backup › Wallet words), and any Earlier keys that hold funds. The 24 words work in Satori; other wallet apps take the private key instead. Then clear this site's data in your browser, and remove Satori's icon if you installed it. Without the words or key, what a wallet holds is gone.",
    'What stays. Staking never moved your SATORI out of your wallet. What is on Base or on Nostr relays is public, and this app cannot take it back. The Satori Service keeps your addresses, your Nostr public key, your predictions and rewards, and server logs with your IP address. Nothing in Satori erases them on request.',
  ]);
  await expect(leaving.locator('p').last()).toBeVisible();
  const box = await leaving.boundingBox();
  expect(box.height).toBeLessThanOrEqual(850);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(411);
  for (const theme of ['light', 'dark']) {
    await page.evaluate((t) => window.satori.setTheme(t), theme);
    await help.scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath(`help-${theme}.png`) });
  }
});
