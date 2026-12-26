// What Settings' row of the daily run says (src/ui/settings.js), where the phone app runs the job: `d` is the run's
// status (src/neuron/daily.js status()), null until read.
import { fmtWhen } from './format.js';
import { shortHash } from '../util.js';

/** What it does, and when: on from the start, at the time of day the first prediction saved. */
export function dailySentence(d) {
  if (!d) return '';
  if (!d.on) return "Off: Satori predicts only while it's open.";
  if (d.minute == null) return 'Satori predicts once a day for every wallet here, with the app closed. Your first prediction sets the time.';
  return `Satori predicts once a day at about ${d.time} for every wallet here, with the app closed.`; // 24 h, as the last run's
}

/** When it ran, or that it is running now. */
export function dailyWhen(d) {
  if (!d) return '';
  const last = d.last ? `ast run ${fmtWhen(d.last.at)}` : '';
  if (d.running) return `Running now…${last && ` · l${last}`}`;
  return last ? `L${last}` : 'Not run yet';
}

const predictions = (n) => `sent ${n} prediction${n === 1 ? '' : 's'}`;
const SAYS = {
  sent: (p) => predictions(p.count),
  none: (p) => `nothing to send${p.why ? `: ${p.why}` : ''}`,
  unstaked: () => 'not staked, so nothing to send',
  played: () => 'already sent this round',
  manual: () => 'not sent: you play it by hand',
  not: (p) => `not sent: ${p.why}`,
};
const PARTS = [['offchain', 'Satori Service'], ['game', 'Satori contract']];

/**
 * The last run, a row per wallet in the list now (`wallets`: state.wallets.wallets), by its name, or its address while it
 * has none. What failed for now is tried again, unless the run is off.
 */
export function dailyRows(d, wallets) {
  const again = d?.on ? ' · will try again' : '';
  return (d?.last?.wallets ?? []).flatMap((entry) => {
    const w = wallets.find((x) => x.id === entry.id);
    if (!w) return []; // removed since
    const lines = PARTS.flatMap(([key, label]) => {
      const part = entry[key];
      return part ? [`${label}: ${SAYS[part.state](part)}${part.retry ? again : ''}`] : [];
    });
    if (!entry.done && entry.why) lines.push(`Not finished: ${entry.why}${again}`);
    return [{ id: entry.id, name: w.name || shortHash(entry.address ?? w.address), lines }];
  });
}
