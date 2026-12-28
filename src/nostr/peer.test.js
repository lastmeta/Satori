import { describe, expect, test, vi } from 'vitest';
import { createRelay } from './relay.js';
import { peerSocket } from './peer.js';

/** A data channel the test drives (open already). */
function channel() {
  const c = { readyState: 'open', sent: [], onmessage: null, onclose: null, send: (d) => c.sent.push(d), close: vi.fn(() => { c.readyState = 'closed'; }) };
  return c;
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('the socket shim: a data channel with the WebSocket surface relay.js uses', () => {
  test('dials the pubkey in the url; open when the channel is; messages and send pass through', async () => {
    const ch = channel();
    const dial = vi.fn(async () => ch);
    const Sock = peerSocket(dial);
    const s = new Sock('webrtc:abc');
    expect(s.readyState).toBe(0);
    const open = vi.fn();
    s.onopen = open;
    await tick();
    expect(dial).toHaveBeenCalledWith('abc');
    expect([s.readyState, open.mock.calls.length]).toEqual([1, 1]);
    s.send('hello');
    expect(ch.sent).toEqual(['hello']);
    const got = [];
    s.onmessage = (e) => got.push(e.data);
    ch.onmessage({ data: 'x' });
    expect(got).toEqual(['x']);
  });
  test('a dial that fails closes it (code 1006) without opening; send before open throws', async () => {
    const s = new (peerSocket(async () => { throw new Error('no ice'); }))('webrtc:abc');
    const events = [];
    s.onopen = () => events.push('open');
    s.onclose = (e) => events.push(`close ${e.code}`);
    expect(() => s.send('x')).toThrow();
    await tick();
    expect(events).toEqual(['close 1006']);
    expect(s.readyState).toBe(3);
  });
  test('the channel closing closes it; close() closes the channel, and a dial that ends after it is closed too', async () => {
    const ch = channel();
    const s = new (peerSocket(async () => ch))('webrtc:abc');
    const codes = [];
    s.onclose = (e) => codes.push(e.code);
    await tick();
    ch.onclose({});
    expect(codes).toEqual([1006]);
    const ch2 = channel();
    const late = new (peerSocket(() => new Promise((r) => setTimeout(() => r(ch2), 5))))('webrtc:abc');
    late.close();
    await new Promise((r) => setTimeout(r, 15));
    expect(ch2.close).toHaveBeenCalled();
    expect(late.readyState).toBe(3);
  });
  test('createRelay runs over it unchanged: REQ goes out on open, an EVENT comes back through onEvent', async () => {
    const ch = channel();
    const got = [];
    const relay = createRelay('webrtc:abc', { WebSocket: peerSocket(async () => ch), onEvent: (id, e) => got.push([id, e.id]), onTraffic: () => {} });
    relay.sub('f', [{ kinds: [34601] }]);
    relay.connect();
    await tick();
    expect(relay.state).toBe('open');
    expect(JSON.parse(ch.sent[0])).toEqual(['REQ', 'f', { kinds: [34601] }]);
    ch.onmessage({ data: JSON.stringify(['EVENT', 'f', { id: 'e1', pubkey: 'p', created_at: 1, kind: 34601, tags: [], content: '', sig: '' }]) });
    expect(got).toEqual([['f', 'e1']]);
    relay.close();
    expect(ch.close).toHaveBeenCalled();
  });
});
