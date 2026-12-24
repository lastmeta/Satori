// Setup as the Satori phone app's Satori tab shows it: that tab is this site in the app's web view, and before there
// are keys it is told by the object the view gives the page (src/ui/phone.js atSetup; stood in for here, as
// e2e/secretshown.spec.js does). Every sentence that is untrue there says what is true; a browser's words are as they were.
import { expect, test } from '@playwright/test';
import { openApp, reloadApp, LOAD_TIMEOUT } from './load.js';
import { dropDeviceKey } from './opfs.js';
import { stubCentral } from './stub.js';

const PASS = 'correct horse battery';
const DB = 'satori-mvp.duckdb';

const WORDS = {
  browser: {
    holds: 'Your wallet holds your funds: here, encrypted with your passphrase, or in your own wallet app (MetaMask or another), connected. The app signs its own work with a key it keeps for itself, so it runs on its own.',
    runs: "Satori works while it's open. Leave it open, or install it, and it predicts on its own.",
    looking: 'Looking for wallets in this browser…',
    only: 'Write them down in order and keep them safe. They are the only way to recover your wallet if this browser loses its data.',
    encrypts: 'It encrypts the wallet in this browser. At least 8 characters, in any language or script; a longer phrase is stronger.',
    noReset: "Nobody can reset it for you: forget it, and the wallet's words or private key are the way back. Settings › Backup shows them.",
    gone: 'The keys this browser could not open are kept.',
    aside: "in this site's storage",
  },
  app: {
    holds: "Your wallet holds your funds: here, encrypted with your passphrase, or in this phone's wallet, connected. The app signs its own work with a key it keeps for itself, so it runs on its own.",
    runs: "Satori works while it's open. Leave it open and it predicts on its own.",
    looking: "Looking for this phone's wallet…",
    only: 'Write them down in order and keep them safe. They are the only way to recover your wallet if you uninstall the Satori app, clear its storage or lose this phone.',
    encrypts: 'It encrypts the wallet on this phone. At least 8 characters, in any language or script; a longer phrase is stronger.',
    noReset: "Nobody can reset it for you: forget it, and the wallet's words or private key are the way back. Menu › Settings › Backup, here in the Satori tab, shows them.",
    gone: 'The keys this app could not open are kept.',
    aside: "in this app's storage",
  },
};
const WHERE = { browser: 'in a browser', app: "in the phone app's tab" };

async function start(context, page, where) {
  await stubCentral(context);
  if (where === 'app') await context.addInitScript(() => { window.satoriGoPort = { postMessage() {}, onmessage: null }; });
  expect(await openApp(page)).toBe('setup');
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
    await page.getByRole('button', { name: 'Set aside and start again' }).click();
    await expect(page.locator('body')).toHaveAttribute('data-screen', 'setup', { timeout: LOAD_TIMEOUT });
    await expect.soft(page.locator('[data-test=set-aside-notice]')).toHaveText(
      new RegExp(`^\\s*The old database was set aside as ${DB.replace('.', '\\.')}\\.corrupt-\\S+, ${says.aside}\\. Import your wallet again, or import its Docker files\\.\\s*$`));
  });
}
