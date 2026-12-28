// Satori's Nostr protocol as satorilib's client and Satori Lite speak it
// (docs/design/nostr.md): event templates (sign with event.js), the catalog,
// observation parsing, Lite's value unwrapping and the relay model uuid.
import { sha1 } from '@noble/hashes/legacy';
import { bytesToHex, hexToBytes, concatBytes, utf8ToBytes } from '@noble/hashes/utils';

export const KIND = { ANNOUNCE: 34600, OBSERVATION: 34601, SUBSCRIPTION: 34602, PAYMENT: 34603, RELAY_LIST: 10002, SIGNAL: 25050 }; // models.py:512-515
export const PRED = '_pred';
/** The tag an announcement carries when its author takes direct (WebRTC) links: a Lite with direct links dials an author that carries it, and an older Lite ignores it. */
export const DIRECT_TAG = Object.freeze(['direct', 'webrtc']);
/** Whether an announcement says its author takes direct links. */
export const takesDirect = (e) => Array.isArray(e?.tags) && e.tags.some((t) => Array.isArray(t) && t[0] === DIRECT_TAG[0] && t[1] === DIRECT_TAG[1]);

const tag = (e, name) => e.tags.find((t) => t[0] === name)?.[1];
/** Tags as NIP-01 has them: an array of arrays of strings (a relay may serve anything). */
const wellTagged = (e) => Array.isArray(e?.tags) && e.tags.every((t) => Array.isArray(t) && t.every((x) => typeof x === 'string'));
const isDeleted = (e) => e.tags.some((t) => t[0] === 'status' && t[1] === 'deleted');

/** A free observation (34601) as publish_observation sends it (client.py:579-610). */
export function observationEvent({ stream, value, seq, timestamp, now = timestamp }) {
  return {
    created_at: now, kind: KIND.OBSERVATION,
    tags: [['d', stream], ['stream', stream], ['seq', String(seq)], ['satori', 'observation']],
    content: JSON.stringify({ stream_name: stream, timestamp, value, seq_num: seq }),
  };
}

/** DatastreamMetadata's fields, every one: satorilib reads them with cls(**data), so none more or fewer (models.py:14-47). */
const metadataJson = (m) => JSON.stringify({
  stream_name: m.stream_name, nostr_pubkey: m.nostr_pubkey, name: m.name ?? '', description: m.description ?? '',
  encrypted: !!m.encrypted, price_per_obs: m.price_per_obs ?? 0, created_at: m.created_at ?? 0,
  cadence_seconds: m.cadence_seconds ?? null, tags: m.tags ?? [], approval_required: !!m.approval_required,
  metadata: m.metadata ?? null,
});

/** A stream's address (NIP-01's `a`: kind:pubkey:d): its announcement's, `34600:<provider>:<stream>`. */
export const streamAddress = (provider, stream) => `${KIND.ANNOUNCE}:${provider}:${stream}`;

/**
 * A stream announcement (34600) as announce_datastream sends it (client.py:294-356). A prediction stream's also names
 * its source's address as an `a` tag (the owner, 2026-10-28; not Lite's): relays index single-letter tags, so
 * {"#a": [streamAddress(provider, stream)]} finds a stream's predictions; source_stream and source_pubkey stay, as Lite reads.
 */
export function announceEvent(m, now) {
  const tags = [['d', m.stream_name], ['satori', 'datastream'], ...(m.tags ?? []).map((t) => ['t', t]),
    ['stream', `satori:stream:${m.stream_name}`]];
  const source = m.metadata?.source_stream_name;
  const provider = m.metadata?.source_provider_pubkey;
  if (source) tags.push(['source_stream', source]);
  if (provider) tags.push(['source_pubkey', provider]);
  if (m.approval_required) tags.push(['approval_required', 'true']);
  if (source && provider) tags.push(['a', streamAddress(provider, source)]);
  return { created_at: now, kind: KIND.ANNOUNCE, tags, content: metadataJson(m) };
}

/** The tombstone that replaces an announcement (start.py:3683-3720 with deleted=True). */
export const tombstoneEvent = (stream, pubkey, now) => ({
  created_at: now, kind: KIND.ANNOUNCE, tags: [['d', stream], ['satori', 'datastream'], ['status', 'deleted']],
  content: metadataJson({ stream_name: stream, nostr_pubkey: pubkey }),
});

/**
 * The metadata of `<stream>_pred` as _networkAnnouncePublications builds it
 * (start.py:3442-3482; the publication from routes.py:2700-2711). Priced (`listing`: { price_per_obs, market: { chain,
 * contract, token, payee } }, docs/design/market.md#selling-and-buying-over-the-relays): encrypted, Lite's price_per_obs
 * (satoshis) the one price, and the channel's details in metadata.market.
 * @param {{sub: object, pubkey: string, aliasPubkey: string, listing?: object|null}} p sub: a relay_streams row
 */
export const predMetadata = ({ sub, pubkey, aliasPubkey, listing = null }) => ({
  stream_name: sub.stream_name + PRED, nostr_pubkey: pubkey, name: `Predictions for ${sub.name || sub.stream_name}`,
  description: '', encrypted: !!listing, price_per_obs: listing?.price_per_obs ?? 0, created_at: sub.pred_created_at,
  cadence_seconds: sub.cadence_seconds ?? null, tags: [],
  metadata: { source_stream_name: sub.stream_name, source_provider_pubkey: sub.provider_pubkey, alias_pubkey: aliasPubkey,
    ...(listing && { market: listing.market }) },
});

/**
 * subscribe_datastream / unsubscribe_datastream (client.py:1102-1154, 1600-1644); a paid stream's subscription names
 * its channel in payment_channel ({ chain, contract, id, binding }). d = `<stream>:<provider>`, the unsubscribe's too
 * (it takes its subscription's place): a relay keeps one event per d, and two providers may each have a stream of one
 * name (every predictor of X publishes X_pred).
 */
export function subscriptionEvent({ stream, provider, subscriber, now, unsubscribe = false, paymentChannel = null }) {
  const tags = [['d', `${stream}:${provider}`], ['p', provider], ['stream', stream]];
  tags.push(...(unsubscribe ? [['action', 'unsubscribe'], ['satori', 'unsubscription']] : [['satori', 'subscription']]));
  return {
    created_at: now, kind: KIND.SUBSCRIPTION, tags,
    content: JSON.stringify({ subscriber_pubkey: subscriber, stream_name: stream, nostr_pubkey: provider, timestamp: now,
      payment_channel: unsubscribe ? null : paymentChannel }),
  };
}

/** A 34602 → { subscriber, stream_name, provider, channel (payment_channel, an object, or null), unsubscribe }, or null. */
export function parseSubscription(e) {
  if (e?.kind !== KIND.SUBSCRIPTION || !wellTagged(e)) return null;
  let c;
  try { c = JSON.parse(e.content); } catch { return null; }
  if (!c || typeof c !== 'object' || typeof c.subscriber_pubkey !== 'string' || typeof c.stream_name !== 'string' || !c.stream_name
    || typeof c.nostr_pubkey !== 'string') return null;
  const channel = c.payment_channel && typeof c.payment_channel === 'object' ? c.payment_channel : null;
  return { subscriber: c.subscriber_pubkey, stream_name: c.stream_name, provider: c.nostr_pubkey, channel,
    unsubscribe: e.tags.some((t) => t[0] === 'action' && t[1] === 'unsubscribe') };
}

/**
 * A paid observation for one subscriber (34601), as publish_observation sends it (client.py:621-660): `content` the
 * value encrypted to them (NIP-04), seq and timestamp in tags; d = `<stream>:<subscriber>`, one per subscriber (a relay
 * keeps one event per d: Lite's shared d would leave one subscriber's).
 */
export const deliveryEvent = ({ stream, subscriber, seq, timestamp, content, now }) => ({
  created_at: now, kind: KIND.OBSERVATION, content,
  tags: [['d', `${stream}:${subscriber}`], ['p', subscriber], ['stream', stream], ['seq', String(seq)], ['timestamp', String(timestamp)],
    ['satori', 'observation']],
});

/** A delivery's plain parts → { stream_name, provider, subscriber, seq, timestamp, id }, or null (Lite reads the stream tag, then d). */
export function deliveryOf(e) {
  if (e?.kind !== KIND.OBSERVATION || !wellTagged(e) || !e.content) return null;
  const subscriber = tag(e, 'p');
  const stream = tag(e, 'stream') ?? tag(e, 'd');
  const seq = Number(tag(e, 'seq'));
  const ts = Number(tag(e, 'timestamp'));
  if (!subscriber || !stream || !Number.isSafeInteger(seq)) return null;
  return { stream_name: stream, provider: e.pubkey, subscriber, seq, timestamp: Number.isFinite(ts) ? ts : null, id: e.id };
}

/** A paid stream's public heartbeat (34601, no value: client.py:665-680), on its own d at each observation. */
export const heartbeatEvent = ({ stream, seq, timestamp, now }) => ({
  created_at: now, kind: KIND.OBSERVATION, content: '',
  tags: [['d', stream], ['stream', stream], ['seq', String(seq)], ['timestamp', String(timestamp)], ['satori', 'heartbeat']],
});

/**
 * A payment (34603) as send_payment sends it (client.py:1216-1283): `content` its JSON encrypted to the seller (NIP-04);
 * d as its subscription's.
 */
export const paymentEvent = ({ stream, provider, seq, content, now }) => ({
  created_at: now, kind: KIND.PAYMENT, content,
  tags: [['d', `${stream}:${provider}`], ['p', provider], ['stream', stream], ['seq', String(seq)]],
});

/**
 * PaymentNotification's JSON (models.py:173-205) on Base: amount_sats as Lite's (the price, satoshis), and `voucher` in
 * place of tx_id ({ channel, cumulative, signature }: the alias's cumulative EIP-712 voucher, src/chain/channels.js).
 */
export const paymentJson = ({ from, to, stream, seq, amountSats, timestamp, voucher }) => JSON.stringify({
  from_pubkey: from, to_pubkey: to, stream_name: stream, seq_num: seq, amount_sats: amountSats, timestamp, voucher,
});

/** NIP-65 (client.py:405-428). */
export const relayListEvent = (urls, now) => ({ created_at: now, kind: KIND.RELAY_LIST, tags: urls.map((u) => ['r', u]), content: '' });

/**
 * 34600 events → the catalog, as discover_datastreams (client.py:809-882):
 * newest per (author, d), tombstones dropped, newest first. Each entry is the
 * announcement's content with the author as `pubkey`, the event's time, and
 * `pred` for prediction streams. Signatures are checked before (discover: verifyEvent).
 */
/** The newest 34600 per `pubkey:d` (well formed). */
function newestAnnouncements(events) {
  const newest = new Map();
  for (const e of events) {
    if (e?.kind !== KIND.ANNOUNCE || !wellTagged(e) || typeof e.pubkey !== 'string' || !Number.isFinite(e.created_at)) continue;
    const key = `${e.pubkey}:${tag(e, 'd') ?? ''}`;
    if (!newest.has(key) || e.created_at > newest.get(key).created_at) newest.set(key, e);
  }
  return newest;
}

/** The streams whose newest announcement is a tombstone, as `pubkey:d` (the track record drops a watched one at once). */
export const tombstoned = (events) => new Set([...newestAnnouncements(events)].filter(([, e]) => tag(e, 'd') && isDeleted(e)).map(([k]) => k));

/**
 * An announcement's catalog entry, or null: no `d`, a tombstone, or content that is not a JSON object. The content is a
 * stranger's: each field is handed on only in its own kind, never coerced from another (String() or Number() of an
 * object can throw). A cadence is a whole number the database's BIGINT column takes, exact in JS.
 */
function entryOf(e) {
  const d = tag(e, 'd');
  if (!d || isDeleted(e)) return null;
  let m;
  try { m = JSON.parse(e.content); } catch { return null; }
  if (!m || typeof m !== 'object') return null;
  const text = (x) => (typeof x === 'string' ? x : '');
  const price = ['number', 'string'].includes(typeof m.price_per_obs) ? Number(m.price_per_obs) : 0;
  return {
    pubkey: e.pubkey, stream_name: d, name: text(m.name), description: text(m.description),
    cadence_seconds: Number.isSafeInteger(m.cadence_seconds) ? m.cadence_seconds : null,
    price_per_obs: Number.isFinite(price) ? price || 0 : 0, encrypted: !!m.encrypted, approval_required: !!m.approval_required,
    tags: Array.isArray(m.tags) ? m.tags.filter((t) => typeof t === 'string') : [], metadata: m.metadata ?? null,
    created_at: e.created_at, pred: d.endsWith(PRED), event: e,
  };
}

export function catalog(events) {
  const out = [];
  for (const e of newestAnnouncements(events).values()) {
    const x = entryOf(e);
    if (x) out.push(x);
  }
  return out.sort((a, b) => b.created_at - a.created_at);
}

/** Whether a catalog entry matches the search words (all of them, any case). */
export function catalogMatch(s, q) {
  const text = `${s.stream_name} ${s.name} ${s.description} ${s.tags.join(' ')}`.toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => text.includes(w));
}

/**
 * The announcements as they are claimed, none of their signatures checked: one `{ key, cands }` per `pubkey:d`, its
 * well-formed events newest first (each `{ event, entry }`, entry null for a tombstone), the pairs newest first by their
 * newest claim. For a lazy catalog (docs/design/nostr.md): the caller checks a pair's candidates in order and takes the
 * first that checks, so a forged newer event hides nothing and replaces nothing, as catalog() over checked events.
 */
export function candidates(events) {
  const by = new Map();
  const seen = new Set();
  for (const e of events) {
    if (e?.kind !== KIND.ANNOUNCE || !wellTagged(e) || typeof e.pubkey !== 'string' || !Number.isFinite(e.created_at) || !tag(e, 'd')) continue;
    const id = `${e.id}:${e.sig}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const key = `${e.pubkey}:${tag(e, 'd')}`;
    if (!by.has(key)) by.set(key, []);
    by.get(key).push({ event: e, entry: entryOf(e) });
  }
  return [...by].map(([key, cands]) => ({ key, cands: cands.sort((a, b) => b.event.created_at - a.event.created_at) }))
    .sort((a, b) => b.cands[0].event.created_at - a.cands[0].event.created_at);
}

/**
 * A 34601 → { stream_name, provider, timestamp, value, seq, id }, or null: an
 * empty content is a heartbeat, and the content must be DatastreamObservation
 * JSON (client.py:1808-1865; models.py:105-140).
 */
export function parseObservation(e) {
  if (e?.kind !== KIND.OBSERVATION || !e.content) return null;
  let o;
  try { o = JSON.parse(e.content); } catch { return null; }
  if (!o || typeof o !== 'object' || Array.isArray(o) || typeof o.stream_name !== 'string' || !o.stream_name
    || !Number.isSafeInteger(o.seq_num) || !('timestamp' in o) || !('value' in o)) return null;
  const ts = Number(o.timestamp);
  return { stream_name: o.stream_name, provider: e.pubkey, timestamp: Number.isFinite(ts) ? ts : null, value: o.value,
    seq: o.seq_num, id: e.id };
}

const DIGITS = '\\d(?:_?\\d)*';
const FLOAT = new RegExp(`^[+-]?(?:(?:${DIGITS})?\\.${DIGITS}|${DIGITS}\\.?)(?:[eE][+-]?${DIGITS})?$`);
const SPECIAL = /^([+-]?)(inf|infinity|nan)$/i;

/** Python's float() of a string, or null where Python raises. */
export function pyFloat(s) {
  const t = String(s).trim();
  if (FLOAT.test(t)) return Number(t.replaceAll('_', ''));
  const m = SPECIAL.exec(t);
  if (!m) return null;
  return m[2].toLowerCase() === 'nan' ? NaN : m[1] === '-' ? -Infinity : Infinity;
}

const pyFloatOf = (v) => (typeof v === 'number' ? v : typeof v === 'boolean' ? Number(v)
  : typeof v === 'string' ? pyFloat(v) : null);

const finite = (n) => (Number.isFinite(n) ? n : null);

/**
 * Lite's _numericObservationValue (neuron-lite/start.py): a scalar as a float; a
 * dict's `value`, else its `raw` unless `unit` is 'tick'; else null, as for nan and inf.
 */
export function numericValue(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    if (v.value !== null && v.value !== undefined) return finite(pyFloatOf(v.value));
    if (v.unit === 'tick') return null;
    if (v.raw !== null && v.raw !== undefined) return finite(pyFloatOf(v.raw));
    return null;
  }
  return finite(pyFloatOf(v));
}

/**
 * The published value, as text (Lite publishes str; readers take float() of it): the forecast one
 * cadence ahead (`value`, the owner's rule, docs/intent/engine.md; Lite's predictForRelay sends t2,
 * two steps ahead, engine.py:733-735, 1176-1186); or Lite's echo (start.py:1302-1308).
 */
export const predValue = (f, value) => (f ? String(f.value) : typeof value === 'string' ? value : JSON.stringify(value));

const DNS = hexToBytes('6ba7b8109dad11d180b400c04fd430c8');

/** Lite's relay model uuid: uuid5(DNS, 'satori-relay:<lowercase pubkey>:<stream>:') (relay_ids.py). */
export function relayUuid(pubkey, stream) {
  const h = sha1(concatBytes(DNS, utf8ToBytes(`satori-relay:${String(pubkey).trim().toLowerCase()}:${stream}:`))).slice(0, 16);
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = bytesToHex(h);
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}
