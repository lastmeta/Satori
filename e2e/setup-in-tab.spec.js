// The site as the Satori phone app's Satori tab shows it: that tab is this site in the app's web view, told by the object
// the view gives the page (src/ui/phone.js; stood in for here, as e2e/secretshown.spec.js does), whatever the wallet.
// Every sentence that is untrue there says what is true: at Setup and after it, for a wallet made or imported there and
// for the phone's own with keys of its own; a browser's words are as they were. (The phone's connected wallet with the
// keys made from it: e2e/connect.spec.js.)
import { expect, test } from '@playwright/test';
import { fakeSatori } from '../test/fake-satori.js';
import { fakeWallet } from '../test/fake-wallet.js';
import { loaded, openApp, reloadApp, LOAD_TIMEOUT } from './load.js';
import { dropDeviceKey } from './opfs.js';
import { stubCentral } from './stub.js';

const PASS = 'correct horse battery';
const DB = 'satori-mvp.duckdb';
const WORDS_12 = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'; // it has sub-wallets
const OFF_APP = "Off this device. This page's data goes when you uninstall the Satori app or clear its storage, and";
// what only this page holds, for any of its wallets: said whichever is in use
const ONLY_HERE = "save the words and private key of each wallet made or imported in this tab (Backup › Wallet words), the alias and Nostr keys of a connected one where the phone's words do not bring them back, and any Earlier keys that hold funds";
// the same list in a browser, said there once another wallet is set up
const ONLY_BROWSER = "save the words and private key of each wallet made or imported in this browser (Backup › Wallet words), the alias and Nostr keys of a connected one, and any Earlier keys that hold funds";
const DAMAGED = (kept) => `It may be damaged. You can set it aside and start again: the file is kept in ${kept} under another name, never deleted. Your keys are in it too, so you then import your wallet again from its 24 words or private key, or import the Docker files, or connect it again: in the Satori phone app its alias and Nostr keys come back with it; otherwise put back the ones you saved (Settings › Restore keys). Reload first if you want to try again.`;
const NOTE = (kept, set) => `Nothing was deleted: your keys and data stay in ${kept}. Reload to try again. If it keeps failing, report this message at github.com/lastmeta/Satori/issues. Meanwhile your 24 words (or the Docker files) can set ${set}.`;

const WORDS = {
  browser: {
    holds: 'Your wallet holds your funds: here, encrypted with your passphrase, or in your own wallet app (MetaMask or another), connected. The app signs its own work with a key it keeps for itself.',
    runs: "Satori predicts when you open it. Once a day is enough: it needn't stay open.",
    looking: 'Looking for wallets in this browser…',
    only: 'Write them down in order and keep them safe. They are the only way to recover your wallet if this browser loses its data.',
    encrypts: 'It encrypts the wallet in this browser. At least 8 characters, in any language or script; a longer phrase is stronger.',
    noReset: "Nobody can reset it for you, and your words are not backed up yet: until you have them written down, this passphrase is your only way in. Settings › Backup shows them.",
    gone: 'The keys this browser could not open are kept.',
    aside: "in this site's storage",
    storage: 'Storage: the browser may clear it; install Satori or back up your words',
    reminder: "This browser can't wake Satori with a notification.",
    theme: "System follows this device's light or dark setting. Kept on this device only.",
    stop: 'Stop. In This device, press Daily reminder › Off, even if it already shows Off (that also drops a Game reminder). Then close every Satori tab and window. While one is open the app goes on reaching the Satori Service and its relays, whatever is paused.',
    off: "Off this device. Stop first. Save each wallet's words and private key (Backup › Wallet words), and any Earlier keys that hold funds. The 24 words work in Satori; other wallet apps take the private key instead. Then clear this site's data in your browser, and remove Satori's icon if you installed it. Without the words or key, what a wallet holds is gone.",
    skipped: 'Your wallet’s 24 words are not backed up yet. They are the only way to recover your wallet if this browser loses its data.',
    may: 'This browser may clear Satori’s storage, your keys with it. Back up your wallet’s 24 words.',
    camera: "The camera is blocked for this app: allow it in the browser's settings, or type the address.",
    reset: 'New passphrase set. The wallet is unlocked. Its sub-wallets are no longer listed: that key does not make the words it was imported from. Those stay in this browser, sealed with the old passphrase.',
    removal: 'Its file stays set aside in this browser, never deleted.',
    unopened: "The app did not start: This app's keys are sealed with this browser's own key, and it is gone.",
    note: NOTE('this browser’s storage for this site', 'the app up in another browser'),
    damaged: DAMAGED("this browser's storage for this site"),
    recovered: "Kept in this site's storage as ",
  },
  app: {
    holds: "Your wallet holds your funds: here, encrypted with your passphrase, or in this phone's wallet, connected. The app signs its own work with a key it keeps for itself.",
    runs: "Satori predicts when you open it. Once a day is enough: it needn't stay open.",
    looking: "Looking for this phone's wallet…",
    only: 'Write them down in order and keep them safe. They are the only way to recover your wallet if you uninstall the Satori app, clear its storage or lose this phone.',
    encrypts: 'It encrypts the wallet on this phone. At least 8 characters, in any language or script; a longer phrase is stronger.',
    noReset: "Nobody can reset it for you, and your words are not backed up yet: until you have them written down, this passphrase is your only way in. Menu › Settings › Backup, here in the Satori tab, shows them.",
    gone: 'The keys this app could not open are kept.',
    aside: "in this app's storage",
    storage: 'Storage: the phone may clear it; back up your words',
    reminder: "This app can't wake Satori with a notification.",
    theme: 'This tab starts light or dark as the Satori app is set: a choice here lasts until the tab loads again, as after switching wallets or closing the app.',
    stop: 'Stop. Close the Satori app itself. Leaving this tab does not stop it.',
    off: `${OFF_APP} this phone's wallet goes with it. First, in the app, save that wallet's words. Then here, ${ONLY_HERE}. The 24 words work in Satori; other wallet apps take the private key instead. Without the words or key, what a wallet holds is gone.`,
    skipped: 'Your wallet’s 24 words are not backed up yet. They are the only way to recover your wallet if you uninstall the Satori app, clear its storage or lose this phone.',
    may: 'The phone may clear Satori’s storage, your keys with it. Back up your wallet’s 24 words.',
    camera: "The camera is blocked for this app: allow it in your phone's settings, or type the address.",
    reset: 'New passphrase set. The wallet is unlocked. Its sub-wallets are no longer listed: that key does not make the words it was imported from. Those stay on this phone, sealed with the old passphrase.',
    removal: 'Its file stays set aside on this phone, never deleted.',
    unopened: "The app did not start: This app's keys are sealed with a key of its own on this phone, and it is gone.",
    note: NOTE('this app’s storage on this phone', 'Satori up in a browser, at app.satorinet.io'),
    damaged: DAMAGED("this app's storage on this phone"),
    recovered: "Kept in this app's storage as ",
  },
};
const WHERE = { browser: 'in a browser', app: "in the phone app's tab" };

async function start(context, page, where) {
  const { rpc } = fakeSatori();
  await stubCentral(context, { rpc });
  if (where === 'app') await context.addInitScript(() => { window.satoriGoPort = { postMessage() {}, onmessage: null }; });
  // as a phone's web view: storage not kept, and here the camera refused
  await context.addInitScript(() => {
    navigator.storage.persist = async () => false;
    navigator.storage.persisted = async () => false;
    navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('Permission denied', 'NotAllowedError'); };
  });
  expect(await openApp(page)).toBe('setup');
  return rpc;
}
const home = (page) => expect(page.locator('body')).toHaveAttribute('data-screen', 'home', { timeout: LOAD_TIMEOUT });
const go = (page, tab) => page.evaluate((t) => window.satori.go(t), tab);
/** The words of Home's Back up card. */
const backupCard = (page) => page.evaluate(async () => (await window.satori.health()).reasons.find((r) => r.id === 'backup')?.text ?? '');
/** Settings › Help's Leaving Satori opened: its "Off this device" is `off`. */
async function offSays(page, off) {
  await go(page, 'settings');
  const leaving = page.locator('[data-test=help] [data-test=leaving]');
  await leaving.locator('summary').click();
  await expect.soft(leaving.locator('p').nth(1)).toHaveText(off);
}
/** Settings: This device, Appearance's note, and Help's Leaving Satori opened. */
async function settingsSay(page, { storage, runs, reminder, theme, stop, off }) {
  await go(page, 'settings');
  const device = page.locator('#settings-device');
  await expect.soft(device.locator('[data-test=storage]')).toContainText(storage);
  await expect.soft(device.locator('[data-test=runs-while-open]')).toHaveText(runs);
  await expect.soft(device.locator('[data-test=reminder-text]')).toHaveText(reminder);
  await expect.soft(page.locator('#settings-appearance p')).toHaveText(theme);
  const leaving = page.locator('[data-test=help] [data-test=leaving]');
  await leaving.locator('summary').click();
  await expect.soft(leaving.locator('p').nth(0)).toHaveText(stop);
  await expect.soft(leaving.locator('p').nth(1)).toHaveText(off);
}

for (const where of ['app', 'browser']) {
  const says = WORDS[where];

  test(`Setup, Create and the passphrase step ${WHERE[where]}`, async ({ context, page }) => {
    await start(context, page, where);
    const setup = page.locator('section.setup');
    const line = (part) => setup.locator('p', { hasText: part });
    const press = (name) => page.getByRole('button', { name, exact: true }).filter({ visible: true }).click();

    await expect.soft(line('holds your funds')).toHaveText(says.holds);
    await expect.soft(setup.locator('[data-test=runs-while-open]')).toHaveText(says.runs);
    await press('Connect a wallet');
    await expect.soft(line('Looking for')).toHaveText(says.looking); // hidden once the wallets have answered
    await press('Back');
    await press('Create a wallet');
    await expect.soft(line('only way to recover')).toHaveText(says.only);
    await press('I wrote them down');
    await press('Skip for now');
    await expect.soft(line('It encrypts the wallet')).toHaveText(says.encrypts);
    await expect.soft(setup.locator('[data-test=no-reset]')).toHaveText(says.noReset);
  });

  test(`Setup's notices of keys it could not open and of a database set aside ${WHERE[where]}`, async ({ context, page }) => {
    await start(context, page, where);
    const { wallet } = await page.evaluate((p) => window.satori.setup({ passphrase: p }), PASS);
    await expect.soft.poll(() => backupCard(page), { timeout: 20_000 }).toBe(says.may); // never shown its words, storage not kept
    await expect.soft(page.locator('[data-test=notice] span')).toHaveAttribute('title', new RegExp(`^${says.recovered}`)); // shown after a recovery

    // the site's own key gone: "Import the wallet again" leads to Setup
    await dropDeviceKey(page);
    expect(await reloadApp(page)).toBe('fatal');
    await page.locator('[data-test=import-again]').click();
    await expect.soft(page.locator('[data-test=import-again-notice]')).toHaveText(`Import wallet ${wallet} again. ${says.gone}`);

    // 64 bytes over the database file's header, with the app gone (as e2e/wal.spec.js): set aside, and Setup again
    await page.goto('/e2e/store/');
    await page.evaluate(async (name) => {
      const h = await (await navigator.storage.getDirectory()).getFileHandle(name);
      const w = await h.createWritable({ keepExistingData: true });
      await w.seek(4096 + 8);
      await w.write(new Uint8Array(64).fill(0xab));
      await w.close();
    }, DB);
    expect(await openApp(page)).toBe('damaged');
    await expect.soft(page.locator('section:has([data-test=damaged-error]) p.muted')).toHaveText(says.damaged);
    await page.getByRole('button', { name: 'Set aside and start again' }).click();
    await expect(page.locator('body')).toHaveAttribute('data-screen', 'setup', { timeout: LOAD_TIMEOUT });
    await expect.soft(page.locator('[data-test=set-aside-notice]')).toHaveText(
      new RegExp(`^\\s*The old database was set aside as ${DB.replace('.', '\\.')}\\.corrupt-\\S+, ${says.aside}\\. Import your wallet again, or import its Docker files\\.\\s*$`));
  });

  for (const how of ['made', 'imported']) {
    test(`after Setup ${WHERE[where]}, a wallet ${how} there: Home, Settings, Wallet and its keys gone`, async ({ context, page }) => {
      await start(context, page, where);
      const press = (name) => page.getByRole('button', { name, exact: true }).filter({ visible: true }).click();
      if (how === 'made') {
        for (const name of ['Create a wallet', 'I wrote them down', 'Skip for now']) await press(name);
        await page.getByLabel('Passphrase', { exact: true }).filter({ visible: true }).fill(PASS);
        await page.getByLabel('Repeat passphrase').fill(PASS);
        await press('Create');
        await home(page);
        await expect.soft.poll(() => backupCard(page), { timeout: 20_000 }).toBe(says.skipped);
      } else {
        await page.evaluate(([p, w]) => window.satori.setup({ passphrase: p, walletWords: w }), [PASS, WORDS_12]);
        await home(page);
      }
      await settingsSay(page, says);

      await go(page, 'wallet');
      await page.locator('[data-test=send-scan]').click();
      await expect.soft(page.locator('[data-test=scan-note]')).toHaveText(says.camera);
      await page.locator('[data-test=scan-cancel]').click();

      // 12 words' wallet given a new passphrase by its private key: what is said of its sub-wallets
      if (how === 'imported') {
        const { privateKey } = await page.evaluate((p) => window.satori.backup('wallet', p), PASS);
        await page.locator('[data-test=forgot-passphrase]').click();
        const form = page.locator('[data-test=reset-form]');
        await form.locator('textarea').fill(privateKey);
        await form.locator('[name=pass1]').fill(`${PASS} 2`);
        await form.locator('[name=pass2]').fill(`${PASS} 2`);
        await form.locator('[data-test=reset-yes]').click();
        await expect.soft(page.locator('[data-test=reset-done]')).toHaveText(says.reset, { timeout: 30_000 });
      }

      // a second wallet, and Remove asked of the first
      const next = page.waitForEvent('load', { timeout: LOAD_TIMEOUT });
      await page.evaluate(() => window.satori.addWallet());
      await next;
      expect(await loaded(page)).toBe('setup');
      await page.evaluate((p) => window.satori.setup({ passphrase: p }), PASS);
      await home(page);
      await go(page, 'wallet');
      await page.locator('[data-test=wallet-row]').nth(0).locator('[data-test=wallet-remove]').click();
      await expect.soft(page.locator('[data-test=wallet-remove-confirm] p')).toContainText(says.removal, { timeout: 30_000 });

      // the site's own key gone: the screen that says so
      await dropDeviceKey(page);
      expect(await reloadApp(page)).toBe('fatal');
      await expect.soft(page.locator('[data-test=fatal]')).toHaveText(says.unopened);
      await expect.soft(page.locator('[data-test=fatal] + p')).toHaveText(says.note); // shown for a failure that is not the key's
      await expect.soft(page.locator('[data-test=key-gone]')).toHaveText(`The wallet's passphrase makes them again. Forgot it? Import the wallet again. ${says.gone}`);
    });
  }

  // the phone's wallet as an app that does not give its keys connects it: keys of its own, which do not come back with it
  test(`the phone's wallet connected with keys of its own ${WHERE[where]}`, async ({ context, page }) => {
    const rpc = await start(context, page, where);
    const app = fakeWallet({ key: `0x${'6b'.repeat(32)}`, transport: rpc.transport });
    await context.exposeFunction('__walletRequest', (args) => app.provider.request(args));
    await context.addInitScript(() => {
      const info = Object.freeze({ uuid: 'phone', name: "this phone's wallet", icon: 'data:,', rdns: 'io.satorinet.go' });
      const provider = { async request(args) { // the ask it does not know is refused as such, here: a rejection's code is lost on the way
        if (args.method === 'satori_derivedKeys') throw Object.assign(new Error('unsupported'), { code: 4200 });
        return window.__walletRequest(args);
      } };
      window.addEventListener('eip6963:requestProvider', () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider }) })));
    });
    expect(await reloadApp(page)).toBe('setup');
    await page.locator('[data-test=connect-wallet]').click();
    await page.getByRole('button', { name: "Connect this phone's wallet" }).click();
    await home(page);
    const own = where === 'browser' ? {
      off: "Off this device. Stop first. Your wallet stays in this phone's wallet. Your alias and Nostr keys are kept only here: if you want them again, or the alias holds ETH, save them first (Backup › Alias key, Nostr key, Earlier keys). Then clear this site's data in your browser, and remove Satori's icon if you installed it.",
    } : {
      storage: 'Storage: the phone may clear it; save your alias and Nostr keys',
      off: `${OFF_APP} your wallet goes with it: save its words in the app first. They do not bring back this alias and Nostr key: if you want them again, or the alias holds ETH, save them too (Backup › Alias key, Nostr key, Earlier keys).`,
    };
    await settingsSay(page, { ...says, ...own });

    // a wallet made here too: it goes with the app or the browser's data as well, and Leaving says so whichever is in use
    let next = page.waitForEvent('load', { timeout: LOAD_TIMEOUT });
    await page.evaluate(() => window.satori.addWallet());
    await next;
    expect(await loaded(page)).toBe('setup');
    await page.evaluate((p) => window.satori.setup({ passphrase: p }), PASS);
    await home(page);
    await offSays(page, where === 'app' ? says.off : `Off this device. Stop first. Switching to each wallet in turn, ${ONLY_BROWSER}. The 24 words work in Satori; other wallet apps take the private key instead. Then clear this site's data in your browser, and remove Satori's icon if you installed it. Without the words or key, what a wallet holds is gone.`);
    next = page.waitForEvent('load', { timeout: LOAD_TIMEOUT });
    await page.evaluate(() => window.satori.switchWallet(1));
    await next;
    await home(page);
    await offSays(page, where === 'app' ? `${own.off} Then, switching to each other wallet here, ${ONLY_HERE}.`
      : `Off this device. Stop first. Your wallet stays in this phone's wallet. Your alias and Nostr keys are kept only here: if you want them again, or the alias holds ETH, save them first (Backup › Alias key, Nostr key, Earlier keys). Also, switching to each other wallet here, ${ONLY_BROWSER}. Then clear this site's data in your browser, and remove Satori's icon if you installed it.`);
  });
}
