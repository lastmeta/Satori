// The activity log's writer (docs/design/health.md#the-activity-log): what the
// neuron did, for Home's health. Sessions (a page load, and a wake after the
// page did not run), with a heartbeat; one row per central cycle; Base checks,
// the same skip or error merged into one row; Nostr publishes merged per hour;
// history runs, wallet actions, address changes, central's contract addresses that differ, errors. Kept 90 days. A write that fails is
// logged, never thrown: the neuron goes on.
import { serial } from '../util.js';
import { UP } from '../chain/index.js';
import { DAYS, HEARTBEAT_S, KEEP_S, SLEEP_S, isGood, missedBy } from './health.js';
import { QUIET_SKIPS, FIXABLE_SKIPS } from './skip.js';

const LOAD_S = (DAYS + 1) * 86400; // what health reads: the day strip's 30 days and the feed

/**
 * @param {{db: object, now?: () => number, onChange?: () => void}} o
 * → { start, beat, rows, first, central, history, base, published, wallet, error }
 */
export function createActivity({ db, now = () => Date.now() / 1000, onChange = () => {} }) {
  let rows = []; // the last LOAD_S, oldest first, as db.activity() returns them
  let session = null; // the current `open` row
  let first = null; // when the log's first session began (the rows read hold only the last 31 days)
  let catchUp = null; // a session that missed work: its gap, until its first good cycle
  let lastTick = 0;
  let pruned = 0;
  const line = serial();
  const safely = (fn) => (...args) => line(() => fn(...args)).catch((err) => console.warn('[satori] activity', err));

  async function add(kind, level, data, { at = now(), until = null, mkey = null } = {}) {
    const r = { at, until, kind, level, data, count: 1, mkey };
    r.id = await db.addActivity(r);
    rows.push(r);
    onChange();
    return r;
  }

  async function update(r, fields) {
    await db.updateActivity(r.id, fields);
    Object.assign(r, fields);
    onChange();
  }

  /** Into the latest row of `kind` when it has the same key (count + 1, until now); else a new row. */
  async function merge(kind, level, data, mkey, combine = (_, d) => d) {
    const last = rows.findLast((r) => r.kind === kind);
    if (last && last.mkey === mkey) return update(last, { until: now(), count: last.count + 1, data: combine(last.data, data), level });
    return add(kind, level, data, { mkey, until: now() });
  }

  async function openSession() {
    const at = now();
    const { missed, gap } = missedBy(rows, at);
    session = await add('open', missed ? 'idle' : 'ok', { gap, missed }, { at, until: at });
    catchUp = missed ? gap : null;
    lastTick = at;
  }

  async function prune() {
    pruned = now();
    await db.pruneActivity(pruned - KEEP_S);
    rows = rows.filter((r) => (r.until ?? r.at) >= pruned - LOAD_S);
  }

  return {
    rows: () => rows,

    /** When the log's first session began (unix seconds; null before start): the neuron's first day. */
    first: () => first,

    /** At page load: the log's first session, the 90-day prune, the rows health reads, a session. */
    start: safely(async () => {
      first = await db.firstSession();
      await prune();
      rows = await db.activity(now() - LOAD_S);
      await openSession();
      first ??= session.at;
    }),

    /**
     * Every ~30 s: the session's heartbeat (written each 5 min); after a tick more than 15 min late, the page did not
     * run, so that session ends where it last ran and another starts; the daily prune.
     */
    beat: safely(async () => {
      if (!session) return;
      const t = now();
      if (now() - pruned > 86400) await prune();
      if (t - lastTick > SLEEP_S) {
        if (session.until !== lastTick) await update(session, { until: lastTick });
        await openSession();
        return;
      }
      lastTick = t;
      if (t - session.until >= HEARTBEAT_S) await update(session, { until: t });
    }),

    /** A central cycle ({ poll, submit }, as cycle() returns it) and the queue after it. */
    central: safely(async ({ poll, submit }, pending = 0) => {
      const data = { streams: poll.streams ?? 0, new: poll.new ?? 0, predicted: poll.predicted ?? 0,
        sent: submit?.total_submitted ?? 0, accepted: submit?.successful ?? 0, pending };
      const error = poll.error ?? submit?.error;
      if (error) data.error = error;
      if (submit?.login) data.login = true;
      if (poll.local) data.local = true;
      if (poll.unreachable || submit?.unreachable) data.unreachable = true;
      const good = isGood({ kind: 'central', data });
      if (good && catchUp != null) {
        data.caughtUp = catchUp;
        catchUp = null;
      }
      await add('central', good ? 'ok' : 'bad', data, { at: poll.at });
    }),

    /**
     * A history run (backfillHistory's result): one that loaded streams for the first time, or failed (not a central
     * without the route). What came since a stream's last fetch, at every poll, is not news.
     */
    history: safely(async (r) => {
      if (r?.first > 0 && !r.error) return void (await add('history', 'ok', { streams: r.first, rows: r.rows }));
      if (r?.error && !r.retryAt) await add('history', 'warn', { streams: r.streams ?? 0, rows: r.rows ?? 0, error: r.error });
    }),

    /** A Base batch check's result (base.js check()): sent, a stuck batch (amber), a skip, an error (calm when unused). */
    base: safely(async (r) => {
      if (r?.sent) {
        const { round, hash, games, dropped = [], at } = r.sent;
        // calls: each game's call, for a day opened on Home to score against the stream's history (src/neuron/day.js)
        const calls = games.map((g) => ({ streamId: g.streamId, named: !!g.named, direction: g.direction === UP ? 'up' : 'down',
          cadenceMinutes: g.cadenceMinutes ?? null, hour: Math.floor((at ?? now()) / 3600) }));
        // sentAt: it was sent before this check (by the app before it closed, or by the push's service worker with the
        // app closed), and the row is that day's, so Home's strip says the day it was sent, not the day it was taken in
        return void (await add('base', 'ok', { round, hash, games: games.map((g) => g.gameId), dropped: dropped.map((g) => g.gameId), calls },
          r.sentAt == null ? {} : { at: r.sentAt }));
      }
      if (r?.stuck) {
        return void (await merge('base', 'warn', { round: r.round ?? null, skip: r.skip, skipped: r.skipped, stuck: r.stuck }, `stuck:${r.stuck.ceiling ? 'ceiling' : 'retry'}`));
      }
      if (r?.skipped) {
        if (QUIET_SKIPS.has(r.skip)) return;
        const level = FIXABLE_SKIPS.has(r.skip) ? 'warn' : 'idle';
        return void (await merge('base', level, { round: r.round ?? null, skip: r.skip, skipped: r.skipped }, `skip:${r.skip ?? r.skipped.split(':')[0]}`));
      }
      // the contract unused (not staked, no batch ever sent): its RPC's trouble is calm, and the day strip leaves it out
      if (r?.error && r.unused) await merge('base', 'idle', { round: r.round ?? null, error: r.error, unused: true }, `unused:${r.error.slice(0, 120)}`);
      else if (r?.error) await merge('base', 'bad', { round: r.round ?? null, error: r.error }, `error:${r.error.slice(0, 120)}`);
    }),

    /** A `_pred` a relay took. */
    published: safely(async () => {
      await merge('nostr', 'ok', { published: 1 }, `h:${Math.floor(now() / 3600)}`, (old, d) => ({ published: old.published + d.published }));
    }),

    /** Stake, Unstake, Claim, Send: what was done, in a few words. */
    wallet: safely(async (action, text) => { await add('wallet', 'ok', { action, text }); }),

    /**
     * The Satori Service's address ('central'), the Base RPC ('rpc') or the reward address ('reward') changed, from
     * Settings or an agent: `to` the new one ('' for the default, `fallback` its URL; a reward address cleared). Home
     * notes it for 24 h (healthOf's notices).
     */
    setting: safely(async (what, to, fallback) => {
      await add('setting', 'idle', { what, to, ...(fallback ? { default: fallback } : {}) });
    }),

    /** Central's contract addresses that differ from the app's (the app's are used): a quiet warning, merged. */
    configDiffers: safely(async (keys, url) => {
      await merge('config', 'warn', { url, keys }, `config:${url}:${keys.join()}`);
    }),

    /** An engine or database failure outside central's cycle. */
    error: safely(async (where, err) => { await add('error', 'bad', { where, message: String(err?.message ?? err) }); }),
  };
}
