import { describe, expect, it } from 'vitest';
import { outcomePairs, typicalMiss } from './outcomes.js';

const H = 100;

describe('outcomePairs', () => {
  it('pairs each forecast with the first value at or after its time, oldest first', () => {
    const history = [{ ts: 0, value: 1 }, { ts: 100, value: 2 }, { ts: 200, value: 3 }, { ts: 300, value: 4 }];
    expect(outcomePairs([{ at: 100, value: 2.5 }, { at: 0, value: 1.5 }], history, H)).toEqual([
      { ts: 100, predicted: 1.5, actual: 2, was: 1 }, { ts: 200, predicted: 2.5, actual: 3, was: 2 }]);
  });

  it('leaves out forecasts whose time has not come, and outcomes too late after it', () => {
    const history = [{ ts: 0, value: 1 }, { ts: 260, value: 5 }];
    expect(outcomePairs([{ at: 0, value: 2 }, { at: 300, value: 9 }], history, H)).toEqual([]); // 260 is 160 past 100
    expect(outcomePairs([{ at: 120, value: 2 }], history, H)).toEqual([{ ts: 260, predicted: 2, actual: 5, was: 1 }]);
  });

  it('an outcome forecast twice keeps the latest forecast', () => {
    const history = [{ ts: 100, value: 7 }];
    // made before the first value read: nothing no change could have guessed
    expect(outcomePairs([{ at: -10, value: 1 }, { at: 0, value: 2 }], history, H)).toEqual([{ ts: 100, predicted: 2, actual: 7 }]);
  });

  it('keeps the last n, and skips values that are not numbers', () => {
    const history = Array.from({ length: 10 }, (_, i) => ({ ts: (i + 1) * H, value: i }));
    const forecasts = Array.from({ length: 10 }, (_, i) => ({ at: i * H, value: i + 0.5 })).concat([{ at: 5, value: NaN }]);
    const pairs = outcomePairs(forecasts, history, H, 3);
    expect(pairs.map((p) => p.ts)).toEqual([800, 900, 1000]);
  });

  it('the typical miss is the median error, beside guessing no change from the value when the forecast was made', () => {
    const pairs = [{ ts: 1, predicted: 10, actual: 11, was: 14 }, { ts: 2, predicted: 10, actual: 13, was: 13 },
      { ts: 3, predicted: 10, actual: 20, was: 18 }, { ts: 4, predicted: 0, actual: 100 }]; // no `was`: counted in neither
    expect(typicalMiss(pairs)).toEqual({ off: 3, still: 2 });
    expect(typicalMiss(pairs.slice(0, 1))).toBeNull();
    expect(typicalMiss([])).toBeNull();
  });
});
