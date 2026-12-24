// The keys' one owner (src/session.js): read from the record only, written in one place, every replaced key kept.
import { describe, expect, test } from 'vitest';
import { createSession } from './session.js';
import { newKeys, evmAddress, publicKey, generateSecret, keyFromText, wordsOf, connectedRecord, CONNECTED } from './keys/index.js';
import { deviceKey, KEY_GONE } from './keys/atrest.js';
import { hexToBytes } from '@noble/hashes/utils';

const kv = () => {
  const m = new Map();
  return { m, get: async (k) => m.get(k), set: async (k, v) => { m.set(k, JSON.parse(JSON.stringify(v))); }, checkpoint: async () => {} };
};
const idb = () => {
  const m = new Map();
  return { get: async (k) => m.get(k), put: async (k, v) => { m.set(k, v); } };
};

describe('the session', () => {
  test('the alias, the Nostr key and the wallet are read from the record; a save is sealed, read again, and keeps what it replaced', async () => {
    const db = kv();
    const key = await deviceKey(idb());
    const s = createSession({ db, restKey: async () => key });
    expect(await s.load()).toBe(null); // nothing stored: Setup
    const first = await newKeys({ wallet: generateSecret() }, 'pass phrase');
    await s.save(first);
    expect(db.m.get('keys').sealed).toBeTruthy(); // the alias and the Nostr key sealed at rest
    expect(s.alias.evmAddress).toBe(evmAddress(publicKey(hexToBytes(first.alias))));
    expect(s.walletPublic.evmAddress).toBe(evmAddress(first.wallet.pubkey));
    const other = await newKeys({ wallet: generateSecret() }, 'pass phrase');
    await s.save({ ...first, alias: other.alias, nostr: other.nostr });
    expect(s.alias.evmAddress).toBe(evmAddress(publicKey(hexToBytes(other.alias)))); // the new alias at once, nowhere stale
    expect(s.retired).toBe(1);
    const again = createSession({ db, restKey: async () => key }); // a reload
    await again.load();
    expect([again.alias.evmAddress, again.retired]).toEqual([s.alias.evmAddress, 1]);
  }, 30_000);

  test("a record this browser's key can't open (the key gone): kept whole as keys.unopened-<time> when another is saved", async () => {
    const db = kv();
    const was = createSession({ db, restKey: async () => deviceKey(idb()) });
    const first = await newKeys({ wallet: generateSecret() }, 'pass phrase');
    await was.save(first);
    const sealed = db.m.get('keys');
    const key = await deviceKey(idb()); // another browser key: the first is gone
    const s = createSession({ db, restKey: async () => key });
    await expect(s.load()).rejects.toThrow(KEY_GONE);
    expect(s.unopened).toEqual(sealed);
    await s.save(first); // the wallet imported again
    await s.save(first); // and saved again: kept once
    const kept = [...db.m.keys()].filter((k) => k !== 'keys');
    expect(kept).toEqual([expect.stringMatching(/^keys\.unopened-\d{4}-\d\d-\d\dT[\d:.]+Z$/)]);
    expect(db.m.get(kept[0])).toEqual(sealed);
    expect([s.unopened, s.retired]).toEqual([null, 0]);
    const again = createSession({ db, restKey: async () => key }); // a reload: the new record opens
    expect((await again.load()).alias).toBe(first.alias);
  }, 30_000);

  test('forgotten before another database is read in the same page: the record that did not open is not written into it', async () => {
    const [gone, fresh] = [kv(), kv()];
    const key = await deviceKey(idb());
    await createSession({ db: gone, restKey: async () => deviceKey(idb()) }).save(await newKeys({ wallet: generateSecret() }, 'pass phrase'));
    let db = gone;
    const s = createSession({ db: { get: (k) => db.get(k), set: (k, v) => db.set(k, v), checkpoint: async () => {} }, restKey: async () => key });
    await expect(s.load()).rejects.toThrow(KEY_GONE);
    s.forget();
    expect([s.record, s.unopened]).toEqual([null, null]);
    db = fresh; // the next one's file would not open, and was set aside: nothing was loaded from it
    await s.save(await newKeys({ wallet: generateSecret() }, 'pass phrase'));
    expect([...fresh.m.keys()]).toEqual(['keys']);
  }, 30_000);

  test("the key gone, Unlock: the alias and the Nostr key derived again from the wallet, sealed with the new key, the record it could not open kept", async () => {
    const db = kv();
    const first = await newKeys({ wallet: generateSecret() }, 'pass phrase');
    await createSession({ db, restKey: async () => deviceKey(idb()) }).save(first);
    const sealed = db.m.get('keys');
    const key = await deviceKey(idb()); // another browser key: the first is gone
    const s = createSession({ db, restKey: async () => key });
    await expect(s.load()).rejects.toThrow(KEY_GONE);
    await expect(s.unlock('not the passphrase')).rejects.toThrow('Wrong passphrase');
    expect(s.unopened).toEqual(sealed); // nothing written
    const { wallet, rekeyed } = await s.unlock('pass phrase');
    expect([wallet.evmAddress, rekeyed]).toEqual([evmAddress(first.wallet.pubkey), false]);
    expect([s.record.alias, s.record.nostr, s.record.link, s.record.from]).toEqual([first.alias, first.nostr, first.link, 'wallet']);
    const kept = [...db.m.keys()].filter((k) => k !== 'keys');
    expect(kept).toEqual([expect.stringMatching(/^keys\.unopened-/)]);
    expect(db.m.get(kept[0])).toEqual(sealed);
    const again = createSession({ db, restKey: async () => key }); // a reload: the new record opens
    expect((await again.load()).alias).toBe(first.alias);
  }, 30_000);

  test("the key gone, a connected wallet: its keys were random, nothing derives them; nothing written", async () => {
    const db = kv();
    const rec = await connectedRecord({ address: evmAddress(publicKey(generateSecret())), rdns: 'io.metamask', name: 'MetaMask', signLink: async () => '0x' + '11'.repeat(65) });
    await createSession({ db, restKey: async () => deviceKey(idb()) }).save(rec);
    const s = createSession({ db, restKey: async () => deviceKey(idb()) });
    await expect(s.load()).rejects.toThrow(KEY_GONE);
    await expect(s.unlock('pass phrase')).rejects.toThrow(CONNECTED);
    expect([...db.m.keys()]).toEqual(['keys']);
  }, 30_000);

  test('a forgotten passphrase: set anew by the wallet\'s words; a refusal leaves the stored record byte for byte; what they can\'t make again is kept whole', async () => {
    const db = kv();
    const key = await deviceKey(idb());
    const s = createSession({ db, restKey: async () => key });
    const TWELVE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
    const { secret, words } = keyFromText(TWELVE);
    await s.save(await newKeys({ wallet: secret, words }, 'the one she forgot'));
    const stored = JSON.stringify([...db.m]);
    await expect(s.resetPassphrase(wordsOf(generateSecret()), 'a new passphrase')).rejects.toThrow("not this wallet's");
    expect(JSON.stringify([...db.m])).toBe(stored);

    expect(await s.resetPassphrase(TWELVE, 'a new passphrase')).toEqual({ keptAs: null });
    expect([...db.m.keys()]).toEqual(['keys']); // nothing left that the old one opens
    await expect(s.unlock('the one she forgot')).rejects.toThrow('Wrong passphrase');
    expect((await s.unlock('a new passphrase')).rekeyed).toBe(false);

    const before = db.m.get('keys'); // as stored: the alias sealed with this browser's key
    const { keptAs } = await s.resetPassphrase(`0x${Buffer.from(secret).toString('hex')}`, 'a third passphrase');
    expect(keptAs).toMatch(/^keys\.before-reset-\d{4}-\d\d-\d\dT[\d:.]+Z$/);
    expect(db.m.get(keptAs)).toEqual(before);
    expect(s.record.hd).toBeUndefined();
    const again = createSession({ db, restKey: async () => key }); // a reload
    await again.load();
    expect((await again.unlock('a third passphrase')).wallet.evmAddress).toBe(s.walletPublic.evmAddress);
  }, 60_000);
});
