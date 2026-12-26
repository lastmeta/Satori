// The daily run in a real browser (src/neuron/daily.js, dailywallet.js): one wallet open in the page, another's run made
// beside it from its own database file, so two DuckDB workers write to the browser's file storage at once. The Satori
// Service, the Satori contract (test/fake-satori.js behind /rpc) and the relay are stand-ins: nothing leaves the machine.
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import WebSocket from 'ws';
import { createRelay } from '../src/nostr/relay.js';
import { loaded, openApp, polled, LOAD_TIMEOUT } from './load.js';
import { stubCentral } from './stub.js';
import { fakeSatori, E18 } from '../test/fake-satori.js';
import { fakeWallet } from '../test/fake-wallet.js';
import { installWallet } from './wallet-app.js';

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

// The wiring (src/main.js): on only where the page is told `window.satoriGoDaily === true`, which the phone app's web view
// puts there with the build that runs the daily job.

const record = (page) => page.evaluate(async () => (await import('/src/wallets.js')).appGet('daily'));
/** The record written by hand: the run's time of day `minutesAgo`, none run yet. */
const seed = (page, minutesAgo) => page.evaluate(async (ago) => {
  const d = new Date(Date.now() - ago * 60_000);
  await (await import('/src/wallets.js')).appPut('daily', { on: true, minute: d.getHours() * 60 + d.getMinutes() });
}, minutesAgo);
const tellDaily = (context) => context.addInitScript(() => { window.satoriGoDaily = true; });
const reload = async (page) => { await page.reload(); return loaded(page); };
/** Every look at the clock the app takes (main.js tick), now. */
const lookAtClock = (page) => page.evaluate(() => { document.dispatchEvent(new Event('resume')); });
const ranToday = (page) => expect.poll(async () => (await record(page))?.day ?? null, { timeout: LOAD_TIMEOUT }).not.toBeNull();
const idsOf = (page) => call(page, 'wallets').then((w) => w.wallets.map((x) => x.id));

/** The stubs: the Satori Service and the contract (neither wallet staked). */
async function standIns(context, page) {
  const chain = fakeSatori({ round: ROUND, hour: 9 });
  const stub = await stubCentral(context, { rpc: chain.rpc });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  return { chain, stub, errors };
}

/** Wallet A in use, B in the list and not open. A sent its predictions; B none (its polls found no stream). `onB`: while B is open. */
async function twoWallets(page, stub, onB = async () => {}) {
  expect(await openApp(page)).toBe('setup');
  stub.batch = batchAt(T0);
  await call(page, 'setup', { passphrase: PASS, walletWords: A.words });
  await polled(page);
  expect(await reloading(page, () => call(page, 'addWallet'))).toBe('setup');
  stub.batch = [];
  await call(page, 'setup', { passphrase: PASS, walletWords: B.words });
  await polled(page);
  await onB();
  expect(await reloading(page, () => call(page, 'switchWallet', 1))).toBe('home');
  await polled(page);
}

/** The daily run held at B's poll: B's file is open in it. */
async function heldAtB(context, page, stub) {
  await twoWallets(page, stub);
  await tellDaily(context);
  await seed(page, 10); // since then A has sent, so its run polls nothing: the only poll held is B's
  stub.batch = batchAt(T0 + 3600);
  const release = stub.hold('batch');
  const polls = stub.polls.length;
  await reload(page);
  // the run at the start: under the 30 s of the first look at the clock, which would run it too
  await expect.poll(() => stub.polls.length, { timeout: 25_000 }).toBe(polls + 1);
  return release;
}

test("a second wallet's run beside the open one: predicts, sends its batch, is closed; the switch to it works", async ({ context, page }) => {
  test.setTimeout(240_000);
  const { chain, stub, errors } = await standIns(context, page);

  // wallet A, and wallet B beside it, which writes to the test relay: B is in the list, not open
  let bAlias;
  let me;
  await twoWallets(page, stub, async () => {
    await call(page, 'setRelays', { relays: [RELAY] });
    bAlias = (await call(page, 'base')).alias.address.toLowerCase();
    me = (await call(page, 'status')).nostr.pubkey;
  });
  expect((await call(page, 'status')).wallet).toBe(A.ethAddress);
  await tellDaily(context);
  await reload(page);
  await polled(page);

  // B stakes with its alias, after it was last open: its batch is the run's to send
  const bWallet = B.ethAddress.toLowerCase();
  Object.assign(chain.s.delegateOf, { [bWallet]: bAlias });
  chain.s.balance[bWallet] = 100n * E18;
  chain.rpc.eth[bAlias] = 10n ** 17n;

  // the run's time of day just past, A has sent since: B's poll, then the open wallet's own, are held at the Service and
  // let go together, so both databases write at once
  stub.batch = batchAt(T0 + 3600);
  const release = stub.hold('batch');
  const polls = stub.polls.length;
  const batches = stub.batches.length;
  await seed(page, 10);
  await page.evaluate(() => { window.ran = window.satori.runDaily(); });
  await expect.poll(() => stub.polls.length, { timeout: LOAD_TIMEOUT }).toBe(polls + 1);
  await page.evaluate(() => { window.opened = window.satori.poll(); });
  await expect.poll(() => stub.polls.length, { timeout: LOAD_TIMEOUT }).toBe(polls + 2);
  release();
  const got = await page.evaluate(async () => ({ ran: await window.ran, open: await window.opened }));
  expect(got.ran).toMatchObject({ ran: true, left: 0, wallets: [
    { id: 1, offchain: { state: 'sent' }, game: { state: 'unstaked' }, done: true },
    { id: 2, offchain: { state: 'sent', count: 2 }, game: { state: 'sent', count: 1 }, done: true },
  ] });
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
    const db = await openOpfsDb('opfs://satori-2.duckdb');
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

for (const [who, port] of [['a browser', false], ["today's phone app", true]]) {
  test(`${who} runs nothing of the daily run: no time saved, a saved one not run, the wallet not open left alone`, async ({ context, page }) => {
    test.setTimeout(240_000);
    if (port) await context.addInitScript(() => { window.satoriGoPort = { postMessage() {} }; });
    const { stub, errors } = await standIns(context, page);
    await twoWallets(page, stub);
    stub.batch = batchAt(T0 + 3600);
    expect((await call(page, 'poll')).submit.successful).toBe(2);
    expect(await record(page)).toBeUndefined();

    await seed(page, 10);
    const before = [stub.polls.length, stub.registered.length];
    await reload(page);
    await lookAtClock(page);
    await polled(page);
    await expect.poll(() => stub.registered.length, { timeout: LOAD_TIMEOUT }).toBe(before[1] + 1); // this page's own
    await page.waitForTimeout(3000);
    expect([stub.polls.length, stub.registered.length]).toEqual([before[0], before[1] + 1]);
    expect(await call(page, 'status')).not.toHaveProperty('daily');
    expect(await call(page, 'runDaily')).toEqual({ ran: false, why: 'Only the Satori phone app predicts by itself once a day' });
    await expect(call(page, 'setDaily', false)).rejects.toThrow('Only the Satori phone app');
    expect(Object.keys(await record(page)).sort()).toEqual(['minute', 'on']); // as seeded: nothing run
    expect([stub.polls.length, stub.registered.length]).toEqual([before[0], before[1] + 1]);
    // Settings keeps today's: the Daily reminder, and no row of the run
    await page.evaluate(() => { location.hash = '#settings'; });
    await expect(page.locator('[data-test=reminder]')).toBeVisible();
    await expect(page.locator('[data-test=daily]')).toHaveCount(0);
    await expect(page.locator('#settings-device [data-test=runs-while-open]')).toHaveText(port
      ? "Satori works while it's open. Leave it open and it predicts on its own."
      : "Satori works while it's open. Leave it open, or install it, and it predicts on its own.");
    expect(errors).toEqual([]);
  });
}

/** The phone app's web view with the build that runs the job: both of its words. */
const phoneApp = (context) => context.addInitScript(() => { window.satoriGoPort = { postMessage() {} }; window.satoriGoDaily = true; });

test("Settings' row, where the app runs the job: the time the first prediction sets, a run under way, what it did by wallet, off", async ({ context, page }) => {
  test.setTimeout(240_000);
  const { stub, errors } = await standIns(context, page);
  await twoWallets(page, stub);
  await call(page, 'nameWallet', 'Main');
  await phoneApp(context);
  await reload(page);
  await polled(page);
  await page.evaluate(() => { location.hash = '#settings'; });
  const row = page.locator('[data-test=daily]');
  const text = row.locator('[data-test=daily-text]');
  const when = row.locator('[data-test=daily-when]');
  const names = row.locator('[data-test=daily-wallets] b');
  const wallet = (i) => row.locator('[data-test=daily-wallets] li').nth(i).locator('span');
  const open = page.locator('#settings-device [data-test=runs-while-open]');

  // on from the start, no time yet; the reminder's row gave way
  await expect(text).toHaveText('Satori predicts once a day for every wallet here, with the app closed. Your first prediction sets the time.');
  await expect(when).toHaveText('Not run yet');
  await expect(row.locator('[data-test=daily-on]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-test=reminder]')).toHaveCount(0);
  await expect(open).toHaveText("Satori predicts on its own while it's open, and once a day with the app closed.");

  // the first prediction sets the time, on the row at once
  stub.batch = batchAt(T0 + 3600);
  expect((await call(page, 'poll')).submit.successful).toBe(2);
  await expect(text).toHaveText(/^Satori predicts once a day at about \d\d:\d\d /);

  // the run at the next look at the clock: B's poll held, then its predictions refused
  const release = stub.hold('batch');
  stub.fail = [400];
  await lookAtClock(page);
  await expect(when).toHaveText('Running now…', { timeout: LOAD_TIMEOUT });
  release();
  await expect(when).toHaveText(/^Last run \w{3} \d/, { timeout: LOAD_TIMEOUT });
  await expect(names).toHaveText(['Main', `${B.ethAddress.slice(0, 6)}…${B.ethAddress.slice(-4)}`]);
  await expect(wallet(0)).toHaveText([/^Satori Service: sent \d+ predictions$/, 'Satori contract: not staked, so nothing to send']);
  await expect(wallet(1)).toHaveText([/^Satori Service: not sent: .+ · will try again$/, 'Satori contract: not staked, so nothing to send']);

  // read again as the neuron starts, before its register has answered and before any run of this page
  const registered = stub.hold('register');
  await reload(page);
  await expect(when).toHaveText(/^Last run /, { timeout: 10_000 }); // under the 30 s of the first look at the clock, which reads it too
  await expect(wallet(1).first()).toHaveText(/will try again$/);

  // off, at once, register still unanswered: stopped, and nothing is said of trying again, nor of predicting while closed
  await row.locator('[data-test=daily-off]').click();
  await expect(row.locator('[data-test=daily-off]')).toHaveAttribute('aria-pressed', 'true');
  registered();
  await expect(text).toHaveText("Off: Satori predicts only while it's open.");
  await expect(wallet(1).first()).toHaveText(/^Satori Service: not sent: (?!.*will try again)/);
  await expect(open).toHaveText("Satori works while it's open. Leave it open and it predicts on its own.");
  expect((await record(page)).on).toBe(false);
  expect(await call(page, 'runDaily')).toEqual({ ran: false, why: 'off' });
  await row.locator('[data-test=daily-on]').click();
  await expect(row.locator('[data-test=daily-on]')).toHaveAttribute('aria-pressed', 'true');
  expect((await record(page)).on).toBe(true);

  // the names are the list's now: renamed, and one removed
  await call(page, 'nameWallet', 'Spending');
  await expect(names.first()).toHaveText('Spending');
  await call(page, 'removeWallet', 2, PASS);
  await expect(names).toHaveText(['Spending']);

  // the next wallet's Setup says how Satori runs: the run off, as without it
  await row.locator('[data-test=daily-off]').click();
  await expect(row.locator('[data-test=daily-off]')).toHaveAttribute('aria-pressed', 'true');
  expect(await reloading(page, () => call(page, 'addWallet'))).toBe('setup');
  await expect(page.locator('[data-test=runs-while-open]').filter({ visible: true }))
    .toHaveText("Satori works while it's open. Leave it open and it predicts on its own.");
  expect(errors).toEqual([]);
});

test("told of the daily run: the first prediction sent saves its time, and the run predicts for the wallet not open", async ({ context, page }) => {
  test.setTimeout(240_000);
  const { stub, errors } = await standIns(context, page);
  await twoWallets(page, stub);
  await tellDaily(context);
  await reload(page);
  await polled(page);
  expect(await record(page)).toBeUndefined(); // nothing sent since it was told: no time yet

  stub.batch = batchAt(T0 + 3600);
  const batches = stub.batches.length;
  expect((await call(page, 'poll')).submit.successful).toBe(2);
  await expect.poll(async () => (await record(page))?.minute).toEqual(expect.any(Number));
  await lookAtClock(page);
  await ranToday(page);
  const { last } = await record(page);
  expect(last).toMatchObject({ left: 0, wallets: [
    { id: 1, offchain: { state: 'sent' }, game: { state: 'unstaked' }, done: true }, // its count: with its setup's, in the same minute
    { id: 2, offchain: { state: 'sent', count: 2 }, game: { state: 'unstaked' }, done: true },
  ] });
  expect(stub.batches.length).toBe(batches + 2); // the open wallet's once, the other's once
  expect(errors).toEqual([]);
});

test("told of the daily run: a batch sent on the contract saves the time too, a check that sent nothing does not", async ({ context, page }) => {
  test.setTimeout(240_000);
  await tellDaily(context);
  const { chain, stub, errors } = await standIns(context, page);
  expect(await openApp(page)).toBe('setup');
  await call(page, 'setup', { passphrase: PASS, walletWords: A.words });
  await polled(page); // no stream: nothing sent to the Service
  expect((await call(page, 'predictBase')).sent).toBeFalsy(); // not staked: checked, nothing sent
  await page.waitForTimeout(1000); // a time would be written by now
  expect(await record(page)).toBeUndefined();
  const alias = (await call(page, 'base')).alias.address.toLowerCase();
  Object.assign(chain.s.delegateOf, { [A.ethAddress.toLowerCase()]: alias });
  chain.s.balance[A.ethAddress.toLowerCase()] = 100n * E18;
  chain.rpc.eth[alias] = 10n ** 17n;
  expect((await call(page, 'predictBase')).sent).toBeTruthy();
  await expect.poll(async () => (await record(page))?.minute).toEqual(expect.any(Number));
  expect(stub.batches).toEqual([]);
  expect(errors).toEqual([]);
});

const onTheWalletTab = async (page) => { // the question first: the wallet's file read for its kind
  await page.evaluate(() => { location.hash = '#wallet'; });
  const rows = page.locator('[data-test=wallet-row]');
  await rows.nth(1).locator('[data-test=wallet-remove]').click();
  const pass = page.locator('[data-test=wallet-remove-pass]');
  await expect(pass).toBeVisible({ timeout: 30_000 });
  await pass.fill(PASS);
  await page.locator('[data-test=wallet-remove-yes]').click();
  await expect(rows).toHaveCount(1, { timeout: 30_000 });
};
for (const [how, remove] of [['on the Wallet tab', onTheWalletTab], ["by an agent's call, no question first", (page) => call(page, 'removeWallet', 2, PASS)]]) {
  test(`a wallet removed while the run holds its file, ${how}: let go, removed, and the day's run ends without it`, async ({ context, page }) => {
    test.setTimeout(240_000);
    const { stub, errors } = await standIns(context, page);
    const release = await heldAtB(context, page, stub);
    await remove(page);
    release();
    await ranToday(page);
    expect((await record(page)).last).toMatchObject({ left: 0, wallets: [{ id: 1 }] });
    expect(await idsOf(page)).toEqual([1]);
    expect(errors).toEqual([]);
  });
}

test('a switch to the wallet the run holds, from the page and from Setup: it opens', async ({ context, page }) => {
  test.setTimeout(240_000);
  const { stub, errors } = await standIns(context, page);
  let release = await heldAtB(context, page, stub);
  expect(await reloading(page, () => call(page, 'switchWallet', 2))).toBe('home');
  release();
  expect((await call(page, 'status')).wallet).toBe(B.ethAddress);

  // back to A, then a third wallet's Setup, where B's words are given: B opens in the same page, without a reload
  expect(await reloading(page, () => call(page, 'switchWallet', 1))).toBe('home');
  await polled(page);
  const forgetTheDay = () => page.evaluate(async () => { // none run yet, and no failed run's wait
    const { appGet, appPut } = await import('/src/wallets.js');
    const { day, run, last, ...rest } = await appGet('daily');
    await appPut('daily', rest);
  });
  await forgetTheDay(); // B's run of the day again, held: Setup's start runs it
  release = stub.hold('batch');
  const polls = stub.polls.length;
  expect(await reloading(page, () => call(page, 'addWallet'))).toBe('setup');
  await expect.poll(() => stub.polls.length, { timeout: LOAD_TIMEOUT }).toBe(polls + 1);
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await page.locator('[data-test=import-wallet]').fill(B.words);
  await page.getByRole('button', { name: 'Continue' }).click(); // its check reads B's file: the run is let go of it
  const reset = page.locator('[data-test=already-reset]').filter({ visible: true });
  await expect(reset).toBeVisible({ timeout: LOAD_TIMEOUT });
  // that run ends, and another, asked by the door, holds B's file again: only the open's own letting go frees it
  release();
  await expect.poll(async () => (await call(page, 'status')).daily.running, { timeout: LOAD_TIMEOUT }).toBe(false);
  await forgetTheDay();
  release = stub.hold('batch');
  await page.evaluate(() => { window.ran = window.satori.runDaily(); });
  await expect.poll(() => stub.polls.length, { timeout: LOAD_TIMEOUT }).toBe(polls + 2);
  await reset.click();
  await expect(page.locator('[data-test=reset-panel]')).toHaveAttribute('data-open', 'true', { timeout: LOAD_TIMEOUT });
  expect((await call(page, 'status')).wallet).toBe(B.ethAddress);
  release();
  expect(errors).toEqual([]);
});

test('a wallet already here, its file held by the run: Setup still reads what kind it is', async ({ context, page }) => {
  test.setTimeout(240_000);
  const { chain, stub, errors } = await standIns(context, page);
  await installWallet(context, fakeWallet({ key: `0x${'3c'.repeat(32)}`, transport: chain.rpc.transport }));
  const connect = async () => { await call(page, 'connectWallets'); return call(page, 'connect', 'test.wallet'); };

  // A in use; B, a connected wallet (no passphrase: its words are in its wallet app), in the list and not open
  stub.batch = batchAt(T0);
  expect(await openApp(page)).toBe('setup');
  await call(page, 'setup', { passphrase: PASS, walletWords: A.words });
  await polled(page);
  expect(await reloading(page, () => call(page, 'addWallet'))).toBe('setup');
  stub.batch = [];
  await connect();
  await polled(page);
  expect(await reloading(page, () => call(page, 'switchWallet', 1))).toBe('home');
  await polled(page);

  // a third wallet's Setup, the run held at B's poll; B's wallet app connected again there
  await tellDaily(context);
  await seed(page, 10);
  stub.batch = batchAt(T0 + 3600);
  const release = stub.hold('batch');
  const polls = stub.polls.length;
  expect(await reloading(page, () => call(page, 'addWallet'))).toBe('setup');
  await expect.poll(() => stub.polls.length, { timeout: LOAD_TIMEOUT }).toBe(polls + 1);
  // a connected wallet is told to switch, nothing of a passphrase it has none of
  await expect(connect()).rejects.toThrow(/already in this app: switch to it\.(?! If)/);
  release();
  expect(errors).toEqual([]);
});

/** What the call answers, or 'no answer' after 10 s: a door that hangs is a failure, not a test that times out. */
const answer = (page, fn, ...args) => page.evaluate(([f, a]) => Promise.race([window.satori[f](...a),
  new Promise((r) => { setTimeout(r, 10_000, 'no answer'); })]), [fn, args]);

test("window.satori's door: the run on Setup, a failed one's wait, a second page answered at once, off", async ({ context, page }) => {
  test.setTimeout(240_000);
  const { stub, errors } = await standIns(context, page);
  await twoWallets(page, stub);
  await tellDaily(context);

  // as the phone app's job calls it, on a page just loaded: the neuron not up yet, its register held
  await seed(page, 10); // since then the open wallet has sent; B has found no stream to send
  const release = stub.hold('register');
  const registers = stub.registered.length;
  await page.reload();
  await page.evaluate(() => { window.ran = window.satori.runDaily(); });
  await expect.poll(() => stub.registered.length, { timeout: LOAD_TIMEOUT }).toBe(registers + 1);
  await page.waitForTimeout(2000);
  expect((await record(page)).run).toBeUndefined(); // the run has not begun: the neuron's start comes first
  release();
  expect(await page.evaluate(() => window.ran)).toMatchObject({ ran: true, left: 0, wallets: [{ id: 1, done: true }, { id: 2, done: true }] });
  expect(stub.registered.length).toBe(registers + 2); // the page's own, once, and B's in the run

  // a third wallet's Setup: no neuron runs in this page, A and B are both run from their files
  expect(await reloading(page, () => call(page, 'addWallet'))).toBe('setup');
  await seed(page, 10); // since then A has sent, B not
  stub.batch = batchAt(T0 + 3600);
  stub.fail = [400]; // the Service refuses B's predictions, once
  const at = Date.now() / 1000;
  expect(await call(page, 'runDaily')).toMatchObject({ ran: true, left: 1, wallets: [
    { id: 1, offchain: { state: 'sent' }, done: true },
    { id: 2, offchain: { state: 'not', retry: true }, done: true },
  ] });
  expect(await call(page, 'runDaily')).toEqual({ ran: false, why: 'waiting to try again' });
  const { daily } = await call(page, 'status');
  expect(daily).toMatchObject({ on: true, due: true, running: false, last: { left: 1 } });
  expect(daily.next).toBeGreaterThan(at + 110);
  expect(daily.next).toBeLessThan(Date.now() / 1000 + 125);

  // another page of this browser: the first holds the neuron, and the second is told so, not held till it closes
  const other = await context.newPage();
  await other.goto('/');
  expect(await answer(other, 'runDaily')).toEqual({ ran: false, why: 'Satori is open in another page' });
  await expect(answer(other, 'setDaily', false)).rejects.toThrow('open in another page');
  expect((await call(other, 'status')).daily).toMatchObject({ on: true, last: { left: 1 } });
  await other.close();

  expect(await call(page, 'setDaily', false)).toMatchObject({ on: false, due: false, next: null });
  expect(await call(page, 'runDaily')).toEqual({ ran: false, why: 'off' });
  expect(errors).toEqual([]);
});

// one wallet has no list: what says whose the last run is, where the page knows no address
test('one wallet and no list: a second page, which reads no keys, still reports its last run', async ({ context, page }) => {
  test.setTimeout(240_000);
  const { errors } = await standIns(context, page);
  expect(await openApp(page)).toBe('setup');
  await call(page, 'setup', { passphrase: PASS, walletWords: A.words });
  await polled(page);
  await tellDaily(context);
  await seed(page, 10);
  await reload(page);
  await ranToday(page);
  const other = await context.newPage(); // the first page holds the neuron
  await other.goto('/');
  expect((await call(other, 'status')).daily.last).toMatchObject({ left: 0, wallets: [{ id: 1, address: A.ethAddress }] });
  expect(errors).toEqual([]);
});

/** A way to the test relay (:7781) that can be shut: a socket that comes while it is shut waits for open(). */
async function wayToRelay() {
  let shut = false;
  const waiting = [];
  const sockets = new Set();
  const join = (from) => {
    const to = net.connect(7781, '127.0.0.1');
    sockets.add(to);
    to.on('error', () => from.destroy());
    from.pipe(to).pipe(from);
  };
  const server = net.createServer((from) => {
    sockets.add(from);
    from.on('error', () => {});
    if (shut) waiting.push(from);
    else join(from);
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return {
    url: `ws://localhost:${server.address().port}`,
    shut() { shut = true; },
    open() { shut = false; waiting.splice(0).forEach(join); },
    close() { for (const x of sockets) x.destroy(); server.close(); },
  };
}

test("runDaily() answers once the open wallet's sends to the relays are out; a relay that never opens never fails the run", async ({ context, page }) => {
  test.setTimeout(240_000);
  const { stub, errors } = await standIns(context, page);
  const way = await wayToRelay();
  expect(await openApp(page)).toBe('setup');
  await call(page, 'setup', { passphrase: PASS, walletWords: A.words });
  await polled(page); // no stream: nothing sent yet
  await call(page, 'setRelays', { relays: [way.url] });
  const me = (await call(page, 'status')).nostr.pubkey;
  const reader = createRelay(RELAY, { WebSocket });
  reader.connect();
  const since = Math.floor(Date.now() / 1000);
  const onRelay = async () => (await reader.fetch([{ kinds: [34601], authors: [me], since }]))
    .map((e) => e.tags.find((t) => t[0] === 'd')[1]).sort();

  // the page's own start makes the day's run and sends, with no relay open yet, as on a page the phone app just loaded
  await tellDaily(context);
  await seed(page, 10);
  way.shut();
  stub.batch = batchAt(T0 + 3600);
  await reload(page);
  await ranToday(page);
  await page.evaluate(() => { window.ran = window.satori.runDaily(); });
  expect(await page.evaluate(() => Promise.race([window.ran, new Promise((r) => { setTimeout(r, 3000, 'waiting'); })]))).toBe('waiting');
  way.open();
  expect(await page.evaluate(() => window.ran)).toEqual({ ran: false, why: 'not due' });
  expect(await onRelay()).toEqual(['bitcoin_pred', 'eth_pred']);

  // the relay never opens: the answer comes all the same, and the run has nothing left
  way.shut();
  await reload(page);
  await polled(page);
  stub.batch = batchAt(T0 + 7200);
  expect((await call(page, 'poll')).submit.successful).toBe(2);
  await seed(page, 10);
  const t0 = Date.now();
  expect(await call(page, 'runDaily')).toMatchObject({ ran: true, left: 0, wallets: [{ id: 1, offchain: { state: 'sent' }, done: true }] });
  expect(Date.now() - t0).toBeGreaterThan(5000); // it waited for the send, as far as the bound
  reader.close();
  way.close();
  expect(errors).toEqual([]);
});
