// The Wallets card's question before a wallet leaves the list (docs/design/wallets.md#several-wallets): what it says
// is true of the wallet being removed, told by its stored record as main.js reads it (its alias and Nostr key sealed).
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { connectedRecord, newKeys, removalKind } from '../keys/index.js';
import { toRest } from '../keys/atrest.js';
import { removeWalletText } from './format.js';

const ADDRESS = '0xabababababababababababababababababababab';
const PAIR = { alias: '11'.repeat(32), nostr: '22'.repeat(32) };
const connected = (keys) => connectedRecord({ address: ADDRESS, rdns: 'io.satorinet.go', name: 'Satori GO', keys, signLink: async () => '0xsig' });
const FILE = 'Its file stays set aside in this browser, never deleted.';

// each kind: its stored record, its question, and whether it is asked in the phone app's tab (only that app makes one)
const KINDS = {
  'a wallet in the app, whose words are here': [() => newKeys({ wallet: new Uint8Array(32).fill(7) }, 'correct horse battery'),
    `Remove 0xabab…abab? It leaves this list, and its 24 words are the way back: back them up first (switch to it, then Settings › Backup). ${FILE} Enter that wallet's passphrase to remove it.`],
  'connected, its alias and Nostr key made from the wallet': [() => connected(PAIR),
    'Remove 0xabab…abab? It leaves this list, and connecting it again brings back its alias and Nostr keys. Its file stays set aside on this phone, never deleted.', true],
  'connected, keys of its own': [() => connected(null),
    `Remove 0xabab…abab? It leaves this list, and connecting it again does not bring back its alias and Nostr keys. To keep them, with any ETH on the alias, save them first (switch to it, then Settings › Backup); Settings › Restore keys puts them back. ${FILE}`],
  'never set up: no stored keys': [async () => null, 'Remove 0xabab…abab? It leaves this list: this app holds no keys for it.'],
};

let sealedWith;
beforeAll(async () => {
  sealedWith = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
});

afterEach(() => vi.unstubAllGlobals());

describe.each(Object.entries(KINDS))('%s', (_, [make, question, inApp]) => {
  test('the question', async () => {
    if (inApp) vi.stubGlobal('window', { satoriGoPort: {} }); // src/ui/phone.js
    const record = await make();
    const stored = record && await toRest(record, sealedWith);
    expect(removeWalletText(ADDRESS, removalKind(stored))).toBe(question);
  });
});

test('while the file is being read, nothing is said of a way back', () => {
  expect(removeWalletText(ADDRESS, '')).toBe(`Remove 0xabab…abab? It leaves this list. ${FILE}`);
});
