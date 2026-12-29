// The engine (docs/design/engine.md): a one-stream, lag-1 cut of namaste_club's
// Bayesian VAR (../namaste_club), in Satori Lite's interface:
//   forecast(points, { step, horizon }) → { model, t1, t2, value, horizon, phi?, weight? } | null
//   explainForecast(points, { step, horizon }) → the same, with { rows, tests, score, persist } (the Models tab's)
// points: [{ ts, value }] (ts in unix seconds), all of a stream's history.
// step: the bucket in seconds (12 h for central's streams, a relay stream's
// cadence); horizon: how far ahead `value` is, one cadence of the stream
// (docs/design/engine.md#the-step-and-the-horizon): 24 h for central (two 12 h steps: t2, as Lite sends),
// a relay stream's cadence, a Base stream's max(24 h, cadence). t1 and t2 are
// one and two steps ahead.
// `bar1`: a Bayesian AR(1) on 12 h returns, shrunk toward the random walk,
// iterated two 12 h steps (t1, t2), each clamped, then faded toward persistence
// by a weight from a rolling backtest. `bar1d`: the same on changes
// (v_k − v_{k−1}) for a series with any value ≤ 0, such as a named stream's
// signed counter, where returns mean nothing. `naive`: t1 = t2 = the last value.
// Pure functions.

export const STEP_S = 43_200; // 12 h buckets, UTC-aligned (features.py:22, regrid_history.py:39)
export const LAMBDA1 = 0.2; // own-lag prior sd (bvar.py:88)
export const SIGMA2_FLOOR = 1e-6; // bvar.py:180
export const MIN_EXTRA_ROWS = 5; // rows ≥ features + 5 (bvar.py:158)
export const HORIZON_STEPS = 2; // the default horizon: 2 × 12 h = central's 24 h (bvar.py:285)
export const MAX_STEP_RETURN = 0.5; // bvar.py:286
export const MIN_SPACING_S = 6 * 3600; // the first lag's span at 12 h, half a step (pool.py:872)
export const HOLDOUT = 28; // backtest origins, borrowed from the λ tuner's holdout (models.py:552)
export const MIN_SAMPLES = 5; // calibration.py:34
export const DEFAULT_WEIGHT = 1; // calibration.py:33

export const finiteOr0 = (x) => (Number.isFinite(x) ? x : 0);
export const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

/** Returns (all values positive) or changes (any value ≤ 0): how a step is measured, compounded and applied. */
export const RETURNS = {
  model: 'bar1',
  change: (a, b) => b / a - 1,
  cap: () => MAX_STEP_RETURN,
  path: (...q) => q.map((_, i) => q.slice(0, i + 1).reduce((g, x) => g * (1 + x), 1)), // growth after each step
  apply: (last, g, w) => blend(last, g, w),
  raw: (x, g) => x * g, // the backtest's unfaded forecast
  error: (x, a) => Math.abs(x - a) / a, // relative (calibration.py)
};
export const CHANGES = {
  model: 'bar1d',
  change: (a, b) => b - a,
  cap: (r) => Math.max(0, ...r.filter((x) => x !== null).map(Math.abs)), // no step larger than the largest change seen
  path: (...q) => q.map((_, i) => q.slice(0, i + 1).reduce((d, x) => d + x, 0)), // the change after each step
  apply: (last, d, w) => {
    const x = last + w * d;
    return Number.isFinite(x) ? x : last;
  },
  raw: (x, d) => x + d,
  error: (x, a) => Math.abs(x - a), // absolute: a level may be 0
};

/** How many steps reach the horizon: the nearest whole number, at least one. */
export const horizonSteps = (step, horizon) => Math.max(1, Math.round(horizon / step));

/**
 * @param {Iterable<{ts: number, value: number}>} points
 * @param {{lambda1?: number, weight?: number, step?: number, horizon?: number}} [options] weight forces the fade
 *   (namaste_club's MODEL_WEIGHT); step is the bucket in seconds (t1 is one step ahead, t2 two); horizon is how far
 *   ahead `value` is (two steps by default), and what the backtest that sets the fade scores
 */
export function forecast(points, options) {
  return run(points, options, false)?.f ?? null;
}

/**
 * The same forecast, with what the Models tab shows (docs/design/models.md): `rows` (the lag pairs it was fit on),
 * `tests` (its backtest's origins), `score` (the median error of its unfaded forecast there) and `persist` (no
 * change's, on the same origins); score and persist are null below MIN_SAMPLES tests. A forced weight still runs
 * the backtest here.
 */
export function explainForecast(points, options) {
  const r = run(points, options, true);
  return r && { ...r.f, ...r.diag };
}

function run(points, { lambda1 = LAMBDA1, weight, step = STEP_S, horizon = HORIZON_STEPS * step } = {}, explain = false) {
  const p = Array.from(points).filter((o) => Number.isFinite(o?.ts) && Number.isFinite(o?.value))
    .sort((a, b) => a.ts - b.ts);
  if (!p.length) return null;
  const n = horizonSteps(step, horizon);
  const last = p.at(-1).value;
  const naive = { model: 'naive', t1: last, t2: last, value: last, horizon: n * step };
  const m = p.every((o) => o.value > 0) ? RETURNS : CHANGES;

  const buckets = new Map(); // bucket → its last value (models.py:262-264)
  for (const { ts, value } of p) buckets.set(Math.floor(ts / step), value);
  const b = [...buckets.keys()];
  const v = [...buckets.values()];
  const r = b.map((k, i) => (i && k - b[i - 1] === 1 ? finiteOr0(m.change(v[i - 1], v[i])) : null)); // none across a gap

  const pairs = pairSums();
  for (let k = 0; k < b.length; k++) addPair(pairs, r, k);
  if (pairs.N < 1 + MIN_EXTRA_ROWS) return { f: naive, diag: { rows: pairs.N, tests: 0, score: null, persist: null } };
  const phi = fitPhi(pairs, lambda1);
  const cap = m.cap(r);
  // the backtest scores only origins where the transform, as known then, is this one: from the first value ≤ 0 on
  const since = m === CHANGES ? Math.floor(p.find((o) => !(o.value > 0)).ts / step) : -Infinity;
  const bt = weight === undefined || explain ? backtest(b, v, r, lambda1, m, n, since) : null;
  const w = weight ?? fadeWeight(bt.me, bt.pe);
  const t = m.path(...steps(phi, firstLag(p, step, m), cap, Math.max(n, HORIZON_STEPS))).map((x) => m.apply(last, x, w));
  const f = { model: m.model, t1: t[0], t2: t[1], value: t[n - 1], horizon: n * step, phi, weight: w };
  const scored = bt?.me.length >= MIN_SAMPLES;
  return { f, diag: bt && { rows: pairs.N, tests: bt.me.length, score: scored ? median(bt.me) : null, persist: scored ? median(bt.pe) : null } };
}

/** Running sums of the lag-1 regression rows (r[k−1], r[k]): all the fit needs, so the backtest adds each row once. */
const pairSums = () => ({ N: 0, x: 0, y: 0, xx: 0, xy: 0, yy: 0 });
/** Adds row k to the sums when r[k−1] and r[k] are both present. */
function addPair(s, r, k) {
  if (k < 2 || r[k - 1] === null || r[k] === null) return;
  const x = r[k - 1];
  const y = r[k];
  s.N++;
  s.x += x;
  s.y += y;
  s.xx += x * x;
  s.xy += x * y;
  s.yy += y * y;
}

/**
 * The posterior mean of y = φ·x + e under φ ~ N(0, λ1²), with σ² the variance
 * of the OLS residuals (bvar.py:177-229 with one regressor), from the rows' sums
 * as bvar.js's fitSums: Σ res² = Σ y² − ols·Σ xy at the OLS solution.
 */
function fitPhi(s, lambda1) {
  const ols = s.xx > 0 ? s.xy / s.xx : 0;
  const sigma2 = Math.max((s.yy - ols * s.xy) / s.N - ((s.y - ols * s.x) / s.N) ** 2, SIGMA2_FLOOR);
  return s.xy / (s.xx + sigma2 / lambda1 ** 2);
}

/**
 * The newest step: the change from the newest value ≥ half a step older (6 h at 12 h)
 * (pool.py:889-900). 0 when there is none or when it is more than two steps old (a closed tab).
 */
export function firstLag(p, step, m = RETURNS) {
  const { ts, value } = p.at(-1);
  let j = p.length - 2;
  while (j >= 0 && ts - p[j].ts < MIN_SPACING_S * (step / STEP_S)) j--;
  if (j < 0 || ts - p[j].ts > HORIZON_STEPS * step) return 0;
  return finiteOr0(m.change(p[j].value, value));
}

/** The next steps: each is φ × the one before, clamped to ±cap (bvar.py:316-339). */
function steps(phi, r0, cap, count = HORIZON_STEPS) {
  const out = [];
  let r = r0;
  for (let k = 0; k < count; k++) {
    r = clamp(finiteOr0(phi * r), -cap, cap);
    out.push(r);
  }
  return out;
}

/** Growth after each step, on returns (bvar.py:316-339). */
export const iterate = (phi, r0) => RETURNS.path(...steps(phi, r0, MAX_STEP_RETURN));

/** last·(1 + w·(g − 1)), with pool.py's guards (calibration.py:108-119; pool.py:1005-1016). */
export function blend(last, g, w) {
  const growth = Number.isFinite(g) && g > 0 ? g : 1;
  const x = last * (1 + w * (growth - 1));
  return Number.isFinite(x) && x > 0 ? x : last;
}

/** Fade by how badly the model trails persistence (calibration.py:39-50). */
export function weightFromErrors(modelErr, persistErr) {
  if (persistErr <= 0) return modelErr > 0 ? 0 : DEFAULT_WEIGHT;
  return clamp(2 - modelErr / persistErr, 0, 1);
}

/** The weight from error samples: no opinion below MIN_SAMPLES (calibration.py:84-89). */
export function fadeWeight(modelErrs, persistErrs) {
  if (modelErrs.length < MIN_SAMPLES) return DEFAULT_WEIGHT;
  return weightFromErrors(median(modelErrs), median(persistErrs));
}

export function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * The rolling backtest that sets the fade: of the last HOLDOUT origins o, those
 * with buckets o..o+n back to back (n steps to the horizon) and, for a change
 * series, from its first value ≤ 0 on (`since`: before it the stream was on
 * returns); fit on the pairs up to o, forecast n steps from v[o], clamped by the
 * largest step up to o, and score against v[o+n], as persistence (v[o]) is scored.
 * Nothing after o is used but the actual. → { me, pe }: the model's errors and persistence's
 */
function backtest(b, v, r, lambda1, m = RETURNS, n = HORIZON_STEPS, since = -Infinity) {
  const me = [];
  const pe = [];
  const L = b.length - 1;
  const first = Math.max(2, L - n + 1 - HOLDOUT);
  const pairs = pairSums(); // the rows up to o
  let largest = 0; // the largest |change| up to o: a change series' clamp then
  for (let o = 0; o + n <= L; o++) {
    addPair(pairs, r, o);
    if (r[o] !== null) largest = Math.max(largest, Math.abs(r[o]));
    if (o < first || b[o + n] - b[o] !== n || b[o] < since || pairs.N < 1 + MIN_EXTRA_ROWS) continue;
    const x = m.path(...steps(fitPhi(pairs, lambda1), r[o] ?? 0, m.cap([largest]), n))[n - 1];
    const a = v[o + n];
    me.push(m.error(m.raw(v[o], x), a));
    pe.push(m.error(v[o], a));
  }
  return { me, pe };
}
