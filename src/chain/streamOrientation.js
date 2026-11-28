// ONE place that decides how a registry stream's stored value is shown, and what that means for Up and Down: the
// dapp's module (contract/satori-ui/src/lib/streamOrientation.ts), ported.
//
// A Uniswap stream stores a raw TICK, because price is 1.0001^tick: monotonic, so a direction survives with no
// fixed-point maths in Solidity. Right for scoring, unreadable for a person, and for many pools the readable price
// runs BACKWARDS against the tick. Base's SATORI/USDC pool (token0 USDC, token1 SATORI), read 2026-11-28:
//
//   tick 290116  ->  3.97 SATORI per USDC  ->  0.252 USDC per SATORI
//
// The pool's own price rises with the tick; the readable one falls. So showing the readable number means everything
// after it flips too: the chart's line, each Up or Down shown, and the direction a press sends. Get one of them wrong
// and a person reading the chart presses Up and the chain records the opposite. Hence one module and one flag, not a
// flip in each screen.
//
// The chain is untouched: it always scores the tick, and what the app keeps (a batch, a play, a day's calls) stays as
// the chain scores it. Only what is shown, and what a press means, go through here.
import { UP, DOWN } from './index.js';

/** A stream shown as it is stored: not a price stream, or its pool's pair is not known. */
export const NEUTRAL = { isTick: false, inverted: false, unitLabel: '' };

/**
 * A stream's orientation, from its display (chain.streamDisplays; `tickPrice`: its pool's pair): { isTick, inverted,
 * unitLabel }. inverted: the pool's own price (token1 per token0) is under 1, so the readable quote is its inverse, and
 * everything a person sees flips with it. From the POOL, whose token order is by address, never from the stream's name
 * (free text). unitLabel: what the quote is, 'USDC per SATORI'.
 */
export function orientationOf(display) {
  const tp = display?.tickPrice;
  if (!tp) return NEUTRAL;
  // the price at tick 0 decides for the whole pool: the decimals' gap is far wider than any real tick range, so it
  // never flips as the price moves (by the live tick it could, in the middle of a chart)
  const inverted = 10 ** (tp.decimals0 - tp.decimals1) < 1;
  return { isTick: true, inverted, unitLabel: inverted ? `${tp.symbol0} per ${tp.symbol1}` : `${tp.symbol1} per ${tp.symbol0}` };
}

/**
 * The number to show and to plot for a stored tick, or null (not a price stream, or a tick out of range): the caller
 * keeps the stored value as before. A chart plots this too: drawn from ticks under inverted numbers, its line would
 * climb as they fell.
 */
export function displayValueOf(tick, display) {
  const tp = display?.tickPrice;
  if (!tp || !Number.isFinite(tick)) return null;
  const native = 1.0001 ** tick * 10 ** (tp.decimals0 - tp.decimals1);
  if (!Number.isFinite(native) || native <= 0) return null;
  const shown = orientationOf(display).inverted ? 1 / native : native;
  return Number.isFinite(shown) ? shown : null;
}

// a direction as the app holds one: the chain's UP and DOWN, or the words (a model's, a day's calls, an agent's pick)
const OTHER = { [UP]: DOWN, [DOWN]: UP, up: 'down', down: 'up' };

/**
 * A press, on what is shown, as the direction the chain is sent: on an inverted stream "the price I see goes up" is
 * "the tick goes down". It takes the orientation the chart was drawn with: a disagreement here costs money.
 */
export const directionToChain = (pressed, o) => (o.inverted ? OTHER[pressed] ?? pressed : pressed);

/** A direction as the chain keeps it, as a person should see it: the same swap, back. */
export const directionToDisplay = directionToChain;

// By stream id
// Some surfaces hold a stream's display (the game, Contract Streams: they asked for it). Others hold only a stream id
// and what was sent (the last batch, a model, a day's calls). So each read of the displays leaves the pairs it found
// here (neuron/base.js displaysOf), and the others read them at once, with no call to the chain. Kept on this device
// for good, as a pool's tokens and their decimals never change. A stream not known is NEUTRAL, drawn as before: so on
// a device's first visit, until the first read. No press is sent by this: a press maps by the display its chart had.

const STORE_KEY = 'satori-stream-orientation';
let kept = null; // by stream id: { decimals0, decimals1, symbol0, symbol1 }

function store() {
  if (kept) return kept;
  try {
    const was = JSON.parse(globalThis.localStorage?.getItem(STORE_KEY) ?? 'null');
    kept = was && typeof was === 'object' ? was : {};
  } catch {
    kept = {}; // storage blocked, or not what this wrote: this visit only
  }
  return kept;
}

/**
 * Keep the pair a read found for a stream. A display without one changes nothing: not a price stream, or its pool did
 * not answer this time. Returns whether it was news (what shows it by id is then read again).
 */
export function rememberOrientation(streamId, display) {
  const tp = display?.tickPrice;
  const was = store()[streamId];
  if (!tp || (was && Object.keys(tp).every((k) => was[k] === tp[k]))) return false;
  store()[streamId] = { ...tp };
  try { globalThis.localStorage?.setItem(STORE_KEY, JSON.stringify(store())); } catch { /* storage blocked: this visit only */ }
  return true;
}

/** A stream's display by its id, as far as it was kept ({ tickPrice }, for displayValueOf and orientationOf), or null. */
export const displayFor = (streamId) => (store()[streamId] ? { tickPrice: store()[streamId] } : null);

/** A stream's orientation by its id: NEUTRAL when it is not known. */
export const orientationFor = (streamId) => orientationOf(displayFor(streamId));
