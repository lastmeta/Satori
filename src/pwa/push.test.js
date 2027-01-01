// The daily reminder's switch (docs/design/push.md): On means both the browser's subscription and the server told.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

// Where the chain cannot say that today is done (Automatic, nothing staked with the app), the server hears it from the app.
describe('today is done, told to the server', () => {
  const NOON = Date.UTC(2027, 0, 5, 12);
  const H = 3_600_000;
  const ENDPOINT = 'https://push.example/1';
  const sentAt = (ms = Date.now()) => ({ at: ms / 1000 + 0.4, successful: 3 });
  let done; // what was posted to /push/done
  let refuses; // the server's status for it (404: a server older than the route)
  let api;
  let state;

  /** The reminder on, the app on `o`: how it plays, the alias's stake as read, and the Satori Service's last answer. */
  const app = (o = {}) => {
    const { play = 'auto', power = '0', error = '', submit = sentAt() } = o;
    state.base = { play, error, alias: { power }, wallet: { staked: 'none' } };
    state.central = { lastSubmit: submit };
  };
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOON });
    done = [];
    refuses = 200;
    const server = globalThis.fetch;
    vi.stubGlobal('fetch', async (url, init) => {
      if (url !== '/push/done') return server(url, init);
      done.push(JSON.parse(init.body));
      return { ok: refuses === 200, status: refuses, json: async () => ({ ok: true }) };
    });
    api = await import('./push.js');
    state = (await import('../ui/view.js')).state;
    app({ submit: null });
    await api.turnReminder(true);
    store.set('push-reminder', { ...store.get('push-reminder'), tz: 'UTC' });
  });
  afterEach(() => vi.useRealTimers());

  it('once a local day, with the time of the send the Satori Service took', async () => {
    app({ submit: sentAt(NOON - H) });
    await api.followDay();
    await api.followDay();
    app({ submit: sentAt() }); // another send that day
    await api.followDay();
    expect(done).toEqual([{ endpoint: ENDPOINT, at: (NOON - H) / 1000 }]);
    vi.setSystemTime(NOON + 24 * H);
    await api.followDay(); // yesterday's send is not today's
    app({ submit: sentAt() });
    await api.followDay();
    expect(done.map((d) => d.at)).toEqual([(NOON - H) / 1000, (NOON + 24 * H) / 1000]);
  });

  it('nothing with the reminder off', async () => {
    await api.turnReminder(false);
    app();
    await api.followDay();
    expect(done).toEqual([]);
  });

  it('nothing where the chain says: staked with this app, or by hand', async () => {
    for (const o of [{ power: '5' }, { play: 'manual' }, { play: 'manual', power: '5' }]) {
      app(o);
      await api.followDay();
    }
    expect(done).toEqual([]);
  });

  it('nothing while the stake is not read: not yet, a read that failed, or how it plays unknown', async () => {
    for (const o of [{ power: null }, { error: 'HTTP request failed' }, { play: null }]) {
      app(o);
      await api.followDay();
    }
    expect(done).toEqual([]);
  });

  it('nothing for a day with no send taken: none yet, refused, failed, or yesterday\'s', async () => {
    for (const submit of [null, { at: NOON / 1000, successful: 0 }, { at: NOON / 1000, error: 'boom' }, sentAt(NOON - 13 * H)]) {
      app({ submit });
      await api.followDay();
    }
    expect(done).toEqual([]);
  });

  it("the day is the subscription's zone's, as the server counts it", async () => {
    store.set('push-reminder', { ...store.get('push-reminder'), tz: 'Pacific/Auckland' }); // UTC+13: noon UTC is 01:00 on the 6th
    app({ submit: sentAt(NOON - 2 * H) }); // 23:00 on the 5th there, today in UTC
    await api.followDay();
    expect(done).toEqual([]);
    app({ submit: sentAt(NOON - H / 2) }); // 00:30 on the 6th there
    await api.followDay();
    expect(done).toHaveLength(1);
  });

  it('a telling the server refuses waits for the next send, and shows the person nothing', async () => {
    refuses = 404; // a server older than the route
    app({ submit: sentAt(NOON - H) });
    const shown = { ...state.reminder };
    await expect(api.followDay()).rejects.toThrow('404'); // the caller's to log (main.js)
    await api.followDay(); // the chain read again: no send since
    expect(done).toHaveLength(1);
    expect(state.reminder).toEqual(shown);
    refuses = 200;
    app({ submit: sentAt() });
    await api.followDay();
    await api.followDay();
    expect(done).toHaveLength(2);
  });

  it('staked, or by hand, later on a day told: the word is taken back, so the chain decides again', async () => {
    for (const o of [{ power: '5' }, { play: 'manual' }]) {
      done.length = 0;
      app();
      await api.followDay();
      app({ power: null }); // not read: nothing taken back on a guess
      await api.followDay();
      app(o);
      await api.followDay();
      await api.followDay();
      expect(done.map((d) => d.at), JSON.stringify(o)).toEqual([NOON / 1000, null]);
    }
    done.length = 0;
    app();
    await api.followDay();
    vi.setSystemTime(NOON + 24 * H);
    app({ power: '5' });
    await api.followDay(); // yesterday's word says nothing of today
    expect(done.map((d) => d.at)).toEqual([NOON / 1000]);
  });

  it('On pressed again keeps what was told, so a stake after it still takes it back', async () => {
    app();
    await api.followDay();
    await api.turnReminder(true);
    app({ power: '5' });
    await api.followDay();
    expect(done.map((d) => d.at)).toEqual([NOON / 1000, null]);
  });
});
