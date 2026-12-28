// One relay over a WebSocket (NIP-01), as much of a client as Satori needs
// (docs/design/nostr.md#relays-and-the-read-only-flag):
//   const r = createRelay(url, { onEvent(subId, event), onOpen(r), onState(state), onRefused() })
//   r.connect()                    // and reconnect with backoff until r.close(); r.retryAt: the next try (ms) or null
//   r.sub(id, filters) / r.unsub(id)   // kept: re-sent after every reconnect
//   await r.fetch(filters)         // one REQ until EOSE (10 s at most) → events; `cut` on them when no EOSE came
//   await r.publish(event)         // → { ok, message } from the relay's OK
// state: 'connecting' | 'open' | 'closed'. Events are passed on unchecked. downSince: since when it has not been
// open (ms), while it is to connect (Home gives a reconnect a grace before it counts as down).
// refused: the kept subscriptions the relay CLOSED ([{ id, message }]: a follow chunk it would not take), until one is
// sent again or answered with EOSE; notice: its last NOTICE. Both logged, and onRefused() told.
// The backoff starts over only once a connection has worked (an EOSE, or 30 s open).
// onTraffic(): each message sent or received (Home's glow, src/traffic.js).
import { emit } from '../traffic.js';
import { wellFormed } from './event.js';

export const TIMEOUT_MS = 10_000; // satorilib's fetch_events (client.py:847)
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 300_000;
const STABLE_MS = 30_000; // an open socket counts as working after this, or after the relay's first EOSE

/** The wait before reconnect attempt n (0-based): 1 s doubling to 5 min, ±20 %. */
export const backoffMs = (n, random = Math.random) =>
  Math.round(Math.min(BACKOFF_MIN_MS * 2 ** n, BACKOFF_MAX_MS) * (0.8 + 0.4 * random()));

export function createRelay(url, { WebSocket = globalThis.WebSocket, onEvent = () => {}, onOpen = () => {},
  onState = () => {}, onRefused = () => {}, random = Math.random, onTraffic = () => emit('network'), now = Date.now } = {}) {
  let ws = null;
  let state = 'closed';
  let error = '';
  let stopped = true;
  let attempt = 0;
  let timer = null;
  let retryAt = null; // when the pending reconnect is due (ms): a sleeping device's timer fires late (the catch-up pass)
  let downSince = null; // since when it has not been open while asked to connect (ms): Home's reconnect grace
  let stable = null; // resets the backoff once the connection has proved itself
  let n = 0;
  const kept = new Map(); // id → filters
  const refused = new Map(); // a kept subscription's id → the message of the relay's CLOSED
  let notice = null; // the relay's last NOTICE
  const fetches = new Map(); // id → { events, done }
  const publishes = new Map(); // event id → [resolve]

  const setState = (s) => {
    if (s !== state) {
      state = s;
      onState(s);
    }
  };
  const send = (msg) => {
    if (state !== 'open') return false;
    try {
      ws.send(JSON.stringify(msg));
      onTraffic();
      return true;
    } catch {
      return false;
    }
  };
  const settle = (id, result) => {
    for (const resolve of publishes.get(id) ?? []) resolve(result);
    publishes.delete(id);
  };

  function retry() {
    clearTimeout(timer);
    const ms = backoffMs(attempt++, random);
    retryAt = now() + ms;
    timer = setTimeout(open, ms);
  }

  const proven = () => {
    clearTimeout(stable);
    attempt = 0;
  };

  function lost(why) {
    clearTimeout(stable);
    ws = null;
    if (!stopped) downSince ??= now();
    for (const f of [...fetches.values()]) f.done();
    for (const id of [...publishes.keys()]) settle(id, { ok: false, message: 'disconnected' });
    setState('closed');
    if (why) error = why;
    if (!stopped) retry();
  }

  function onMessage({ data }) {
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (!Array.isArray(m)) return;
    const [type, a, b, c] = m;
    if (type === 'EVENT') {
      if (!wellFormed(b)) return; // a field of the wrong kind: dropped here, so it stops nothing but itself
      if (fetches.has(a)) fetches.get(a).events.push(b);
      else if (kept.has(a)) onEvent(a, b);
    } else if (type === 'EOSE' || type === 'CLOSED') {
      if (type === 'EOSE') {
        proven();
        refused.delete(a);
      } else if (kept.has(a)) {
        refused.set(a, String(b ?? ''));
        console.warn(`[satori] relay ${url} closed subscription ${a}: ${b ?? ''}`);
        onRefused();
      }
      fetches.get(a)?.done(type === 'EOSE');
    } else if (type === 'NOTICE') {
      notice = String(a ?? '');
      console.warn(`[satori] relay ${url} notice: ${notice}`); // NIP-01's NOTICE names no subscription (strfry's "bad req" is one)
      onRefused();
    } else if (type === 'OK') {
      settle(a, { ok: b === true, message: String(c ?? '') });
    }
  }

  function open() {
    retryAt = null;
    if (stopped || ws) return;
    setState('connecting');
    let sock;
    try {
      sock = new WebSocket(url);
    } catch (err) {
      return lost(String(err?.message ?? err));
    }
    ws = sock;
    sock.onopen = () => {
      if (ws !== sock) return;
      // Not attempt = 0 here: a relay (or proxy) that accepts and drops every
      // connection would be reconnected to every second.
      stable = setTimeout(proven, STABLE_MS);
      error = '';
      downSince = null;
      setState('open');
      refused.clear();
      for (const [id, filters] of kept) send(['REQ', id, ...filters]);
      onOpen(relay);
    };
    sock.onmessage = (e) => {
      if (ws !== sock) return;
      onTraffic();
      onMessage(e);
    };
    sock.onclose = (e) => ws === sock && lost(e?.code && e.code !== 1000 ? `closed (${e.code})` : '');
    sock.onerror = () => {}; // a close follows
  }

  const relay = {
    url,
    get state() { return state; },
    get error() { return error; },
    /** When the pending reconnect is due (ms), or null: none pending. */
    get retryAt() { return retryAt; },
    /** Since when it has not been open (ms), while it is to connect; null while open or closed on purpose. */
    get downSince() { return downSince; },
    /** The kept subscriptions the relay closed: [{ id, message }] (a follow chunk refused). */
    get refused() { return [...refused].map(([id, message]) => ({ id, message })); },
    /** The relay's last NOTICE, or null. */
    get notice() { return notice; },
    /** Connect now (a pending retry is brought forward); no-op while connected or connecting. */
    connect() {
      stopped = false;
      if (ws) return;
      if (state !== 'open') downSince ??= now();
      clearTimeout(timer);
      open();
    },
    close() {
      stopped = true;
      clearTimeout(timer);
      timer = null;
      retryAt = null;
      downSince = null;
      const sock = ws;
      if (sock) {
        lost('');
        try { sock.close(); } catch { /* already closed */ }
      }
    },
    sub(id, filters) {
      if (kept.has(id)) send(['CLOSE', id]);
      kept.set(id, filters);
      refused.delete(id);
      send(['REQ', id, ...filters]);
    },
    unsub(id) {
      refused.delete(id);
      if (kept.delete(id)) send(['CLOSE', id]);
    },
    fetch(filters, { timeoutMs = TIMEOUT_MS } = {}) {
      if (state !== 'open') return Promise.reject(new Error(`${url}: not connected`));
      const id = `f${++n}`;
      return new Promise((resolve) => {
        const f = { events: [], done: (whole = false) => {
          clearTimeout(t);
          fetches.delete(id);
          send(['CLOSE', id]);
          if (!whole) f.events.cut = true; // timed out, closed or dropped: the relay may hold more
          resolve(f.events);
        } };
        const t = setTimeout(f.done, timeoutMs);
        fetches.set(id, f);
        send(['REQ', id, ...filters]);
      });
    },
    publish(event, { timeoutMs = TIMEOUT_MS } = {}) {
      if (state !== 'open') return Promise.resolve({ ok: false, message: 'not connected' });
      return new Promise((resolve) => {
        const t = setTimeout(() => settle(event.id, { ok: false, message: 'timeout' }), timeoutMs);
        const list = publishes.get(event.id) ?? [];
        list.push((r) => {
          clearTimeout(t);
          resolve(r);
        });
        publishes.set(event.id, list);
        if (!send(['EVENT', event])) settle(event.id, { ok: false, message: 'not connected' });
      });
    },
  };
  return relay;
}
