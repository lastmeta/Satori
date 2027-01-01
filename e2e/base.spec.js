// Base in the app (docs/design/base.md), against a fake D6 behind /rpc
// (test/fake-satori.js, run in this test process) and a stub central2
// that serves a merkle proof: the status while locked, Unlock → Stake with
// this neuron, the alias's batch on its own, a round later the claims
// and the next batch, Unstake, sends; the agent API.
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { HDKey } from '@scure/bip32';
import { mnemonicToSeedSync } from '@scure/bip39';
import { bytesToHex } from '@noble/hashes/utils';
import { fakeSatori, E18 } from '../test/fake-satori.js';
import { createChain } from '../src/chain/index.js';
import { DEFAULTS, SATORI_DAILY_URL } from '../src/chain/config.js';
import { publicKey, evmAddress, signDigest } from '../src/keys/keys.js';
import { keysFromWallet } from '../src/keys/derive.js';
import { openApp, reloadApp, LOAD_TIMEOUT } from './load.js';
import { stubCentral } from './stub.js';

const PASS = 'correct horse battery';
const ROUND = 20741;
const fx = JSON.parse(readFileSync(new URL('../test/fixtures/alias-parity.json', import.meta.url)));
const DAY = 86400;

async function setup(context) {
  const chain = fakeSatori({ round: ROUND, hour: 9 });
  return { ...chain, central: await stubCentral(context, { rpc: chain.rpc }) };
}

const fact = (page, name) => page.locator(`[data-test=base-${name}]`);
const go = (page, tab) => page.evaluate((t) => window.satori.go(t), tab);
const sent = (rpc) => rpc.sent.map((t) => t.functionName);
/** SHOTS=1: a phone's Home into docs/screenshots (else the test's output). */
async function phoneShot(page, name) {
  const size = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);
  await page.screenshot({ path: process.env.SHOTS ? `docs/screenshots/${name}.png` : test.info().outputPath(`${name}.png`) });
  await page.setViewportSize(size);
}

test('the Base card: stake, the batch on its own, claims, unstake, sends', async ({ context, page }) => {
  test.setTimeout(180_000);
  const { s, rpc, central } = await setup(context);
  await openApp(page);
  await page.evaluate((p) => window.satori.setup({ passphrase: p }), PASS);
  await expect(page.locator('[data-test=alias]')).toHaveText(/^0x[0-9a-fA-F]{40}$/, { timeout: LOAD_TIMEOUT });

  // Locked: the status needs no key; both Base addresses; no gas yet.
  let base = await page.evaluate(() => window.satori.base());
  const I = base.alias.address.toLowerCase();
  const V = base.wallet.address.toLowerCase();
  await expect(page.locator('[data-test=alias]')).toHaveText(base.alias.address); // the Wallet tab shows the alias's Base address
  await expect(page.locator('[data-test=wallet]')).toHaveText(base.wallet.address);
  expect(base).toMatchObject({ rpc: ['/rpc'], config: 'bundled', round: ROUND, wallet: { staked: 'none', satori: '0' } });
  await go(page, 'wallet');
  await expect(fact(page, 'alias')).toHaveText('0 ETH · about 0 daily batches'); // no warning before staking
  await expect(fact(page, 'staking')).toHaveText('Not staked: Stake with this app, below');
  const CHOICE = 'Stake with this app to let it predict every round, or play Satori Daily↗ by hand.'; // the link a button, ↗: a new tab
  await expect(fact(page, 'play')).toHaveText(CHOICE);
  await expect(fact(page, 'play').getByRole('link', { name: 'Satori Daily' })).toHaveAttribute('href', SATORI_DAILY_URL); // this build's (src/chain/config.js)
  await expect(fact(page, 'check')).toContainText('Waits until you stake');

  rpc.eth[I] = 10n ** 17n;
  rpc.eth[V] = 10n ** 17n;
  s.balance[V] = 100n * E18;
  await fact(page, 'refresh').click();
  await expect(fact(page, 'wallet-satori')).toHaveText('100');
  await expect(fact(page, 'wallet-eth')).toHaveText('0.1');
  await expect(fact(page, 'alias')).not.toContainText('low');

  // Unlock → Stake with this app: the alias's two steps, then the wallet's.
  await go(page, 'settings');
  await page.getByLabel('Wallet passphrase', { exact: true }).fill(PASS);
  await page.getByRole('button', { name: 'Unlock' }).click();
  await expect(page.locator('[data-test=wallet-state]')).toHaveText('Unlocked');
  // A word list on the page first (as after a setup in the UI): ArrowJS 1.0.6 reuses its <li> for other lists.
  await page.getByRole('button', { name: 'Wallet words' }).click();
  await page.getByLabel('Wallet passphrase to show the backup').fill(PASS);
  await page.locator('[data-test=backup-prompt]').getByRole('button', { name: 'Show' }).click();
  await page.getByRole('button', { name: 'Hide' }).click();
  await go(page, 'wallet');
  await page.getByRole('button', { name: 'Stake with this app' }).click();
  await expect(fact(page, 'result')).toHaveText('Staked with this app.', { timeout: 30_000 });
  expect(rpc.sent.map((t) => [t.from, t.functionName])).toEqual([
    [I, 'setPredictorFee'], [I, 'setAllowedDelegator'], [V, 'delegatePredictionPower'],
  ]);
  await expect(fact(page, 'staking')).toHaveText('Staked: 100 SATORI with this app · counts from the next round');
  await expect(fact(page, 'play')).toHaveText("Your SATORI is staked with this app, so it can't also play Satori Daily↗ by hand. "
    + 'Unstake to play manually.');
  await expect(page.getByRole('button', { name: 'Unstake' })).toBeVisible();

  await expect(page.locator('[data-test=base-txs] > *')).toHaveCount(3);
  await expect(page.locator('[data-test=base-txs]')).not.toContainText('renderTemplate');
  await expect(page.locator('[data-test=base-txs] code')).toHaveText([/^Alias: fee to 0 0x/, /^Alias: accepts this wallet 0x/,
    /^Wallet: stakes with this app 0x/]); // plain words; a local fork: no explorer link
  await expect(page.locator('[data-test=base-txs] code').first()).toHaveAttribute('title', /^setPredictorFee\(0\) by the alias · 0x/);

  // The alias's batch, on its own, 10 s after staking: the default game, UP (naive on two values: a tie, which
  // follows the stream's last move, up; Lite's rule said DOWN).
  // Anyone's new stream has a game but no voting weight: the engine pays it nothing, and it is left out.
  s.streams[7] = { game: 70, named: false, cadence: 60, history: [{ hour: ROUND * 24, value: 1000n }] };
  await expect(fact(page, 'last-batch')).toContainText(`Round ${ROUND}`, { timeout: 30_000 });
  await expect(fact(page, 'last-batch')).toContainText('game 1 ↑');
  const batch = rpc.sent.find((t) => t.functionName === 'predictMultipleWithPayloads');
  expect(batch).toMatchObject({ from: I, args: [[{ gameId: 1, payload: '0x01' }]] });
  expect((await page.evaluate(() => window.satori.base())).lastBatch.games).toMatchObject([{ gameId: 1, direction: 1, rule: 'last-move' }]);
  expect(s.predicted[`${I}:${ROUND}`]).toBe(1);

  // A round later: claims (hub.claim, the merkle drop from central's proof, the airdrop) and the next batch.
  rpc.advance(DAY);
  s.rewards[V] = 3n * E18;
  s.airdrop[V] = 7n * E18;
  const proof = ['0x' + 'ab'.repeat(32)];
  central.root = '0xroot';
  central.proofs[V] = { root: '0xroot', address: V, amountWei: (5n * E18).toString(), amount: 5, proof };
  s.merkle.drop[V] = { amount: 5n * E18, proof };
  await fact(page, 'refresh').click(); // Claim shows once a read finds something to claim
  await fact(page, 'claim').click();
  await expect(fact(page, 'result')).toContainText('Rewards: claimed 3 SATORI', { timeout: 30_000 });
  await expect(fact(page, 'result')).toContainText('Merkle: claimed 5 SATORI');
  await expect(fact(page, 'result')).toContainText('Airdrop: claimed 7 SATORI');
  expect(new Set(central.merkleCalls)).toEqual(new Set([`/api/v1/merkle/proof/${base.wallet.address}`])); // the proof alone, as Lite
  await expect(fact(page, 'wallet-satori')).toHaveText('115');

  // Above the batch's max-fee ceiling it waits for the next check, and says why.
  await page.evaluate(() => window.satori.setBaseMaxFee(0.0000001));
  expect(await page.evaluate(() => window.satori.predictBase())).toMatchObject({ round: ROUND + 1, skip: 'gas-ceiling', skipped: expect.stringMatching(/^gas above the ceiling/) });
  await expect(fact(page, 'check')).toContainText('gas above the ceiling');
  await page.evaluate(() => window.satori.setBaseMaxFee(''));
  const next = await page.evaluate(() => window.satori.predictBase());
  expect(next).toMatchObject({ round: ROUND + 1, sent: { games: [{ gameId: 1 }] } });
  await expect(fact(page, 'last-batch')).toContainText(`Round ${ROUND + 1}`);
  expect(await page.evaluate(() => window.satori.predictBase())).toMatchObject({ skip: 'predicted', skipped: 'already predicted this round' });

  // Staked, the alias's gas matters: below a week of batches it says so.
  rpc.eth[I] = 10n ** 12n;
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(fact(page, 'alias')).toContainText('low, send it a little Base ETH');
  rpc.eth[I] = 10n ** 17n;

  // Unstake, then a send.
  await page.getByRole('button', { name: 'Unstake' }).click();
  await expect(fact(page, 'result')).toHaveText('Unstaked.', { timeout: 30_000 });
  await expect(fact(page, 'play')).toHaveText(CHOICE);
  const to = '0x' + '44'.repeat(20);
  const review = page.locator('[data-test=send-review]');
  // the zero address burns what it gets: refused before the review
  await page.getByLabel('Amount').fill('1');
  await page.getByLabel('To (0x address)').fill('0x' + '00'.repeat(20));
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(fact(page, 'action-error')).toHaveText('The zero address (0x000…000) burns what is sent to it: refused.');
  await expect(review).toBeHidden();
  await page.getByLabel('To (0x address)').fill(to);
  // Send's review: the recipient in full, the amount and the asset, the estimated fee; then the passphrase (each time,
  // unlocked or not) and Send, or Back
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(review).toBeVisible();
  await expect(page.locator('form.send')).toBeHidden();
  await expect(review.locator('[data-test=review-amount]')).toHaveText('1 SATORI');
  await expect(review.locator('[data-test=review-to]')).toHaveText('0x4444444444444444444444444444444444444444'); // in full
  await expect(review.locator('[data-test=review-fee]')).toHaveText(/^about 0\.0+\d+ ETH, at most 0\.0+\d+ ETH \(Base ETH, from the wallet\)$/);
  const sentBefore = rpc.sent.length;
  await review.getByRole('button', { name: 'Back' }).click(); // back to the form, as typed
  await expect(review).toBeHidden();
  await expect(page.getByLabel('To (0x address)')).toHaveValue(to);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await review.getByLabel('Wallet passphrase to send').fill('not the passphrase');
  await review.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(fact(page, 'action-error')).toHaveText('Wrong passphrase');
  expect(rpc.sent.length).toBe(sentBefore); // nothing sent
  await review.getByLabel('Wallet passphrase to send').fill(PASS);
  await review.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(fact(page, 'result')).toContainText('Sent 1 SATORI', { timeout: 30_000 });
  await expect(review).toBeHidden();
  await expect(page.getByLabel('Amount')).toHaveValue(''); // the form is cleared after a send
  expect(s.balance[to]).toBe(E18);

  // ETH, from the agent API: the review (quoteSend), then send() with the passphrase, each time even while unlocked;
  // then Lock: the wallet's actions go, the status stays.
  expect(await page.evaluate((t) => window.satori.quoteSend({ asset: 'ETH', to: t, amount: '0.01' }), to)).toMatchObject({
    asset: 'ETH', to: '0x4444444444444444444444444444444444444444', amount: '0.01', fee: { gas: expect.any(Number), about: expect.any(String), max: expect.any(String) } });
  await expect(page.evaluate((t) => window.satori.send({ asset: 'ETH', to: t, amount: '0.01' }), to)).rejects.toThrow(/passphrase is needed/);
  await expect(page.evaluate(() => window.satori.send({ asset: 'ETH', to: '0x' + '00'.repeat(20), amount: '0.01', passphrase: 'x' })))
    .rejects.toThrow(/zero address/);
  expect(await page.evaluate(([t, p]) => window.satori.send({ asset: 'ETH', to: t, amount: '0.01', passphrase: p }), [to, PASS]))
    .toMatchObject({ hash: expect.any(String) });
  expect(rpc.eth[to]).toBe(10n ** 16n);
  // all the wallet's ETH: the review takes the fee out of it (a full send once failed for the fee)
  const allEth = await page.evaluate(() => window.satori.base().then((b) => b.wallet.eth));
  const most = await page.evaluate(([t, a]) => window.satori.quoteSend({ asset: 'ETH', to: t, amount: a }), [to, allEth]);
  expect(most.lessFee).toBe(true);
  expect(Number(most.amount)).toBeLessThan(Number(allEth));

  // Preload gas: the button fills the Send form (ETH to the alias, half the wallet's ETH up to 0.1); preloadGas() sends it.
  const aliasAddr = await page.evaluate(() => window.satori.status().then((s) => s.alias));
  const now = await page.evaluate(() => window.satori.base());
  const preload = now.alias.preload;
  expect(Number(preload)).toBe(Math.min(Number(now.wallet.eth) / 2, 0.1)); // half the wallet's ETH, up to 0.1
  await page.locator('[data-test=base-preload]').click();
  await expect(page.getByLabel('Amount')).toHaveValue(preload);
  await expect(page.getByLabel('To (0x address)')).toHaveValue(aliasAddr);
  const before = rpc.eth[aliasAddr.toLowerCase()] ?? 0n;
  expect(await page.evaluate((p) => window.satori.preloadGas({ amount: '0.001', passphrase: p }), PASS)).toMatchObject({ hash: expect.any(String) });
  expect(rpc.eth[aliasAddr.toLowerCase()]).toBe(before + 10n ** 15n);
  await page.evaluate(() => window.satori.base());
  await expect(fact(page, 'preloaded')).not.toHaveText('–');
  await page.getByRole('button', { name: 'Lock', exact: true }).click();
  s.rewards[V] = E18; // as deployed, the on-chain rewards are the wallet's own to claim
  await expect(page.evaluate(() => window.satori.claim())).rejects.toThrow('Unlock the wallet first');
  // Claim while locked asks for the passphrase in place, then claims, then the wallet locks again: it was unlocked for that
  await fact(page, 'refresh').click();
  await fact(page, 'claim').click();
  await page.getByLabel('Wallet passphrase to claim from the Claimable card').fill(PASS);
  await page.locator('[data-unlock-for=wallet-claim]').getByRole('button', { name: 'Unlock' }).click();
  await expect(fact(page, 'result')).toContainText('Rewards: claimed 1 SATORI', { timeout: 30_000 });
  await expect(fact(page, 'result')).toContainText('Airdrop: no vested airdrop to claim');
  await expect(page.getByRole('button', { name: 'Lock', exact: true })).toBeHidden();
  expect(await page.evaluate(async () => (await window.satori.status()).unlocked)).toBe(false);
  // what anyone may claim to the wallet, the alias claims: no passphrase asked, the wallet stays locked
  s.airdrop[V] = E18;
  await fact(page, 'refresh').click();
  await fact(page, 'claim').click();
  await expect(fact(page, 'result')).toContainText('Airdrop: claimed 1 SATORI', { timeout: 30_000 });
  await expect(page.locator('[data-unlock-for=wallet-claim]')).toBeHidden();
  expect(await page.evaluate(async () => (await window.satori.status()).unlocked)).toBe(false);
  expect(rpc.sent.at(-1)).toMatchObject({ functionName: 'claimAirdropFor', from: I });
  base = (await page.evaluate(() => window.satori.status())).base;
  expect(base).toMatchObject({ wallet: { staked: 'none', satori: '116' }, lastBatch: { round: ROUND + 1 } });
  expect(sent(rpc).filter((f) => f === 'predictMultipleWithPayloads')).toHaveLength(2);

  // The agent API: stake() and unstake() (delegate() and undelegate() until 2026-10-18; no aliases).
  expect(await page.evaluate(() => [typeof window.satori.delegate, typeof window.satori.undelegate])).toEqual(['undefined', 'undefined']);
  await expect(page.evaluate(() => window.satori.stake())).rejects.toThrow('Unlock the wallet first');
  await page.evaluate((p) => window.satori.unlock(p), PASS);
  expect(await page.evaluate(() => window.satori.stake())).toMatchObject({ steps: [{ step: 'delegatePredictionPower(alias)', by: 'wallet' }], settled: true });
  let v = (await page.evaluate(() => window.satori.base())).wallet;
  expect([v.staked, v.stakedWith.toLowerCase()]).toEqual(['alias', I]);
  expect(await page.evaluate(() => window.satori.unstake())).toMatchObject({ steps: [{ step: 'delegatePredictionPower(0x0)', by: 'wallet' }], settled: true });
  v = (await page.evaluate(() => window.satori.base())).wallet;
  expect(v).toMatchObject({ staked: 'none' });
});

test("the Satori Service's reward drop before it is claimed: Home's claimable rewards and the Wallet card show it", async ({ context, page }) => {
  test.setTimeout(180_000);
  const { s, rpc, central } = await setup(context);
  central.noWalletAddress = true;
  await openApp(page);
  await page.evaluate((p) => window.satori.setup({ passphrase: p }), PASS);
  await expect(page.locator('body')).toHaveAttribute('data-screen', 'home', { timeout: LOAD_TIMEOUT });
  let base = await page.evaluate(() => window.satori.base());
  const V = base.wallet.address.toLowerCase();
  // no drop published yet (central2's 404): 0, quietly
  expect(base.claimable).toEqual({ rewards: '0', drop: '0', airdrop: '0', total: '0' });
  expect(base.error).toBe('');
  // a drop with this wallet: 3.6185 SATORI (as central2 serves 0xda47…'s), 1.6185 of it claimed before
  const proof = ['0x' + 'ab'.repeat(32)];
  central.root = '0xd97c';
  central.proofs[V] = { root: '0xd97c', address: V, amountWei: '3618509550000000000', amount: 3.61850955, proof };
  s.merkle.drop[V] = { amount: 3618509550000000000n, proof };
  s.merkle.minted[V] = 1618509550000000000n;
  s.airdrop[V] = E18;
  await page.reload(); // a new page load asks central again (it is asked at most hourly)
  await expect(page.locator('body')).toHaveAttribute('data-screen', 'home', { timeout: LOAD_TIMEOUT });
  await expect(page.locator('[data-test=claimable-amount]')).toHaveText('3', { timeout: 30_000 });
  await expect(page.locator('[data-test=claimable-parts]')).toHaveText('2 from the Satori Service · 1 airdrop');
  base = await page.evaluate(() => window.satori.base());
  expect(base.claimable).toEqual({ rewards: '0', drop: '2', airdrop: '1', total: '3' });
  await go(page, 'wallet');
  await expect(fact(page, 'claimable').locator('.line')).toHaveText(['0 SATORI rewards', '2 SATORI from the Satori Service', '1 SATORI airdrop']);
  await expect(fact(page, 'claim')).toBeVisible(); // something to claim: Claim beside the lines

  // no ETH on the wallet: Claim says so before it tries (and before asking for the passphrase)
  await go(page, 'home');
  await page.locator('[data-test=claim]').click();
  await expect(page.locator('[data-test=claim-result]')).toHaveText('The wallet needs a little Base ETH for gas to claim.');
  await expect(page.locator('[data-unlock-for=claim]')).toBeHidden();
  expect(rpc.sent).toHaveLength(0);

  // with gas: the one Claim runs every claim; the drop is then 0
  rpc.eth[V] = 10n ** 17n;
  await page.evaluate(() => window.satori.base());
  await page.evaluate((p) => window.satori.unlock(p), PASS);
  const r = await page.evaluate(() => window.satori.claim());
  expect(r).toMatchObject({ merkle: { amount: '2' }, airdrop: { amount: '1' }, rewards: { skipped: 'nothing to claim on-chain' } });
  await expect(page.locator('[data-test=claimable-amount]')).toHaveText('0');
  expect((await page.evaluate(() => window.satori.base())).claimable).toMatchObject({ drop: '0', total: '0' });
  await go(page, 'wallet');
  await expect(fact(page, 'claim')).toBeHidden(); // nothing left: no Claim
});

test('staking out of sync (the token-hook bug): Home red on the Contract chip, the Wallet card says it, Unstake explains', async ({ context, page }) => {
  test.setTimeout(180_000);
  const { s, rpc, central } = await setup(context);
  central.noWalletAddress = true; // a central that does not say whom it pays: no mismatch to read past
  await openApp(page);
  await page.evaluate((p) => window.satori.setup({ passphrase: p }), PASS);
  await expect(page.locator('body')).toHaveAttribute('data-screen', 'home', { timeout: LOAD_TIMEOUT });
  const base = await page.evaluate(() => window.satori.base());
  const V = base.wallet.address.toLowerCase();
  rpc.eth[base.alias.address.toLowerCase()] = 10n ** 17n;
  rpc.eth[V] = 10n ** 17n;
  s.balance[V] = 100n * E18;
  // not staked, with SATORI: the Stake card is advice (the hero stays green)
  await page.evaluate((p) => window.satori.unlock(p), PASS);
  await page.evaluate((p) => window.satori.backup('wallet', p), PASS); // the backup shown: its advice gone, the Stake card's turn
  await page.evaluate(() => window.satori.base());
  let h = await page.evaluate(() => window.satori.health());
  expect(h.reasons.find((r) => r.id === 'stake')).toMatchObject({ status: 'advice' });
  expect(h.reasons.filter((r) => r.status === 'warn' || r.status === 'bad')).toEqual([]); // nothing amber or red
  await expect(page.locator('[data-test=action-text]')).toHaveText('Stake with this app to earn on the Satori contract.');
  await page.evaluate(() => window.satori.stake());
  expect((await page.evaluate(() => window.satori.base())).wallet).toMatchObject({ staked: 'alias', inSync: true });

  s.skipHook(V, 1n); // anyone sends the staked wallet 1 wei with the bare gas estimate: its hook runs out of gas
  expect((await page.evaluate(() => window.satori.base())).wallet).toMatchObject({ inSync: false, shortfall: '0.000000000000000001' });
  h = await page.evaluate(() => window.satori.health());
  expect(h).toMatchObject({ status: 'bad', title: 'Predicting', line: 'The Satori Service is fine. Staking is out of sync.',
    action: { id: 'stake-out-of-sync', text: "Unstaking will fail until the contract fix. Don't add SATORI to the wallet." },
    channels: { contract: { state: 'bad', text: 'Out of sync' } } });
  expect(h.action).not.toHaveProperty('button');
  await expect(page.locator('[data-test=chip][data-channel=contract] [data-test=chip-text]')).toHaveText('Out of sync');
  await expect(page.locator('[data-test=action-button]')).toBeHidden();
  await go(page, 'wallet');
  await expect(fact(page, 'sync')).toHaveText("Staking is out of sync. Unstaking will fail until the contract fix. Don't add SATORI to the wallet.");
  await expect(fact(page, 'staking')).toHaveText('Staked: 100 SATORI with this app · counts from the next round · out of sync');
  // Unstake: the simulate underflows (Panic 0x11); the plain words, not "reverted: Panic", and nothing sent
  const before = rpc.sent.length;
  await page.getByRole('button', { name: 'Unstake' }).click();
  await expect(fact(page, 'action-error')).toHaveText("Staking is out of sync. Unstaking will fail until the contract fix. Don't add SATORI to the wallet.",
    { timeout: 30_000 });
  expect(rpc.sent.length).toBe(before);
  await expect(page.evaluate(() => window.satori.unstake())).rejects.toThrow('Staking is out of sync.');
});

test('staking: nothing is said of a lock; a new stake counts from the next round; staked SATORI is sent, and after Unstake too', async ({ context, page }) => {
  test.setTimeout(180_000);
  const { s, rpc, central } = await setup(context);
  central.noWalletAddress = true; // a central that does not say whom it pays: no mismatch to read past
  await openApp(page);
  await page.evaluate((p) => window.satori.setup({ passphrase: p }), PASS);
  await expect(page.locator('body')).toHaveAttribute('data-screen', 'home', { timeout: LOAD_TIMEOUT });
  let base = await page.evaluate(() => window.satori.base());
  const V = base.wallet.address.toLowerCase();
  rpc.eth[base.alias.address.toLowerCase()] = 10n ** 17n;
  rpc.eth[V] = 10n ** 17n;
  s.balance[V] = 100n * E18;
  await page.evaluate((p) => window.satori.unlock(p), PASS);
  await page.evaluate((p) => window.satori.backup('wallet', p), PASS); // the backup shown: its advice gone, the Stake card's turn
  const NOTE = "Staking lets this app predict with your wallet's SATORI every round. The SATORI stays in the wallet and earns.";
  const ADVICE = 'Stake with this app to earn on the Satori contract.';

  // not staked: the advice and the Staking note
  expect(await page.evaluate(() => window.satori.base())).toMatchObject({ wallet: { staked: 'none' } });
  await expect(page.locator('[data-test=action-text]')).toHaveText(ADVICE);
  expect((await page.evaluate(() => window.satori.health())).action).toMatchObject({ id: 'stake', text: ADVICE });
  await go(page, 'wallet');
  await expect(fact(page, 'stake-note')).toHaveText(NOTE);

  // staked: the stake counts from the next round
  await page.evaluate(() => window.satori.stake());
  base = await page.evaluate(() => window.satori.base());
  expect(base).toMatchObject({ alias: { power: '100', predictionPower: '0' }, wallet: { staked: 'alias', inSync: true } });
  await expect(fact(page, 'staking')).toHaveText('Staked: 100 SATORI with this app · counts from the next round');
  await expect(fact(page, 'stake-note')).toHaveText(NOTE);
  await page.setViewportSize({ width: 390, height: 844 }); // a phone: the line as it wraps there
  await page.locator('[data-test=wallet-stake-card]').screenshot({ path: test.info().outputPath('staking-phone.png') });
  await page.setViewportSize({ width: 1280, height: 720 });
  // the staked wallet sends SATORI: the review passes, the send goes through, and the stake follows the balance
  const to = '0x' + '44'.repeat(20);
  expect(await page.evaluate((t) => window.satori.quoteSend({ asset: 'SATORI', to: t, amount: '10' }), to)).toMatchObject({ asset: 'SATORI', amount: '10' });
  expect(await page.evaluate(([t, p]) => window.satori.send({ asset: 'SATORI', to: t, amount: '10', passphrase: p }), [to, PASS]))
    .toMatchObject({ hash: expect.any(String) });
  expect(s.balance[to]).toBe(10n * E18);
  await expect(fact(page, 'staking')).toHaveText('Staked: 90 SATORI with this app · counts from the next round');
  // the next round: all of it counts, and the line says no more
  rpc.advance(DAY);
  expect((await page.evaluate(() => window.satori.base())).alias).toMatchObject({ power: '90', predictionPower: '90' });
  await expect(fact(page, 'staking')).toHaveText('Staked: 90 SATORI with this app');
  // unstaked: sent at once
  await page.evaluate(() => window.satori.unstake());
  expect(await page.evaluate(([t, p]) => window.satori.send({ asset: 'SATORI', to: t, amount: '1', passphrase: p }), [to, PASS]))
    .toMatchObject({ hash: expect.any(String) });
});

test('the Base settings: the RPC (https or a path on this site; empty is the default, a change noted on Home for 24 h) and the max fee, on every transaction', async ({ context, page }) => {
  const { rpc } = await setup(context);
  await openApp(page);
  await page.evaluate(() => window.satori.setup({ passphrase: 'pass phrase' }));
  await expect(page.locator('[data-test=alias]')).toHaveText(/^0x[0-9a-fA-F]{40}$/, { timeout: LOAD_TIMEOUT });
  await expect(fact(page, 'rpc')).toHaveText('Local test chain (a fork of Base Sepolia)');
  await expect(page.evaluate(() => window.satori.setBaseRpc('http://127.0.0.1:8545'))).rejects.toThrow(/https:\/\/ URL or a path/);
  await expect(page.evaluate(() => window.satori.setBaseMaxFee('-1'))).rejects.toThrow(/positive number of gwei/);
  await go(page, 'settings');
  await page.locator('#settings-advanced > summary').click(); // folded under Advanced
  await expect(page.getByLabel('Max fee (gwei)')).toHaveValue(''); // only what is stored: the default is the placeholder
  await page.getByLabel('Base RPC').fill('https://rpc.example');
  await page.getByLabel('Max fee (gwei)').fill('0');
  await page.getByRole('button', { name: 'Save Base settings' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'positive number of gwei' })).toBeVisible();
  expect(await page.evaluate(() => window.satori.base())).toMatchObject({ rpcSetting: '', maxFeeSetting: null }); // neither saved
  await page.getByLabel('Base RPC').fill('/rpc');
  await page.getByLabel('Max fee (gwei)').fill('0.5');
  await page.getByRole('button', { name: 'Save Base settings' }).click();
  await expect.poll(() => page.evaluate(async () => (await window.satori.base()).maxFeeGwei)).toBe(0.5); // saved
  expect(await page.evaluate(() => window.satori.base())).toMatchObject({ rpc: ['/rpc'], rpcSetting: '/rpc', maxFeeSetting: 0.5, maxFeeGwei: 0.5 });
  await expect(page.getByLabel('Max fee (gwei)')).toHaveValue('0.5');
  expect(await page.evaluate(() => window.satori.setBaseRpc(''))).toMatchObject({ rpc: ['/rpc'], rpcSetting: '' }); // the dev server's default

  // each change of the RPC: a row in the feed, and a quiet note on Home for 24 h (health().notices)
  const notices = await page.evaluate(async () => (await window.satori.health()).notices.map((n) => n.text));
  expect(notices).toEqual(['Base RPC changed to the default, /rpc', 'Base RPC changed to /rpc']);
  await go(page, 'home');
  await expect(page.locator('[data-test=notice-line]').first()).toHaveText(/^Base RPC changed to the default, \/rpc · just now$/);

  // the max fee holds for the wallet's transactions too: above it, Stake and a send's review are refused in plain words
  await page.evaluate(() => window.satori.unlock('pass phrase'));
  const keys = await page.evaluate(() => window.satori.status());
  for (const k of [keys.alias, keys.wallet]) rpc.eth[k.toLowerCase()] = 10n ** 17n; // gas on both: the max fee is what refuses
  await page.evaluate(() => window.satori.setBaseMaxFee('0.0001')); // the fake chain asks 0.001 gwei
  const over = 'Gas is above the max fee: 0.001000002 gwei > 0.0001 gwei. Try again later, or raise the max fee in Settings › Advanced › Base.';
  await expect(page.evaluate(() => window.satori.stake())).rejects.toThrow(over);
  await expect(page.evaluate((to) => window.satori.quoteSend({ asset: 'ETH', to, amount: '0.001' }), '0x' + '44'.repeat(20))).rejects.toThrow(over);
  expect(rpc.sent).toEqual([]);
});

test('the Satori contract unused (not staked, no batch ever sent): an RPC error stays on its chip, grey; Home green; no failed day', async ({ context, page }) => {
  const { rpc, central } = await setup(context);
  central.noWalletAddress = true; // no wallet mismatch to read past
  await openApp(page);
  await page.evaluate(([p, w]) => window.satori.setup({ passphrase: p, walletWords: w }), [PASS, fx.vectors[1].words]);
  await expect(page.locator('[data-test=health-title]')).toHaveText(/^Predict(ed|ing)$/, { timeout: LOAD_TIMEOUT });
  rpc.state.down = true; // the RPC stops answering
  expect(await page.evaluate(() => window.satori.predictBase())).toMatchObject({ error: expect.any(String), unused: true });
  await page.evaluate(() => window.satori.base());
  const h = await page.evaluate(() => window.satori.health());
  expect(h).toMatchObject({ status: 'ok', title: expect.stringMatching(/^Predict(ed|ing)$/), action: null, channels: { contract: { state: 'note', tone: 'off', text: 'Unreachable' } } });
  expect(h.reasons.map((r) => [r.id, r.status])).toEqual([['base-unused-unreachable', 'note']]);
  expect(h.days.at(-1).code).toBe('full'); // the check's error is no failure: not staked there
  expect(h.feed[0].text).toMatch(/^Couldn't reach the Satori contract \(not staked\): /);
  await expect(page.locator('[data-test=health]')).toHaveAttribute('data-s', 'ok'); // it read amber, "Can't reach Base"
  const chip = page.locator('[data-test=chip][data-channel=contract]');
  await expect(chip).toHaveAttribute('data-tone', 'off');
  await expect(chip.locator('[data-test=chip-text]')).toHaveText('Unreachable');
  await phoneShot(page, 'home-contract-unused-unreachable');
  expect(central.prod).toEqual([]);
});

test('a batch that never mines: past the max fee it says so (Settings); within it, sent again at its nonce with a higher fee, amber; mined, green', async ({ context, page }) => {
  test.setTimeout(240_000);
  const { s, rpc, central } = await setup(context);
  central.noWalletAddress = true;
  const vk = fx.vectors[1];
  const derived = keysFromWallet(Uint8Array.from(vk.entropyHex.match(/../g), (x) => parseInt(x, 16))).alias; // its alias, from the wallet
  const id = { entropyHex: [...derived].map((x) => x.toString(16).padStart(2, '0')).join(''), ethAddress: evmAddress(publicKey(derived)) };
  await openApp(page);
  await page.evaluate(([p, v]) => window.satori.setup({ passphrase: p, walletWords: v }), [PASS, vk.words]);
  await expect(page.locator('[data-test=health-title]')).toHaveText(/^Predict(ed|ing)$/, { timeout: LOAD_TIMEOUT });
  const I = id.ethAddress.toLowerCase();
  const V = vk.ethAddress.toLowerCase();
  rpc.eth[I] = 10n ** 17n;
  rpc.eth[V] = 10n ** 17n;
  s.balance[V] = 100n * E18;

  // The app closed; meanwhile the wallet stakes with it and its batch goes out while Base mines nothing (from this test's
  // side, with the same keys), and the app keeps it as sent 11 minutes ago.
  await page.goto('/e2e/store/');
  const key = (hex) => { const k = Uint8Array.from(hex.match(/../g), (b) => parseInt(b, 16)); return { evmAddress: evmAddress(publicKey(k)), signDigest: (h) => signDigest(k, h) }; };
  const chain = createChain({ config: DEFAULTS, transport: rpc.transport, pollingInterval: 20, settle: { tries: 3, ms: 20 } });
  await chain.delegate({ alias: key(id.entropyHex), wallet: key(vk.entropyHex) });
  rpc.state.mine = false;
  const games = [{ streamId: 1, gameId: 1, named: false, direction: 1, rule: 'last-move', model: 'naive', latest: '1', forecast: '1', horizon: 86400, step: 86400 }];
  let tx;
  await chain.sendBatch(key(id.entropyHex), games, { timeout: 100, onSent: (hash, t) => { tx = { hash, ...t }; } }).catch(() => {});
  const pending = { round: ROUND, hash: tx.hash, games, dropped: [], nonce: tx.nonce, gas: String(tx.gas), sentAt: Math.floor(Date.now() / 1000) - 660,
    fees: { maxFeePerGas: String(tx.maxFeePerGas), maxPriorityFeePerGas: String(tx.maxPriorityFeePerGas) } };
  await page.evaluate((v) => window.probe({ cmd: 'app-meta', key: 'base_pending_batch', value: v }), pending);
  await page.evaluate((v) => window.probe({ cmd: 'app-meta', key: 'base_max_fee_gwei', value: v }), Number(tx.maxFeePerGas) / 1e9); // its fee is the ceiling

  // Reopened: the batch is due, so it is checked at once: stuck, and a higher fee would pass the max fee: said, with Settings
  await openApp(page);
  const action = page.locator('[data-test=action]');
  await expect(action).toHaveAttribute('data-action', 'base-stuck', { timeout: 30_000 });
  await expect(page.locator('[data-test=action-text]')).toHaveText(/^The Satori contract batch is stuck: a higher fee \([\d.]+ gwei\) would pass the max fee \([\d.]+ gwei\), so it waits\. Raise the max fee in Settings\.$/);
  await expect(page.locator('[data-test=action-button]')).toHaveText('Open Settings');
  await expect(page.locator('[data-test=health]')).toHaveAttribute('data-s', 'warn');
  await expect(page.locator('[data-test=chip][data-channel=contract] [data-test=chip-text]')).toHaveText('Batch stuck');
  expect(rpc.sent.filter((t) => t.functionName === 'predictMultipleWithPayloads')).toHaveLength(1); // not sent again

  // the max fee back to the default: sent again at the same nonce, a quarter more fee: amber, retrying
  await page.evaluate(() => window.satori.setBaseMaxFee(''));
  expect(await page.evaluate(() => window.satori.predictBase())).toMatchObject({ stuck: { replaced: 1 }, skipped: expect.stringMatching(/^stuck: retrying with a higher fee/) });
  const [first, again] = rpc.sent.filter((t) => t.functionName === 'predictMultipleWithPayloads');
  expect([again.nonce, first.replaced]).toEqual([first.nonce, true]);
  await expect(page.locator('[data-test=health-line]')).toHaveText('The Satori Service is fine. The Satori contract batch is stuck; retrying with a higher fee.');
  expect((await page.evaluate(() => window.satori.health())).action).toMatchObject({ id: 'base-stuck' });
  expect((await page.evaluate(() => window.satori.base())).pendingBatch).toMatchObject({ hashes: [first.hash, again.hash], stuck: { replaced: 1 } });
  await phoneShot(page, 'home-batch-stuck');

  // Base mines again: the replacement is the round's batch; green
  rpc.release();
  expect(await page.evaluate(() => window.satori.predictBase())).toMatchObject({ sent: { round: ROUND, hash: again.hash } });
  await expect(page.locator('[data-test=chip][data-channel=contract] [data-test=chip-text]')).toHaveText(`Round ${ROUND} sent`);
  await expect(page.locator('[data-test=health]')).toHaveAttribute('data-s', 'ok');
  const h = await page.evaluate(() => window.satori.health());
  expect(h.feed.map((f) => f.text)).toEqual(expect.arrayContaining([ // logged: both, newest first
    expect.stringMatching(/^Satori contract batch stuck: sent again with a higher fee \([\d.]+ gwei\)$/),
    expect.stringMatching(/^Satori contract batch stuck: a higher fee \([\d.]+ gwei\) would pass the max fee$/)]));
  expect(central.prod).toEqual([]);
});

test('SATORI held on Evrmore: after Dec 31 an imported wallet with nothing to claim is told why, after a reload too', async ({ context, page }) => {
  await setup(context);
  await page.clock.setFixedTime(new Date(2027, 0, 2));
  await openApp(page);
  await page.evaluate(([w, p]) => window.satori.setup({ walletWords: w, passphrase: p }), [`${'abandon '.repeat(11)}about`, PASS]);
  const line = "Nothing to claim from Evrmore for this wallet's keys: they held none, it has been claimed, or the key was "
    + 'not in by Dec 31. SATORI from a key that was in by then shows here once the year-end load is made, in January.';
  const card = page.locator('[data-test=evrmore-card] .evrmore-line');
  await expect(card).toHaveText(line, { timeout: LOAD_TIMEOUT });
  await reloadApp(page);
  await expect(card).toHaveText(line, { timeout: LOAD_TIMEOUT });
  await expect(page.locator('[data-test=evrmore-import]')).toBeHidden(); // past the last day an import gets nothing in
});

// Before it, a wallet with nothing found may be the wrong one: the card imports another, on Import itself.
test('SATORI held on Evrmore: a wallet with nothing found imports another from the card', async ({ context, page }) => {
  await setup(context);
  await page.clock.setFixedTime(new Date(2026, 11, 30));
  await openApp(page);
  await page.evaluate(([w, p]) => window.satori.setup({ walletWords: w, passphrase: p }), [`${'abandon '.repeat(11)}about`, PASS]);
  const button = page.locator('[data-test=evrmore-import]');
  await expect(button).toBeVisible({ timeout: LOAD_TIMEOUT });
  await phoneShot(page, 'evrmore-none');
  await Promise.all([page.waitForEvent('load', { timeout: LOAD_TIMEOUT }), button.click()]);
  await expect(page.locator('[data-test=import-wallet]')).toBeVisible({ timeout: LOAD_TIMEOUT });
  expect(page.url()).toMatch(/#home$/);
});

// An imported words wallet: Home says which of its keys waits for the year-end load, after Dec 31 too, till the load
// is made, and which the airdrop holds for.
test('SATORI held on Evrmore: an imported wallet is told what its keys hold', async ({ context, page }) => {
  const { s, central } = await setup(context);
  await page.clock.setFixedTime(new Date(2027, 0, 20));
  const words = `${'abandon '.repeat(11)}about`;
  const key = (path) => bytesToHex(HDKey.fromMasterSeed(mnemonicToSeedSync(words)).derive(path).publicKey);
  const noted = key("m/44'/175'/0'/0/0");
  central.airdrop = { [noted]: { pubkey: noted, address: 'E', satori: '2.5' } };
  s.airdrop[evmAddress(key("m/44'/175'/0'/1/40")).toLowerCase()] = 7n * E18;
  await openApp(page);
  await page.evaluate(([w, p]) => window.satori.setup({ walletWords: w, passphrase: p }), [words, PASS]);
  const card = page.locator('[data-test=evrmore-card]');
  await expect(card).toContainText('Recorded: 2.5 SATORI from Evrmore on Receive 0', { timeout: LOAD_TIMEOUT });
  await expect(card).toContainText('7 SATORI from Evrmore is on Change 40');
  await phoneShot(page, 'evrmore-card');
  expect(central.airdropSent[0]).toHaveLength(201);
  expect(await page.evaluate(() => window.satori.evrmore())).toMatchObject({ failed: false, none: false,
    recorded: [{ n: 1, kind: 'receive', index: 0, satori: '2.5' }], loaded: [{ n: 82, kind: 'change', index: 40, satori: '7' }] });
  await page.locator('[data-test=evrmore-show]').click();
  await expect(page.locator('[data-test=sub-wallet-row][data-n="82"]')).toBeVisible();
});

// A wallet that kept no words (its private key imported here: words imported before 2026-11-12 left the same record):
// Import of its words answers "already in this app", and the form its button opens keeps the words it is given, so
// Home looks under their keys at once.
test('SATORI held on Evrmore: a wallet that kept no words is told once its words are given again', async ({ context, page }) => {
  const { central } = await setup(context);
  const words = `${'abandon '.repeat(11)}about`;
  const node = (path) => HDKey.fromMasterSeed(mnemonicToSeedSync(words)).derive(path);
  const noted = bytesToHex(node("m/44'/175'/0'/0/0").publicKey);
  central.airdrop = { [noted]: { pubkey: noted, address: 'E', satori: '2.5' } };
  await openApp(page);
  await page.evaluate(([w, p]) => window.satori.setup({ walletWords: w, passphrase: p }), [`0x${bytesToHex(node("m/44'/60'/0'/0/0").privateKey)}`, PASS]);
  await expect.poll(() => central.airdropSent.length, { timeout: LOAD_TIMEOUT }).toBeGreaterThan(0);
  expect(central.airdropSent.at(-1)).toHaveLength(1); // its one key: nothing of the words' is looked under
  expect(await page.evaluate(() => window.satori.subWallets())).toBe(null);
  await page.evaluate(([w, p]) => window.satori.resetPassphrase({ walletWords: w, passphrase: p }), [words, 'another passphrase']);
  await expect(page.locator('[data-test=evrmore-card]')).toContainText('Recorded: 2.5 SATORI from Evrmore on Receive 0', { timeout: LOAD_TIMEOUT });
  expect(central.airdropSent.at(-1)).toHaveLength(201);
  expect((await page.evaluate(() => window.satori.subWallets())).rows).toHaveLength(21);
});
