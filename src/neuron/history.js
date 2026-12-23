// Central's history (docs/design/central.md#history-an-addition-beyond-lite):
// each central stream's past, so `bvar` has aligned history from the first poll
// instead of after days of polls; then again from where it is whole whenever a
// poll brings a row over an hour newer (the app was closed, or polls every 11 h
// while central observes hourly), so no hole stays. Backfilled rows are stored
// older than the stream's newest polled row only, so they never trigger a
// prediction: only a poll's new row does, as in Lite.
import { normalizeObservation } from '../central/index.js';

export const HISTORY_LIMIT = 1000; // the route's maximum
export const HISTORY_SPAN_S = HISTORY_LIMIT * 3600; // since = 1,000 h ago: central observes hourly, so the last ~41 days
export const HISTORY_CONCURRENCY = 8; // ~0.3 s a call: ~25 calls/s, under central's nginx limit (50 r/s, burst 100: central/nginx.conf)
export const HISTORY_BATCH = 20; // streams per commit at most (each commit is a checkpoint: docs/design/storage.md)
export const HISTORY_RETRY_S = 86_400; // a route 404 (this central has no such route): try again a day later

/** Central's 404 for one stream it does not know (deleted, or a uuid it never had), not for a missing route. */
const streamNotFound = (err) => err?.status === 404 && /^Stream not found/i.test(String(err.detail ?? ''));

const nowS = () => Date.now() / 1000;
const errorText = (err) => String(err?.message ?? err);

/**
 * Fetch the history of every central stream that needs it (db.needHistory: one
 * first seen, or with rows newer than its last fetch), at most 8 calls at a time, and store
 * it in a few commits: one writer takes whatever has arrived when its last
 * commit ends, up to 20 streams. A stream central doesn't know (404 "Stream not
 * found: …") is done, with no rows. Any other failure (central's, or a write)
 * stops the run, and the rest wait for the next one; a 404 with any other
 * detail ("Not Found") means the route is missing, remembered for a day per
 * central. Never throws. onProgress(done, total): the streams in hand.
 * @returns {Promise<{at, url, streams, first, rows, left, error, retryAt} | null>} also kept in meta.central_history;
 *   first: of `streams`, those never fetched before
 */
export async function backfillHistory({ db, central, now = nowS, onProgress = () => {} }) {
  try {
    const at = now();
    const last = await db.get('central_history');
    if (last?.url === central.url && last.retryAt > at) return last;
    const todo = await db.needHistory();
    if (!todo.length) return last ?? null;
    const queue = [...todo];
    const ready = []; // in hand, not stored yet: [{ uuid, rows }]
    let fetched = 0;
    let streams = 0;
    let first = 0;
    let rows = 0;
    let failure = null;
    let writing = null; // the writer, while it runs
    let broken = false; // a write failed: nothing more is written
    const store = async () => {
      while (ready.length) {
        const batch = ready.splice(0, HISTORY_BATCH);
        rows += await db.addHistories(batch, Math.floor(now()));
        streams += batch.length;
        first += batch.filter((x) => x.first).length;
      }
    };
    const flush = () => {
      if (writing || broken || !ready.length) return;
      writing = store().catch((err) => {
        broken = true;
        failure ??= err;
      }).finally(() => { writing = null; });
    };
    const worker = async () => {
      while (queue.length && !failure) {
        const { uuid, since, newest } = queue.shift();
        let clean = []; // a stream central doesn't know: nothing to fetch, done, so it never blocks the others
        try {
          // never fetched: a new app's span back from now. Again: from where it is whole, at most that span before its
          // newest row (central's time, not this device's clock). Past `limit` rows the route keeps the newest, so a
          // long absence still ends with the newest hours.
          const from = since == null ? Math.floor(at) - HISTORY_SPAN_S : Math.max(since, newest - HISTORY_SPAN_S);
          const list = await central.history(uuid, { limit: HISTORY_LIMIT, since: from });
          if (!Array.isArray(list)) throw new Error('the Satori Service sent no list of observations');
          clean = list.map((o) => normalizeObservation({ ...o, stream_uuid: o?.stream_uuid || uuid }))
            .filter((o) => o?.stream_uuid === uuid);
        } catch (err) {
          if (!streamNotFound(err)) {
            failure ??= err;
            continue;
          }
        }
        ready.push({ uuid, rows: clean, first: since == null });
        onProgress(++fetched, todo.length);
        flush();
      }
    };
    onProgress(0, todo.length);
    await Promise.all(Array.from({ length: Math.min(HISTORY_CONCURRENCY, todo.length) }, worker));
    while (writing || (ready.length && !broken)) { // the last ones
      flush();
      await writing;
    }
    const result = { at, url: central.url, streams, first, rows, left: todo.length - streams, error: failure ? errorText(failure) : null,
      retryAt: failure?.status === 404 ? at + HISTORY_RETRY_S : null };
    await db.set('central_history', result);
    await db.checkpoint();
    return result;
  } catch (err) {
    console.error('[satori] history', err);
    return { error: errorText(err) };
  }
}
