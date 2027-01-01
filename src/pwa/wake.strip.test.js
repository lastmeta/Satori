// Home's strip after days the push's service worker sent the batch, the app closed (docs/design/health.md#the-day-strip):
// the worker's wake, the app's next check (adopt) and its activity log are the app's own, and so are the day codes; only
// the chain, the app's database and IndexedDB are the tests' stand-ins.
import { expect, test } from 'vitest';
import { fakeSatori, E18 } from '../../test/fake-satori.js';
import { memoryDb } from '../../test/memory-db.js';
import { createChain } from '../chain/index.js';
import { DEFAULTS } from '../chain/config.js';
import { publicKey, evmAddress, signDigest } from '../keys/keys.js';
import { createBase, runBatch } from '../neuron/base.js';
import { createActivity } from '../neuron/activity.js';
import { healthOf } from '../neuron/health.js';
import { wake } from './wake.js';
import { HANDOFF } from './handoff.js';

const signerOf = (hex) => {
  const secret = Uint8Array.from(hex.match(/../g), (b) => parseInt(b, 16));
  return { evmAddress: evmAddress(publicKey(secret)), signDigest: (h) => signDigest(secret, h) };
};
const ALIAS = '11'.repeat(32);
const alias = signerOf(ALIAS);
const wallet = signerOf('22'.repeat(32));
const H = 3600;
const D = 86400;

/**
 * Open on Monday, closed from Tuesday for `closed` days (the worker sends each at 09:00; the first `minedLate` of them,
 * each if true, mined that day after the worker gave up waiting), opened again at `back` (s after Monday 09:00), where
 * it checks `checks` times.
 */
async function tuesday({ back, closed = 1, checks = 1, minedLate = 0 }) {
  const { s, rpc } = fakeSatori({ round: 20741, hour: 9, eth: { [alias.evmAddress.toLowerCase()]: 10n ** 17n, [wallet.evmAddress.toLowerCase()]: 10n ** 17n } });
  s.balance[wallet.evmAddress.toLowerCase()] = 100n * E18;
  const chain = () => createChain({ config: DEFAULTS, transport: rpc.transport, pollingInterval: 1, settle: { tries: 5, ms: 1 } });
  const monday = rpc.now;
  let now = monday;
  const db = await memoryDb();
  const idb = new Map();
  const get = async (k) => idb.get(k);
  const put = async (k, v) => void idb.set(k, v);

  // Monday: the app open, staked, the handoff left for the worker
  const first = createActivity({ db, now: () => now });
  await first.start();
  await chain().delegate({ alias, wallet });
  await put(HANDOFF, { rpc: ['https://rpc.example'], config: DEFAULTS, maxFeeWei: '2000000000', play: 'auto', staked: true, alias: ALIAS });

  // Tuesday, the app closed: the push wakes the worker, which sends the day's batch
  let said;
  for (let d = 1; d <= closed; d++) {
    const late = minedLate === true || d <= minedLate;
    rpc.setTime(monday + d * D);
    rpc.state.mine = !late;
    said = await wake({ get, put, chainOf: chain, now: () => monday + d * D, runBatch: (o) => runBatch({ ...o, sendWaitMs: 50 }) });
    if (late) rpc.release();
  }
  rpc.state.mine = true;
  const sent = rpc.sent.filter((t) => t.functionName === 'predictMultipleWithPayloads' && t.status);

  // the app again: its check takes the worker's batch in
  now = monday + back;
  rpc.setTime(now);
  const activity = createActivity({ db, now: () => now });
  await activity.start();
  const base = createBase({ db, alias, walletAddress: wallet.evmAddress, wallet: () => wallet, transport: rpc.transport,
    central: () => ({ url: 'https://central.example', baseConfig: async () => { throw new Error('none'); }, merkleProof: async () => { throw new Error('none'); } }),
    now: () => now, setTimeout: () => 0, clearTimeout: () => {}, onCheck: (r) => activity.base(r), sw: { get, put, handoff: async () => {} } });
  for (let i = 0; i < checks; i++) await base.predict();
  await activity.rows(); // the log's writes are in line
  await new Promise((r) => setTimeout(r, 50));
  const status = await base.status();
  const h = healthOf({ now, rows: activity.rows(), since: activity.first(), base: status, central: {}, nostr: { relays: [], subscriptions: [] },
    storage: { persisted: true }, app: { installed: true }, backedUp: true });
  const day = (at) => {
    const d = new Date(at * 1000);
    const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const { code, ran, contract } = h.days.find((x) => x.date === date);
    return { code, ran, contract };
  };
  return { said: said.body, sent: sent.length, lastBatch: status.lastBatch?.round, rows: activity.rows().filter((r) => r.kind === 'base').length,
    days: Array.from({ length: Math.floor(back / D) }, (_, i) => day(monday + (i + 1) * D)) };
}

const SENT = { code: 'full', ran: false, contract: 'ok' }; // "Predicted", the contract's half: the app never ran that day
const SAID = "Satori sent today's predictions.";
const REMINDED = "Today's predictions aren't sent yet. Open the app to send them.";

test('opened the next day: the day the worker sent reads as sent, and the day after is the app\'s own', async () => {
  expect(await tuesday({ back: 2 * D })).toEqual({ said: SAID, sent: 1, lastBatch: 20743, rows: 2,
    days: [SENT, { code: 'full', ran: true, contract: 'ok' }] });
});

test('opened that same evening: the day reads as sent', async () => {
  expect(await tuesday({ back: D + 10 * H })).toEqual({ said: SAID, sent: 1, lastBatch: 20742, rows: 1, days: [{ ...SENT, ran: true }] });
});

test('closed for three days: each day the worker sent reads as sent', async () => {
  expect(await tuesday({ back: 4 * D, closed: 3 })).toEqual({ said: SAID, sent: 3, lastBatch: 20745, rows: 4,
    days: [SENT, SENT, SENT, { code: 'full', ran: true, contract: 'ok' }] });
});

test('mined after the worker stopped waiting: the batch counts on the day it was mined, and the next check sends the new day\'s', async () => {
  const late = { said: REMINDED, sent: 1 };
  expect(await tuesday({ back: 2 * D, minedLate: true })).toEqual({ ...late, lastBatch: 20742, rows: 1,
    days: [SENT, { code: 'closed', ran: true, contract: 'none' }] });
  expect(await tuesday({ back: 2 * D, minedLate: true, checks: 2 })).toEqual({ ...late, lastBatch: 20743, rows: 2,
    days: [SENT, { code: 'full', ran: true, contract: 'ok' }] });
});

test('mined late, and found mined by the next day\'s wake: noted on the day it was sent, and that wake sends its own day\'s', async () => {
  expect(await tuesday({ back: 3 * D, closed: 2, minedLate: 1 })).toEqual({ said: SAID, sent: 2, lastBatch: 20744, rows: 3,
    days: [SENT, SENT, { code: 'full', ran: true, contract: 'ok' }] });
  // Wednesday's too mined late: the wake that took Tuesday's in says nothing is sent, and the app takes Wednesday's in
  expect(await tuesday({ back: 3 * D, closed: 2, minedLate: true })).toEqual({ said: REMINDED, sent: 2, lastBatch: 20743, rows: 2,
    days: [SENT, SENT, { code: 'closed', ran: true, contract: 'none' }] });
});
