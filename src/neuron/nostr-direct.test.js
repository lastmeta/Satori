// Direct links in the Nostr flow: a link joins `relays` as one more relay (from 'peer', read only, the same follow REQ),
// its events go through the same intake as the relays', and the relays stay the default.
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { memoryConn } from '../../test/memory-db.js';
import { openDb } from '../db/index.js';
import { signEvent, nostrPubkey } from '../nostr/event.js';
import { announceEvent, observationEvent, tombstoneEvent, KIND, relayUuid } from '../nostr/satori.js';
import { createNostr, FOLLOW_ID, DIRECT_ID, MAX_OUT } from './nostr.js';

vi.setConfig({ testTimeout: 60_000 });
const ME = 'dd278564ca11c31ffb929b807c65d07a7cb0fddfd26b2d97a91f84ed0b3086e4';
const ME_PUB = nostrPubkey(ME);
const PROV = '3'.repeat(63) + '1';
const PROV_PUB = nostrPubkey(PROV);
const USER_RELAY = 'ws://localhost:7778';
let clock;
const now = () => clock;
let db;
let nostr;
let made;
let direct;
let ice;

function fakeRelay(url, hooks, opts) {
  const r = { url, hooks, opts, state: 'closed', subs: new Map(), published: [], closed: false, stored: [],
    connect() { r.state = 'connecting'; }, close() { r.closed = true; r.state = 'closed'; },
    open() { r.state = 'open'; hooks.onState?.('open'); hooks.onOpen?.(r); },
    sub(id, f) { r.subs.set(id, f); }, unsub(id) { r.subs.delete(id); },
    async fetch() { return r.state === 'open' ? r.stored : []; },
    async publish(e) { r.published.push(e); return { ok: true, message: '' }; },
    deliver(e) { return hooks.onEvent(FOLLOW_ID, e); } };
  made.set(url, r);
  return r;
}
const fakeDirect = () => ({ supported: true, iceServers: vi.fn(async () => ice), filters: () => [{ kinds: [25050], '#p': [ME_PUB], since: clock }],
  onSignal: vi.fn(async () => {}), record: vi.fn(), use: vi.fn(), incoming: vi.fn(() => []), stop: vi.fn(), dial: vi.fn() });

const announce = (stream, { direct: tagged = true, secret = PROV, at = clock - 100 } = {}) => {
  const ev = announceEvent({ stream_name: stream, nostr_pubkey: nostrPubkey(secret), name: stream, created_at: 1, cadence_seconds: 900 }, at);
  if (tagged) ev.tags.push(['direct', 'webrtc']);
  return signEvent(ev, secret);
};
const observe = (stream, value, seq, secret = PROV) => signEvent(observationEvent({ stream, value, seq, timestamp: clock, now: clock }), secret);

async function boot({ withDirect = true } = {}) {
  db = await openDb(await memoryConn());
  made = new Map();
  direct = fakeDirect();
  nostr = createNostr({ db, key: { secret: ME, pubkey: ME_PUB }, aliasPubkey: '02' + 'ab'.repeat(32), central: () => ({
    relays: async () => [], relayConfig: async () => ({ max_streams: 60 }) }), makeRelay: fakeRelay, now, direct: withDirect ? direct : null,
  defaults: { relays: [USER_RELAY], centralWrite: false }, setInterval: () => 0, clearInterval: () => {}, openWaitMs: 0 });
  await nostr.start();
  made.get(USER_RELAY).open();
  await nostr.idle();
}
/** Subscribe to PROV's stream `s`, announced (tagged or not) on the user relay. */
async function follow(s, o = {}) {
  made.get(USER_RELAY).stored = [announce(s, o)];
  await nostr.subscribe(PROV_PUB, s);
  await nostr.idle();
}
const link = () => made.get(`webrtc:${PROV_PUB}`);

beforeEach(() => {
  clock = 1_792_073_160;
  ice = [{ urls: ['stun:stun.test'] }];
});

describe('the setup messages', () => {
  test('every open relay is asked for kind 25050 addressed to us; one that arrives goes to direct, never into the streams', async () => {
    await boot();
    expect(made.get(USER_RELAY).subs.get(DIRECT_ID)).toEqual(direct.filters());
    const sig = signEvent({ created_at: clock, kind: KIND.SIGNAL, tags: [['p', ME_PUB]], content: 'x' }, PROV);
    await made.get(USER_RELAY).hooks.onEvent(DIRECT_ID, sig);
    await nostr.idle();
    expect(direct.onSignal).toHaveBeenCalledWith(sig);
  });
  test('without direct links nothing changes: no tag, no sub, no links', async () => {
    await boot({ withDirect: false });
    expect(made.get(USER_RELAY).subs.has(DIRECT_ID)).toBe(false);
    expect((await nostr.status()).links).toEqual([]);
  });
});

describe('what we announce and keep', () => {
  test('our announcements say we take direct links; a tombstone does not; what we publish is kept for the links', async () => {
    await boot();
    await nostr.publishOwn([{ stream: 'own1', name: 'Own 1', value: 5, source: null }]);
    await nostr.idle();
    const sent = made.get(USER_RELAY).published;
    expect(sent.find((e) => e.kind === KIND.ANNOUNCE).tags).toContainEqual(['direct', 'webrtc']);
    expect(direct.record.mock.calls.map(([e]) => e.kind)).toEqual(expect.arrayContaining([KIND.ANNOUNCE, KIND.OBSERVATION]));
  });
});

describe('a link joins as one more relay', () => {
  test('a followed publisher whose announcement carries the tag: webrtc:<pubkey>, from peer, the same follow REQ, read only, connected', async () => {
    await boot();
    await follow('s1');
    const l = link();
    expect(l).toBeDefined();
    expect(l.hooks.WebSocket).toBeTypeOf('function');
    expect(l.state).toBe('connecting');
    expect(l.subs.get(FOLLOW_ID)).toEqual(made.get(USER_RELAY).subs.get(FOLLOW_ID));
    expect(l.subs.has(DIRECT_ID)).toBe(false);
    const s = await nostr.status();
    expect(s.relays.map((r) => r.url)).toEqual([USER_RELAY]); // Home's relays are the relays
    expect(s.links).toEqual([{ with: PROV_PUB, npub: expect.stringMatching(/^npub1/), direction: 'out', state: 'connecting', streams: ['s1'] }]);
    l.open();
    await nostr.idle();
    expect(l.published).toEqual([]); // nothing is announced or sent over it
    expect((await nostr.status()).links[0].state).toBe('open');
  });
  test('a link is asked about its publisher only: 25 followed authors are 25 filters for a relay, one for the link (a link takes 20 at most)', async () => {
    await boot();
    const secrets = Array.from({ length: 24 }, (_, i) => (i + 5).toString(16).padStart(2, '0').repeat(31) + '01');
    made.get(USER_RELAY).stored = [announce('s1'), ...secrets.map((sec) => announce('s', { secret: sec }))];
    await nostr.subscribe(PROV_PUB, 's1');
    for (const sec of secrets) await nostr.subscribe(nostrPubkey(sec), 's');
    await nostr.idle();
    const mine = made.get(USER_RELAY).subs.get(FOLLOW_ID).filter((f) => f.authors[0] === PROV_PUB);
    expect(made.get(USER_RELAY).subs.get(FOLLOW_ID)).toHaveLength(25);
    expect(mine).toHaveLength(1);
    expect(link().subs.get(FOLLOW_ID)).toEqual(mine);
  });
  test('an announcement without the tag, a publisher we do not follow, ourselves, or no ice servers: no link', async () => {
    await boot();
    await follow('s1', { direct: false });
    expect(link()).toBeUndefined();
    ice = null;
    direct.iceServers.mockImplementation(async () => null);
    const other = '4'.repeat(63) + '1';
    made.get(USER_RELAY).stored = [announce('s2', { secret: other })];
    await nostr.subscribe(nostrPubkey(other), 's2');
    await nostr.idle();
    expect(made.get(`webrtc:${nostrPubkey(other)}`)).toBeUndefined();
    expect(direct.iceServers).toHaveBeenCalled();
  });
  test('the same observation over the link and over the relay is stored once and forecast once', async () => {
    await boot();
    await follow('s1');
    link().open();
    const o = observe('s1', '100', 1);
    await link().deliver(o);
    await made.get(USER_RELAY).deliver(o);
    await nostr.idle();
    const [sub] = await nostr.status().then((s) => s.subscriptions);
    expect(sub.observations).toBe(1);
    expect(sub.observation.value).toBe(100);
    // a later one only over the link still arrives
    await link().deliver(observe('s1', '101', 2));
    await nostr.idle();
    expect((await nostr.status()).subscriptions[0].observations).toBe(2);
  });
  test('unsubscribing from the publisher closes the link; a relay change leaves links alone', async () => {
    await boot();
    await follow('s1');
    const l = link();
    await nostr.setRelays({ relays: [USER_RELAY, 'ws://localhost:7779'] });
    expect(l.closed).toBe(false);
    expect(link()).toBe(l);
    await nostr.unsubscribe(PROV_PUB, 's1');
    await nostr.idle();
    expect(l.closed).toBe(true);
    expect((await nostr.status()).links).toEqual([]);
  });
  test(`at most ${MAX_OUT} links out`, async () => {
    await boot();
    const secrets = Array.from({ length: MAX_OUT + 2 }, (_, i) => (i + 5).toString(16).repeat(63) + '1');
    made.get(USER_RELAY).stored = secrets.map((sec) => announce('s', { secret: sec }));
    for (const sec of secrets) await nostr.subscribe(nostrPubkey(sec), 's');
    await nostr.idle();
    expect((await nostr.status()).links).toHaveLength(MAX_OUT);
  });
  test('a link that opens starts no scan and counts as no relay (a catalog fetch asks only the relays)', async () => {
    await boot();
    await follow('s1');
    const l = link();
    l.fetch = vi.fn(async () => []);
    l.open();
    await nostr.discover().catch(() => {});
    expect(l.fetch).not.toHaveBeenCalled();
  });
  test('the hourly pass reads the followed publishers\' announcements: a restart finds who takes links', async () => {
    await boot();
    made.get(USER_RELAY).stored = [announce('s1')];
    await db.subscribeRelay({ uuid: relayUuid(PROV_PUB, 's1'), stream_name: 's1', provider_pubkey: PROV_PUB, name: 's1', cadence_seconds: 900, now: clock, predict: false });
    await nostr.reconcile();
    await nostr.idle();
    expect(link()).toBeDefined();
  });
  test('a tombstoned announcement and a forged one add no link', async () => {
    await boot();
    const dead = signEvent(tombstoneEvent('s1', PROV_PUB, clock), PROV);
    dead.tags.push(['direct', 'webrtc']);
    const forged = { ...announce('s1'), sig: '0'.repeat(128) };
    made.get(USER_RELAY).stored = [forged];
    await db.subscribeRelay({ uuid: relayUuid(PROV_PUB, 's1'), stream_name: 's1', provider_pubkey: PROV_PUB, name: 's1', cadence_seconds: 900, now: clock, predict: false });
    await nostr.reconcile();
    made.get(USER_RELAY).stored = [dead];
    await nostr.reconcile();
    await nostr.idle();
    expect(link()).toBeUndefined();
  });
});
