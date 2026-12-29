// The Nostr flow, as Satori Lite runs it (docs/design/nostr.md):
//   relays = central's /peer/relays + the user's; each relay: REQ follow, announce `<stream>_pred`
//   34601 in ─▶ subscribed? ─▶ verify ─▶ store once ─▶ forecast (one cadence ahead) ─▶ publish `<stream>_pred`
//   hourly: refetch the relay list, reconnect (each open announces again: the same events); NIP-65 daily
//   the track record (docs/design/track-record.md): once relays are open, then hourly at most every 6 h, the catalog is
//   scanned for prediction streams; they and their sources are followed with the subscriptions, and a watched stream's
//   34601 is kept (src/neuron/records.js): never forecast, never published. When a scan last worked and the relays it
//   reached are kept (meta `nostr_watch_scan`): the next one asks those only for what was announced since
//   paid streams (src/neuron/market.js, docs/design/market.md): a priced `_pred` is delivered encrypted to its buyers and
//   its public 34601 is a heartbeat; 34602/34603 addressed to us go to the market; a bought stream's delivery is
//   decrypted, paid and lands as a watched stream's; the hourly pass settles (at most once a day) and withdraws
//   direct links (src/neuron/direct.js, docs/plans/market.md): a publisher whose announcement carries ["direct", "webrtc"]
//   and whose stream we follow is offered a WebRTC link through the relays; it joins `relays` as `webrtc:<pubkey>`, from
//   'peer', read only, with the same follow REQ, and its events go through the same intake: the relays stay the default
// Relay streams are apart from central's: own tables, and nothing goes to central.
// Intake runs one event at a time; sending (which waits for each relay's OK)
// runs beside it, so a slow or mute relay holds nothing up.
import { signEvent, verifyEvent, npub, SeenSet } from '../nostr/event.js';
import { createRelay } from '../nostr/relay.js';
import { peerSocket } from '../nostr/peer.js';
import {
  KIND, PRED, DIRECT_TAG, takesDirect, observationEvent, announceEvent, tombstoneEvent, subscriptionEvent, relayListEvent, predMetadata,
  catalog, tombstoned, candidates, catalogMatch, parseObservation, deliveryOf, numericValue, predValue, relayUuid, heartbeatEvent,
} from '../nostr/satori.js';
import { createMarket, listingOf, amountOf, priceOf } from './market.js';
import { AHEAD_S } from '../db/index.js';
import { UP, DOWN } from '../chain/index.js';
import { explainForecast as engineForecast } from '../engine/index.js';
import { createWork } from './work.js';
import { createOutbox } from './outbox.js';
import { createWatch, followFilters, watchable, WATCH_SCAN_S, WATCH_SLACK_S, WATCH_CAP } from './records.js';
import { isRelayUrl, serial, turn } from '../util.js';
import { EPOCH } from '../central/index.js';
import { RELAY_WINDOW, cadenceOf } from '../window.js';
import { HISTORY_SPAN_S } from './history.js';

export const MAX_STREAMS = 100; // network_db.py:14-36, until central says (relay-config)
export const RECONCILE_S = 3600; // start.py:292
export const RELAY_LIST_S = 86_400; // start.py:291
export const FOLLOW_ID = 'satori-follow'; // client.py:76
export const DIRECT_ID = 'satori-direct'; // kind 25050 addressed to us: the setup of a direct link (src/neuron/direct.js)
export const MAX_OUT = 8; // direct links we offer, at most
export const ICE_RETRY_MS = 60_000; // a link that waits for Central's ice servers is tried again this long after (and up to a quarter more)
export const MARKET_ID = 'satori-market'; // 34602 and 34603 addressed to us (Lite's personal filter, client.py:1716-1733)
const PAGE = 500; // strfry's maxFilterLimit (client.py:72-75)
const MAX_FILTERS = 200; // strfry's maxReqFilterSize
const MAX_PAGES = 100;
const SCAN_REUSE_S = 600; // a catalog read is taken again by a search for this long (browse's reuse)
const VERIFY_SLICE = 20; // catalog events checked between yields (~4 ms each): the page stays responsive

const HEX64 = /^[0-9a-f]{64}$/;
const isLocal = (u) => ['localhost', '127.0.0.1', '[::1]'].includes(new URL(u).hostname);
const safeEpoch = (t) => (Number.isFinite(t) && t > EPOCH[0] && t < EPOCH[1] ? Math.floor(t) : null);
const parseRaw = (raw) => {
  try { return JSON.parse(raw); } catch { return raw; }
};

/**
 * The app's own streams for publishOwn (docs/design/nostr.md#our-other-streams). A poll's Satori Service predictions
 * (db.streams(), made since `since`), each as `<stream>_pred`: its forecast, 24 h ahead.
 */
export const networkStreams = (streams, since) => streams
  .filter((s) => s.made_at != null && s.made_at >= since - 1 && Number.isFinite(s.t2))
  .map((s) => ({ stream: `${s.name}_pred`, name: `Predictions for ${s.name}`, value: s.t2, at: s.made_at, source: s.name,
    description: `This app's forecast of the Satori Service stream ${s.name}, 24 hours ahead, as sent to the Satori Service.`,
    tags: ['satori-network'] }));

const CONTRACT = 'satori-contract-';
/** How many streams of ours have gone out, and how many of them are the Satori contract's: Home's Relays card names each kind sent. */
const counted = (own) => {
  const names = Object.keys(own);
  return { streams: names.length, contract: names.filter((s) => s.startsWith(CONTRACT)).length };
};

/** The Satori contract's: each game's call (1 up, -1 down) as `satori-contract-<stream id>_pred`. */
export const contractCalls = (games, at) => (games ?? []).filter((g) => g.direction === UP || g.direction === DOWN)
  .map((g) => ({ stream: `${CONTRACT}${g.streamId}_pred`, name: `Satori contract calls for stream ${g.streamId}`,
    value: g.direction === UP ? 1 : -1, at, source: `satori-contract-${g.streamId}`, cadence: 86_400, tags: ['satori-contract'],
    description: `This app's daily call on the Satori contract's stream ${g.streamId}: 1 up, -1 down.` }));

/**
 * @param {object} o
 * @param {object} o.db the app's db
 * @param {{secret: string, pubkey: string}} o.key the Nostr key
 * (onPublished(relays): a `_pred` the relays took; onError(err): an intake that failed: both for Home's activity log)
 * @param {string} o.aliasPubkey the alias's compressed pubkey (the announcement's alias_pubkey)
 * @param {() => object} o.central the current central client (relays(), relayConfig())
 * @param {{relays: string[], centralWrite: boolean, wss?: Record<string, string>}} o.defaults Settings before the user
 * changes them, and `wss`: a ws:// relay → the wss:// address of the same relay, its stand-in where ws:// can't open (src/config.js)
 * @param {object} [o.work] what the neuron is doing (src/neuron/work.js): discover and subscribe say their steps
 * @param {boolean} [o.ws] whether the page's CSP allows ws:// (the dev server's does; a build's does not: csp.js)
 * @param {() => void} [o.onRecords] a watched stream's observation kept: the track records changed (records())
 * @param {object} [o.alias] our signer (the market's vouchers, binding, settle, close, withdraw); o.walletAddress the
 * seller's payee; o.wallet() the wallet while unlocked (a Buy); o.chain() the channel client (src/neuron/base.js channels())
 */
export function createNostr({ db, key, aliasPubkey, central, defaults, makeRelay = createRelay, direct = null, alias = null, walletAddress = null,
  wallet = () => null, chain = async () => { throw new Error('No Base chain.'); },
  forecast = engineForecast, now = () => Date.now() / 1000, https = globalThis.location?.protocol === 'https:', ws = true,
  onChange = () => {}, onPublished = () => {}, onError = () => {}, onRecords = () => {}, setInterval: si = setInterval,
  clearInterval: ci = clearInterval, setTimeout: st = setTimeout, clearTimeout: ct = clearTimeout, openWaitMs = 10_000, work: progress = createWork() }) {
  let maxStreams = MAX_STREAMS;
  let sendOnly = false; // start({ sendOnly }): our own streams out, nothing followed or asked for
  let userRelays = defaults.relays;
  let centralWrite = defaults.centralWrite;
  let centralUrls = [];
  const standIns = defaults.wss ?? {};
  const PeerSocket = direct?.supported ? peerSocket((pubkey) => direct.dial(pubkey)) : null;
  const directPeers = new Set(); // the pubkeys whose announcements carry the direct tag, verified
  let relays = new Map(); // url → { url, from: Set, for: the ws:// address it stands in for, or null, relay, blocked, chunks }
  let timer = null;
  let lastReconcile = -Infinity; // when the last hourly pass began (s)
  let reconciling = null;
  const intakeLine = serial();
  const checked = new SeenSet(5000); // catalog signatures checked this page load (verifyEvent's seen), the 5,000 last used
  let prunedAt = -Infinity; // the last prune of the relay streams' observations (s)
  const sending = new Set();
  const log = (err) => console.error('[satori] nostr', err);
  // the track record: the watched prediction streams and their sources (src/neuron/records.js)
  const watch = createWatch({ db, me: key.pubkey, now, onChange: onRecords });
  // paid streams (src/neuron/market.js): what we sell and buy
  const market = createMarket({ db, key, alias, walletAddress, wallet, chain, now, onChange: () => onChange(),
    publish: (ev) => background(publish(ev)), sendKept: (events) => background(sendKept(events)) }); // idle() waits for them
  const marketLine = serial(); // the seller's 34602/34603, in order, beside the intake (each may read the chain)
  let watchedAt = -Infinity; // when the last scan for prediction streams that worked began (s)
  let watchInfo = { found: 0, left: 0, error: null };
  let watching = null; // the scan in flight
  let reached = new Set(); // the relays whose catalog the last scan that worked got
  const missed = new Set(); // relays that opened while a scan ran: scanned right after it when it did not reach them

  /** Intake runs one event at a time, in order; one that fails (the database, the engine) is reported (onError). */
  const work = (fn) => intakeLine(fn).catch((err) => {
    log(err);
    onError(err);
  });
  /** Sends run beside the intake queue: a relay that is slow to say OK (or never does) holds nothing up. */
  function background(p) {
    const q = Promise.resolve(p).catch(log).finally(() => sending.delete(q));
    sending.add(q);
    return q;
  }
  /** Resolves when the queued intake and every send so far are done. */
  async function idle() {
    for (;;) {
      const t0 = intakeLine.idle();
      await t0;
      if (sending.size) await Promise.all([...sending]);
      else if (t0 === intakeLine.idle()) return;
    }
  }
  const sign = (template) => signEvent(template, key.secret);
  const t = () => Math.floor(now());
  const writes = (e) => e.from.has('user') || (e.from.has('central') && centralWrite);
  const open = () => [...relays.values()].filter((e) => !e.peer && e.relay?.state === 'open'); // a direct link is no relay to scan or write
  const writable = () => open().filter(writes);
  direct?.use({ publish: (ev) => publish(ev) }); // the setup messages go to the relays we write to

  /** Publish to every open relay we write to, at once → how many said OK. */
  async function publish(event, targets = writable()) {
    direct?.record(event); // what a link may ask us for
    const results = await Promise.all(targets.map((e) => e.relay.publish(event)));
    return results.filter((r) => r.ok).length;
  }

  /**
   * Our other streams, one record each (meta `nostr_own`: { [stream]: { seq, created } }); an earlier version kept them
   * in two keys, `nostr_own_seq` and `nostr_own_created`, read once into it.
   */
  async function ownStreams() {
    const own = await db.get('nostr_own');
    if (own) return own;
    const seqs = (await db.get('nostr_own_seq')) ?? {};
    const created = (await db.get('nostr_own_created')) ?? {};
    return Object.fromEntries(Object.entries(seqs).map(([s, seq]) => [s, { seq, created: created[s] ?? 0 }]));
  }

  /** Our `_pred` announcements, to the given relays, all at once (start.py:3442-3482). */
  async function announce(targets = writable()) {
    if (!targets.length) return;
    const events = await announcements(t());
    await Promise.all(events.map((ev) => publish(ev, targets)));
  }

  /** The follow REQ's filters: one per author over the subscriptions and the watched streams (followFilters). */
  async function filters() {
    const subs = (await db.relayStreams({ active: true })).map((s) => [s.provider_pubkey, s.stream_name]);
    return followFilters([...subs, ...watch.pairs(), ...market.pairs()]);
  }

  /** The follow REQ: one #d filter per provider, ≤ 200 filters per REQ (client.py:944-983). A link is asked about its publisher only: it
   * carries that publisher's own streams, and takes 20 filters a REQ (direct.js MAX_FILTERS), a Lite's and ours alike. */
  function follow(e, all) {
    const list = e.peer ? all.filter((f) => f.authors[0] === e.peer) : all;
    const id = (i) => (i ? `${FOLLOW_ID}-${i + 1}` : FOLLOW_ID);
    let i = 0;
    for (; i * MAX_FILTERS < list.length; i++) e.relay.sub(id(i), list.slice(i * MAX_FILTERS, (i + 1) * MAX_FILTERS));
    for (let j = i; j < (e.chunks ?? 0); j++) e.relay.unsub(id(j));
    e.chunks = i;
  }
  async function refollow() {
    const list = await filters();
    for (const e of relays.values()) if (e.relay) follow(e, list);
    background(syncLinks()); // a publisher followed or not any more
  }

  // ── direct links (src/neuron/direct.js) ──
  /** The announcements among `events` that take direct links (verified, not tombstones, newest per stream): their authors noted. */
  function noteDirect(events) {
    const newest = new Map();
    for (const e of events) {
      if (e?.kind !== KIND.ANNOUNCE || typeof e.pubkey !== 'string' || !Array.isArray(e.tags) || !Number.isFinite(e.created_at)) continue;
      const k = `${e.pubkey}:${e.tags.find((x) => x[0] === 'd')?.[1]}`;
      if (!newest.has(k) || newest.get(k).created_at < e.created_at) newest.set(k, e);
    }
    let changed = false;
    for (const e of newest.values()) {
      if (e.pubkey === key.pubkey || e.tags.some((x) => x[0] === 'status' && x[1] === 'deleted') || !takesDirect(e) || directPeers.has(e.pubkey)
        || !verifyEvent(e, checked)) continue;
      directPeers.add(e.pubkey);
      changed = true;
    }
    if (changed) background(syncLinks());
  }
  /** Who we follow, as [pubkey, stream] (the subscriptions and the watched streams). */
  const followed = async () => [...(await db.relayStreams({ active: true })).map((s) => [s.provider_pubkey, s.stream_name]), ...watch.pairs()];
  /** The announcements of the publishers we follow, once from the open relays (the hourly pass): who takes direct links. */
  async function directPass() {
    if (!PeerSocket) return;
    try {
      const filters = followFilters(await followed()).map((f) => ({ ...f, kinds: [KIND.ANNOUNCE] }));
      if (filters.length) {
        const from = (await readable()).slice(0, 2); // a couple of relays answer for the rest
        for (const r of from) for (let i = 0; i < filters.length; i += MAX_FILTERS) noteDirect(await r.relay.fetch(filters.slice(i, i + MAX_FILTERS)).catch(() => []));
      }
    } catch (err) {
      console.info('[satori] direct links: announcements not read this pass:', err?.message ?? err);
    }
    await syncLinks();
  }
  /** A link for each followed publisher that takes them (at most MAX_OUT), closed when nothing followed is theirs. One run at a time.
   * A run that has a link to make and no ice servers (Central is down: direct.iceServers asks it once a minute at most) is run again
   * in a minute (60 s and up to a quarter more, so that apps do not ask in step): the links wait for the servers, not for the hourly pass. */
  let syncing = null;
  let again = false;
  let iceTimer = null; // the one retry that is waiting
  let ended = false; // stop() has come: a run in flight sets no retry
  function syncLinks() {
    if (!PeerSocket) return Promise.resolve();
    if (syncing) {
      again = true;
      return syncing;
    }
    syncing = (async () => {
      let waiting = false;
      do {
        again = false;
        const mine = await followed();
        const want = new Set(mine.map(([p]) => p).filter((p) => p !== key.pubkey && directPeers.has(p)));
        for (const [url, e] of [...relays]) {
          if (e.peer && !want.has(e.peer)) {
            e.relay.close();
            relays.delete(url);
          }
        }
        const have = [...relays.values()].filter((e) => e.peer).length;
        const fresh = [...want].filter((p) => !relays.has(`webrtc:${p}`)).slice(0, Math.max(0, MAX_OUT - have));
        const servers = fresh.length ? await direct.iceServers() : null;
        waiting = fresh.length > 0 && !servers;
        if (servers) {
          const list = await filters();
          for (const p of fresh) {
            const url = `webrtc:${p}`;
            if (relays.has(url)) continue;
            const e = { url, peer: p, from: new Set(['peer']), for: null, blocked: false, why: null, chunks: 0 };
            e.relay = makeRelay(url, { WebSocket: PeerSocket, onOpen: (r) => opened(url, r),
              onEvent: (_id, ev) => { const at = now(); return work(() => intake(ev, at)); }, onState: () => onChange(), onRefused: () => onChange() });
            relays.set(url, e);
            follow(e, list);
            e.relay.connect();
          }
        }
        onChange();
      } while (again);
      ct(iceTimer);
      iceTimer = waiting && !ended ? st(() => { iceTimer = null; background(syncLinks()); }, ICE_RETRY_MS * (1 + 0.25 * Math.random())) : null;
    })().catch(log).finally(() => { syncing = null; });
    return syncing;
  }

  /** A `_pred`'s announcement: priced, with its listing (market.listing: price_per_obs and the channel's market). */
  /**
   * An announcement (or tombstone) signed with the time its content last changed: sent again
   * unchanged it is the same event (the same id), which a relay already holding it ignores; a change gets a later time.
   */
  let stamps;
  async function stamped(template) {
    if (PeerSocket && template.kind === KIND.ANNOUNCE && !template.tags.some((x) => x[0] === 'status')) {
      template = { ...template, tags: [...template.tags, [...DIRECT_TAG]] }; // we take direct links
    }
    stamps ??= db.get('nostr_announced').then((m) => m ?? {});
    const memo = await stamps;
    const d = template.tags.find((x) => x[0] === 'd')?.[1];
    const body = JSON.stringify([template.content, template.tags]);
    const was = memo[d];
    if (was?.body === body) return sign({ ...template, created_at: was.at });
    const at = Math.max(template.created_at, (was?.at ?? 0) + 1); // a newer one replaces it on every relay
    memo[d] = { body, at };
    await db.set('nostr_announced', memo);
    return sign({ ...template, created_at: at });
  }
  const announcementOf = (sub, at) => stamped(announceEvent(predMetadata({ sub, pubkey: key.pubkey, aliasPubkey,
    listing: market.listing(sub.stream_name + PRED) }), at));
  const predicted = async () => (await db.relayStreams({ active: true })).filter((r) => r.predict !== false);
  const announcements = async (at) => Promise.all((await predicted()).map((sub) => announcementOf(sub, at)));

  /** NIP-65 of the open relays, when the last one is a day old (start.py:370-389); one at a time. */
  let listing = null;
  const ownLine = serial(); // publishOwn: one at a time
  let ownInfo = { published: 0, at: null, ...counted({}) }; // the last publishOwn, and the streams of ours so far: Home's Relays card
  const relayList = () => (listing ??= (async () => {
    const at = t();
    if (at - ((await db.get('nostr_relay_list_at')) ?? 0) < RELAY_LIST_S) return;
    if (!writable().length) return;
    if (!(await publish(sign(relayListEvent(open().map((e) => e.url), at))))) return;
    await db.set('nostr_relay_list_at', at);
    await db.checkpoint(); // OPFS keeps what is checkpointed: a reload must not send it again
  })().finally(() => { listing = null; }));

  const outbox = createOutbox({ db, writes }); // src/neuron/outbox.js
  const flushOutbox = (e) => outbox.flush(e);
  /** Keep events for every relay we write to, then send them where it is open. */
  async function sendKept(events) {
    const targets = [...relays.values()].filter((e) => e.relay && writes(e));
    for (const ev of events) direct?.record(ev);
    await outbox.keep(events, targets);
    for (const e of targets) background(flushOutbox(e));
  }

  let opening = null; // nextOpen(): the next relay's opening, while someone waits for it
  /** Resolves when a relay next opens. */
  const nextOpen = () => {
    if (!opening) {
      let resolve;
      const promise = new Promise((r) => { resolve = r; });
      opening = { promise, resolve };
    }
    return opening.promise;
  };

  /**
   * A relay (re)connected: announce our `_pred` streams there (start.py:326-328), send what waits for it; the scan for
   * prediction streams, when none has worked in 6 h (the first open after a load starts it).
   */
  function opened(url, relay) {
    const e = relays.get(url);
    if (e?.relay !== relay) return;
    opening?.resolve();
    opening = null;
    if (e.peer || sendOnly) return onChange(); // a direct link, or a send alone: nothing to announce, send or scan
    if (writes(e)) background(announce([e]));
    background(flushOutbox(e));
    background(relayList());
    scanDue(url);
    onChange();
  }

  // ws:// can't open from an https page (mixed content; localhost aside), nor anywhere under a build's CSP (csp.js)
  const blockedWhy = (url) => (!url.startsWith('ws://') ? null : !ws ? 'ws:// relays are not allowed in a build: use wss://'
    : https && !isLocal(url) ? 'ws:// cannot be opened from an https page' : null);

  /**
   * Central's relays and the user's, each with its roles (`from`). A ws:// relay this page can't open is reached at its
   * wss stand-in when it has one, as that same relay: its roles, and `for` the address it stands in for; the stand-in
   * also listed is one entry with both roles. Without one it is blocked (docs/design/nostr.md#relays-and-the-read-only-flag).
   */
  function applyRelays() {
    const want = new Map(); // url → { from: Set, for }
    for (const [from, list] of [['central', centralUrls], ['user', userRelays]]) {
      for (const listed of list) {
        const standIn = blockedWhy(listed) ? standIns[listed] : undefined;
        const url = standIn ?? listed;
        const w = want.get(url) ?? { from: new Set(), for: null };
        w.from.add(from);
        if (standIn) w.for = listed;
        want.set(url, w);
      }
    }
    for (const [url, e] of relays) if (!e.peer && !want.has(url)) e.relay?.close();
    const next = new Map();
    for (const [url, w] of want) {
      let e = relays.get(url);
      if (!e) {
        const why = blockedWhy(url);
        e = { url, blocked: !!why, why, relay: null, chunks: 0 };
        if (!e.blocked) {
          e.relay = makeRelay(url, {
            onOpen: (r) => opened(url, r),
            onEvent: (_id, ev) => { const at = now(); return work(() => intake(ev, at)); }, // when it arrived: before the queue
            onState: () => onChange(),
            onRefused: () => onChange(), // a follow chunk closed, or a NOTICE: status() says it
          });
        }
      }
      e.from = w.from;
      e.for = w.for;
      next.set(url, e);
    }
    const added = [...next.values()].filter((e) => e.relay && !relays.has(e.url));
    for (const [url, e] of relays) if (e.peer) next.set(url, e); // the direct links stay
    relays = next;
    return added;
  }

  async function connectNew(added) {
    const list = await filters();
    for (const e of added) {
      if (!sendOnly) {
        follow(e, list);
        e.relay.sub(MARKET_ID, [{ kinds: [KIND.SUBSCRIPTION, KIND.PAYMENT], '#p': [key.pubkey] }]);
        if (PeerSocket) e.relay.sub(DIRECT_ID, direct.filters());
      }
      e.relay.connect();
    }
  }

  /**
   * The hourly pass (start.py:200-292): central's relay list again (kept when
   * central fails), connect new and dropped relays, NIP-65; no re-announce (a reconnect does, with the same events: stamped).
   */
  function reconcile() {
    lastReconcile = now();
    reconciling ??= reconcileOnce().finally(() => { reconciling = null; });
    return reconciling;
  }
  async function reconcileOnce() {
    try {
      const list = await central().relays();
      const urls = [...new Set((Array.isArray(list) ? list : []).map((r) => String(r?.relay_url ?? '').trim()).filter(isRelayUrl))];
      if (JSON.stringify(urls) !== JSON.stringify(centralUrls)) await db.set('nostr_central_relays', urls);
      centralUrls = urls;
    } catch (err) {
      console.warn('[satori] relay list from central (the last one is kept)', err?.message ?? err);
    }
    const added = applyRelays();
    for (const e of relays.values()) if (!e.peer && e.relay?.state === 'closed' && !added.includes(e)) e.relay.connect();
    await connectNew(added);
    onChange();
    if (sendOnly) return;
    background(directPass()); // the publishers that take direct links, and the links
    scanDue(); // not awaited: it waits for relays still connecting, and the pass need not
    await Promise.all([background(relayList()), background(prune()), background(market.pass())]);
  }

  /**
   * At most daily, in the hourly pass, two rules. A relay stream and a watched one keep their window: older
   * observations go (db.pruneRelay, db.pruneWatch, batched). A Satori Service stream keeps the history span
   * (db.keepHistorySpan).
   */
  async function prune() {
    if (now() - prunedAt < RELAY_LIST_S) return;
    prunedAt = now();
    const n = await db.pruneRelay({ buckets: RELAY_WINDOW, now: now() });
    if (n) console.info(`[satori] relay observations pruned to each stream's window: ${n}`);
    const w = await watch.prune();
    if (w) console.info(`[satori] watched streams' observations pruned to each stream's window: ${w}`);
    const h = await db.keepHistorySpan({ span: HISTORY_SPAN_S });
    if (h) console.info(`[satori] Satori Service observations older than the history span removed: ${h}`);
  }

  // ── the track record (docs/design/track-record.md) ──
  /**
   * A scan's catalog: the watched set kept from it, the follow REQ sent again when that changed; one at a time (a
   * Discover's and the scan's). Gone at once: what the scan saw tombstoned, and our own `_pred` of a stream we
   * unsubscribed from (a relay may still hold its announcement until our tombstone reaches it).
   */
  const applyLine = serial();
  /** What a scan saw tombstoned, and our own `_pred` of each stream we unsubscribed from or stopped predicting. */
  async function goneWith(gone = new Set()) {
    const all = await db.relayStreams();
    const isPred = (r) => r.active && r.predict !== false;
    const live = new Set(all.filter(isPred).map((r) => r.stream_name)); // one `<name>_pred` per name: another provider's may be live
    const retired = all.filter((r) => !isPred(r) && !live.has(r.stream_name)).map((r) => `${key.pubkey}:${r.stream_name}${PRED}`);
    return new Set([...gone, ...retired]);
  }
  /** `at`: when its read began; `partial`: some relay was asked only for what is new, so what it found is not all there is. */
  const applyWatch = ({ list, gone, reached: got = [], cut = [], at, partial = false }) => applyLine(async () => {
    noteDirect(list.map((x) => x.event));
    const r = await watch.apply(list, { gone: await goneWith(gone), bought: market.bought() });
    watchedAt = at;
    reached = new Set(got);
    watchInfo = { found: partial ? null : r.found, left: partial ? null : r.left, error: null };
    // a relay whose read was cut off with places still free is not kept as reached: the next load reads it whole
    const whole = watch.count().streams < WATCH_CAP ? got.filter((u) => !cut.includes(u)) : got;
    await db.set('nostr_watch_scan', { at, reached: whole, found: watchInfo.found, left: watchInfo.left });
    await db.checkpoint(); // over a reload: not asked for again within 6 h, then only for what is new
    if (r.changed) await refollow();
    onChange();
  });
  /** The scan for prediction streams (the work list's `watch`), one at a time; a failure is kept for status() and tried again. */
  function scanWatch() {
    watching ??= progress.run('watch', async (step) => {
      try {
        await applyWatch(await watchScan(step));
      } catch (err) {
        watchInfo = { ...watchInfo, error: err?.message ?? String(err) };
        // no relay open is expected now and then (it is tried again at the next relay open or hourly pass); anything else is worth a warning
        console[/No relay is connected/.test(watchInfo.error) ? 'info' : 'warn']('[satori] scan for prediction streams: tried again at the next relay open or hourly pass;', watchInfo.error);
      }
    }).finally(() => {
      watching = null;
      // a relay that opened while it ran and that it did not reach: once more now (one that keeps failing waits for its next open)
      const again = [...missed].some((u) => relays.get(u)?.relay?.state === 'open' && !reached.has(u));
      missed.clear();
      if (again) background(scanWatch());
    });
    return watching;
  }
  /**
   * The scan, in the background, when none has worked in 6 h and none is running; or when relay `url` opens and the
   * last scan that worked did not reach it (a partial scan does not count as done for that relay). One opening while a
   * scan runs is looked at when it ends.
   */
  function scanDue(url) {
    if (watching) {
      if (url) missed.add(url);
      return;
    }
    if (now() - watchedAt >= WATCH_SCAN_S || (url && Number.isFinite(watchedAt) && !reached.has(url))) background(scanWatch());
  }

  /**
   * A 34601 from a relay, routed by (stream_name, author) and verified once: a subscription's goes the existing way
   * (start.py:1112-1137, 621-667); a watched stream's (a prediction stream or its source) is kept for the track record,
   * never forecast or published; one that is both, both (docs/design/track-record.md#following).
   */
  async function intake(e, at = now()) {
    if (e?.kind === KIND.SIGNAL) { // the setup of a direct link: answered beside the intake (it waits for ICE)
      if (PeerSocket) background(direct.onSignal(e));
      return;
    }
    if (e?.kind === KIND.SUBSCRIPTION || e?.kind === KIND.PAYMENT) { // to us, as a seller
      if (verifyEvent(e)) background(marketLine(() => market.onEvent(e)));
      return;
    }
    const d = parseObservation(e) ? null : deliveryOf(e);
    if (d && !watch.has(relayUuid(d.provider, d.stream_name))) return; // a delivery is paid only when it is kept
    const o = parseObservation(e) ?? (await market.received(e)); // a bought stream's delivery: verified, decrypted and paid
    if (!o) return;
    const uuid = relayUuid(o.provider, o.stream_name);
    const watched = watch.has(uuid);
    const sub = await db.relayStream(uuid);
    if ((!sub?.active && !watched) || !verifyEvent(e)) return;
    if (watched) await watch.intake(uuid, o, e, at);
    if (sub?.active) await predict(e, o, uuid, sub, at);
  }

  /**
   * A subscription's verified 34601 that arrived `at`: stored once; a new one, of a stream predicted (not only
   * followed: docs/design/nostr.md#follow-and-predict), is forecast and published as `<stream>_pred` (start.py:1276-1327, 3549-3617). One stamped more than max(its cadence, AHEAD_S) ahead of its
   * arrival is neither kept nor forecast (it would move the engine's window and the prune's past the whole history).
   */
  async function predict(e, o, uuid, sub, at = now()) {
    const ts = safeEpoch(o.timestamp);
    const cadence = cadenceOf(sub.cadence_seconds);
    const windowS = cadence * RELAY_WINDOW;
    if (ts !== null && ts > at + Math.max(cadence, AHEAD_S)) return; // far ahead of its arrival: never kept
    if (ts !== null && sub.obs_ts != null && ts < sub.obs_ts - windowS) return; // older than the window: a replay, never kept
    const n = numericValue(o.value);
    const value = ts !== null ? n : null;
    const fresh = await db.addRelayObservation({ stream_uuid: uuid, seq: o.seq, ts, value,
      raw: JSON.stringify(o.value) ?? 'null', event_id: e.id, received_at: t() });
    if (!fresh) return;
    if (sub.predict === false) { // followed, not predicted: its data is kept, nothing is forecast or published
      onChange();
      return;
    }
    await forecastAndPublish(uuid, sub, { seq: o.seq, value, raw: o.value });
  }

  /**
   * A predicted stream's observation forecast one cadence ahead and published as `<stream>_pred` (the intake's, and
   * the latest one when Predict is turned on). `value`: its number (null: none, echoed as Lite does), `raw`: as sent.
   */
  async function forecastAndPublish(uuid, sub, { seq: obsSeq, value, raw }) {
    const cadence = cadenceOf(sub.cadence_seconds);
    const windowS = cadence * RELAY_WINDOW;
    const o = { seq: obsSeq, value: raw };
    // one cadence ahead (docs/design/engine.md): steps of the cadence, one of them; from the engine's window
    const f = value === null ? null : forecast(await db.relayHistory(uuid, windowS), { step: cadence, horizon: cadence });
    const pub = predValue(f, o.value);
    const seq = await db.nextPredSeq(uuid);
    const made = t();
    const stream = sub.stream_name + PRED;
    const priced = market.priced(stream); // sold: a heartbeat in public, the value encrypted to each buyer in good standing
    const ev = sign(priced ? heartbeatEvent({ stream, seq, timestamp: made, now: made })
      : observationEvent({ stream, value: pub, seq, timestamp: made }));
    // with its backtest (the forecast's, kept for the Models tab: scoring is part of training)
    await db.addRelayPrediction({ stream_uuid: uuid, seq, value: pub, model: f?.model ?? 'echo', obs_seq: o.seq,
      made_at: made, event_id: ev.id, relays: 0, score: f?.score ?? null, persist: f?.persist ?? null, tests: f?.tests ?? null });
    await db.checkpoint(); // the seq, the observation and the prediction are kept before anything is sent, as Lite commits first
    onChange();
    background(publish(ev).then(async (n) => {
      if (!n) return;
      onPublished(n); // Home's activity log
      await db.setPredictionRelays(uuid, seq, n);
      onChange();
    }));
    if (priced) background(market.deliver(stream, { seq, timestamp: made, value: pub }));
  }

  /**
   * Every open relay's 34600s, paged back with `until` as discover_datastreams (client.py:809-882); `enough(fresh)`
   * after each page: true stops there (the watch's scan: the newest only); `since`: only what was announced from then on.
   */
  async function pages(relay, enough = () => false, since) {
    const seen = new Set();
    const out = [];
    let until;
    let stepped = false;
    for (let i = 0; i < MAX_PAGES && !enough(out); i++) {
      const f = { kinds: [KIND.ANNOUNCE], limit: PAGE };
      if (until !== undefined) f.until = until;
      if (since !== undefined) f.since = since;
      const page = await relay.fetch([f]);
      if (page.cut) out.cut = true;
      const fresh = page.filter((e) => e?.id && !seen.has(e.id));
      if (!fresh.length) {
        if (until === undefined || stepped) break;
        until -= 1;
        stepped = true;
        if (since !== undefined && until < since) break;
        continue;
      }
      stepped = false;
      for (const e of fresh) {
        seen.add(e.id);
        out.push(e);
      }
      until = Math.min(...fresh.map((e) => e.created_at));
    }
    return out;
  }

  /**
   * The relays' catalog, as the relays sent it, for discover() and browse(): one run at a time, shared by whoever asks
   * while it runs (each one's step(step, done, total) told as it goes). Nothing is checked here (genuine() and lazy()
   * do that, for what is kept or shown). `reuse`: the last read, if it is under 10 minutes old (a search box's
   * next word asks no relay again). → { events, from: event id → the relays that sent it, reached: the relays whose
   * catalog came back }
   */
  let scanning = null;
  let lastScan = null;
  const scanSteps = new Set();
  /** Every readable relay's pages(relay, enough), merged: → { events, from, reached, whole: every relay read to its end } */
  async function read(tell, enough) {
    const from = new Map(); // event id → the relays that sent it
    const asked = await readable();
    const got = []; // the relays whose catalog came back
    const cut = []; // of those, the ones a timeout cut short
    let answered = 0;
    let whole = true;
    tell('ask', 0, asked.length);
    const events = (await Promise.all(asked.map(async (e) => {
      const list = await pages(e.relay, enough).then((x) => (got.push(e.url), x.cut && cut.push(e.url), x), () => []);
      if (enough?.(list)) whole = false;
      for (const ev of list) from.set(ev.id, [...(from.get(ev.id) ?? []), e.url]);
      tell('ask', ++answered, asked.length);
      return list;
    }))).flat();
    return { events, from, reached: got, cut, whole };
  }
  function scan(step, reuse = false) {
    if (reuse && lastScan?.whole && now() - lastScan.at < SCAN_REUSE_S) return Promise.resolve(lastScan);
    scanSteps.add(step);
    scanning ??= (async () => {
      const began = now();
      lastScan = { ...await read((...a) => { for (const f of scanSteps) f(...a); }), began, at: now() };
      return lastScan;
    })().finally(() => {
      scanning = null;
      scanSteps.clear();
    });
    return scanning;
  }

  /**
   * The catalog's first `limit` entries matching `query` (and `filter`, a test of an entry), each announcement's signature
   * checked only when it is a candidate to show: the pairs newest first by their newest claim, each pair's claims newest
   * first, the first whose id and signature check is the stream's announcement (a forged newer one is passed over, so
   * it hides nothing and replaces nothing; a tombstone hides the stream only if it checks). A pair is looked at only if
   * some claim of it matches, and its checked announcement must match too. Checks are shared with every other
   * (`checked`), a signature once per page load. step('verify', found, wanted) as it goes.
   * → { list: entries, announced: streams claimed and passing `filter`, hidden: those `filter` drops, matching: streams
   * some claim of which matches (not checked) }
   */
  async function lazy(events, { query = '', limit = Infinity, filter }, step) {
    const pairs = candidates(events);
    const ok = (x) => !!x && catalogMatch(x, query) && (!filter || !!filter(x));
    const live = pairs.filter((p) => p.cands[0].entry);
    const announced = live.filter((p) => !filter || filter(p.cands[0].entry)).length;
    const possible = pairs.filter((p) => p.cands.some((c) => ok(c.entry)));
    const wanted = Math.min(limit, possible.length);
    const list = [];
    let looked = 0;
    step(0, wanted);
    for (const p of possible) {
      if (list.length >= limit) break;
      let win = null;
      for (const c of p.cands) {
        const good = verifyEvent(c.event, checked);
        if (++looked % VERIFY_SLICE === 0) await turn();
        if (good) { win = c; break; }
      }
      if (win && ok(win.entry)) {
        list.push(win.entry);
        step(list.length, wanted);
      }
    }
    list.sort((a, b) => b.created_at - a.created_at);
    return { list, announced, hidden: live.length - announced, matching: possible.length };
  }

  /**
   * The scan for prediction streams (the watch's), bounded whatever the network's size (scale:
   * scan() reads the whole catalog, up to MAX_PAGES × PAGE per relay). The selection takes newcomers most recently
   * announced first, at most WATCH_CAP (selectWatched), so each relay is read newest first only until WATCH_CAP
   * prediction streams we don't know are among its pages; then the current announcements of those we know (watched,
   * bought, ours, and every one's source) by author and #d. A relay the last scan that worked reached is asked only for
   * what was announced since it began (WATCH_SLACK_S earlier); when that leaves the choice open (selectWatched's
   * `short`: a place free that nothing new fills) it is read as the others.
   * → { list: catalog() entries, gone: tombstoned(), from, reached, at: when it began, partial: some relay read since }
   */
  async function watchScan(step) {
    const at = now();
    const asked = await readable();
    const since = Math.floor(watchedAt - WATCH_SLACK_S);
    const recent = new Set(Number.isFinite(watchedAt) ? asked.map((e) => e.url).filter((u) => reached.has(u)) : []);
    const known = new Set([...watch.pairs().map(([p, s]) => `${p}:${s}`), ...market.bought()]);
    const tagOf = (e, n) => e?.tags?.find?.((t) => t[0] === n)?.[1];
    const isPred = (e) => typeof tagOf(e, 'd') === 'string' && tagOf(e, 'd').endsWith(PRED) && !!tagOf(e, 'source_pubkey');
    const enough = (out) => new Set(out.filter((e) => isPred(e) && !known.has(`${e.pubkey}:${tagOf(e, 'd')}`))
      .map((e) => `${e.pubkey}:${tagOf(e, 'd')}`)).size >= WATCH_CAP;
    const sources = (events) => events.filter(isPred).map((x) => [tagOf(x, 'source_pubkey'), tagOf(x, 'source_stream')])
      .filter(([p, s]) => p && s);
    const got = new Map(); // url → its events

    /** These relays' events (those `recent` asked only for what is new), into `got`; one that fails is not in it. */
    async function ask(list) {
      let answered = 0;
      step('ask', 0, list.length);
      await Promise.all(list.map(async (e) => {
        try {
          const events = await pages(e.relay, enough, recent.has(e.url) ? since : undefined);
          // the ones we know and every one's source, as they are now: one filter per author (≤ MAX_FILTERS a request)
          const byName = async (pairs, more = []) => {
            const filters = [...more, ...followFilters(pairs).map((f) => ({ ...f, kinds: [KIND.ANNOUNCE] }))];
            for (let i = 0; i < filters.length; i += MAX_FILTERS) {
              const page = await e.relay.fetch(filters.slice(i, i + MAX_FILTERS));
              if (page.cut) events.cut = true;
              events.push(...page);
            }
          };
          const pairs = [...watch.pairs(), ...[...market.bought()].map((k) => k.split(':')).filter(([p, s]) => p && s), ...sources(events)];
          await byName(pairs, [{ kinds: [KIND.ANNOUNCE], authors: [key.pubkey] }]);
          // one of ours or bought, announced before `since`, came only by name just now: its source was in no page read
          if (recent.has(e.url)) {
            const named = new Set(pairs.map(([p, s]) => `${p}:${s}`));
            await byName(sources(events).filter(([p, s]) => !named.has(`${p}:${s}`)));
          }
          got.set(e.url, events);
        } catch {
          got.delete(e.url);
        } finally {
          step('ask', ++answered, list.length);
        }
      }));
    }
    /** What they sent, checked: the catalog, its tombstones, who sent what. */
    async function merged() {
      const from = new Map();
      const read = asked.filter((e) => got.has(e.url)); // in the relays' order, whichever answered first
      for (const { url } of read) for (const ev of got.get(url)) from.set(ev.id, [...new Set([...(from.get(ev.id) ?? []), url])]);
      const signed = await genuine(read.flatMap((e) => got.get(e.url)), (done, total) => step('verify', done, total));
      return { list: catalog(signed), gone: tombstoned(signed), from, reached: [...got.keys()], at,
        cut: read.filter((e) => got.get(e.url).cut).map((e) => e.url), partial: [...got.keys()].some((u) => recent.has(u)) };
    }

    await ask(asked);
    const found = await merged();
    if (!found.partial || !watch.short(found.list, { gone: await goneWith(found.gone), bought: market.bought(), readSince: since })) return found;
    const whole = asked.filter((e) => recent.has(e.url));
    recent.clear();
    await ask(whole);
    return merged();
  }

  const activeUuids = async () => new Set((await db.relayStreams({ active: true })).map((r) => r.uuid));
  const marked = (list, from, active) => list.map(({ event, ...s }) => ({ ...s, relays: from.get(event.id),
    subscribed: active.has(relayUuid(s.pubkey, s.stream_name)) }));
  /**
   * `enough` for a read that wants `limit` streams whose newest claim passes `filter` and matches `query`: called after
   * each page with the relay's events so far, it looks only at the page just added (a pair's newest claim is the first
   * a newest-first read meets), so the count costs one page's parsing, not the whole of what was read each time.
   */
  const wanting = (query, limit, filter) => {
    const state = new WeakMap(); // a relay's events array → { done: how many looked at, seen: pairs met, hits }
    const ok = (x) => !!x && catalogMatch(x, query) && (!filter || !!filter(x));
    return (out) => {
      let st = state.get(out);
      if (!st) state.set(out, (st = { done: 0, seen: new Set(), hits: 0 }));
      const fresh = out.slice(st.done);
      st.done = out.length;
      for (const p of candidates(fresh)) {
        if (st.seen.has(p.key)) continue;
        st.seen.add(p.key);
        if (ok(p.cands[0].entry)) st.hits++;
      }
      return st.hits >= limit;
    };
  };
  /**
   * The catalog's first `limit` for `query` (lazy()), marked. `newest`: each relay read newest first only until `limit`
   * streams passing `filter` (and matching `query`) are among its pages, as a pair's newest claim comes first in a
   * newest-first read and the first `limit` by it are what lazy() shows (a phone's first look and a search: pages, not the
   * network's 20k). A list with no search keeps nothing of that read; a search keeps it for the next word while it
   * holds that word's `limit` matches (or is whole). If the checks leave fewer than `limit` of a short read (forged
   * claims counted), the catalog is read whole. → lazy()'s, and whole: every relay read to its end, so the counts are the
   * network's (a short read's counts are of what was read)
   */
  const browse = ({ query = '', limit, filter, reuse = false, newest = false } = {}) => progress.run('discover', async (step) => {
    const q = String(query ?? '');
    const early = newest && Number.isFinite(limit);
    const enough = early ? wanting(q, limit, filter) : null;
    const kept = reuse && lastScan && now() - lastScan.at < SCAN_REUSE_S;
    const holds = kept && (lastScan.whole || (early && q && enough(lastScan.events)));
    const verify = (done, total) => step('verify', done, total);
    let scanned = holds ? lastScan : !early ? await scan(step, reuse) : null;
    if (!scanned) {
      scanned = await read(step, enough);
      if (q || scanned.whole) lastScan = { ...scanned, at: now() }; // a list's short read is kept by nothing
    }
    let r = await lazy(scanned.events, { query: q, limit: limit ?? Infinity, filter }, verify);
    if (!scanned.whole && r.list.length < (limit ?? Infinity)) {
      scanned = await scan(step, false);
      r = await lazy(scanned.events, { query: q, limit: limit ?? Infinity, filter }, verify);
    }
    return { ...r, whole: scanned.whole, list: marked(r.list, scanned.from, await activeUuids()) };
  });

  /**
   * The events whose id and signature check (verifyEvent), each id once, in slices with a yield between them (a
   * catalog of ~1,000 is seconds of schnorr): a relay can forge any provider's announcement, and agents read what
   * discover() returns (the security review, 2026-10-19). step(done, total) as it goes.
   */
  async function genuine(events, step) {
    const unique = [...new Map(events.filter((e) => typeof e?.id === 'string').map((e) => [`${e.id}:${e.sig}`, e])).values()];
    const out = [];
    step(0, unique.length);
    for (let i = 0; i < unique.length; i++) {
      if (verifyEvent(unique[i], checked)) out.push(unique[i]);
      if ((i + 1) % VERIFY_SLICE === 0 || i + 1 === unique.length) {
        step(i + 1, unique.length);
        await turn();
      }
    }
    return out;
  }

  /** The open relays; right after a load, waits up to 10 s for the ones still connecting. */
  async function readable() {
    const connecting = () => [...relays.values()].some((e) => e.relay?.state === 'connecting');
    for (const end = Date.now() + openWaitMs; (connecting() || !open().length) && Date.now() < end;) {
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!open().length) throw new Error('No relay is connected. Check the relays under Settings.');
    return open();
  }

  const view = (r) => ({
    uuid: r.uuid, stream: r.stream_name, provider: r.provider_pubkey, name: r.name, cadence_seconds: r.cadence_seconds,
    subscribed_at: r.subscribed_at, observations: r.observations, predict: r.predict !== false,
    observation: r.obs_seq == null ? null
      : { seq: r.obs_seq, ts: r.obs_ts, value: r.obs_value, raw: parseRaw(r.obs_raw), received_at: r.obs_received_at },
    prediction: r.p_seq == null ? null
      : { stream: r.stream_name + PRED, seq: r.p_seq, value: r.p_value, model: r.p_model, made_at: r.p_made_at, relays: r.p_relays,
        score: r.p_score ?? null, persist: r.p_persist ?? null, tests: r.p_tests ?? null }, // tests null: no backtest kept yet
  });
  /** The direct links: who, which way, how it is, and the streams of theirs we follow (stream names). Home shows them. */
  async function linksView() {
    if (!PeerSocket) return [];
    const mine = await followed();
    const of = (p) => [...new Set(mine.filter(([a]) => a === p).map(([, s]) => s))];
    const out = [...relays.values()].filter((e) => e.peer).map((e) => ({ with: e.peer, npub: npub(e.peer), direction: 'out',
      state: e.relay.state, streams: of(e.peer) }));
    for (const l of direct.incoming()) out.push({ with: l.peer, npub: npub(l.peer), direction: 'in', state: l.state, streams: [] });
    return out;
  }
  const viewOf = async (uuid) => view((await db.relayStreams()).find((r) => r.uuid === uuid));

  function checkStream(pubkey, stream) {
    const p = String(pubkey ?? '').trim().toLowerCase();
    if (!HEX64.test(p)) throw new Error('The provider is a Nostr pubkey: 64 hex characters.');
    const s = String(stream ?? '');
    if (!s) throw new Error('Name the stream.');
    return [p, s];
  }

  /** One of our `_pred` streams (an active subscription's), by its name. */
  async function ownPred(stream) {
    const sub = (await predicted()).find((r) => r.stream_name + PRED === String(stream ?? ''));
    if (!sub) throw new Error(`${stream} is not a stream this app publishes (one of its <stream>${PRED}).`);
    return sub;
  }

  return {
    /** Central's max_streams once (start.py:236-246), the relay settings, then a reconcile and the hourly timer. */
    async start({ sendOnly: only = false } = {}) {
      ended = false;
      sendOnly = only;
      await watch.load(); // the watched streams are followed from the first REQ
      const last = await db.get('nostr_watch_scan');
      if (last && last.at <= now()) { // one stamped ahead of this clock would hold the next scan off until then
        watchedAt = last.at;
        reached = new Set(last.reached);
        watchInfo = { found: last.found, left: last.left, error: null };
      }
      Object.assign(ownInfo, counted(await ownStreams())); // our other streams so far
      await market.load(); // and the streams we buy
      const cfg = await Promise.resolve().then(() => central().relayConfig()).catch(() => null);
      maxStreams = Number(cfg?.max_streams) > 0 ? Number(cfg.max_streams) : MAX_STREAMS;
      centralUrls = (await db.get('nostr_central_relays')) ?? []; // used when central is down now
      userRelays = (await db.get('nostr_relays')) ?? defaults.relays;
      centralWrite = (await db.get('nostr_central_write')) ?? defaults.centralWrite;
      await reconcile();
      // hourly, unless the catch-up pass ran it within the hour (a minute's slack for the timer)
      if (timer === null && !sendOnly) {
        timer = si(() => void (now() - lastReconcile >= RECONCILE_S - 60 ? reconcile() : Promise.resolve())
          .catch((err) => console.error('[satori] reconcile', err)), RECONCILE_S * 1000);
      }
    },
    stop() {
      ci(timer);
      timer = null;
      ended = true;
      ct(iceTimer);
      iceTimer = null;
      for (const e of relays.values()) e.relay?.close();
      direct?.stop();
      relays = new Map();
    },
    reconcile,
    nextOpen,
    /**
     * The catch-up pass (the device slept, so timers fired late or not at all): each relay whose reconnect is due
     * connects now, and the hourly pass runs once an hour has gone by since the last. → a promise when it did
     * something, else null (also before start()).
     */
    catchUp() {
      if (timer === null) return null;
      let connected = false;
      for (const e of relays.values()) {
        if (e.relay?.state === 'closed' && e.relay.retryAt != null && Date.now() >= e.relay.retryAt) {
          e.relay.connect();
          connected = true;
        }
      }
      if (!reconciling && now() - lastReconcile >= RECONCILE_S) return reconcile();
      return connected ? Promise.resolve() : null;
    },
    idle,

    async status() {
      return {
        pubkey: key.pubkey, npub: npub(key.pubkey), maxStreams, centralWrite, userRelays: [...userRelays],
        relays: [...relays.values()].filter((e) => !e.peer).map((e) => ({
          url: e.url, from: [...e.from], write: writes(e), state: e.blocked ? 'blocked' : e.relay.state,
          error: e.blocked ? e.why : e.relay.error,
          downSince: e.blocked ? null : e.relay.downSince ?? null, // ms: Home's reconnect grace (docs/design/health.md)
          for: e.for, // the ws:// relay this wss stand-in is reached for, or null
          refused: e.blocked ? [] : e.relay.refused ?? [], // the subscriptions it closed ([{ id, message }]: a follow chunk it would not take)
          notice: e.blocked ? null : e.relay.notice ?? null, // its last NOTICE
        })),
        subscriptions: (await db.relayStreams({ active: true })).map(view),
        links: await linksView(),
        own: { ...ownInfo }, // our other streams (publishOwn): the last run's count and time, how many there are, the contract's among them
        // the track record: the watched prediction streams and sources, the last scan's finds (left: past the cap), when it worked
        watching: { ...watch.count(), found: watchInfo.found, left: watchInfo.left, at: Number.isFinite(watchedAt) ? Math.floor(watchedAt) : null,
          error: watchInfo.error },
        market: market.status(), // what we sell and buy (docs/design/market.md)
      };
    },

    /**
     * The relays' catalog: only announcements whose signature checks, newest per (provider, stream), no tombstones;
     * `pred` and `subscribed` marked, and `relays`: the ones that sent it. With a `query` (words, all of them in the
     * name, stream, description or tags) or a `limit` (at most so many, newest first) only what is asked is checked, so
     * it is quick; with neither, every announcement is (seconds per thousand) and the watched set is kept from it.
     */
    discover: ({ query, limit } = {}) => {
      if (query != null && typeof query !== 'string') throw new Error('discover: query is a string.');
      if (limit != null && !(Number.isSafeInteger(limit) && limit > 0)) throw new Error('discover: limit is a positive integer.');
      if (query || limit) return browse({ query, limit }).then((r) => r.list);
      return progress.run('discover', async (step) => {
        const scanned = await scan(step);
        const signed = await genuine(scanned.events, (done, total) => step('verify', done, total));
        const all = { list: catalog(signed), gone: tombstoned(signed), from: scanned.from, reached: scanned.reached, cut: scanned.cut,
          at: scanned.began };
        background(applyWatch(all)); // the watched set, from the same catalog (it notes who takes direct links)
        return marked(all.list, all.from, await activeUuids());
      });
    },
    /**
     * The page's catalog: discover({ query, limit }) with a `filter` (a test of an entry), `reuse` (the last read of the
     * relays, if recent), and the counts before any check: { list, announced, hidden, matching }. The watched set is not
     * kept from it (it checks little; the scan for prediction streams does that).
     */
    browse,

    /** The track record: every watched prediction stream's record, best first (docs/design/track-record.md#api-windowsatori-llmstxt). */
    records: () => watch.list(),
    /** One watched prediction stream's record with its last 28 scored pairs, or null. */
    record: (pubkey, stream) => watch.one(pubkey, stream),
    /** The scan for prediction streams, now (also at the first relay open and hourly at most every 6 h). */
    scanWatch,

    /**
     * Follow a stream (and predict it, with `predict`): the announcement is looked up and verified, the 34602 published,
     * and the stream followed: its data kept. Predicted, its `_pred` 34600 is published too, and each new observation
     * forecast and published (docs/design/nostr.md#follow-and-predict).
     */
    subscribe: (pubkey, stream, { predict = false } = {}) => progress.run('subscribe', async (step) => {
      const [p, s] = checkStream(pubkey, stream);
      if (s.endsWith(PRED)) throw new Error('That is a prediction stream (…_pred); subscribe to its source.');
      const uuid = relayUuid(p, s);
      if ((await db.relayStream(uuid))?.active) return viewOf(uuid);
      if ((await db.countActiveRelay()) >= maxStreams) {
        throw new Error(`The limit of ${maxStreams} streams is reached (central's max_streams). Unsubscribe from one first.`);
      }
      const clash = predict && (await predicted()).find((r) => r.stream_name === s);
      if (clash) {
        throw new Error(`You already predict ${s} from ${clash.provider_pubkey.slice(0, 8)}…: there is one ${s}${PRED} per name `
          + '(Lite keeps its publications unique by name). Unsubscribe from that one first.');
      }
      const filter = [{ kinds: [KIND.ANNOUNCE], authors: [p], '#d': [s] }];
      step('find');
      const events = (await Promise.all((await readable()).map((e) => e.relay.fetch(filter).catch(() => [])))).flat();
      // Only what the asked provider signed, with the asked name: a relay may send anything.
      const mine = events.filter((e) => e?.kind === KIND.ANNOUNCE && e.pubkey === p
        && Array.isArray(e.tags) && e.tags.some((x) => Array.isArray(x) && x[0] === 'd' && x[1] === s) && verifyEvent(e));
      const [found] = catalog(mine);
      if (!found) throw new Error(`${s} is not announced by ${p.slice(0, 8)}… on the connected relays.`);
      noteDirect(mine);
      if (found.price_per_obs > 0 || found.encrypted || found.approval_required) {
        throw new Error('Paid, encrypted and approval-gated streams come later; this one is not free and open.');
      }
      const at = t();
      const sub = await db.subscribeRelay({ uuid, stream_name: s, provider_pubkey: p, name: found.name,
        cadence_seconds: found.cadence_seconds, now: at, predict });
      await refollow();
      await db.checkpoint();
      background(publish(sign(subscriptionEvent({ stream: s, provider: p, subscriber: key.pubkey, now: at }))));
      if (predict) background(publish(await announcementOf(sub, at)));
      onChange();
      return viewOf(uuid);
    }),

    /** Sell one of our `_pred` streams at `price` SATORI per observation (as typed), announced at once with its listing. → status() */
    async sell(stream, price) {
      const sub = await ownPred(stream);
      await market.sell(sub.stream_name + PRED, priceOf(price));
      background(publish(await announcementOf(sub, t())));
      return this.status();
    },
    /** Free again: announced without a price, published in the clear. → status() */
    async unsell(stream) {
      const sub = await ownPred(stream);
      await market.unsell(sub.stream_name + PRED);
      background(publish(await announcementOf(sub, t())));
      return this.status();
    },
    /**
     * Buy a stream sold on the Satori contract: its announcement looked up and verified, the wallet (unlocked) opens a
     * channel with `deposit` SATORI (100 observations by default), the 34602 names it; followed, and watched. → its view
     */
    async buy(pubkey, stream, deposit) {
      const [p, s] = checkStream(pubkey, stream);
      if (p === key.pubkey) throw new Error('That is your own stream.');
      const wei = deposit == null || deposit === '' ? undefined : amountOf(deposit, 'The deposit');
      const filter = [{ kinds: [KIND.ANNOUNCE], authors: [p], '#d': [s] }];
      const events = (await Promise.all((await readable()).map((e) => e.relay.fetch(filter).catch(() => [])))).flat();
      const [found] = catalog(events.filter((e) => e?.kind === KIND.ANNOUNCE && e.pubkey === p && verifyEvent(e)
        && e.tags.some((x) => Array.isArray(x) && x[0] === 'd' && x[1] === s)));
      if (!found) throw new Error(`${s} is not announced by ${p.slice(0, 8)}… on the connected relays.`);
      if (!listingOf(found)) throw new Error(`${s} is not for sale on the Satori contract.`);
      if (!watchable(found)) throw new Error(`${s} is not a prediction stream naming its source: this app buys only those (it keeps them in the track record).`);
      const v = await market.buy(found, wei);
      await refollow();
      if (!watch.has(relayUuid(p, s))) await scanWatch().catch(log); // watched as ours are, before its first delivery, so it lands
      onChange();
      return v;
    },
    /** Stop buying (window.satori.stop): the alias asks to close the channel, the unsubscribe is sent; after its grace period what is left can be taken back. → its view */
    async stopBuying(pubkey, stream) {
      const [p, s] = checkStream(pubkey, stream);
      const v = await market.stop(p, s);
      await refollow();
      onChange();
      return v;
    },

    /** What is left in a stopped bought channel (`amount` SATORI as typed, all by default) to `to` (the wallet by default). → its view */
    async takeBack(channel, amount, to) {
      const wei = amount == null || amount === '' ? undefined : amountOf(amount, 'The amount');
      const v = await market.takeBack(String(channel ?? '').trim().toLowerCase(), wei, to == null || to === '' ? undefined : String(to).trim());
      onChange();
      return v;
    },
    /** A bought or sold channel's grace period, in days (whole or decimal, as typed). → { applied, grace } (seconds) */
    async setGrace(channel, days) {
      const d = Number(String(days ?? '').trim());
      if (!Number.isFinite(d) || d < 0) throw new Error('The grace period is a number of days.');
      const r = await market.setGrace(String(channel ?? '').trim().toLowerCase(), Math.round(d * 86_400));
      onChange();
      return r;
    },
    /** Where a buyer's channel of ours pays our settlements. → the buyer's entry */
    async setPayout(channel, address) {
      const r = await market.setPayout(String(channel ?? '').trim().toLowerCase(), String(address ?? '').trim());
      onChange();
      return r;
    },

    /**
     * Predict a followed stream, or stop: on, its `<stream>_pred` is announced and each new observation forecast and
     * published; off, the `_pred` is tombstoned (as Unsubscribe does) and the stream stays followed. → its view
     */
    async setPredict(pubkey, stream, on) {
      const [p, s] = checkStream(pubkey, stream);
      const uuid = relayUuid(p, s);
      const sub = await db.relayStream(uuid);
      if (!sub?.active) throw new Error(`Follow ${s} from ${p.slice(0, 8)}… first.`);
      if (!!on === (sub.predict !== false)) return viewOf(uuid);
      const at = t();
      if (on) {
        const clash = (await predicted()).find((r) => r.stream_name === s && r.uuid !== uuid);
        if (clash) {
          throw new Error(`You already predict ${s} from ${clash.provider_pubkey.slice(0, 8)}…: there is one ${s}${PRED} per name. `
            + 'Stop predicting that one first.');
        }
        await db.setRelayPredict(uuid, true);
        await db.checkpoint();
        background(publish(await announcementOf({ ...sub, predict: true }, at)));
        // its latest observation: predicted at once, not at the next one
        if (sub.obs_seq != null) {
          await forecastAndPublish(uuid, { ...sub, predict: true }, { seq: sub.obs_seq, value: sub.obs_value, raw: parseRaw(sub.obs_raw) });
        }
      } else {
        await db.setRelayPredict(uuid, false);
        await watch.drop([[key.pubkey, s + PRED]]); // our `_pred` leaves the track record with its tombstone
        await db.checkpoint();
        await sendKept([await stamped(tombstoneEvent(s + PRED, key.pubkey, at))]);
      }
      onChange();
      return viewOf(uuid);
    },

    /**
     * Our other streams, to the relays (every stream this app produces is published unless private;
     * docs/design/nostr.md#our-other-streams): each `{ stream, name, description, value, at, cadence, source, tags }`
     * announced (34600) and observed (34601, its own seq) where we write. `source`: what it predicts (its
     * source_stream_name). A name one of our predicted relay streams has is that stream's: skipped. One run at a time.
     * → how many were published
     */
    publishOwn: (list) => ownLine(async () => {
      if (!list?.length || !writable().length) return 0;
      const taken = new Set((await predicted()).map((r) => r.stream_name + PRED));
      const own = await ownStreams();
      const at = t();
      const events = [];
      for (const x of list) {
        if (taken.has(x.stream)) continue;
        const o = (own[x.stream] ??= { seq: 0, created: at });
        o.seq += 1;
        const meta = { stream_name: x.stream, nostr_pubkey: key.pubkey, name: x.name, description: x.description ?? '',
          created_at: o.created, cadence_seconds: x.cadence ?? null, tags: x.tags ?? [],
          metadata: { source_stream_name: x.source ?? null, alias_pubkey: aliasPubkey } };
        events.push(await stamped(announceEvent(meta, at)),
          sign(observationEvent({ stream: x.stream, value: String(x.value), seq: o.seq, timestamp: Math.floor(x.at ?? at) })));
      }
      await db.set('nostr_own', own);
      await db.checkpoint(); // kept before anything is sent: a reload never sends a seq again
      for (const ev of events) background(publish(ev));
      const n = events.length / 2;
      ownInfo = { published: n, at, ...counted(own) };
      onChange();
      return n;
    }),

    /** Unsubscribe (routes.py:2673-2688): the 34602 unsubscribe, the `_pred` tombstone, unfollow. → status() */
    async unsubscribe(pubkey, stream) {
      const [p, s] = checkStream(pubkey, stream);
      const uuid = relayUuid(p, s);
      if (!(await db.relayStream(uuid))?.active) throw new Error(`Not subscribed to ${s} from ${p.slice(0, 8)}….`);
      const at = t();
      await db.unsubscribeRelay(uuid);
      await watch.drop([[key.pubkey, s + PRED]]); // our `_pred` leaves the track record with its tombstone
      await refollow();
      await db.checkpoint();
      await sendKept([sign(subscriptionEvent({ stream: s, provider: p, subscriber: key.pubkey, now: at, unsubscribe: true })),
        await stamped(tombstoneEvent(s + PRED, key.pubkey, at))]);
      onChange();
      return this.status();
    },

    /** Settings: the user's relays (ws:// or wss://) and whether central's relays are written to. */
    async setRelays({ relays: list, centralWrite: cw } = {}) {
      if (list !== undefined) {
        const urls = [...new Set(list.map((u) => String(u).trim()).filter(Boolean))];
        const bad = urls.find((u) => !isRelayUrl(u));
        if (bad) throw new Error(`A relay is a ws:// or wss:// address: ${bad}`);
        userRelays = urls;
        await db.set('nostr_relays', urls);
      }
      if (cw !== undefined) {
        centralWrite = !!cw;
        await db.set('nostr_central_write', centralWrite);
      }
      await db.checkpoint();
      await connectNew(applyRelays());
      background(announce()); // a relay we now write to gets our announcements
      onChange();
      return this.status();
    },
  };
}
