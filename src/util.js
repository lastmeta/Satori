// Small helpers shared by the modules.

/** An https:// URL (central's, a Base RPC's). */
export function isHttps(url) {
  try { return new URL(url).protocol === 'https:'; } catch { return false; }
}

/** A Nostr relay's URL: ws:// or wss://. */
export function isRelayUrl(url) {
  try { return ['ws:', 'wss:'].includes(new URL(url).protocol); } catch { return false; }
}

/**
 * A line: the functions passed to it run one at a time, in call order, and
 * one that fails doesn't stop the ones after it. line(fn) → fn's promise;
 * line.idle() → a promise that settles when everything queued so far is done.
 */
export function serial() {
  let tail = Promise.resolve();
  const line = (fn) => {
    const p = tail.then(fn);
    tail = p.catch(() => {});
    return p;
  };
  line.idle = () => tail;
  return line;
}

/**
 * A turn for the page in the middle of long work, so it can draw and answer. A timer only where the browser has no
 * other way: a hidden page's chained timers come a second apart, and after a while once a minute, and the daily run
 * works in a hidden web view (src/neuron/daily.js). scheduler.yield (Chrome 129), else a message to ourselves.
 */
export function turn() {
  if (globalThis.scheduler?.yield) return globalThis.scheduler.yield();
  if (!globalThis.MessageChannel) return new Promise((resolve) => setTimeout(resolve, 0));
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => { port1.close(); resolve(); };
    port2.postMessage(null);
  });
}

/** An address or a hash, short: 0x1234…abcd. */
export const shortHash = (h) => (h ? `${h.slice(0, 6)}…${h.slice(-4)}` : '');
