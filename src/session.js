// The keys this app runs with, one owner (docs/design/keys.md, docs/design/wallets.md): the record as stored (meta
// `keys`) and everything read from it: the alias's signer, the Nostr key, the wallet's public key and address. Nothing
// else keeps a copy; a change goes through save(), the one place the record is written, which keeps every key it
// replaces (keepRetired: keys are never lost).
//   const s = createSession({ db, restKey })
//   await s.load()               // the stored record (null: Setup); sealed at rest from now on where it was in hex
//   s.forget()                   // nothing loaded again, before another wallet's database is read in this page
//   s.record / s.alias / s.nostr / s.walletPublic / s.retired
//   s.unopened                   // the stored record load() could not open (this browser's key gone), till a save keeps it
//   await s.save(next)           // stored in one commit, then read again
//   await s.unlock(passphrase)   // → { wallet, linked, rekeyed }: an upgrade the Unlock made is saved
//   await s.resetPassphrase(text, passphrase)   // → { keptAs }: forgotten, set anew by the wallet's own words or private key
import {
  loadKeys, unlockWallet, withNewPassphrase, rederivedRecord, keepRetired, withPassphrase, backupKeys, connectedBackup,
} from './keys/index.js';
import { toRest, fromRest } from './keys/atrest.js';

export function createSession({ db, restKey }) {
  let record = null;
  let keys = null; // loadKeys(record): only ever from the record, again at each change
  let unopened = null; // the stored record load() could not open: the next save keeps it, never writes over it

  const use = (r) => {
    record = r;
    keys = r ? loadKeys(r) : null;
  };

  return {
    get record() { return record; },
    /** The alias's signer (signDigest, evmAddress, pubkey, signCentralLogin). */
    get alias() { return keys?.alias ?? null; },
    /**
     * Another alias for a job, when the app has one beside its own (docs/design/wallets.md#an-alias-for-each-job):
     * { alias: its signer, link }, else null (the app's own alias does it). offchain: the Satori Service; onchain: the
     * Satori contract.
     */
    get offchain() { return keys?.offchain ?? null; },
    get onchain() { return keys?.onchain ?? null; },
    /** The alias the Satori Service knows this app by: the one for it, else the app's own. */
    get serviceAlias() { return keys?.offchain?.alias ?? keys?.alias ?? null; },
    /** The alias on the Satori contract (stake with, the daily batch, the push): the one for it, else the app's own. */
    get contractAlias() { return keys?.onchain?.alias ?? keys?.alias ?? null; },
    /** The Nostr key: { secret, pubkey }. */
    get nostr() { return keys?.nostr ?? null; },
    /** The wallet as known while locked: { pubkey, evmAddress, connected: { rdns, name } | null }. */
    get walletPublic() { return keys?.wallet ?? { pubkey: null, evmAddress: null, connected: null }; },
    /** How many earlier keys the record keeps (Backup's "Earlier keys"). */
    get retired() { return record?.retired?.length ?? 0; },
    /** Where the alias and the Nostr key came from: 'wallet' | 'random'. */
    get from() { return record?.from ?? 'random'; },
    /** The stored record load() could not open (sealed with a key this browser no longer has), until a save keeps it. */
    get unopened() { return unopened; },

    /** Nothing loaded, as a page load starts it: what was read of one database is never written into another. */
    forget() {
      use(null);
      unopened = null;
    },

    /** The stored record, opened (its alias and Nostr key unsealed); one still in hex is sealed now. → the record or null */
    async load() {
      const stored = (await db.get('keys')) ?? null;
      let r;
      try {
        r = await fromRest(stored, await restKey());
      } catch (err) {
        unopened = stored;
        throw err;
      }
      if (!r) return null;
      if (!stored.sealed && await restKey()) await this.save(r); // in hex until now: sealed from now on
      else use(r);
      return record;
    },

    /**
     * The record stored in place of the current one, in one commit; any key it replaces is kept (keepRetired). A record
     * load() could not open is kept first, whole, as `keys.unopened-<time>`: keys are never lost, nor written over.
     */
    async save(next) {
      if (unopened) {
        await db.set(`keys.unopened-${new Date().toISOString()}`, unopened);
        unopened = null;
      }
      const r = keepRetired(record, next);
      await db.set('keys', await toRest(r, await restKey())); // the alias and the Nostr key sealed where this browser keeps a key
      await db.checkpoint();
      use(r);
    },

    /**
     * Unlock: the wallet's signer, and the record an Unlock upgrades (its link made, an earlier version's wallet in
     * this app's form, an earlier record's keys derived from the wallet), saved; with only a record load() could not
     * open, that record made again from the wallet (rederivedRecord). → { wallet, linked, rekeyed }
     * (rekeyed: the alias changed, so whatever runs on the old one must start again).
     */
    async unlock(passphrase) {
      if (!record && unopened) { // this browser's own key gone: the alias and the Nostr key made again from the wallet
        const { wallet, record: again } = await rederivedRecord(unopened, passphrase);
        await this.save(again); // the record it could not open kept first
        return { wallet, linked: false, rekeyed: false };
      }
      const was = record;
      const { wallet, record: upgraded } = await unlockWallet(was, passphrase);
      if (upgraded) await this.save(upgraded);
      return { wallet, linked: !was.link && !!upgraded?.link, rekeyed: !!upgraded && upgraded.alias !== was.alias };
    },

    /**
     * A forgotten passphrase set anew by the wallet's own words or private key (withNewPassphrase; anything else throws and
     * writes nothing). Where the old one sealed what they can't make again (a private key given, 12 words kept), the record
     * as stored is kept first, whole, as `keys.before-reset-<time>`. → { keptAs: that row's name, or null }
     */
    async resetPassphrase(text, passphrase) {
      const { record: next, remade } = await withNewPassphrase(record, text, passphrase);
      const keptAs = remade ? null : `keys.before-reset-${new Date().toISOString()}`;
      if (keptAs) await db.set(keptAs, await db.get('keys'));
      await this.save(next);
      return { keptAs };
    },

    /** The wallet from its passphrase for one use (Send), wiped after it. */
    withPassphrase: (passphrase, fn) => withPassphrase(record, passphrase, fn),
    /** Backup's keys from the passphrase (backupKeys), or a connected wallet's (connectedBackup: its app has signed). */
    backup: (which, passphrase) => backupKeys(record, which, passphrase),
    connectedBackup: (which) => connectedBackup(record, which),
    /** The alias on the Satori contract for the push's handoff: sealed with this browser's key as in the record, else in hex. */
    async handoffAlias() {
      const alias = record.onchain?.alias ?? record.alias;
      const { sealed } = await toRest({ alias, nostr: null }, await restKey());
      return sealed ? { sealed } : { alias };
    },
  };
}
