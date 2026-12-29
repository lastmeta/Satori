// The Game tab's flow (docs/design/base.md#the-game), pure: which streams it shows and in what order, when Submit
// shows early, the chart's line and the latest value's words. src/ui/game.js draws it; main.js keeps its state.
import { valueText } from './format.js';
import { UP } from '../chain/index.js';
import { displayValueOf, directionToChain, directionToDisplay, orientationOf } from '../chain/streamOrientation.js';

const WAIT = { DuplicatePrediction: 'already predicted this round', AlreadyPredicted: 'already predicted this round' };

/**
 * Already predicted this round (the app's own batch, say): played as if nothing were wrong,
 * and on Submit not sent, just done (it changes nothing for the person, and must not confuse them).
 */
export const played = (s) => s.blocked in WAIT;

const byWeight = (a, b) => (BigInt(b.weight) > BigInt(a.weight) ? 1 : BigInt(b.weight) < BigInt(a.weight) ? -1 : a.streamId - b.streamId);
const favFirst = (list, favorites) => [...favorites.map((id) => list.find((s) => s.streamId === id)).filter(Boolean),
  ...list.filter((s) => !favorites.includes(s.streamId)).sort(byWeight)];

/**
 * The streams to play, in order: the playable ones (not `blocked`, or only already played). The reward-eligible ones
 * (voting weight > 0) first: favorites as starred, then by weight, the most rewarding first; then the ineligible ones,
 * favorites first. → { queue, split } (split: how many are eligible; the submit screen comes between the two)
 */
export function queueOf(streams, favorites = []) {
  const playable = streams.filter((s) => !s.blocked || played(s));
  const eligible = favFirst(playable.filter((s) => BigInt(s.weight) > 0n), favorites);
  return { queue: [...eligible, ...favFirst(playable.filter((s) => BigInt(s.weight) === 0n), favorites)], split: eligible.length };
}

/**
 * One move (dir 1: on, -1: back) from where the player is: { screen: 'play' | 'submit', index } (index: the stream
 * shown, or on the submit screen the one that comes next), or null (nothing there). The submit screen sits after the
 * eligible streams and again after the last; from it the player goes on to the rest.
 */
export function stepOf({ screen, index, length, split }, dir) {
  const gate = split > 0 && split < length; // the eligible streams, then a submit screen, then the ineligible ones
  if (dir > 0) {
    if (screen === 'submit') return index < length ? { screen: 'play', index } : null;
    const i = index + 1;
    return i >= length || (gate && i === split) ? { screen: 'submit', index: i } : { screen: 'play', index: i };
  }
  if (screen === 'submit') return index > 0 ? { screen: 'play', index: index - 1 } : null;
  if (gate && index === split) return { screen: 'submit', index };
  return index > 0 ? { screen: 'play', index: index - 1 } : null;
}

/** How many of the queue's first streams are favorites. */
export const favoritesIn = (queue, favorites = []) => queue.filter((s) => favorites.includes(s.streamId)).length;

/**
 * Submit shows under the buttons once something was predicted and either every favorite (more than one) has been
 * shown, or the player went on past the submit screen (the ineligible streams).
 */
export const submitEarly = ({ index, favorites, picks, split = 0 }) => picks > 0 && ((favorites > 1 && index >= favorites) || (split > 0 && index >= split));

/**
 * The latest value as the game shows it, above the chart: the number, Sentiment streams too, in
 * the stream's own units: the chain keeps an integer with the adapter's `decimals` after the point (`display`; a
 * Sentiment stream's 18: 999999228392505300 is 0.999999); a price stream's tick as its price (valueText).
 */
export function latestText(stream, at = null) {
  const h = stream?.history ?? [];
  const x = at == null ? h.at(-1) : h[at];
  return x ? valueText(x.value, stream.display) : '';
}

/**
 * A stream's history as the chart plots it: a price stream's ticks as the prices shown, so the line moves the way the
 * numbers do (read upside down, rising ticks draw a falling line: chain/streamOrientation.js); any other stream's as it is.
 */
export function shownHistory(stream) {
  if (!orientationOf(stream.display).isTick) return stream.history;
  return stream.history.map((x) => ({ ...x, value: displayValueOf(Number(x.value), stream.display) ?? Number(x.value) }));
}

/**
 * What the arrow asks, in the game's own duration (minutes, the chain's targetMinutes; unread: the daily one), as
 * Satori Daily words it (PredictionButtons.tsx formatTargetDuration).
 */
export function askText(direction, targetMinutes) {
  const m = targetMinutes > 0 ? targetMinutes : 1440;
  const span = m === 1440 ? '24 hours' : m % 1440 === 0 ? `${m / 1440} days` : m === 60 ? '1 hour' : m % 60 === 0 ? `${m / 60} hours` : `${m} minutes`;
  return `${direction === UP ? 'Higher' : 'Lower'} in ${span}?`;
}

/**
 * A press on a stream (UP or DOWN, on what is shown) as the call to send: { stream, direction }, the direction the
 * chain scores. On an inverted price stream that is the opposite of the press, by the display its chart was drawn with.
 */
export const callOf = (stream, pressed) => ({ stream, direction: directionToChain(pressed, orientationOf(stream.display)) });

/**
 * A noted play (its `calls`: [{ streamId, name, direction }], kept as the chain scores them) as it is shown: each call the
 * way its stream's shown value was called, by that stream's display in `streams` (the game's read: what the play
 * screen draws with). Without calls: as it is.
 */
export const shownPlay = (play, streams) => (play?.calls ? { ...play, calls: play.calls.map((c) => ({ ...c,
  direction: directionToDisplay(c.direction, orientationOf(streams.find((s) => s.streamId === c.streamId)?.display)) })) } : play);

/**
 * The chart's point under a finger at `frac` (0 left, 1 right) of its width: { i, x, y } in the chart's 100 × 100 box,
 * the nearest of `history`'s points as linePoints draws them; null with none.
 */
export function pointAt(history, frac) {
  const pts = linePoints(history).split(' ').filter(Boolean).map((p) => p.split(',').map(Number));
  if (!pts.length) return null;
  const n = history.length;
  const i = n === 1 ? 0 : Math.round(Math.min(1, Math.max(0, frac)) * (n - 1));
  const [x, y] = n === 1 ? [Math.min(1, Math.max(0, frac)) * 100, pts[0][1]] : pts[i];
  return { i, x, y };
}

/** The chart's line: SVG points in a w × h box, oldest on the left; flat when every value is the same. */
export function linePoints(history, w = 100, h = 100) {
  const v = history.map((x) => Number(x.value));
  if (!v.length) return '';
  if (v.length === 1) return `0,${h / 2} ${w},${h / 2}`;
  const lo = Math.min(...v);
  const span = Math.max(...v) - lo;
  const pad = h * 0.08;
  return v.map((x, i) => `${+(i * w / (v.length - 1)).toFixed(2)},${+(span ? pad + (h - 2 * pad) * (1 - (x - lo) / span) : h / 2).toFixed(2)}`).join(' ');
}

/** Nothing to play: why, calmly, with what to do (CLAUDE.md, waits aren't problems). */
export function nothingText(streams) {
  if (!streams.length) return 'No games on the Satori contract yet.';
  const why = streams.map((s) => s.blocked);
  if (why.every((w) => w === 'Delegated')) return "Your wallet is staked with another address, so it can't play here. Unstake on the Wallet tab to play.";
  return 'Unable to predict right now. Come back later.';
}

/**
 * When the player can predict again after a play (unix seconds): the next round, at 00:00 UTC. Every daily game,
 * Sentiment ones included, takes one prediction a round (SatoriEngine.sol:762-769: M22 reverted, live since D8).
 */
export const opensAgain = (sent) => (sent.round + 1) * 86_400;

/** The countdown to `at` from `now` (unix seconds): 'You can predict again in 7 h 12 min.' */
export function againText(at, now) {
  const m = Math.ceil((at - now) / 60);
  if (m <= 0) return 'You can predict again now.';
  return `You can predict again in ${m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`}.`;
}
