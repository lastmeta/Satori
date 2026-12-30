// The app in Chrome against a stub central (the dev server's default,
// central2, routed here; prod is blocked): create (alias + wallet) with a
// non-Latin passphrase → register → Poll now: observations in, predictions out
// → reload keeps the schedule → Unlock/Lock, backup (words, keys, the Nostr
// key); Dockerized Neuron import (a wallet mismatch; a short Docker password
// asks for a new passphrase); words restore; the agent API.
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { secretFromWords, publicKey, evmAddress, wordsOf } from '../src/keys/keys.js';
import { verifyMessage } from 'viem';
import { nostrPubkey } from '../src/nostr/event.js';
import { keysFromWallet } from '../src/keys/derive.js';
import { bytesToHex } from '@noble/hashes/utils';
import { forecast, STEP_S } from '../src/engine/index.js';
import { runModels } from '../src/engine/evolve.js';
import { openApp, reloadApp, polled, LOAD_TIMEOUT } from './load.js';
import { stubCentral as stubAt, CENTRAL } from './stub.js';
import { dropDeviceKey } from './opfs.js';
import { KEY_GONE } from '../src/keys/atrest.js';

const fx = JSON.parse(readFileSync(new URL('../test/fixtures/alias-parity.json', import.meta.url)));
const { profiles } = JSON.parse(readFileSync(new URL('../test/fixtures/profiles.json', import.meta.url)));
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
const PASS = '密码 correct horse 🔑'; // any Unicode (docs/design/keys.md)
const ADDRESS = /^0x[0-9a-fA-F]{40}$/; // a Base address: the only one shown
const hex = (h) => Uint8Array.from(h.match(/../g), (b) => parseInt(b, 16));
const T0 = Math.floor(Date.now() / 1000) - 3600;

const entry = (uuid, name, at, value) => ({
  id: 1, observed_at: `${at}.6204007`, value, hash: '', stream_id: 1,
  stream: { id: 1, uuid, name, author: null, secondary: null, target: null, meta: null, description: null },
  ts: new Date(at * 1000).toISOString().slice(0, -1), stream_uuid: uuid,
});
const BATCH = [entry('u-btc', 'bitcoin', T0, '67000.5'), entry('u-eth', 'eth', T0, '2500.0')];

/** The stub central (e2e/stub.js) on `url`, serving BATCH. */
async function stubCentral(context, url) {
  const stub = await stubAt(context, { url });
  stub.batch = BATCH;
  return stub;
}

const visible = (loc) => loc.filter({ visible: true });
const status = (page) => page.evaluate(() => window.satori.status());
/** Show a tab (Home · Streams · Wallet · Settings), as the nav does. */
/** Show a tab; 'streams': the Service Streams card, on the Service page, opened (folded by default). */
const go = async (page, tab) => {
  await page.evaluate((t) => window.satori.go(t), tab === 'streams' ? 'service' : tab);
  if (tab === 'streams') await page.evaluate(() => { document.querySelector('[data-test=streams]').open = true; });
};
/** A stream's row by its name (another row's Model column may name it as a companion). */
const row = (page, name) => page.locator('[data-test=stream]').filter({ has: page.locator('.sname', { hasText: new RegExp(`^${name}$`) }) });

test('create (a non-Latin passphrase), register, the first poll at once, reload keeps the schedule, unlock, backup, lock, one tab', async ({ context, page }) => {
  const stub = await stubCentral(context);
  await context.addInitScript(() => {
    window.violations = [];
    document.addEventListener('securitypolicyviolation', (e) => window.violations.push(`${e.violatedDirective} ${e.blockedURI}`));
  });

  // Setup: create, the wallet's words, confirm three, passphrase.
  await openApp(page);
  await page.getByRole('button', { name: 'Create a wallet' }).click();
  const words = await visible(page.locator('ol.words li')).allTextContents();
  expect(words).toHaveLength(24);
  const walletPub = publicKey(secretFromWords(words.join(' ')));
  const walletAddress = evmAddress(walletPub);
  await page.getByRole('button', { name: 'I wrote them down' }).click();
  for (const input of await visible(page.getByLabel(/^Word #\d+/)).all()) {
    const n = Number((await input.evaluate((el) => el.closest('label').textContent)).match(/#(\d+)/)[1]);
    await input.fill(words[n - 1]);
  }
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('Latin-1')).toHaveCount(0);
  await visible(page.getByLabel('Passphrase', { exact: true })).fill('密码密码'); // 4 characters
  await page.getByLabel('Repeat passphrase').fill('密码密码');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'at least 8 characters' })).toBeVisible();
  await visible(page.getByLabel('Passphrase', { exact: true })).fill(PASS);
  await page.getByLabel('Repeat passphrase').fill(PASS);
  await page.getByRole('button', { name: 'Create', exact: true }).click();

  // Home: two Base addresses, the wallet locked, registered with central2 (headers only, no token).
  const idAddr = page.locator('[data-test=alias]');
  const walletAddr = page.locator('[data-test=wallet]');
  await expect(idAddr).toHaveText(ADDRESS, { timeout: LOAD_TIMEOUT }); // the wallet's encryption, then the neuron starts
  await expect.poll(() => page.evaluate(() => document.body.dataset.screen)).toBe('home'); // was 'setup': kept current
  await expect(walletAddr).toHaveText(walletAddress);
  const alias = await idAddr.textContent();
  expect(alias).not.toBe(walletAddress);
  await expect(page.locator('[data-test=wallet-state]')).toHaveText('Locked');
  await expect(page.locator('[data-test=central-url]')).toHaveText(CENTRAL);
  await expect(page.locator('[data-test=registered]')).toHaveText('Yes · peer 7');
  await expect(page.locator('[data-test=mismatch]')).toBeHidden();
  expect(stub.registered).toHaveLength(1);
  const reg = stub.registered[0];
  expect(reg['alias-pubkey']).toMatch(/^0[23][0-9a-f]{64}$/);
  expect(evmAddress(reg['alias-pubkey'])).toBe(alias);
  expect(reg.proven).toBe(true); // the alias's own signature of a fresh challenge (central's alias_proof)
  // the wallet's link to the alias, signed by the wallet (docs/design/wallets.md)
  const link = Buffer.from(reg['wallet-link'], 'base64').toString('utf8');
  expect(link).toMatch(new RegExp(`^Satori: link this alias to my wallet\nalias: ${alias}\nwallet: ${walletAddress}\nissued: \\d+$`));
  expect(await verifyMessage({ address: walletAddress, message: link, signature: reg['wallet-signature'] })).toBe(true);
  // the build's version: browser-<package version>+<git short sha>, stamped by vite.config.js (the dev server's at its start)
  expect(reg['neuron-version']).toMatch(new RegExp(`^browser-${version.replaceAll('.', '\\.')}\\+[0-9a-f]{7,}$`));
  expect((await status(page)).version).toBe(reg['neuron-version']);
  await expect(page.locator('[data-test=version]')).toHaveText(`Version ${reg['neuron-version']}`);
  expect(reg.authorization).toBeUndefined();

  // The first poll runs at once, right after register (no 5–30 min wait, no Poll now): two streams stored,
  // forecast, sent after an alias-signed login.
  await go(page, 'streams');
  await expect(page).toHaveURL(/#service$/);
  await expect(page.locator('[data-test=last-submit]')).toContainText('2 of 2 accepted');
  expect(stub.polls).toEqual([1]); // one poll, after the register
  await expect(page.locator('[data-test=last-poll]')).toContainText('2 streams, 2 new, 2 predicted');
  await expect(page.locator('[data-test=pending]')).toHaveText('0');
  await expect(page.locator('[data-test=stream]')).toHaveCount(2);
  const btc = row(page, 'bitcoin');
  await expect(btc.locator('[data-test=obs]')).toHaveText('67,000.50');
  await btc.locator('.sname').click(); // the forecast in 12 h and the model are in its detail, under the row
  await expect(btc.locator('[data-test=t1]')).toHaveText('67,000.50');
  await expect(btc.locator('[data-test=t2]')).toHaveText('67,000.50');
  await expect(btc.locator('[data-test=status]')).toHaveText('Sent');
  // the poll's, the reward address's read and the worker pool's (the Service page reads both when it opens)
  await expect.poll(() => stub.logins.length).toBe(3);
  const { message } = stub.logins[0];
  expect(stub.logins[0]).toMatchObject({ ok: true, message: expect.stringMatching(/^c-\d+$/), 'alias-pubkey': reg['alias-pubkey'] });
  expect(stub.logins[0].signature).toMatch(/^0x[0-9a-f]{128}1[bc]$/); // EIP-191: r ‖ s ‖ v, v 27/28
  expect(await verifyMessage({ address: alias, message, signature: stub.logins[0].signature })).toBe(true);
  const [items] = stub.batches;
  expect(items.map((i) => [i.stream_uuid, i.stream_name, i.value, i.t1_value]))
    .toEqual([['u-btc', 'bitcoin', '67000.5', '67000.5'], ['u-eth', 'eth', '2500', '2500']]);
  for (const i of items) {
    expect(Math.abs(Number(i.observed_at) - Date.now() / 1000)).toBeLessThan(60);
    expect(i.hash).toBe(createHash('sha256').update(i.value + i.observed_at).digest('hex').slice(0, 16));
  }
  const after = await status(page);
  expect(after.central.nextPoll - after.central.lastPoll.at).toBeCloseTo(11 * 3600, -1);

  // Second tab: told to use the first one, and waiting for it (the test after this one: it takes over).
  const other = await context.newPage();
  expect(await openApp(other)).toBe('elsewhere');
  await expect(other.getByText('Satori is open in another tab')).toBeVisible();
  await expect(other.getByText('This tab takes over when that one closes.')).toBeVisible();
  await other.close();

  // Reload: running at once with no passphrase; registered again; the schedule and the data are kept; the tab too.
  await reloadApp(page);
  await expect(page.locator('[data-test=service-tab]')).toBeVisible();
  await expect(idAddr).toHaveText(alias);
  await expect(page.locator('[data-test=registered]')).toHaveText('Yes · peer 7');
  expect(stub.registered).toHaveLength(2);
  await expect.poll(async () => (await status(page)).central.nextPoll).toBe(after.central.nextPoll);
  expect(stub.polls).toEqual([1]); // not due yet: it waits
  await expect(page.locator('[data-test=stream]')).toHaveCount(2);
  await expect(page.locator('[data-test=last-submit]')).toContainText('2 of 2 accepted');
  await expect(page.locator('[data-test=wallet-state]')).toHaveText('Locked');
  await expect(page.getByRole('button', { name: 'Lock', exact: true })).toBeHidden();

  // Unlock (Settings, Keys): wrong passphrase refused, then the wallet opens.
  await go(page, 'settings');
  const pass = page.getByLabel('Wallet passphrase', { exact: true });
  await pass.fill('wrong passphrase');
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Wrong passphrase' })).toBeVisible();
  await pass.fill(PASS);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page.locator('[data-test=wallet-state]')).toHaveText('Unlocked');
  await expect(page.locator('[data-test=lock-in]')).toHaveText('Locks in 5 min'); // it locks on its own (src/keys/autolock.js)

  // Backup: the passphrase each time, unlocked or not (docs/design/keys.md#backup). The wallet's words are the ones from
  // setup; the alias's are its own; each private key is its address's; the Nostr key (random, not from the words) as
  // nsec and hex. Nothing to download.
  await expect(page.getByRole('button', { name: /^Download/ })).toHaveCount(0);
  const askBackup = page.getByLabel('Wallet passphrase to show the backup');
  const showBackup = async (name, passphrase = PASS) => {
    await page.getByRole('button', { name }).click();
    await askBackup.fill(passphrase);
    await page.locator('[data-test=backup-prompt]').getByRole('button', { name: 'Show' }).click();
  };
  await showBackup('Wallet words', 'not the passphrase');
  await expect(page.locator('[data-test=backup-prompt] [role=alert]')).toHaveText('Wrong passphrase');
  await expect(visible(page.locator('ol.words li'))).toHaveCount(0);
  await askBackup.fill(PASS);
  await page.locator('[data-test=backup-prompt]').getByRole('button', { name: 'Show' }).click();
  await expect(visible(page.locator('ol.words li'))).toHaveText(words);
  await expect(page.locator('[data-test=backup-prompt]')).toBeHidden();
  const key = page.locator('[data-test=backup-key]');
  await expect(key).toHaveText(/^0x[0-9a-f]{64}$/);
  expect(evmAddress(publicKey(hex((await key.textContent()).slice(2))))).toBe(walletAddress);
  // the alias's and the Nostr key's too, derived from the wallet (docs/design/wallets.md#derived-keys)
  await expect(page.locator('[data-test=keys-note]')).toHaveText(/derived from your wallet: no need to back them up/);
  await expect(page.locator('[data-test=restore-card]')).toBeHidden(); // a connected wallet's alone: these come from the words
  const walletKey = await key.textContent();
  await showBackup('Alias key');
  const aliasKey = key;
  await expect(aliasKey).not.toHaveText(walletKey);
  await expect(aliasKey).toHaveText(/^0x[0-9a-f]{64}$/);
  const idWords = await visible(page.locator('ol.words li')).allTextContents();
  expect(idWords).toHaveLength(24);
  expect(idWords).not.toEqual(words);
  const idSecret = hex((await aliasKey.textContent()).slice(2));
  expect(wordsOf(idSecret)).toBe(idWords.join(' '));
  expect(publicKey(idSecret)).toBe(reg['alias-pubkey']);
  expect(bytesToHex(idSecret)).toBe(bytesToHex(keysFromWallet(secretFromWords(words.join(' '))).alias)); // the wallet's own
  await showBackup('Nostr key');
  await expect(visible(page.locator('ol.words li'))).toHaveCount(0);
  await expect(key).toHaveText(/^nsec1[02-9ac-hj-np-z]{58}$/);
  const nostrHex = await page.locator('[data-test=backup-hex]').textContent();
  expect(nostrPubkey(nostrHex)).toBe(reg['nostr-pubkey']);

  // Lock: the wallet and the backup are gone (showing it again asks for the passphrase, in place, as it always does); the
  // neuron still polls and submits.
  await page.getByRole('button', { name: 'Lock', exact: true }).click();
  await expect(page.locator('[data-test=wallet-state]')).toHaveText('Locked');
  await expect(page.locator('[data-test=lock-in]')).toBeHidden();
  await expect(visible(page.locator('ol.words li'))).toHaveCount(0);
  // nothing of the backup is left in the page, hidden or not: every word slot and key blanked in place
  const leftover = () => page.evaluate(() => [...document.querySelectorAll('ol.words li, [data-test$=backup-key], [data-test$=backup-hex]')]
    .map((el) => el.textContent).join(''));
  expect(await leftover()).toBe('');
  await page.getByRole('button', { name: 'Wallet words' }).click();
  await expect(askBackup).toBeVisible();
  await page.locator('[data-test=backup-prompt]').getByRole('button', { name: 'Cancel' }).click();
  await expect(askBackup).toBeHidden();
  // locked, the passphrase alone shows it (it is asked each time anyway); Hide
  await showBackup('Wallet words');
  await expect(visible(page.locator('ol.words li'))).toHaveText(words);
  await expect(page.locator('[data-test=wallet-state]')).toHaveText('Locked'); // shown, not unlocked
  await page.evaluate(() => { window.shown = [...document.querySelectorAll('#settings-backup ol.words li')]; });
  await page.getByRole('button', { name: 'Hide' }).click();
  await expect(visible(page.locator('ol.words li'))).toHaveCount(0);
  expect(await leftover()).toBe('');
  // the very elements that showed the words are blank, not set aside somewhere with their text (ArrowJS reuses a list's)
  expect(await page.evaluate(() => window.shown.map((li) => li.textContent).join(''))).toBe('');
  stub.batch = [entry('u-btc', 'bitcoin', T0 + 3600, '67100.5'), BATCH[1]];
  await go(page, 'streams');
  await page.locator('[data-test=poll-now]').click();
  await expect(page.locator('[data-test=last-poll]')).toContainText('2 streams, 1 new, 1 predicted');
  if (await btc.locator('[data-test=stream-detail]').count() === 0) await btc.locator('.sname').click();
  await expect(btc.locator('[data-test=t1]')).toHaveText('67,100.50'); // two observations: naive, the last value
  await expect(btc.locator('[data-test=t2]')).toHaveText('67,100.50');
  await expect(btc.locator('[data-test=model]')).toHaveText('naive · spec +eth'); // its bvar spec waits for aligned history
  expect(stub.batches).toHaveLength(2);
  await go(page, 'home');
  await expect(page.locator('[data-test=health-title]')).toHaveText(/^Predict(ed|ing)$/);

  expect(stub.prod).toEqual([]);
  expect(await page.evaluate(() => window.violations)).toEqual([]);

  // What is stored: this app's record, the wallet sealed (PBKDF2-SHA256 600,000, AES-256-GCM), the alias and the Nostr key
  // sealed with this browser's own key (docs/design/keys.md#at-rest), nothing of Docker's.
  await page.goto('/e2e/store/'); // the app's tab is gone: its database can be read
  const { value: keys } = await page.evaluate(() => window.probe({ cmd: 'app-meta', key: 'keys' }));
  expect(keys).toMatchObject({ v: 1, from: 'wallet', sealed: { iv: expect.any(String), data: expect.any(String) },
    wallet: { pubkey: walletPub, kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: 600_000 }, cipher: { name: 'AES-GCM' } } });
  expect(keys).not.toHaveProperty('alias');
  expect(JSON.stringify(keys)).not.toContain(Buffer.from(idSecret).toString('hex'));
  expect(JSON.stringify(keys)).not.toContain(nostrHex);
  expect(Object.keys(keys.wallet).sort()).toEqual(['cipher', 'data', 'kdf', 'pubkey']);
});

test('a second tab waits, and becomes the neuron when the first closes: no reload; it polls (docs/design/pwa.md#one-neuron)', async ({ context, page }) => {
  const stub = await stubCentral(context, CENTRAL);
  await openApp(page);
  await page.evaluate((p) => window.satori.setup({ passphrase: p }), PASS);
  await polled(page);
  const other = await context.newPage();
  expect(await openApp(other)).toBe('elsewhere');
  await page.close(); // the leader goes: its lock is let go, and the waiting tab's request is granted
  await expect(other.locator('body')).toHaveAttribute('data-screen', 'home', { timeout: LOAD_TIMEOUT });
  await expect(other.getByText('Satori is open in another tab')).toBeHidden();
  const before = stub.polls.length;
  const r = await other.evaluate(() => window.satori.poll());
  expect(r.poll).toMatchObject({ streams: 2 });
  expect(r.poll.error).toBeUndefined();
  expect(stub.polls.length).toBe(before + 1);
  expect((await other.evaluate(() => window.satori.status())).alias).toMatch(ADDRESS);
});

test('agent API: poll, dedupe, a kept queue resent, the central URL setting', async ({ context, page }) => {
  const stub = await stubCentral(context);
  const elsewhere = await stubCentral(context, 'https://central.test');
  const v = fx.vectors[2];
  await openApp(page);
  await expect(page.getByRole('button', { name: 'Create a wallet' })).toBeVisible();
  await expect(page.evaluate(() => window.satori.poll())).rejects.toThrow(/Set up first/);
  const s0 = await page.evaluate((w) => {
    const { setup } = window.satori; // destructured: no `this`
    return setup({ passphrase: 'pass phrase', walletWords: w });
  }, v.words);
  expect(s0).toMatchObject({ screen: 'home', wallet: v.ethAddress, unlocked: false });
  expect(s0.alias).toMatch(ADDRESS);
  expect(s0.central).toMatchObject({ url: CENTRAL });
  await expect.poll(async () => (await status(page)).central.registration?.ok).toBe(true);
  const registration = (await status(page)).central.registration;
  expect(registration).toMatchObject({ peer_id: 7, wallet: v.ethAddress, wallet_address: v.ethAddress, walletLinkError: null, walletMismatch: false });
  await expect(page.evaluate(() => window.satori.setup({ passphrase: 'short' }))).rejects.toThrow(/already set up/i);

  const poll = () => page.evaluate(() => window.satori.poll());
  const first = await polled(page); // at once after register
  expect(first.lastPoll).toMatchObject({ streams: 2, new: 2, predicted: 2 });
  expect(first.lastSubmit).toMatchObject({ total_submitted: 2, successful: 2 });
  // The same batch again: nothing new, nothing sent.
  expect(await poll()).toMatchObject({ poll: { streams: 2, new: 0, predicted: 0 }, submit: null });
  expect(stub.batches).toHaveLength(1);

  // A new bitcoin row; central fails the batch: the prediction is kept.
  stub.batch = [entry('u-btc', 'bitcoin', T0 + 60, '67001.5'), BATCH[1]];
  stub.fail.push(500, 500); // a 5xx is resent once
  const r3 = await poll();
  expect(r3.poll).toMatchObject({ new: 1, predicted: 1 });
  expect(r3.submit.error).toBe('Satori Service 500: boom');
  expect((await status(page)).central.pending).toBe(1);
  await expect(page.locator('[data-test=pending]')).toHaveText('1');
  await expect(row(page, 'bitcoin').locator('[data-test=status]')).toHaveText('Pending');
  await expect(page.locator('[data-test=last-submit]')).toContainText('kept for the next poll');

  // A 401 on the batch: one fresh login and one retry; the kept prediction goes with the next poll.
  stub.fail.push(401);
  const r4 = await poll();
  expect(r4).toMatchObject({ poll: { new: 0 }, submit: { successful: 1 } });
  expect(stub.batches.at(-1)).toEqual([expect.objectContaining({ stream_uuid: 'u-btc', value: '67001.5', t1_value: '67001.5' })]);
  expect((await status(page)).central.pending).toBe(0);
  const preds = await page.evaluate(() => window.satori.predictions('bitcoin'));
  expect(preds.map((p) => [p.status, p.t1])).toEqual([['sent', 67001.5], ['sent', 67000.5]]);
  expect(preds[0]).toMatchObject({ stream_uuid: 'u-btc', name: 'bitcoin', model: 'naive', phi: null, weight: null,
    hash: stub.batches.at(-1)[0].hash });
  const streams = await page.evaluate(() => window.satori.streams());
  expect(streams.map((s) => [s.name, s.observations, s.obs_value])).toEqual([['bitcoin', 2, 67001.5], ['eth', 1, 2500]]);

  // The engine: naive until a stream has 8 buckets of 12 h, then bar1, with the same numbers as in node.
  const ZIG = [67100.5, 67000.5, 67200.5, 67100.5, 67300.5, 67200.5, 67400.5];
  await go(page, 'streams');
  await row(page, 'bitcoin').locator('.sname').click(); // its model is in its detail, under the row
  for (const [k, value] of ZIG.entries()) {
    stub.batch = [entry('u-btc', 'bitcoin', T0 + (k + 1) * STEP_S, String(value)), BATCH[1]];
    expect((await poll()).poll).toMatchObject({ new: 1, predicted: 1 });
    if (k === 0) await expect(row(page, 'bitcoin').locator('[data-test=model]')).toHaveText('naive · spec +eth');
  }
  const [bar1] = await page.evaluate(() => window.satori.predictions('bitcoin', 1));
  const history = [[T0, 67000.5], [T0 + 60, 67001.5], ...ZIG.map((v, k) => [T0 + (k + 1) * STEP_S, v])];
  const expected = forecast(history.map(([ts, value]) => ({ ts, value })));
  expect(bar1).toMatchObject({ model: 'bar1', t1: expected.t1, t2: expected.t2, phi: expected.phi, weight: expected.weight });
  expect(bar1.t2).not.toBe(67400.5);
  expect(stub.batches.at(-1)).toEqual([expect.objectContaining({ value: String(expected.t2), t1_value: String(expected.t1) })]);
  await expect(row(page, 'bitcoin').locator('[data-test=model]')).toHaveText('bar1 · spec +eth'); // eth has one row: bar1
  await expect(row(page, 'bitcoin').locator('[data-test=model]')).toHaveAttribute('title', /^Bayesian AR\(1\) on 12 h returns · φ /);

  // The central URL: https only; a new one registers at once. Its uuids differ, so the
  // pending queue and the stream list are dropped and refill from it.
  stub.batch = [entry('u-btc', 'bitcoin', T0 + (ZIG.length + 1) * STEP_S, '67005.5'), BATCH[1]]; // newer than its latest: predicted
  stub.fail.push(500, 500);
  expect((await poll()).submit.error).toBe('Satori Service 500: boom');
  await expect(page.evaluate(() => window.satori.setCentral('http://central.test'))).rejects.toThrow(/https:\/\//);
  expect((await status(page)).central.pending).toBe(1); // a refused URL changes nothing
  elsewhere.batch = [{ ...entry('u-btc-2', 'bitcoin', T0 + 120, '67005.5'), stream: { uuid: 'u-btc-2', name: 'bitcoin', meta: '{"unit":"USD"}' } }];
  elsewhere.noWalletAddress = true; // a central without wallet_address: unknown, no mismatch
  const c = await page.evaluate(() => window.satori.setCentral('https://central.test/'));
  expect(c).toMatchObject({ url: 'https://central.test', registration: { ok: true, peer_id: 7, wallet: v.ethAddress, wallet_address: null,
    walletLinkError: null, walletMismatch: null }, pending: 0, lastPoll: null, lastSubmit: null });
  expect((await page.evaluate(() => window.satori.health())).reasons.map((r) => r.id)).not.toContain('wallet-mismatch');
  await expect(page.locator('[data-test=mismatch]')).toHaveText('');
  expect(elsewhere.registered).toHaveLength(1);
  await expect(page.locator('[data-test=central-url]')).toHaveText('https://central.test');
  expect(await page.evaluate(() => window.satori.streams())).toEqual([]);
  await expect(page.locator('[data-test=stream]')).toHaveCount(0);
  expect((await poll()).submit).toMatchObject({ successful: 1 });
  expect(elsewhere.batches).toEqual([[expect.objectContaining({ stream_uuid: 'u-btc-2' })]]);
  expect(await page.evaluate(() => window.satori.streams())).toMatchObject([{ uuid: 'u-btc-2', meta: { unit: 'USD' } }]);
  expect((await page.evaluate(() => window.satori.setCentral(''))).url).toBe(CENTRAL);
  expect(await page.evaluate(() => window.satori.streams())).toEqual([]);
  // each change is noted on Home for 24 h (health().notices) and in the feed; a save of the same URL is none
  await page.evaluate(() => window.satori.setCentral(''));
  expect((await page.evaluate(() => window.satori.health())).notices.map((n) => n.text)).toEqual([
    `Satori Service address changed to the default, ${CENTRAL}`, 'Satori Service address changed to https://central.test']);
  await expect(page.locator('[data-test=notice-line]').first()).toContainText(`Satori Service address changed to the default, ${CENTRAL}`);

  // A poll still running when the URL changes: its rows land before the reset, never after it.
  stub.batch = [entry('u-late', 'late', T0 + 180, '1.5')];
  stub.delayMs = 1500;
  await page.evaluate(() => void window.satori.poll());
  await expect.poll(async () => (await status(page)).central.polling).toBe(true);
  await page.evaluate(() => window.satori.setCentral('https://central.test'));
  await expect.poll(async () => (await status(page)).central.polling).toBe(false);
  stub.delayMs = 0;
  expect(await page.evaluate(() => window.satori.streams())).toEqual([]);
  expect((await status(page)).central).toMatchObject({ url: 'https://central.test', pending: 0, lastPoll: null });
  await page.evaluate(() => window.satori.setCentral(''));

  // The keys: backup(which, passphrase) of one key or all three, the passphrase each time, unlocked or not; file() is
  // gone (no Docker files are made).
  await expect(page.evaluate(() => window.satori.backup('wallet'))).rejects.toThrow("The wallet's passphrase is needed: it is asked each time.");
  await expect(page.evaluate(() => window.satori.backup('wallet', 'not the passphrase'))).rejects.toThrow(/Wrong passphrase/);
  await expect(page.evaluate(() => window.satori.unlock('nope'))).rejects.toThrow(/Wrong passphrase/);
  // One Unlock at a time, as the UI's: a second while one runs is refused.
  const unlocks = await page.evaluate(() => Promise.allSettled([window.satori.unlock('pass phrase'), window.satori.unlock('pass phrase')])
    .then((all) => all.map((r) => (r.status === 'fulfilled' ? r.value : r.reason.message))));
  expect(unlocks).toEqual([true, 'Busy (unlock). Try again when it is done.']);
  const s1 = await status(page);
  expect(s1.lockAt - Date.now()).toBeGreaterThan(4 * 60_000); // it locks on its own in 5 minutes
  expect(s1.lockAt - Date.now()).toBeLessThanOrEqual(5 * 60_000);
  await expect(page.evaluate(() => window.satori.backup('wallet'))).rejects.toThrow(/passphrase is needed/); // unlocked: still asked
  expect(await page.evaluate(() => window.satori.backup('wallet', 'pass phrase'))).toEqual({ words: v.words, privateKey: `0x${v.entropyHex}` });
  const all = await page.evaluate(() => window.satori.backup(undefined, 'pass phrase'));
  expect(Object.keys(all)).toEqual(['alias', 'wallet', 'nostr', 'retired', 'offchain', 'onchain']);
  expect(all.retired).toEqual([]); // a new wallet's: no earlier keys (Settings › Backup › Earlier keys hidden)
  await expect(page.locator('[data-test=retired-keys]')).toBeHidden();
  expect(evmAddress(publicKey(hex(all.alias.privateKey.slice(2))))).toBe(s0.alias);
  expect(all.nostr).toEqual({ nsec: expect.stringMatching(/^nsec1/), secret: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(nostrPubkey(all.nostr.secret)).toBe((await status(page)).nostr.pubkey);
  expect(await page.evaluate(() => typeof window.satori.file)).toBe('undefined');
  for (const which of ['Wallet', 'wallets', '', 'wallet.yaml']) {
    await expect(page.evaluate((w) => window.satori.backup(w, 'pass phrase'), which)).rejects.toThrow(/'alias', 'wallet', 'nostr', 'retired', 'offchain' or 'onchain'/);
  }
  await page.evaluate(() => window.satori.lock());
  await expect(page.locator('[data-test=wallet-state]')).toHaveText('Locked');
  expect((await status(page)).lockAt).toBe(null);
  expect(stub.prod).toEqual([]);
});

test('central with history: the first poll backfills each stream and forecasts it with bvar (its spec from the alias)', async ({ context, page }) => {
  const stub = await stubAt(context);
  const names = ['bitcoin', 'eth', 'gold'];
  const at = T0 - 3600; // the poll's rows; history ends an hour before
  const price = (i, k) => 100 * (i + 1) * (1 + 0.02 * Math.sin(k / (3 + i)) + 0.0002 * k);
  stub.history = Object.fromEntries(names.map((n, i) => [`u-${n}`,
    Array.from({ length: 600 }, (_, k) => ({ id: k, stream_uuid: `u-${n}`, observed_at: `${at - (600 - k) * 3600}.25`, value: String(price(i, k)),
      ts: '' }))]));
  stub.batch = names.map((n, i) => entry(`u-${n}`, n, at, String(price(i, 600))));
  await openApp(page);
  await page.evaluate(() => window.satori.setup({ passphrase: 'pass phrase' }));
  const { lastPoll } = await polled(page); // at once after register
  expect(stub.polls).toEqual([1]);
  expect(lastPoll).toMatchObject({ streams: 3, new: 3, predicted: 3, engine_ms: expect.any(Number) });
  expect(stub.historyCalls.map((q) => [q.stream_uuid, q.limit])).toEqual(names.map((n) => [`u-${n}`, '1000']));
  const models = await page.evaluate(() => window.satori.models());
  expect(models.map((m) => [m.name, m.model])).toEqual(names.map((n) => [n, 'bvar']));
  // node, from the same history and the alias's pubkey (the specs' seed), makes the same specs and numbers
  const seed = stub.registered[0]['alias-pubkey'];
  const histories = new Map(names.map((n, i) => [`u-${n}`, [...stub.history[`u-${n}`].map((o) => ({ ts: Math.floor(Number(o.observed_at)), value: Number(o.value) })),
    { ts: at, value: price(i, 600) }]]));
  const out = runModels({ fresh: names.map((n) => `u-${n}`), histories, seed });
  for (const m of models) {
    const want = out.specs.get(m.uuid);
    expect(m.spec).toEqual({ ...want.spec, companions: want.spec.companions.map((u) => ({ uuid: u, name: u.slice(2) })) });
    expect([m.score, m.generation, m.accepted]).toEqual([want.score, want.generation, want.accepted]);
    const [p] = await page.evaluate((u) => window.satori.predictions(u, 1), m.uuid);
    const f = out.forecasts.get(m.uuid);
    expect(p).toMatchObject({ model: 'bvar', t1: f.t1, t2: f.t2, phi: f.phi, weight: f.weight });
  }
  expect(stub.batches[0].map((x) => x.value)).toEqual(models.map((m) => String(out.forecasts.get(m.uuid).t2)));
  await go(page, 'streams');
  await row(page, 'gold').locator('.sname').click(); // its detail, under the row: the model, its latest prediction
  const gold = row(page, 'gold').locator('[data-test=model]');
  const spec = models.find((m) => m.name === 'gold').spec;
  await expect(gold).toHaveText(`bvar · ${spec.companions.map((c) => `+${c.name}`).join(' ')}`);
  await expect(gold).toHaveAttribute('title', new RegExp(`^Bayesian VAR\\(1\\) on 12 h steps of this stream with .* · λ1 ${spec.lambda1} · λ2 ${spec.lambda2} · .*generation`));
  await expect(page.locator('[data-test=history]')).toContainText('3 streams, 1,800 rows');
  // the stream's detail: its model in words and its latest prediction
  await expect(page.locator('[data-test=stream-detail]')).toContainText('Bayesian VAR(1)');
  await expect(page.locator('[data-test=stream-prediction]')).toHaveCount(1);
  expect(stub.prod).toEqual([]);
});

test("import Docker files; central pays this wallet's rewards to another Base address: a mismatch shows both; Settings", async ({ context, page }) => {
  const stub = await stubCentral(context);
  stub.otherWallet = fx.vectors[3].ethAddress; // central pays this wallet's rewards to another Base address
  const wallet = fx.vectors[fx.wallets.current.vector];
  const derived = keysFromWallet(hex(wallet.entropyHex)).alias; // its alias, from the wallet (docs/design/wallets.md#derived-keys)
  const alias = { pubkey: publicKey(derived), ethAddress: evmAddress(publicKey(derived)) };
  const file = (name, text) => ({ name, mimeType: 'application/x-yaml', buffer: Buffer.from(text) });

  await openApp(page);
  await page.getByRole('button', { name: 'Import Docker files' }).click();
  // Only the wallet file is asked for; the alias file there is refused, and the message says so.
  await expect(page.getByLabel('Alias file')).toHaveCount(0);
  await page.getByLabel('Wallet file').setInputFiles(file('wallet.yaml', fx.vectors[0].walletYaml));
  await page.getByLabel('Wallet password').fill(fx.wallets.password);
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'not encrypted, so it is the alias file' })).toBeVisible();
  await page.getByLabel('Wallet file').setInputFiles(file('vault.yaml', fx.wallets.current.yaml));
  await page.getByLabel('Wallet password').fill(fx.wallets.wrongPassword);
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'The wallet file: Wrong passphrase' })).toBeVisible({ timeout: 30_000 });
  await page.getByLabel('Wallet password').fill(fx.wallets.password);
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  // the wallet's Base address as the Docker neuron's (satorilib's ethAddress); the alias derived from it
  await expect(page.locator('[data-test=alias]')).toHaveText(alias.ethAddress, { timeout: 30_000 });
  await expect(page.locator('[data-test=wallet]')).toHaveText(wallet.ethAddress);

  // Registered with the keys; central pays this wallet's rewards to another Base address.
  await expect(page.locator('[data-test=registered]')).toHaveText('Yes · peer 7');
  expect(stub.registered[0]).toMatchObject({ 'alias-pubkey': alias.pubkey, 'wallet-signature': expect.stringMatching(/^0x[0-9a-f]{130}$/) });
  await expect(page.locator('[data-test=mismatch]')).toHaveText(
    `Wallet mismatch: the Satori Service pays this wallet's rewards to a different Base address, ${stub.otherWallet}, not this wallet's ${wallet.ethAddress}.`);
  expect((await page.evaluate(() => window.satori.health())).action).toMatchObject({ id: 'wallet-mismatch',
    text: expect.stringContaining(`a different Base address, ${stub.otherWallet}, not this wallet's ${wallet.ethAddress}.`) });

  // Settings: https only; an unreachable central is shown, not thrown.
  await go(page, 'service');
  const url = page.getByLabel('Satori Service address');
  await url.fill('http://central.test');
  await page.locator('#service-central').getByRole('button', { name: 'Save', exact: true }).click(); // the reward address has its own
  await expect(page.getByRole('alert').filter({ hasText: 'https://' })).toBeVisible();
  await context.route('https://down.test/**', (route) => route.abort());
  await url.fill('https://down.test');
  await page.locator('#service-central').getByRole('button', { name: 'Save', exact: true }).click(); // the reward address has its own
  await expect(page.locator('[data-test=central-url]')).toHaveText('https://down.test');
  await expect(page.locator('[data-test=registered]')).toHaveText(/^No: Satori Service unreachable: /);
  await go(page, 'streams');
  await page.locator('[data-test=poll-now]').click();
  await expect(page.locator('[data-test=last-poll]')).toContainText('failed: Satori Service unreachable');
  await go(page, 'service');
  await url.fill('');
  await page.locator('#service-central').getByRole('button', { name: 'Save', exact: true }).click(); // the reward address has its own
  await expect(page.locator('[data-test=central-url]')).toHaveText(CENTRAL);
  await go(page, 'settings');

  // The imported wallet unlocks with the Docker password (reused: 8 characters or more) and shows the same words.
  await page.getByLabel('Wallet passphrase', { exact: true }).fill(fx.wallets.password);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page.locator('[data-test=wallet-state]')).toHaveText('Unlocked');
  await page.getByRole('button', { name: 'Wallet words' }).click();
  await page.getByLabel('Wallet passphrase to show the backup').fill(fx.wallets.password);
  await page.locator('[data-test=backup-prompt]').getByRole('button', { name: 'Show' }).click();
  await expect(visible(page.locator('ol.words li'))).toHaveText(wallet.words.split(' '));
});

test('import: a Docker wallet password under 8 characters asks for a new passphrase, which then unlocks', async ({ context, page }) => {
  await stubCentral(context);
  // Docker files with the password 'pass' (written in satorilib's format by this app's step-2 code, test/fixtures/profiles.json)
  const p = profiles.find((x) => x.label.startsWith('steps 2-4'));
  const file = (name, text) => ({ name, mimeType: 'application/x-yaml', buffer: Buffer.from(text) });
  await openApp(page);
  await page.getByRole('button', { name: 'Import Docker files' }).click();
  await page.getByLabel('Wallet file').setInputFiles(file('vault.yaml', p.meta.vault_yaml));
  await page.getByLabel('Wallet password').fill(p.passphrase);
  await expect(page.getByLabel(/Use it as this app’s passphrase too/)).toBeChecked();
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(page.locator('[data-test=pass-note]')).toHaveText(/wallet password is shorter than 8 characters/, { timeout: 30_000 });
  const NEW = 'новый пароль';
  await visible(page.getByLabel('Passphrase', { exact: true })).fill(NEW);
  await page.getByLabel('Repeat passphrase').fill(NEW);
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  const walletAddress = evmAddress(publicKey(hex(p.expect.wallet)));
  await expect(page.locator('[data-test=wallet]')).toHaveText(walletAddress, { timeout: LOAD_TIMEOUT });
  await expect(page.locator('[data-test=alias]')).toHaveText(evmAddress(publicKey(keysFromWallet(hex(p.expect.wallet)).alias))); // derived
  await expect.poll(() => page.evaluate(() => document.body.dataset.screen)).toBe('home');
  await expect(page.evaluate((x) => window.satori.unlock(x), p.passphrase)).rejects.toThrow(/Wrong passphrase/);
  expect(await page.evaluate((x) => window.satori.unlock(x), NEW)).toBe(true);
  expect((await page.evaluate((x) => window.satori.backup('wallet', x), NEW)).words).toBe(wordsOf(hex(p.expect.wallet)));
});

test('import: the wallet by its private key; its alias and Nostr key derived from it', async ({ context, page }) => {
  await stubCentral(context);
  const v = fx.vectors[0];
  const d = keysFromWallet(hex(v.entropyHex));
  await openApp(page);
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  // Import's own box under that label: Settings' closed form for a forgotten passphrase has the same one
  const wallet = page.getByLabel(/^Wallet: its 12 or 24 words or its private key/).and(page.locator('[data-test=import-wallet]'));
  await wallet.fill('abandon '.repeat(23) + 'art'); // valid words, but key 0
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'The wallet: not 12 or 24 words or a private key.' })).toBeVisible();
  await expect(page.getByLabel(/^Alias/).filter({ visible: true })).toHaveCount(0); // only the wallet is asked for
  await wallet.fill(`0x${v.entropyHex}`); // the private key, as a Base wallet exports it
  await page.getByRole('button', { name: 'Continue' }).click();
  await visible(page.getByLabel('Passphrase', { exact: true })).fill(PASS);
  await page.getByLabel('Repeat passphrase').fill(PASS);
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(page.locator('[data-test=wallet]')).toHaveText(v.ethAddress, { timeout: LOAD_TIMEOUT });
  await expect(page.locator('[data-test=alias]')).toHaveText(evmAddress(publicKey(d.alias)));
  await expect(page.locator('[data-test=nostr-pubkey]')).toHaveText(nostrPubkey(d.nostr));
});

test("this browser's own key gone: the card's Unlock makes the alias and the Nostr key again from the wallet; the record it could not open kept", async ({ context, page }) => {
  await stubCentral(context);
  const v = fx.vectors[0];
  const alias = evmAddress(publicKey(keysFromWallet(hex(v.entropyHex)).alias));
  await openApp(page);
  const s0 = await page.evaluate(([w, p]) => window.satori.setup({ passphrase: p, walletWords: w }), [v.words, PASS]);
  expect([s0.wallet, s0.alias]).toEqual([v.ethAddress, alias]);
  // the alias and the Nostr key sealed with this browser's key (docs/design/keys.md#at-rest); then the key is gone
  await page.goto('/e2e/store/'); // the app's tab is gone: its database can be read
  const { value: sealed } = await page.evaluate(() => window.probe({ cmd: 'app-meta', key: 'keys' }));
  expect(sealed.sealed).toBeTruthy();
  await dropDeviceKey(page);

  // a reload makes another key, which can't open them: the card says so, and the wallet's passphrase makes them again
  expect(await openApp(page)).toBe('fatal');
  await expect(page.locator('[data-test=fatal]')).toHaveText(`The app did not start: ${KEY_GONE}`);
  expect(await page.evaluate(() => window.satori.status().then((s) => s.fatal))).toBe(`The app did not start: ${KEY_GONE}`);
  await expect(page.getByRole('button', { name: 'Import the wallet again' })).toBeVisible(); // the passphrase forgotten
  await expect(page.getByRole('button', { name: 'Reload' })).toBeHidden(); // a reload can't help
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: test.info().outputPath('key-gone.png') });
  expect(await openApp(page)).toBe('fatal');
  const pass = page.getByLabel('Wallet passphrase to make the keys again');
  await pass.fill('not the passphrase');
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Wrong passphrase' })).toBeVisible({ timeout: 30_000 });
  await pass.fill(PASS);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page.locator('[data-test=wallet]')).toHaveText(v.ethAddress, { timeout: LOAD_TIMEOUT });
  await expect(page.locator('[data-test=alias]')).toHaveText(alias);
  expect((await status(page)).fatal).toBe(null);
  expect(await reloadApp(page)).toBe('home'); // sealed with this browser's new key
  expect((await status(page)).alias).toBe(alias);

  // the record it could not open is kept whole beside the new one, never written over
  await page.goto('/e2e/store/');
  const r = await page.evaluate(() => window.probe({ cmd: 'raw', path: 'opfs://satori-mvp.duckdb',
    sql: ["SELECT key, value FROM meta WHERE key LIKE 'keys%' ORDER BY key"] }));
  const rows = r.rows?.[0] ?? [];
  expect(rows.map((x) => x.key), JSON.stringify(r)).toEqual(['keys', expect.stringMatching(/^keys\.unopened-\d{4}-\d\d-\d\dT[\d:.]+Z$/)]);
  expect(JSON.parse(rows[1].value)).toEqual(sealed);
  expect(JSON.parse(rows[0].value).sealed).not.toEqual(sealed.sealed);
});

test("setup: an Evrmore holder's line, its link the video guide: till their own Dec 31 ends, then that it closed, none from February", async ({ context, page }) => {
  await stubCentral(context);
  await page.clock.setFixedTime(new Date(2027, 0, 1).getTime() - 1000);
  await openApp(page);
  const note = page.locator('.setup [data-test=evrmore-note]');
  await expect(note).toHaveText('Held SATORI on Evrmore? Import that wallet by Dec 31, your time, to claim it on Base. '
    + 'After Dec 31, SATORI on a wallet not imported can never be claimed on Base. Once your wallet is imported, there is no '
    + 'deadline to claim. That is what the video means by “no deadline”. Watch how');
  await expect(note.getByRole('link', { name: 'Watch how' })).toHaveAttribute('href', 'https://youtu.be/-q1Mh7W6AZY');
  await page.clock.setFixedTime(new Date(2027, 0, 1));
  await reloadApp(page);
  await expect(note).toHaveText('Held SATORI on Evrmore? Dec 31 was the last day to get a key in. Import that wallet anyway: '
    + 'if its key was known by then (imported, connected, or seen in a send on Evrmore), its SATORI can be claimed, with no '
    + 'deadline. If it was not, there is nothing to claim. Watch how');
  await page.clock.setFixedTime(new Date('2027-02-01T00:00:00Z'));
  await reloadApp(page);
  await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeVisible();
  await expect(note).toHaveCount(0);
});

test("setup: a person can be asked, by the Dec 31 line and under a refused import, and after Dec 31 still", async ({ context, page }) => {
  await stubCentral(context);
  await page.clock.setFixedTime(new Date('2026-12-29T12:00:00Z'));
  await openApp(page);
  const line = "Ask a person on Satori's Discord. Nobody from Satori will ever ask for your words or your passphrase.";
  const invite = 'https://discord.gg/va6FK77R3F';
  const ask = visible(page.locator('.setup [data-test=ask]'));
  await expect(ask).toHaveText(line);
  await expect(ask.getByRole('link', { name: "Satori's Discord" })).toHaveAttribute('href', invite);
  expect(await ask.evaluate((el) => el.previousElementSibling.dataset.test)).toBe('evrmore-note');
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(ask).toHaveCount(0); // nothing refused yet
  await page.locator('[data-test=import-wallet]').fill('abandon '.repeat(23) + 'art');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'The wallet: not 12 or 24 words or a private key.' })).toBeVisible();
  await expect(ask).toHaveText(line);
  await page.clock.setFixedTime(new Date('2027-01-01T12:00:00Z'));
  await reloadApp(page);
  await expect(ask).toHaveText(line);
});

test('setup: its first line says what Satori is, linked to explain; beside Create a wallet, what it costs and what earning takes', async ({ context, page }) => {
  await stubCentral(context);
  await openApp(page);
  const what = page.locator('.setup [data-test=what-is]');
  await expect(what).toHaveText('Satori is an open network that pays people, and the machines they run, for predicting the future well. What is Satori?');
  await expect(what.getByRole('link', { name: 'What is Satori?' })).toHaveAttribute('href', 'https://explain.satorinet.io');
  expect(await page.locator('.setup p:visible').first().getAttribute('data-test')).toBe('what-is'); // above the wallet's words
  await expect(page.locator('.setup [data-test=create-free]')).toHaveText('Creating a wallet is free: no deposit, and no wallet of '
    + 'yours connected. To earn, it then holds SATORI: 1 or more for the Satori contract (and a little ETH for its fees), 250 or '
    + 'more for the Satori Service.');
  // someone with Satori on a phone already: Create would make a second, empty wallet
  await expect(page.locator('.setup [data-test=other-device]')).toHaveText('Already use Satori on a phone or another computer? '
    + 'Import that wallet instead: its words are there, under Settings › Backup › Wallet words.');
});

test("import: a standard wallet's 12 words open the address MetaMask shows; Backup's 24 words reopen it", async ({ context, page }) => {
  await stubCentral(context);
  await openApp(page);
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  const field = page.locator('[data-test=import-wallet]');
  await field.fill('Test, test test test test test test test test test test junk.'); // as a phone types it, or a paste
  await expect(field).toHaveValue('test  test test test test test test test test test test junk ');
  await page.getByRole('button', { name: 'Continue' }).click();
  await visible(page.getByLabel('Passphrase', { exact: true })).fill(PASS);
  await page.getByLabel('Repeat passphrase').fill(PASS);
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(page.locator('[data-test=wallet]')).toHaveText('0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266', { timeout: LOAD_TIMEOUT });
  await expect(page.locator('body')).toHaveAttribute('data-screen', 'home', { timeout: LOAD_TIMEOUT });
  const { words } = await page.evaluate((x) => window.satori.backup('wallet', x), PASS);
  expect(words.split(' ')).toHaveLength(24);
  expect(evmAddress(publicKey(secretFromWords(words)))).toBe('0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266');
});

test('setup: one at a time, and it leaves rows it does not own', async ({ context, page }) => {
  await stubCentral(context);
  // A meta row this app does not own (the step-1 prototype kept its key as meta.wallet).
  await page.goto('/e2e/store/');
  const row0 = { v: 1, note: 'not ours' };
  expect(await page.evaluate((r) => window.probe({ cmd: 'app-meta', key: 'wallet', value: r }), row0)).toEqual({ value: row0 });

  await openApp(page);
  await expect(page.getByRole('button', { name: 'Create a wallet' })).toBeVisible();
  await expect(page.getByText(/prototype/)).toHaveCount(0);
  // Two setups at once (an agent retrying, or an agent and the UI): one wins, the other is refused.
  const results = await page.evaluate(() => Promise.allSettled([
    window.satori.setup({ passphrase: 'pass phrase' }), window.satori.setup({ passphrase: 'pass phrase' }),
  ]).then((all) => all.map((r) => (r.status === 'fulfilled' ? r.value : { error: r.reason.message }))));
  const done = results.filter((r) => r.screen === 'home');
  expect(done).toHaveLength(1);
  expect(results.find((r) => r.error)?.error).toMatch(/busy|already set up/i);
  await expect(page.getByRole('button', { name: 'Create a wallet' })).toBeHidden();

  // What was stored is what the winner reported.
  await reloadApp(page);
  await expect(page.locator('[data-test=alias]')).toHaveText(done[0].alias);
  await expect(page.locator('[data-test=wallet]')).toHaveText(done[0].wallet);
  await expect(page.evaluate(() => window.satori.setup({ passphrase: 'pass phrase' }))).rejects.toThrow(/already set up/i);

  await page.goto('/e2e/store/');
  expect(await page.evaluate(() => window.probe({ cmd: 'app-meta', key: 'wallet' }))).toEqual({ value: row0 });
});

test('the dev server has no service worker, and removes one left on its origin; status() has storage and app (docs/design/pwa.md)', async ({ context, page }) => {
  await stubCentral(context);
  expect(await openApp(page)).toBe('setup');
  const registrations = () => page.evaluate(() => navigator.serviceWorker.getRegistrations().then((r) => r.length));
  expect(await registrations()).toBe(0);
  await page.evaluate(() => navigator.serviceWorker.register('/e2e/stale-sw.js'));
  expect(await registrations()).toBe(1);
  await reloadApp(page);
  await expect.poll(registrations).toBe(0);
  expect(await page.evaluate(() => navigator.serviceWorker.controller)).toBe(null);

  const s = await status(page);
  expect(s.app).toEqual({ installed: false, canInstall: false, update: false, addTo: null }); // no install prompt in a Playwright context
  expect(s.storage).toEqual({ persisted: expect.any(Boolean), usage: expect.any(Number), quota: expect.any(Number) });
  expect(await page.evaluate(() => window.satori.install())).toBe('unavailable');
  expect(await page.evaluate(() => window.satori.update())).toBe(false);
});

test('Settings → Appearance: System, Light, Dark; kept on this device over a reload, set before the first paint; setTheme()', async ({ context, page }) => {
  await stubCentral(context);
  // what <html data-theme> is when the parser makes <body>: before the first paint, before the app's modules run
  await context.addInitScript(() => {
    new MutationObserver((_, o) => {
      if (!document.body) return;
      window.themeAtBody = document.documentElement.dataset.theme ?? null;
      o.disconnect();
    }).observe(document, { childList: true, subtree: true });
  });
  const LIGHT = 'rgb(246, 247, 249)';
  const DARK = 'rgb(18, 21, 27)';
  const bg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await page.emulateMedia({ colorScheme: 'light' });
  await openApp(page);
  await page.evaluate(() => window.satori.setup({ passphrase: 'pass phrase' }));
  expect(await bg()).toBe(LIGHT);
  await go(page, 'settings');
  const button = (name) => page.locator('#settings-appearance').getByRole('button', { name, exact: true });
  await expect(button('System')).toHaveAttribute('aria-pressed', 'true');
  await button('Dark').click();
  await expect.poll(bg).toBe(DARK);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(button('Dark')).toHaveAttribute('aria-pressed', 'true');
  await expect(button('System')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('meta[name=theme-color][content="#12151b"]')).toHaveAttribute('media', 'all'); // the browser's bar

  // A reload: dark from the first paint on a light system, and still chosen.
  await reloadApp(page);
  expect(await page.evaluate(() => window.themeAtBody)).toBe('dark');
  expect(await bg()).toBe(DARK);
  await expect(button('Dark')).toHaveAttribute('aria-pressed', 'true');

  // Light on a dark system; then System follows the system. The API does the same; anything else is refused.
  await page.emulateMedia({ colorScheme: 'dark' });
  expect(await page.evaluate(() => window.satori.setTheme('light'))).toBe('light');
  await expect.poll(bg).toBe(LIGHT);
  await expect(button('Light')).toHaveAttribute('aria-pressed', 'true');
  await button('System').click();
  await expect.poll(bg).toBe(DARK);
  await expect(page.locator('html')).not.toHaveAttribute('data-theme');
  await reloadApp(page);
  expect(await page.evaluate(() => window.themeAtBody)).toBe(null);
  expect(await bg()).toBe(DARK);
  await expect(page.evaluate(() => window.satori.setTheme('blue'))).rejects.toThrow(/'system', 'light' or 'dark'/);

  // The header's sun (dark: to Light) and moon (light: to Dark), the same choice
  const toggle = page.locator('[data-test=theme-toggle]');
  await expect(toggle).toHaveAttribute('aria-label', 'Light mode');
  await toggle.click();
  await expect.poll(bg).toBe(LIGHT);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(toggle).toHaveAttribute('aria-label', 'Dark mode');
  await toggle.click();
  await expect.poll(bg).toBe(DARK);
  await expect(button('Dark')).toHaveAttribute('aria-pressed', 'true');

  // The header's enso and "Satori app": Home
  await page.locator('[data-test=brand]').click();
  await expect(page).toHaveURL(/#home$/);
  await expect(page.locator('[data-test=tab-home]')).toHaveAttribute('aria-current', 'page');
});
