// A direct link between two apps (WebRTC, docs/plans/market.md): app A predicts a provider's stream and publishes its
// `_pred` (announced with the direct tag); app B watches that prediction stream, offers A a link through the relays,
// and once it is up B gets A's next prediction over it, with the relay path cut. Two browser contexts, the test relays
// (scripts/test-relay.mjs), central stubbed with an /peer/ice answer of no servers: the link comes up over host candidates.
import { expect, test } from '@playwright/test';
import { connectProvider } from '../scripts/provider.mjs';
import { openApp } from './load.js';
import { stubCentral } from './stub.js';

const CENTRAL_RELAY = 'ws://localhost:7782';
const USER_RELAY = 'ws://localhost:7781';
const PASS = 'correct horse battery';

// Chrome hides a host address behind an mDNS name unless it may use the camera: these two share a machine and no mDNS
test.use({ launchOptions: { channel: 'chrome', args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] } });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function app(browser, { ice }) {
  const context = await browser.newContext({ baseURL: 'http://localhost:5180' });
  const stub = await stubCentral(context, { relays: [CENTRAL_RELAY] });
  stub.ice = ice;
  const page = await context.newPage();
  const cut = { on: false, delivered: 0 }; // the relay path: what reached the page while it was cut
  await context.routeWebSocket((u) => ['7781', '7782'].includes(u.port), (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => server.send(m));
    server.onMessage((m) => (cut.on ? cut.delivered++ : ws.send(m)));
  });
  await openApp(page);
  const setup = await page.evaluate((p) => window.satori.setup({ passphrase: p }), PASS);
  await page.evaluate((u) => window.satori.setRelays({ relays: [u] }), USER_RELAY);
  return { context, page, stub, cut, pubkey: setup.nostr.pubkey };
}

test('a follower gets the publisher\'s prediction over the link, with the relays cut', async ({ browser }) => {
  const stream = `direct-${Date.now().toString(36)}`;
  const provider = await connectProvider({ url: CENTRAL_RELAY });
  await provider.announce({ stream, name: 'Direct walk', cadence: 60 });
  const t0 = Math.floor(Date.now() / 1000);
  await provider.observe({ stream, value: '100', seq: 1, timestamp: t0 - 30 });

  const ice = { ice_servers: [], ttl: 3600 };
  const a = await app(browser, { ice });
  let b;
  try {
    // A follows and predicts: its `<stream>_pred` is announced with the direct tag and published
    await expect.poll(async () => (await a.page.evaluate(() => window.satori.nostr())).relays.map((r) => r.state)).toEqual(['open', 'open']);
    await a.page.evaluate(([p, s]) => window.satori.subscribe(p, s, { predict: true }), [provider.pubkey, stream]);
    await expect.poll(async () => (await a.page.evaluate(() => window.satori.nostr())).subscriptions[0]?.prediction?.seq).toBeGreaterThan(0);

    // B opens after that: its scan, when its relays connect, finds A's `_pred` and watches it, and it offers A a link through the relays
    b = await app(browser, { ice });
    const recordOf = () => b.page.evaluate(([p, s]) => window.satori.record(p, s), [a.pubkey, `${stream}_pred`]);
    await expect.poll(async () => (await recordOf())?.received, { timeout: 60_000 }).toBe(1);
    await expect.poll(async () => (await b.page.evaluate(() => window.satori.nostr())).links.map((l) => [l.with, l.direction, l.state]),
      { timeout: 60_000 }).toEqual([[a.pubkey, 'out', 'open']]);
    expect(b.stub.iceCalls.length).toBeGreaterThan(0);
    await expect.poll(async () => (await a.page.evaluate(() => window.satori.nostr())).links.map((l) => [l.with, l.direction, l.state])).toEqual([[b.pubkey, 'in', 'open']]);
    const relays = (await b.page.evaluate(() => window.satori.nostr())).relays;
    expect(relays.map((r) => r.url)).toEqual([CENTRAL_RELAY, USER_RELAY]); // the link is not a relay on Home
    const channel = await b.page.evaluate(() => window.satori.channel('relays'));
    expect(channel.checks.at(-1)).toMatchObject({ id: 'direct', state: 'ok', text: expect.stringContaining('Linked directly with 1 app') });

    // the relay path cut for B, A predicts the next observation: it can only arrive over the link
    b.cut.on = true;
    await provider.observe({ stream, value: '101', seq: 2, timestamp: Math.floor(Date.now() / 1000) });
    await expect.poll(async () => (await recordOf())?.received, { timeout: 60_000 }).toBe(2);
    expect(b.cut.delivered).toBeGreaterThan(0); // the relays did send it: the page never saw it
    await sleep(500);
    expect((await recordOf()).received).toBe(2); // once, not twice
  } finally {
    await provider.close();
    await a.context.close();
    await b?.context.close();
  }
});

test('with no ice servers from the Service (a Service without the route), no link is made and nothing else changes', async ({ browser }) => {
  const stream = `direct-${Date.now().toString(36)}`;
  const provider = await connectProvider({ url: CENTRAL_RELAY });
  await provider.announce({ stream, name: 'Direct walk', cadence: 60 });
  await provider.observe({ stream, value: '100', seq: 1, timestamp: Math.floor(Date.now() / 1000) - 30 });
  const a = await app(browser, { ice: null });
  let b;
  try {
    await a.page.evaluate(([p, s]) => window.satori.subscribe(p, s, { predict: true }), [provider.pubkey, stream]);
    await expect.poll(async () => (await a.page.evaluate(() => window.satori.nostr())).subscriptions[0]?.prediction?.seq).toBeGreaterThan(0);
    b = await app(browser, { ice: null }); // opens after A's `_pred` is out: its scan finds it
    const recordOf = () => b.page.evaluate(([p, s]) => window.satori.record(p, s), [a.pubkey, `${stream}_pred`]);
    await expect.poll(async () => (await recordOf())?.received, { timeout: 60_000 }).toBe(1); // over the relays, as ever
    await expect.poll(() => b.stub.iceCalls.length, { timeout: 30_000 }).toBeGreaterThan(0);
    expect((await b.page.evaluate(() => window.satori.nostr())).links).toEqual([]);
    expect((await b.page.evaluate(() => window.satori.channel('relays'))).checks.at(-1)).toMatchObject({ id: 'direct', state: 'wait' });
  } finally {
    await provider.close();
    await a.context.close();
    await b?.context.close();
  }
});
