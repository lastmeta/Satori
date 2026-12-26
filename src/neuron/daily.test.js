// The daily run (src/neuron/daily.js): the saved time of day, when today's run is due, every wallet in turn.
import { describe, expect, test } from 'vitest';
import { createDaily, isDue, DAILY } from './daily.js';

const at = (day, h, m = 0) => new Date(2026, 11, day, h, m).getTime() / 1000;
const day = (d) => `2026-12-${String(d).padStart(2, '0')}`;
const WALLETS = [{ id: 1, file: 'a.duckdb', address: '0xa' }, { id: 2, file: 'b.duckdb', address: '0xb' }];
const SENT = { state: 'sent', count: 3 };
const PLAYED = { state: 'sent', count: 1 };

/** A run over `wallets`, its store a Map (kept across `make()`: another page load), its clock `t.now`. */
function setup({ wallets = WALLETS, start = at(26, 9), offchain = async () => SENT, game = async () => PLAYED } = {}) {
  const t = { now: start };
  const kept = new Map();
  const did = [];
  const fns = { offchain, game };
  const make = () => createDaily({
    store: { get: async (k) => structuredClone(kept.get(k)), put: async (k, v) => void kept.set(k, structuredClone(v)) },
    wallets: async () => wallets,
    now: () => t.now,
    runWallet: async (w, step) => {
      for (const part of ['offchain', 'game']) await step(part, () => { did.push(`${w.id}:${part}`); return fns[part](w, t); });
    },
  });
  return { t, kept, did, fns, make, daily: make() };
}

describe('due', () => {
  const s = { minute: 9 * 60, day: day(25) }; // the time saved: 09:00; yesterday's run done

  test('from the saved time of day on, once a day', () => {
    expect(isDue(s, at(26, 8, 59))).toBe(false);
    expect(isDue(s, at(26, 9))).toBe(true);
    expect(isDue(s, at(26, 23))).toBe(true); // late is fine
    expect(isDue({ ...s, day: day(26) }, at(26, 23))).toBe(false); // twice in a day is not
  });

  test("a day's run that could not start is made when the phone next can, and counts as that day's", () => {
    expect(isDue({ ...s, day: day(24) }, at(26, 7))).toBe(true);
    expect(isDue({ ...s, day: day(26) }, at(26, 9))).toBe(false);
  });

  test('a run of today cut off is due whatever the hour', () => {
    expect(isDue({ ...s, run: { day: day(26) } }, at(26, 7))).toBe(true);
  });

  test('not before a first prediction saved the time, and not while off', () => {
    expect(isDue({ minute: null }, at(26, 12))).toBe(false);
    expect(isDue({ ...s, on: false }, at(26, 12))).toBe(false);
  });
});

describe('the time of day', () => {
  test('saved by the first prediction, never moved by a later one; on from the start', async () => {
    const { t, daily } = setup();
    expect(await daily.status()).toMatchObject({ on: true, minute: null, time: null, due: false, last: null });
    t.now = at(26, 14, 5);
    await daily.predicted();
    t.now = at(27, 18);
    await daily.predicted();
    expect(await daily.status()).toMatchObject({ minute: 14 * 60 + 5, time: '14:05', due: true });
  });

  test('a run before any prediction saves it from its own first prediction', async () => {
    const { daily } = setup({ start: at(26, 9, 30) });
    await daily.run();
    expect((await daily.status()).minute).toBe(9 * 60 + 30);
  });

  test('a run that predicted nothing saves no time', async () => {
    const { daily } = setup({ offchain: async () => ({ state: 'none' }), game: async () => ({ state: 'unstaked' }) });
    await daily.run();
    expect((await daily.status()).minute).toBe(null);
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
    expect(did).toEqual(['1:offchain', '1:game', '2:offchain', '2:game']);
    expect(most).toBe(1);
    expect(r).toMatchObject({ ran: true, left: 0, wallets: [
      { id: 1, address: '0xa', offchain: SENT, game: { state: 'manual' }, seconds: 7 },
      { id: 2, address: '0xb', offchain: SENT, game: { state: 'manual' }, seconds: 7 }] });
    expect((await daily.status()).last).toMatchObject({ wallets: r.wallets });
  });

  test('a second call the same day does nothing; the next day it runs again', async () => {
    const { t, daily, did } = setup();
    await daily.run();
    expect(await daily.run()).toMatchObject({ ran: false, why: 'already run today' });
    expect(did).toHaveLength(4);
    t.now = at(27, 9);
    expect((await daily.run()).ran).toBe(true);
    expect(did).toHaveLength(8);
  });

  test('before the time of day, or off, it does not run', async () => {
    const { t, daily, did } = setup();
    await daily.predicted(); // 09:00
    await daily.run();
    t.now = at(27, 8);
    expect(await daily.run()).toMatchObject({ ran: false, why: 'not due' });
    t.now = at(27, 9);
    await daily.setOn(false);
    expect(await daily.run()).toMatchObject({ ran: false, why: 'off' });
    expect(did).toHaveLength(4);
  });

  test('two calls at once are one run', async () => {
    const { daily, did } = setup();
    const [a, b] = await Promise.all([daily.run(), daily.run()]);
    expect(a).toBe(b);
    expect(did).toHaveLength(4);
  });

  test('cut off, it goes on where it stopped: what was done is not done twice', async () => {
    const env = setup();
    let cut = true;
    env.fns.game = (w) => (w.id === 2 && cut ? new Promise(() => {}) : Promise.resolve(PLAYED)); // the page dies here
    void env.daily.run();
    await expect.poll(() => env.did.length).toBe(4);
    cut = false;
    env.did.length = 0;
    const r = await env.make().run(); // the next page load
    expect(env.did).toEqual(['2:game']);
    expect(r).toMatchObject({ ran: true, left: 0, wallets: [{ id: 1, offchain: SENT, game: PLAYED }, { id: 2, offchain: SENT, game: PLAYED }] });
  });

  test("a part that failed for now is tried again, the others are not; one wallet's failure never stops the rest", async () => {
    let down = true;
    const { t, daily, did } = setup({ offchain: async (w) => {
      if (w.id === 1 && down) throw new Error('unreachable');
      return SENT;
    } });
    const r = await daily.run();
    expect(r.left).toBe(1);
    expect(r.wallets[0]).toMatchObject({ offchain: { state: 'not', why: 'unreachable', retry: true }, game: PLAYED });
    expect(r.wallets[1].offchain).toEqual(SENT);
    down = false;
    did.length = 0;
    t.now += 3600;
    expect((await daily.run()).left).toBe(0);
    expect(did).toEqual(['1:offchain']);
  });

  test('turned off during a run, it stops after the wallet in hand', async () => {
    const env = setup();
    env.fns.game = async () => { await env.daily.setOn(false); return PLAYED; };
    await env.daily.run();
    expect(env.did).toEqual(['1:offchain', '1:game']);
  });

  test('a wallet never set up is not in the report', async () => {
    let kept;
    const daily = createDaily({ store: { get: async () => kept, put: async (_, v) => { kept = v; } }, wallets: async () => WALLETS,
      runWallet: async (w) => (w.id === 2 ? false : undefined) });
    expect((await daily.run()).wallets.map((w) => w.id)).toEqual([1]);
  });
});

describe("the open page's own start", () => {
  test('runs when due, and after a failure waits before trying again: 2, 10, 30 min, then hourly', async () => {
    const { t, daily, did, kept } = setup({ offchain: async () => { throw new Error('down'); } });
    expect(daily.auto()).toBeInstanceOf(Promise);
    expect(await daily.auto()).toBe(null); // no time saved yet: nothing is due
    await daily.predicted();
    expect((await daily.auto()).left).toBe(2);
    const waits = [];
    for (let i = 0; i < 4; i++) {
      const from = t.now;
      expect(await daily.auto()).toBe(null);
      t.now = kept.get(DAILY).retryAt;
      waits.push((t.now - from) / 60);
      expect((await daily.auto()).left).toBe(2);
    }
    expect(waits).toEqual([2, 10, 30, 60]);
    expect(did.filter((x) => x === '1:game')).toHaveLength(1); // done once
  });
});
