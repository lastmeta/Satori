// The Satori phone app's Satori tab is this site in the app's web view (src/ui/phone.js): where a browser's sentence is
// untrue there, what is true is said, told by the object the view gives the page, whatever the wallet; in a browser the
// words stay as they are.
import { afterEach, describe, expect, test, vi } from 'vitest';
import { state } from './state.js';
import { removeWalletText, storageText } from './format.js';
import { runsText } from './settings.js';
import { cameraText } from './scan.js';
import { startReminder } from '../pwa/push.js';

vi.mock('../wallets.js', () => ({ appGet: async () => null, appPut: async () => {} }));
vi.mock('./view.js', async () => ({ state: (await import('./state.js')).state }));

// each sentence: what says it, in a browser, in the app
const SENTENCES = {
  "Settings' how Satori runs": [() => runsText(),
    "Satori predicts when you open it. Once a day is enough: it needn't stay open.",
    "Satori predicts when you open it. Once a day is enough: it needn't stay open."],
  'the camera refused': [() => cameraText({ name: 'NotAllowedError' }),
    "The camera is blocked for this app: allow it in the browser's settings, or type the address.",
    "The camera is blocked for this app: allow it in your phone's settings, or type the address."],
  'no daily reminder': [async () => { await startReminder(); return state.reminder.note; },
    "This browser can't wake Satori with a notification.",
    "This app can't wake Satori with a notification."],
  "a wallet's removal": [() => removeWalletText('0xabababababababababababababababababababab', 'passphrase'),
    'Remove 0xabab…abab? It leaves this list, and its 24 words are the way back: back them up first (switch to it, then Settings › Backup). Its file stays set aside in this browser, never deleted. Enter that wallet\'s passphrase to remove it.',
    'Remove 0xabab…abab? It leaves this list, and its 24 words are the way back: back them up first (switch to it, then Settings › Backup). Its file stays set aside on this phone, never deleted. Enter that wallet\'s passphrase to remove it.'],
};
const CONNECTED = { name: 'Satori GO', found: true, relay: false };
// each wallet in use: [connected, where its alias and Nostr key came from], and what its storage line keeps in the app
const WALLETS = {
  'no keys yet': [null, '', 'back up your words'],
  'a wallet made or imported here': [null, 'wallet', 'back up your words'],
  "the phone's wallet, connected": [CONNECTED, 'wallet', 'your alias and Nostr keys come back with your wallet'],
  'connected, keys of its own (Restore keys)': [CONNECTED, 'random', 'save your alias and Nostr keys'],
};
const inApp = () => vi.stubGlobal('window', { satoriGoPort: {} });
afterEach(() => vi.unstubAllGlobals());

describe.each(Object.entries(WALLETS))('%s', (_, [connected, keysFrom, keeps]) => {
  const use = () => Object.assign(state, { connected, keysFrom });

  test.each(Object.entries(SENTENCES))('%s: what is true in the phone app', async (_, [say, , app]) => {
    inApp();
    use();
    expect(await say()).toBe(app);
  });

  test.each(Object.entries(SENTENCES))("%s: a browser's words in a browser", async (_, [say, browser]) => {
    use();
    expect(await say()).toBe(browser);
  });

  test("Settings' storage line", () => {
    use();
    const line = () => storageText({ persisted: false, usage: 512_000, quota: 1_200_000_000 });
    expect(line()).toBe('Storage: the browser may clear it; install Satori or back up your words · 0.5 MB of 1.2 GB used');
    inApp();
    expect(line()).toBe(`Storage: the phone may clear it; ${keeps} · 0.5 MB of 1.2 GB used`);
  });
});

// The job (src/neuron/daily.js) predicts with the app closed: "predicts when you open it" is not the whole truth there.
// Switched off, it is again; unread yet (Setup), it is on, as from the start.
test("Settings' and Setup's how Satori runs, where the phone app runs the daily job", () => {
  vi.stubGlobal('window', { satoriGoPort: {}, satoriGoDaily: true });
  const RUNS = "Satori predicts on its own while it's open, and once a day with the app closed.";
  state.daily = null;
  expect(runsText()).toBe(RUNS);
  state.daily = { on: true };
  expect(runsText()).toBe(RUNS);
  state.daily = { on: false };
  expect(runsText()).toBe("Satori predicts when you open it. Once a day is enough: it needn't stay open.");
  state.daily = null;
});

// src/keys/atrest.js: its two failures are said as the page is loaded
test("the keys that will not open, or their key that could not be read: the phone app's words there", async () => {
  const load = async () => {
    vi.resetModules();
    const { KEY_GONE, KEY_UNREAD } = await import('../keys/atrest.js');
    return [KEY_GONE, KEY_UNREAD];
  };
  expect(await load()).toEqual(["This app's keys are sealed with this browser's own key, and it is gone.",
    "This browser's own key, which opens this app's keys, could not be read. Reload to try again."]);
  inApp();
  expect(await load()).toEqual(["This app's keys are sealed with a key of its own on this phone, and it is gone.",
    "The key on this phone that opens this app's keys could not be read. Reload to try again."]);
});
