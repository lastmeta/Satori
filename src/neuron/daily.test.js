// The daily run (src/neuron/daily.js): the saved time of day, a run's day, every wallet of the list in turn.
import { describe, expect, test } from 'vitest';
import { createDaily, isDue, DAILY } from './daily.js';

const at = (day, h, m = 0) => new Date(2026, 11, day, h, m).getTime() / 1000;
const day = (d) => `2026-12-${String(d).padStart(2, '0')}`;
const WALLETS = [{ id: 1, file: 'a.duckdb', address: '0xa' }, { id: 2, file: 'b.duckdb', address: '0xb' }];
const SENT = { state: 'sent', count: 3 };
const PLAYED = { state: 'sent', count: 1 };
const ALL = ['1:offchain', '1:game', '2:offchain', '2:game'];

/**
 * A run over `env.wallets`, its store a Map (kept across `make()`: another page load), its clock `t.now`, its time of
 * day `minute` already saved (null: no prediction yet). `did`: the parts run; `entered`: [wallet id, since] of each call.
 */
function setup({ start = at(26, 9), minute = 9 * 60, offchain = async () => SENT, game = async () => PLAYED, outside } = {}) {
  const t = { now: start };
  const kept = new Map(minute == null ? [] : [[DAILY, { minute }]]);
  const env = { t, kept, did: [], entered: [], wallets: WALLETS, fns: { offchain, game } };
  env.make = () => createDaily({
    store: { get: async (k) => structuredClone(kept.get(k)), put: async (k, v) => void kept.set(k, structuredClone(v)) },
    wallets: async () => env.wallets,
    now: () => t.now,
    runWallet: async (w, step, since) => {
      env.entered.push([w.id, since]);
      for (const part of ['offchain', 'game']) {
        if (outside) await outside(w, part);
        await step(part, () => { env.did.push(`${w.id}:${part}`); return env.fns[part](w, t); });
      }
    },
  });
  env.daily = env.make();
  return env;
}
/** wallet `id`'s off-chain part throws while `env.down`. */
const failing = (id) => {
  const state = { down: true };
  state.offchain = async (w) => {
    if (w.id === id && state.down) throw new Error('unreachable');
    return SENT;
  };
  return state;
};

describe('due', () => {
  const s = { minute: 9 * 60, day: day(25) }; // the time saved: 09:00; the run of the 25th's day done

  test('from the saved time of day on, once for that day', () => {
    expect(isDue(s, at(26, 8, 59))).toBe(false); // still the 25th's day
    expect(isDue(s, at(26, 9))).toBe(true);
    expect(isDue(s, at(27, 8, 59))).toBe(true); // late is fine, up to the next day's time
    expect(isDue({ ...s, day: day(26) }, at(27, 8, 59))).toBe(false);
  });

  test('not before a first prediction saved the time, and not while off', () => {
    expect(isDue({ minute: null }, at(26, 12))).toBe(false);
    expect(isDue({ ...s, on: false }, at(26, 12))).toBe(false);
  });
});

describe('the time of day', () => {
  test('saved by the first prediction, never moved by a later one; on from the start', async () => {
    const { t, daily } = setup({ minute: null });
    expect(await daily.status()).toMatchObject({ on: true, minute: null, time: null, due: false, next: null, last: null });
    t.now = at(26, 14, 5);
    await daily.predicted();
    t.now = at(27, 18);
    await daily.predicted();
    expect(await daily.status()).toMatchObject({ minute: 14 * 60 + 5, time: '14:05', due: true });
  });

  test('no run before a first prediction saved it', async () => {
    const { daily, did } = setup({ minute: null });
    expect(await daily.run()).toEqual({ ran: false, why: 'no prediction yet' });
    expect(did).toEqual([]);
  });
});

describe("a run's day: from the saved time of day to that time the next day", () => {
  test("a late night is still that day's: at 22:30, started at 01:30, a run each night, and the evening its own", async () => {
    const { t, daily, entered } = setup({ minute: 22 * 60 + 30 });
    for (const night of [27, 28, 29]) {
      t.now = at(night, 1, 30);
      expect((await daily.run()).ran).toBe(true);
    }
    t.now = at(29, 22, 30);
    expect((await daily.run()).ran).toBe(true);
    expect(entered.filter(([id]) => id === 1).map(([, since]) => since)).toEqual(
      [at(26, 22, 30), at(27, 22, 30), at(28, 22, 30), at(29, 22, 30)]);
  });

  test("off a whole day and on at 07:00: yesterday's run is made then, and today's at 09:00", async () => {
    const { t, daily, entered } = setup();
    await daily.run(); // the 26th, on time
    t.now = at(28, 7); // the 27th's time passed with the phone off
    expect((await daily.run()).ran).toBe(true);
    expect(await daily.run()).toEqual({ ran: false, why: 'not due' });
    t.now = at(28, 9);
    expect((await daily.run()).ran).toBe(true);
    expect(entered.map(([, since]) => since)).toEqual([26, 26, 27, 27, 28, 28].map((d) => at(d, 9)));
  });

  test("a wallet failing all day does not bring the next day's run before its time, and that day ends there", async () => {
    const f = failing(1);
    const { t, daily, did } = setup({ offchain: f.offchain });
    await daily.run(); // the 26th, 09:00
    did.length = 0;
    t.now = at(27, 0, 5);
    await daily.run(); // still the 26th's: only what failed
    expect(did).toEqual(['1:offchain']);
    did.length = 0;
    f.down = false;
    t.now = at(27, 9);
    await daily.run();
    expect(did).toEqual(ALL);
  });

  test('a clock set back makes no second run', async () => {
    const { t, daily, did } = setup();
    await daily.run();
    for (const back of [at(26, 8), at(25, 12)]) {
      t.now = back;
      expect(await daily.run()).toEqual({ ran: false, why: 'not due' });
    }
    expect(did).toEqual(ALL);
  });

  test('a clock set back during an unfinished day goes on with that day: what it did is not done again', async () => {
    const env = setup();
    env.fns.game = async () => { await env.daily.setOn(false); return PLAYED; }; // stops after wallet 1
    await env.daily.run();
    await env.daily.setOn(true);
    env.fns.game = async () => PLAYED;
    env.did.length = 0;
    env.t.now = at(25, 12);
    await env.daily.run();
    expect(env.did).toEqual(['2:offchain', '2:game']);
  });
});

describe('the run', () => {
  test('every wallet in turn, one at a time, each with what it did and its seconds', async () => {
    let going = 0;
    let most = 0;
    const slow = async (w, t) => {
      most = Math.max(most, ++going);
      await null;
      t.now += 7;
      going--;
      return SENT;
    };
    const { daily, did } = setup({ offchain: slow, game: async () => ({ state: 'manual' }) });
    const r = await daily.run();
    expect(did).toEqual(ALL);
    expect(most).toBe(1);
    expect(r).toMatchObject({ ran: true, left: 0, wallets: [
      { id: 1, address: '0xa', offchain: SENT, game: { state: 'manual' }, seconds: 7 },
      { id: 2, address: '0xb', offchain: SENT, game: { state: 'manual' }, seconds: 7 }] });
    expect((await daily.status()).last).toMatchObject({ wallets: r.wallets });
  });

  test('once for its day; the next day it runs again', async () => {
    const { t, daily, did } = setup();
    await daily.run();
    expect(await daily.run()).toEqual({ ran: false, why: 'not due' });
    t.now = at(27, 9);
    expect((await daily.run()).ran).toBe(true);
    expect(did).toEqual([...ALL, ...ALL]);
  });

  test('off, it does not run', async () => {
    const { daily, did } = setup();
    await daily.setOn(false);
    expect(await daily.run()).toEqual({ ran: false, why: 'off' });
    expect(did).toEqual([]);
  });

  test('two calls at once are one run', async () => {
    const { daily, did } = setup();
    const [a, b] = await Promise.all([daily.run(), daily.run()]);
    expect(a).toBe(b);
    expect(did).toEqual(ALL);
  });

  test('cut off, it goes on where it stopped: a finished wallet is not entered again, a done part not run twice', async () => {
    const env = setup();
    let cut = true;
    env.fns.game = (w) => (w.id === 2 && cut ? new Promise(() => {}) : Promise.resolve(PLAYED)); // the page dies here
    void env.daily.run();
    await expect.poll(() => env.did.length).toBe(4);
    cut = false;
    env.did.length = 0;
    env.entered.length = 0;
    const r = await env.make().run(); // the next page load
    expect(env.entered.map(([id]) => id)).toEqual([2]);
    expect(env.did).toEqual(['2:game']);
    expect(r).toMatchObject({ ran: true, left: 0, wallets: [{ id: 1, offchain: SENT, game: PLAYED }, { id: 2, offchain: SENT, game: PLAYED }] });
  });

  test("a wallet's seconds are those of all its goes", async () => {
    const env = setup({ offchain: async (w, t) => { t.now += 7; return SENT; }, game: () => new Promise(() => {}) });
    void env.daily.run();
    await expect.poll(() => env.did.length).toBe(2);
    env.fns.game = async (w, t) => { t.now += 5; return PLAYED; };
    const r = await env.make().run();
    expect(r.wallets.map((w) => w.seconds)).toEqual([12, 12]);
  });

  test("a part that failed for now is tried again, the others are not; one wallet's failure never stops the rest", async () => {
    const f = failing(1);
    const { t, daily, did } = setup({ offchain: f.offchain });
    const r = await daily.run();
    expect(r.left).toBe(1);
    expect(r.wallets[0]).toMatchObject({ offchain: { state: 'not', why: 'unreachable', retry: true }, game: PLAYED });
    expect(r.wallets[1].offchain).toEqual(SENT);
    f.down = false;
    did.length = 0;
    t.now += 3600;
    expect((await daily.run()).left).toBe(0);
    expect(did).toEqual(['1:offchain']);
  });

  test('a throw before or between its parts leaves a wallet not done, its why kept, and it is run again', async () => {
    const throws = ['1:offchain', '2:game'];
    const { t, daily, did } = setup({ outside: async (w, part) => {
      const i = throws.indexOf(`${w.id}:${part}`);
      if (i >= 0) { throws.splice(i, 1); throw new Error('file in use'); }
    } });
    const r = await daily.run();
    expect(r).toMatchObject({ left: 2, wallets: [{ id: 1, why: 'file in use' }, { id: 2, why: 'file in use', offchain: SENT }] });
    did.length = 0;
    t.now += 3600;
    const again = await daily.run();
    expect(did).toEqual(['1:offchain', '1:game', '2:game']);
    expect(again.left).toBe(0);
    expect(again.wallets.filter((w) => 'why' in w)).toEqual([]);
  });

  test('turned off during a run, it stops after the wallet in hand', async () => {
    const env = setup();
    env.fns.game = async () => { await env.daily.setOn(false); return PLAYED; };
    await env.daily.run();
    expect(env.did).toEqual(['1:offchain', '1:game']);
  });

  test('a wallet never set up is not in the report', async () => {
    let kept = { minute: 9 * 60 };
    const daily = createDaily({ store: { get: async () => kept, put: async (_, v) => { kept = v; } }, wallets: async () => WALLETS,
      now: () => at(26, 9), runWallet: async (w) => (w.id === 2 ? false : undefined) });
    expect((await daily.run()).wallets.map((w) => w.id)).toEqual([1]);
  });
});

describe('the count and the report are of the wallets in the list now', () => {
  test('a wallet removed with its part unfinished is out of both, and the day is done', async () => {
    const env = setup({ offchain: failing(2).offchain });
    expect((await env.daily.run()).left).toBe(1);
    env.wallets = [WALLETS[0]];
    expect((await env.daily.status()).last).toMatchObject({ left: 0, wallets: [{ id: 1 }] });
    env.t.now += 3600;
    const r = await env.daily.run();
    expect(r).toMatchObject({ ran: true, left: 0 });
    expect(r.wallets.map((w) => w.id)).toEqual([1]);
    expect(await env.daily.run()).toEqual({ ran: false, why: 'not due' });
  });

  test("a wallet given a removed one's id and file is its own: run, and reported as itself", async () => {
    const f = failing(1);
    const env = setup({ offchain: f.offchain });
    await env.daily.run(); // the day stays open for wallet 1
    env.wallets = [WALLETS[0], { id: 2, file: 'b.duckdb', address: '0xc', name: 'New' }];
    expect((await env.daily.status()).last.wallets.map((w) => w.address)).toEqual(['0xa']);
    f.down = false;
    env.did.length = 0;
    env.t.now += 3600;
    const r = await env.daily.run();
    expect(env.did).toEqual(['1:offchain', '2:offchain', '2:game']);
    expect(r.wallets.map((w) => [w.address, w.name])).toEqual([['0xa', null], ['0xc', 'New']]);
  });

  // an app with one wallet has no list, and a page that hasn't read its keys (still loading, another page holding the
  // neuron) doesn't know its address: the one wallet there is
  test("the one wallet, its address not read here: the last run is still its own", async () => {
    const env = setup();
    env.wallets = [WALLETS[0]];
    await env.daily.run();
    env.wallets = [{ ...WALLETS[0], address: undefined }];
    expect((await env.make().status()).last).toMatchObject({ left: 0, wallets: [{ id: 1, address: '0xa', offchain: SENT }] });
  });

  test('one that turns out never set up leaves no entry behind', async () => {
    let calls = 0;
    const t = { now: at(26, 9) };
    let kept = { minute: 9 * 60 };
    const daily = createDaily({ store: { get: async () => kept, put: async (_, v) => { kept = v; } }, wallets: async () => WALLETS,
      now: () => t.now, runWallet: async (w) => {
        if (w.id === 1) return undefined;
        if (!calls++) throw new Error('file in use');
        return false;
      } });
    expect((await daily.run()).left).toBe(1);
    t.now += 3600;
    expect(await daily.run()).toMatchObject({ left: 0, wallets: [{ id: 1 }] });
    expect(await daily.run()).toEqual({ ran: false, why: 'not due' });
  });
});

describe('after a failure, and when next', () => {
  test('it waits before trying again (2, 10, 30 min, then hourly), and answers why it did not run', async () => {
    const { t, daily, did } = setup({ offchain: async () => { throw new Error('down'); } });
    expect((await daily.run()).left).toBe(2);
    const waits = [];
    for (let i = 0; i < 4; i++) {
      const from = t.now;
      expect(await daily.run()).toEqual({ ran: false, why: 'waiting to try again' });
      t.now = (await daily.status()).next;
      waits.push((t.now - from) / 60);
      expect((await daily.run()).left).toBe(2);
    }
    expect(waits).toEqual([2, 10, 30, 60]);
    expect(did.filter((x) => x === '1:game')).toHaveLength(1); // done once
  });

  test("status says when a run would next start: now if due, else the next day's time, never while off", async () => {
    const { t, daily } = setup();
    expect(await daily.status()).toMatchObject({ due: true, next: at(26, 9) });
    await daily.run();
    expect(await daily.status()).toMatchObject({ due: false, next: at(27, 9) });
    t.now = at(27, 8, 59);
    expect((await daily.status()).next).toBe(at(27, 9));
    await daily.setOn(false);
    expect((await daily.status()).next).toBe(null);
  });

  test("a failed run's wait never reaches past the next day's time", async () => {
    const { t, daily } = setup({ offchain: async () => { throw new Error('down'); } });
    t.now = at(27, 8, 59);
    await daily.run(); // the 26th's, waiting 2 min
    expect((await daily.status()).next).toBe(at(27, 9));
    t.now = at(27, 9);
    expect((await daily.run()).ran).toBe(true);
  });
});

// Settings' row shows the run as it is now: it is told when to read it again (main.js)
describe('it says when what it shows has changed', () => {
  /** The status at each telling. */
  const told = (o) => {
    const env = setup(o);
    const seen = [];
    let kept = o?.minute === null ? {} : { minute: 9 * 60 };
    env.daily = createDaily({
      store: { get: async () => structuredClone(kept), put: async (_, v) => { kept = structuredClone(v); } },
      wallets: async () => WALLETS, now: () => env.t.now,
      runWallet: async (w, step) => { await step('offchain', () => env.fns.offchain(w)); },
      onChange: () => { seen.push(env.daily.status()); },
    });
    env.seen = () => Promise.all(seen.splice(0));
    return env;
  };

  test('as a run begins, running, and as it ends, with what it did', async () => {
    const env = told();
    let during;
    env.fns.offchain = async (w) => { during ??= await env.seen(); return SENT; };
    await env.daily.run();
    expect(during.at(-1)).toMatchObject({ running: true, last: null });
    expect((await env.seen()).at(-1)).toMatchObject({ running: false, last: { wallets: [{ id: 1 }, { id: 2 }] } });
  });

  test('after the switch, and when the first prediction saves the time', async () => {
    const env = told({ minute: null });
    await env.daily.predicted();
    expect((await env.seen()).at(-1)).toMatchObject({ time: '09:00' });
    await env.daily.setOn(false);
    expect((await env.seen()).at(-1)).toMatchObject({ on: false });
    await env.daily.setOn(true);
    expect((await env.seen()).at(-1)).toMatchObject({ on: true });
  });
});
