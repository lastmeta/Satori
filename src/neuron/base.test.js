// The Base flow (docs/design/base.md): the daily batch's rules, the schedule,
// stake, claims and sends, against test/fake-satori.js (viem over a custom
// transport) and a Map for the database.
import { forecast } from '../engine/index.js';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { custom, formatEther, formatGwei, parseEther, zeroAddress, NonceTooLowError } from 'viem';
import { publicKey, evmAddress, signDigest } from '../keys/keys.js';
import { fakeSatori, E18 } from '../../test/fake-satori.js';
import { CentralError } from '../central/index.js';
import { UP, DOWN, ROUND_S, HOOK_GAS, USED_NONCE } from '../chain/index.js';
import { orientationFor } from '../chain/streamOrientation.js';
import { createWork } from './work.js';
import { FALLBACK_RPC } from '../chain/config.js';
import {
  PLAYED_BY_HAND,
  createBase, runBatch, stepFor, horizonFor, directionOf, directionFor, nextCheckAt, toPoints, stakeSync, proofState, dropClaimable,
  checkSend, checkVoteAmount, FIRST_CHECK_S, CHECK_EVERY_S, MAX_FEE_GWEI, PROOF_TTL_S, ZERO_ADDRESS, STUCK_S, NEED_WALLET_GAS,
  streamTitle } from './base.js';

const signerOf = (hex) => {
  const secret = Uint8Array.from(hex.match(/../g), (b) => parseInt(b, 16));
  return { evmAddress: evmAddress(publicKey(secret)), signDigest: (h) => signDigest(secret, h) };
};
const alias = signerOf('11'.repeat(32));
const walletKey = signerOf('22'.repeat(32));
const I = alias.evmAddress.toLowerCase();
const V = walletKey.evmAddress.toLowerCase();
const ROUND = 20741;
const H0 = ROUND * 24; // this round's first hour

function memDb(init = {}) {
  const m = new Map(Object.entries(init));
  return { m, get: async (k) => m.get(k), set: async (k, v) => void m.set(k, structuredClone(v)), checkpoint: vi.fn(async () => {}) };
}
const up = (pts) => ({ model: 'test', t1: pts.at(-1).value * 2, t2: pts.at(-1).value * 2, value: pts.at(-1).value * 2, horizon: 86_400 }); // UP

let s, rpc, db, chainOf;
beforeEach(async () => {
  ({ s, rpc } = fakeSatori({ round: ROUND, hour: 9, eth: { [I]: 10n ** 17n, [V]: 10n ** 17n } }));
  s.balance[V] = 100n * E18;
  db = memDb();
  const { createChain } = await import('../chain/index.js');
  const { DEFAULTS } = await import('../chain/config.js');
  chainOf = () => createChain({ config: DEFAULTS, transport: rpc.transport, pollingInterval: 1, settle: { tries: 5, ms: 1 } });
});
const staked = async () => { await chainOf().delegate({ alias, wallet: walletKey }); rpc.sent.length = 0; };
const batchesSent = () => rpc.sent.filter((t) => t.functionName === 'predictMultipleWithPayloads').map((t) => t.args[0]);

describe('rules', () => {
  test('the engine\'s step: 12 h, or the stream\'s cadence when slower (the default stream is daily)', () => {
    expect(stepFor(60)).toBe(43_200);
    expect(stepFor(720)).toBe(43_200);
    expect(stepFor(1440)).toBe(86_400);
    expect(stepFor(0)).toBe(43_200);
  });
  test('the step divides the horizon: n = max(1, floor(horizon / max(12 h, cadence))), step = horizon / n', () => {
    const h = 3600;
    for (const [minutes, step, horizon] of [[90, 12 * h, 24 * h], [13 * 60, 24 * h, 24 * h], [18 * 60, 24 * h, 24 * h],
      [24 * 60, 24 * h, 24 * h], [48 * 60, 48 * h, 48 * h], [60, 12 * h, 24 * h], [12 * 60, 12 * h, 24 * h]]) {
      expect([stepFor(minutes), horizonFor(minutes)], `${minutes} min`).toEqual([step, horizon]);
      // the engine then forecasts exactly at the horizon (13 h gave 26 h, 15 h 30 h, 18 h 18 h)
      const pts = Array.from({ length: 300 }, (_, i) => ({ ts: 1_750_000_000 + i * minutes * 60, value: 100 + Math.sin(i) }));
      expect(forecast(pts, { step: stepFor(minutes), horizon: horizonFor(minutes) }).horizon, `${minutes} min`).toBe(horizon);
    }
  });
  test('the horizon: one cadence ahead, at least the 24 h the round scores', () => {
    expect(horizonFor(60)).toBe(86_400); // hourly: 12 h steps, 2 of them
    expect(horizonFor(1440)).toBe(86_400); // daily (the default stream): 24 h steps, 1 of them
    expect(horizonFor(2880)).toBe(172_800); // every two days: one cadence
    expect(horizonFor(0)).toBe(86_400);
  });
  test('direction as Lite\'s direction_from: UP above the latest, else DOWN (a tie is DOWN)', () => {
    expect([directionOf(2, 1), directionOf(1, 1), directionOf(0.5, 1)]).toEqual([UP, DOWN, DOWN]);
  });
  test('the tie rule: a forecast equal to the latest follows the stream\'s last move; flat stays DOWN', () => {
    const hist = (...v) => v.map((value, i) => ({ hour: i, value: BigInt(value) }));
    // not a tie: the forecast decides, as before
    expect(directionFor(12, hist(5, 9, 10))).toEqual({ direction: UP, rule: 'forecast' });
    expect(directionFor(8, hist(5, 9, 10))).toEqual({ direction: DOWN, rule: 'forecast' });
    expect(directionFor(8, hist(15, 12, 10))).toEqual({ direction: DOWN, rule: 'forecast' }); // a down move does not overrule a forecast
    // a tie: the most recent change in the history; repeats after it do not count
    expect(directionFor(10, hist(5, 9, 10))).toEqual({ direction: UP, rule: 'last-move' });
    expect(directionFor(10, hist(15, 12, 10))).toEqual({ direction: DOWN, rule: 'last-move' });
    expect(directionFor(10, hist(3, 12, 10, 10, 10))).toEqual({ direction: DOWN, rule: 'last-move' }); // 12 → 10, then flat
    expect(directionFor(10, hist(20, 7, 10, 10))).toEqual({ direction: UP, rule: 'last-move' });
    expect(directionFor(-3, hist(0, -5, -3))).toEqual({ direction: UP, rule: 'last-move' }); // a named stream's signed counter
    // exact on int232 values beyond 2^53: 59058240589371161 is one above 59058240589371160
    expect(directionFor(59058240589371161, hist('59058240589371160', '59058240589371161'))).toEqual({ direction: UP, rule: 'last-move' });
    // a tie with no change at all: DOWN, the last fallback
    expect(directionFor(10, hist(10, 10, 10))).toEqual({ direction: DOWN, rule: 'flat' });
    expect(directionFor(10, hist(10))).toEqual({ direction: DOWN, rule: 'flat' });
  });
  test('the next check: the next round\'s start + 1 min on the chain\'s clock, at most an hour away', () => {
    const chainTime = ROUND * ROUND_S + 23.5 * 3600; // 23:30 on the chain
    expect(nextCheckAt({ now: 1000, chainTime })).toBe(1000 + 1800 + 60);
    expect(nextCheckAt({ now: 1000, chainTime: ROUND * ROUND_S + 9 * 3600 })).toBe(1000 + CHECK_EVERY_S);
    expect(nextCheckAt({ now: 1000, chainTime: null })).toBe(1000 + CHECK_EVERY_S);
    // a batch sent and not mined: looked at again STUCK_S after it was sent (at least a minute from now)
    expect(nextCheckAt({ now: 1000, chainTime: null, pendingAt: 900 })).toBe(900 + STUCK_S);
    expect(nextCheckAt({ now: 1000, chainTime: null, pendingAt: 0 })).toBe(1000 + 60);
  });
  test('registry history → points: hours to seconds, int232 → number', () => {
    expect(toPoints([{ hour: 10, value: 5n * E18 }])).toEqual([{ ts: 36_000, value: 5e18 }]);
  });
});

describe('staking in sync (the token-hook bug: docs/issues/token-hook-gas-estimate.md)', () => {
  const wallet = '0x' + 'aa'.repeat(20);
  const other = '0x' + 'bb'.repeat(20);
  test('the alias accepts only this wallet, so its power must equal the wallet\'s SATORI: equal is in sync, under is out', () => {
    const base = { staked: 'alias', allowedDelegator: wallet.toUpperCase().replace('0X', '0x'), wallet, power: 100n * E18, balance: 100n * E18 };
    expect(stakeSync(base)).toEqual({ inSync: true, shortfall: null });
    expect(stakeSync({ ...base, balance: 100n * E18 + 1n })).toEqual({ inSync: false, shortfall: '0.000000000000000001' }); // 1 wei, no hook
    expect(stakeSync({ ...base, power: 200n * E18 })).toEqual({ inSync: true, shortfall: null }); // over: unstaking still works
  });
  test('not checked (null): other stakers are possible (another allowed staker, or anyone), not staked here, or not read', () => {
    const base = { staked: 'alias', allowedDelegator: wallet, wallet, power: 1n, balance: 2n };
    expect(stakeSync({ ...base, allowedDelegator: other })).toEqual({ inSync: null, shortfall: null });
    expect(stakeSync({ ...base, allowedDelegator: zeroAddress })).toEqual({ inSync: null, shortfall: null }); // open to anyone
    expect(stakeSync({ ...base, staked: 'none' })).toEqual({ inSync: null, shortfall: null });
    expect(stakeSync({ ...base, power: null })).toEqual({ inSync: null, shortfall: null });
  });
});

describe("the Satori Service's reward drop, before it is claimed", () => {
  const entry = { root: '0xd97c', address: '0xda47', amountWei: '3618509550000000000', amount: 3.61850955, proof: ['0x' + 'ab'.repeat(32)] };
  test("central's answer, or its 404s: an entry, no drop published, not in the drop, or a central without the route (unknown)", () => {
    expect(proofState({ entry })).toEqual({ state: 'ok', amountWei: 3618509550000000000n, proof: entry.proof, root: '0xd97c' });
    expect(proofState({ error: new CentralError(404, 'no reward drop has been published yet') })).toEqual({ state: 'none' });
    expect(proofState({ error: new CentralError(404, '0xda47 is not in the current drop (nothing to claim, …)') })).toEqual({ state: 'not-in' });
    expect(proofState({ error: new CentralError(404, 'Not Found') })).toMatchObject({ state: 'unknown', missing: true }); // prod on main
    expect(proofState({ error: new CentralError(0, 'network') })).toMatchObject({ state: 'unknown', missing: false });
    expect(proofState({ entry: { amountWei: 'x' } })).toMatchObject({ state: 'unknown' }); // not an amount
  });
  test('claimable = max(0, the entitlement − alreadyMintedTo): none claimed, part, all, over; 0 with no entry; null when unknown', () => {
    const ok = proofState({ entry });
    expect(dropClaimable(ok, 0n)).toBe(3618509550000000000n);
    expect(dropClaimable(ok, 1618509550000000000n)).toBe(2n * E18); // partly claimed (a reserve that paid part)
    expect(dropClaimable(ok, 3618509550000000000n)).toBe(0n); // claimed in full
    expect(dropClaimable(ok, 5n * E18)).toBe(0n); // an older, bigger drop claimed: never negative
    expect(dropClaimable({ state: 'none' }, 0n)).toBe(0n);
    expect(dropClaimable({ state: 'not-in' }, 7n)).toBe(0n);
    expect(dropClaimable({ state: 'unknown', missing: true }, 0n)).toBeNull(); // not 0: this central does not say
    expect(dropClaimable(ok, null)).toBeNull(); // alreadyMintedTo not read
    expect(dropClaimable(null, 0n)).toBeNull();
  });
});

describe('the daily batch', () => {
  test('not staked: skipped, nothing sent', async () => {
    const r = await runBatch({ chain: chainOf(), alias, db });
    expect(r).toEqual({ at: ROUND * ROUND_S + 9 * 3600, round: ROUND, skip: 'unstaked', skipped: 'nothing staked with this app' });
    expect(rpc.sent).toHaveLength(0);
  });

  test('staked: the default stream with the engine (naive on two points: a tie, its last move up → UP), one tx, persisted after the receipt', async () => {
    await staked();
    const r = await runBatch({ chain: chainOf(), alias, db });
    expect(batchesSent()).toEqual([[{ gameId: 1, payload: '0x01' }]]); // DOWN under Lite's rule
    const batch = { round: ROUND, at: ROUND * ROUND_S + 9 * 3600, hash: rpc.sent[0].hash, dropped: [],
      // latest: the registry's int232, exact; forecast: the engine's at the horizon, as an integer (both decimal strings, as JSON keeps them)
      games: [{ streamId: 1, gameId: 1, named: false, cadenceMinutes: 1440, direction: UP, rule: 'last-move', model: 'naive', latest: '59058240589371161',
        forecast: '59058240589371160', horizon: 86_400, step: 86_400, score: null, persist: null, tests: 0 }] };
    expect(r).toEqual({ at: batch.at, round: ROUND, sent: batch });
    expect(db.m.get('base_last_batch')).toEqual(batch);
    expect(db.m.get('base_pending_batch')).toBe(null);
    expect(db.checkpoint).toHaveBeenCalled();
    expect(await runBatch({ chain: chainOf(), alias, db })).toMatchObject({ skipped: 'already predicted this round' });
    expect(rpc.sent).toHaveLength(1);
  });

  test("a price stream read upside down (a Uniswap tick): the batch forecasts the tick and sends the tick's direction, as ever; its pool's pair is kept for what is shown", async () => {
    await staked();
    s.streams[77] = { game: 77, named: false, cadence: 60, history: [{ hour: H0, value: 290000n }, { hour: H0 + 1, value: 290116n }],
      display: { decimals: 0, unit: 'tick', label: 'Uniswap V3 TWAP tick' }, pool: true };
    s.weights[77] = 1n;
    expect(orientationFor(77).isTick).toBe(false);
    const r = await runBatch({ chain: chainOf(), alias, db, forecast: up });
    expect(batchesSent()[0]).toContainEqual({ gameId: 77, payload: '0x01' }); // the tick's forecast above its latest: UP, what the chain scores
    expect(r.sent.games.find((g) => g.streamId === 77)).toMatchObject({ direction: UP, rule: 'forecast', latest: '290116', forecast: '580232', decimals: 0 });
    expect(orientationFor(77)).toMatchObject({ inverted: true, unitLabel: 'USDC per SATORI' });
  });

  test('played by hand (the Game tab): the calls are worked out as always, nothing is sent', async () => {
    await staked();
    const r = await runBatch({ chain: chainOf(), alias, db, manual: true });
    expect(r).toMatchObject({ round: ROUND, skipped: PLAYED_BY_HAND, games: [{ gameId: 1, direction: UP, model: 'naive' }], dropped: [] });
    expect(rpc.sent).toHaveLength(0);
    expect(db.m.get('base_last_batch')).toBeUndefined();
  });

  test('a stream with no values yet (a Sentiment stream on a new deployment): predicted anyway, DOWN; the contract records its first value', async () => {
    await staked();
    s.streams[2] = { game: 2, named: true, cadence: 60, history: [], pulls: true }; // records its first value when predicted
    s.streams[3] = { game: 3, named: false, cadence: 1440, history: [] }; // a price stream with none: the contract refuses it
    Object.assign(s.weights, { 2: 1n, 3: 1n }); // voted for: eligible
    const r = await runBatch({ chain: chainOf(), alias, db });
    expect(r.sent.games.map((g) => [g.gameId, g.direction, g.rule])).toEqual([[1, UP, 'last-move'], [2, DOWN, 'no-history']]);
    expect(r.sent.dropped).toEqual([expect.objectContaining({ gameId: 3, error: 'EmptyStream' })]);
    expect(s.streams[2].history).toHaveLength(1);
  });

  test('report: nothing for a check with nothing to do; checking the games, sending, waiting for Base, in order', async () => {
    const seen = [];
    const report = (...a) => seen.push(a.join(' '));
    await runBatch({ chain: chainOf(), alias, db, report });
    expect(seen).toEqual([]); // not staked: a quick skip, nothing to show
    await staked();
    await runBatch({ chain: chainOf(), alias, db, report });
    expect(seen).toEqual(['check', 'send', 'confirm']);
    seen.length = 0;
    await runBatch({ chain: chainOf(), alias, db, report });
    expect(seen).toEqual([]); // already predicted
  });

  test('each game is simulated alone: a stale one is dropped and the rest go (Lite sinks the whole batch)', async () => {
    await staked();
    s.streams[3] = { game: 13, named: false, cadence: 60, history: [{ hour: H0 + 1, value: 10n }, { hour: H0 + 2, value: 11n }] };
    s.streams[4] = { game: 14, named: false, cadence: 60, history: [{ hour: H0 + 1, value: 7n }] };
    s.deadGames[14] = 'StaleValue';
    s.weights[13] = E18;
    s.weights[14] = E18;
    const r = await runBatch({ chain: chainOf(), alias, db, forecast: up });
    expect(batchesSent()).toEqual([[{ gameId: 1, payload: '0x01' }, { gameId: 13, payload: '0x01' }]]);
    expect(r.sent.dropped).toEqual([expect.objectContaining({ streamId: 4, gameId: 14, error: 'StaleValue' })]);
  });

  test('a named game predicted late yesterday is played again today: once a round, no 24-hour wait (M22 reverted, live since D8)', async () => {
    await staked();
    s.streams[5] = { game: 15, named: true, cadence: 60, history: [{ hour: H0 + 1, value: 3n }] };
    s.weights[15] = E18;
    s.lastPred[`${I}:15`] = H0 - 2; // 22:00 yesterday; now 09:00
    await runBatch({ chain: chainOf(), alias, db, forecast: up });
    expect(batchesSent()).toEqual([[{ gameId: 1, payload: '0x01' }, { gameId: 15, payload: '0x01' }]]);
  });

  test('each stream is forecast at its horizon: a daily one in one 24 h step, an hourly one in two 12 h steps; the direction from that value', async () => {
    await staked();
    s.streams[3] = { game: 13, named: false, cadence: 60, history: [{ hour: H0 + 1, value: 10n }] };
    s.weights[13] = E18;
    const calls = [];
    // t2 says UP, the value at the horizon says DOWN: the direction must follow the value
    const fake = (pts, o) => (calls.push(o), { model: 'test', t1: 0, t2: pts.at(-1).value * 2, value: pts.at(-1).value / 2, horizon: o.horizon });
    const r = await runBatch({ chain: chainOf(), alias, db, forecast: fake });
    expect(calls).toEqual([{ step: 86_400, horizon: 86_400 }, { step: 43_200, horizon: 86_400 }]); // stream 1 is daily (1440 min)
    expect(batchesSent()).toEqual([[{ gameId: 1, payload: '0x02' }, { gameId: 13, payload: '0x02' }]]);
    expect(r.sent.games.map((g) => [g.gameId, g.forecast, g.horizon, g.rule])).toEqual([[1, expect.any(String), 86_400, 'forecast'], [13, '5', 86_400, 'forecast']]);
  });

  test('a tie on a flat stream (no change in its history) is DOWN, and the batch says which rule decided', async () => {
    await staked();
    s.streams[3] = { game: 13, named: false, cadence: 60, history: [{ hour: H0 - 1, value: 10n }, { hour: H0, value: 10n }] };
    s.weights[13] = E18;
    const r = await runBatch({ chain: chainOf(), alias, db });
    expect(batchesSent()).toEqual([[{ gameId: 1, payload: '0x01' }, { gameId: 13, payload: '0x02' }]]);
    expect(r.sent.games.map((g) => [g.gameId, g.model, g.direction, g.rule])).toEqual([[1, 'naive', UP, 'last-move'], [13, 'naive', DOWN, 'flat']]);
  });

  test('each game keeps its step and, from the engine\'s backtest, its median error and no change\'s (the Models tab\'s)', async () => {
    await staked();
    s.streams[3] = { game: 13, named: false, cadence: 60, history: Array.from({ length: 200 }, (_, k) => ({ hour: H0 - 199 + k, value: BigInt(1000 + (k % 7) * 3 + k) })) };
    s.weights[13] = E18;
    const r = await runBatch({ chain: chainOf(), alias, db });
    const g13 = r.sent.games.find((g) => g.gameId === 13);
    expect(g13).toMatchObject({ model: 'bar1', step: 43_200, horizon: 86_400, score: expect.any(Number), persist: expect.any(Number),
      tests: expect.any(Number) });
    expect(db.m.get('base_last_batch').games.find((g) => g.gameId === 13)).toEqual(g13);
    // naive: nothing tested, and said so (a game with no `tests` is from a batch before they were kept: the training pass's)
    expect(r.sent.games.find((g) => g.gameId === 1)).toMatchObject({ model: 'naive', score: null, persist: null, tests: 0 });
  });

  test('a game without voting weight (anyone\'s new stream) is not in the batch at all', async () => {
    await staked();
    for (let i = 10; i < 20; i++) s.streams[i] = { game: i + 100, named: false, cadence: 60, history: [{ hour: H0, value: 1000n }] };
    await runBatch({ chain: chainOf(), alias, db });
    expect(batchesSent()).toEqual([[{ gameId: 1, payload: '0x01' }]]);
  });

  test('nothing passes: no transaction, the reasons listed', async () => {
    await staked();
    s.deadGames[1] = 'EmptyStream';
    const r = await runBatch({ chain: chainOf(), alias, db });
    expect(r).toMatchObject({ round: ROUND, skipped: 'no game passes its simulation', dropped: [{ gameId: 1, error: 'EmptyStream' }] });
    expect(rpc.sent).toHaveLength(0);
    expect(db.m.has('base_last_batch')).toBe(false);
  });

  test('the round of a batch is its block\'s (a send at 23:59:59 can land in the next round)', async () => {
    const chain = {
      batchState: async () => ({ round: ROUND, chainTime: (ROUND + 1) * ROUND_S - 1, power: 1n, predicted: 0 }),
      streams: async () => [{ streamId: 1, gameId: 1, named: false, cadenceMinutes: 1440 }],
      history: async () => [{ hour: 1, value: 5n }],
      simulateGame: async () => null,
      fees: async () => ({ maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }),
      sendBatch: async () => ({ hash: '0xh', at: (ROUND + 1) * ROUND_S + 1, blockNumber: 1 }),
    };
    const r = await runBatch({ chain, alias, db });
    expect(r).toMatchObject({ round: ROUND + 1, sent: { round: ROUND + 1, hash: '0xh' } });
  });

  test('a failed send is shown and stores no batch', async () => {
    const chain = {
      batchState: async () => ({ round: ROUND, chainTime: 100, power: 1n, predicted: 0 }),
      streams: async () => [{ streamId: 1, gameId: 1, named: false, cadenceMinutes: 1440 }],
      history: async () => [{ hour: 1, value: 5n }],
      simulateGame: async () => null,
      fees: async () => ({ maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }),
      sendBatch: async () => { throw new Error('boom'); },
    };
    expect(await runBatch({ chain, alias, db })).toMatchObject({ error: 'boom' });
    expect(db.m.has('base_last_batch')).toBe(false);
  });

  test("refused for its nonce, the count read from before the alias's last send (#help, 2026-12-28): the check once more, and the batch goes at the next", async () => {
    await staked(); // the alias's two steps, sent by the page before this one
    rpc.state.behind = 1;
    const r = await runBatch({ chain: chainOf(), alias, db });
    expect(r).toMatchObject({ round: ROUND, sent: { round: ROUND } });
    expect(rpc.sent.map((t) => [t.functionName, t.nonce, t.status])).toEqual([['predictMultipleWithPayloads', 2, true]]);
    expect(db.m.get('base_last_batch')).toMatchObject({ hash: r.sent.hash });
  });
  describe('a send refused for its nonce', () => {
    const refusal = () => new Error(USED_NONCE, { cause: new NonceTooLowError({ nonce: 58 }) }); // as the chain module throws it
    const stub = ({ predicted = [0], refuse }) => {
      const calls = { state: 0, sends: 0 };
      return { calls,
        batchState: async () => ({ round: ROUND, chainTime: 100, power: 1n, predicted: predicted[Math.min(calls.state++, predicted.length - 1)] }),
        streams: async () => [{ streamId: 1, gameId: 1, named: false, cadenceMinutes: 1440 }],
        history: async () => [{ hour: 1, value: 5n }],
        simulateGame: async () => null,
        fees: async () => ({ maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }),
        sendBatch: async () => { if (calls.sends++ < refuse) throw refusal(); return { hash: '0xh', at: ROUND * ROUND_S + 100, blockNumber: 1 }; } };
    };
    test('the check runs once more and sends', async () => {
      const chain = stub({ refuse: 1 });
      expect(await runBatch({ chain, alias, db })).toMatchObject({ round: ROUND, sent: { hash: '0xh' } });
      expect(chain.calls).toEqual({ state: 2, sends: 2 });
    });
    test("the round predicted meanwhile (this wallet's app on another device, the same alias): said as that, nothing more sent", async () => {
      const chain = stub({ predicted: [0, 1], refuse: 1 });
      expect(await runBatch({ chain, alias, db })).toMatchObject({ round: ROUND, skipped: 'already predicted this round' });
      expect(chain.calls).toEqual({ state: 2, sends: 1 });
    });
    test('refused again: the error in a line, no third send; the next check starts anew', async () => {
      const chain = stub({ refuse: 2 });
      expect(await runBatch({ chain, alias, db })).toEqual({ at: 100, error: USED_NONCE });
      expect(chain.calls).toEqual({ state: 2, sends: 2 });
      expect(db.m.has('base_last_batch')).toBe(false);
      expect(await runBatch({ chain, alias, db })).toMatchObject({ sent: { hash: '0xh' } });
    });
  });

  test('the hash is kept as soon as the batch is sent: the next check waits for it instead of sending again', async () => {
    await staked();
    rpc.state.mine = false; // sent, not mined: the tab may close here
    const first = runBatch({ chain: chainOf(), alias, db });
    await vi.waitFor(() => expect(db.m.get('base_pending_batch')).toMatchObject({ round: ROUND, hash: expect.any(String) }));
    const { hash } = db.m.get('base_pending_batch');
    const seen = [];
    const again = await runBatch({ chain: chainOf(), alias, db, pendingWaitMs: 50, report: (st) => seen.push(st) });
    expect(again).toMatchObject({ round: ROUND, skipped: `waiting for the batch already sent (${hash})` });
    expect(seen).toEqual(['confirm']); // waiting for Base to confirm the one sent
    expect(rpc.sent).toHaveLength(1); // no second send
    rpc.release();
    const took = vi.fn();
    const done = await runBatch({ chain: chainOf(), alias, db, pendingWaitMs: 50, took });
    expect(done).toMatchObject({ round: ROUND, sent: { round: ROUND, hash, games: [{ gameId: 1 }] } });
    expect(took).not.toHaveBeenCalled(); // this round's: the check's own result
    expect(db.m.get('base_last_batch')).toMatchObject({ hash });
    expect(db.m.get('base_pending_batch')).toBe(null);
    await first;
    expect(rpc.sent).toHaveLength(1);
  });

  test('a batch that waited is found mined in a later round: taken in and told, and the check goes on to this round\'s', async () => {
    await staked();
    rpc.state.mine = false; // sent, and the tab closed before its receipt
    expect(await runBatch({ chain: chainOf(), alias, db, sendWaitMs: 50, now: () => 1000 })).toMatchObject({ round: ROUND, pendingAt: 1000 });
    const { hash } = db.m.get('base_pending_batch');
    rpc.release(); // mined that round
    rpc.state.mine = true;
    rpc.setTime(rpc.now + 86400); // opened again the next day
    const took = [];
    const done = await runBatch({ chain: chainOf(), alias, db, now: () => 90000, took: (r) => took.push(r) });
    expect(took).toMatchObject([{ round: ROUND, sent: { round: ROUND, hash }, sentAt: 1000 }]);
    expect(done).toMatchObject({ round: ROUND + 1, sent: { round: ROUND + 1, games: [{ gameId: 1 }] } });
    expect(done.sentAt).toBeUndefined(); // sent by this check
    expect(batchesSent()).toHaveLength(2);
    expect(db.m.get('base_last_batch')).toMatchObject({ round: ROUND + 1, hash: done.sent.hash });
    expect(db.m.get('base_pending_batch')).toBe(null);
  });

  test('a batch that waited is found mined and the round cannot be read: the check ends at the batch, never an error', async () => {
    db.m.set('base_pending_batch', { round: ROUND - 1, hash: '0xab', games: [], dropped: [], nonce: 1, sentAt: 1000 });
    const chain = { minedAny: async () => ({ status: 'success', hash: '0xab', at: (ROUND - 1) * ROUND_S + 5 }),
      batchState: async () => { throw new Error('rpc down'); } };
    const took = vi.fn();
    expect(await runBatch({ chain, alias, db, took })).toMatchObject({ round: ROUND - 1, sent: { hash: '0xab' }, sentAt: 1000 });
    expect(took).not.toHaveBeenCalled();
    expect(db.m.get('base_pending_batch')).toBe(null);
  });

  test('a batch that never mines (the review, 2026-10-19): after 10 min its nonce is checked; still pending, it is sent again with the same nonce and a higher fee; then it mines', async () => {
    await staked(); // the alias's two transactions: the batch is its nonce 2
    rpc.state.mine = false; // Base stops mining it
    let t = 1000;
    const run = (o = {}) => runBatch({ chain: chainOf(), alias, db, now: () => t, pendingWaitMs: 20, sendWaitMs: 50, ...o });
    const first = await run();
    expect(first).toMatchObject({ round: ROUND, skipped: expect.stringMatching(/^waiting for the batch already sent \(0x/), pendingAt: 1000 });
    const p = db.m.get('base_pending_batch');
    expect(p).toMatchObject({ round: ROUND, nonce: 2, sentAt: 1000, gas: expect.stringMatching(/^\d+$/),
      fees: { maxFeePerGas: expect.stringMatching(/^\d+$/), maxPriorityFeePerGas: expect.stringMatching(/^\d+$/) } });
    t = 1000 + STUCK_S - 1; // under 10 min: it waits
    expect(await run()).toMatchObject({ skipped: `waiting for the batch already sent (${p.hash})`, pendingAt: 1000 });
    expect(batchesSent()).toHaveLength(1);

    t = 1000 + STUCK_S; // 10 min, and the nonce is still pending: sent again, the same nonce, both fees up a quarter
    const seen = [];
    const r = await run({ report: (x) => seen.push(x) });
    expect(r).toMatchObject({ round: ROUND, pendingAt: t, stuck: { at: t, replaced: 1, fee: expect.any(String) },
      skipped: expect.stringMatching(/^stuck: retrying with a higher fee \([\d.]+ gwei\)$/) });
    expect(seen).toEqual(['confirm', 'send', 'confirm']);
    const [a, b] = rpc.sent.filter((x) => x.functionName === 'predictMultipleWithPayloads');
    expect([b.nonce, a.replaced, b.args]).toEqual([a.nonce, true, a.args]); // the same batch, replacing the first
    expect(b.maxFeePerGas * 4n).toBeGreaterThanOrEqual(a.maxFeePerGas * 5n);
    expect(b.maxPriorityFeePerGas * 4n).toBeGreaterThanOrEqual(a.maxPriorityFeePerGas * 5n);
    expect(db.m.get('base_pending_batch')).toMatchObject({ hash: b.hash, hashes: [a.hash, b.hash], nonce: 2, sentAt: t, stuck: { replaced: 1 } });

    rpc.release(); // Base mines again: the replacement
    expect(await run()).toMatchObject({ round: ROUND, sent: { round: ROUND, hash: b.hash, games: [{ gameId: 1 }] } });
    expect(db.m.get('base_pending_batch')).toBe(null);
    expect(db.m.get('base_last_batch')).toMatchObject({ hash: b.hash });
    expect(s.predicted[`${I}:${ROUND}`]).toBe(1);
  });

  test('a stuck batch whose higher fee would pass the max fee: not sent again; it says so and waits for the usual checks', async () => {
    await staked();
    rpc.state.mine = false;
    let t = 1000;
    await runBatch({ chain: chainOf(), alias, db, now: () => t, sendWaitMs: 50 });
    const p = db.m.get('base_pending_batch');
    t += STUCK_S;
    const ceiling = BigInt(p.fees.maxFeePerGas); // the ceiling is what it pays now: a quarter more is past it
    const r = await runBatch({ chain: chainOf(), alias, db, now: () => t, pendingWaitMs: 20, maxFeeWei: ceiling });
    expect(r).toMatchObject({ round: ROUND, stuck: { ceiling: true, fee: expect.any(String), max: String(Number(formatGwei(ceiling)).toPrecision(3) * 1) },
      skipped: expect.stringMatching(/^stuck: a higher fee \([\d.]+ gwei\) would pass the max fee \([\d.]+ gwei\); raise it in Settings$/) });
    expect(r.pendingAt).toBeUndefined(); // no quick re-check: the hourly one, or the next round's
    expect(batchesSent()).toHaveLength(1);
    expect(db.m.get('base_pending_batch')).toMatchObject({ hash: p.hash, stuck: { ceiling: true } });
  });

  test("a stuck batch's nonce used by another transaction: let go, and this round's batch sent fresh", async () => {
    await staked();
    rpc.state.mine = false;
    let t = 1000;
    await runBatch({ chain: chainOf(), alias, db, now: () => t, sendWaitMs: 50 });
    const p = db.m.get('base_pending_batch');
    // another wallet with the alias's key sends at the same nonce, higher fees: it takes the nonce
    const { createWalletClient } = await import('viem');
    const { privateKeyToAccount } = await import('viem/accounts');
    const { baseSepolia } = await import('viem/chains');
    const w = createWalletClient({ account: privateKeyToAccount(`0x${'11'.repeat(32)}`), chain: baseSepolia, transport: rpc.transport });
    await w.sendTransaction({ to: '0x' + '33'.repeat(20), value: 1n, nonce: p.nonce, gas: 21000n,
      maxFeePerGas: BigInt(p.fees.maxFeePerGas) * 2n, maxPriorityFeePerGas: BigInt(p.fees.maxPriorityFeePerGas) * 2n });
    rpc.release();
    rpc.state.mine = true;
    t += STUCK_S;
    const r = await runBatch({ chain: chainOf(), alias, db, now: () => t, pendingWaitMs: 20 });
    expect(r).toMatchObject({ round: ROUND, sent: { round: ROUND } });
    expect(r.sent.hash).not.toBe(p.hash);
    expect(batchesSent()).toHaveLength(2);
  });

  test('a pending batch from an earlier round that never mined is let go', async () => {
    await staked();
    db.m.set('base_pending_batch', { round: ROUND - 1, hash: '0x' + '12'.repeat(32), games: [], dropped: [] });
    const r = await runBatch({ chain: chainOf(), alias, db, pendingWaitMs: 50 });
    expect(r).toMatchObject({ round: ROUND, sent: { round: ROUND } });
  });

  test('the spending ceiling: a max fee above it skips to the next check, and says why', async () => {
    await staked();
    rpc.state.tip = 3n * 10n ** 9n; // 3 gwei
    rpc.state.baseFee = 0n;
    const r = await runBatch({ chain: chainOf(), alias, db, maxFeeWei: 2n * 10n ** 9n });
    expect(r).toMatchObject({ round: ROUND, skipped: 'gas above the ceiling: a max fee of 3 gwei > 2 gwei; the next check tries again' });
    expect(rpc.sent).toHaveLength(0);
    rpc.state.tip = 10n ** 6n; // Base's usual 0.001 gwei
    expect(await runBatch({ chain: chainOf(), alias, db, maxFeeWei: 2n * 10n ** 9n })).toMatchObject({ sent: { round: ROUND } });
    expect(MAX_FEE_GWEI).toBe(2);
  });

  test('an RPC failure is an error for this check, not a dropped game', async () => {
    await staked();
    rpc.state.down = true;
    expect(await runBatch({ chain: chainOf(), alias, db })).toMatchObject({ error: expect.any(String) });
  });
});

describe('createBase', () => {
  let wallet = null;
  let central;
  let base;
  const at = { t: 1_000_000 };
  const timers = [];
  const checks = []; // onCheck: each batch check's result (Home's activity log)
  beforeEach(() => {
    wallet = null;
    central = {
      url: 'https://central2.example', root: null, proofs: {}, calls: [],
      baseConfig: async () => { throw new CentralError(404, 'Not Found'); },
      merkleProof: async (a) => { // central's two 404s (merkle.py:45-58); prod has no route: 'Not Found'
        central.calls.push(a);
        if (central.root === 'none') throw new CentralError(404, 'Not Found');
        if (!central.root) throw new CentralError(404, 'no reward drop has been published yet');
        const p = central.proofs[a.toLowerCase()];
        if (!p) throw new CentralError(404, `${a} is not in the current drop (nothing to claim, …)`);
        return p;
      },
    };
    timers.length = 0;
    checks.length = 0;
    base = createBase({ db, alias, walletAddress: walletKey.evmAddress, wallet: () => wallet, central: () => central,
      transport: rpc.transport, now: () => at.t, setTimeout: (fn, ms) => (timers.push({ fn, ms }), timers.length),
      clearTimeout: () => {}, onCheck: (r) => checks.push(r) });
  });

  test("traffic: every RPC call and its answer is the Base channel's", async () => {
    const fired = [];
    const traced = createBase({ db, alias, walletAddress: walletKey.evmAddress, wallet: () => wallet, central: () => central,
      transport: rpc.transport, now: () => at.t, setTimeout: () => 0, clearTimeout: () => {}, onTraffic: () => fired.push(1) });
    await traced.refresh();
    expect(fired.length).toBeGreaterThanOrEqual(2);
    expect(fired.length % 2).toBe(0); // a request, its answer
  });

  test('status: amounts as decimal strings, the stake, batches of gas left', async () => {
    s.airdrop[V] = 6n * E18;
    const v = await base.refresh();
    expect(v).toMatchObject({
      error: '', config: 'bundled', round: ROUND,
      alias: { address: alias.evmAddress, eth: '0.1', power: '0', predictionPower: '0', own: '0', fee: 1000, allowedStaker: zeroAddress, lowEth: false },
      wallet: { address: walletKey.evmAddress, eth: '0.1', satori: '100', stakedWith: zeroAddress, staked: 'none' },
      claimable: { rewards: '0', airdrop: '6' },
    });
    expect(v.alias.batchesLeft).toBe(Number(10n ** 17n / (1_500_000n * 2n * 1_000_000n)));
    rpc.eth[I] = 10n ** 12n;
    expect((await base.refresh()).alias.lowEth).toBe(true);
    expect((await base.status()).lastBatch).toBe(null);
  });

  test('another central: its config is read at once (central2 serves one, prod 404s), not an hour later', async () => {
    central.baseConfig = async () => ({ chainId: 84532, rpcUrl: 'https://sepolia.base.org' }); // as central2: the bundle's values
    expect((await base.refresh()).config).toBe('central');
    central = { ...central, url: 'https://prod.example', baseConfig: async () => { throw new CentralError(404, 'Not Found'); } };
    expect((await base.refresh()).config).toBe('bundled');
  });

  test("central's contract addresses that are not the bundle's: said once per fetch of its config, never used", async () => {
    const said = [];
    const other = createBase({ db, alias, walletAddress: walletKey.evmAddress, wallet: () => wallet, central: () => central,
      transport: rpc.transport, now: () => at.t, setTimeout: () => 0, clearTimeout: () => {}, onConfigDiffers: (keys, url) => said.push([keys, url]) });
    central.baseConfig = async () => ({ chainId: 84532, token: '0x' + 'ee'.repeat(20), hub: '0x97D53D240E3DCFC6569D7B4001B03062681F4818' });
    const v = await other.refresh();
    expect([v.error, v.wallet.satori, v.config]).toEqual(['', '100', 'central']); // read from the bundle's token: the fake chain knows only it
    await other.refresh(); // the cached config: not said again
    expect(said).toEqual([[['token'], 'https://central2.example']]);
  });

  test("a build's pinned RPC (VITE_BASE_RPC): it, then publicnode; central's rpcUrl and explorer are not used", async () => {
    central.baseConfig = async () => ({ chainId: 84532, rpcUrl: 'https://rpc.evil.example', explorerUrl: 'https://scan.evil.example' });
    const pinned = createBase({ db, alias, walletAddress: walletKey.evmAddress, wallet: () => wallet, central: () => central,
      transport: rpc.transport, defaultRpc: 'https://sepolia.base.org', now: () => at.t, setTimeout: () => 0, clearTimeout: () => {} });
    expect(await pinned.refresh()).toMatchObject({ rpc: ['https://sepolia.base.org', FALLBACK_RPC], explorer: 'https://sepolia.basescan.org' });
    // a build that pins nothing: central's, as before
    expect(await base.refresh()).toMatchObject({ rpc: ['https://rpc.evil.example', FALLBACK_RPC], explorer: 'https://scan.evil.example' });
  });

  test("every wallet transaction is under the max fee too (Settings): above it, Stake is refused in plain words, nothing sent", async () => {
    wallet = walletKey;
    await base.setSettings({ maxFee: '2' });
    rpc.state.tip = 3n * 10n ** 9n;
    await expect(base.delegate()).rejects.toThrow('Gas is above the max fee: 3.000000002 gwei > 2 gwei. Try again later, or raise the max fee in Settings › Advanced › Base.');
    await expect(base.quoteSend({ asset: 'ETH', to: '0x' + '44'.repeat(20), amount: '0.01' })).rejects.toThrow(/above the max fee/);
    expect(rpc.sent).toHaveLength(0);
    rpc.state.tip = 10n ** 6n;
    expect((await base.delegate()).steps).toHaveLength(3);
  });

  test("channels(): the market's channel client on the same chain (its queue, pads and max fee), the bundled config, the chain's clock", async () => {
    const c = await base.channels();
    expect(c.config.channels).toBe('0xa6DCa52936EAb8DD1EC9f8AD98e75D1Afb0DC16c');
    expect(typeof c.channels.settleMany).toBe('function');
    expect((await base.channels()).channels).toBe(c.channels); // one per chain
    expect(Number.isSafeInteger(await c.chainTime())).toBe(true); // the latest block's timestamp
  });

  test('settings: the RPC and the max fee are both checked before either is saved; status shows what is stored', async () => {
    expect(await base.status()).toMatchObject({ rpcSetting: '', maxFeeSetting: null, maxFeeGwei: MAX_FEE_GWEI });
    await expect(base.setSettings({ rpc: 'https://rpc.example', maxFee: '-1' })).rejects.toThrow(/positive number of gwei/);
    await expect(base.setSettings({ rpc: 'http://127.0.0.1:8545', maxFee: '0.5' })).rejects.toThrow(/https:\/\/ URL or a path/);
    expect([db.m.get('base_rpc_url'), db.m.get('base_max_fee_gwei')]).toEqual([undefined, undefined]); // nothing half-saved
    expect(await base.setSettings({ rpc: ' https://rpc.example ', maxFee: '0.5' })).toMatchObject({
      rpcSetting: 'https://rpc.example', maxFeeSetting: 0.5, maxFeeGwei: 0.5 });
    expect(await base.setSettings({ maxFee: '' })).toMatchObject({ rpcSetting: 'https://rpc.example', maxFeeSetting: null, maxFeeGwei: MAX_FEE_GWEI });
    expect(await base.setSettings({ rpc: '' })).toMatchObject({ rpcSetting: '' });
  });

  test('work: a check that has something to do, Stake and Claim say each step (src/neuron/work.js)', async () => {
    const seen = [];
    const work = createWork({ onChange: () => { const e = work.current(); if (e) seen.push([e.task, e.step, e.done, e.total].filter((x) => x != null).join(' ')); } });
    base = createBase({ db, alias, walletAddress: walletKey.evmAddress, wallet: () => wallet, central: () => central,
      transport: rpc.transport, now: () => at.t, setTimeout: (fn, ms) => (timers.push({ fn, ms }), timers.length),
      clearTimeout: () => {}, work });
    wallet = walletKey;
    await base.delegate();
    expect(seen).toEqual(['stake send 1 3', 'stake confirm 1 3', 'stake send 2 3', 'stake confirm 2 3',
      'stake send 3 3', 'stake confirm 3 3', 'stake settle']);
    expect(work.current()).toBeNull();
    seen.length = 0;
    await base.predict();
    expect(seen).toEqual(['base check', 'base send', 'base confirm']);
    seen.length = 0;
    const proof = ['0x' + 'ab'.repeat(32)];
    central.root = '0xroot';
    central.proofs[V] = { root: '0xroot', address: V, amountWei: (5n * E18).toString(), amount: 5, proof };
    s.merkle.drop[V] = { amount: 5n * E18, proof };
    s.rewards[V] = 3n * E18;
    await base.claim();
    expect(seen).toEqual(['claim rewards', 'claim confirm', 'claim drop', 'claim confirm']); // no airdrop vested: nothing
    seen.length = 0;
    await base.undelegate();
    await base.send({ asset: 'ETH', to: '0x' + '33'.repeat(20), amount: '0.01' });
    expect(seen).toEqual(['unstake send 1 1', 'unstake confirm 1 1', 'unstake settle', 'send send 1 1', 'send confirm 1 1']);
    expect(work.current()).toBeNull();
  });

  test('start: the first check 10 s after the load; at once when a batch is due (staked, none this round)', async () => {
    base.start();
    await vi.waitFor(async () => expect((await base.status()).round).toBe(ROUND));
    expect(timers.at(-1).ms).toBe(FIRST_CHECK_S * 1000); // not staked: nothing due, the usual 10 s
    base.stop();
    await staked();
    timers.length = 0;
    base.start();
    await vi.waitFor(() => expect(timers.at(-1)?.ms).toBe(0)); // staked, no batch this round: at once
    expect((await base.status()).nextCheck).toBe(at.t);
    await timers.at(-1).fn();
    await vi.waitFor(() => expect(batchesSent()).toHaveLength(1));
    base.stop();
    // a batch sent before and not mined: at once too (it may be stuck)
    base.stop();
    db.m.set('base_pending_batch', { round: ROUND, hash: '0x' + '12'.repeat(32), games: [], dropped: [], nonce: 9, sentAt: at.t - 700 });
    timers.length = 0;
    base.start();
    await vi.waitFor(() => expect(timers.at(-1)?.ms).toBe(0));
    db.m.delete('base_pending_batch');
    base.stop();
    // the round's batch sent: the usual 10 s again
    timers.length = 0;
    base.start();
    await vi.waitFor(async () => expect((await base.status()).lastBatch).toMatchObject({ round: ROUND }));
    await new Promise((r) => setTimeout(r, 20));
    expect(timers.map((t) => t.ms)).toEqual([FIRST_CHECK_S * 1000]);
    base.stop();
  });

  test('a check that fails while Base is unused (not staked, no batch ever sent) is marked unused: calm, not a failure', async () => {
    rpc.state.down = true;
    expect(await base.predict()).toMatchObject({ error: expect.any(String), unused: true });
    rpc.state.down = false;
    await staked();
    await base.refresh();
    rpc.state.down = true;
    const r = await base.predict();
    expect(r.error).toEqual(expect.any(String));
    expect(r).not.toHaveProperty('unused'); // staked: a failure
    rpc.state.down = false;
  });

  test('playHand reads whom the wallet stakes with at Submit: unstaked elsewhere since, the wallet plays (it asks for Unlock)', async () => {
    await staked();
    await base.refresh();
    expect((await base.status()).wallet.staked).toBe('alias');
    await chainOf().undelegate({ wallet: walletKey }); // in Satori Daily, say: this app's last read still says staked
    rpc.sent.length = 0;
    await expect(base.playHand([{ gameId: 1, direction: UP }])).rejects.toThrow(/Unlock/);
    expect(rpc.sent).toHaveLength(0); // nothing sent from the alias
  });

  describe('votes (docs/design/base.md#vote)', () => {
    beforeEach(() => {
      s.streams[1].named = true;
      s.streams[1].display = { decimals: 18, unit: 'SATORI', label: 'Net prediction flow' };
      s.streams[2] = { game: 2, named: false, cadence: 60, name: 'SATORI/USDC', history: [{ hour: H0, value: 1234n }] };
      s.streams[3] = { game: 3, named: false, cadence: 60, name: 'junk', history: [{ hour: H0, value: 1n }] };
      s.approved[2] = true;
    });
    test("voteStreams: each stream's latest value, its game's weight, open or not; shares once any votes exist; the wallet's SATORI", async () => {
      let v = await base.voteStreams();
      expect(v).toMatchObject({ balance: '100', burned: '0' });
      expect(v.streams).toEqual([
        { streamId: 1, gameId: 1, name: 'Satori Sentiment', latest: '59058240589371161', display: s.streams[1].display, weight: '1', share: null, approved: false, isDefault: true },
        { streamId: 2, gameId: 2, name: 'SATORI/USDC', latest: '1234', display: null, weight: '0', share: null, approved: true, isDefault: false },
        { streamId: 3, gameId: 3, name: 'junk', latest: '1', display: null, weight: '0', share: null, approved: false, isDefault: false },
      ]);
      s.weights[2] = 990n * E18; // voted: the default game's derived weight is 1% of all
      s.weights[1] = 10n * E18;
      v = await base.voteStreams();
      expect(v.burned).toBe('990');
      expect(v.streams.map((x) => [x.weight, x.share])).toEqual([['10', 0.01], ['990', 0.99], ['0', null]]);
    });
    test('vote: the amount checked, Unlock, gas; the stream by id or name; the steps said as work', async () => {
      await expect(base.vote({ stream: 2, amount: '0' })).rejects.toThrow('Enter how much SATORI to burn: more than 0.');
      await expect(base.vote({ stream: 2, amount: 'lots' })).rejects.toThrow('Enter how much SATORI to burn');
      await expect(base.vote({ stream: 2, amount: '1' })).rejects.toThrow('Unlock the wallet first');
      wallet = walletKey;
      rpc.eth[V] = 0n;
      await expect(base.vote({ stream: 2, amount: '1' })).rejects.toThrow(NEED_WALLET_GAS);
      rpc.eth[V] = 10n ** 17n;
      await expect(base.vote({ stream: 'nothing', amount: '1' })).rejects.toThrow('No stream "nothing" with a game on the Satori contract.');
      await expect(base.vote({ stream: 'junk', amount: '1' })).rejects.toThrow('This game is not open for votes yet.');
      await expect(base.vote({ stream: 'Satori Sentiment', amount: '1' })).rejects.toThrow('The default game gets its own share');
      expect(rpc.sent).toHaveLength(0);
      const r = await base.vote({ stream: 'satori/usdc', amount: '2.5' });
      expect(r).toMatchObject({ streamId: 2, gameId: 2, name: 'SATORI/USDC', amount: '2.5', hash: rpc.sent[0].hash, settled: true, weight: '2.5' });
      expect(await base.vote({ stream: 2, amount: '0.5' })).toMatchObject({ weight: '3' });
      expect((await base.status()).wallet.satori).toBe('97');
    });
    test('checkVoteAmount: a positive decimal string of SATORI, in wei', () => {
      expect(checkVoteAmount('1.5')).toBe(15n * 10n ** 17n);
      expect(checkVoteAmount(' 2 ')).toBe(2n * E18);
      for (const bad of ['', '0', '-1', 'x', null, undefined]) expect(() => checkVoteAmount(bad)).toThrow('Enter how much SATORI to burn');
    });
  });

  test("a price stream in the game and in Contract Streams: its display with its pool's pair, kept by its id; news of one is a change (what shows it reads again)", async () => {
    const tick = { decimals: 0, unit: 'tick', label: 'Uniswap V3 TWAP tick' };
    s.streams[78] = { game: 78, named: false, cadence: 60, name: 'SATORI/USDC', history: [{ hour: H0, value: 290116n }], display: tick, pool: true };
    let changes = 0;
    const b = createBase({ db, alias, walletAddress: walletKey.evmAddress, wallet: () => wallet, central: () => central,
      transport: rpc.transport, now: () => at.t, setTimeout: () => 0, clearTimeout: () => {}, onChange: () => { changes++; } });
    const shown = { ...tick, tickPrice: { decimals0: 6, decimals1: 18, symbol0: 'USDC', symbol1: 'SATORI' } };
    expect((await b.gameStreams()).streams.find((x) => x.streamId === 78)).toMatchObject({ display: shown, history: [{ hour: H0, value: '290116' }] });
    expect(orientationFor(78)).toMatchObject({ inverted: true });
    expect(changes).toBe(2); // the status read, then the pair learned
    expect((await b.voteStreams()).streams.find((x) => x.streamId === 78)).toMatchObject({ latest: '290116', display: shown });
    expect(changes).toBe(3); // nothing new: the status read alone
    s.pair = null; // the pool does not answer: the tick alone, and what is kept stays
    expect((await b.gameStreams()).streams.find((x) => x.streamId === 78).display).toEqual(tick);
    expect(orientationFor(78)).toMatchObject({ inverted: true });
  });

  test("a price stream whose read the chain does not answer: the Game says so, never its tick as its price; Contract Streams reads it by the pair kept", async () => {
    const tick = { decimals: 0, unit: 'tick', label: 'Uniswap V3 TWAP tick' };
    s.streams[79] = { game: 79, named: false, cadence: 60, name: 'SATORI/USDC', history: [{ hour: H0, value: 290116n }], display: tick, pool: true };
    let lost = false;
    const request = (r) => (lost && r.method === 'eth_call' && JSON.stringify(r.params).includes('d21220a7') // token1()
      ? Promise.reject(new Error('Too Many Requests')) : rpc.request(r));
    const b = createBase({ db, alias, walletAddress: walletKey.evmAddress, wallet: () => wallet, central: () => central,
      transport: custom({ request }, { retryCount: 0 }), now: () => at.t, setTimeout: () => 0, clearTimeout: () => {} });
    await b.gameStreams();
    lost = true;
    await expect(b.gameStreams()).rejects.toThrow('Too Many Requests');
    expect((await b.voteStreams()).streams.find((x) => x.streamId === 79).display).toEqual({ tickPrice: { decimals0: 6, decimals1: 18, symbol0: 'USDC', symbol1: 'SATORI' } });
  });

  test("a stream's name as shown: a Sentiment stream's capitalized and said to be one", () => {
    expect(streamTitle('satori', true)).toBe('Satori Sentiment');
    expect(streamTitle('Bitcoin sentiment', true)).toBe('Bitcoin sentiment'); // not said twice
    expect(streamTitle('bitcoin', false)).toBe('bitcoin');
  });

  test("a play noted without its calls (an earlier version's): the Game tab reads them from its transaction", async () => {
    await staked();
    await base.refresh();
    const r = await base.playHand([{ gameId: 1, direction: DOWN }]);
    await base.notePlay({ hash: r.hash, at: r.at, by: 'alias', count: 1, round: ROUND }); // no `calls`
    const { played, streams } = await base.gameStreams();
    const s = streams.find((x) => x.gameId === 1);
    expect(played.calls).toEqual([{ streamId: s.streamId, name: s.name, direction: DOWN }]);
  });

  test('played by hand (setPlay, kept): a due batch is worked out and not sent; automatic again, it is sent', async () => {
    await staked();
    expect((await base.status()).play).toBe(null); // not read yet
    await base.refresh();
    expect((await base.status()).play).toBe('auto'); // the default
    expect((await base.setPlay('manual')).play).toBe('manual');
    expect(db.m.get('base_play')).toBe('manual');
    await expect(base.setPlay('sometimes')).rejects.toThrow(/one of auto, manual/);
    expect(await base.predict()).toMatchObject({ skipped: PLAYED_BY_HAND, games: [{ gameId: 1 }] });
    expect(batchesSent()).toHaveLength(0);
    await base.setPlay('auto');
    expect(await base.predict()).toMatchObject({ sent: { round: ROUND } });
    expect(batchesSent()).toHaveLength(1);
  });

  test('status: a batch sent and not mined, with its stuck state (Home says it)', async () => {
    expect((await base.status()).pendingBatch).toBe(null);
    db.m.set('base_pending_batch', { round: ROUND, hash: '0xab', sentAt: 5, stuck: { at: 5, replaced: 1, fee: '0.02' } });
    expect((await base.status()).pendingBatch).toMatchObject({ hash: '0xab', stuck: { replaced: 1 } });
  });

  test('wallet actions need Unlock (a send, the wallet opened for it: docs/design/keys.md#backup)', async () => {
    await expect(base.delegate()).rejects.toThrow('Unlock the wallet first');
    s.rewards[V] = E18; // as deployed, only the wallet claims its rewards
    await expect(base.claim()).rejects.toThrow('Unlock the wallet first');
    await expect(base.send({ asset: 'ETH', to: '0x' + '33'.repeat(20), amount: '1' })).rejects.toThrow('Unlock the wallet first');
    // the app opens the wallet from the passphrase for each send (keys' withPassphrase) and hands it over: locked is fine
    expect(await base.send({ asset: 'ETH', to: '0x' + '33'.repeat(20), amount: '0.01' }, walletKey)).toEqual({ hash: expect.any(String) });
  });

  test('stake → the alias\'s batch at the next check; unstake, then stake again', async () => {
    wallet = walletKey;
    base.start();
    const r = await base.delegate();
    expect(r.steps.map((x) => x.step)).toEqual(['setPredictorFee(0)', 'setAllowedDelegator(wallet)', 'delegatePredictionPower(alias)']);
    let v = await base.status();
    expect(v.wallet).toMatchObject({ staked: 'alias', stakedWith: alias.evmAddress });
    expect(v.nextCheck).toBe(at.t + FIRST_CHECK_S);
    await timers.at(-1).fn(); // the check
    await vi.waitFor(() => expect(batchesSent()).toHaveLength(1));
    await vi.waitFor(async () => expect((await base.status()).lastBatch).toMatchObject({ round: ROUND }));
    v = await base.status();
    expect(v.lastCheck).toMatchObject({ round: ROUND, sent: { games: [{ gameId: 1, direction: UP, rule: 'last-move' }] } });
    expect(v.nextCheck).toBe(at.t + CHECK_EVERY_S); // 09:00 on the chain: an hour (the round starts in 15 h)
    expect(await base.predict()).toMatchObject({ skipped: 'already predicted this round' });
    expect(checks).toMatchObject([{ round: ROUND, sent: { round: ROUND } }, { skipped: 'already predicted this round' }]);

    await base.undelegate();
    v = await base.status();
    expect(v.wallet).toMatchObject({ staked: 'none' });
    // staking again: the alias's fee and allowed staker are still set, so only the wallet's call is sent
    expect((await base.delegate()).steps.map((x) => x.step)).toEqual(['delegatePredictionPower(alias)']);
    base.stop();
  });

  test('the stake counts from the next round; staked SATORI is sent, and after Unstake too', async () => {
    wallet = walletKey;
    const to = '0x' + '33'.repeat(20);
    await base.delegate();
    let v = await base.status();
    expect(v).toMatchObject({ alias: { power: '100', predictionPower: '0' }, wallet: { staked: 'alias', inSync: true } });
    expect(await base.send({ asset: 'SATORI', to, amount: '10' })).toEqual({ hash: expect.any(String) });
    rpc.advance(ROUND_S);
    v = await base.refresh();
    expect(v).toMatchObject({ alias: { power: '90', predictionPower: '90' }, wallet: { satori: '90', inSync: true } });
    await base.undelegate();
    expect(await base.send({ asset: 'SATORI', to, amount: '1' })).toEqual({ hash: expect.any(String) });
    expect(s.balance[to]).toBe(11n * E18);
  });

  describe('referral (docs/design/base.md#referral-invite-links)', () => {
    const R = '0x' + 'ab'.repeat(20);
    test('a held referrer is the wallet\'s referral once it stakes; then nothing is held, and the status says who', async () => {
      wallet = walletKey;
      expect(await base.holdReferrer(R)).toBe(true);
      let v = await base.status();
      expect(v).toMatchObject({ pendingReferrer: R, wallet: { referral: null } });
      const r = await base.delegate();
      expect(r.steps.map((x) => x.step)).toEqual(['setReferral(referrer)', 'setPredictorFee(0)', 'setAllowedDelegator(wallet)',
        'delegatePredictionPower(alias)']);
      expect(s.referral[V]).toBe(R);
      v = await base.refresh();
      expect(v.wallet.referral.toLowerCase()).toBe(R);
      expect((await base.status()).pendingReferrer).toBeNull();
      expect(await db.get('referrer')).toBeNull();
    });
    test('the newest link wins; none (not an address, the wallet\'s own, nothing) holds nothing and keeps what was held', async () => {
      expect(await base.holdReferrer(R)).toBe(true);
      const other = '0x' + 'cd'.repeat(20);
      expect(await base.holdReferrer(other)).toBe(true);
      expect((await base.status()).pendingReferrer).toBe(other);
      for (const bad of [null, '', 'nope', walletKey.evmAddress, walletKey.evmAddress.toLowerCase(), '0x' + '0'.repeat(40)]) {
        expect(await base.holdReferrer(bad), String(bad)).toBe(false);
      }
      expect((await base.status()).pendingReferrer).toBe(other);
    });
    test('a wallet that already has a referral keeps it: no transaction, and the held one is dropped at the next read', async () => {
      wallet = walletKey;
      s.referral[V] = '0x' + 'cd'.repeat(20);
      await base.holdReferrer(R);
      const r = await base.delegate();
      expect(r.steps.map((x) => x.step)).not.toContain('setReferral(referrer)');
      await base.refresh();
      expect(s.referral[V]).toBe('0x' + 'cd'.repeat(20));
      expect((await base.status()).pendingReferrer).toBeNull();
    });
    test('held and not staked: it stays held (nothing is sent on the visit)', async () => {
      await base.holdReferrer(R);
      await base.refresh();
      expect(rpc.sent).toHaveLength(0);
      expect((await base.status()).pendingReferrer).toBe(R);
    });
  });

  test("out of sync: 1 wei sent to the staked wallet with its hook skipped; status says so, and Unstake explains, not 'reverted: Panic'", async () => {
    wallet = walletKey;
    await base.delegate();
    expect((await base.refresh()).wallet).toMatchObject({ staked: 'alias', inSync: true, shortfall: null });
    s.skipHook(V, 1n); // anyone's 1 wei, sent with the bare gas estimate
    const v = await base.refresh();
    expect(v.wallet).toMatchObject({ satori: '100.000000000000000001', inSync: false, shortfall: '0.000000000000000001' });
    expect(v.alias.power).toBe('100');
    await expect(base.undelegate()).rejects.toThrow("Staking is out of sync. Unstaking will fail until the contract fix. Don't add SATORI to the wallet.");
    expect(rpc.sent.filter((t) => t.functionName === 'delegatePredictionPower' && t.args[0] === zeroAddress)).toHaveLength(0); // simulated, never sent
    // another staker allowed: not checked
    s.allowed[I] = zeroAddress;
    expect((await base.refresh()).wallet).toMatchObject({ inSync: null });
  });

  test("claimable: rewards, the Satori Service's drop (central's proof − alreadyMintedTo, in the status multicall) and the airdrop, and their total", async () => {
    const proof = ['0x' + 'ab'.repeat(32)];
    central.root = '0xroot';
    central.proofs[V] = { root: '0xroot', address: V, amountWei: (5n * E18).toString(), amount: 5, proof };
    s.merkle.drop[V] = { amount: 5n * E18, proof };
    s.merkle.minted[V] = 2n * E18; // claimed in part before
    s.rewards[V] = 3n * E18;
    s.airdrop[V] = E18 / 2n;
    let v = await base.refresh();
    expect(v.claimable).toEqual({ rewards: '3', drop: '3', airdrop: '0.5', total: '6.5' });
    expect(central.calls).toEqual([walletKey.evmAddress]);
    // cached: asked at most hourly (a new drop comes after central's daily run)
    s.merkle.minted[V] = 5n * E18; // claimed elsewhere: the chain's read follows at once
    expect((await base.refresh()).claimable).toMatchObject({ drop: '0', total: '3.5' });
    expect(central.calls).toHaveLength(1);
    at.t += PROOF_TTL_S;
    central.proofs[V] = { ...central.proofs[V], amountWei: (8n * E18).toString() }; // the next drop: a bigger lifetime entitlement
    expect((await base.refresh()).claimable).toMatchObject({ drop: '3', total: '6.5' });
    expect(central.calls).toHaveLength(2);
    // not in the drop: 0; no drop published: 0; a central without the route (prod on main): unknown (null), not 0, quietly
    for (const [root, drop, total] of [['0xroot2', '0', '3.5'], [null, '0', '3.5'], ['none', null, '3.5']]) {
      central.root = root;
      if (root === '0xroot2') delete central.proofs[V];
      at.t += PROOF_TTL_S;
      v = await base.refresh();
      expect([v.claimable.drop, v.claimable.total, v.error]).toEqual([drop, total, '']);
    }
    // central unreachable: the last answer is kept, and asked again at the next read
    central.root = '0xroot';
    central.proofs[V] = { amountWei: (8n * E18).toString(), proof };
    at.t += PROOF_TTL_S;
    expect((await base.refresh()).claimable.drop).toBe('3');
    const ask = central.merkleProof;
    central.merkleProof = async () => { throw new CentralError(0, 'network', 'Satori Service unreachable: Failed to fetch'); };
    at.t += PROOF_TTL_S;
    expect((await base.refresh()).claimable.drop).toBe('3');
    central.merkleProof = ask;
  });

  test('Claim needs a little Base ETH on the wallet when the wallet claims: said before trying, nothing sent', async () => {
    wallet = walletKey;
    s.rewards[V] = 7n * E18; // as deployed, only the wallet claims its rewards
    rpc.eth[V] = 0n;
    expect((await base.refresh()).wallet.lowEth).toBe(true);
    await expect(base.claim()).rejects.toThrow('The wallet needs a little Base ETH for gas to claim.');
    expect(rpc.sent).toHaveLength(0);
    rpc.eth[V] = 10n ** 17n;
    expect((await base.refresh()).wallet.lowEth).toBe(false);
    expect((await base.claim()).rewards).toMatchObject({ hash: expect.any(String), amount: '7', by: 'wallet' });
  });

  describe('the alias claims what anyone may claim to the wallet (docs/design/base.md#claim)', () => {
    const I = () => alias.evmAddress.toLowerCase();
    test('the airdrop always; the rewards when anyone may claim to the owner; no Unlock, the wallet without gas', async () => {
      s.rewards[V] = 3n * E18;
      s.airdrop[V] = 7n * E18;
      rpc.eth[V] = 0n;
      expect(await base.claimNeedsWallet()).toBe(true); // as deployed: the rewards are the wallet's to claim
      s.openClaim = true; // the contract upgrade
      expect(await base.claimNeedsWallet()).toBe(false);
      const r = await base.claim(); // locked
      expect(r).toMatchObject({ rewards: { amount: '3', by: 'alias' }, airdrop: { amount: '7', by: 'alias' },
        merkle: { skipped: expect.any(String) } });
      expect(rpc.sent.map((t) => [t.functionName, t.from])).toEqual([['claimFor', I()], ['claimAirdropFor', I()]]);
      expect(s.balance[V]).toBe(110n * E18); // to the wallet
    });
    test('the merkle drop too (D8): claimMerkle(wallet, amount, proof) from the alias; the wallet where that is refused', async () => {
      const proof = ['0x' + 'ab'.repeat(32)];
      central.root = '0xroot';
      central.proofs[V] = { amountWei: (5n * E18).toString(), proof };
      s.merkle.drop[V] = { amount: 5n * E18, proof };
      s.merkle.forAccountMissing = true; // an implementation before the upgrade
      expect(await base.claimNeedsWallet()).toBe(true);
      s.merkle.forAccountMissing = false;
      expect(await base.claimNeedsWallet()).toBe(false);
      expect((await base.claim()).merkle).toEqual({ hash: expect.any(String), amount: '5', by: 'alias' }); // locked
      expect(rpc.sent.map((t) => [t.functionName, t.from, t.args[0].toLowerCase()])).toEqual([['claimMerkle', I(), V]]);
      expect(s.balance[V]).toBe(105n * E18);
    });
    test("the wallet still claims: a part the alias may not, a named claimer's rewards, and everything when the alias has no gas", async () => {
      s.openClaim = true;
      s.rewards[V] = 3n * E18;
      const proof = ['0x' + 'ab'.repeat(32)];
      central.root = '0xroot';
      central.proofs[V] = { amountWei: (5n * E18).toString(), proof };
      s.merkle.drop[V] = { amount: 5n * E18, proof };
      s.merkle.forAccountMissing = true;
      expect(await base.claimNeedsWallet()).toBe(true);
      await expect(base.claim()).rejects.toThrow('Unlock the wallet first');
      expect(rpc.sent).toHaveLength(0);
      wallet = walletKey;
      expect(await base.claim()).toMatchObject({ rewards: { by: 'alias' }, merkle: { amount: '5', by: 'wallet' } });
      s.claimer[V] = '0x' + '77'.repeat(20); // the wallet named a claimer (Satori Daily): only it, or the wallet
      s.rewards[V] = E18;
      expect((await base.claim()).rewards).toMatchObject({ by: 'wallet' });
      delete s.claimer[V];
      rpc.eth[I()] = 0n;
      s.rewards[V] = E18;
      s.airdrop[V] = E18;
      expect(await base.claim()).toMatchObject({ rewards: { by: 'wallet' }, airdrop: { by: 'wallet' } });
    });
  });

  test('Stake needs a little Base ETH on the alias (its two steps, then the daily batch) and on the wallet: said before trying', async () => {
    wallet = walletKey;
    const I = alias.evmAddress.toLowerCase();
    rpc.eth[I] = 0n;
    expect((await base.refresh()).alias.noGas).toBe(true);
    await expect(base.delegate()).rejects.toThrow('Before you can stake with this app, you must preload some gas.');
    rpc.eth[I] = 10n ** 16n;
    rpc.eth[V] = 0n;
    await expect(base.delegate()).rejects.toThrow('The wallet needs a little Base ETH for gas to stake.');
    expect(rpc.sent).toHaveLength(0);
    rpc.eth[V] = 10n ** 17n;
    expect((await base.refresh()).alias.noGas).toBe(false);
    expect((await base.delegate()).steps).toHaveLength(3);
  });

  test('claims: hub.claim when the lens says > 0, the merkle drop with central\'s proof, the airdrop; each on its own', async () => {
    wallet = walletKey;
    expect(await base.claim()).toEqual({
      rewards: { skipped: 'nothing to claim on-chain' },
      merkle: { skipped: 'no merkle drop published on https://central2.example' },
      airdrop: { skipped: 'no vested airdrop to claim' },
    });
    expect(rpc.sent).toHaveLength(0);
    expect(central.calls).toEqual([walletKey.evmAddress]); // the proof only, as Lite (routes.py:1321-1331)

    central.root = 'none';
    expect((await base.claim()).merkle).toEqual({ skipped: 'https://central2.example serves no merkle drop (Not Found)' });
    central.root = '0xroot';
    expect((await base.claim()).merkle).toEqual({ skipped: 'this wallet is not in the current drop' });

    const proof = ['0x' + 'ab'.repeat(32)];
    central.proofs[V] = { root: '0xroot', address: V, amountWei: (5n * E18).toString(), amount: 5, proof };
    s.merkle.drop[V] = { amount: 5n * E18, proof };
    s.rewards[V] = 3n * E18;
    s.airdrop[V] = 7n * E18;
    const r = await base.claim();
    expect(r).toEqual({
      rewards: { hash: expect.stringMatching(/^0x/), amount: '3', by: 'wallet' }, // as deployed: the wallet's own
      merkle: { hash: expect.stringMatching(/^0x/), amount: '5', by: 'alias' }, // anyone may (D8): the alias
      airdrop: { hash: expect.stringMatching(/^0x/), amount: '7', by: 'alias' },
    });
    expect(rpc.sent.map((t) => t.functionName)).toEqual(['claim', 'claimMerkle', 'claimAirdropFor']);
    expect(s.balance[V]).toBe(115n * E18);
    expect((await base.claim()).merkle).toEqual({ skipped: 'already claimed: up to date with the drop' });
  });

  test('a merkle claim the reserve pays in part says what it paid (SatoriMerkle.sol:196-201)', async () => {
    wallet = walletKey;
    const proof = ['0x' + 'ab'.repeat(32)];
    central.root = '0xroot';
    central.proofs[V] = { amountWei: (5n * E18).toString(), proof };
    s.merkle.drop[V] = { amount: 5n * E18, proof };
    s.merkle.available = 2n * E18;
    expect((await base.claim()).merkle).toEqual({ hash: expect.any(String), amount: '2', by: 'alias' });
  });

  test('an RPC on another chain: an error, and no writes or batch', async () => {
    const other = { request: async (a) => (a.method === 'eth_chainId' ? '0x2105' : rpc.request(a)) };
    const { custom } = await import('viem');
    const wrong = createBase({ db, alias, walletAddress: walletKey.evmAddress, wallet: () => walletKey, central: () => central,
      transport: custom(other), now: () => at.t, setTimeout: () => 0, clearTimeout: () => {} });
    expect((await wrong.refresh()).error).toBe('The RPC is on chain 8453, not Base Sepolia (84532): nothing is read or sent.');
    await expect(wrong.delegate()).rejects.toThrow(/chain 8453/);
    expect(await wrong.predict()).toMatchObject({ error: expect.stringMatching(/chain 8453/) });
    expect(rpc.sent).toHaveLength(0);
  });

  test('a failing claim does not stop the others', async () => {
    wallet = walletKey;
    central.root = '0xroot';
    central.proofs[V] = { amountWei: '5', proof: ['0x' + 'cd'.repeat(32)] }; // a proof the chain refuses
    s.airdrop[V] = 7n;
    const r = await base.claim();
    expect(r.merkle).toEqual({ error: 'reverted: InvalidProof' });
    expect(r.airdrop).toMatchObject({ hash: expect.any(String) });
  });

  test('send: ETH and SATORI; the inputs are checked', async () => {
    wallet = walletKey;
    const to = '0x' + '44'.repeat(20);
    await expect(base.send({ asset: 'BTC', to, amount: '1' })).rejects.toThrow(/ETH' or 'SATORI/);
    await expect(base.send({ asset: 'ETH', to: 'nope', amount: '1' })).rejects.toThrow(/0x address/);
    await expect(base.send({ asset: 'ETH', to, amount: '-1' })).rejects.toThrow(/positive/);
    await expect(base.send({ asset: 'ETH', to, amount: 'abc' })).rejects.toThrow(/positive/);
    expect(await base.send({ asset: 'eth', to, amount: '0.01' })).toEqual({ hash: expect.any(String) });
    expect(rpc.eth[to]).toBe(10n ** 16n);
    await base.send({ asset: 'SATORI', to, amount: '2.5' });
    expect(s.balance[to]).toBe(25n * E18 / 10n);
  });

  test('send: the zero address is refused, before anything is asked of the chain', async () => {
    wallet = walletKey;
    const before = rpc.log.length;
    for (const asset of ['ETH', 'SATORI']) {
      await expect(base.send({ asset, to: zeroAddress, amount: '1' })).rejects.toThrow(ZERO_ADDRESS);
      await expect(base.quoteSend({ asset, to: zeroAddress, amount: '1' })).rejects.toThrow(ZERO_ADDRESS);
    }
    expect(checkSend({ asset: 'eth', to: ` ${'0x' + '44'.repeat(20)} `, amount: ' 1.5 ' })).toEqual({ asset: 'ETH', to: '0x' + '44'.repeat(20),
      amount: '1.5', wei: 15n * E18 / 10n });
    expect(() => checkSend({ asset: 'ETH', to: '0x' + '00'.repeat(20), amount: '1' })).toThrow(ZERO_ADDRESS);
    expect(rpc.log.length).toBe(before);
  });

  test('quoteSend: the review before a send (no key needed): the recipient in full, the amount, the asset, the fee', async () => {
    const to = '0x' + '44'.repeat(20);
    const eth = await base.quoteSend({ asset: 'eth', to, amount: '0.01' });
    // the fake chain: an estimate of 0x30000 gas, a base fee of 1 wei and a tip of 0.001 gwei
    const gas = 0x30000n;
    expect(eth).toEqual({ asset: 'ETH', to: '0x4444444444444444444444444444444444444444', amount: '0.01',
      fee: { gas: Number(gas), about: formatEther(gas * (1n + 1_000_000n)), max: formatEther(gas * (2n + 1_000_000n)) } });
    const all = formatEther(rpc.eth[V]);
    const most = await base.quoteSend({ asset: 'ETH', to, amount: all }); // all of it: what is left once the fee is paid
    expect([most.amount, most.lessFee]).toEqual([formatEther(parseEther(all) - parseEther(most.fee.max)), true]);
    const sat = await base.quoteSend({ asset: 'SATORI', to, amount: '2.5' });
    expect(sat.fee).toEqual({ gas: Number(gas + HOOK_GAS), about: formatEther(gas * (1n + 1_000_000n)),
      max: formatEther((gas + HOOK_GAS) * (2n + 1_000_000n)) }); // a contract call's limit has the hook's pad (unused gas is not charged)
    expect(rpc.sent).toHaveLength(0); // nothing sent
    await expect(base.quoteSend({ asset: 'ETH', to, amount: '1000' })).rejects.toThrow('Not enough Base ETH for this and its fee.');
  });
});
