// A WebRTC data channel dressed as a WebSocket, so the NIP-01 client (relay.js) runs over a direct link unchanged:
//   const Socket = peerSocket(dial)         dial(pubkey) → a data channel, open (src/neuron/direct.js)
//   createRelay('webrtc:<pubkey>', { WebSocket: Socket })
// The surface relay.js touches: new Socket(url), readyState (0 connecting, 1 open, 3 closed), send, close, and the handlers
// onopen, onmessage({ data }), onclose({ code }), onerror. relay.js reconnects with its backoff by making a new socket,
// which dials again: a link that dropped is offered again through the relays.
export const PEER_URL = 'webrtc:';

export function peerSocket(dial) {
  return class PeerSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.onopen = this.onmessage = this.onclose = this.onerror = null;
      this.channel = null;
      Promise.resolve().then(() => dial(String(url).slice(PEER_URL.length))).then((ch) => {
        if (this.readyState === 3) { // closed while dialling: the link is not wanted
          try { ch.close(); } catch { /* already closed */ }
          return;
        }
        this.channel = ch;
        ch.onmessage = (e) => this.onmessage?.({ data: e.data });
        ch.onclose = () => this.end(1006);
        this.readyState = 1;
        this.onopen?.({});
      }, () => {
        this.onerror?.({});
        this.end(1006);
      });
    }

    send(data) {
      if (this.readyState !== 1) throw new Error('The link is not open.');
      this.channel.send(data);
    }

    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      try { this.channel?.close(); } catch { /* already closed */ }
    }

    end(code) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.({ code });
    }
  };
}
