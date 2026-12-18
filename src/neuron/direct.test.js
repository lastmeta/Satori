// Direct links (docs/plans/market.md, "Direct links between neurons"): the setup through the relays (kind 25050, NIP-04),
// the ice servers, and the relay half a publisher runs over a link, with fake peer connections (test/fake-rtc.js).
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fakeRTC } from '../../test/fake-rtc.js';
import { signEvent, nostrPubkey, generateNostrSecret } from '../nostr/event.js';
import { nip04Decrypt, nip04Encrypt } from '../nostr/nip04.js';
import { KIND, observationEvent, announceEvent } from '../nostr/satori.js';
import { createDirect } from './direct.js';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const secretA = generateNostrSecret();
const secretB = generateNostrSecret();
const A = nostrPubkey(secretA);
const B = nostrPubkey(secretB);
const ICE = { ice_servers: [{ urls: ['stun:stun.test'] }], ttl: 3600 };
let clock;
let rtc;

/** Two apps over one fake set of relays: what one publishes the other's onSignal gets (when the bus is on). A link that
 * comes up has 4 s for the answer and the open (on a loaded box the first signing and encryption alone took over 300 ms);
 * a test that waits for a dial to time out gives `limitsA: SHORT`. */
const SHORT = { answerMs: 300 };
function pair({ iceB = () => ICE, iceA = () => ICE, limitsA = {}, limitsB = {} } = {}) {
  const bus = { on: true, sent: [] };
  const mk = (secret, pubkey, ice, other, limits = {}) => {
    const d = createDirect({ key: { secret, pubkey }, central: () => ({ ice: vi.fn(async () => ice()) }), RTCPeerConnection: rtc.RTCPeerConnection,
      now: () => clock, gatherMs: 50, answerMs: 4000, openMs: 4000, ...limits, publish: async (ev) => {
        bus.sent.push(ev);
        if (bus.on) setTimeout(() => other().onSignal(ev), 0);
        return 1;
      } });
    return d;
  };
  const a = mk(secretA, A, iceA, () => b, limitsA);
  const b = mk(secretB, B, iceB, () => a, limitsB);
  return { a, b, bus };
}
const own = (secret, stream, seq, at = clock) => signEvent(observationEvent({ stream, value: String(seq), seq, timestamp: at, now: at }), secret);
const lines = (ch) => ch.sent.map((s) => JSON.parse(s));

beforeEach(() => {
  clock = 1_800_000_000;
  rtc = fakeRTC();
});

describe('the ice servers', () => {
  test('fetched once, passed as they are, and again when the last answer is past half its ttl', async () => {
    const ice = vi.fn(async () => ICE);
    const d = createDirect({ key: { secret: secretA, pubkey: A }, central: () => ({ ice }), RTCPeerConnection: rtc.RTCPeerConnection, now: () => clock });
    expect(await d.iceServers()).toEqual(ICE.ice_servers);
    await d.iceServers();
    expect(ice).toHaveBeenCalledTimes(1);
    clock += 1799;
    await d.iceServers();
    expect(ice).toHaveBeenCalledTimes(1);
    clock += 2;
    await d.iceServers();
    expect(ice).toHaveBeenCalledTimes(2);
  });
  test('a call that fails: null while the last answer has run out (no new links), the last answer while it still holds', async () => {
    let fail = false;
    const ice = vi.fn(async () => { if (fail) throw new Error('central down'); return ICE; });
    const d = createDirect({ key: { secret: secretA, pubkey: A }, central: () => ({ ice }), RTCPeerConnection: rtc.RTCPeerConnection, now: () => clock });
    fail = true;
    expect(await d.iceServers()).toBeNull();
    fail = false;
    clock += 60; // the minute after the failure, in which Central is not asked again
    await d.iceServers();
    fail = true;
    clock += 2000; // past half its ttl, within it
    expect(await d.iceServers()).toEqual(ICE.ice_servers);
    clock += 2000; // past it
    expect(await d.iceServers()).toBeNull();
  });
  const central = (ice) => createDirect({ key: { secret: secretA, pubkey: A }, central: () => ({ ice }), RTCPeerConnection: rtc.RTCPeerConnection, now: () => clock });
  test('a central that stays down is asked once a minute, however often the servers are wanted (a link redials every few seconds, eight of them)', async () => {
    const ice = vi.fn(async () => { throw new Error('central down'); });
    const d = central(ice);
    for (let i = 0; i < 30; i++) { // 5 minutes, one want in 10 s
      expect(await d.iceServers()).toBeNull();
      clock += 10;
    }
    expect(ice).toHaveBeenCalledTimes(5); // at 0, 60, 120, 180 and 240 s
  });
  test('the ask a minute after a failed one is made, and the one before it is not', async () => {
    const ice = vi.fn(async () => { throw new Error('central down'); });
    const d = central(ice);
    await d.iceServers();
    clock += 59.9;
    await d.iceServers();
    expect(ice).toHaveBeenCalledTimes(1);
    clock += 0.1; // 60 s after the failure
    await d.iceServers();
    expect(ice).toHaveBeenCalledTimes(2);
  });
  test('the minute runs from the failure, not from when the ask began', async () => {
    const ice = vi.fn(async () => { clock += 30; throw new Error('timed out'); });
    const d = central(ice);
    await d.iceServers();
    clock += 59;
    await d.iceServers();
    expect(ice).toHaveBeenCalledTimes(1);
    clock += 1;
    await d.iceServers();
    expect(ice).toHaveBeenCalledTimes(2);
  });
  test('while it is held off the last answer is served while it holds, and null after', async () => {
    let fail = false;
    const ice = vi.fn(async () => { if (fail) throw new Error('central down'); return ICE; });
    const d = central(ice);
    await d.iceServers();
    fail = true;
    clock += 2000; // past half its ttl: asked, fails
    expect(await d.iceServers()).toEqual(ICE.ice_servers);
    expect(ice).toHaveBeenCalledTimes(2);
    clock += 30; // held off: no ask, the servers still hold
    expect(await d.iceServers()).toEqual(ICE.ice_servers);
    expect(ice).toHaveBeenCalledTimes(2);
    clock += 1600; // the servers have run out (3630 s of 3600), and the minute is long past: asked again
    expect(await d.iceServers()).toBeNull();
    expect(ice).toHaveBeenCalledTimes(3);
    clock += 30; // held off, and nothing to serve
    expect(await d.iceServers()).toBeNull();
    expect(ice).toHaveBeenCalledTimes(3);
  });
  test.each([[null], [{}], [{ ice_servers: [{ urls: 'x' }], ttl: 'soon' }]])('an answer that has no servers holds it off too (%j)', async (reply) => {
    const ice = vi.fn(async () => reply);
    const d = central(ice);
    for (let i = 0; i < 6; i++) {
      await d.iceServers();
      clock += 10;
    }
    expect(ice).toHaveBeenCalledTimes(1);
  });
  test('a failure after good answers is held off from its own time', async () => {
    let fail = true;
    const ice = vi.fn(async () => { if (fail) throw new Error('central down'); return ICE; });
    const d = central(ice);
    await d.iceServers();
    fail = false;
    clock += 60;
    expect(await d.iceServers()).toEqual(ICE.ice_servers);
    expect(ice).toHaveBeenCalledTimes(2);
    clock += 1801; // past half its ttl: asked, and fails
    fail = true;
    expect(await d.iceServers()).toEqual(ICE.ice_servers);
    expect(ice).toHaveBeenCalledTimes(3);
    clock += 59;
    await d.iceServers();
    expect(ice).toHaveBeenCalledTimes(3);
    clock += 1;
    await d.iceServers();
    expect(ice).toHaveBeenCalledTimes(4);
  });
  test('links that want the servers together while the ask is out share it (eight links redial in one 10 s while Central hangs)', async () => {
    let release;
    const ice = vi.fn(() => new Promise((resolve) => { release = () => resolve(ICE); }));
    const d = central(ice);
    const wants = Array.from({ length: 8 }, () => d.iceServers());
    await tick();
    expect(ice).toHaveBeenCalledTimes(1);
    release();
    expect(await Promise.all(wants)).toEqual(Array(8).fill(ICE.ice_servers));
    expect(ice).toHaveBeenCalledTimes(1);
  });
  test('they share a failed ask too', async () => {
    let fail;
    const ice = vi.fn(() => new Promise((resolve, reject) => { fail = () => reject(new Error('timed out')); }));
    const d = central(ice);
    const wants = Array.from({ length: 3 }, () => d.iceServers());
    await tick();
    fail();
    expect(await Promise.all(wants)).toEqual([null, null, null]);
    await d.iceServers();
    expect(ice).toHaveBeenCalledTimes(1); // held off from the failure
  });
  test('a central that throws at once (not logged in: no client yet) is held off and asked again like one that fails later', async () => {
    let calls = 0;
    const d = createDirect({ key: { secret: secretA, pubkey: A }, central: () => { calls++; if (calls < 3) throw new Error('not logged in'); return { ice: async () => ICE }; },
      RTCPeerConnection: rtc.RTCPeerConnection, now: () => clock });
    expect(await d.iceServers()).toBeNull();
    clock += 30;
    expect(await d.iceServers()).toBeNull();
    expect(calls).toBe(1);
    clock += 30;
    expect(await d.iceServers()).toBeNull(); // the second ask: central() throws again
    expect(calls).toBe(2);
    clock += 60;
    expect(await d.iceServers()).toEqual(ICE.ice_servers); // the third: it answers
  });
  test('a browser without WebRTC takes no links', async () => {
    const d = createDirect({ key: { secret: secretA, pubkey: A }, central: () => ({ ice: async () => ICE }), RTCPeerConnection: undefined });
    expect(d.supported).toBe(false);
    await expect(d.dial(B)).rejects.toThrow();
  });
});

describe('setup through the relays', () => {
  test('an offer and an answer: kind 25050, p-tagged to the other side, NIP-04 encrypted, paired by a session id; the link comes up', async () => {
    const { a, b, bus } = pair();
    const ch = await a.dial(B);
    expect(ch.readyState).toBe('open');
    const [offer, answer] = bus.sent;
    expect([offer.kind, offer.pubkey, offer.tags]).toEqual([KIND.SIGNAL, A, [['p', B]]]);
    expect([answer.kind, answer.pubkey, answer.tags]).toEqual([KIND.SIGNAL, B, [['p', A]]]);
    expect(offer.content).not.toContain('sdp');
    const o = JSON.parse(await nip04Decrypt(secretB, A, offer.content));
    const r = JSON.parse(await nip04Decrypt(secretA, B, answer.content));
    expect([o.type, r.type, o.sid === r.sid, typeof o.sid]).toEqual(['offer', 'answer', true, 'string']);
    expect(rtc.made[0].config.iceServers).toEqual(ICE.ice_servers);
    await tick();
    expect(b.incoming().map((l) => [l.peer, l.state])).toEqual([[A, 'open']]);
  });
  test('the whole sdp goes in one event once gathering is complete (no trickle); a gathering that hangs is cut off', async () => {
    rtc.hold = true; // it never completes
    const { a, bus } = pair();
    const t0 = Date.now();
    const p = a.dial(B).catch(() => null);
    await p;
    expect(Date.now() - t0).toBeGreaterThanOrEqual(45); // gatherMs 50: waited, then sent
    expect(bus.sent[0].pubkey).toBe(A); // one offer, whatever the answerer then does
    expect(JSON.parse(await nip04Decrypt(secretB, A, bus.sent[0].content)).sdp).toContain('offer');
  });
  test('no ice servers: no offer is sent', async () => {
    const { a, bus } = pair({ iceA: () => { throw new Error('central down'); } });
    await expect(a.dial(B)).rejects.toThrow(/ice/i);
    expect(bus.sent).toEqual([]);
  });
  test('an answer that never comes: the dial fails and its connection is closed', async () => {
    const { a, bus } = pair({ limitsA: SHORT });
    bus.on = false;
    await expect(a.dial(B)).rejects.toThrow(/answer/i);
    expect(rtc.made[0].closed).toBe(true);
  });
  test('a bad answer is ignored: another sender\'s with the right session, a wrong session, not for us, not signed, stale', async () => {
    const { a, bus } = pair({ limitsA: { answerMs: 1500 } }); // the bad answers all reach it before it times out
    bus.on = false;
    const p = a.dial(B).catch((e) => e);
    await vi.waitFor(() => expect(bus.sent).toHaveLength(1));
    const o = JSON.parse(await nip04Decrypt(secretB, A, bus.sent[0].content));
    const other = generateNostrSecret();
    const answer = async (secret, sid, at = clock, to = A, from = B) => signEvent({ created_at: at, kind: KIND.SIGNAL, tags: [['p', to]],
      content: await nip04Encrypt(secret, to, JSON.stringify({ v: 1, type: 'answer', sid, sdp: `v=0 answer ${rtc.made[0].id}` })) }, secret);
    const good = await answer(secretB, o.sid);
    await a.onSignal(await answer(other, o.sid)); // a stranger knowing the session id
    await a.onSignal(await answer(secretB, 'other-sid'));
    await a.onSignal(await answer(secretB, o.sid, clock - 1000)); // stale
    await a.onSignal({ ...good, sig: '0'.repeat(128) });
    await a.onSignal(await answer(secretB, o.sid, clock, nostrPubkey(other))); // addressed to another
    await a.onSignal({ ...good, content: 'garbage' });
    expect(rtc.made[0].remote).toBeUndefined(); // none was applied
    expect(rtc.made).toHaveLength(1);
    await p; // times out
  });
  test('an offer is bounded per sender, and incoming links at the cap', async () => {
    const { a, bus } = pair({ limitsA: SHORT, limitsB: { offersPer: 2 } });
    for (let i = 0; i < 4; i++) await a.dial(B).catch(() => {});
    await vi.waitFor(() => expect(bus.sent.filter((e) => e.pubkey === B)).toHaveLength(2)); // two answered, the rest dropped
    const small = pair({ limitsB: { maxIn: 1 } });
    await small.a.dial(B);
    const third = generateNostrSecret();
    const offer = signEvent({ created_at: clock, kind: KIND.SIGNAL, tags: [['p', B]], content: await nip04Encrypt(third, B,
      JSON.stringify({ v: 1, type: 'offer', sid: 'zz', sdp: `v=0 offer ${small.a ? rtc.made[0].id : ''}` })) }, third);
    const before = small.bus.sent.length;
    await small.b.onSignal(offer);
    expect(small.bus.sent).toHaveLength(before); // no answer: the cap is one
    expect(small.b.incoming()).toHaveLength(1);
  });
  test('the same sender dialling again replaces its earlier incoming link', async () => {
    const { a, b } = pair();
    await a.dial(B);
    await tick();
    const first = b.incoming().length;
    await a.dial(B);
    await tick();
    expect([first, b.incoming().length]).toEqual([1, 1]);
  });
});

/** A link up from a to b: `ch` is a's end (what it sends, b serves), `got` what b answers. */
const up = async (o) => {
  const p = pair(o);
  const ch = await p.a.dial(B);
  const got = [];
  ch.onmessage = ({ data }) => got.push(JSON.parse(data));
  return { ...p, ch, got };
};

describe('the relay half: a publisher answers over the link as a relay would', () => {
  test('REQ → the matching events kept of its own streams, then EOSE; a later one is pushed live; CLOSE stops it', async () => {
    const { b, ch, got } = await up();
    b.record(own(secretB, 's1', 1));
    b.record(own(secretB, 's2', 1));
    b.record(announceEventSigned());
    ch.send(JSON.stringify(['REQ', 'f', { kinds: [34601], authors: [B], '#d': ['s1'] }]));
    await vi.waitFor(() => expect(got.map((m) => [m[0], m[1], m[2]?.tags?.[0]?.[1]])).toEqual([['EVENT', 'f', 's1'], ['EOSE', 'f', undefined]]));
    b.record(own(secretB, 's1', 2));
    b.record(own(secretB, 's2', 2));
    await tick(5);
    expect(got.filter((m) => m[0] === 'EVENT').map((m) => JSON.parse(m[2].content).seq_num)).toEqual([1, 2]);
    ch.send(JSON.stringify(['CLOSE', 'f']));
    await tick(5);
    b.record(own(secretB, 's1', 3));
    await tick(5);
    expect(got.filter((m) => m[0] === 'EVENT')).toHaveLength(2);
  });
  test('an EVENT from the peer is refused with OK false and a reason; junk is ignored; only its own streams are kept', async () => {
    const { b, ch, got } = await up();
    const e = own(secretA, 's1', 1);
    ch.send(JSON.stringify(['EVENT', e]));
    ch.send('not json');
    ch.send(JSON.stringify(['EVENT']));
    await vi.waitFor(() => expect(got).toEqual([['OK', e.id, false, expect.stringMatching(/^[a-z]+: /)]]));
    b.record(e); // not ours (signed by the other): never served
    b.record({ ...own(secretB, 's1', 1), tags: [['d', 's1'], ['p', A]] }); // addressed to someone: not served
    ch.send(JSON.stringify(['REQ', 'g', {}]));
    await vi.waitFor(() => expect(got.at(-1)).toEqual(['EOSE', 'g']));
    expect(got.filter((m) => m[0] === 'EVENT')).toHaveLength(0);
  });
  test('what a publisher keeps is bounded; a newer announcement replaces the older one of its stream', () => {
    const { b } = pair();
    for (let i = 1; i <= 60; i++) b.record(own(secretB, 's1', i, clock + i));
    expect(b.kept().filter((e) => e.kind === KIND.OBSERVATION)).toHaveLength(50);
    b.record(announceEventSigned(clock));
    b.record(announceEventSigned(clock + 5));
    expect(b.kept().filter((e) => e.kind === KIND.ANNOUNCE)).toHaveLength(1);
  });
  test('a link that closes goes from the list', async () => {
    const { b, ch } = await up();
    await tick();
    ch.close();
    await tick(5);
    expect(b.incoming()).toEqual([]);
  });
});

describe('what a stranger\'s link may cost (an offer is free: any key makes one)', () => {
  const REQ = (...filters) => JSON.stringify(['REQ', 'f', ...filters]);
  /** An offer for b from a key of its own, naming connection `from` (the fake's sdp). */
  const offerFrom = async (secret, from, sid = 'sid') => signEvent({ created_at: clock, kind: KIND.SIGNAL, tags: [['p', B]],
    content: await nip04Encrypt(secret, B, JSON.stringify({ v: 1, type: 'offer', sid, sdp: `v=0 offer ${from}` })) }, secret);

  test('a message over 128 KiB ends the link; one under it is served', async () => {
    const { b, ch, got } = await up();
    ch.send(REQ({ authors: [B], '#d': ['x'.repeat(120 * 1024)] }));
    await vi.waitFor(() => expect(got.at(-1)).toEqual(['EOSE', 'f']));
    expect(b.incoming()).toHaveLength(1);
    ch.send(REQ({ '#d': ['x'.repeat(129 * 1024)] }));
    await vi.waitFor(() => expect(b.incoming()).toEqual([]));
    expect(rtc.made[1].closed).toBe(true); // b's end of the link
  });
  test('a REQ of more than 20 filters is answered CLOSED, and an earlier subscription of that id ends with it', async () => {
    const { b, ch, got } = await up();
    b.record(own(secretB, 's1', 1));
    ch.send(REQ(...Array.from({ length: 20 }, () => ({}))));
    await vi.waitFor(() => expect(got.at(-1)).toEqual(['EOSE', 'f']));
    expect(got.filter((m) => m[0] === 'EVENT')).toHaveLength(1);
    ch.send(REQ(...Array.from({ length: 21 }, () => ({}))));
    await vi.waitFor(() => expect(got.at(-1)).toEqual(['CLOSED', 'f', 'error: too many filters']));
    got.length = 0;
    b.record(own(secretB, 's1', 2)); // was pushed to the subscription f; CLOSED ended it
    await tick(5);
    expect(got).toEqual([]);
    expect(b.incoming()).toHaveLength(1); // the link itself stays
  });
  test('offers that come at once are counted before their links are up: maxIn holds', async () => {
    rtc.gatherDelay = 400; // each answer waits for its gathering: none of the links is in `incoming` while the offers come
    const { b, bus } = pair({ limitsB: { maxIn: 3, gatherMs: 2000 } });
    const from = new rtc.RTCPeerConnection({});
    const offers = await Promise.all(Array.from({ length: 9 }, () => offerFrom(generateNostrSecret(), from.id)));
    await Promise.all(offers.map((o) => b.onSignal(o)));
    await tick(700);
    expect(rtc.made.length - 1).toBe(3); // connections b made
    expect(bus.sent.filter((e) => e.pubkey === B)).toHaveLength(3); // answers
  }, 30_000);
  test('the places of offers that fail are free again, and one sender\'s offers are one place', async () => {
    rtc.gatherDelay = 300;
    const { b, bus } = pair({ limitsB: { maxIn: 2, gatherMs: 2000 } });
    const from = new rtc.RTCPeerConnection({});
    const bad = await Promise.all(Array.from({ length: 4 }, () => offerFrom(generateNostrSecret(), 'nonesuch'))); // setRemoteDescription throws
    await Promise.all(bad.map((o) => b.onSignal(o)));
    await tick(50);
    expect(bus.sent).toEqual([]);
    const x = generateNostrSecret();
    const mine = [await offerFrom(x, from.id, 's1'), await offerFrom(x, from.id, 's2'), await offerFrom(x, from.id, 's3')]; // x offers three times at once
    const other = await offerFrom(generateNostrSecret(), from.id);
    await Promise.all([...mine, other].map((o) => b.onSignal(o)));
    await tick(600);
    const answered = new Set();
    for (const e of bus.sent.filter((e) => e.pubkey === B)) answered.add(e.tags[0][1]);
    expect(answered).toEqual(new Set([nostrPubkey(x), other.pubkey])); // the second place went to the other key
  }, 30_000);
  test('a link that does not read is ended once over 1 MiB is queued for it; a little queued is served', async () => {
    const { b, ch, got } = await up();
    const theirs = rtc.made[1].channel; // b's end
    theirs.bufferedAmount = 1000;
    ch.send(REQ({}));
    await vi.waitFor(() => expect(got.at(-1)).toEqual(['EOSE', 'f']));
    theirs.bufferedAmount = 4 * 1024 * 1024;
    got.length = 0;
    b.record(own(secretB, 's1', 1)); // pushed live to f: a send to a link that does not read
    expect(b.incoming()).toEqual([]);
    expect(rtc.made[1].closed).toBe(true);
    expect(got).toEqual([]); // nothing more was queued for it
  });
  test('a REQ answered to a link that does not read ends it, whatever it asked', async () => {
    const { b, ch, got } = await up();
    b.record(own(secretB, 's1', 1));
    rtc.made[1].channel.bufferedAmount = 4 * 1024 * 1024;
    ch.send(REQ({}));
    await vi.waitFor(() => expect(b.incoming()).toEqual([]));
    expect(got).toEqual([]);
  });
  test('a second data channel on a link is closed, the first goes on; one of another label too', async () => {
    const { b, ch, got } = await up();
    const again = { label: 'nostr', close: vi.fn() };
    const other = { label: 'other', close: vi.fn() };
    rtc.made[1].ondatachannel({ channel: again });
    rtc.made[1].ondatachannel({ channel: other });
    expect([again.close.mock.calls.length, other.close.mock.calls.length]).toEqual([1, 1]);
    ch.send(REQ({}));
    await vi.waitFor(() => expect(got.at(-1)).toEqual(['EOSE', 'f']));
    expect(b.incoming().map((l) => l.state)).toEqual(['open']);
  });
});

function announceEventSigned(at = clock) {
  return signEvent(announceEvent({ stream_name: 's1', nostr_pubkey: B, name: 'S1', created_at: 1, cadence_seconds: 60 }, at), secretB);
}

test('filters(): kind 25050 addressed to us, since now', () => {
  const d = createDirect({ key: { secret: secretA, pubkey: A }, central: () => ({}), RTCPeerConnection: rtc.RTCPeerConnection, now: () => clock });
  expect(d.filters()).toEqual([{ kinds: [25050], '#p': [A], since: clock }]);
});
