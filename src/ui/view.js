// The shell: the header, the tabs (Game · Home · Satori Service · Satori Contract · Streams · Models · Market · Wallet · Settings: on a phone a bar of Game, Home
// and Menu holding the rest, with Wallet after them in the Satori phone app (appbar.js); on a computer a top nav; hash routes #game … #settings, #models/<id>), and the screens before Home: Setup, "Unlock to finish the update",
// "open in another tab", "could not start", "the database can't be opened". ArrowJS. Every screen and tab is built once and shown or hidden, so
// typing is never lost to a re-render. Secrets typed into forms are read on submit, not kept in state.
import { html, watch } from '@arrow-js/core';
import { MIN_PASSPHRASE } from '../keys/index.js';
import { state, otherWallets } from './state.js';
import { form, wordList } from './parts.js';
import { lockInText, engineText, openingText, shortHash, invitedNote, INVITE_EARNS, WHAT_IS } from './format.js';
import { home } from './home.js';
import { gameTab } from './game.js';
import { streamsTab } from './streams.js';
import { modelsTab, watchModelWidth } from './models.js';
import { walletLabel, walletTab } from './wallet.js';
import { marketTab } from './market.js';
import { devFeeTab } from './devfee.js';
import { adminTab } from './admin.js';
import { rolesTabs } from './roles.js';
import { safeTab } from './safe.js';
import { ROLES, ROLE_IDS } from '../neuron/roles.js';
import { settingsTab, install, runsText, askLine } from './settings.js';
import { here, dataLost } from './phone.js';
import { serviceTab, contractTab } from './pages.js';
import { EXPLAIN_URL } from './how.js';
import { SERVICE_STAKE } from '../central/index.js';
import { evrmoreSay } from '../neuron/evrmore.js';
import { watchSecrets } from './secretshown.js';
import { appBar, toWallet, watchBar } from './appbar.js';
import { closeThen, keepOverlayEntry } from './historyentries.js';

export { state };
export { CATALOG_SHOWN } from './streams.js';
export const TABS = ['game', 'home', 'service', 'contract', 'streams', 'models', 'market', 'wallet', 'devfee', 'admin', ...ROLE_IDS, 'safe', 'settings'];
/**
 * Tabs only some see: Dev Fee, a wallet in the dev fee's splitters (docs/design/devfee.md); Admin, the Satori contract's
 * admin (docs/design/admin.md).
 */
export const tabShown = (t) => (t === 'devfee' ? !!state.devFee.shown : t === 'admin' ? !!state.admin.shown
  : ROLE_IDS.includes(t) ? !!state.roles.of?.[t]?.held : t === 'safe' ? !!state.safe.safes?.length : true); // the other special keys (docs/design/roles.md), the Safe (safe.md)
/** The app bar's wallet: the one in use, by name, else its short address (docs/design/wallets.md#names). */
const appWallet = () => walletLabel(state.wallets.wallets.find((w) => w.active) ?? (state.wallet ? { address: state.wallet } : null));
const BAR = ['game', 'home']; // the phone's bar, then Menu (☰) with the rest: Home in the middle
const MENU = TABS.filter((t) => !BAR.includes(t));
const LABEL = { game: 'Game', market: 'Market', devfee: 'Dev Fee', admin: 'Admin', ...Object.fromEntries(ROLES.map((r) => [r.id, r.label])), safe: 'Safe', home: 'Home', models: 'Models', streams: 'Streams', wallet: 'Wallet', service: 'Satori Service', contract: 'Satori Contract', settings: 'Settings' };
const ICON = {
  // a game controller's outline
  game: () => html`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7h10a5 5 0 0 1 4.9 6l-.6 3a2.5 2.5 0 0 1-4.3 1.2L15 15H9l-2 2.2A2.5 2.5 0 0 1 2.7 16l-.6-3A5 5 0 0 1 7 7z"></path></svg>`,
  home: () => html`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 11l9-8 9 8v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"></path></svg>`,
  // three streams in, one model, a forecast out
  models: () => html`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 8h6M2 12h6M2 16h6"></path><rect x="8" y="5" width="8" height="14" rx="1.5"></rect><path d="M16 12h6"></path></svg>`,
  streams: () => html`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 17l5-6 4 4 8-9"></path></svg>`,
  // a shop: its awning over a counter
  market: () => html`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9l1.5-5h13L20 9M4 9h16M4 9a2.7 2.7 0 0 0 5.3 0 2.7 2.7 0 0 0 5.4 0 2.7 2.7 0 0 0 5.3 0M5.5 11.5V20h13v-8.5M10 20v-5h4v5"></path></svg>`,
  wallet: () => html`<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="6" width="18" height="13" rx="2"></rect><path d="M16 12h2"></path></svg>`,
  // a server, as Home's Service chip draws the Satori Service; a block, as its Contract chip draws the chain (each with its word)
  service: () => html`<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="7" rx="1.5"></rect><rect x="4" y="13" width="16" height="7" rx="1.5"></rect><path d="M8 7.5h.01M8 16.5h.01"></path></svg>`,
  contract: () => html`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5l8.5 4.75v9.5L12 21.5l-8.5-4.75v-9.5z"></path><path d="M3.5 7.25L12 12l8.5-4.75M12 12v9.5"></path></svg>`,
  // one line splitting in two: the dev fee's splitters
  devfee: () => html`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12h7c3 0 4-6 8-6h3M10 12c3 0 4 6 8 6h3M18 3l3 3-3 3M18 15l3 3-3 3"></path></svg>`,
  // a shield: the contract's admin
  admin: () => html`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5l8 3v6c0 5-3.4 8.6-8 10-4.6-1.4-8-5-8-10v-6z"></path><path d="M8.5 12l2.5 2.5 4.5-5"></path></svg>`,
  // a key: the other special keys (docs/design/roles.md), each with its word beside it
  ...Object.fromEntries(ROLE_IDS.map((id) => [id, () => html`<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="8" cy="12" r="4"></circle><path d="M12 12h9M18 12v3M21 12v2"></path></svg>`])),
  // a vault's door: the Safe
  safe: () => html`<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"></rect><circle cx="12" cy="12" r="3.5"></circle><path d="M12 8.5v-1M15.5 12h1M7 20v1.5M17 20v1.5"></path></svg>`,
  // a gear (three lines is the menu's)
  settings: () => html`<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"></circle><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1"></path><circle cx="12" cy="12" r="6.5"></circle></svg>`,
};
// a question in a ring
const HELP_ICON = () => html`<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M9.2 9.3a2.9 2.9 0 1 1 4.2 2.6c-.9.5-1.4 1.1-1.4 2.1M12 17.2h.01"></path></svg>`;
const MENU_ICON = () => html`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"></path></svg>`;
// the header's icons: share (one dot joined to two), and the theme: the sun in dark mode (to light), the moon in light
// a circular arrow: reload for the update
const REFRESH = () => html`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5"></path></svg>`;
const SHARE = () => html`<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="12" r="2.6"></circle><circle cx="18" cy="5.5" r="2.6"></circle><circle cx="18" cy="18.5" r="2.6"></circle><path d="M8.3 10.8l7.4-4.1M8.3 13.2l7.4 4.1"></path></svg>`;
const SUN = () => html`<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"></circle><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"></path></svg>`;
// the moon drawn to its box's right side, as the sun's rays reach: its edge lines up with the page's
const MOON = () => html`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M22 14.5A8 8 0 1 1 11.5 4a6.5 6.5 0 0 0 10.5 10.5z"></path></svg>`;
const isDark = () => state.theme === 'dark' || (state.theme === 'system' && state.systemDark);

export const RECOVERED_NOTICE = 'Recovered the database: unsaved changes from the last session were set aside.';

const show = (screen) => () => state.screen !== screen;
const showStep = (step) => () => state.step !== step;
/**
 * Setup's error, and under it where a person is asked; a wallet already in the app: the button that opens it, on the form for a forgotten passphrase, or (a
 * connected one) just switches to it. While it shows it is the way on: the step's own button is not the filled one.
 */
const errorLine = (a) => html`<p class="error" role="alert" hidden="${() => !state.error}">${() => state.error}</p>
      <div hidden="${() => !state.error}">${askLine()}</div>
      <div class="actions" hidden="${() => !state.already}"><button class="primary" type="button" data-test="already-reset" disabled="${() => !!state.busy}" @click="${() => a.openReset(state.already)}">${() => (state.alreadyConnected ? 'Switch to it' : 'Switch and set a new passphrase')}</button></div>`;
const lead = () => (state.already ? '' : 'primary');
const current = (t) => () => (state.tab === t ? 'page' : false);
const goTo = (a, t) => (e) => {
  e.preventDefault();
  a.go(t);
};
const navLink = (a, t) => html`<a href="${`#${t}`}" data-test="${`nav-${t}`}" aria-current="${current(t)}" hidden="${() => !tabShown(t)}" @click="${goTo(a, t)}">${LABEL[t]}</a>`;
const barLink = (a, t) => html`<a href="${`#${t}`}" data-test="${`tab-${t}`}" aria-current="${current(t)}" @click="${goTo(a, t)}">${ICON[t]()}<span>${LABEL[t]}</span></a>`;
const menuLink = (a, t) => html`<a href="${`#${t}`}" role="menuitem" data-test="${`tab-${t}`}" aria-current="${current(t)}" hidden="${() => !tabShown(t)}" @click="${(e) => { state.menuOpen = false; goTo(a, t)(e); }}">${ICON[t]()}<span>${LABEL[t]}</span></a>`;
/** The menu's last row: Help is a card of Settings, screens down it. */
const helpLink = (a) => html`<a href="#settings" role="menuitem" data-test="menu-help" @click="${(e) => { e.preventDefault(); closeThen(() => a.go('settings', 'help')); }}">${HELP_ICON()}<span>Help</span></a>`;
/** The phone's menu (☰ Menu, the bar's third button): Models, Streams, Market, Wallet, Settings and Help, listed above it. */
const tabMenu = (a) => html`<div class="tabmenu">
    <button class="menu-btn" data-test="tab-menu" aria-haspopup="menu" aria-expanded="${() => String(!!state.menuOpen)}" data-current="${() => MENU.includes(state.tab)}" @click="${() => { state.menuOpen = !state.menuOpen; }}">${MENU_ICON()}<span>Menu</span></button>
    <div class="menu-list" role="menu" data-test="tab-menu-list" hidden="${() => !state.menuOpen}">${MENU.map((t) => menuLink(a, t))}${helpLink(a)}</div>
  </div>`;
/** The Satori phone app's way back to its wallet, at the bar's right end, where that app's own bar has its Satori button. */
const appButton = () => html`<button class="bar-btn" type="button" data-test="tab-app-wallet" @click="${toWallet}">${ICON.wallet()}<span>Wallet</span></button>`;

/**
 * The link of Setup's line for an Evrmore holder (evrmoreSay): the team's video guide (Discord #tutorials). Dec 31 was
 * the last day a key gets in for the airdrop's year-end load (Discord #announcements, 2026-11-02).
 */
const EVRMORE_HOW = 'https://youtu.be/-q1Mh7W6AZY';

const keptKeys = () => `The keys ${here('this browser', 'this app')} could not open are kept.`;

function setup(a) {
  return html`
  <section class="card narrow setup" hidden="${show('setup')}">
    <div hidden="${showStep('choose')}">
      <h2>Set up Satori</h2>
      <p data-test="what-is">${WHAT_IS} <a href="${EXPLAIN_URL}" target="_blank" rel="noopener">What is Satori?</a></p>
      <p data-test="setup-invited" hidden="${() => !state.invitedBy}">${() => (state.invitedBy ? invitedNote(state.invitedBy) : '')}</p>
      <p class="muted">Your <strong>wallet</strong> holds your funds: here, encrypted with your passphrase, or in
        ${here('your own wallet app (MetaMask or another)', "this phone's wallet")}, connected. The app signs its own
        work with a key it keeps for itself.</p>
      <p class="muted" data-test="runs-while-open">${runsText}</p>
      ${evrmoreSay() === 'open' ? html`<p data-test="evrmore-note">Held SATORI on Evrmore? Import that wallet by Dec 31,
        your time, to claim it on Base. After Dec 31, SATORI on a wallet not imported can never be claimed on Base. Once your
        wallet is imported, there is no deadline to claim. That is what the video means by “no deadline”.
        <a href="${EVRMORE_HOW}" target="_blank" rel="noopener">Watch how</a></p>` : ''}
      ${evrmoreSay() === 'closed' ? html`<p data-test="evrmore-note">Held SATORI on Evrmore? Dec 31 was the last day to
        get a key in. Import that wallet anyway: if its key was known by then (imported, connected, or seen in a send on
        Evrmore), its SATORI can be claimed, with no deadline. If it was not, there is nothing to claim.
        <a href="${EVRMORE_HOW}" target="_blank" rel="noopener">Watch how</a></p>` : ''}
      ${askLine()}
      <div class="actions">
        <button class="primary" @click="${a.newWords}">Create a wallet</button>
        <button @click="${() => a.goStep('restore')}">Import</button>
        <button @click="${() => a.goStep('docker')}">Import Docker files</button>
        <button data-test="connect-wallet" @click="${a.lookForWallets}">Connect a wallet</button>
      </div>
      <p class="muted small" data-test="create-free">Creating a wallet is free: no deposit, and no wallet of yours connected.
        To earn, it then holds SATORI: 1 or more for the Satori contract (and a little ETH for its fees), ${SERVICE_STAKE} or
        more for the Satori Service.</p>
      <p class="muted small" data-test="other-device">Already use Satori on a phone or another computer? Import that wallet
        instead: its words are there, under Settings › Backup › Wallet words.</p>
      <div class="other-wallets" data-test="other-wallets" hidden="${() => !otherWallets().length}">
        <p class="muted small">Or go back to a wallet already in this app:</p>
        <div class="actions">${() => otherWallets().map((w) => html`<button class="small-btn" data-test="wallet-back" @click="${() => a.switchWallet(w.id)}">${shortHash(w.address)}</button>`.key(`${w.id}:${w.address}`))}</div>
      </div>
      ${install(a)}
    </div>

    <div data-secret hidden="${showStep('words')}">
      <h2>Your wallet’s 24 words</h2>
      <p class="muted">Write them down in order and keep them safe. They are the only way to recover your wallet if
        ${dataLost()}.</p>
      <p class="muted">New words each time you start: cross out any earlier list.</p>
      ${wordList(() => state.words)}
      <p class="muted small" data-test="words-later-note">No pen now? The wallet is still empty, so Later is fine: the words
        stay in ${here('Settings › Backup', 'Menu › Settings › Backup, here in the Satori tab')}. Write them down before it
        holds SATORI or ETH.</p>
      <div class="actions">
        <button class="primary" @click="${a.toConfirm}">I wrote them down</button>
        <button data-test="words-later" @click="${() => a.skipCheck()}">Later</button>
        <button @click="${a.stepBack}">Back</button>
      </div>
    </div>

    <form data-secret data-test="confirm-form" hidden="${showStep('confirm')}" @submit="${(e) => a.confirmWords(form(e))}">
      <h2>Check your words</h2>
      <p class="muted">Enter these words from your list.</p>
      <div class="fields">${() => state.confirmAt.map((i) => html`
        <label>Word #${i + 1}
          <input name="${`w${i}`}" autocomplete="off" autocapitalize="off" spellcheck="false" required>
        </label>`)}
      </div>
      ${errorLine(a)}
      <div class="actions">
        <button class="primary" type="submit">Continue</button>
        <button type="button" @click="${a.stepBack}">Show the words again</button>
        <button type="button" data-test="skip-check" @click="${(e) => a.skipCheck(e.target.form)}">Skip for now</button>
      </div>
    </form>

    <form data-secret hidden="${showStep('restore')}" @submit="${(e) => a.restoreWords(form(e), e.target)}">
      <h2>Import a wallet</h2>
      <label>Wallet: its 12 or 24 words or its private key
        <textarea name="wallet" rows="3" autocomplete="off" autocapitalize="off" spellcheck="false" required data-test="import-wallet" @input="${a.cleanImport}"></textarea>
      </label>
      ${errorLine(a)}
      <div class="actions">
        <button class="${lead}" type="submit" disabled="${() => !!state.busy}">${() => (state.busy === 'wallets' ? 'Checking…' : 'Continue')}</button>
        <button type="button" @click="${a.stepBack}">Back</button>
      </div>
    </form>

    <div hidden="${showStep('connect')}" data-test="connect-step">
      <h2>Connect a wallet</h2>
      <p class="muted">Your wallet stays in your wallet app. It asks you each time the wallet is needed: to stake, claim
        or send. Predicting does not need it.</p>
      <p class="muted" hidden="${() => state.connectFound !== null}">${here('Looking for wallets in this browser…', "Looking for this phone's wallet…")}</p>
      <div data-test="relay-choices" hidden="${() => state.connectFound?.length !== 0}">
        <p class="muted small">No wallet in this browser: connect your wallet app instead.</p>
        <div class="actions connect-choices">
          <button class="${() => `choice ${lead()}`}" data-test="connect-to" data-rdns="metamask-connect" disabled="${() => !!state.connecting}" @click="${() => a.connect('metamask-connect')}"><span>MetaMask</span><span class="small">Opens the app to approve</span></button>
          <button class="choice" data-test="connect-to" data-rdns="walletconnect" hidden="${() => !state.walletConnectReady}" disabled="${() => !!state.connecting}" @click="${() => a.connect('walletconnect')}"><span>Other wallet</span><span class="small">Rainbow, Trust, Coinbase, …</span></button>
        </div>
      </div>
      <div class="actions">${() => (state.connectFound ?? []).map((w) => html`<button class="${lead}" data-test="connect-to" data-rdns="${w.rdns}" disabled="${() => !!state.connecting}" @click="${() => a.connect(w.rdns)}">${`Connect ${w.name}`}</button>`.key(w.rdns))}</div>
      <p class="muted small" hidden="${() => !state.connecting}">${() => `Waiting for ${state.connecting}: approve the account, then one signature, which links it to this app.`}</p>
      ${errorLine(a)}
      <div class="actions"><button type="button" @click="${a.stepBack}">Back</button></div>
    </div>

    <form hidden="${showStep('docker')}" @submit="${(e) => { e.preventDefault(); a.importDocker(e.target); }}">
      <h2>Import Docker files</h2>
      <p class="muted">The wallet file from a Docker install’s wallet folder (unzip “Download Wallet” first). Its key
        is read here and stored in this app’s own way; the file itself is not kept.</p>
      <label>Wallet file: wallet.yaml (vault.yaml in an older install) <input name="wallet" type="file" accept=".yaml,.yml" required></label>
      <label>Wallet password (the Docker install’s) <input name="pass" type="password" autocomplete="current-password" required></label>
      <label class="check"><input name="reuse" type="checkbox" checked> Use it as this app’s passphrase too (if it has at least ${MIN_PASSPHRASE} characters)</label>
      ${errorLine(a)}
      <div class="actions">
        <button class="${lead}" type="submit" disabled="${() => !!state.busy}">${() => (state.busy ? 'Importing…' : 'Import')}</button>
        <button type="button" @click="${a.stepBack}">Back</button>
      </div>
    </form>

    <form hidden="${showStep('passphrase')}" @submit="${(e) => a.createKeys(form(e), e.target)}">
      <h2>Choose a passphrase</h2>
      <p class="muted" data-test="pass-note" hidden="${() => !state.passNote}">${() => state.passNote}</p>
      <p class="muted">It encrypts the wallet ${here('in this browser', 'on this phone')}. At least ${MIN_PASSPHRASE} characters, in any
        language or script; a longer phrase is stronger.</p>
      <p data-test="no-reset">${() => (state.wordsSkipped
        ? 'Nobody can reset it for you, and your words are not backed up yet: until you have them written down, this passphrase is your only way in.'
        : "Nobody can reset it for you: forget it, and the wallet's words or private key are the way back.")} ${here('Settings › Backup', 'Menu › Settings › Backup, here in the Satori tab,')} shows them.</p>
      <label>Passphrase <input name="pass1" type="password" autocomplete="new-password" required></label>
      <label>Repeat passphrase <input name="pass2" type="password" autocomplete="new-password" required></label>
      ${errorLine(a)}
      <div class="actions">
        <button class="primary" type="submit" disabled="${() => !!state.busy}" hidden="${() => !!state.already}">${() => (state.busy ? 'Encrypting…' : state.passFrom === 'restore' || state.passFrom === 'docker' ? 'Import' : 'Create')}</button>
        <button type="button" data-test="pass-back" disabled="${() => !!state.busy}" @click="${a.stepBack}">Back</button>
      </div>
    </form>
    <p class="small setup-wait" role="status" data-test="setup-wait" hidden="${() => !state.setupWaiting}"><progress max="${() => (state.engine?.step === 'download' && state.engine.total) || false}" value="${() => (state.engine?.step === 'download' && state.engine.total ? state.engine.loaded : false)}"></progress><span>${() => `Finishing setup… ${state.engine?.step === 'ready' ? 'saving your keys…' : engineText(state.engine) || 'downloading the engine…'}`}</span></p>
  </section>`;
}

export function render(root, a) {
  watch(() => { document.body.dataset.screen = state.screen; }); // agents: a synchronous readiness signal
  watch(() => { document.body.dataset.tab = state.tab; });
  // a forgotten passphrase's form, left: what was typed or carried into it goes
  watch(() => state.tab, (tab) => { if (tab !== 'settings' && state.resetOpen) a.closeReset(); });
  const running = () => state.screen !== 'home';
  html`
  <header class="${() => (state.screen === 'home' && state.unlocked ? 'top unlocked' : 'top')}">
    <h1><a class="brand" href="#home" data-test="brand" @click="${(e) => { e.preventDefault(); if (state.screen === 'home') a.go('home'); }}"><span class="brand-mark" aria-hidden="true"></span>Satori <span class="muted">app</span></a></h1>
    <nav class="topnav" aria-label="Sections" hidden="${running}">${TABS.map((t) => navLink(a, t))}</nav>
    <div class="top-actions">
      <button class="small-btn update-btn" data-test="update" title="Update ready: reload" hidden="${() => !state.app.update}" @click="${a.update}">${REFRESH()}<span>Update</span></button>
      <span class="muted small lock-in" data-test="lock-in" hidden="${() => state.screen !== 'home' || !state.unlocked}">${() => lockInText(state.lockAt, state.lockNow)}</span>
      <button class="small-btn" data-test="lock" hidden="${() => state.screen !== 'home' || !state.unlocked}" @click="${a.lock}">Lock</button>
      <a class="app-wallet muted small" href="#wallet" data-test="app-wallet" title="${() => state.wallet ?? ''}" hidden="${() => state.screen !== 'home' || !appWallet()}" @click="${(e) => { e.preventDefault(); a.go('wallet'); }}">${appWallet}</a>
      <button class="small-btn icon-btn bare" data-test="share" aria-label="Share" title="Share your invite link" hidden="${() => state.screen !== 'home' || !state.base.inviteLink}" @click="${a.share}">${() => (state.copied === 'share' ? html`<span class="flash">Invite link copied</span>` : SHARE())}</button>
      <button class="small-btn icon-btn bare" data-test="theme-toggle" aria-label="${() => (isDark() ? 'Light mode' : 'Dark mode')}" title="${() => (isDark() ? 'Light mode' : 'Dark mode')}" @click="${() => a.setTheme(isDark() ? 'light' : 'dark')}">${() => (isDark() ? SUN() : MOON())}</button>
    </div>
  </header>
  <main>
    <div class="said" data-open="${() => String(state.shareSaid)}"><div><p class="notice small" role="status" data-test="share-said">${INVITE_EARNS}</p></div></div>
    <div class="notice small" role="status" data-test="notice" hidden="${() => !state.recovered || state.noticeDismissed}">
      <span title="${() => `Kept in ${here("this site's storage", "this app's storage")} as ${state.recovered}`}">${RECOVERED_NOTICE}</span>
      <button class="small-btn" @click="${a.dismissNotice}">Dismiss</button>
    </div>
    <div class="notice small" role="status" data-test="set-aside-notice" hidden="${() => !state.setAside || state.screen !== 'setup'}">
      <span>${() => `The old database was set aside as ${state.setAside}, in ${here("this site's storage", "this app's storage")}. Import your wallet again, or import its Docker files.`}</span>
    </div>
    <div class="notice small" role="status" data-test="import-again-notice" hidden="${() => !state.keyGone || state.screen !== 'setup'}">
      <span>${() => `${state.keyGone?.connected ? 'Connect' : 'Import'} ${state.keyGone?.wallet ? `wallet ${state.keyGone.wallet}` : 'the wallet'} again. ${keptKeys()}`}</span>
    </div>
    <p class="muted center" data-test="opening" hidden="${() => state.screen !== 'loading' || !!state.cached}">${() => openingText(state.engine)}</p>
    <section class="card narrow" hidden="${show('elsewhere')}">
      <h2>Satori is open in another tab</h2>
      <p class="muted">Only one tab can run the app. Switch to that tab, or close it.</p>
      <p class="muted">This tab takes over when that one closes.</p>
    </section>
    <section class="card narrow" hidden="${show('fatal')}">
      <h2>Satori could not start</h2>
      <p class="error" data-test="fatal">${() => state.fatal}</p>
      <p class="muted small" hidden="${() => !!state.keyGone}">Nothing was deleted: your keys and data stay in ${here('this browser’s storage for this site', 'this app’s storage on this phone')}.
        Reload to try again. If it keeps failing, report this message at
        <a href="https://github.com/lastmeta/Satori/issues" target="_blank" rel="noopener">github.com/lastmeta/Satori/issues</a>.
        Meanwhile your 24 words (or the Docker files) can set ${here('the app up in another browser', 'Satori up in a browser, at app.satorinet.io')}.</p>
      <p class="muted small" data-test="key-gone" hidden="${() => !state.keyGone}">${() => (state.keyGone?.unlock
        ? "The wallet's passphrase makes them again. Forgot it? Import the wallet again."
        : state.keyGone?.connected
          ? (state.keyGone.from === 'wallet'
            ? 'Connect the wallet again: its alias and Nostr keys come back with it.'
            : 'Connect the wallet again, then put back the alias and Nostr keys you saved (Settings › Restore keys).')
          : "The wallet's 24 words or private key, or its Docker files, bring them back.")} ${keptKeys}</p>
      <form class="unlock" hidden="${() => !state.keyGone?.unlock}" @submit="${(e) => a.finishUpdate(form(e), e.target)}">
        <input name="pass" type="password" aria-label="Wallet passphrase to make the keys again" placeholder="Wallet passphrase" autocomplete="current-password" required>
        <button class="primary" type="submit" data-test="unlock-again" disabled="${() => !!state.busy}">${() => (state.busy === 'unlock' ? 'Unlocking…' : 'Unlock')}</button>
      </form>
      <p class="error small" role="alert" hidden="${() => !state.keyGone?.unlock || !state.walletError}">${() => state.walletError}</p>
      <div class="actions">
        <button class="${() => (state.keyGone?.unlock ? '' : 'primary')}" data-test="import-again" hidden="${() => !state.keyGone}" @click="${a.importAgain}">Import the wallet again</button>
        <button class="primary" hidden="${() => !!state.keyGone}" @click="${() => location.reload()}">Reload</button>
      </div>
    </section>
    <section class="card narrow" hidden="${show('damaged')}">
      <h2>Satori's database can't be opened</h2>
      <p class="error" data-test="damaged-error">${() => state.fatal}</p>
      <p class="muted small">It may be damaged. You can set it aside and start again: the file is kept in
        ${here("this browser's storage for this site", "this app's storage on this phone")} under another name, never deleted. Your keys are in it too, so you then import
        your wallet again from its 24 words or private key, or import the Docker files, or connect it again: in the Satori
        phone app its alias and Nostr keys come back with it; otherwise put back the ones you saved (Settings ›
        Restore keys). Reload first if you want to try again.</p>
      <div class="actions">
        <button class="primary" data-test="set-aside" disabled="${() => state.busy === 'setAside'}" @click="${a.setAside}">${() => (state.busy === 'setAside' ? 'Setting aside…' : 'Set aside and start again')}</button>
        <button @click="${() => location.reload()}">Reload</button>
      </div>
      <p class="error small" role="alert" hidden="${() => !state.setAsideError}">${() => state.setAsideError}</p>
    </section>
    <section class="card narrow" hidden="${show('finish')}">
      <h2>Unlock to finish the update</h2>
      <p class="muted">An earlier version stored this wallet with its public key encrypted, so its address can’t
        be shown until it is opened once. Enter its passphrase: the wallet is then stored in this app’s own format,
        and the app starts.</p>
      <form class="unlock" @submit="${(e) => a.finishUpdate(form(e), e.target)}">
        <input name="pass" type="password" aria-label="Wallet passphrase to finish the update" placeholder="Wallet passphrase" autocomplete="current-password" required>
        <button class="primary" type="submit" data-test="finish" disabled="${() => !!state.busy}">${() => (state.busy === 'unlock' ? 'Unlocking…' : 'Unlock')}</button>
      </form>
      <p class="error small" role="alert" hidden="${() => !state.walletError}">${() => state.walletError}</p>
    </section>
    ${setup(a)}
    <div hidden="${() => state.screen !== 'home' && !(state.screen === 'loading' && state.cached)}">
      ${gameTab(a)}
      ${home(a)}
      ${modelsTab(a)}
      ${streamsTab(a)}
      ${marketTab(a)}
      ${walletTab(a)}
      ${serviceTab(a)}
      ${contractTab(a)}
      ${devFeeTab(a)}
      ${adminTab(a)}
      ${rolesTabs(a)}
      ${safeTab(a)}
      ${settingsTab(a)}
    </div>
  </main>
  <nav class="tabbar" aria-label="Sections" hidden="${running}">${BAR.map((t) => barLink(a, t))}${tabMenu(a)}${appBar() ? appButton() : ''}</nav>`(root);
  keepOverlayEntry(state, a.stepBack); // Back closes the menu, or the sort list, or goes one Setup step
  // the menu closes on a tap outside it, or Escape
  addEventListener('click', (e) => { if (state.menuOpen && !e.target.closest?.('.tabmenu')) state.menuOpen = false; });
  addEventListener('keydown', (e) => { if (e.key === 'Escape') state.menuOpen = false; });
  watchModelWidth(root);
  watchSecrets(root);
  watchBar(root.querySelector('.tabbar'));
  // the Game's screen gives Share's line its room as it eases open and shut, so its buttons stay above the bar
  const said = root.querySelector('.said');
  new ResizeObserver(() => root.style.setProperty('--said', `${said.offsetHeight}px`)).observe(said);
  // The activity feed is open on a computer, a tap away on a phone.
  const wide = matchMedia('(min-width: 1024px)');
  const feed = root.querySelector('[data-test=activity]');
  feed.open = wide.matches;
  wide.addEventListener('change', (e) => { if (e.matches) feed.open = true; });
}
