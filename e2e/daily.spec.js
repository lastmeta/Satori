// The daily run in a real browser (src/neuron/daily.js, dailywallet.js): one wallet open in the page, another's run made
// beside it from its own database file, so two DuckDB workers write to the browser's file storage at once. The Satori
// Service, the Satori contract (test/fake-satori.js behind /rpc) and the relay are stand-ins: nothing leaves the machine.
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import WebSocket from 'ws';
import { createRelay } from '../src/nostr/relay.js';
import { loaded, openApp, polled, LOAD_TIMEOUT } from './load.js';
import { stubCentral } from './stub.js';
import { fakeSatori, E18 } from '../test/fake-satori.js';

const fx = JSON.parse(readFileSync(new URL('../test/fixtures/alias-parity.json', import.meta.url)));
const [A, B] = fx.vectors;
const PASS = 'a long test passphrase';
const RELAY = 'ws://localhost:7781';
const ROUND = 20741;
const T0 = Math.floor(Date.now() / 1000) - 7200;

const entry = (uuid, name, at, value) => ({
  id: 1, observed_at: `${at}.6204007`, value, hash: '', stream_id: 1,
  stream: { id: 1, uuid, name, author: null, secondary: null, target: null, meta: null, description: null },
  ts: new Date(at * 1000).toISOString().slice(0, -1), stream_uuid: uuid,
});
const batchAt = (at) => [entry('u-btc', 'bitcoin', at, '67000.5'), entry('u-eth', 'eth', at, '2500.0')];

const call = (page, fn, ...args) => page.evaluate(([f, a]) => window.satori[f](...a), [fn, args]);
const reloading = async (page, fn) => {
  const next = page.waitForEvent('load', { timeout: LOAD_TIMEOUT });
  await fn();
  await next;
  return loaded(page);
};

test("a second wallet's run beside the open one: predicts, sends its batch, is closed; the switch to it works", async ({ context, page }) => {
  test.setTimeout(240_000);
  const chain = fakeSatori({ round: ROUND, hour: 9 });
  const stub = await stubCentral(context, { rpc: chain.rpc });
  stub.batch = batchAt(T0);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  // wallet A, then wallet B beside it (B writes to the test relay), then back to A: B is in the list, not open
  expect(await openApp(page)).toBe('setup');
  await call(page, 'setup', { passphrase: PASS, walletWords: A.words });
  await polled(page);
  expect(await reloading(page, () => call(page, 'addWallet'))).toBe('setup');
  await call(page, 'setup', { passphrase: PASS, walletWords: B.words });
  await polled(page);
  await call(page, 'setRelays', { relays: [RELAY] });
  const bAlias = (await call(page, 'base')).alias.address.toLowerCase();
  const me = (await call(page, 'status')).nostr.pubkey;
  expect(await reloading(page, () => call(page, 'switchWallet', 1))).toBe('home');
  await polled(page);
  expect((await call(page, 'status')).wallet).toBe(A.ethAddress);

  // B stakes with its alias, after it was last open: its batch is the run's to send
  const bWallet = B.ethAddress.toLowerCase();
  Object.assign(chain.s.delegateOf, { [bWallet]: bAlias });
  chain.s.balance[bWallet] = 100n * E18;
  chain.rpc.eth[bAlias] = 10n ** 17n;

  // both wallets' polls are held at the Service, then let go together: both databases write at once
  stub.batch = batchAt(T0 + 3600);
  const release = stub.hold('batch');
  const polls = stub.polls.length;
  const batches = stub.batches.length;
  const since = Math.floor(Date.now() / 1000);
  await page.evaluate(async (from) => {
    const { createClosedWallets } = await import('/src/neuron/dailywallet.js');
    const { openOpfsDb, hasDatabase } = await import('/src/db/opfs.js');
    const { deviceKey } = await import('/src/keys/atrest.js');
    const { appGet, appPut, readWallets } = await import('/src/wallets.js');
    const { defaultsFrom, DEV_DEFAULTS } = await import('/src/config.js');
    const w = (await readWallets()).wallets.find((x) => x.id === 2);
    let key;
    const closed = createClosedWallets({ has: hasDatabase, open: openOpfsDb, version: 'e2e', ws: true,
      restKey: () => (key ??= deviceKey({ get: appGet, put: appPut })), defaults: defaultsFrom({}, DEV_DEFAULTS) });
    const out = {};
    window.daily = { out, file: w.file, done: closed.run(w, async (name, fn) => { out[name] = await fn(); return out[name]; }, from) };
  }, since);
  await page.evaluate(() => { window.opened = window.satori.poll(); });
  await expect.poll(() => stub.polls.length, { timeout: LOAD_TIMEOUT }).toBe(polls + 2);
  release();
  const got = await page.evaluate(async () => ({ ran: await window.daily.done, out: window.daily.out, open: await window.opened }));
  expect(got.out).toEqual({ offchain: { state: 'sent', count: 2 }, game: { state: 'sent', count: 1 } });
  expect(got.open.submit.successful).toBe(2); // the open wallet's own poll, meanwhile
  expect(stub.batches.length).toBe(batches + 2);
  expect(Object.keys(chain.s.predicted)).toEqual([`${bAlias}:${ROUND}`]);

  // B's produced streams are on the relay it writes to
  const reader = createRelay(RELAY, { WebSocket });
  reader.connect();
  await expect.poll(() => reader.state).toBe('open');
  await expect.poll(async () => (await reader.fetch([{ kinds: [34601], authors: [me] }]))
    .map((e) => e.tags.find((t) => t[0] === 'd')[1]).sort()).toEqual(['bitcoin_pred', 'eth_pred', 'satori-contract-1_pred']);
  reader.close();

  // B's file was let go of: it opens again in this page (the browser gives a file to one holder at a time)
  expect(await page.evaluate(async () => {
    const { openOpfsDb } = await import('/src/db/opfs.js');
    const db = await openOpfsDb(`opfs://${window.daily.file}`);
    const n = (await db.streams()).filter((s) => s.made_at != null).length;
    await db.close();
    return n;
  })).toBe(2);
  expect((await call(page, 'status')).screen).toBe('home'); // A's database still answers

  // the switch to B: it opens, with what the run stored
  expect(await reloading(page, () => call(page, 'switchWallet', 2))).toBe('home');
  const b = await call(page, 'status');
  expect(b.wallet).toBe(B.ethAddress);
  expect(b.central.lastPoll).toMatchObject({ new: 2, predicted: 2 });
  expect(b.central.lastSubmit).toMatchObject({ successful: 2 });
  expect(errors).toEqual([]);
});
