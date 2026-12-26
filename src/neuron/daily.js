// The daily run, for the Satori phone app (the owner, 2026-12-26): every wallet of this app's list predicts once a day. The
// first prediction saves the time of day. A run's day begins at that time and lasts to that time the next day, whatever
// the calendar says: its run is due from its start until finished (Android may start it hours late), and one not
// finished when the next day starts is lost to it. This file holds the rules and the order; what one wallet's run does
// is `runWallet`.
//
//   const daily = createDaily({ store: { get, put }, wallets, runWallet, now, onChange })
//   onChange(): what status() says has changed: a run began or ended, the switch, the first prediction's time
//   wallets() → [{ id, file, address, name }]
//   runWallet(wallet, step, since) → false for a wallet never set up. `since` (unix s): when this run's day began; a
//     wallet that sent since then has predicted for it. It calls step(name, fn) for each part ('offchain', 'game'):
//     fn() → { state, count?, why?, retry? }. A part already answered for this day is not run again, unless its answer
//     said `retry` (it failed for now).
//
// Kept in IndexedDB satori/app under DAILY: { on, minute, day (the last run day finished, by the date it began), run:
// { day, wallets }, last, tries, retryAt }. One page runs the neuron (claimTab), so one page writes it.
import { serial } from '../util.js';
import { RETRY_S } from './index.js';

export const DAILY = 'daily';
const LATER_S = 3600; // a failed run's next try, once RETRY_S is used up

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
/** A time of day (minutes after local midnight) → '14:05'. */
const clock = (minute) => (minute == null ? null : `${two(Math.floor(minute / 60))}:${two(minute % 60)}`);
/** The time of day `minute` on the calendar day `days` from that of `s` (unix s). */
const onDay = (s, minute, days = 0) => {
  const d = new Date(s * 1000);
  d.setDate(d.getDate() + days);
  d.setHours(0, minute, 0, 0);
  return d.getTime() / 1000;
};
/** When the run day holding `now` began: the saved time of day, the last time it came. */
const dayStart = (minute, now) => onDay(now, minute, onDay(now, minute) <= now ? 0 : -1);
const nextStart = (minute, now) => onDay(now, minute, onDay(now, minute) > now ? 0 : 1);
const runDay = (minute, now) => localDay(dayStart(minute, now));

/** Whether a run is due: on, a time saved, none finished for this run day (or a later one: a clock set back). */
export function isDue({ on = true, minute = null, day = null } = {}, now) {
  return on && minute != null && (day ?? '') < runDay(minute, now);
}

/** A failed run's wait while it stands: its end (unix s), else 0. A new run day starts with none. */
const waitOf = (s, now) => (s.run && s.run.day >= runDay(s.minute, now) && s.retryAt > now ? s.retryAt : 0);

/** When a run would next start (unix s, the phone app's job): now if one is due, a failed one's wait over, else the next day's time. */
function nextRun(s, now) {
  if (!s.on || s.minute == null) return null;
  const turn = nextStart(s.minute, now);
  const wait = waitOf(s, now);
  return Math.ceil(wait ? Math.min(wait, turn) : isDue(s, now) ? now : turn);
}

const answered = (part) => !!part && !part.retry;
/** A wallet's run not over: cut off before its end (no `done`), or a part that failed for now. */
const unfinished = (w) => !w.done || Object.values(w).some((part) => part?.retry);
/**
 * Whether an entry of the record is this wallet's: a removed wallet's id and file are given again, so its address too.
 * An address of undefined is one not read here (an app with no list has the one wallet, so its id says it).
 */
const isOf = (entry, w) => entry.id === w.id && (entry.address == null || w.address === undefined || entry.address === w.address);
/** The entries of the wallets in the list now, in its order and by its names. */
const ofList = (entries, list) => list.flatMap((w) => {
  const entry = entries.find((e) => isOf(e, w));
  return entry ? [{ ...entry, name: w.name ?? null }] : [];
});
const errorText = (err) => String(err?.message ?? err);

export function createDaily({ store, wallets, runWallet, now = () => Date.now() / 1000, onChange = () => {} }) {
  const line = serial(); // the record's reads and writes, one at a time
  let running = null;
  const read = async () => ({ on: true, minute: null, ...(await store.get(DAILY)) });
  const update = (change) => line(async () => {
    const s = await read();
    change(s);
    await store.put(DAILY, s);
    return s;
  });

  const changed = (change) => update(change).then(onChange);

  async function walletRun(w, had, since) {
    const out = { ...had, id: w.id, address: w.address, name: w.name ?? null };
    delete out.done;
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
      await keep();
      return out[name];
    };
    try {
      if ((await runWallet(w, step, since)) === false) return update((s) => { delete s.run.wallets[w.file]; });
      out.done = true;
    } catch (err) {
      out.why = errorText(err); // before or between its parts: not done, so it is run again
    }
    return keep();
  }

  async function runNow() {
    const s = await read();
    const t = now();
    const not = !s.on ? 'off' : s.minute == null ? 'no prediction yet' : !isDue(s, t) ? 'not due'
      : waitOf(s, t) ? 'waiting to try again' : null;
    if (not) return { ran: false, why: not };
    const day = runDay(s.minute, t);
    const since = dayStart(s.minute, t);
    await update((u) => { if ((u.run?.day ?? '') < day) Object.assign(u, { run: { day, wallets: {} }, tries: 0, retryAt: 0 }); });
    onChange(); // it has begun
    let stopped = false;
    for (const w of await wallets()) {
      const u = await read();
      if (!u.on) { stopped = true; break; }
      const entry = u.run.wallets[w.file];
      const had = entry && isOf(entry, w) ? entry : undefined;
      if (had && !unfinished(had)) continue;
      await walletRun(w, had, since);
    }
    const list = await wallets(); // as it is now: a wallet removed during the run or before it is in neither
    const end = await update((u) => {
      const mine = ofList(Object.values(u.run.wallets), list);
      u.last = { at: now(), day: u.run.day, wallets: mine, left: mine.filter(unfinished).length };
      if (stopped) return;
      if (!u.last.left) Object.assign(u, { day: u.run.day, tries: 0, retryAt: 0 });
      else {
        u.tries = (u.tries ?? 0) + 1;
        u.retryAt = now() + (RETRY_S[u.tries - 1] ?? LATER_S);
      }
    });
    return { ran: true, ...end.last };
  }

  return {
    /** A prediction was sent: the first one saves the time of day. */
    predicted: () => changed((s) => { s.minute ??= minuteOf(now()); }),
    /** The run, when it is due (the open page's own start, the phone app's job); a call during one returns it. */
    run: () => (running ??= runNow().finally(() => { running = null; onChange(); })),
    setOn: (on) => changed((s) => { s.on = !!on; }),
    async status() {
      const s = await read();
      const mine = s.last && ofList(s.last.wallets, await wallets());
      return {
        on: s.on, minute: s.minute, time: clock(s.minute), due: isDue(s, now()), next: nextRun(s, now()), running: !!running,
        last: mine ? { ...s.last, wallets: mine, left: mine.filter(unfinished).length } : null,
      };
    },
  };
}
