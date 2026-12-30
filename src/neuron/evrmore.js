// SATORI held on Evrmore under this wallet's keys (docs/design/wallets.md#satori-held-on-evrmore). The airdrop gave
// each Evrmore key's SATORI to the same key's Base address. An address that had never shown its public key then is
// loaded at year end, once the key is known, and Import registers one key of a words holder's many: so the app sends the
// Satori Service every key it can derive, and reads what the airdrop already holds for each.
import { formatEther } from 'viem';
import { evrmoreAddress, keyRows } from '../keys/hd.js';
import { evmAddress } from '../keys/keys.js';

/** The last day a key gets in (Discord #announcements, 2026-11-02): till Dec 31 has ended everywhere. */
export const EVRMORE_LAST = Date.UTC(2027, 0, 1, 12);
/**
 * What a person is told of it: 'open' till their own midnight ends Dec 31 (the rule is "by Dec 31, your time"),
 * then 'closed' till February, then nothing.
 */
export const evrmoreSay = (now = Date.now()) => (now < new Date(2027, 0, 1).getTime() ? 'open'
  : now < Date.UTC(2027, 1, 1) ? 'closed' : null);
/** Receive and change keys looked under, whatever the Sub-wallets card lists. */
export const LOOK = 100;
const AT_ONCE = 256; // the Satori Service's most in one request

/** The keys a record holds: its words' (keyRows), else its one key; none for a connected wallet (no public key). */
export function keysOf(record) {
  if (record.hd) return keyRows(record.hd, LOOK);
  const { pubkey } = record.wallet;
  return pubkey ? [{ n: 0, kind: 'wallet', index: null, pubkey, evrmore: evrmoreAddress(pubkey), address: evmAddress(pubkey), inUse: true }] : [];
}

/**
 * → { loaded, recorded, failed }: `loaded`, the keys the airdrop holds SATORI for now (+ satori); `recorded`, those the
 * Satori Service has kept for the year-end load (+ satori; asked till EVRMORE_LAST); `failed`: either did not answer,
 * what the other said standing.
 * @param {{keys: object[], owed: (addresses: string[]) => Promise<bigint[]>, send: (pubkeys: string[]) => Promise<{found: object[]}>, now?: number}} o
 */
export async function evrmoreHeld({ keys, owed, send, now = Date.now() }) {
  const sent = async () => {
    if (now >= EVRMORE_LAST) return [];
    const found = [];
    for (let i = 0; i < keys.length; i += AT_ONCE) found.push(...(await send(keys.slice(i, i + AT_ONCE).map((k) => k.pubkey))).found);
    return keys.flatMap((k) => found.filter((f) => f.pubkey === k.pubkey).map((f) => ({ ...k, satori: String(f.satori) })));
  };
  const read = async () => (await owed(keys.map((k) => k.address))).flatMap((wei, n) => (wei > 0n ? [{ ...keys[n], satori: formatEther(wei) }] : []));
  const [loaded, recorded] = await Promise.allSettled([read(), sent()]);
  for (const r of [loaded, recorded]) if (r.status === 'rejected') console.warn('[satori] SATORI held on Evrmore', r.reason);
  const held = loaded.value ?? [];
  return { loaded: held, recorded: (recorded.value ?? []).filter((r) => !held.some((h) => h.n === r.n)),
    failed: [loaded, recorded].some((r) => r.status === 'rejected') };
}
