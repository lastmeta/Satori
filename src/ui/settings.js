// Settings: the technical detail, behind Home: this device (storage, install, update), the appearance (System, Light, Dark:
// src/ui/theme.js), the backup, the keys and their addresses with Unlock and Lock, the reward address (where the
// Satori Service sends the rewards), who sends the Satori contract predictions (automatic or by hand), and folded under Advanced the Satori Service's server
// (central's URL), the Satori Network, the Base RPC and the batch's max fee. Each section has an id (#settings-<name>)
// Home's action card scrolls to, opening Advanced when the section is in it.
import { html } from '@arrow-js/core';
import { state, keysFromPhone, otherWallets } from './state.js';
import { here, runsDaily } from './phone.js';
import { dailySentence, dailyWhen, dailyRows } from './dailyrow.js';
import { backupPanel, form, idRow, passError, servicePause } from './parts.js';
import { MIN_PASSPHRASE } from '../keys/index.js';
import { storageText, relayText, BLOCKED_NOTE, shortHash, timeOfDay } from './format.js';
import { ADD_TO } from '../neuron/health.js';
import { offered } from '../neuron/pool.js';

/** The wallet in use's name (docs/design/wallets.md#names), shown under its address. */
const walletName = () => state.wallets.wallets.find((w) => w.active)?.name ?? '';

/** Settings with the form for a forgotten passphrase open: where a switch to another wallet for it lands (actions.openReset). */
export const RESET_ROUTE = '#settings/reset';

/** How Satori runs (say it plainly), on Setup and in Settings › This device. */
const RUNS_WHILE_OPEN = "Satori works while it's open. Leave it open, or install it, and it predicts on its own.";
export const runsText = () => (runsDaily() && state.daily?.on !== false
  ? "Satori predicts on its own while it's open, and once a day with the app closed." // the phone app's daily run
  : here(RUNS_WHILE_OPEN, "Satori works while it's open. Leave it open and it predicts on its own."));

/**
 * Install Satori (Chromium's prompt), or this browser's way to add it (iOS, Safari on a Mac, Firefox on Android:
 * src/pwa/platform.js); hidden once installed (docs/design/pwa.md#install).
 */
export const install = (a) => html`<div class="install" hidden="${() => state.app.installed || !(state.app.canInstall || ADD_TO[state.app.addTo])}">
  <button class="small-btn primary" data-test="install" hidden="${() => !state.app.canInstall}" @click="${a.install}">Install Satori</button>
  <span class="muted small" data-test="install-hint">${() => (state.app.canInstall ? 'Keeps your keys, and runs in its own window.' : ADD_TO[state.app.addTo] ?? '')}</span>
</div>`;

function keys(a) {
  return html`
  <section class="card settings-section" id="settings-keys">
    <h2>Keys</h2>
    <div class="key">
      <h3>Wallet <span class="${() => (state.unlocked || state.connected ? 'badge on' : 'badge')}" data-test="wallet-state">${() => (state.connected ? 'Connected' : state.unlocked ? 'Unlocked' : 'Locked')}</span></h3>
      ${idRow('Address', 'wallet', () => state.wallet, a)}
      <p class="muted small address-name" data-test="wallet-name-under" hidden="${() => !walletName()}">${walletName}</p>
      <p class="muted small" hidden="${() => !!state.connected}">Holds your funds. Encrypted with your passphrase.</p>
      <p class="muted small" data-test="wallet-connected" hidden="${() => !state.connected}">${() => (!state.connected ? ''
        : state.connected.found ? `Holds your funds, in ${state.connected.name}: it asks you each time the wallet is needed.`
          : state.connected.relay ? `Holds your funds, in ${state.connected.name}. The link to it has ended: reconnect to stake, claim or send.`
            : `Holds your funds, in ${state.connected.name}, which isn't in this browser: open the app where it is installed to stake, claim or send.`)}</p>
      <div class="actions" hidden="${() => !state.connected?.relay || state.connected.found}"><button class="primary" data-test="wallet-reconnect" disabled="${() => state.busy === 'reconnect'}" @click="${a.reconnect}">${() => (state.busy === 'reconnect' ? 'Reconnecting…' : 'Reconnect')}</button></div>
      <form class="unlock" hidden="${() => state.unlocked || !!state.connected}" @submit="${(e) => a.unlock(form(e), e.target)}">
        <input name="pass" type="password" aria-label="Wallet passphrase" placeholder="Wallet passphrase" autocomplete="current-password" required>
        <button class="primary" type="submit" data-test="unlock" disabled="${() => !!state.busy}">${() => (state.busy === 'unlock' ? 'Unlocking…' : 'Unlock')}</button>
      </form>
      <div class="actions" hidden="${() => !state.unlocked}"><button data-test="lock-wallet" @click="${a.lock}">Lock the wallet</button></div>
      ${passError(a, () => state.walletError)}
      <p class="small" role="status" data-test="reset-done" hidden="${() => !state.resetDone}">${() => state.resetDone}</p>
      ${resetPanel(a)}
    </div>
    <div class="key">
      <h3>Nostr</h3>
      ${idRow('Pubkey', 'nostr-pubkey', () => state.nostr.pubkey, a, () => state.nostr.npub)}
      <p class="muted small">Signs the app's Nostr events on its own. Unencrypted.</p>
    </div>
  </section>`;
}

/**
 * A forgotten passphrase (docs/design/keys.md#a-forgotten-passphrase): the wallet in use, its words or private key as
 * Import takes them, and a new passphrase twice. Opened by actions.openReset, from wherever a passphrase was asked.
 */
function resetPanel(a) {
  const open = () => state.resetOpen && !state.connected;
  const busy = () => state.busy === 'reset';
  return html`<div class="vpanel" id="settings-reset" data-test="reset-panel" data-open="${() => String(open())}" inert="${() => !open()}"><div class="vinner"><form class="fields" data-test="reset-form" data-secret @submit="${(e) => a.resetPassphrase(form(e), e.target)}">
        <h3>Set a new passphrase</h3>
        <p class="muted small">${() => `Forgot it? The words or private key of this wallet, ${shortHash(state.wallet)}, set a new one. Nothing else changes.`}</p>
        <p class="muted small" data-test="reset-neither">Without its words or key nobody can open this wallet, Satori neither. “Add a wallet”, on the Wallet tab, starts a new one.</p>
        <label>Wallet: its 12 or 24 words or its private key
          <textarea name="wallet" rows="3" autocomplete="off" autocapitalize="off" spellcheck="false" required @input="${a.cleanImport}"></textarea>
        </label>
        <label>New passphrase, at least ${MIN_PASSPHRASE} characters <input name="pass1" type="password" autocomplete="new-password" required></label>
        <label>Repeat it <input name="pass2" type="password" autocomplete="new-password" required></label>
        <p class="error small" role="alert" data-test="reset-error" hidden="${() => !state.resetError}">${() => state.resetError}</p>
        <div class="actions"><button class="primary" type="submit" data-test="reset-yes" disabled="${() => !!state.busy}">${() => (busy() ? 'Setting it…' : 'Set it')}</button><button type="button" disabled="${busy}" @click="${a.closeReset}">Cancel</button></div>
      </form></div></div>`;
}

function backup(a) {
  return html`
  <section class="card settings-section" id="settings-backup">
    <h2>Backup</h2>
    <p class="muted small" hidden="${() => !!state.connected}">The wallet is 24 words.</p>
    <p class="muted small" hidden="${() => !state.connected}">${() => (state.connected ? `Your wallet is backed up in ${state.connected.name}. Showing a key asks ${state.connected.name} to confirm.` : '')}</p>
    <p class="muted small" data-test="keys-note">${() => (state.keysFrom === 'random' ? "The alias and the Nostr key are random: back them up too."
      : state.connected ? "The alias and the Nostr key come from your wallet: connecting it again brings them back, so there is no need to back them up, but you can see them here."
        : "The alias and the Nostr key are derived from your wallet: no need to back them up, but you can see them here.")}</p>
    <div class="backup-row">
      <button class="small-btn" hidden="${() => !!state.connected}" @click="${() => a.askBackup('wallet')}">Wallet words</button>
      <button class="small-btn" data-test="alias-key" @click="${() => a.askBackup('alias')}">Alias key</button>
      <button class="small-btn" data-test="nostr-key" @click="${() => a.askBackup('nostr')}">Nostr key</button>
      <button class="small-btn" data-test="service-alias-backup" hidden="${() => !state.serviceAlias || state.serviceAlias === state.alias}" @click="${() => a.askBackup('offchain')}">Satori Service alias key</button>
      <button class="small-btn" data-test="contract-alias-backup" hidden="${() => !state.contractAlias || state.contractAlias === state.alias}" @click="${() => a.askBackup('onchain')}">Satori contract alias key</button>
      <button class="small-btn" data-test="retired-keys" hidden="${() => !state.retiredKeys}" @click="${() => a.askBackup('retired')}">Earlier keys</button>
    </div>
    ${backupPanel(a, ['wallet', 'alias', 'nostr', 'offchain', 'onchain', 'retired'])}
  </section>`;
}

/** A connected wallet's own keys back from a backup (docs/design/wallets.md#restoring-a-connected-wallets-keys). */
function restoreCard(a) {
  const busy = () => state.baseBusy === 'restore';
  return html`
  <section class="card settings-section" id="settings-restore" data-test="restore-card" hidden="${() => !state.connected}">
    <form class="fields" @submit="${(e) => a.restoreKeys(form(e))}">
      <h2>Restore keys</h2>
      <p class="muted small">Replace this wallet's alias and Nostr key with ones you backed up. Leave one empty to keep it. The ones replaced stay under Backup's Earlier keys.</p>
      <div class="id"><span class="label">Wallet</span><code data-test="restore-wallet" title="${() => state.wallet}">${() => shortHash(state.wallet)}</code></div>
      <label>Alias key
        <input name="alias" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Private key or 24 words" data-test="restore-alias">
      </label>
      <label>Nostr key
        <input name="nostr" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="nsec or hex" data-test="restore-nostr">
      </label>
      <p class="error small" role="alert" data-test="restore-error" hidden="${() => !state.restoreError}">${() => state.restoreError}</p>
      <div class="actions"><button class="primary" type="submit" data-test="restore-keys" disabled="${busy}">${() => (busy() ? 'Restoring…' : 'Restore')}</button></div>
    </form>
  </section>`;
}

/** One job's alias (docs/design/wallets.md#an-alias-for-each-job): the app's own, or one imported for it. */
export function aliasForm(a, job, who, use, { address: showAddress = true } = {}) {
  const busy = () => state.baseBusy === `alias-${job}`;
  const address = () => (job === 'offchain' ? state.serviceAlias : state.contractAlias);
  const other = () => !!address() && address() !== state.alias;
  return html`
    <form class="fields" data-test="${`alias-${job}`}" @submit="${(e) => a.setAliasFor(job, form(e))}">
      ${who ? html`<h3>${who}</h3>` : ''}
      <div class="id" hidden="${!showAddress}"><span class="label">${() => (other() ? 'Imported alias' : "This app's alias")}</span><code data-test="${`alias-${job}-address`}" title="${address}">${() => shortHash(address())}</code></div>
      <p class="muted small">${use}</p>
      <label>Another alias key
        <input name="alias" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" required placeholder="Private key or 24 words" data-test="${`alias-${job}-key`}">
      </label>
      <label hidden="${() => !!state.connected}">Wallet passphrase (it signs the link)
        <input name="passphrase" type="password" autocomplete="current-password" disabled="${() => !!state.connected}" data-test="${`alias-${job}-pass`}">
      </label>
      ${passError(a, () => state[`aliasError_${job}`], { test: `alias-${job}-error` })}
      <div class="actions">
        <button class="primary" type="submit" data-test="${`alias-${job}-use`}" disabled="${busy}">${() => (busy() ? 'Saving…' : 'Use this alias')}</button>
        <button type="button" data-test="${`alias-${job}-back`}" hidden="${() => !other()}" disabled="${busy}" @click="${() => a.setAliasFor(job, null)}">Use this app's alias</button>
      </div>
    </form>`;
}


/**
 * The reward address (docs/design/central.md#the-reward-address): where the Satori Service sends this neuron's rewards
 * instead of the wallet. Read when Settings opens; saved or cleared signed in by the alias (no passphrase, no gas).
 * While it reads or saves, the card's one moving mark turns (the hero's ring, small: style.css .spin) beside the words.
 */
function rewardWhen(r) {
  if (r.address) return '';
  if (r.at != null) return 'Not set · rewards go to your wallet';
  return r.reading || !r.error ? 'Reading it from the Satori Service…' : "Couldn't read it from the Satori Service.";
}
const WHOSE = { wallet: 'your wallet', alias: 'your alias' };
const spin = (test, hide) => html`<i class="spin" data-test="${test}" aria-hidden="true" hidden="${hide}"></i>`;

export function rewardCard(a) {
  const r = () => state.reward;
  const busy = () => !!state.rewardBusy;
  return html`
  <section class="card settings-section" id="service-reward">
    <form class="fields reward-form" @submit="${(e) => a.saveReward(form(e), e.target)}">
      <h2>Reward address</h2>
      <p class="muted small">Where the Satori Service sends this app's rewards. Not set, they go to your wallet.</p>
      <div class="id reward-now"><span class="label">Now</span><span class="reward-val"><code data-test="reward-address" title="${() => r().address ?? ''}" hidden="${() => !r().address}">${() => shortHash(r().address)}</code><span class="badge" data-test="reward-whose" hidden="${() => !r().whose}">${() => WHOSE[r().whose] ?? ''}</span><span data-test="reward-none" hidden="${() => !!r().address}">${() => rewardWhen(r())}</span>${spin('reward-reading', () => !r().reading || busy())}</span><button class="small-btn" type="button" hidden="${() => !r().address}" @click="${() => a.copy('reward-address', r().address)}">${() => (state.copied === 'reward-address' ? 'Copied' : 'Copy')}</button></div>
      <p class="error small" data-test="reward-alias" hidden="${() => r().whose !== 'alias'}">That is this app's alias: this app claims rewards only from the wallet, so rewards sent there aren't claimed here. Save another address, or Clear to send them to your wallet.</p>
      <p class="error small" role="alert" data-test="reward-read-error" hidden="${() => !r().error}">${() => r().error ?? ''} <button class="small-btn" type="button" data-test="reward-retry" disabled="${() => r().reading}" @click="${a.readReward}">Try again</button></p>
      <label>New reward address
        <input name="address" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="0x…" required>
      </label>
      <p class="small reward-step" role="status" hidden="${() => !(state.rewardLine || state.rewardDone)}">${spin('reward-saving', () => !busy())}<span data-test="reward-line">${() => state.rewardLine || state.rewardDone}</span></p>
      <p class="error small" role="alert" data-test="reward-error" hidden="${() => !state.rewardError}">${() => state.rewardError}</p>
      <div class="actions">
        <button class="primary" type="submit" data-test="reward-save" disabled="${busy}">${() => (state.rewardBusy === 'save' ? 'Saving…' : 'Save')}</button>
        <button type="button" data-test="reward-clear" hidden="${() => !r().address}" disabled="${busy}" @click="${a.clearReward}">${() => (state.rewardBusy === 'clear' ? 'Clearing…' : 'Clear')}</button>
      </div>
    </form>
  </section>`;
}

/**
 * The pool this wallet stakes with for off-chain scoring (docs/design/central.md#the-pool), as Satori Lite's Stake page:
 * one of the open pools picked (those that keep under 90%: pool.js offered), or an address pasted. Read when Settings opens; signed in by the alias (no wallet, no gas).
 */
export function poolCard(a) {
  const p = () => state.pool;
  const busy = () => !!state.poolBusy;
  const fee = (x) => (x.commission == null ? '' : `${x.commission}% fee`);
  return html`
  <section class="card settings-section" id="service-pool" data-test="pool-card">
    <form class="fields pool-form" @submit="${(e) => a.stakeWithPool(form(e), e.target)}">
      <h2>Pool</h2>
      <p class="muted small">Stake with a pool for the Satori Service: it counts your stake toward the pool and shares the pool's rewards with you. Nothing moves on chain.</p>
      <div class="id"><span class="label">Now</span><span data-test="pool-now">${() => (p().reading && !p().at ? 'Reading…'
        : p().address ? `${p().name ? `${p().name} · ` : ''}${shortHash(p().address)}${p().commission != null ? ` · ${fee(p())}` : ''}` : 'No pool')}</span></div>
      <p class="muted small" data-test="pool-is-pool" hidden="${() => !p().isPool}">This wallet runs a pool, so it can't stake with another.</p>
      <p class="error small" role="alert" data-test="pool-read-error" hidden="${() => !p().error}">${() => p().error ?? ''} <button class="small-btn" type="button" disabled="${() => p().reading}" @click="${a.readPool}">Try again</button></p>
      <div class="pool-list" data-test="pool-open" hidden="${() => !offered(p().open).length}">
        <span class="label">Open pools</span>
        ${() => offered(p().open).map((x) => html`<button type="button" class="small-btn pool-pick" data-test="pool-pick" title="${x.address}" @click="${() => a.pickPool(x.address)}">${x.name || shortHash(x.address)} · ${fee(x)}</button>`.key(x.address))}
      </div>
      <label>Pool address
        <input name="address" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="0x… or pick one above" required data-test="pool-input">
      </label>
      <p class="small" role="status" data-test="pool-done" hidden="${() => !state.poolDone}">${() => state.poolDone}</p>
      <p class="error small" role="alert" data-test="pool-error" hidden="${() => !state.poolError}">${() => state.poolError}</p>
      <div class="actions">
        <button class="primary" type="submit" data-test="pool-stake" disabled="${busy}">${() => (state.poolBusy === 'stake' ? 'Staking…' : 'Stake with pool')}</button>
        <button type="button" data-test="pool-unstake" hidden="${() => !p().address}" disabled="${busy}" @click="${a.unstakeFromPool}">${() => (state.poolBusy === 'unstake' ? 'Unstaking…' : 'Unstake')}</button>
      </div>
    </form>
  </section>`;
}

/** The pool that lists this app as its worker: a pool does that without asking, so the app can leave it. */
export function workerPoolCard(a) {
  const p = () => state.pool;
  return html`
  <section class="card settings-section" id="service-worker" data-test="worker-pool-card">
    <h2>Worker</h2>
    <p class="muted small">A pool can list this app as one of its workers without asking. If that pool isn't yours, leave it.</p>
    <div class="id"><span class="label">Pool</span><span data-test="worker-pool-now">${() => (p().reading && !p().at ? 'Reading…'
      : p().worker ? `${p().worker.name ? `${p().worker.name} · ` : ''}${shortHash(p().worker.address)}` : p().workerError ? 'Unknown' : 'None')}</span>
      <button class="small-btn" type="button" data-test="worker-pool-leave" hidden="${() => !p().worker || state.workerPoolAsk}" @click="${() => a.askLeaveWorkerPool(true)}">Leave pool</button></div>
    <div class="confirm" data-test="worker-pool-confirm" hidden="${() => !p().worker || !state.workerPoolAsk}">
      <p class="small">${() => `Leave ${p().worker?.name || shortHash(p().worker?.address ?? '')}? Its owner has to add you again. A reward address that pays it is cleared.`}</p>
      <div class="actions"><button type="button" data-test="worker-pool-yes" disabled="${() => !!state.poolBusy}" @click="${a.leaveWorkerPool}">${() => (state.poolBusy === 'leave' ? 'Leaving…' : 'Leave pool')}</button><button type="button" @click="${() => a.askLeaveWorkerPool(false)}">Cancel</button></div>
    </div>
    <p class="error small" role="alert" data-test="worker-pool-error" hidden="${() => !state.workerPoolError}">${() => state.workerPoolError}</p>
  </section>`;
}

export function centralForm(a) {
  return html`
  <section class="card settings-section" id="service-central">
    <form class="fields" @submit="${(e) => a.saveCentral(form(e), e.target)}">
      <h2>Satori Service address</h2>
      <p class="muted small">Where the app gets its streams and sends its predictions.</p>
      <label>Satori Service address
        <input name="url" type="url" inputmode="url" autocomplete="off" placeholder="${() => state.centralDefault}">
      </label>
      <p class="muted small">Now: <code data-test="central-url">${() => state.central.url}</code>. Empty: the default, ${() => state.centralDefault}.</p>
      <p class="error" role="alert" hidden="${() => !state.settingsError}">${() => state.settingsError}</p>
      <div class="actions"><button class="primary" type="submit">Save</button></div>
    </form>
  </section>`;
}

function relaysForm(a) {
  return html`
  <section class="adv" id="settings-relays">
    <form class="fields relays-form" @submit="${(e) => a.saveRelays(form(e), e.target)}">
      <h3>Satori Network</h3>
      <ul class="relays">${() => state.nostr.relays.map((r) => html`<li class="relay" data-test="relay"><span class="relay-name"><code>${r.url}</code>${r.for ? html`<span class="muted small relay-for" data-test="relay-for">for ${r.for}</span>` : ''}</span><span class="${r.state === 'open' ? 'badge on' : 'badge'}" data-test="relay-state">${relayText(r)}</span></li>`.key(`${r.url} ${r.state} ${r.write} ${r.for}`))}</ul>
      <p class="muted small" data-test="relays-blocked" hidden="${() => !state.nostr.relays.some((r) => r.state === 'blocked')}">${BLOCKED_NOTE}</p>
      <label>Your relays (Nostr; one per line, ws:// or wss://)
        <textarea name="relays" rows="3" autocomplete="off" autocapitalize="off" spellcheck="false"></textarea>
      </label>
      <label class="check"><input name="centralWrite" type="checkbox"> Publish to the Satori Service's relays</label>
      <p class="error" role="alert" hidden="${() => !state.relaysError}">${() => state.relaysError}</p>
      <div class="actions"><button class="primary" type="submit">Save relays</button></div>
    </form>
  </section>`;
}

function baseForm(a) {
  return html`
  <section class="adv" id="settings-base">
    <form class="fields base-rpc-form" @submit="${(e) => a.saveBase(form(e), e.target)}">
      <h3>Base</h3>
      <p class="muted small">How the app reaches Base: the Satori contract's daily batch, Stake, Claim, Send and the Market's channels.</p>
      <label>Base RPC
        <input name="rpc" autocomplete="off" spellcheck="false" placeholder="the default">
      </label>
      <p class="muted small" title="The default: the build's RPC, then publicnode; on the dev server, /rpc, a local fork of Base Sepolia on 127.0.0.1:8545 (node scripts/fork.mjs start).">
        An https:// URL, or a path on this site. Empty: the default (on the dev server, the local test chain).</p>
      <label>Max fee (gwei)
        <input name="maxFee" inputmode="decimal" autocomplete="off" placeholder="2">
      </label>
      <p class="muted small">The most any transaction pays per gas. Above it the daily batch waits for the next check, and Stake,
        Claim and Send say so. Base's fees are about 0.01 gwei. Empty: 2 gwei.</p>
      <p class="error" role="alert" hidden="${() => !state.baseRpcError}">${() => state.baseRpcError}</p>
      <div class="actions"><button class="primary" type="submit">Save Base settings</button></div>
    </form>
  </section>`;
}

const THEME_WORDS = { system: 'System', light: 'Light', dark: 'Dark' };

function appearance(a) {
  return html`
  <section class="card settings-section" id="settings-appearance">
    <h2>Appearance</h2>
    <div class="segmented" role="group" aria-label="Theme">${Object.entries(THEME_WORDS).map(([t, word]) => html`<button class="small-btn" data-test="${`theme-${t}`}" aria-pressed="${() => String(state.theme === t)}" @click="${() => a.setTheme(t)}">${word}</button>`)}</div>
    <p class="muted small">${here("System follows this device's light or dark setting. Kept on this device only.",
      'This tab starts light or dark as the Satori app is set: a choice here lasts until the tab loads again, as after switching wallets or closing the app.')}</p>
  </section>`;
}

function device(a) {
  return html`
  <section class="card settings-section" id="settings-device">
    <h2>This device</h2>
    <p class="${() => (state.storage?.persisted ? 'small muted' : 'small')}" data-test="storage">${() => storageText(state.storage)}</p>
    ${install(a)}
    <p class="small" data-test="runs-while-open">${runsText}</p>
    ${runsDaily() ? dailyRow(a) : reminder(a)}
    <p class="muted small" data-test="version">Version ${() => state.version}</p>
    <div class="actions" hidden="${() => !state.app.update}"><button class="primary" data-test="update-settings" @click="${a.update}">Update ready, reload</button></div>
  </section>`;
}

const DISCORD_URL = 'https://discord.gg/va6FK77R3F'; // the one satorinet.io gives
/** Where a person is asked: in Help, and on setup's screens, which have no Settings yet. */
export const askLine = () => html`<p class="small" data-test="ask">Ask a person on <a href="${DISCORD_URL}" target="_blank" rel="noopener">Satori's Discord</a>. Nobody from Satori will ever ask for your words or your passphrase.</p>`;
/** What a lost phone leaves open, from what is sealed and what is not (docs/design/keys.md#a-lost-device). */
const lostText = () => `Lost a phone with this app? ${state.connected ? `Your funds are in ${state.connected.name}, behind its own lock` : 'Its wallet stays locked behind your passphrase'}, but whoever can open the app there can predict as you and change where your rewards go. If that phone had no lock${state.connected ? '' : ', or the passphrase is a weak one'}, move your SATORI to a new wallet.`;
/** What only the site holds of its wallets, to save before its data goes: one list, for a browser and the app's tab. */
const onlyHere = () => `save the words and private key of each wallet made or imported in ${here('this browser', 'this tab')} (Backup › Wallet words), the alias and Nostr keys of a connected one${here('', " where the phone's words do not bring them back")}, and any Earlier keys that hold funds`;
/**
 * Off this device, in the phone app: this page's data goes only with the app's, and the phone's own wallet with it. By the
 * wallet in use: the phone's, connected (its keys come back with it, or Restore keys gave it others), or one kept here.
 * Whichever it is, what only this page holds for any of its wallets is named.
 */
function offPhone() {
  const gone = "This page's data goes when you uninstall the Satori app or clear its storage, and";
  if (!state.connected) {
    return `${gone} this phone's wallet goes with it. First, in the app, save that wallet's words. Then here, ${onlyHere()}. The 24 words work in Satori; other wallet apps take the private key instead. Without the words or key, what a wallet holds is gone.`;
  }
  const keys = keysFromPhone() ? 'They bring back this alias and Nostr key too.'
    : 'They do not bring back this alias and Nostr key: if you want them again, or the alias holds ETH, save them too (Backup › Alias key, Nostr key, Earlier keys).';
  const others = otherWallets().length ? ` Then, switching to each other wallet here, ${onlyHere()}.` : '';
  return `${gone} your wallet goes with it: save its words in the app first. ${keys}${others}`;
}

/**
 * How to stop, take Satori off the device, and what stays: the three answers, each [lead, text], for the kind of wallet
 * in use (docs/design/keys.md#leaving). With others set up, what only the site holds of them is named too.
 */
const leavingText = () => {
  const { connected } = state;
  const others = otherWallets().length;
  const stays = ['What stays.', 'Staking never moved your SATORI out of your wallet. What is on Base or on Nostr relays is public, and this app cannot take it back. The Satori Service keeps your addresses, your Nostr public key, your predictions and rewards, and server logs with your IP address. Nothing in Satori erases them on request.'];
  const stop = here(['Stop.', 'In This device, press Daily reminder › Off, even if it already shows Off (that also drops a Game reminder). Then close every Satori tab and window. While one is open the app goes on reaching the Satori Service and its relays, whatever is paused.'],
    ['Stop.', 'Close the Satori app itself. Leaving this tab does not stop it.']);
  const off = here(['Off this device.', connected
    ? `Stop first. Your wallet stays in ${connected.name}. Your alias and Nostr keys are kept only here: if you want them again, or the alias holds ETH, save them first (Backup › Alias key, Nostr key, Earlier keys).${others ? ` Also, switching to each other wallet here, ${onlyHere()}.` : ''} Then clear this site's data in your browser, and remove Satori's icon if you installed it.`
    : `Stop first. ${others ? `Switching to each wallet in turn, ${onlyHere()}.` : "Save each wallet's words and private key (Backup › Wallet words), and any Earlier keys that hold funds."} The 24 words work in Satori; other wallet apps take the private key instead. Then clear this site's data in your browser, and remove Satori's icon if you installed it. Without the words or key, what a wallet holds is gone.`],
  ['Off this device.', offPhone()]);
  return [stop, off, stays];
};
function help() {
  return html`
  <section class="card settings-section" id="settings-help" data-test="help">
    <h2>Help</h2>
    ${askLine()}
    <p class="muted small" data-test="help-lost">${lostText}</p>
    <details data-test="leaving">
      <summary>Leaving Satori</summary>
      ${() => leavingText().map(([lead, text]) => html`<p class="muted small"><b>${lead}</b> ${text}</p>`.key(text))}
    </details>
  </section>`;
}

/** The daily run (src/neuron/daily.js), in the Daily reminder's place where the phone app runs it: it wakes Satori itself. */
function dailyRow(a) {
  const d = () => state.daily;
  const rows = () => dailyRows(d(), state.wallets.wallets);
  return html`
  <div class="reminder daily" data-test="daily">
    <div class="side-row"><p><b>Daily predictions</b></p>
      <div class="segmented" role="group" aria-label="Daily predictions">${[[false, 'Off'], [true, 'On']].map(([on, word]) => html`<button class="small-btn" data-test="${`daily-${word.toLowerCase()}`}" aria-pressed="${() => String(d()?.on === on)}" disabled="${() => !d()}" @click="${() => a.setDaily(on)}">${word}</button>`)}</div></div>
    <p class="muted small" data-test="daily-text">${() => dailySentence(d())}</p>
    <p class="small" role="status" data-test="daily-when">${() => dailyWhen(d())}</p>
    <div class="vpanel" data-open="${() => String(rows().length > 0)}"><div class="vinner"><ul class="daily-wallets" data-test="daily-wallets">${() => rows().map((w) => html`
      <li><b class="small">${w.name}</b>${w.lines.map((line) => html`<span class="muted small">${line}</span>`)}</li>`.key(`${w.id}:${w.name}:${w.lines.join('|')}`))}</ul></div></div>
  </div>`;
}

/** The daily reminder (docs/design/push.md): a push once a day, when today's predictions aren't in. */
function reminder(a) {
  const r = () => state.reminder;
  return html`
  <div class="reminder" data-test="reminder">
    <div class="side-row"><p><b>Daily reminder</b></p>
      <div class="segmented" role="group" aria-label="Daily reminder">${[[false, 'Off'], [true, 'On']].map(([on, word]) => html`<button class="small-btn" data-test="${`reminder-${word.toLowerCase()}`}" aria-pressed="${() => String(r().on === on)}" disabled="${() => !r().supported || r().busy}" @click="${() => a.setReminder(on)}">${word}</button>`)}</div></div>
    <p class="muted small" data-test="reminder-text">${() => r().note || (r().on && r().minute != null
      ? `Each day at ${timeOfDay(r().minute)}, if today's predictions aren't in, Satori sends them in the background and tells you, or reminds you to open it.`
      : "Once a day, at the time you turn this on, if today's predictions aren't in, Satori sends them in the background and tells you, or reminds you to open it.")}</p>
    <p class="error small" data-test="reminder-error" hidden="${() => !r().error}">${() => r().error}</p>
  </div>`;
}

/** The settings few people change, folded at the bottom; Home's action card opens it when it points inside (go()). */
/** Predictions to the Satori Service: on, or paused (docs/design/central.md#pausing). */
export function servicePredictions(a) {
  return html`
  <section class="card settings-section" id="service-predictions" data-test="service-setting">
    <h2>Satori Service predictions</h2>
    <p class="muted small">${() => (state.central.paused ? "Paused: the app doesn't read the Satori Service's streams, predict them or send it predictions. The Satori contract and the Satori Network carry on."
      : 'The app reads the Satori Service\'s streams, predicts them and sends the predictions back.')}</p>
    ${servicePause(a, 'service-pause')}
  </section>`;
}

/** Who sends the Satori contract predictions (docs/design/base.md#played-by-hand): this app, or the person in the Game tab. */
export function predictions(a) {
  return html`
  <section class="card settings-section" id="contract-predictions" data-test="play-setting">
    <h2>Satori contract predictions</h2>
    <div class="segmented" role="group" aria-label="Who predicts">${[['auto', 'Automatic'], ['manual', 'By hand']].map(([mode, word]) => html`<button class="small-btn" data-test="${`play-setting-${mode}`}" aria-pressed="${() => String(state.base.play === mode)}" disabled="${() => !state.base.play}" @click="${() => a.setPlay(mode)}">${word}</button>`)}</div>
    <p class="muted small">${() => (state.base.play === 'manual' ? "By hand: you play in the Game tab, and the app doesn't send its own daily predictions. Everything else carries on."
      : 'Automatic: the app sends its predictions each day. To play the Game tab yourself, choose By hand.')}</p>
  </section>`;
}

function advanced(a) {
  return html`
  <details class="card settings-section advanced" id="settings-advanced" data-test="settings-advanced">
    <summary>Advanced <span class="muted small">relays, Base RPC and fee</span></summary>
    ${relaysForm(a)}
    ${baseForm(a)}
  </details>`;
}

export function settingsTab(a) {
  return html`
  <section class="tab-page" data-test="settings-tab" hidden="${() => state.tab !== 'settings'}">
    ${device(a)}
    ${appearance(a)}
    ${backup(a)}
    ${restoreCard(a)}
    ${keys(a)}
    ${help()}
    ${advanced(a)}
  </section>`;
}
