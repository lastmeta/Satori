// One wallet's part of the daily run (src/neuron/daily.js): its predictions to the Satori Service and its batch on the
// Satori contract, made as the open app makes them.
//
//   const closed = createClosedWallets({ has, open, restKey, version, defaults })   // wallets not open in the page
//   await closed.run(wallet, step, since)   // → false for one never set up
//   const done = await closed.letGo(file)   // its database closed, and not opened again until done(): one reader at a time
//   await runOpenWallet(step, since, { db, poller, pollNow, base })   // the open one: its running parts
//   createDaily({ runWallet: walletRunner({ closed, page }), … })     // whichever of the two a wallet of the list needs
import { createSession } from '../session.js';
import { pathOf } from '../wallets.js';
import { createCentral } from '../central/index.js';
import { cycle, registerSession, createPoller, failedCycle, SERVICE_PAUSED } from './index.js';
import { createBase } from './base.js';
import { createActivity } from './activity.js';
import { createNostr, networkStreams, contractCalls } from './nostr.js';
import { TIMEOUT_MS } from '../nostr/relay.js';
import { SKIP } from './skip.js';

const RELAY_WAIT_MS = 15_000; // how long a relay is waited for, by the clock, before the run goes on without one

const nowS = () => Date.now() / 1000;
const UNLOCK = { state: 'not', why: 'Unlock it once' };
const LET_GO = 'the wallet is being switched to or removed';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * `list`, our own streams, to the relays `nostr` writes to: once one is open (sent as it opens, waited for up to
 * RELAY_WAIT_MS), then until each send has its answer or has timed out. Throws when none opens. The daily run's page
 * is hidden, its timers late, so no wait here is a count of them.
 */
export async function sendOwn(nostr, list) {
  if (!list.length) return;
  const end = Date.now() + RELAY_WAIT_MS;
  let over = false; // the timer's word too: a clock set back meanwhile would leave the loop turning
  const late = sleep(RELAY_WAIT_MS).then(() => { over = true; });
  for (;;) {
    const opening = nostr.nextOpen(); // asked before the try: an opening during it is not missed
    if (await nostr.publishOwn(list)) break;
    if (over || Date.now() >= end) throw new Error('no relay opened');
    await Promise.race([opening, late]);
  }
  await Promise.race([nostr.idle(), sleep(TIMEOUT_MS)]); // idle() is the open flow's intake too: a busy one has no end
}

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
 * daily.js's runWallet: the wallet open in the page by its running parts, every other from its own file (`closed`).
 * `page()` → { path (the open database's), screen, db, poller, pollNow, base }, as they are when the wallet's turn comes.
 */
export const walletRunner = ({ closed, page }) => async (w, step, since) => {
  const { path, screen, ...parts } = page();
  if (pathOf(w) !== path) return closed.run(w, step, since);
  if (screen === 'setup') return false;
  if (screen === 'finish') for (const name of ['offchain', 'game']) await step(name, () => UNLOCK);
  else if (screen === 'home') await runOpenWallet(step, since, parts);
  else throw new Error(`the wallet in use is not running (screen: ${screen})`);
  return true;
};

/**
 * The wallets not open in the page, each from its own database file, opened for its run alone. No passphrase: the alias
 * and the Nostr key are sealed with this device's key (`restKey`).
 * `has(path)` / `open(path)`: db/opfs.js hasDatabase and openOpfsDb. `defaults`: config.js's (central, rpc, relays,
 * centralWrite, wss). `central`, `engine`, `transport`, `makeRelay`: tests' stand-ins.
 */
export function createClosedWallets({ has, open, restKey, version, defaults, ws = false, now = nowS,
  central: makeCentral = createCentral, engine, transport, makeRelay }) {
  let held = null; // the database open now: { file, close }
  const barred = new Map(); // a file being switched to, removed or read for its keys → its reader's end

  /** The run's own streams to the relays (CLAUDE.md: every stream we produce), once one is open; never fails the run. */
  async function publish({ db, session, central, list }) {
    let nostr;
    try {
      nostr = createNostr({ db, key: session.nostr, aliasPubkey: session.alias.pubkey, central: () => central, ws, now, makeRelay,
        defaults: { relays: defaults.relays, centralWrite: defaults.centralWrite, wss: defaults.wss } });
      await nostr.start({ sendOnly: true });
      await sendOwn(nostr, list);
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
      if (barred.has(w.file)) throw new Error(LET_GO);
      const opening = open(pathOf(w));
      let closed = null;
      const close = () => (closed ??= opening.then((db) => db.close()).catch((err) => console.warn('[satori] daily run: closing', err)));
      const mine = { file: w.file, close, gone: false };
      held = mine; // before the open ends, so letGo() meanwhile closes it too
      // once let go, the part under way works on a closed database: neither its answer nor its error is taken, and no
      // part is started
      const still = () => { if (mine.gone) throw new Error(LET_GO); };
      const part = (name, fn) => step(name, async () => {
        still();
        try {
          return await fn();
        } finally {
          still(); // over its answer, and over its error
        }
      });
      try {
        const ran = await parts(await opening, part, since);
        still();
        return ran;
      } finally {
        await close();
        held = null;
      }
    },
    /**
     * Let go of a wallet's file, before the app switches to it, removes it or reads its keys. → done(): it may be
     * opened again. One reader at a time, a second let in at the first's done(): the browser opens a file once.
     */
    async letGo(file) {
      const before = barred.get(file);
      let end;
      const mine = new Promise((r) => { end = r; });
      barred.set(file, mine);
      await before;
      if (held?.file === file) {
        held.gone = true;
        await held.close();
      }
      return () => {
        if (barred.get(file) === mine) barred.delete(file);
        end();
      };
    },
  };
}
