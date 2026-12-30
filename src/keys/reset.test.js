// A forgotten passphrase (docs/design/keys.md#a-forgotten-passphrase): the wallet's own words or private key seal the
// record's wallet anew, in place; anything else is refused and nothing changes.
import { beforeAll, describe, expect, test } from 'vitest';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import {
  newKeys, withNewPassphrase, withSubWallet, unlockWallet, withPassphrase, keyFromText, generateSecret, wordsOf, publicKey,
  evmAddress, connectedRecord, NO_PASSPHRASE,
} from './index.js';
import { secretAt } from './hd.js';

const OLD = 'the one she forgot';
const NEW = 'a new passphrase';
const TWELVE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'; // BIP-39's test words
const hexOf = (secret) => `0x${bytesToHex(secret)}`;
const recordOf = async (text) => { const { secret, words } = keyFromText(text); return newKeys({ wallet: secret, words }, OLD); };
/** The record but what a passphrase seals: what a reset may never change. */
const rest = ({ wallet: { pubkey }, hd, ...r }) => ({ ...r, pubkey, hd: hd && { words: hd.words, xpub: hd.xpub, first: hd.first, at: hd.at, count: hd.count } });
const opens = async (record, pass) => { const { wallet } = await unlockWallet(record, pass); const { privateKey } = wallet.backup(); wallet.lock(); return privateKey; };

describe('a new passphrase from the wallet\'s own words', () => {
  let secret; let made; let twelve; let sub;
  beforeAll(async () => {
    secret = generateSecret();
    // everything a record can hold: earlier keys, an alias for a job
    made = { ...await newKeys({ wallet: secret }, OLD), retired: [{ alias: bytesToHex(generateSecret()), nostr: bytesToHex(generateSecret()), at: 7 }],
      onchain: { alias: bytesToHex(generateSecret()), link: { message: 'm', signature: 's' } } };
    twelve = await recordOf(TWELVE);
    sub = await withSubWallet({ ...twelve, hd: { ...twelve.hd, count: 20 } }, 2, OLD); // at Change 0
  }, 60_000);

  test('its 24 words, or its private key: sealed with the new passphrase, the old one opens nothing, the rest as it was', async () => {
    for (const given of [` ${wordsOf(secret).toUpperCase()}. `, hexOf(secret)]) {
      const before = JSON.stringify(made);
      const { record, remade } = await withNewPassphrase(made, given, NEW);
      expect(remade).toBe(true);
      // the words, given, are kept from now (the test beneath); the private key keeps none
      const hd = given === hexOf(secret) ? undefined : { words: 24, xpub: expect.any(String), first: made.wallet.pubkey, at: null, count: 10 };
      expect(rest(record)).toEqual({ ...rest(made), hd });
      expect(await opens(record, NEW)).toBe(hexOf(secret));
      await expect(unlockWallet(record, OLD)).rejects.toThrow('Wrong passphrase');
      await expect(withPassphrase(record, NEW, (w) => w.evmAddress)).resolves.toBe(evmAddress(made.wallet.pubkey)); // Send's way in
      expect(JSON.stringify(made)).toBe(before);
    }
  }, 60_000);

  test("another wallet's words, a mistyped word, and the alias's own key: refused, naming this wallet", async () => {
    const short = evmAddress(made.wallet.pubkey);
    const refused = `That is not this wallet's: only the words or private key of ${short.slice(0, 6)}…${short.slice(-4)} set its passphrase.`;
    for (const given of [wordsOf(generateSecret()), TWELVE, hexOf(generateSecret()), `0x${made.alias}`]) {
      await expect(withNewPassphrase(made, given, NEW)).rejects.toThrow(refused);
    }
    await expect(withNewPassphrase(made, '', NEW)).rejects.toThrow('Not 12 or 24 words or a private key.');
    await expect(withNewPassphrase(made, 'abandon abandon', NEW)).rejects.toThrow('That is 2 words. It takes 12 or 24 words, or a private key.'); // the reader's own
    await expect(withNewPassphrase(made, wordsOf(secret).replace(/^\S+/, 'zzz'), NEW)).rejects.toThrow('Not a word a wallet uses: “zzz”. Check its spelling.'); // the reader's own
  }, 60_000);

  test("Setup's rule for the new passphrase: at least 8 characters", async () => {
    await expect(withNewPassphrase(made, wordsOf(secret), 'short')).rejects.toThrow('at least 8 characters');
  });

  test('a wallet imported from 12 words: they are kept again, sealed with the new passphrase', async () => {
    const { record, remade } = await withNewPassphrase(twelve, TWELVE, NEW);
    expect([remade, rest(record)]).toEqual([true, rest(twelve)]);
    expect(publicKey(await secretAt(record.hd, 2, NEW))).toBe(sub.wallet.pubkey); // its sub-wallets open with it
    await expect(secretAt(record.hd, 2, OLD)).rejects.toThrow('Wrong passphrase');
  }, 60_000);

  test('a wallet that kept no words (imported before they were kept), given its 12 words: kept from now, its sub-wallets open; its private key keeps none', async () => {
    const { hd: _, ...before } = twelve; // as an import made it before 2026-11-12
    const { record, remade } = await withNewPassphrase(before, TWELVE, NEW);
    expect([remade, rest(record)]).toEqual([true, rest(twelve)]);
    expect(publicKey(await secretAt(record.hd, 2, NEW))).toBe(sub.wallet.pubkey); // Change 0, from the kept words
    expect(await opens(record, NEW)).toBe(hexOf(keyFromText(TWELVE).secret));
    const byKey = await withNewPassphrase(before, hexOf(keyFromText(TWELVE).secret), NEW);
    expect([byKey.remade, byKey.record.hd]).toEqual([true, undefined]);
  }, 60_000);

  test('at a sub-wallet key: the words that made it, proved by the first key and the xpub; the wallet stays that key', async () => {
    const { record, remade } = await withNewPassphrase(sub, TWELVE, NEW);
    expect([remade, rest(record)]).toEqual([true, rest(sub)]);
    expect(publicKey(hexToBytes((await opens(record, NEW)).slice(2)))).toBe(sub.wallet.pubkey);
    expect(publicKey(await secretAt(record.hd, 0, NEW))).toBe(twelve.wallet.pubkey);
    await expect(withNewPassphrase(sub, hexOf(keyFromText(TWELVE).secret), NEW)).rejects.toThrow("That is not this wallet's"); // the first key alone can't make this one
  }, 60_000);

  test("a private key can't make 12 words again: remade false (the caller keeps the record whole), nothing left the old one opens", async () => {
    const { record, remade } = await withNewPassphrase(twelve, hexOf(keyFromText(TWELVE).secret), NEW);
    expect([remade, record.hd]).toEqual([false, undefined]);
    expect(rest(record)).toEqual({ ...rest(twelve), hd: undefined });
    expect(await opens(record, NEW)).toBe(hexOf(keyFromText(TWELVE).secret));
  }, 60_000);

  test("24 imported words are the private key's own bytes, so the key makes them again", async () => {
    const r = await recordOf(wordsOf(secret));
    const { record, remade } = await withNewPassphrase(r, hexOf(secret), NEW);
    expect([remade, rest(record)]).toEqual([true, rest(r)]);
    expect(bytesToHex(await secretAt(record.hd, 0, NEW))).toBe(bytesToHex(secret));
  }, 60_000);

  test('a connected wallet has no passphrase here: refused', async () => {
    const r = await connectedRecord({ address: evmAddress(publicKey(secret)), rdns: 'io.metamask', name: 'MetaMask', signLink: async () => '0x' });
    await expect(withNewPassphrase(r, wordsOf(secret), NEW)).rejects.toThrow(NO_PASSPHRASE);
  });
});
