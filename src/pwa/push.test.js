// The daily reminder's switch (docs/design/push.md): On means both the browser's subscription and the server told.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = new Map();
vi.mock('../wallets.js', () => ({ appGet: async (k) => store.get(k) ?? null, appPut: async (k, v) => { store.set(k, v); } }));
vi.mock('../ui/view.js', () => ({ state: { reminder: {}, app: {}, base: { play: 'auto' }, contractAlias: '0xalias', wallet: '0xwallet' } }));

let sub; // the browser's subscription, or null
let answer; // the push server's answer to /push/subscribe
const fakeSub = () => ({ endpoint: 'https://push.example/1', toJSON: () => ({ endpoint: 'https://push.example/1' }),
  unsubscribe: vi.fn(async () => { sub = null; }) });

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('PROD', true);
  store.clear();
  sub = null;
  answer = { ok: true, status: 200, json: async () => ({ minute: 600 }) };
  const pushManager = { getSubscription: async () => sub, subscribe: async () => { sub = fakeSub(); return sub; } };
  vi.stubGlobal('navigator', { serviceWorker: { ready: Promise.resolve({ pushManager }) } });
  vi.stubGlobal('PushManager', function PushManager() {});
  vi.stubGlobal('Notification', { requestPermission: async () => 'granted' });
  vi.stubGlobal('fetch', async (url) => (String(url).endsWith('/push/key') ? { ok: true, json: async () => ({ key: 'k' }) } : answer));
});

describe('the reminder switch', () => {
  it('On only once the server took it: a refused subscribe is undone, and the switch stays Off after a reload', async () => {
    const { turnReminder, startReminder } = await import('./push.js');
    const { state } = await import('../ui/view.js');
    answer = { ok: false, status: 503, json: async () => ({}) };
    await expect(turnReminder(true)).rejects.toThrow('The reminder server answered 503.');
    expect(sub).toBe(null); // the browser's subscription dropped: nothing claims to be On
    await startReminder();
    expect(state.reminder.on).toBe(false);
    answer = { ok: true, status: 200, json: async () => ({ minute: 600 }) };
    await turnReminder(true);
    await startReminder();
    expect([state.reminder.on, state.reminder.minute]).toEqual([true, 600]);
  });

  it('the server is told whom to watch as of the telling, not of the press, and a guess only when it was told none', async () => {
    const { turnReminder } = await import('./push.js');
    const { state } = await import('../ui/view.js');
    const chainSays = (staked) => { state.base = { play: 'manual', wallet: { staked } }; };
    chainSays(null); // by hand, before the chain has said whose stake it is
    const told = [];
    let meanwhile = () => {};
    const server = globalThis.fetch;
    vi.stubGlobal('fetch', async (url, init) => {
      if (init?.body) {
        told.push(JSON.parse(init.body).player);
        meanwhile();
      }
      return server(url, init);
    });
    vi.stubGlobal('Notification', { requestPermission: async () => { chainSays('alias'); return 'granted'; } }); // answered at the prompt
    await turnReminder(true);
    expect(told).toEqual(['0xalias']);

    await turnReminder(false);
    told.length = 0;
    chainSays(null);
    vi.stubGlobal('Notification', { requestPermission: async () => 'granted' });
    meanwhile = () => { chainSays('alias'); }; // answered while the server was being told
    await turnReminder(true);
    expect(told).toEqual(['0xwallet', '0xalias']);

    meanwhile = () => {};
    chainSays(null); // the chain stops answering, and On is pressed again
    await turnReminder(true);
    expect(told).toEqual(['0xwallet', '0xalias', '0xalias']);
  });

  it("a subscription the server was never told of is not On", async () => {
    const { startReminder } = await import('./push.js');
    const { state } = await import('../ui/view.js');
    sub = fakeSub(); // an earlier version's, say: subscribed, never told
    await startReminder();
    expect(state.reminder.on).toBe(false);
  });

  it("Remind me: one push at a time, set only once the server took it; turning the daily reminder off drops it", async () => {
    const { remindOnce, turnReminder, startReminder } = await import('./push.js');
    const { state } = await import('../ui/view.js');
    answer = { ok: false, status: 503, json: async () => ({}) };
    await expect(remindOnce(1_800_000_000)).rejects.toThrow('503');
    expect(sub).toBe(null);
    answer = { ok: true, status: 200, json: async () => ({ ok: true, minute: 600 }) };
    await remindOnce(1_800_000_000);
    await startReminder();
    expect([state.reminder.once, state.reminder.on]).toEqual([1_800_000_000, false]); // the daily reminder still off
    await turnReminder(true);
    await turnReminder(false);
    await startReminder();
    expect(state.reminder.once).toBe(null);
  });

  it('Off, pressed with only a Game reminder set (the switch already says Off), drops it, as Help says', async () => {
    const { remindOnce, turnReminder, startReminder } = await import('./push.js');
    const { state } = await import('../ui/view.js');
    await remindOnce(1_800_000_000);
    await startReminder();
    expect([state.reminder.on, state.reminder.once]).toEqual([false, 1_800_000_000]);
    const asked = [];
    vi.stubGlobal('fetch', async (url, init) => { asked.push([url, JSON.parse(init.body)]); return answer; });
    await turnReminder(false);
    expect(asked).toEqual([['/push/unsubscribe', { endpoint: 'https://push.example/1' }]]); // the server's row goes
    expect(sub).toBe(null); // and this browser's subscription
    await startReminder();
    expect(state.reminder.once).toBe(null);
  });
});
