// The installed app (docs/design/pwa.md) against a build: `npm run e2e:pwa`
// builds, then runs this against `vite preview` on :5181
// (playwright.pwa.config.js). Each test launches Chrome with its own profile,
// as a person's browser: Playwright's usual contexts are incognito, where
// nothing is installable. Every host but localhost is unresolvable, and a
// build's central (prod) is routed to the stub, so nothing leaves this box.
import { expect, test, chromium } from '@playwright/test';
import { readFileSync, writeFileSync } from 'node:fs';
import { loaded, reloadApp, polled, LOAD_TIMEOUT } from './load.js';
import { stubCentral } from './stub.js';
import { fakeSatori, E18 } from '../test/fake-satori.js';
import { CSP } from '../csp.js';

const APP = 'http://localhost:5181/';
const PROD = 'https://network.satorinet.io'; // a build's central
const T0 = Math.floor(Date.now() / 1000) - 3600;
const BATCH = [{
  id: 1, observed_at: `${T0}.5`, value: '67000.5', hash: '', stream_id: 1, stream_uuid: 'u-btc', ts: new Date(T0 * 1000).toISOString().slice(0, -1),
  stream: { id: 1, uuid: 'u-btc', name: 'bitcoin', author: null, secondary: null, target: null, meta: null, description: null },
}];

/** Chrome with a profile of its own (or the one in `dir`); `args` added; `rpc`: a fake chain at /rpc. → { context, stub } */
async function launch(args = [], dir = test.info().outputPath(`profile-${Date.now()}`), rpc = null) {
  const context = await chromium.launchPersistentContext(dir, {
    channel: 'chrome', headless: true,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost', '--bypass-app-banner-engagement-checks', ...args],
  });
  const stub = await stubCentral(context, { url: PROD, rpc });
  stub.batch = BATCH;
  await context.addInitScript(() => {
    window.violations = [];
    document.addEventListener('securitypolicyviolation', (e) => window.violations.push(`${e.violatedDirective} ${e.blockedURI}`));
    window.persistCalls = 0;
    const persist = StorageManager.prototype.persist;
    StorageManager.prototype.persist = function counted() { window.persistCalls++; return persist.call(this); };
  });
  return { context, stub };
}

const status = (page) => page.evaluate(() => window.satori.status());
const controlled = (page) => page.evaluate(() => !!navigator.serviceWorker.controller);

test.describe.serial('a build, in a browser profile', () => {
  let context;
  let stub;
  let page;
  test.beforeAll(async () => {
    ({ context, stub } = await launch());
    page = context.pages()[0];
  });
  test.afterAll(() => context?.close());

  test('the manifest is valid and installable; the service worker precaches and controls the page; Install and storage on Setup and Home', async () => {
    await page.goto(APP);
    expect(await loaded(page)).toBe('setup');
    const cdp = await context.newCDPSession(page);
    const m = await cdp.send('Page.getAppManifest');
    expect(m.url).toBe(`${APP}manifest.webmanifest`);
    expect(m.errors).toEqual([]);
    expect(JSON.parse(m.data)).toMatchObject({ name: 'Satori app', short_name: 'Satori', start_url: '/', scope: '/', display: 'standalone',
      theme_color: '#f6f7f9', background_color: '#f6f7f9' });
    expect(JSON.parse(m.data).icons.map((i) => `${i.sizes} ${i.purpose ?? 'any'}`)).toEqual(['192x192 any', '512x512 any', '512x512 maskable']);
    for (const icon of ['icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png']) {
      expect((await context.request.get(APP + icon)).headers()['content-type']).toBe('image/png');
    }
    await expect.poll(async () => (await cdp.send('Page.getInstallabilityErrors')).installabilityErrors).toEqual([]);

    // The worker: served with the CSP, and installed with the page and the hashed assets in its cache.
    const sw = await context.request.get(`${APP}sw.js`);
    expect(sw.headers()['content-security-policy']).toBe(CSP);
    expect(sw.headers()['content-type']).toMatch(/javascript/);
    await page.evaluate(() => navigator.serviceWorker.ready);
    const cached = await page.evaluate(async () => {
      const [name] = await caches.keys();
      return (await (await caches.open(name)).keys()).map((r) => new URL(r.url).pathname);
    });
    expect(cached).toContain('/');
    expect(cached.filter((p) => /^\/assets\/duckdb-(eh-.*\.wasm|browser-eh\.worker-.*\.js)$/.test(p))).toHaveLength(2);
    expect(cached.some((p) => p.includes('-mvp'))).toBe(false);

    // Setup: Install (Chromium's prompt was offered), no storage request yet.
    const s0 = await status(page);
    expect(s0.app).toEqual({ installed: false, canInstall: true, update: false, addTo: null });
    expect(s0.storage).toEqual({ persisted: expect.any(Boolean), usage: expect.any(Number), quota: expect.any(Number) });
    await expect(page.locator('[data-test=install]').filter({ visible: true })).toHaveText('Install Satori');
    expect(await page.evaluate(() => window.persistCalls)).toBe(0);

    // Home: persistent storage asked for right after setup; the storage line and Install by the keys.
    await page.evaluate(() => window.satori.setup({ passphrase: 'pass phrase' }));
    await expect.poll(() => page.evaluate(() => window.persistCalls)).toBe(1);
    const s1 = await status(page);
    await expect(page.locator('[data-test=storage]')).toHaveText(s1.storage.persisted ? /^Storage: kept · \d/
      : /^Storage: the browser may clear it; install Satori or back up your words · [\d.]+ MB of [\d.]+ GB used$/);
    await page.evaluate(() => window.satori.go('settings'));
    await expect(page.locator('#settings-device [data-test=install]')).toBeVisible();
    await expect(page.locator('#settings-device [data-test=install-hint]')).toHaveText('Keeps your keys, and runs in its own window.');

    // Home offers Install as advice, once (not only after "Was asleep"): Install, or Not now, kept on this device
    stub.noWalletAddress = true; // a central that does not say whom it pays: no mismatch's card before it
    await page.evaluate(() => window.satori.setCentral('')); // registers again
    await page.evaluate(() => window.satori.backup('wallet', 'pass phrase')); // the backup's advice first, then Install's
    await page.evaluate(() => window.satori.go('home'));
    await expect(page.locator('[data-test=action]')).toHaveAttribute('data-action', 'install');
    await expect(page.locator('[data-test=action-text]')).toHaveText('Install it: it opens in its own window, and keeps your keys.');
    await expect(page.locator('[data-test=action-button]')).toHaveText('Install');
    await page.locator('[data-test=action-dismiss]').click(); // Not now
    await expect(page.locator('[data-test=action]')).toBeHidden();
    expect((await page.evaluate(() => window.satori.health())).reasons.map((r) => r.id)).not.toContain('install');

    // The first poll runs at once after setup: central's stream stored and forecast.
    expect((await polled(page)).lastPoll).toMatchObject({ streams: 1, new: 1, predicted: 1 });

    // A reload is the worker's: the page comes from it, and asks for storage again unless it is kept. DuckDB's wasm is
    // its cache's, so the opening line says the engine starts, never that it downloads (once, every
    // visit read "downloading the engine, 1.2 of 5.1 MB", though no byte of it crossed the network).
    await page.evaluate(() => window.satori.go('settings')); // "Opening…" on its own line: the last visit's Home not drawn
    await context.addInitScript(() => {
      window.openingWords = [];
      new MutationObserver(() => {
        const t = document.querySelector('[data-test=opening]')?.textContent;
        if (t?.startsWith('Opening…') && window.openingWords.at(-1) !== t) window.openingWords.push(t);
      }).observe(document, { subtree: true, childList: true, characterData: true });
    });
    const res = await page.reload();
    expect(res.fromServiceWorker()).toBe(true);
    expect(await loaded(page)).toBe('home');
    expect(await controlled(page)).toBe(true);
    const words = await page.evaluate(() => window.openingWords);
    expect(words).toContain('Opening… starting the engine…');
    expect(words.filter((w) => w.includes('download'))).toEqual([]);
    await page.evaluate(() => window.satori.go('home'));
    await expect(page.locator('[data-test=action]')).toBeHidden(); // Install's card stays put away
    await expect.poll(() => page.evaluate(() => window.persistCalls)).toBe(s1.storage.persisted ? 0 : 1);
    expect(stub.registered.length).toBe(3); // central's calls still reach it (the stub) under the worker (setup, setCentral, reload)
    expect(await page.evaluate(() => window.violations)).toEqual([]);
  });

  test('offline: the page, DuckDB and the stored neuron load from the cache; central, Base and /llms.txt fail and say so', async () => {
    expect((await polled(page)).lastPoll).toMatchObject({ streams: 1, new: 1, predicted: 1 }); // the reload kept the schedule
    const { alias, wallet } = await status(page);

    await context.unroute(`${PROD}/**`); // central is now only the network, which is gone
    await context.setOffline(true);
    try {
      expect(await context.serviceWorkers()[0].evaluate(() => fetch('/').then(() => 'online', () => 'offline'))).toBe('offline');
      const res = await page.reload();
      expect(res.fromServiceWorker()).toBe(true); // network first failed: the cached page
      expect(await loaded(page)).toBe('home'); // DuckDB's worker and wasm from the cache, the keys from OPFS
      await expect(page.locator('[data-test=alias]')).toHaveText(alias);
      await expect(page.locator('[data-test=wallet]')).toHaveText(wallet);
      await expect(page.locator('[data-test=stream]')).toHaveCount(1);
      await expect(page.locator('[data-test=last-poll]')).toContainText('1 streams, 1 new, 1 predicted');
      await expect(page.locator('[data-test=registered]')).toHaveText(/^No: Satori Service unreachable/);
      await expect(page.locator('[data-test=base-error]')).toContainText('The chain did not answer');
      expect(await page.evaluate(() => fetch('/llms.txt').then(() => 'fetched', () => 'failed'))).toBe('failed'); // never cached
      expect(await page.evaluate(() => window.violations)).toEqual([]);
    } finally {
      await context.setOffline(false);
    }
  });

  test('a reload that finds a new version runs it: the new worker takes over, with no "Update ready" and no second reload', async () => {
    const file = new URL('../dist/sw.js', import.meta.url);
    const built = readFileSync(file, 'utf8');
    writeFileSync(file, `${built}// a newer version\n`);
    try {
      await reloadApp(page);
      await page.evaluate(() => { window.sameDocument = true; });
      await expect.poll(() => page.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => !r.waiting && !r.installing && !!r.active
        && r.active.scriptURL.endsWith('/sw.js'))), { timeout: LOAD_TIMEOUT }).toBe(true);
      await page.waitForTimeout(1500);
      await expect(page.locator('[data-test=update]')).toBeHidden();
      expect(await page.evaluate(() => window.sameDocument)).toBe(true); // no reload
    } finally {
      writeFileSync(file, built);
    }
  });

  test('a new version found later (back to the page) waits for "Update ready, reload", and the page never reloads on its own', async () => {
    await reloadApp(page);
    const file = new URL('../dist/sw.js', import.meta.url);
    const built = readFileSync(file, 'utf8');
    writeFileSync(file, `${built}// a new version\n`);
    try {
      await page.evaluate(() => { window.sameDocument = true; });
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); // back to the page: it looks for a new version
      await expect(page.locator('[data-test=update]')).toBeVisible({ timeout: LOAD_TIMEOUT });
      expect((await status(page)).app.update).toBe(true);
      await page.waitForTimeout(2000);
      expect(await page.evaluate(() => window.sameDocument)).toBe(true);

      await Promise.all([page.waitForEvent('load'), page.locator('[data-test=update]').click()]);
      expect(await loaded(page)).toBe('home');
      expect(await page.evaluate(() => window.sameDocument)).toBeUndefined();
      expect(await page.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => !r.waiting && !!r.active))).toBe(true);
      await expect(page.locator('[data-test=update]')).toBeHidden();
      expect(await controlled(page)).toBe(true);
    } finally {
      writeFileSync(file, built);
    }
  });
});

test('an app window (the window an installed app opens in) and a tab: one neuron', async () => {
  const { context } = await launch([`--app=${APP}`]);
  try {
    const app = context.pages()[0];
    if (app.url() !== APP) await app.goto(APP); // the window may still be opening
    expect(await loaded(app)).toBe('setup');
    expect(await app.evaluate(() => matchMedia('(display-mode: standalone)').matches)).toBe(true);
    expect((await status(app)).app).toEqual({ installed: true, canInstall: false, update: false, addTo: null });
    await expect(app.locator('[data-test=install]').filter({ visible: true })).toHaveCount(0);
    await app.evaluate(() => window.satori.setup({ passphrase: 'pass phrase' }));
    await app.evaluate(() => window.satori.go('settings'));
    await expect(app.locator('[data-test=storage]')).toBeVisible();

    const tab = await context.newPage();
    await tab.goto(APP);
    expect(await loaded(tab)).toBe('elsewhere');
    await app.close();
    await expect(tab.locator('body')).toHaveAttribute('data-screen', 'home', { timeout: 60_000 }); // the app window gone, the tab runs it: no reload
  } finally {
    await context.close();
  }
});

// ── Home's offer of the daily reminder to someone who missed a day (docs/design/push.md): only a build can take it ──

const WORDS = JSON.parse(readFileSync(new URL('../test/fixtures/alias-parity.json', import.meta.url))).vectors[2].words;
const REMIND_TEXT = "Missed a day? Each day at this time, Satori sends today's predictions if it can, or reminds you to open it.";
const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/e2e';

/**
 * The browser's push service and permission prompt, stood in at the page's edge (no host but this one resolves, and
 * headless Chrome has no prompt to answer): the subscription is kept on this origin, `e2e-permission` there is the
 * person's answer ('wait': the prompt stays open till window.allow()), `e2e-slow` a read of the subscription that takes
 * that many ms, window.asked counts the prompts, window.cards each card Home's action box held while on screen ('none': no card). The push server
 * (/push/) answers as push/ does. → what was posted to it
 */
async function pushStubs(context) {
  const posted = [];
  await context.route(`${APP}push/**`, (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() === 'POST') posted.push({ path, body: req.postDataJSON() });
    return route.fulfill({ json: path === '/push/key' ? { key: 'key' } : { minute: 581 } });
  });
  await context.addInitScript((endpoint) => {
    const sub = () => ({ endpoint, toJSON: () => ({ endpoint }) });
    PushManager.prototype.getSubscription = async () => {
      await new Promise((r) => setTimeout(r, Number(localStorage.getItem('e2e-slow') ?? 0)));
      return localStorage.getItem('e2e-push') ? sub() : null;
    };
    PushManager.prototype.subscribe = async () => (localStorage.setItem('e2e-push', '1'), sub());
    window.asked = 0;
    Notification.requestPermission = async () => {
      window.asked++;
      if (localStorage.getItem('e2e-permission') === 'wait') return new Promise((r) => { window.allow = () => r('granted'); });
      return localStorage.getItem('e2e-permission') ?? 'granted';
    };
    window.cards = [];
    new MutationObserver(() => {
      const box = document.querySelector('[data-test=action]');
      if (!box?.closest('[data-test=home]').offsetParent) return; // Home not on screen yet
      const card = box.hidden ? 'none' : box.dataset.action;
      if (window.cards.at(-1) !== card) window.cards.push(card);
    }).observe(document, { subtree: true, childList: true, attributes: true });
  }, ENDPOINT);
  return posted;
}

/** The fake chain, its reads left unanswered from `hold()` till the function it returns is called (as stub.hold). */
function holdableChain() {
  const chain = fakeSatori({ round: 20741, hour: 9 });
  const { http } = chain.rpc;
  let answer = Promise.resolve();
  chain.rpc.http = async (body) => { await answer; return http(body); };
  chain.hold = () => {
    let release;
    answer = new Promise((r) => { release = r; });
    return release;
  };
  return chain;
}

/**
 * Someone back after three days: the app set up with its words (backed up, so no card for that) on a clock three days
 * behind, closed, and opened again today. `chain`: a fake one, the wallet's SATORI staked with its alias there; `play`: how it
 * plays; `today`: the day it is opened again, if not the real one. → { context, page, posted, alias, wallet }
 */
async function comeBack({ chain = null, play = null, today = null } = {}) {
  const dir = test.info().outputPath('profile');
  const first = await launch([], dir, chain?.rpc);
  const then = first.context.pages()[0];
  await then.clock.setSystemTime((today ?? Date.now()) - 3 * 86400_000);
  await then.goto(APP);
  expect(await loaded(then)).toBe('setup');
  await then.evaluate((w) => window.satori.setup({ passphrase: 'pass phrase', walletWords: w }), WORDS);
  await polled(then);
  const { wallet, alias } = await status(then);
  if (chain) {
    chain.s.delegateOf[wallet.toLowerCase()] = alias.toLowerCase();
    Object.assign(chain.rpc.eth, { [alias.toLowerCase()]: E18, [wallet.toLowerCase()]: E18 }); // gas: no warning takes the card
    chain.s.balance[wallet.toLowerCase()] = 100n * E18; // SATORI behind the stake
    await then.evaluate(() => window.satori.setBaseRpc('/rpc'));
    await expect.poll(async () => (await then.evaluate(() => window.satori.base())).wallet.staked).toBe('alias');
  }
  if (play) await then.evaluate((m) => window.satori.setPlay(m), play);
  await first.context.close();

  const { context } = await launch([], dir, chain?.rpc);
  const posted = await pushStubs(context);
  const page = context.pages()[0];
  if (today) await page.clock.setSystemTime(today);
  await page.goto(APP);
  expect(await loaded(page)).toBe('home');
  return { context, page, posted, alias, wallet };
}

const actionCard = (page) => page.locator('[data-test=action]');
const reasons = (page) => page.evaluate(async () => (await window.satori.health()).reasons.map((r) => r.id));

test("Home offers the daily reminder after days away, and one press turns it on, as Settings' On does", async () => {
  // in February, with a chain that answers: the offer is the one card in the pictures (the Evrmore one is gone by then)
  const { context, page, posted, alias } = await comeBack({ chain: holdableChain(), today: Date.parse('2027-02-15T17:00:00Z') });
  try {
    await expect(actionCard(page)).toHaveAttribute('data-action', 'reminder');
    await expect(page.locator('[data-test=action-text]')).toHaveText(REMIND_TEXT);
    await expect(page.locator('[data-test=action-button]')).toHaveText('Turn on reminder');
    await expect(page.locator('[data-test=action-dismiss]')).toHaveText('Not now');
    const { days } = await page.evaluate(() => window.satori.health());
    expect(days.slice(-3, -1).map((d) => [d.code, d.ran])).toEqual([['closed', false], ['closed', false]]); // the calendar's two
    expect(await reasons(page)).toContain('reminder');
    // the pictures agree with themselves: "Staked" on the wallet's card is of SATORI, and the Contract chip says no otherwise
    await expect(page.locator('[data-test=home-satori]')).toHaveText('100');
    await expect(page.locator('[data-channel=contract] [data-test=chip-text]')).not.toHaveText('No SATORI staked');
    await expect(page.locator('[data-test=health-title]')).toHaveText('Predicted'); // at rest, the same in both
    await page.setViewportSize({ width: 390, height: 844 });
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${process.env.SHOTS ? 'docs/screenshots' : test.info().outputPath()}/home-reminder-phone-${scheme}.png` });
    }

    // the next visit: the last visit's card, then the live one, and the box never empties or shows another between them
    await reloadApp(page);
    await expect(actionCard(page)).toHaveAttribute('data-held', 'false');
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => window.cards)).toEqual(['reminder']);

    // refused: said on the card as Settings says it, and nothing is on
    await page.evaluate(() => localStorage.setItem('e2e-permission', 'denied'));
    await page.locator('[data-test=action-button]').click();
    await expect(page.locator('[data-test=action-reminder-error]')).toBeVisible();
    await expect(page.locator('[data-test=action-reminder-error]')).toHaveText(/^Notifications are blocked for this site: /);
    await expect(actionCard(page)).toHaveAttribute('data-action', 'reminder');
    expect(await page.evaluate(() => window.asked)).toBe(1);
    expect(posted).toEqual([]);

    // allowed: asked again, this browser subscribed, the server told the alias and this time of day, Settings reads On
    await page.evaluate(() => localStorage.removeItem('e2e-permission'));
    await page.locator('[data-test=action-button]').click();
    await expect(actionCard(page)).not.toHaveAttribute('data-action', 'reminder');
    expect(await page.evaluate(() => window.asked)).toBe(2);
    expect(posted).toEqual([{ path: '/push/subscribe',
      body: { subscription: { endpoint: ENDPOINT }, player: alias, tz: expect.any(String), minute: expect.any(Number) } }]);
    expect(await page.evaluate(() => window.satori.reminder())).toMatchObject({ supported: true, on: true, minute: 581 });
    await page.evaluate(() => window.satori.go('settings'));
    await expect(page.locator('[data-test=reminder-on]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-test=reminder-text]')).toHaveText(/^Each day at .*, Satori sends today's predictions if it can, or reminds you to open it\.$/);
    await reloadApp(page);
    await page.evaluate(() => window.satori.go('home'));
    await page.waitForTimeout(500);
    expect(await reasons(page)).not.toContain('reminder');
    expect(await page.evaluate(() => window.violations)).toEqual([]);
  } finally {
    await context.close();
  }
});

test("Home's offer of the daily reminder, put away, stays away after a reload, by the person or an agent", async () => {
  const { context, page, posted } = await comeBack();
  try {
    await expect(actionCard(page)).toHaveAttribute('data-action', 'reminder');
    for (const putAway of [() => page.locator('[data-test=action-dismiss]').click(), () => page.evaluate(() => window.satori.dismiss('reminder'))]) {
      await putAway();
      await expect(actionCard(page)).not.toHaveAttribute('data-action', 'reminder');
      await reloadApp(page);
      await page.waitForTimeout(500);
      await expect(actionCard(page)).not.toHaveAttribute('data-action', 'reminder');
      expect(await reasons(page)).not.toContain('reminder');
      expect(await page.evaluate(() => window.satori.reminder())).toMatchObject({ supported: true, on: false });
      // forgotten, as on another device: offered again, for the agent's turn
      await page.evaluate(() => localStorage.removeItem('satori-reminder-advice'));
      await reloadApp(page);
      await expect(actionCard(page)).toHaveAttribute('data-action', 'reminder');
    }
    expect(posted).toEqual([]);
  } finally {
    await context.close();
  }
});

test('put away in one tab, the offer stays away in the tab that was waiting and takes over', async () => {
  const { context, page } = await comeBack();
  try {
    await expect(actionCard(page)).toHaveAttribute('data-action', 'reminder');
    const waiting = await context.newPage();
    await waiting.goto(APP);
    expect(await loaded(waiting)).toBe('elsewhere');
    await page.locator('[data-test=action-dismiss]').click();
    await page.close();
    await expect.poll(() => waiting.evaluate(() => document.body.dataset.screen), { timeout: LOAD_TIMEOUT }).toBe('home');
    await expect(actionCard(waiting)).toHaveAttribute('data-held', 'false');
    await waiting.waitForTimeout(500);
    expect(await reasons(waiting)).not.toContain('reminder');
  } finally {
    await context.close();
  }
});

test("by hand and staked, the server ends up told the alias, however late the chain answers: during the permission prompt too", async () => {
  const chain = holdableChain();
  const { context, page, posted, alias, wallet } = await comeBack({ chain, play: 'manual' });
  try {
    // back on the Game (where a by-hand player was), then Home: no last visit's card holds the button
    await page.evaluate(() => localStorage.setItem('e2e-permission', 'wait'));
    await page.goto(`${APP}#game`);
    const answer = chain.hold();
    await reloadApp(page);
    await page.evaluate(() => window.satori.go('home'));
    await page.locator('[data-test=action-button]').click(); // the chain unanswered
    await expect.poll(() => page.evaluate(() => window.asked)).toBe(1);
    answer();
    await expect(page.locator('[data-test=home-staked]')).toBeVisible(); // the screen's own copy of the answer, not only the chain's
    await page.evaluate(() => window.allow());
    await expect.poll(() => posted.at(-1)?.body.player).toBe(alias);
    expect(posted.map((p) => p.body.player)).toEqual([alias]);
    // unstaked: the next read of the chain tells the server the wallet, which plays now
    delete chain.s.delegateOf[wallet.toLowerCase()];
    await page.evaluate(() => window.satori.base());
    await expect.poll(() => posted.map((p) => p.body.player)).toEqual([alias, wallet]);
  } finally {
    await context.close();
  }
});

test('by hand and staked, a chain that does not answer never puts the wallet where the server watched the alias', async () => {
  const chain = holdableChain();
  const { context, page, posted, alias } = await comeBack({ chain, play: 'manual' });
  try {
    // the chain stops answering while the server is being told
    await context.route(`${APP}push/subscribe`, async (route) => {
      chain.rpc.state.down = true;
      await page.evaluate(() => window.satori.base()); // read again, unanswered
      await route.fallback();
    });
    await page.locator('[data-test=action-button]').click();
    await expect.poll(() => posted.length).toBe(1);
    expect(posted[0].body.player).toBe(alias);
    await page.waitForTimeout(1500);
    await reloadApp(page);
    await expect.poll(async () => (await page.evaluate(() => window.satori.base())).error).not.toBe('');
    await page.evaluate(() => window.satori.setReminder(true)); // On again, the chain still unanswered
    await page.waitForTimeout(1500);
    expect(posted.map((p) => p.body.player)).toEqual([alias, alias]);
  } finally {
    await context.close();
  }
});

test("the last visit's offer stays through a slow read of the switch: no other card between", async () => {
  const chain = holdableChain(); // never held here: it answers at once
  const { context, page } = await comeBack({ chain });
  try {
    await expect(actionCard(page)).toHaveAttribute('data-action', 'reminder');
    await reloadApp(page); // the offer is now the last visit's card
    await expect(actionCard(page)).toHaveAttribute('data-action', 'reminder');
    await page.evaluate(() => localStorage.setItem('e2e-slow', '4000'));
    await reloadApp(page);
    await page.waitForTimeout(6000);
    expect(await page.evaluate(() => window.cards)).toEqual(['reminder']);
    // turned on elsewhere (an agent's call): the card goes at once
    await page.evaluate(() => window.satori.setReminder(true));
    await expect(actionCard(page)).not.toHaveAttribute('data-action', 'reminder');
  } finally {
    await context.close();
  }
});

test('nothing staked: the server hears the day is done after a poll, once, and a stake that day takes the word back', async () => {
  const chain = holdableChain(); // never held here: it answers at once
  const { context } = await launch([], test.info().outputPath('profile'), chain.rpc);
  const posted = await pushStubs(context);
  const page = context.pages()[0];
  const told = () => posted.filter((p) => p.path === '/push/done').map((p) => p.body);
  try {
    await page.goto(APP);
    expect(await loaded(page)).toBe('setup');
    await page.evaluate((w) => window.satori.setup({ passphrase: 'pass phrase', walletWords: w }), WORDS);
    await polled(page); // the Satori Service took today's predictions
    await page.evaluate(() => window.satori.setBaseRpc('/rpc'));
    await reloadApp(page); // from its start on the fake chain: no late answer of the public RPC's
    // the load's own batch check, over: the next is hours on, so only a poll can tell what follows
    await expect.poll(() => page.evaluate(async () => {
      const b = await window.satori.base();
      return b.lastCheck && !b.checking && b.wallet.staked;
    }), { timeout: 60_000 }).toBe('none');
    await page.waitForTimeout(1000);
    await page.evaluate(() => window.satori.setReminder(true));
    await page.waitForTimeout(500);
    expect(told()).toEqual([]); // turned on, nothing read or sent since
    await page.evaluate(() => window.satori.poll()); // nothing new to send: the Service has them
    await expect.poll(() => told().length).toBe(1);
    expect(told()[0]).toEqual({ endpoint: ENDPOINT, at: expect.any(Number) });
    await page.evaluate(() => window.satori.base());
    await page.waitForTimeout(500);
    expect(told()).toHaveLength(1);
    const { wallet, alias } = await status(page);
    chain.s.delegateOf[wallet.toLowerCase()] = alias.toLowerCase();
    chain.s.balance[wallet.toLowerCase()] = 100n * E18;
    await page.evaluate(() => window.satori.base()); // the stake read: the chain can say now
    await expect.poll(() => told().at(-1)).toEqual({ endpoint: ENDPOINT, at: null });
    expect(told()).toHaveLength(2);
  } finally {
    await context.close();
  }
});
