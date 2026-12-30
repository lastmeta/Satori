import { expect, test, vi } from 'vitest';
import { HDKey } from '@scure/bip32';
import { mnemonicToSeedSync } from '@scure/bip39';
import { bytesToHex } from '@noble/hashes/utils';
import { evmAddress, secretFromText, publicKey } from '../keys/keys.js';
import { sealWords } from '../keys/hd.js';
import { evrmoreLines, NONE, FAILED, NONE_CLOSED, FAILED_CLOSED } from '../ui/evrmore.js';
import { keysOf, evrmoreHeld, evrmoreSay, EVRMORE_LAST, LOOK } from './evrmore.js';

const WORDS = `${'abandon '.repeat(11)}about`;
const at = (path) => bytesToHex(HDKey.fromMasterSeed(mnemonicToSeedSync(WORDS)).derive(path).publicKey);
const E18 = 10n ** 18n;
const before = EVRMORE_LAST - 1;
const nothing = { owed: async (a) => a.map(() => 0n), send: async () => ({ found: [] }), now: before };
const words = async () => ({ wallet: { pubkey: publicKey(secretFromText(WORDS)) }, hd: await sealWords(WORDS, 'correct horse battery') });

test("keys: a words holder's, far past what Sub-wallets lists; else the wallet's one; none for a connected wallet", async () => {
  const keys = keysOf(await words());
  expect(keys).toHaveLength(1 + 2 * LOOK);
  expect(keys[0].pubkey).toBe(publicKey(secretFromText(WORDS)));
  expect(keys[1 + 2 * 40 + 1]).toMatchObject({ kind: 'change', index: 40, pubkey: at("m/44'/175'/0'/1/40"), inUse: false,
    address: evmAddress(at("m/44'/175'/0'/1/40")) });
  const pubkey = publicKey(secretFromText(WORDS));
  expect(keysOf({ wallet: { pubkey } })).toMatchObject([{ n: 0, kind: 'wallet', pubkey, inUse: true }]);
  expect(keysOf({ wallet: { kind: 'connected', address: '0x1' } })).toEqual([]);
});

test('held: every key sent, at most 256 a request; what the load has noted and what the airdrop holds, each with its key', async () => {
  const record = await words();
  const keys = keysOf({ ...record, hd: { ...record.hd, count: 130 } });
  const send = vi.fn(async (list) => ({ found: list.includes(keys[5].pubkey) ? [{ pubkey: keys[5].pubkey, address: 'E', satori: '2.5' }] : [] }));
  const owed = async (addresses) => addresses.map((a) => (a === keys[2].address ? 3n * E18 : 0n));
  const r = await evrmoreHeld({ keys, owed, send, now: before });
  expect(send.mock.calls.map(([l]) => l.length)).toEqual([256, 5]);
  expect(r).toMatchObject({ loaded: [{ n: 2, satori: '3' }], recorded: [{ n: 5, satori: '2.5' }], failed: false });
});

test('held: after Dec 31 the Satori Service is not asked; a call that fails is said, the other standing', async () => {
  const keys = keysOf({ wallet: { pubkey: publicKey(secretFromText(WORDS)) } });
  const send = vi.fn();
  expect(await evrmoreHeld({ keys, owed: async () => [E18], send, now: EVRMORE_LAST })).toMatchObject({ loaded: [{ satori: '1' }], recorded: [], failed: false });
  expect(send).not.toHaveBeenCalled();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(await evrmoreHeld({ ...nothing, keys, owed: async () => { throw new Error('rpc'); },
    send: async () => ({ found: [{ pubkey: keys[0].pubkey, satori: '4' }] }) })).toMatchObject({ loaded: [], recorded: [{ satori: '4' }], failed: true });
  vi.restoreAllMocks();
});

test('the card: the key and what to do; the key in use is Claimable\'s, not the card\'s; nothing to say, no card', () => {
  const key = { n: 8, kind: 'change', index: 3, evrmore: 'ESLzcaPXWNn4DvUe5ths7Tqq1f3yh3yuKf', satori: '12.5', inUse: false };
  const base = { loaded: [], recorded: [], failed: false, none: false };
  expect(evrmoreLines(null)).toEqual([]);
  expect(evrmoreLines(base)).toEqual([]);
  expect(evrmoreLines({ ...base, loaded: [{ ...key, inUse: true }] })).toEqual([]);
  expect(evrmoreLines({ ...base, loaded: [key] })).toEqual([{ show: 8,
    text: expect.stringMatching(/^12\.5 SATORI from Evrmore is on Change 3 \(ESLz.+\)\. To claim it, switch to that key in Wallet, under Sub-wallets\.$/) }]);
  expect(evrmoreLines({ ...base, recorded: [{ ...key, kind: 'receive', index: 0 }] })[0].text)
    .toMatch(/^Recorded: 12\.5 SATORI from Evrmore on Receive 0 \(ESLz.+\)\. Nothing else to do\. It can be claimed from January, with that key\.$/);
  expect(evrmoreLines({ ...base, none: true })).toEqual([{ text: NONE }]);
  expect(evrmoreLines({ ...base, failed: true })).toEqual([{ text: FAILED }]);
  expect(evrmoreLines({ ...base, none: true, closed: true })).toEqual([{ text: NONE_CLOSED }]);
  expect(evrmoreLines({ ...base, failed: true, closed: true })).toEqual([{ text: FAILED_CLOSED }]);
});

test("what a person is told turns at their own midnight ending Dec 31, and ends with January", () => {
  const midnight = new Date(2027, 0, 1).getTime();
  expect([midnight - 1, midnight, Date.UTC(2027, 1, 1) - 1, Date.UTC(2027, 1, 1)].map(evrmoreSay)).toEqual(['open', 'closed', 'closed', null]);
});
