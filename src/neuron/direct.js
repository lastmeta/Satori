// Direct links between apps (docs/plans/market.md, "Direct links between neurons"): browser to browser over a WebRTC
// data channel, speaking the NIP-01 the app speaks to relays. The relays stay the default and carry the setup.
//   const d = createDirect({ key, central, publish, now, onChange })       (src/main.js; createNostr binds `publish`)
//   d.supported                    the browser has RTCPeerConnection
//   await d.iceServers()           central's STUN and TURN servers (GET /peer/ice), or null: no new link this pass
//   await d.dial(pubkey)           an offer through the relays → the open data channel "nostr" (peerSocket makes it a relay)
//   d.filters()                    the REQ filter that brings the setup messages: kind 25050 with #p = us, since now
//   await d.onSignal(event)        a setup message from a relay: a verified offer is answered, an answer joins its dial
//   d.record(event)                an event of ours published: kept (bounded) and pushed live to the links that asked for it
//   d.incoming() / d.kept()        the links others made to us; what we keep to serve
// Setup: kind 25050 (ephemeral), content NIP-04 encrypted to the other side's pubkey: { v: 1, type: 'offer' | 'answer',
// sid, sdp }, tagged ["p", recipient]; the session id pairs them. Vanilla ICE: the whole sdp goes once gathering is
// complete (gatherMs at most), no trickle. The relay half answers REQ and CLOSE as a relay would from what the app
// published of its own streams, and refuses an EVENT: a link carries the publisher's own streams (this slice).
// What a stranger's link may cost: a message of up to MAX_MESSAGE characters (past it the link is ended), a REQ of up to MAX_FILTERS
// filters (past it, CLOSED 'error: too many filters'), `subsPerLink` subscriptions, no more than MAX_BUFFERED bytes queued for it
// (past it the link is ended), one data channel, and a link past maxIn is refused where its offer comes, counting the offers still
// being answered; a filter's lists are sets while it is applied (src/nostr/filter.js).
import { verifyEvent, SeenSet, signEvent } from '../nostr/event.js';
import { nip04Decrypt, nip04Encrypt } from '../nostr/nip04.js';
import { KIND } from '../nostr/satori.js';
import { select } from '../nostr/filter.js';

export const CHANNEL = 'nostr';
const SERVED = [KIND.ANNOUNCE, KIND.OBSERVATION];
const HEX64 = /^[0-9a-f]{64}$/;
// What a stranger's link may cost (an offer is free: any key makes one); Lite's direct.py has the same three, from the same reasons.
export const MAX_MESSAGE = 128 * 1024; // characters a link may send in one message: strfry takes 128 KB. A link that sends more is ended.
export const MAX_FILTERS = 20; // a REQ's filters: the follower asks a link for its one publisher's (nostr.js follow); past it, CLOSED
export const ICE_HOLDOFF_S = 60; // after an ask of Central for ice servers fails, none is made for this long (Lite's too)
export const MAX_BUFFERED = 1024 * 1024; // bytes a link may have queued, unread by a peer that does not read: past it the link is ended

export function createDirect({ key, central, publish = null, RTCPeerConnection = globalThis.RTCPeerConnection, now = () => Date.now() / 1000,
  onChange = () => {}, gatherMs = 5000, answerMs = 20_000, openMs = 15_000, maxIn = 16, offersPer = 6, offerWindowS = 600, skewS = 120,
  keepMax = 1000, keepPerStream = 50, subsPerLink = 20 }) {
  let send = publish;
  let ice = null; // { servers, at, ttl }
  let iceFailedAt = null; // when the last ask of Central failed (its answer had no servers, or it threw): the next is ICE_HOLDOFF_S after
  let asking = null; // the ask that is out, shared by every link that wants the servers meanwhile
  const started = Math.floor(now());
  const seen = new SeenSet(1000);
  const pending = new Map(); // sid → { peer, resolve }
  const offers = new Map(); // sender → [when each offer arrived]
  const incoming = new Map(); // sender → { peer, pc, channel, subs: Map, since }
  const answering = new Map(); // sender → how many of its offers are being answered: each holds a place of maxIn before its link is in `incoming`
  const kept = new Map(); // event id → event: what we published of our own streams, oldest first

  const t = () => Math.floor(now());
  const fresh = (e) => Math.abs(t() - e.created_at) <= skewS;

  /** One ask of Central. A usable answer is kept; anything else (a throw, no servers, no ttl) ends the ask as a failure, and the
   * minute of the hold-off runs from there. It never rejects. (`asking` is cleared by the caller, after it holds the promise: a
   * central() that throws at once would end this function before the caller had assigned it.) */
  async function ask() {
    try {
      const r = await central().ice();
      const servers = Array.isArray(r?.ice_servers) ? r.ice_servers : null;
      const ttl = Number(r?.ttl);
      if (servers && Number.isFinite(ttl) && ttl > 0) { ice = { servers, at: now(), ttl }; return; }
    } catch (err) {
      console.info('[satori] direct links wait for the ice servers:', err?.message ?? err);
    }
    iceFailedAt = now();
  }

  /** Central's servers while the last answer is within half its ttl; fetched again after, but not within ICE_HOLDOFF_S of an ask
   * that failed (a link redials every few seconds, eight of them, and Central's call waits up to 15 s: a Central that is down is
   * asked about once a minute); the old ones while they still hold. The links that want them together share one ask. */
  async function iceServers() {
    if (ice && now() - ice.at < ice.ttl / 2) return ice.servers;
    if (iceFailedAt === null || now() - iceFailedAt >= ICE_HOLDOFF_S) { asking ??= ask().finally(() => { asking = null; }); await asking; }
    return ice && now() - ice.at < ice.ttl ? ice.servers : null;
  }

  /** Resolves when ICE gathering is complete, or after `gatherMs`: the whole sdp goes in one event. */
  const gathered = (pc) => new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    const done = () => { clearTimeout(timer); pc.removeEventListener?.('icegatheringstatechange', check); resolve(); };
    const check = () => pc.iceGatheringState === 'complete' && done();
    const timer = setTimeout(done, gatherMs);
    pc.addEventListener('icegatheringstatechange', check);
  });

  const within = (p, ms, what) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(what)), ms);
    p.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });

  async function signal(peer, message) {
    const ev = signEvent({ created_at: t(), kind: KIND.SIGNAL, tags: [['p', peer]],
      content: await nip04Encrypt(key.secret, peer, JSON.stringify({ v: 1, ...message })) }, key.secret);
    if (!send || !(await send(ev))) throw new Error('No relay took the setup message.');
  }

  /** An offer through the relays → the open data channel (a dial that fails closes its connection and throws). */
  async function dial(peer) {
    if (!RTCPeerConnection) throw new Error('This browser has no WebRTC.');
    if (!HEX64.test(String(peer))) throw new Error('A link is made to a Nostr pubkey.');
    const servers = await iceServers();
    if (!servers) throw new Error('No ice servers yet: direct links wait.');
    const pc = new RTCPeerConnection({ iceServers: servers });
    const sid = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
    try {
      const channel = pc.createDataChannel(CHANNEL);
      const opened = new Promise((resolve, reject) => {
        channel.onopen = () => resolve(channel);
        pc.addEventListener('connectionstatechange', () => pc.connectionState === 'failed' && reject(new Error('The link failed.')));
      });
      opened.catch(() => {});
      await pc.setLocalDescription(await pc.createOffer());
      await gathered(pc);
      const answer = new Promise((resolve) => pending.set(sid, { peer, resolve }));
      await signal(peer, { type: 'offer', sid, sdp: pc.localDescription.sdp });
      const a = await within(answer, answerMs, 'No answer came through the relays.');
      await pc.setRemoteDescription({ type: 'answer', sdp: a.sdp });
      await within(opened, openMs, 'The link did not open.');
      channel.addEventListener?.('close', () => pc.close());
      return channel;
    } catch (err) {
      try { pc.close(); } catch { /* closed */ }
      throw err;
    } finally {
      pending.delete(sid);
    }
  }

  const plain = async (e) => {
    const m = JSON.parse(await nip04Decrypt(key.secret, e.pubkey, e.content));
    if (!m || m.v !== 1 || (m.type !== 'offer' && m.type !== 'answer') || typeof m.sid !== 'string' || !m.sid || m.sid.length > 64
      || typeof m.sdp !== 'string' || !m.sdp || m.sdp.length > 50_000) throw new Error('not a setup message');
    return m;
  };

  /** A setup message from a relay: anything malformed, not for us, stale, repeated or failing verification is dropped. */
  async function onSignal(e) {
    try {
      if (e?.kind !== KIND.SIGNAL || !RTCPeerConnection || e.pubkey === key.pubkey || !fresh(e) || seen.has(e.id)
        || !Array.isArray(e.tags) || !e.tags.some((x) => x[0] === 'p' && x[1] === key.pubkey) || !verifyEvent(e)) return;
      seen.add(e.id);
      const m = await plain(e);
      if (m.type === 'answer') {
        const p = pending.get(m.sid);
        if (p && p.peer === e.pubkey) {
          pending.delete(m.sid);
          p.resolve(m);
        }
      } else await onOffer(e.pubkey, m);
    } catch { /* not for us, or not a message: ignored */ }
  }

  async function onOffer(peer, m) {
    const times = (offers.get(peer) ?? []).filter((x) => now() - x < offerWindowS);
    if (times.length >= offersPer) return;
    offers.set(peer, [...times, now()]);
    if (offers.size > 500) offers.delete(offers.keys().next().value);
    const places = new Set([...incoming.keys(), ...answering.keys()]); // a link is in `incoming` only once its gathering is done
    places.delete(peer);
    if (places.size >= maxIn) return;
    answering.set(peer, (answering.get(peer) ?? 0) + 1); // (no await since the check: offers that come at once are counted one by one)
    try {
      await answer(peer, m);
    } finally {
      const n = answering.get(peer) - 1;
      if (n) answering.set(peer, n);
      else answering.delete(peer);
    }
  }

  async function answer(peer, m) {
    const servers = await iceServers();
    if (!servers) return;
    const pc = new RTCPeerConnection({ iceServers: servers });
    const link = { peer, pc, channel: null, subs: new Map(), since: t(), state: 'connecting' };
    try {
      let taken = false;
      const adopted = new Promise((resolve) => {
        pc.ondatachannel = (ev) => { // one channel is the link: another, of any label, is closed
          if (ev.channel.label !== CHANNEL || taken) return ev.channel.close();
          taken = true;
          resolve(ev.channel);
        };
      });
      await pc.setRemoteDescription({ type: 'offer', sdp: m.sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      await gathered(pc);
      incoming.get(peer)?.pc.close(); // its earlier link: it dialled again
      incoming.set(peer, link);
      await signal(peer, { type: 'answer', sid: m.sid, sdp: pc.localDescription.sdp });
      link.channel = await within(adopted, openMs, 'The link did not open.');
      serve(link);
    } catch {
      try { pc.close(); } catch { /* closed */ }
      if (incoming.get(peer) === link) incoming.delete(peer);
      onChange();
    }
  }

  const reply = (link, msg) => {
    if (link.state === 'closed' || link.channel?.readyState !== 'open') return;
    if (link.channel.bufferedAmount > MAX_BUFFERED) return gone(link); // a peer that does not read: what we queue for it is ours to hold, REQ after REQ
    link.channel.send(JSON.stringify(msg));
  };
  const gone = (link) => {
    if (incoming.get(link.peer) === link) incoming.delete(link.peer);
    try { link.pc.close(); } catch { /* closed */ }
    link.state = 'closed';
    onChange();
  };

  /** The relay half over one link: REQ, CLOSE, and a refusal of EVENT. */
  function serve(link) {
    const ch = link.channel;
    const open = () => { link.state = 'open'; onChange(); };
    if (ch.readyState === 'open') open();
    else ch.onopen = open;
    ch.onclose = () => gone(link);
    ch.onmessage = ({ data }) => {
      if (link.state === 'closed' || typeof data !== 'string') return;
      if (data.length > MAX_MESSAGE) return gone(link); // the work a message costs is its length: a peer that sends more than a relay takes is not served
      let m;
      try { m = JSON.parse(data); } catch { return; }
      if (!Array.isArray(m)) return;
      const [type, id, ...filters] = m;
      if (type === 'REQ' && typeof id === 'string' && id.length <= 64) {
        if (filters.length > MAX_FILTERS) {
          link.subs.delete(id); // CLOSED ends a subscription of that id, an earlier one too
          return reply(link, ['CLOSED', id, 'error: too many filters']);
        }
        if (!link.subs.has(id) && link.subs.size >= subsPerLink) return reply(link, ['CLOSED', id, 'error: too many subscriptions']);
        link.subs.set(id, filters);
        for (const e of select(filters, [...kept.values()]).reverse()) reply(link, ['EVENT', id, e]);
        reply(link, ['EOSE', id]);
      } else if (type === 'CLOSE' && typeof id === 'string') link.subs.delete(id);
      else if (type === 'EVENT' && typeof id?.id === 'string') reply(link, ['OK', id.id, false, 'blocked: this link carries the publisher\'s own streams']);
    };
  }

  /** An event of ours that was published: kept to serve (announcements and observations, none addressed to anyone), and pushed live. */
  function record(e) {
    if (!SERVED.includes(e?.kind) || e.pubkey !== key.pubkey || kept.has(e.id) || !Array.isArray(e.tags)
      || e.tags.some((x) => x[0] === 'p')) return;
    const d = e.tags.find((x) => x[0] === 'd')?.[1];
    const same = [...kept.values()].filter((x) => x.kind === e.kind && x.tags.find((y) => y[0] === 'd')?.[1] === d);
    if (e.kind === KIND.ANNOUNCE) { // replaceable: the newest one per stream
      if (same.some((x) => x.created_at > e.created_at)) return;
      for (const x of same) kept.delete(x.id);
    } else if (same.length >= keepPerStream) kept.delete(same.sort((a, b) => a.created_at - b.created_at)[0].id);
    kept.set(e.id, e);
    while (kept.size > keepMax) kept.delete(kept.keys().next().value);
    for (const link of incoming.values()) {
      for (const [id, filters] of link.subs) if (select(filters, [e]).length) reply(link, ['EVENT', id, e]);
    }
  }

  return {
    get supported() { return !!RTCPeerConnection; },
    /** Where the setup messages go out (createNostr: the relays we write to; → how many took it). */
    use(o) { if (o.publish) send = o.publish; },
    iceServers,
    dial,
    filters: () => [{ kinds: [KIND.SIGNAL], '#p': [key.pubkey], since: started }],
    onSignal,
    record,
    kept: () => [...kept.values()],
    /** The links others made to us: [{ peer, state, since }]. */
    incoming: () => [...incoming.values()].map((l) => ({ peer: l.peer, state: l.state, since: l.since })),
    stop() {
      for (const l of [...incoming.values()]) gone(l);
    },
  };
}
