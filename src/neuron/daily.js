// The daily run, for the Satori phone app (the owner, 2026-12-26): every wallet of this app's list predicts once a day. The
// first prediction saves the time of day; each day after, the run is due from that time. This file holds the rules and
// the order; what one wallet's run does is `runWallet`.
//
//   const daily = createDaily({ store: { get, put }, wallets, runWallet, now })
//   wallets() → [{ id, file, address, name }]
//   runWallet(wallet, step) → false for a wallet never set up; it calls step(name, fn) for each part ('offchain',
//     'game'): fn() → { state, count?, why?, retry? }. A part already answered today is not run again, unless its answer
//     said `retry` (it failed for now).
//
// Kept in IndexedDB satori/app under DAILY: { on, minute, day (the last day a run finished), run: { day, wallets }, last,
// tries, retryAt }. One page runs the neuron (claimTab), so one page writes it.
import { serial } from '../util.js';
import { RETRY_S } from './index.js';

export const DAILY = 'daily';
const LATER_S = 3600; // a failed run's next try on the page's own, once RETRY_S is used up

const two = (n) => String(n).padStart(2, '0');
/** The local calendar day of a time (unix s): '2026-12-26'. */
export const localDay = (s) => {
  const d = new Date(s * 1000);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
};
const minuteOf = (s) => {
  const d = new Date(s * 1000);
  return d.getHours() * 60 + d.getMinutes();
};
const dayBefore = (s) => {
  const d = new Date(s * 1000);
  d.setDate(d.getDate() - 1);
  return localDay(d.getTime() / 1000);
};
/** A time of day (minutes after local midnight) → '14:05'. */
const clock = (minute) => (minute == null ? null : `${two(Math.floor(minute / 60))}:${two(minute % 60)}`);

/**
 * Whether today's run is due: on, a time saved, none finished today, and either today's time has come, a run of today
 * stopped short, or a day was missed (none finished since before yesterday: made now, and it is today's).
 */
export function isDue({ on = true, minute = null, day = null, run = null } = {}, now) {
  const today = localDay(now);
  if (!on || minute == null || day === today) return false;
  return minuteOf(now) >= minute || run?.day === today || (day ?? '') < dayBefore(now);
}

const answered = (part) => !!part && !part.retry;
/** A wallet's run not over: cut off before its end (no `done`), or a part that failed for now. */
const unfinished = (w) => !w.done || Object.values(w).some((part) => part?.retry);
const errorText = (err) => String(err?.message ?? err);

export function createDaily({ store, wallets, runWallet, now = () => Date.now() / 1000 }) {
  const line = serial(); // the record's reads and writes, one at a time
  let running = null;
  const read = async () => ({ on: true, minute: null, ...(await store.get(DAILY)) });
  const update = (change) => line(async () => {
    const s = await read();
    change(s);
    await store.put(DAILY, s);
    return s;
  });

  /** A prediction was sent: the first one saves the time of day. */
  const predicted = () => update((s) => { s.minute ??= minuteOf(now()); });

  async function walletRun(w, had) {
    const out = { ...had, id: w.id, address: w.address, name: w.name ?? null };
    delete out.done;
    delete out.retry;
    delete out.why;
    const t0 = now();
    const keep = () => update((s) => {
      out.seconds = (had?.seconds ?? 0) + Math.round(now() - t0);
      s.run.wallets[w.file] = out;
    });
    const step = async (name, fn) => {
      if (answered(out[name])) return out[name];
      try {
        out[name] = await fn();
      } catch (err) {
        out[name] = { state: 'not', why: errorText(err), retry: true };
      }
      if (out[name].state === 'sent') await predicted();
      await keep();
      return out[name];
    };
    try {
      if ((await runWallet(w, step)) === false) return;
      out.done = true;
    } catch (err) {
      Object.assign(out, { why: errorText(err) }); // before or between its parts: not done, so it is run again
    }
    await keep();
  }

  async function runNow() {
    const s = await read();
    const today = localDay(now());
    if (!s.on) return { ran: false, why: 'off' };
    if (s.day === today) return { ran: false, why: 'already run today', ...s.last };
    if (s.minute != null && !isDue(s, now())) return { ran: false, why: 'not due' };
    await update((u) => { if (u.run?.day !== today) Object.assign(u, { run: { day: today, wallets: {} }, tries: 0, retryAt: 0 }); });
    let stopped = false;
    for (const w of await wallets()) {
      const u = await read();
      if (!u.on) { stopped = true; break; }
      const had = u.run.wallets[w.file];
      if (had && !unfinished(had)) continue;
      await walletRun(w, had);
    }
    const end = await update((u) => {
      const list = Object.values(u.run.wallets);
      u.last = { at: now(), day: today, wallets: list, left: list.filter(unfinished).length };
      if (stopped) return;
      if (!u.last.left) Object.assign(u, { day: today, tries: 0, retryAt: 0 });
      else {
        u.tries = (u.tries ?? 0) + 1;
        u.retryAt = now() + (RETRY_S[u.tries - 1] ?? LATER_S);
      }
    });
    return { ran: true, ...end.last };
  }

  /** Today's run, now; a call during one returns it. */
  const run = () => (running ??= runNow().finally(() => { running = null; }));

  return {
    predicted,
    run,
    /** The open page's own start: the run when it is due (and a failed one's wait is over), else null. */
    async auto() {
      const s = await read();
      return isDue(s, now()) && now() >= (s.retryAt ?? 0) ? run() : null;
    },
    setOn: (on) => update((s) => { s.on = !!on; }),
    async status() {
      const s = await read();
      return { on: s.on, minute: s.minute, time: clock(s.minute), due: isDue(s, now()), running: !!running, last: s.last ?? null };
    },
  };
}
