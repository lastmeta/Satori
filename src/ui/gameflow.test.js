import { expect, test } from 'vitest';
import { queueOf, stepOf, played, favoritesIn, submitEarly, latestText, linePoints, nothingText, opensAgain, againText, pointAt, shownHistory, callOf, shownPlay, askText } from './gameflow.js';
import { UP, DOWN } from '../chain/index.js';

const s = (streamId, weight, o = {}) => ({ streamId, weight: String(weight), blocked: null, named: false, history: [], ...o });

test('queueOf: the playable streams, eligible first (favorites as starred, then by weight), then the ineligible', () => {
  const list = [s(1, 5), s(2, 9), s(3, 1), s(4, 7, { blocked: 'StaleValue' }), s(5, 9), s(6, 2, { blocked: 'AlreadyPredicted' }), s(7, 0), s(8, 0)];
  const ids = (q) => q.queue.map((x) => x.streamId);
  expect(ids(queueOf(list))).toEqual([2, 5, 1, 6, 3, 7, 8]); // already predicted: played as usual
  expect(queueOf(list).split).toBe(5);
  expect(ids(queueOf(list, [3, 4, 8, 1]))).toEqual([3, 1, 2, 5, 6, 8, 7]); // 4 can't be played; 8 leads the ineligible
  expect(favoritesIn(queueOf(list, [3, 4, 1]).queue, [3, 4, 1])).toBe(2);
  expect([played(list[5]), played(s(9, 1, { blocked: 'DuplicatePrediction' })), played(list[3]), played(list[0])]).toEqual([true, true, false, false]);
});

test('stepOf: the eligible, the submit screen, on to the ineligible, the submit screen again; and back', () => {
  const at = (screen, index) => ({ screen, index, length: 4, split: 2 });
  expect(stepOf(at('play', 0), 1)).toEqual({ screen: 'play', index: 1 });
  expect(stepOf(at('play', 1), 1)).toEqual({ screen: 'submit', index: 2 }); // after the eligible
  expect(stepOf(at('submit', 2), 1)).toEqual({ screen: 'play', index: 2 }); // on to the ineligible
  expect(stepOf(at('play', 3), 1)).toEqual({ screen: 'submit', index: 4 }); // after the last
  expect(stepOf(at('submit', 4), 1)).toBe(null); // nothing more
  expect(stepOf(at('submit', 4), -1)).toEqual({ screen: 'play', index: 3 });
  expect(stepOf(at('play', 2), -1)).toEqual({ screen: 'submit', index: 2 }); // back over the submit screen
  expect(stepOf(at('submit', 2), -1)).toEqual({ screen: 'play', index: 1 });
  expect(stepOf(at('play', 0), -1)).toBe(null);
  expect(stepOf({ screen: 'submit', index: 1, length: 4, split: 2 }, 1)).toEqual({ screen: 'play', index: 1 }); // Submit early, then on
  expect(stepOf({ screen: 'play', index: 1, length: 2, split: 2 }, 1)).toEqual({ screen: 'submit', index: 2 }); // all eligible
  expect(stepOf({ screen: 'play', index: 0, length: 2, split: 0 }, 1)).toEqual({ screen: 'play', index: 1 }); // none eligible: no gate
});

test('submitEarly: after more than one favorite, with something predicted', () => {
  expect(submitEarly({ index: 2, favorites: 2, picks: 1 })).toBe(true);
  expect(submitEarly({ index: 1, favorites: 2, picks: 1 })).toBe(false); // still in the favorites
  expect(submitEarly({ index: 1, favorites: 1, picks: 1 })).toBe(false); // one favorite only
  expect(submitEarly({ index: 3, favorites: 2, picks: 0 })).toBe(false); // nothing predicted
  expect(submitEarly({ index: 3, favorites: 0, picks: 1, split: 3 })).toBe(true); // past the submit screen
  expect(submitEarly({ index: 2, favorites: 0, picks: 1, split: 3 })).toBe(false);
});

test('latestText: the latest value, a Sentiment stream too', () => {
  expect(latestText(s(1, 1, { named: true, history: [{ value: '100' }, { value: '90' }] }))).toBe('90');
  expect(latestText(s(1, 1, { history: [{ value: '1234.5' }] }))).toBe('1,234.50');
  expect(latestText(s(1, 1))).toBe('');
  // the adapter's decimals: a Sentiment stream's 18
  expect(latestText(s(1, 1, { named: true, display: { decimals: 18 }, history: [{ value: '999999228392505300' }] }))).toBe('0.999999');
  expect(latestText(s(1, 1, { display: { decimals: 8 }, history: [{ value: '8053494000000' }] }))).toBe('80,534.94');
});

test('linePoints: oldest left, highest at the top, flat when level', () => {
  expect(linePoints([{ value: '0' }, { value: '10' }], 100, 100)).toBe('0,92 100,8');
  expect(linePoints([{ value: '3' }, { value: '3' }], 100, 50)).toBe('0,25 100,25');
  expect(linePoints([{ value: '3' }], 100, 50)).toBe('0,25 100,25');
  expect(linePoints([])).toBe('');
});

test('nothingText: calm, with what to do', () => {
  expect(nothingText([])).toBe('No games on the Satori contract yet.');
  expect(nothingText([s(1, 1, { blocked: 'Delegated' })])).toMatch(/staked with another address/);
  expect(nothingText([s(1, 1, { blocked: 'StaleValue' })])).toBe('Unable to predict right now. Come back later.');
});

test('when the player can predict again: the next round at 00:00 UTC, a Sentiment game too', () => {
  const R = 20754;
  const at = R * 86400 + 14 * 3600 + 1800; // 14:30 UTC
  expect(opensAgain({ round: R, at, calls: [{ streamId: 1 }] })).toBe((R + 1) * 86400);
  expect(opensAgain({ round: R, at })).toBe((R + 1) * 86400);
  expect(againText(1000 + 7 * 3600 + 12 * 60, 1000)).toBe('You can predict again in 7 h 12 min.');
  expect(againText(1000 + 59, 1000)).toBe('You can predict again in 1 min.');
  expect(againText(1000, 1000)).toBe('You can predict again now.');
});

test("pointAt: the point nearest the finger's place across the chart; the value at the top says it", () => {
  const h = [10, 30, 20, 40].map((value) => ({ value: BigInt(value) }));
  expect(pointAt(h, 0)).toMatchObject({ i: 0, x: 0 });
  expect(pointAt(h, 0.4)).toMatchObject({ i: 1, x: 33.33 });
  expect(pointAt(h, 1.3)).toMatchObject({ i: 3, x: 100, y: 8 }); // past the end: the last, at the top
  expect(pointAt([], 0.5)).toBe(null);
  expect(latestText({ history: h }, 1)).toBe('30');
  expect(latestText({ history: h })).toBe('40');
});

// Base's price streams (chain/streamOrientation.js): a Uniswap V3 tick, shown as its pool's price
const TICK = { decimals: 0, unit: 'tick', label: 'Uniswap V3 TWAP tick' };
const SATORI_USDC = { ...TICK, tickPrice: { decimals0: 6, decimals1: 18, symbol0: 'USDC', symbol1: 'SATORI' } }; // read upside down
const WETH_USDC = { ...TICK, tickPrice: { decimals0: 18, decimals1: 6, symbol0: 'WETH', symbol1: 'USDC' } };
const ticks = (display, ...values) => s(2, 1, { display, history: values.map((value) => ({ value: String(value) })) });

test('a price stream: the latest value is its price, not its tick; under a finger too', () => {
  const satori = ticks(SATORI_USDC, 290000, 290116);
  expect(latestText(satori)).toBe('0.251798');
  expect(latestText(satori, 0)).toBe('0.254736');
  expect(latestText(ticks(WETH_USDC, -202264))).toBe('1,645.22');
  expect(latestText(ticks(TICK, 290116))).toBe('290,116.00'); // its pool did not answer: the tick, as before
});

test('a price stream: the chart plots the price shown, so rising ticks on an inverted stream draw a falling line', () => {
  expect(linePoints(shownHistory(ticks(SATORI_USDC, 290000, 290116)))).toBe('0,8 100,92');
  expect(linePoints(shownHistory(ticks(WETH_USDC, -202264, -202000)))).toBe('0,92 100,8'); // not inverted: rising
  expect(pointAt(shownHistory(ticks(SATORI_USDC, 290000, 290116)), 1)).toEqual({ i: 1, x: 100, y: 92 }); // the latest, at the bottom
  const plain = ticks(TICK, 290000, 290116);
  expect(shownHistory(plain)).toBe(plain.history); // no pair known: the history as it is
  expect(linePoints(shownHistory(plain))).toBe('0,92 100,8');
  expect(shownHistory(s(1, 1, { named: true, display: { decimals: 18 }, history: [{ value: '5' }] }))).toEqual([{ value: '5' }]);
});

test('a press becomes the call the chain scores: Up on an inverted price stream is sent as DOWN; any other stream as pressed', () => {
  const [satori, weth, plain] = [ticks(SATORI_USDC, 290116), ticks(WETH_USDC, -202264), s(1, 1)];
  expect(callOf(satori, UP)).toEqual({ stream: satori, direction: DOWN });
  expect(callOf(satori, DOWN)).toEqual({ stream: satori, direction: UP });
  expect([callOf(weth, UP).direction, callOf(weth, DOWN).direction]).toEqual([UP, DOWN]);
  expect([callOf(plain, UP).direction, callOf(plain, DOWN).direction, callOf(ticks(TICK, 1), UP).direction]).toEqual([UP, DOWN, UP]);
});

test('a play as it is shown: kept as the chain scores it, each call drawn the way its price was called (a stored DOWN on an inverted stream: Up)', () => {
  const streams = [ticks(SATORI_USDC, 290116), s(1, 1), { ...ticks(WETH_USDC, -202264), streamId: 3 }];
  const play = { round: 20754, count: 3, hash: '0xab', calls: [{ streamId: 2, name: 'SATORI/USDC', direction: DOWN },
    { streamId: 1, name: 'Satori Sentiment', direction: DOWN }, { streamId: 3, name: 'WETH/USDC', direction: UP }, { streamId: 9, name: 'gone', direction: UP }] };
  expect(shownPlay(play, streams)).toEqual({ ...play, calls: [{ streamId: 2, name: 'SATORI/USDC', direction: UP },
    { streamId: 1, name: 'Satori Sentiment', direction: DOWN }, { streamId: 3, name: 'WETH/USDC', direction: UP }, { streamId: 9, name: 'gone', direction: UP }] });
  expect(play.calls[0].direction).toBe(DOWN); // what is kept is not touched
  const noted = { round: 20754, count: 1, hash: null }; // noted without its calls: as it is
  expect([shownPlay(noted, streams), shownPlay(null, streams)]).toEqual([noted, null]);
});

test('askText: what each arrow asks, in the game\'s own duration (as Satori Daily words it)', () => {
  expect([askText(UP, 1440), askText(DOWN, 1440)]).toEqual(['Higher in 24 hours?', 'Lower in 24 hours?']);
  expect([askText(UP, 10080), askText(UP, 120), askText(DOWN, 60), askText(UP, 90), askText(UP, undefined)]).toEqual(
    ['Higher in 7 days?', 'Higher in 2 hours?', 'Lower in 1 hour?', 'Higher in 90 minutes?', 'Higher in 24 hours?']);
});
