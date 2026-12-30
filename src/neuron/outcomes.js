// How a model's forecasts did (docs/design/models.md#how-its-forecasts-did): each forecast this app made, beside the
// value that came at the time it was for, as the Prediction Streams card draws a record (src/ui/record.js recordChart).
// Pure: the drill-in reads the forecasts and the history, this pairs them.

import { median } from '../engine/index.js';

export const OUTCOMES_N = 50; // the last 50 outcomes drawn

/**
 * Pairs of { ts, predicted, actual, was }, oldest first, the last `n`: for each forecast ({ at, value }: made at `at`
 * for `at + horizon`), the first observation at or after that time, if it came within half a horizon of it; an outcome
 * forecast more than once keeps the latest forecast made for it. Forecasts whose time has not come are left out.
 * `was`: the value when it was made (no change's guess), left off when the history starts after that.
 * @param {{ at: number, value: number }[]} forecasts
 * @param {{ ts: number, value: number }[]} history
 */
export function outcomePairs(forecasts, history, horizon, n = OUTCOMES_N) {
  const points = history.filter((p) => Number.isFinite(p.value)).sort((a, b) => a.ts - b.ts);
  const byOutcome = new Map();
  for (const f of [...forecasts].filter((x) => Number.isFinite(x.value)).sort((a, b) => a.at - b.at)) {
    const due = f.at + horizon;
    const i = firstAtOrAfter(points, due);
    if (i < 0 || points[i].ts - due > horizon / 2) continue;
    const after = firstAtOrAfter(points, f.at); // the value when it was made: at `at`, else the one before
    const was = points[after]?.ts === f.at ? points[after] : points[(after < 0 ? points.length : after) - 1];
    byOutcome.set(points[i].ts, { ts: points[i].ts, predicted: f.value, actual: points[i].value, ...(was && { was: was.value }) });
  }
  return [...byOutcome.values()].sort((a, b) => a.ts - b.ts).slice(-n);
}

/**
 * How far off the forecasts typically were on these outcomes, and no change on the same ones: the median of each, as
 * the model's backtest takes it. null below two.
 * @returns {{off: number, still: number}|null}
 */
export function typicalMiss(pairs) {
  const both = pairs.filter((p) => p.was != null);
  if (both.length < 2) return null;
  return { off: median(both.map((p) => Math.abs(p.predicted - p.actual))), still: median(both.map((p) => Math.abs(p.was - p.actual))) };
}

function firstAtOrAfter(points, ts) {
  let lo = 0;
  let hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].ts < ts) lo = mid + 1;
    else hi = mid;
  }
  return lo < points.length ? lo : -1;
}
