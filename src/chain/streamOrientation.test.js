// How a price stream's tick is shown, and what Up and Down mean on it (src/chain/streamOrientation.js), on Base's three
// price streams as read on 2026-11-28: SATORI/USDC and cbBTC/USDC read upside down, WETH/USDC does not.
import { afterEach, describe, expect, test, vi } from 'vitest';
import { UP, DOWN } from './index.js';
import {
  NEUTRAL, orientationOf, displayValueOf, directionToChain, directionToDisplay, rememberOrientation, displayFor, orientationFor,
} from './streamOrientation.js';

const tick = (tickPrice) => ({ decimals: 0, unit: 'tick', label: 'Uniswap V3 TWAP tick', ...(tickPrice ? { tickPrice } : {}) });
const SATORI_USDC = tick({ decimals0: 6, decimals1: 18, symbol0: 'USDC', symbol1: 'SATORI' });
const WETH_USDC = tick({ decimals0: 18, decimals1: 6, symbol0: 'WETH', symbol1: 'USDC' });
const CBBTC_USDC = tick({ decimals0: 6, decimals1: 8, symbol0: 'USDC', symbol1: 'cbBTC' });

describe('the orientation comes from the pool, never from the name', () => {
  test('inverted when the pool\'s own price (token1 per token0) is under 1 at tick 0: the readable quote is its inverse', () => {
    expect(orientationOf(SATORI_USDC)).toEqual({ isTick: true, inverted: true, unitLabel: 'USDC per SATORI' });
    expect(orientationOf(WETH_USDC)).toEqual({ isTick: true, inverted: false, unitLabel: 'USDC per WETH' });
    expect(orientationOf(CBBTC_USDC)).toEqual({ isTick: true, inverted: true, unitLabel: 'USDC per cbBTC' });
  });
  test('no pair (not a price stream, or its pool did not answer): neutral, nothing changes', () => {
    for (const d of [null, undefined, tick(), { decimals: 18, unit: 'SATORI', label: 'Net prediction flow' }]) {
      expect(orientationOf(d)).toBe(NEUTRAL);
      expect(displayValueOf(290116, d)).toBe(null);
    }
    expect(NEUTRAL).toEqual({ isTick: false, inverted: false, unitLabel: '' });
  });
});

describe('the number shown and plotted for a tick', () => {
  test('SATORI/USDC: tick 290116 is 3.97 SATORI per USDC, shown as 0.25 USDC per SATORI', () => {
    expect(displayValueOf(290116, SATORI_USDC)).toBeCloseTo(0.251798, 6);
  });
  test('WETH/USDC and cbBTC/USDC', () => {
    expect(displayValueOf(-202264, WETH_USDC)).toBeCloseTo(1645.22, 2);
    expect(displayValueOf(-63859, CBBTC_USDC)).toBeCloseTo(59322.91, 2);
  });
  test('an inverted stream\'s price falls as its tick rises; another\'s rises with it', () => {
    expect(displayValueOf(290200, SATORI_USDC)).toBeLessThan(displayValueOf(290000, SATORI_USDC));
    expect(displayValueOf(-202000, WETH_USDC)).toBeGreaterThan(displayValueOf(-202264, WETH_USDC));
  });
  test('a tick out of range, or not a number: null (the caller keeps the raw value), never Infinity', () => {
    for (const t of [99_999_999, -99_999_999, NaN, Infinity]) {
      expect(displayValueOf(t, SATORI_USDC)).toBe(null);
      expect(displayValueOf(t, WETH_USDC)).toBe(null);
    }
  });
});

describe('Up and Down: what is pressed and shown against what the chain scores', () => {
  const [inverted, plain] = [orientationOf(SATORI_USDC), orientationOf(WETH_USDC)];
  test('an Up press on an inverted stream sends DOWN to the chain; a stored DOWN shows as Up', () => {
    expect(directionToChain(UP, inverted)).toBe(DOWN);
    expect(directionToChain(DOWN, inverted)).toBe(UP);
    expect(directionToDisplay(DOWN, inverted)).toBe(UP);
    expect(directionToDisplay(UP, inverted)).toBe(DOWN);
  });
  test('any other stream: as pressed, as stored', () => {
    for (const o of [plain, NEUTRAL]) {
      expect([directionToChain(UP, o), directionToChain(DOWN, o), directionToDisplay(UP, o), directionToDisplay(DOWN, o)]).toEqual([UP, DOWN, UP, DOWN]);
    }
  });
  test('the words too (a model\'s direction, a day\'s calls, an agent\'s pick); what is neither stays', () => {
    expect([directionToDisplay('down', inverted), directionToDisplay('up', inverted), directionToChain('up', inverted)]).toEqual(['up', 'down', 'down']);
    expect([directionToDisplay('up', plain), directionToDisplay('flat', inverted), directionToDisplay(null, inverted)]).toEqual(['up', 'flat', null]);
  });
});

describe('a stream known by its id alone: what a probe found is kept', () => {
  const memory = () => {
    const m = new Map();
    return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), m };
  };
  afterEach(() => vi.unstubAllGlobals());

  test('unknown: neutral, as before; remembered: its pair and orientation', () => {
    expect(displayFor(41)).toBe(null);
    expect(orientationFor(41)).toBe(NEUTRAL);
    expect(orientationFor(null)).toBe(NEUTRAL);
    expect(rememberOrientation(41, SATORI_USDC)).toBe(true); // news
    expect(rememberOrientation(41, SATORI_USDC)).toBe(false); // the same again
    expect(displayFor(41)).toEqual({ tickPrice: SATORI_USDC.tickPrice });
    expect(orientationFor(41)).toMatchObject({ inverted: true, unitLabel: 'USDC per SATORI' });
    expect(displayValueOf(290116, displayFor(41))).toBeCloseTo(0.251798, 6);
  });
  test('a display without a pair changes nothing: a probe that failed does not forget the pool', () => {
    rememberOrientation(42, WETH_USDC);
    expect(rememberOrientation(42, tick())).toBe(false);
    expect(rememberOrientation(42, null)).toBe(false);
    expect(orientationFor(42)).toMatchObject({ isTick: true, inverted: false });
  });
  test('kept on this device (a pool\'s decimals never change): the next visit knows it before any probe', async () => {
    const storage = memory();
    vi.stubGlobal('localStorage', storage);
    vi.resetModules();
    const first = await import('./streamOrientation.js');
    first.rememberOrientation(2, SATORI_USDC);
    expect(JSON.parse(storage.m.get('satori-stream-orientation'))).toEqual({ 2: SATORI_USDC.tickPrice });
    vi.resetModules();
    const next = await import('./streamOrientation.js'); // a new visit: nothing in memory
    expect(next.orientationFor(2)).toMatchObject({ inverted: true });
    expect(next.orientationFor(3)).toEqual(NEUTRAL);
  });
  test('storage blocked, or holding something else: this visit only, nothing thrown', async () => {
    vi.stubGlobal('localStorage', { getItem() { throw new Error('SecurityError'); }, setItem() { throw new Error('SecurityError'); } });
    vi.resetModules();
    const blocked = await import('./streamOrientation.js');
    expect(blocked.orientationFor(2)).toEqual(NEUTRAL);
    expect(blocked.rememberOrientation(2, SATORI_USDC)).toBe(true);
    expect(blocked.orientationFor(2)).toMatchObject({ inverted: true });
    const junk = memory();
    junk.setItem('satori-stream-orientation', '"junk"');
    vi.stubGlobal('localStorage', junk);
    vi.resetModules();
    expect((await import('./streamOrientation.js')).orientationFor(2)).toEqual(NEUTRAL);
  });
});
