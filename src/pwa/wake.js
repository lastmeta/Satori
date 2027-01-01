// The daily push's wake (docs/design/push.md): the service worker, woken by the push server, sends the day's batch
// itself when it can, and always shows one notification saying what happened. It can't open the app's database (DuckDB
// needs a worker of its own), so the app leaves it a handoff in IndexedDB: the alias (sealed with this browser's key,
// src/keys/atrest.js), the chain's config and RPCs, the max fee and how the app plays. The batch is the app's own
// (runBatch): the same streams read from the chain, the same forecasts, a fresh day. What it sends is kept in IndexedDB
// for the app to take in at its next check (adopt, handoff.js), so it waits for that batch as for its own.
import { SKIP } from '../neuron/skip.js';
import { fallback, http } from 'viem';
import { createChain } from '../chain/index.js';
import { runBatch } from '../neuron/base.js';
import { fromRest, DEVICE_KEY } from '../keys/atrest.js';
import { checkKey, evmAddress, publicKey, signDigest } from '../keys/keys.js';
import { hexToBytes } from '@noble/hashes/utils';
import { HANDOFF, batchDb, noteSent } from './handoff.js';

export const REMIND = { title: 'Satori', body: "Today's predictions aren't sent yet. Open the app to send them.", url: '/' };
export const GAME = { title: 'Satori', body: "Today's game is ready.", url: '/#game' };
// no count: the batch's games are few, and "2" on a lock screen beside the app's "Sent 100 predictions" (the Satori Service's) reads as a loss
const SENT = { title: 'Satori', body: "Satori sent today's predictions.", url: '/' };
const IN = { title: 'Satori', body: "Today's predictions are in.", url: '/' };

/** The alias's signer from a handoff: its secret sealed with the device key, or in hex where this browser keeps none. */
async function aliasOf(h, get) {
  const { alias } = h.sealed ? await fromRest({ sealed: h.sealed }, await get(DEVICE_KEY)) : { alias: h.alias };
  const secret = checkKey(hexToBytes(alias));
  return { evmAddress: evmAddress(publicKey(secret)), signDigest: (d) => signDigest(secret, d) };
}

/** The handoff's chain: its config, over its RPCs, every write under its max fee. */
const chainFor = (h, maxFeeWei) => createChain({ config: h.config, maxFee: async () => maxFeeWei,
  transport: h.rpc.length === 1 ? http(h.rpc[0]) : fallback(h.rpc.map((u) => http(u))) });

/**
 * What a push does. get/put: IndexedDB's satori/app. lock(fn): fn() under BATCH_LOCK, or null when the app holds it.
 * chainOf, runBatch, now: tests'.
 * → the notification { title, body, url }. Never throws: anything that goes wrong is the reminder.
 */
export async function wake({ get, put, lock = (fn) => fn(), chainOf = chainFor, runBatch: run = runBatch, now = () => Date.now() / 1000 }) {
  try {
    const h = await get(HANDOFF);
    if (!h) return REMIND;
    if (h.play === 'manual') return GAME;
    if (!h.staked) return REMIND; // nothing staked with this app: no batch to send, the app's other work needs it open
    const alias = await aliasOf(h, get);
    const maxFeeWei = BigInt(h.maxFeeWei);
    const chain = chainOf(h, maxFeeWei);
    const r = await lock(async () => {
      // a transaction from the alias not mined yet (the app's batch, sent before it closed): not a second one
      if ((await chain.nonce(alias.evmAddress, 'pending')) > (await chain.nonce(alias.evmAddress, 'latest'))) return null;
      const check = async () => {
        const done = await run({ chain, alias, db: batchDb(get, put), maxFeeWei, now });
        if (done.sent) await noteSent({ get, put, batch: done.sent, now: done.sentAt ?? now() });
        return done;
      };
      // sentAt: a batch an earlier wake sent, found mined now and noted on its day, which ends a run: this day's is another
      const done = await check();
      return done.sentAt == null ? done : check();
    });
    if (r?.sent) return SENT;
    if (r?.skip === SKIP.predicted) return IN;
    return REMIND;
  } catch (err) {
    console.warn('[satori] push wake', err);
    return REMIND;
  }
}
