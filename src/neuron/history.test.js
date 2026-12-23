// Central's history (docs/design/central.md#history-an-addition-beyond-lite):
// the backfill against a mocked fetch through the real client.
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { memoryConn, memoryDb } from '../../test/memory-db.js';
import { openDb } from '../db/index.js';
import { modelDetail } from './models.js';
import { chartOf } from '../ui/drill.js';
import { createCentral } from '../central/index.js';
import { backfillHistory, HISTORY_LIMIT, HISTORY_SPAN_S, HISTORY_CONCURRENCY, HISTORY_RETRY_S, HISTORY_BATCH } from './history.js';
import { cycle } from './index.js';
import { createActivity } from './activity.js';
import { feedOf } from './health.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 }); // DuckDB's wasm starts in the first beforeEach: slow on a busy box

const BASE = 'https://central.test';
const T = 1_792_000_000;
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const alias = { pubkey: '02ab', signCentralLogin: () => 'sig' };
const row = (uuid, at, value, o = {}) => ({ id: 1, stream_uuid: uuid, observed_at: String(at), value: String(value), ts: '2026-10-14T23:00:12', ...o });
const entry = (uuid, name, at, value) => ({ ...row(uuid, at, value), stream: { uuid, name, meta: null } });

/** A central whose history route answers `history(uuid)` (a Response, or a list for 200); counts calls in flight. */
function fakeCentral({ history = () => json(404, { detail: 'Not Found' }), delayMs = 0 } = {}) {
  const f = { calls: [], inFlight: 0, maxInFlight: 0, batch: [], sent: [] };
  f.fetch = vi.fn(async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === '/api/v1/observations/history') {
      f.calls.push(Object.fromEntries(u.searchParams));
      f.inFlight++;
      f.maxInFlight = Math.max(f.maxInFlight, f.inFlight);
      await new Promise((r) => setTimeout(r, delayMs));
      f.inFlight--;
      const r = history(u.searchParams.get('stream_uuid'), u.searchParams);
      return r instanceof Response ? r : json(200, r);
    }
    if (u.pathname === '/api/v1/observations/batch') return json(200, f.batch);
    if (u.pathname === '/api/v1/auth/challenge') return json(200, { challenge: 'c' });
    if (u.pathname === '/api/v1/auth/login') return json(200, { access_token: 't' });
    if (u.pathname === '/api/v1/predictions/batch') {
      const { predictions } = JSON.parse(init.body);
      f.sent.push(predictions);
      return json(200, { total_submitted: predictions.length, successful: predictions.length, failed: 0 });
    }
    return json(404, { detail: 'Not Found' });
  });
  f.central = createCentral({ url: BASE, alias, version: '0', fetch: f.fetch });
  return f;
}

let db;
let clock;
const now = () => clock;
beforeEach(async () => {
  db = await memoryDb();
  clock = T + 0.5;
});
const polled = (uuids, at = T) => db.addObservations(uuids.map((u) => ({ stream_uuid: u, name: u, meta: null, ts: at, value: 100 })));

describe('backfillHistory', () => {
  test('200: up to 1,000 rows per stream since 1,000 h ago, normalized as poll rows, stored older than the newest polled row; a stream again only once a newer row is over an hour past it', async () => {
    await polled(['u-a', 'u-b']);
    const f = fakeCentral({ history: (u) => [row(u, T - 7200.9, 98), row(u, T - 3600, 99, { observed_at: null, ts: new Date((T - 3600) * 1000).toISOString().slice(0, -1) }), row(u, T, 1), row(u, T + 60, 101)] });
    const r = await backfillHistory({ db, central: f.central, now });
    expect(f.calls).toEqual(['u-a', 'u-b'].map((u) => ({ stream_uuid: u, limit: String(HISTORY_LIMIT), since: String(T - HISTORY_SPAN_S) })));
    expect(r).toEqual({ at: T + 0.5, url: BASE, streams: 2, first: 2, rows: 4, left: 0, error: null, retryAt: null });
    expect(await db.get('central_history')).toEqual(r);
    expect(await db.history('u-a')).toEqual([{ ts: T - 7201, value: 98 }, { ts: T - 3600, value: 99 }, { ts: T, value: 100 }]);
    expect(await db.needHistory()).toEqual([]);
    await backfillHistory({ db, central: f.central, now });
    expect(f.calls).toHaveLength(2); // nothing newer: not asked again
    await polled(['u-c'], T + 3600); // a stream first seen later
    await backfillHistory({ db, central: f.central, now });
    expect(f.calls.map((c) => c.stream_uuid)).toEqual(['u-a', 'u-b', 'u-c']);
    await polled(['u-a'], T + 3600); // exactly an hour past what is stored: the rhythm of central's own rows, not a hole
    await backfillHistory({ db, central: f.central, now });
    expect(f.calls).toHaveLength(3);
    await polled(['u-a'], T + 3601);
    expect(await backfillHistory({ db, central: f.central, now })).toMatchObject({ streams: 1, first: 0 });
    expect(f.calls[3]).toMatchObject({ stream_uuid: 'u-a', since: String(T) }); // from where its last fetch left it whole
  });

  test(`at most ${HISTORY_CONCURRENCY} calls at a time`, async () => {
    await polled(Array.from({ length: 11 }, (_, i) => `u-${i}`));
    const f = fakeCentral({ history: (u) => [row(u, T - 3600, 1)], delayMs: 20 });
    const slow = { ...db, addHistories: async (...a) => { await new Promise((r) => setTimeout(r, 30)); return db.addHistories(...a); } };
    expect(await backfillHistory({ db: slow, central: f.central, now })).toMatchObject({ streams: 11, rows: 11 }); // counted across overlapping calls
    expect(f.maxInFlight).toBe(HISTORY_CONCURRENCY);
  });

  test(`few commits: what arrives while one is written goes in the next, at most ${HISTORY_BATCH} streams each; every stream lands`, async () => {
    const uuids = Array.from({ length: 50 }, (_, i) => `u-${String(i).padStart(2, '0')}`);
    await polled(uuids);
    const f = fakeCentral({ history: (u) => [row(u, T - 3600, 1), row(u, T - 7200, 2)], delayMs: 5 });
    const commits = [];
    const slow = { ...db, addHistories: async (list, at) => { commits.push(list.map((x) => x.uuid)); await new Promise((r) => setTimeout(r, 40)); return db.addHistories(list, at); } };
    expect(await backfillHistory({ db: slow, central: f.central, now })).toMatchObject({ streams: 50, rows: 100, left: 0, error: null });
    expect(commits.length).toBeLessThan(15);
    expect(Math.max(...commits.map((c) => c.length))).toBeLessThanOrEqual(HISTORY_BATCH);
    expect(commits.flat().sort()).toEqual(uuids);
    expect(await db.needHistory()).toEqual([]);
  });

  test('onProgress: 0 of n at the start, then each stream in hand, up to n of n', async () => {
    await polled(['u-a', 'u-b', 'u-c']);
    const f = fakeCentral({ history: (u) => (u === 'u-b' ? json(404, { detail: `Stream not found: ${u}` }) : [row(u, T - 3600, 1)]) });
    const seen = [];
    await backfillHistory({ db, central: f.central, now, onProgress: (done, total) => seen.push([done, total]) });
    expect(seen).toEqual([[0, 3], [1, 3], [2, 3], [3, 3]]);
    seen.length = 0;
    await backfillHistory({ db, central: f.central, now, onProgress: (done, total) => seen.push([done, total]) });
    expect(seen).toEqual([]); // nothing to fetch: no progress
  });

  test('a failed write stops the run: the error is returned, the streams not written wait for the next run', async () => {
    await polled(Array.from({ length: 20 }, (_, i) => `u-${String(i).padStart(2, '0')}`));
    const f = fakeCentral({ history: (u) => [row(u, T - 3600, 1)], delayMs: 5 });
    const broken = { ...db, addHistories: async () => { throw new Error('IO Error'); } };
    const r = await backfillHistory({ db: broken, central: f.central, now });
    expect(r).toMatchObject({ streams: 0, rows: 0, left: 20, error: 'IO Error', retryAt: null });
    expect(f.calls.length).toBeLessThan(20);
    expect(await db.needHistory()).toHaveLength(20);
  });

  test('404 "Not Found" (no history route on this central): quiet, no more calls, "unavailable" for a day, then tried again; another central is asked at once', async () => {
    await polled(Array.from({ length: 9 }, (_, i) => `u-${i}`));
    const f = fakeCentral();
    const warn = vi.spyOn(console, 'warn');
    const r = await backfillHistory({ db, central: f.central, now });
    expect(r).toEqual({ at: T + 0.5, url: BASE, streams: 0, first: 0, rows: 0, left: 9, error: 'Satori Service 404: Not Found', retryAt: T + 0.5 + HISTORY_RETRY_S });
    expect(f.calls.length).toBe(HISTORY_CONCURRENCY); // the first ones in flight, nothing after
    expect(warn).not.toHaveBeenCalled();
    clock += HISTORY_RETRY_S - 10;
    await backfillHistory({ db, central: f.central, now });
    expect(f.calls.length).toBe(HISTORY_CONCURRENCY);
    const other = fakeCentral({ history: () => [] });
    const elsewhere = { ...other.central, url: 'https://other.test' }; // another URL (the setting changed): asked at once
    expect((await backfillHistory({ db, central: elsewhere, now })).streams).toBe(9);
    clock += 20;
    await db.resetCentral();
    await polled(['u-0']);
    await backfillHistory({ db, central: f.central, now });
    expect(f.calls.length).toBe(HISTORY_CONCURRENCY + 1);
    warn.mockRestore();
  });

  test('404 "Stream not found" (a stream central deleted, or a uuid it never had): that stream is done, the rest go on, nothing is held', async () => {
    const uuids = Array.from({ length: 12 }, (_, i) => `u-${String(i).padStart(2, '0')}`);
    await polled(uuids);
    const f = fakeCentral({ history: (u) => (u === 'u-01' ? json(404, { detail: `Stream not found: ${u}` }) : [row(u, T - 3600, 2)]) });
    const r = await backfillHistory({ db, central: f.central, now });
    expect(r).toMatchObject({ streams: 12, rows: 11, left: 0, error: null, retryAt: null });
    expect(await db.needHistory()).toEqual([]);
    expect(await db.history('u-01')).toEqual([{ ts: T, value: 100 }]);
    clock += 86_401;
    await backfillHistory({ db, central: f.central, now });
    expect(f.calls).toHaveLength(12); // once each, the missing one included
  });

  test('partial: malformed rows and other streams\' rows are dropped, a short list is fine; a failure stops the run and the rest wait for the next', async () => {
    await polled(['u-a', 'u-b', 'u-c']);
    const f = fakeCentral({ history: (u) => (u === 'u-b' ? json(500, { detail: 'boom' })
      : [row(u, T - 100, 'abc'), row(u, null, 5, { ts: null }), row('u-z', T - 50, 5), row(u, T - 3600, 7), { nonsense: true }, null]) });
    const r = await backfillHistory({ db, central: f.central, now });
    // the three are fetched at once: u-a and u-c land, u-b fails and waits for the next run
    expect(r).toMatchObject({ streams: 2, rows: 2, left: 1, error: 'Satori Service 500: boom', retryAt: null });
    expect(await db.history('u-a')).toEqual([{ ts: T - 3600, value: 7 }, { ts: T, value: 100 }]);
    expect(await db.history('u-z')).toEqual([]);
    expect(await db.needHistory()).toEqual([{ uuid: 'u-b', since: null, newest: T }]);
    const ok = fakeCentral({ history: (u) => [row(u, T - 3600, 7)] });
    expect(await backfillHistory({ db, central: ok.central, now })).toMatchObject({ streams: 1, left: 0, error: null });
  });

  test('not a list: an error, retried next time', async () => {
    await polled(['u-a']);
    const f = fakeCentral({ history: () => json(200, { detail: 'odd' }) });
    expect(await backfillHistory({ db, central: f.central, now })).toMatchObject({ streams: 0, error: 'the Satori Service sent no list of observations' });
    expect(await db.needHistory()).toEqual([{ uuid: 'u-a', since: null, newest: T }]);
  });

  test('never throws (a database failure is logged and returned)', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = { ...db, needHistory: async () => { throw new Error('IO Error'); } };
    expect(await backfillHistory({ db: broken, central: fakeCentral().central, now })).toMatchObject({ error: 'IO Error' });
    error.mockRestore();
  });
});

describe('in the cycle', () => {
  test('backfilled rows never trigger a prediction; the poll\'s new row does, from the whole history', async () => {
    const f = fakeCentral({ history: (u) => Array.from({ length: 40 }, (_, k) => row(u, T - (40 - k) * 3600, 100 + k)).concat(row(u, T + 7200, 999)) });
    // u-old is in the stream list from an earlier poll but not in this batch: its history comes, no forecast
    await db.addObservations([{ stream_uuid: 'u-old', name: 'old', meta: null, ts: T - 200_000, value: 5 }]);
    f.batch = [entry('u-a', 'a', T, 140)];
    const r = await cycle({ db, central: f.central, now, seed: 'id' });
    expect(r.poll).toMatchObject({ streams: 1, new: 1, predicted: 1 });
    expect(f.sent).toEqual([[expect.objectContaining({ stream_uuid: 'u-a' })]]);
    expect((await db.history('u-a')).length).toBe(41); // 40 past rows + the poll's; not the one after it
    expect((await db.history('u-old')).length).toBe(1); // its history is all newer than its newest polled row
    expect(await db.predictions('old')).toEqual([]);
    // the row after the poll's (T + 2 h), which the backfill saw, comes with the next poll: new, so it is forecast
    f.batch = [entry('u-a', 'a', T + 7200, 999)];
    clock += 7200;
    expect((await cycle({ db, central: f.central, now, seed: 'id' })).poll).toMatchObject({ new: 1, predicted: 1 });
    // u-a again from where it was whole (its new row is 2 h past it); u-old has nothing newer: not asked again
    expect(f.calls.map((c) => [c.stream_uuid, c.since])).toEqual([['u-a', String(T - HISTORY_SPAN_S)], ['u-old', String(T - HISTORY_SPAN_S)], ['u-a', String(T)]]);
  });

  test('a history route that 404s never breaks the poll', async () => {
    const f = fakeCentral();
    f.batch = [entry('u-a', 'a', T, 140)];
    const r = await cycle({ db, central: f.central, now, seed: 'id' });
    expect(r.poll).toMatchObject({ new: 1, predicted: 1 });
    expect(r.submit).toMatchObject({ successful: 1 });
    expect(await db.get('central_history')).toMatchObject({ error: 'Satori Service 404: Not Found', retryAt: T + 0.5 + HISTORY_RETRY_S });
  });
});

const H = 3600;
const wave = (i, t) => 100 + i * 3 + 10 * Math.sin((t - T) / (19 * H) + i) + 2 * Math.sin((t - T) / (5 * H));

/**
 * A central whose streams have a row every hour from T - 400 h, as of `clock`: the batch each one's latest, the history
 * as central's route (the newest `limit` observed after `since`, oldest first: central/src/main.py
 * observations_history_get). poll(t): the app open at t. since(): what each history call asked from, since the last ask.
 * down: the history route fails while the batch answers.
 */
function hourly(uuids = ['u-a', 'u-b', 'u-c', 'u-d']) {
  const at = (t) => T + Math.floor((t - T) / H) * H; // the newest row's time at t
  const f = fakeCentral({ history: (u, q) => {
    if (f.down) return json(500, { detail: 'boom' });
    const rows = [];
    for (let t = Math.max(T - 400 * H, at(Number(q.get('since'))) + H); t <= clock; t += H) rows.push(row(u, t, wave(uuids.indexOf(u), t)));
    return rows.slice(-Number(q.get('limit')));
  } });
  f.poll = (t, o) => {
    clock = t + 0.5;
    f.batch = uuids.map((u, i) => entry(u, u, at(t), wave(i, at(t))));
    return cycle({ db, central: f.central, now, seed: 'id', ...o });
  };
  f.since = () => f.calls.splice(0).map((c) => Number(c.since));
  return f;
}
const flat = async () => (await db.streams()).map((r) => r.t2 === r.obs_value);
const historyAt = async () => (await db.streams()).map((r) => r.history_at);
/** The hours stored after `from`, up to `to`, with none missing? */
const whole = async (from, to) => {
  const ts = (await db.history('u-a')).map((r) => r.ts).filter((t) => t > from && t <= to);
  expect(ts).toEqual(Array.from({ length: (to - from) / H }, (_, k) => from + (k + 1) * H));
};
/** The drill-in's history line: how many pieces it is drawn in (a lone point is its own, and draws nothing). */
const pieces = async () => {
  const d = await modelDetail({ db, id: 'u-a', streams: await db.streams() });
  return chartOf(d.outputs[0]).line.split('M').filter(Boolean).length;
};

describe('an app that was closed, and one left open', () => {
  test('back after three days: the hours away are stored, and no forecast is just the latest value', async () => {
    const f = hourly();
    await f.poll(T);
    f.since();
    await f.poll(T + 72 * H);
    expect(f.since()).toEqual([T, T, T, T]);
    await whole(T - 100 * H, T + 72 * H);
    expect(await flat()).toEqual([false, false, false, false]);
    expect(await historyAt()).toEqual(Array(4).fill(T + 72 * H)); // central's time, the newest row's: no device clock
  });

  test('the forecast made before leaving is scored, and the chart has no hole', async () => {
    const f = hourly();
    await f.poll(T);
    await f.poll(T + 72 * H);
    const d = await modelDetail({ db, id: 'u-a', streams: await db.streams() });
    expect(d.outputs[0].outcomes.map((o) => o.ts)).toEqual([T + 25 * H]); // the first row once it was due
    expect(await pieces()).toBe(1);
  });

  test('left open, polling every 11 h: one unbroken chart line', async () => {
    const f = hourly();
    for (const h of [0, 11, 22, 33]) await f.poll(T + h * H);
    await whole(T - 100 * H, T + 33 * H);
    expect(await pieces()).toBe(1);
  });

  test.each([['a right clock', 40], ['a clock 5 h fast', 5 * H]])(
    'a database from before (history_at: the device\'s clock when it fetched; %s) is healed by its next poll, and the gap is asked for once', async (_, skew) => {
      const conn = await memoryConn();
      db = await openDb(conn);
      const f = hourly();
      await f.poll(T);
      await conn.query(`UPDATE streams SET history_at = ${T + skew}`);
      f.since();
      clock = T + 72 * H + 0.5;
      await backfillHistory({ db, central: f.central, now }); // the load, before the poll: nothing newer is stored yet
      expect(f.since()).toEqual([]);
      await f.poll(T + 72 * H);
      expect(f.since()).toEqual([T, T, T, T]); // from its newest row at that fetch, not from the clock then
      await whole(T - 100 * H, T + 72 * H);
      await backfillHistory({ db, central: f.central, now });
      expect(f.since()).toEqual([]);
    });

  test('a database the old app left with a hole (closed, then polled before the update) is healed at its next load', async () => {
    const conn = await memoryConn();
    db = await openDb(conn);
    const f = hourly();
    await f.poll(T);
    await f.poll(T + 72 * H, { backfill: () => {} }); // the old app's return: the poll's row, and no history
    await conn.query(`UPDATE streams SET history_at = ${T + 40}`);
    f.since();
    await backfillHistory({ db, central: f.central, now });
    expect(f.since()).toEqual([T, T, T, T]);
    await whole(T - 100 * H, T + 72 * H);
    await backfillHistory({ db, central: f.central, now });
    expect(f.since()).toEqual([]);
    await f.poll(T + 83 * H);
    expect(f.since()).toEqual(Array(4).fill(T + 72 * H)); // the rhythm's own, never the hole again
  });

  test('back after 60 days: a new app\'s fetch and no more, ending with the newest hours', async () => {
    const f = hourly();
    await f.poll(T);
    f.since();
    const back = T + 60 * 24 * H;
    await f.poll(back);
    expect(f.since()).toEqual(Array(4).fill(back - HISTORY_SPAN_S)); // what a new app asks then
    const ts = (await db.history('u-a')).map((r) => r.ts).filter((t) => t > T);
    expect(ts).toEqual(Array.from({ length: HISTORY_LIMIT }, (_, k) => back - (HISTORY_LIMIT - 1 - k) * H));
    expect(await flat()).toEqual([false, false, false, false]);
  });

  test("back after more than the span, the pass falling between the poll's store and its fetch: asked from the newest row minus the span by central's time, and Home's feed says no History loaded", async () => {
    const f = hourly();
    await f.poll(T);
    f.since();
    const back = T + 60 * 24 * H;
    const fast = () => clock + 5 * H; // this device's clock, 5 h fast
    const activity = createActivity({ db, now: fast });
    await activity.start();
    await f.poll(back, { now: fast, backfill: async () => {
      await db.keepHistorySpan({ span: HISTORY_SPAN_S }); // the hourly pass, on its own timer
      await activity.history(await backfillHistory({ db, central: f.central, now: fast }));
    } });
    expect.soft(f.since()).toEqual(Array(4).fill(back - HISTORY_SPAN_S));
    expect.soft((await db.get('central_history')).first).toBe(0);
    expect.soft(feedOf(activity.rows()).map((x) => x.text).filter((t) => t.startsWith('History'))).toEqual([]);
    await db.keepHistorySpan({ span: HISTORY_SPAN_S }); // the next day's pass: what was held for the fetch goes
    expect((await db.history('u-a')).map((r) => r.ts)).toEqual(Array.from({ length: HISTORY_LIMIT }, (_, k) => back - (HISTORY_LIMIT - 1 - k) * H));
  });

  test('a device clock weeks fast asks for the same hours: what is fetched again is bounded by the newest row, not the clock', async () => {
    const f = hourly(['u-a']);
    await f.poll(T);
    await db.addObservations([{ stream_uuid: 'u-a', name: 'u-a', meta: null, ts: T + 72 * H, value: wave(0, T + 72 * H) }]);
    clock = T + 72 * H + 0.5;
    f.since();
    await backfillHistory({ db, central: f.central, now: () => clock + HISTORY_SPAN_S });
    expect(f.since()).toEqual([T]);
    await whole(T - 100 * H, T + 72 * H);
  });

  test('the history fails while the batch answers: flat as for any closed tab, nothing marked fetched, the next poll fetches it', async () => {
    const f = hourly();
    await f.poll(T);
    const was = await historyAt();
    f.down = true;
    const r = await f.poll(T + 72 * H);
    expect(r.poll).toMatchObject({ new: 4, predicted: 4 });
    expect(r.poll.error).toBeUndefined();
    expect(await flat()).toEqual([true, true, true, true]);
    expect(await historyAt()).toEqual(was);
    expect(await db.needHistory()).toHaveLength(4);
    expect(await db.get('central_history')).toMatchObject({ streams: 0, left: 4, error: 'Satori Service 500: boom', retryAt: null });
    f.down = false;
    f.since();
    await f.poll(T + 83 * H);
    expect(f.since()).toEqual([T, T, T, T]);
    await whole(T - 100 * H, T + 83 * H);
    expect(await flat()).toEqual([false, false, false, false]);
  });

  test('a newer row stored between a stream\'s fetch and its write does not mark the hours between as fetched', async () => {
    const f = hourly(['u-a']);
    await f.poll(T);
    const polledRow = (t) => db.addObservations([{ stream_uuid: 'u-a', name: 'u-a', meta: null, ts: t, value: wave(0, t) }]);
    await polledRow(T + 20 * H);
    clock = T + 20 * H + 0.5;
    const slept = { ...db, addHistories: async (...a) => { await polledRow(T + 50 * H); return db.addHistories(...a); } }; // the device slept in between
    await backfillHistory({ db: slept, central: f.central, now });
    clock = T + 50 * H + 0.5;
    f.since();
    await backfillHistory({ db, central: f.central, now });
    expect(f.since()).toEqual([T + 20 * H]);
    await whole(T - 100 * H, T + 50 * H);
  });
});
