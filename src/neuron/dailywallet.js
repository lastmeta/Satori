// One wallet's part of the daily run (src/neuron/daily.js): its predictions to the Satori Service and its batch on the
// Satori contract, made as the open app makes them.
//
//   const closed = createClosedWallets({ has, open, restKey, version, defaults })   // wallets not open in the page
//   await closed.run(wallet, step, since)   // → false for one never set up
//   const done = await closed.letGo(file)   // its database closed, and not opened again until done()
//   await runOpenWallet(step, since, { db, poller, pollNow, base })   // the open one: its running parts
import { createSession } from '../session.js';
import { pathOf } from '../wallets.js';
import { createCentral } from '../central/index.js';
import { cycle, registerSession, createPoller, failedCycle, SERVICE_PAUSED } from './index.js';
import { createBase } from './base.js';
import { createActivity } from './activity.js';
import { createNostr, networkStreams, contractCalls } from './nostr.js';
import { SKIP } from './skip.js';

const RELAY_TRIES = 60; // 250 ms apart: how long a relay is waited for before the run goes on without one

const nowS = () => Date.now() / 1000;
const UNLOCK = { state: 'not', why: 'Unlock it once' };

/**
 * The off-chain part: paused; else what it sent since this run's day began; else a poll (`poll` → cycle()'s result).
 * `settle`: a poll already on its way ends first, so what it sends counts.
 */
async function service({ db, since, now, poll, settle = () => {} }) {
  const paused = { state: 'not', why: 'paused' };
  if (await db.get(SERVICE_PAUSED)) return paused;
  await settle();
  const sent = await db.sentBetween(since, now() + 1);
  if (sent.length) return { state: 'sent', count: sent.length };
  const r = await poll();
  if (r.paused) return paused;
  if (failedCycle(r)) return { state: 'not', why: r.poll.error ?? r.submit?.error ?? 'the Satori Service took none', retry: true };
  return r.submit ? { state: 'sent', count: r.submit.successful } : { state: 'none' };
}

/** The on-chain part: by hand; else the batch already sent this day; else a check (`base`: createBase's). */
async function contract({ db, base, since }) {
  if ((await base.play()) === 'manual') return { state: 'manual' };
  const last = await db.get('base_last_batch');
  if (last?.at >= since) return { state: 'sent', count: last.games.length };
  const waiting = await db.get('base_pending_batch');
  let r = await base.predict();
  // one sent before this day and mined only now is the earlier day's: then this day's
  if (waiting?.sentAt < since && [waiting.hash, ...(waiting.hashes ?? [])].includes(r.sent?.hash)) r = await base.predict();
  if (r.sent) return { state: 'sent', count: r.sent.games.length };
  if (r.skip === SKIP.unstaked) return { state: 'unstaked' };
  if (r.skip === SKIP.predicted) return { state: 'played' };
  if (r.skip === SKIP.byHand) return { state: 'manual' };
  if (r.skip === SKIP.noGames || r.skip === SKIP.noPass) return { state: 'none', why: r.skipped };
  if (r.error && (await base.status()).alias.noGas) return { state: 'not', why: 'no gas' };
  return { state: 'not', why: r.skipped ?? r.error, retry: true };
}

/** The open wallet's run: the parts already running, never a second open of its file. */
export async function runOpenWallet(step, since, { db, poller, pollNow, base, now = nowS }) {
  await step('offchain', () => service({ db, since, now, settle: poller.idle, poll: pollNow }));
  await step('game', () => contract({ db, base, since }));
}

/**
 * The wallets not open in the page, each from its own database file, opened for its run alone. No passphrase: the alias
 * and the Nostr key are sealed with this device's key (`restKey`).
 * `has(path)` / `open(path)`: db/opfs.js hasDatabase and openOpfsDb. `defaults`: config.js's (central, rpc, relays,
 * centralWrite, wss). `central`, `engine`, `transport`, `makeRelay`: tests' stand-ins.
 */
export function createClosedWallets({ has, open, restKey, version, defaults, ws = false, now = nowS,
  central: makeCentral = createCentral, engine, transport, makeRelay }) {
  let held = null; // the database open now: { file, close }
  const barred = new Set(); // files being switched to or removed

  /** The run's own streams to the relays (CLAUDE.md: every stream we produce), once one is open; never fails the run. */
  async function publish({ db, session, central, list }) {
    let nostr;
    try {
      nostr = createNostr({ db, key: session.nostr, aliasPubkey: session.alias.pubkey, central: () => central, ws, now, makeRelay,
        defaults: { relays: defaults.relays, centralWrite: defaults.centralWrite, wss: defaults.wss } });
      await nostr.start({ sendOnly: true });
      for (let i = 0; !(await nostr.publishOwn(list)); i++) {
        if (i >= RELAY_TRIES) throw new Error('no relay opened');
        await new Promise((r) => setTimeout(r, 250));
      }
      await nostr.idle();
    } catch (err) {
      console.warn('[satori] daily run: publishing to the relays', err);
    } finally {
      nostr?.stop();
    }
  }

  async function parts(db, step, since) {
    const session = createSession({ db, restKey });
    if (!(await session.load())) return false;
    const { pubkey, connected, evmAddress } = session.walletPublic;
    if (!pubkey && !connected) { // an earlier version's wallet: the app needs one Unlock before it can run
      for (const name of ['offchain', 'game']) await step(name, () => UNLOCK);
      return true;
    }
    const central = makeCentral({ url: (await db.get('central_url')) || defaults.central, alias: session.serviceAlias, version });
    const activity = createActivity({ db, now }); // not start()ed: no session row, the page was not open on this wallet
    const logged = [];
    const list = []; // what the run produced, for the relays
    await step('offchain', () => service({ db, since, now, poll: async () => {
      await registerSession(central, session);
      const poller = createPoller((report) => cycle({ db, central, now, seed: session.alias.pubkey, report, ...(engine && { engine }) }),
        { db, now });
      const r = await poller.poll(); // never start()ed: no timer, the next poll's time kept as the app keeps it
      if (r.poll.predicted > 0) list.push(...networkStreams(await db.streams(), r.poll.at));
      await activity.central(r, await db.pendingCount());
      return r;
    } }));
    await step('game', () => contract({ db, since, base: createBase({ db, alias: session.contractAlias, walletAddress: evmAddress,
      wallet: () => null, central: () => central, defaultRpc: defaults.rpc, transport, now, sw: null,
      onCheck: (r) => {
        logged.push(activity.base(r));
        if (r.sent) list.push(...contractCalls(r.sent.games, r.sent.at));
      } }) }));
    await Promise.all(logged);
    if (list.length) await publish({ db, session, central, list });
    return true;
  }

  return {
    async run(w, step, since) {
      if (!(await has(pathOf(w)))) return false; // never set up: no file, and none is made
      if (barred.has(w.file)) throw new Error('the wallet is being switched to or removed');
      const opening = open(pathOf(w));
      let closed = null;
      const close = () => (closed ??= opening.then((db) => db.close()).catch((err) => console.warn('[satori] daily run: closing', err)));
      held = { file: w.file, close }; // before the open ends, so letGo() meanwhile closes it too
      try {
        return await parts(await opening, step, since);
      } finally {
        await close();
        held = null;
      }
    },
    /** Let go of a wallet's file, before the app switches to it or removes it. → done(): it may be opened again. */
    async letGo(file) {
      barred.add(file);
      if (held?.file === file) await held.close();
      return () => barred.delete(file);
    },
  };
}
