// A fake RTCPeerConnection world for node (no WebRTC there): offers and answers carry the id of the connection that made
// them, setting the answer joins the two, and their data channels pass strings to each other on the next tick (a test sets a
// channel's bufferedAmount, the bytes it has queued that the other end has not read).
// const rtc = fakeRTC(); rtc.RTCPeerConnection; rtc.made (every connection); rtc.hold = true: gathering never completes.
export function fakeRTC() {
  const world = { made: [], hold: false, gatherDelay: 0 };
  const byId = new Map();
  class Channel {
    constructor(label) {
      Object.assign(this, { label, readyState: 'connecting', bufferedAmount: 0, sent: [], onopen: null, onmessage: null, onclose: null });
    }

    send(data) {
      if (this.readyState !== 'open') throw new Error('InvalidStateError');
      this.sent.push(data);
      const other = this.other;
      setTimeout(() => other.readyState === 'open' && other.onmessage?.({ data }), 0);
    }

    close() {
      for (const c of [this, this.other]) {
        if (!c || c.readyState === 'closed') continue;
        c.readyState = 'closed';
        setTimeout(() => c.onclose?.({}), 0);
      }
    }
  }
  class RTCPeerConnection {
    constructor(config) {
      this.id = `pc${world.made.length + 1}`;
      Object.assign(this, { config, iceGatheringState: 'new', connectionState: 'new', localDescription: null, closed: false,
        ondatachannel: null, listeners: {} });
      world.made.push(this);
      byId.set(this.id, this);
    }

    addEventListener(type, f) { (this.listeners[type] ??= []).push(f); }
    removeEventListener(type, f) { this.listeners[type] = (this.listeners[type] ?? []).filter((x) => x !== f); }
    createDataChannel(label) { return (this.channel = new Channel(label)); }
    async createOffer() { return { type: 'offer', sdp: `v=0 offer ${this.id}` }; }
    async createAnswer() { return { type: 'answer', sdp: `v=0 answer ${this.id}` }; }
    async setLocalDescription(d) {
      this.localDescription = d;
      this.iceGatheringState = 'gathering';
      if (world.hold) return;
      setTimeout(() => {
        this.iceGatheringState = 'complete';
        for (const f of this.listeners.icegatheringstatechange ?? []) f({});
      }, world.gatherDelay);
    }

    async setRemoteDescription(d) {
      const from = byId.get(String(d.sdp).split(' ')[2]);
      if (!from) throw new Error('bad sdp');
      this.remote = d;
      this.peer = from;
      if (d.type === 'answer') { // the link is made: the answerer is told of the channel, both ends open
        const there = new Channel(this.channel.label);
        there.other = this.channel;
        this.channel.other = there;
        from.channel = there;
        setTimeout(() => {
          from.ondatachannel?.({ channel: there });
          for (const c of [this.channel, there]) {
            c.readyState = 'open';
            c.onopen?.({});
          }
        }, 0);
      }
    }

    close() {
      this.closed = true;
      this.connectionState = 'closed';
      this.channel?.close();
    }
  }
  world.RTCPeerConnection = RTCPeerConnection;
  return world;
}
