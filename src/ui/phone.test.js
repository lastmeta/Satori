// The Satori phone app's Satori tab is this site in the app's web view (src/ui/phone.js): where a browser's sentence is
// untrue there, what is true is said; in a browser the words stay as they are.
import { describe, expect, test, vi } from 'vitest';
import { state } from './state.js';
import { removeWalletText, storageText } from './format.js';
import { runsText } from './settings.js';
import { cameraText } from './scan.js';
import { startReminder } from '../pwa/push.js';

vi.mock('../wallets.js', () => ({ appGet: async () => null, appPut: async () => {} }));
vi.mock('./view.js', async () => ({ state: (await import('./state.js')).state }));

// each sentence: what says it, in a browser, in the app
const SENTENCES = {
  "Settings' storage line": [() => storageText({ persisted: false, usage: 512_000, quota: 1_200_000_000 }),
    'Storage: the browser may clear it; install Satori or back up your words · 0.5 MB of 1.2 GB used',
    'Storage: the phone may clear it; your alias and Nostr keys come back with your wallet · 0.5 MB of 1.2 GB used'],
  "Settings' how Satori runs": [() => runsText(),
    "Satori works while it's open. Leave it open, or install it, and it predicts on its own.",
    "Satori works while it's open. Leave it open and it predicts on its own."],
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
const as = (connected, keysFrom) => Object.assign(state, { connected, keysFrom });

describe.each(Object.entries(SENTENCES))('%s', (_, [say, browser, app]) => {
  test('in the phone app (a connected wallet whose keys came from it)', async () => {
    as(CONNECTED, 'wallet');
    expect(await say()).toBe(app);
  });

  test('in a browser: before any keys, a wallet in the app, a connected wallet with keys of its own', async () => {
    for (const [connected, keysFrom] of [[null, ''], [null, 'wallet'], [CONNECTED, 'random']]) {
      as(connected, keysFrom);
      expect(await say()).toBe(browser);
    }
  });
});
