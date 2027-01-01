// One wallet's part of the daily run (src/neuron/dailywallet.js): two wallets' own database files, a stand-in for the
// Satori Service, the fake Satori contract and stand-in relays. Nothing leaves the machine.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { custom } from 'viem';
import { memoryConn } from '../../test/memory-db.js';
import { fakeSatori, E18 } from '../../test/fake-satori.js';
import { openDb } from '../db/index.js';
import { createSession } from '../session.js';
import { connectedRecord } from '../keys/index.js';
import { CentralError } from '../central/index.js';
import { createClosedWallets, runOpenWallet, sendOwn, walletRunner } from './dailywallet.js';
import { SERVICE_PAUSED } from './index.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 }); // DuckDB's wasm starts in the first test

const ROUND = 20741;
const T = ROUND * 86400 + 3600; // the fake chain's clock
const SINCE = T - 60; // when this run's day began
const address = (n) => `0x${String(n).repeat(40)}`;
const WALLETS = [1, 2].map((n) => ({ id: n, file: `satori-${n}.duckdb`, address: address(n) }));

let clock;
let service;
let chain;
let relayed;
let opened;
const now = () => clock;
const paths = (p) => join(dir, p.slice('opfs://'.length));
/**
 * The wallets' files: one DuckDB instance, a database attached to it for each (node's DuckDB keeps a real file locked
 * after its connection closes), kept until the next test. `opened`: the files open now.
 */
let conn;
let files;
const nameOf = (p) => `w${p.replace(/\D/g, '')}`;
const open = async (p) => {
  if (!files.has(p)) await conn.query(`ATTACH ':memory:' AS ${nameOf(p)}`);
  files.add(p);
  await conn.query(`USE ${nameOf(p)}`);
  const db = await openDb(conn, async () => void await conn.query('USE memory'));
  opened.push(p);
  return { ...db, close: async () => { await db.close(); opened.splice(opened.indexOf(p), 1); } };
};
const has = async (p) => files.has(p);
const use = async (w, fn) => {
  const db = await open(`opfs://${w.file}`);
  try { return await fn(db); } finally { await db.close(); }
};

/** The Satori Service: one stream; `down`: its poll fails. */
function fakeService() {
  const s = { down: false, hold: null, registered: [], sent: [] };
  s.make = ({ alias }) => ({
    url: 'https://service.example',
    register: async () => { s.registered.push(alias.evmAddress); return {}; },
    observations: async () => {
      await s.hold;
      if (s.down) throw new CentralError(0, 'unreachable');
      return [{ stream_uuid: 'u-btc', stream: { uuid: 'u-btc', name: 'bitcoin' }, value: '100', observed_at: String(T - 100) }];
    },
    history: async () => { throw new CentralError(404, 'Not Found'); },
    submitPredictions: async (items) => { s.sent.push({ by: alias.evmAddress, items }); return { total_submitted: items.length, successful: items.length }; },
    relays: async () => [],
    baseConfig: async () => { throw new CentralError(404, 'Not Found'); },
    merkleProof: async () => { throw new CentralError(404, 'no reward drop has been published yet'); },
  });
  return s;
}
const engine = ({ fresh }) => ({ forecasts: new Map(fresh.map((u) => [u, { model: 'test', t1: 101, t2: 102, phi: 0, weight: 1 }])), specs: new Map() });
/** A relay that opens as it connects and takes everything. */
const makeRelay = (url, hooks) => {
  const r = { url, state: 'closed', sub: (id) => relayed.subs.push(id), unsub() {}, close() { r.state = 'closed'; },
    connect() { r.state = 'open'; queueMicrotask(() => hooks.onOpen(r)); },
    publish: async (event) => { relayed.events.push(event); return { ok: true }; },
    fetch: async () => [] };
  return r;
};
const closedWallets = (o = {}) => createClosedWallets({ has, open, restKey: async () => null, version: 'test', now, engine, makeRelay,
  central: service.make, transport: chain.rpc.transport,
  defaults: { central: 'https://service.example', relays: ['wss://relay.example'], centralWrite: false, wss: {} }, ...o });
/** A wallet's run, its parts' answers as daily.js keeps them: → { offchain, game }, or false. */
async function run(closed, w, since = SINCE) {
  const out = {};
  const r = await closed.run(w, async (name, fn) => { out[name] = await fn(); return out[name]; }, since);
  return r === false ? false : out;
}
/** The wallet's alias, and its wallet staked with it (with gas), on the fake chain. */
async function aliasOf(w) {
  return use(w, async (db) => {
    const s = createSession({ db, restKey: async () => null });
    await s.load();
    return s.contractAlias.evmAddress.toLowerCase();
  });
}
async function stake(w, { gas = 10n ** 17n } = {}) {
  const alias = await aliasOf(w);
  chain.s.delegateOf[w.address] = alias;
  chain.s.balance[w.address] = 100n * E18;
  chain.rpc.eth[alias] = gas;
  return alias;
}

beforeEach(async () => {
  clock = T;
  service = fakeService();
  chain = fakeSatori({ round: ROUND, hour: 9 });
  relayed = { events: [], subs: [] };
  opened = [];
  files = new Set();
  conn = await memoryConn();
  for (const w of WALLETS) {
    await use(w, async (db) => {
      const record = await connectedRecord({ address: w.address, rdns: 'io.metamask', name: 'MetaMask', signLink: async () => '0x51' });
      await createSession({ db, restKey: async () => null }).save(record);
    });
  }
});

describe('a wallet not open in the page', () => {
  test("each in turn from its own file: predicts to the Service, sends its batch when staked, publishes both, and is closed", async () => {
    const alias = await stake(WALLETS[0]);
    const closed = closedWallets();
    expect(await run(closed, WALLETS[0])).toEqual({ offchain: { state: 'sent', count: 1 }, game: { state: 'sent', count: 1 } });
    expect(opened).toEqual([]);
    expect(await run(closed, WALLETS[1])).toEqual({ offchain: { state: 'sent', count: 1 }, game: { state: 'unstaked' } });
    expect(opened).toEqual([]);
    expect(service.sent).toHaveLength(2);
    expect(new Set(service.sent.map((x) => x.by)).size).toBe(2); // each by its own alias
    expect(new Set(service.registered).size).toBe(2);
    expect(Object.keys(chain.s.predicted)).toEqual([`${alias}:${ROUND}`]);
    const announced = relayed.events.filter((e) => e.kind === 34600).map((e) => e.tags.find((t) => t[0] === 'd')[1]);
    expect(announced.sort()).toEqual(['bitcoin_pred', 'bitcoin_pred', 'satori-contract-1_pred']);
    expect(relayed.subs).toEqual([]); // a send alone: nothing followed or asked for
    for (const w of WALLETS) {
      await use(w, async (db) => {
        expect((await db.activity(0)).map((r) => r.kind)).toEqual(expect.arrayContaining(['central']));
        expect(await db.get('next_poll_at')).toBe(T + 11 * 3600);
      });
    }
  });

  test('never set up: no file is made, and a file with no keys is left alone', async () => {
    const made = vi.fn(open);
    const closed = closedWallets({ open: made });
    expect(await run(closed, { id: 3, file: 'satori-3.duckdb' })).toBe(false);
    expect(made).not.toHaveBeenCalled();
    await use({ file: 'satori-3.duckdb' }, async () => {});
    expect(await run(closed, { id: 3, file: 'satori-3.duckdb' })).toBe(false);
    expect(opened).toEqual([]);
  });

  test("what it already sent since the day's time came is counted, not predicted again", async () => {
    await stake(WALLETS[0]);
    const closed = closedWallets();
    await run(closed, WALLETS[0]);
    service.sent.length = 0;
    const calls = Object.keys(chain.s.predicted).length;
    clock = T + 600;
    expect(await run(closed, WALLETS[0])).toEqual({ offchain: { state: 'sent', count: 1 }, game: { state: 'sent', count: 1 } });
    expect(service.sent).toEqual([]);
    expect(Object.keys(chain.s.predicted)).toHaveLength(calls);
  });

  test('paused, or the game by hand: said, and nothing sent for that part', async () => {
    await stake(WALLETS[0]);
    await stake(WALLETS[1]);
    await use(WALLETS[0], (db) => db.set(SERVICE_PAUSED, true));
    await use(WALLETS[1], (db) => db.set('base_play', 'manual'));
    const closed = closedWallets();
    expect(await run(closed, WALLETS[0])).toEqual({ offchain: { state: 'not', why: 'paused' }, game: { state: 'sent', count: 1 } });
    expect(await run(closed, WALLETS[1])).toEqual({ offchain: { state: 'sent', count: 1 }, game: { state: 'manual' } });
    expect(service.sent).toHaveLength(1);
    expect(Object.keys(chain.s.predicted)).toHaveLength(1);
  });

  test('the Service down is tried again; no gas is said and is not', async () => {
    await stake(WALLETS[0], { gas: 0n });
    service.down = true;
    // a node's answer to a send the alias can't pay for (the fake chain takes any)
    const broke = custom({ request: async (call) => {
      if (/^eth_sendRawTransaction|^eth_sendTransaction/.test(call.method)) throw new Error('insufficient funds for gas * price + value');
      return chain.rpc.request(call);
    } }, { retryCount: 0 });
    const r = await run(closedWallets({ transport: broke }), WALLETS[0]);
    expect(r.offchain).toEqual({ state: 'not', why: 'Satori Service 0: unreachable', retry: true });
    expect(r.game).toEqual({ state: 'not', why: 'no gas' });
  });

  test("an earlier version's wallet, its public key not in clear, says it needs one Unlock", async () => {
    await use(WALLETS[0], async (db) => {
      const keys = await db.get('keys');
      await db.set('keys', { ...keys, wallet: { kind: 'sealed', yaml: 'x', pubkey: null } });
    });
    const r = await run(closedWallets(), WALLETS[0]);
    expect(r).toEqual({ offchain: { state: 'not', why: 'Unlock it once' }, game: { state: 'not', why: 'Unlock it once' } });
    expect(service.sent).toEqual([]);
  });

  test("the run's relays are closed after it", async () => {
    const made = [];
    const closed = closedWallets({ makeRelay: (...a) => { const r = makeRelay(...a); made.push(r); return r; } });
    await run(closed, WALLETS[0]);
    expect(made.map((r) => r.state)).toEqual(['closed']);
  });

  test("a relay that fails never fails the wallet's run", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const closed = closedWallets({ makeRelay: () => { throw new Error('a relay that cannot be made'); } });
    expect(await run(closed, WALLETS[0])).toEqual({ offchain: { state: 'sent', count: 1 }, game: { state: 'unstaked' } });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('relays'), expect.any(Error));
    expect(opened).toEqual([]);
    warn.mockRestore();
  });

  test('let go for a switch or a removal: its database is closed at once, and not opened again until done', async () => {
    const closed = closedWallets();
    let release;
    const out = {};
    const running = closed.run(WALLETS[0], async (name, fn) => {
      if (name === 'offchain') await new Promise((r) => { release = r; });
      out[name] = await fn().catch((err) => ({ state: 'not', why: err.message }));
    }, SINCE);
    await expect.poll(() => !!release).toBe(true);
    const done = await closed.letGo(WALLETS[0].file);
    expect(opened).toEqual([]);
    release();
    await expect(running).rejects.toThrow('switched to or removed'); // not done: run again
    await expect(run(closed, WALLETS[0])).rejects.toThrow('switched to or removed');
    done();
    expect(await run(closed, WALLETS[0])).toMatchObject({ offchain: { state: 'sent' } });
  });

  test("two readers of one wallet's file: the second is let in at the first's done, and no run opens it until both are", async () => {
    const closed = closedWallets();
    const first = await closed.letGo(WALLETS[0].file);
    let second;
    const asked = closed.letGo(WALLETS[0].file).then((done) => { second = done; });
    await new Promise((r) => setTimeout(r, 20));
    expect(second).toBeUndefined(); // the first still has it open: the browser opens a file once
    first();
    await asked;
    await expect(run(closed, WALLETS[0])).rejects.toThrow('switched to or removed'); // the second reads it now
    second();
    expect(await run(closed, WALLETS[0])).toMatchObject({ offchain: { state: 'sent' } });
    first(); // a done said twice ends nothing of a later reader's
    const third = await closed.letGo(WALLETS[0].file);
    first();
    await expect(run(closed, WALLETS[0])).rejects.toThrow('switched to or removed');
    third();
  });

  test("let go mid-run: the part under way is not taken for answered, the next is not started, the wallet is not done", async () => {
    await stake(WALLETS[0]);
    const closed = closedWallets();
    let release;
    service.hold = new Promise((r) => { release = r; });
    const out = {};
    const running = closed.run(WALLETS[0], async (name, fn) => {
      out[name] = await fn().catch((err) => ({ state: 'not', why: err.message, retry: true }));
    }, SINCE);
    running.catch(() => {});
    await expect.poll(() => service.registered.length).toBe(1);
    (await closed.letGo(WALLETS[0].file))(); // and allowed again at once, as Remove's question does
    release();
    await expect(running).rejects.toThrow('switched to or removed');
    const gone = { state: 'not', why: 'the wallet is being switched to or removed', retry: true };
    expect(out).toEqual({ offchain: gone, game: gone });
    expect(chain.s.predicted).toEqual({});
  });

  // a part started on the closed database fails and reads as the one above: only what it asks of it shows that it started
  test('let go between two parts: the next one does not start', async () => {
    const late = []; // what is asked of the database once it is closed
    const watched = async (path) => {
      const db = await open(path);
      let shut = false;
      const asked = (name, fn) => (...args) => {
        if (shut) late.push(name);
        return fn.apply(db, args);
      };
      return { ...Object.fromEntries(Object.entries(db).map(([k, v]) => [k, typeof v === 'function' ? asked(k, v) : v])),
        close: async () => { await db.close(); shut = true; } };
    };
    const closed = closedWallets({ open: watched });
    let game;
    const running = closed.run(WALLETS[0], async (name, fn) => {
      await fn().catch(() => {});
      if (name === 'offchain') await closed.letGo(WALLETS[0].file);
      else game = [...late];
    }, SINCE);
    await expect(running).rejects.toThrow('switched to or removed');
    expect(game).toEqual([]);
  });
});

describe('the open wallet', () => {
  const app = ({ sent = [], play = 'auto', result = { poll: {}, submit: { successful: 4 } } } = {}) => {
    const calls = [];
    return { calls, now, pollNow: async () => { calls.push('poll'); return result; },
      poller: { idle: async () => { calls.push('idle'); } },
      base: { play: async () => play, predict: async () => { calls.push('predict'); return { sent: { games: [1, 2], hash: '0x1' } }; } },
      db: { get: async () => undefined, sentBetween: async (from) => { calls.push(`sent since ${from}`); return sent; } } };
  };
  const answers = async (parts) => {
    const out = {};
    await runOpenWallet(async (name, fn) => { out[name] = await fn(); }, SINCE, parts);
    return out;
  };

  test('a poll on its way ends first, then what it sent counts; else one poll now', async () => {
    const a = app({ sent: [1, 2, 3] });
    expect(await answers(a)).toEqual({ offchain: { state: 'sent', count: 3 }, game: { state: 'sent', count: 2 } });
    expect(a.calls).toEqual(['idle', `sent since ${SINCE}`, 'predict']);
    const b = app();
    expect((await answers(b)).offchain).toEqual({ state: 'sent', count: 4 });
    expect(b.calls).toEqual(['idle', `sent since ${SINCE}`, 'poll', 'predict']);
  });

  test("a batch sent before this day and mined only now is the earlier day's: the day's is then sent", async () => {
    const a = app();
    const waiting = { base_pending_batch: { hash: '0x2', hashes: ['0x1', '0x2'], sentAt: SINCE - 100 } };
    a.db.get = async (k) => waiting[k];
    const sends = [{ sent: { games: [1], hash: '0x1' } }, { sent: { games: [1, 2, 3], hash: '0x3' } }];
    a.base.predict = async () => sends.shift();
    expect((await answers(a)).game).toEqual({ state: 'sent', count: 3 });
  });

  test('a batch that failed for now is tried again', async () => {
    const a = app();
    a.base.status = async () => ({ alias: { noGas: false } });
    a.base.predict = async () => ({ skip: 'gas-ceiling', skipped: 'gas above the ceiling' });
    expect((await answers(a)).game).toEqual({ state: 'not', why: 'gas above the ceiling', retry: true });
    a.base.predict = async () => ({ error: 'the node did not answer' });
    expect((await answers(a)).game).toEqual({ state: 'not', why: 'the node did not answer', retry: true });
  });

  test('a poll that answers paused (paused while it waited) says paused', async () => {
    const a = app({ result: { paused: true } });
    expect((await answers(a)).offchain).toEqual({ state: 'not', why: 'paused' });
  });

  test('by hand: the batch is not checked', async () => {
    const a = app({ play: 'manual' });
    expect((await answers(a)).game).toEqual({ state: 'manual' });
    expect(a.calls).not.toContain('predict');
  });
});

describe("which way a wallet's run goes", () => {
  const runner = (screen) => {
    const calls = [];
    const closed = { run: async (w) => { calls.push(`closed ${w.file}`); return true; } };
    const parts = { poller: { idle: async () => {} }, pollNow: async () => ({ poll: {}, submit: { successful: 4 } }),
      base: { play: async () => 'manual' }, db: { get: async () => undefined, sentBetween: async () => [] } };
    const runWallet = walletRunner({ closed, page: () => ({ path: `opfs://${WALLETS[0].file}`, screen, now, ...parts }) });
    const out = {};
    return { calls, out, run: (w) => runWallet(w, async (name, fn) => { out[name] = await fn(); }, SINCE) };
  };

  test('a wallet not open goes from its own file, whatever the page shows', async () => {
    for (const screen of ['home', 'setup', 'damaged']) {
      const a = runner(screen);
      expect(await a.run(WALLETS[1])).toBe(true);
      expect(a.calls).toEqual([`closed ${WALLETS[1].file}`]);
    }
  });

  test('the open one by the running parts, its file never opened again', async () => {
    const a = runner('home');
    expect(await a.run(WALLETS[0])).toBe(true);
    expect(a.out).toEqual({ offchain: { state: 'sent', count: 4 }, game: { state: 'manual' } });
    expect(a.calls).toEqual([]);
  });

  test("the open one on Setup is not set up; an earlier version's says it needs one Unlock", async () => {
    const a = runner('setup');
    expect(await a.run(WALLETS[0])).toBe(false);
    const b = runner('finish');
    expect(await b.run(WALLETS[0])).toBe(true);
    expect(b.out).toEqual({ offchain: { state: 'not', why: 'Unlock it once' }, game: { state: 'not', why: 'Unlock it once' } });
    expect([...a.calls, ...b.calls]).toEqual([]);
  });

  test('the open one not running (a file that will not open, a failed start) is tried again later', async () => {
    for (const screen of ['damaged', 'fatal', 'loading']) {
      const a = runner(screen);
      await expect(a.run(WALLETS[0])).rejects.toThrow('not running');
      expect(a.calls).toEqual([]);
    }
  });
});

describe("a wallet's own streams to the relays, as runDaily() waits for them", () => {
  const LIST = [{ stream: 'bitcoin_pred' }, { stream: 'eth_pred' }];
  /** The flow, its relay not open until opens(); `idle`: resolves when every send has its answer. */
  const flow = ({ open = false, idle = async () => {} } = {}) => {
    const waiting = [];
    const f = {
      open, sent: 0, idle,
      publishOwn: async (list) => (f.open ? (f.sent++, list.length) : 0),
      nextOpen: () => new Promise((r) => waiting.push(r)),
      opening: () => { for (const r of waiting.splice(0)) r(); }, // a relay opened, maybe not one we write to
      opens: () => { f.open = true; f.opening(); },
    };
    return f;
  };
  /** Its end, once: undefined while it waits. */
  const watched = (p) => {
    const w = { end: undefined };
    p.then(() => { w.end = 'sent'; }, (err) => { w.end = err.message; });
    return w;
  };
  const now = () => vi.advanceTimersByTimeAsync(0); // what is ready runs; no time goes by
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  // a hidden page's timers come late (once a minute after a while), so the opening itself sends
  test('sends as a relay opens, with no time gone by, then waits for the sends to be answered', async () => {
    let answer;
    const nostr = flow({ idle: () => new Promise((r) => { answer = r; }) });
    const w = watched(sendOwn(nostr, LIST));
    await now();
    expect([nostr.sent, w.end]).toEqual([0, undefined]);
    nostr.opens();
    await now();
    expect([nostr.sent, w.end]).toEqual([1, undefined]); // sent, not answered yet
    answer();
    await now();
    expect(w.end).toBe('sent');
    expect(nostr.sent).toBe(1); // once
  });

  test('a relay that opens while a try is under way is not missed', async () => {
    const nostr = flow();
    const publish = nostr.publishOwn;
    let tries = 0;
    nostr.publishOwn = async (list) => {
      const n = await publish(list);
      if (!tries++) nostr.opens();
      return n;
    };
    const w = watched(sendOwn(nostr, LIST));
    await now();
    expect([nostr.sent, w.end]).toEqual([1, 'sent']);
  });

  test('no relay in 15 s: given up', async () => {
    const w = watched(sendOwn(flow(), LIST));
    await vi.advanceTimersByTimeAsync(14_000);
    expect(w.end).toBe(undefined);
    await vi.advanceTimersByTimeAsync(2000);
    expect(w.end).toBe('no relay opened');
  });

  test("the 15 s are the clock's: past them it gives up, its timer late", async () => {
    const nostr = flow();
    const w = watched(sendOwn(nostr, LIST));
    await now();
    vi.setSystemTime(Date.now() + 16_000); // the time has gone by, the timer not fired
    nostr.opening(); // a relay we do not write to
    await now();
    expect(w.end).toBe('no relay opened');
  });

  test('a clock set back during the wait: the timer ends it at 15 s all the same, not a loop without end', async () => {
    const nostr = flow();
    const publish = nostr.publishOwn;
    let tries = 0;
    nostr.publishOwn = async (list) => {
      if (++tries > 100) throw new Error('tried without end');
      return publish(list);
    };
    const w = watched(sendOwn(nostr, LIST));
    await now();
    vi.setSystemTime(Date.now() - 3_600_000);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(w.end).toBe('no relay opened');
  });

  // idle() is also the open flow's intake: events still coming in from the relays
  test('a flow that never falls idle holds it no longer than a send has to answer', async () => {
    const w = watched(sendOwn(flow({ open: true, idle: () => new Promise(() => {}) }), LIST));
    await vi.advanceTimersByTimeAsync(9000);
    expect(w.end).toBe(undefined);
    await vi.advanceTimersByTimeAsync(2000);
    expect(w.end).toBe('sent');
  });

  test('nothing to send: nothing waited for', async () => {
    const nostr = flow();
    await sendOwn(nostr, []);
    expect(nostr.sent).toBe(0);
  });
});
