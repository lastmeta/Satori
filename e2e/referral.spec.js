// Referral in the app (docs/design/base.md#referral-invite-links), against the fake D6 behind /rpc and the stub
// central2 as base.spec.js: an invite link opened by a new neuron sends nothing, and Set up says who invited; Stake
// registers its referrer from the wallet first; the neuron's own invite link names the wallet, and Share says what it
// earns.
import { expect, test } from '@playwright/test';
import { fakeSatori, E18 } from '../test/fake-satori.js';
import { INVITE_EARNS } from '../src/ui/format.js';
import { openApp, LOAD_TIMEOUT } from './load.js';
import { stubCentral } from './stub.js';

const PASS = 'correct horse battery';
const ROUND = 20741;
const REFERRER = '0x' + 'ab'.repeat(20);
const INVITED = 'You were invited by 0xabab…abab. When the Satori contract pays you, they earn a 5% bonus, and it costs you nothing.';

const fact = (page, name) => page.locator(`[data-test=base-${name}]`);
const go = (page, tab) => page.evaluate((t) => window.satori.go(t), tab);

test('an invite link: held on the visit, registered by the wallet at Stake; the neuron\'s own link is the wallet\'s', async ({ context, page }) => {
  test.setTimeout(300_000);
  const chain = fakeSatori({ round: ROUND, hour: 9 });
  const { s, rpc } = chain;
  await stubCentral(context, { rpc });
  await openApp(page, `/?ref=${REFERRER}`);
  // the Set up card her friend meets says who invited
  await expect(page.locator('.setup [data-test=setup-invited]')).toHaveText(INVITED);
  await page.evaluate((p) => window.satori.setup({ passphrase: p }), PASS);
  await expect(page.locator('[data-test=alias]')).toHaveText(/^0x[0-9a-fA-F]{40}$/, { timeout: LOAD_TIMEOUT });
  const base = await page.evaluate(() => window.satori.base());
  const I = base.alias.address.toLowerCase();
  const V = base.wallet.address.toLowerCase();
  expect(base.pendingReferrer).toBe(REFERRER);
  expect(base.inviteLink).toBe(`http://localhost:5180/?ref=${base.wallet.address}`);
  expect(rpc.sent).toHaveLength(0); // opening the link sends nothing

  // the Wallet tab says who invited, beside Stake; the Referral card, with the invite link, is on Satori Contract, which
  // a wallet with nothing staked reaches from the nav (a phone: Menu)
  await go(page, 'wallet');
  await expect(fact(page, 'referral-note')).toBeVisible();
  await expect(fact(page, 'referral-note')).toContainText('Staking, or your first prediction in the Game tab, registers them as your referral');
  await page.locator('[data-test=nav-contract]').click();
  await expect(fact(page, 'referral')).toBeVisible();
  await expect(fact(page, 'referral')).toHaveText(/^Invited by 0xabab…abab, registered when you stake$/);
  await expect(fact(page, 'invite')).toBeVisible();
  await expect(fact(page, 'invite')).toHaveText(base.inviteLink);
  await expect(page.locator('[data-test=contract-referral-card]').getByText(INVITE_EARNS)).toBeVisible();
  const computer = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  await go(page, 'home');
  await page.locator('[data-test=tab-menu]').click();
  await page.locator('[data-test=tab-contract]').click();
  await expect(fact(page, 'invite')).toBeVisible();
  await page.setViewportSize(computer);
  await go(page, 'wallet');

  // Share, top right: the invite link to the device's share sheet (a stub here), else copied
  await page.evaluate(() => { window.__shared = []; navigator.share = async (d) => void window.__shared.push(d); });
  await page.locator('[data-test=share]').click();
  expect(await page.evaluate(() => window.__shared)).toEqual([{ title: 'Satori app', url: base.inviteLink }]);
  await page.evaluate(() => { navigator.share = undefined; });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.locator('[data-test=share]').click();
  await expect(page.locator('[data-test=share]')).toHaveText('Invite link copied');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(base.inviteLink);

  rpc.eth[I] = 10n ** 17n;
  rpc.eth[V] = 10n ** 17n;
  s.balance[V] = 100n * E18;
  await fact(page, 'refresh').click();
  await expect(fact(page, 'wallet-satori')).toHaveText('100');
  await go(page, 'settings');
  await page.getByLabel('Wallet passphrase', { exact: true }).fill(PASS);
  await page.getByRole('button', { name: 'Unlock' }).click();
  await expect(page.locator('[data-test=wallet-state]')).toHaveText('Unlocked');
  await page.getByRole('button', { name: 'Wallet words' }).click(); // a word list first: ArrowJS 1.0.6 reuses its <li> for other lists
  await page.getByLabel('Wallet passphrase to show the backup').fill(PASS);
  await page.locator('[data-test=backup-prompt]').getByRole('button', { name: 'Show' }).click();
  await page.getByRole('button', { name: 'Hide' }).click();
  await go(page, 'wallet');
  await page.getByRole('button', { name: 'Stake with this app' }).click();
  await expect(fact(page, 'result')).toHaveText('Staked with this app.', { timeout: 30_000 });

  expect(rpc.sent.map((t) => [t.from, t.functionName])).toEqual([
    [V, 'setReferral'], [I, 'setPredictorFee'], [I, 'setAllowedDelegator'], [V, 'delegatePredictionPower'],
  ]);
  expect(s.referral[V]).toBe(REFERRER);
  await expect(fact(page, 'referral-note')).toBeHidden();
  await expect(page.locator('[data-test=base-txs] code').first()).toHaveText(/^Wallet: registers who invited you 0x/);
  expect((await page.evaluate(() => window.satori.base())).pendingReferrer).toBeNull();
  await go(page, 'contract');
  await expect(fact(page, 'referral')).toBeVisible();
  await expect(fact(page, 'referral')).toHaveText(/^0xabab…abab$/i);

  const size = page.viewportSize();
  const box = (sel) => page.locator(sel).first().boundingBox();
  // Share with no share sheet also says, for a few seconds, what the link earns: the header keeps its height (a computer,
  // and a narrow window, the wallet unlocked), and the Game's screen gives the line its room, its buttons above the bar
  const said = page.locator('[data-test=share-said]');
  for (const [width, height] of [[1280, 720], [1100, 720], [360, 740]]) {
    await page.setViewportSize({ width, height });
    await go(page, 'game');
    await expect(said).toBeHidden({ timeout: 10_000 });
    const before = (await box('header.top')).height;
    await page.locator('[data-test=share]').click();
    await expect(page.locator('[data-test=share]')).toHaveText('Invite link copied');
    await expect(said).toHaveText(INVITE_EARNS);
    expect((await box('header.top')).height, `header at ${width}`).toBe(before);
    if (width === 360) {
      await page.waitForTimeout(500); // eased in
      const [game, bar] = [await box('.game'), await box('nav.tabbar')];
      expect(game.y + game.height).toBeLessThanOrEqual(bar.y + 0.5);
    }
    await expect(said).toBeHidden({ timeout: 10_000 });
  }

  await page.setViewportSize({ width: 390, height: 844 });
  const [h1, top, share] = [await box('header.top h1'), await box('header.top'), await box('[data-test=share]')];
  expect(h1.height).toBeLessThan(40); // "Satori app" on one line, with Lock and Share beside it
  expect(share.x + share.width).toBeLessThanOrEqual(top.x + top.width + 0.5);
  await page.waitForTimeout(400);
  await page.screenshot({ path: process.env.SHOTS ? 'docs/screenshots/referral.png' : test.info().outputPath('referral.png'), fullPage: true });
  await page.setViewportSize(size);
});

test('Set up says who invited only for a valid ?ref=, and only on its first step', async ({ context, page }) => {
  await stubCentral(context);
  const line = page.locator('[data-test=setup-invited]');
  for (const url of ['/', '/?ref=0x1234', `/?ref=0x${'0'.repeat(40)}`]) {
    await openApp(page, url);
    await expect(page.getByRole('button', { name: 'Create a wallet' })).toBeVisible();
    await expect(line, url).toBeHidden();
  }
  await openApp(page, `/?ref=${REFERRER}`);
  await expect(line).toBeVisible();
  await page.getByRole('button', { name: 'Create a wallet' }).click(); // the next step
  await expect(page.getByRole('button', { name: 'I wrote them down' })).toBeVisible();
  await expect(line).toBeHidden();
});

