// Wallet: Base (docs/design/base.md), a card each: Receive, folded (the address and its QR
// code); the wallet's balances, Buy SATORI on Uniswap and Send (its To scanned from a QR code, or typed); Preload gas;
// Staking (Stake with this app or Unstake, who plays: this app, or Satori Daily by hand); Claimable with Claim; then
// Details, folded: the round and the RPC; then the Name, the Sub-wallets (a wallet imported from words) and the
// Wallets. Also here: the daily batch, referral and alias cards of the Satori Contract page (pages.js). Send asks for
// the passphrase each time; Stake, Unstake and Claim ask in place (the inline Unlock), in their card, when needed.
import { html } from '@arrow-js/core';
import { state } from './state.js';
import { fact, form, idRow, passError, preloadNow, unlockPrompt } from './parts.js';
import {
  amountText, figure, claimParts, delegationText, gasText, batchText, checkText, shortHash, rpcText, rpcTitle, playNote, ethFeeText,
  referralText, referralNote, INVITE_EARNS, removeWalletText,
} from './format.js';
import { BUY_URL, DEFAULTS, SATORI_DAILY_URL } from '../chain/config.js';
import { MAINNET, SATORI_OLD_TOKEN_ADDRESS } from '../chain/mainnet.js';
import { qrDataUrl } from './contract.js';
import { workText } from '../neuron/work.js';
import { OUT_OF_SYNC } from '../neuron/base.js';
import { dragToOrder } from './drag.js';

// Claimable, one line each (rewards, from the Satori Service, airdrop); Claim beside them when any is above 0
const CLAIM_LINES = [0, 1, 2];
const claimLine = (c, i) => { const [what, x] = claimParts(c)[i]; return `${amountText(x, 'SATORI')} ${what}`; };
/** How long the preloaded ETH lasts, in daily batches. */
const daysText = (n) => (!n ? '' : `about ${n >= 1000 ? '1,000+' : n} day${n === 1 ? '' : 's'}`);
const BUSY = { stake: 'Staking…', unstake: 'Unstaking…', claim: 'Claiming…', send: 'Sending…' };
// Scan: a QR code's corners and the line that reads it
const SCAN = () => html`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16M4 12h16"></path></svg>`;
const CAN_SCAN = !!globalThis.navigator?.mediaDevices?.getUserMedia; // a camera can be asked for (https, or localhost)

/**
 * A tx hash, linked to the explorer unless the RPC is a local fork; `title` (the call) in its hover. One root
 * node (see streamRow), used as a list item itself: ArrowJS 1.0.6 reuses a rendered chunk for any template of
 * the same text, so a `<li>${…}</li>` wrapping it would take the word list's text slot and print the template.
 */
export const txLink = (hash, label = '', title = '') => {
  const ex = state.base.explorer;
  const text = `${label ? `${label} ` : ''}${shortHash(hash)}`;
  const hover = `${title ? `${title} · ` : ''}${hash}`;
  return ex ? html`<a href="${`${ex}/tx/${hash}`}" target="_blank" rel="noopener" title="${hover}">${text}</a>`
    : html`<code title="${hover}">${text}</code>`;
};

/** The line on SATORI's old contract (satorinet.io's words), wherever the app says how to get SATORI. */
const oldContractNote = (test) => html`<p class="muted small" data-test="${test}"><a href="${`${MAINNET.explorerUrl}/token/${SATORI_OLD_TOKEN_ADDRESS}`}" target="_blank" rel="noopener">${shortHash(SATORI_OLD_TOKEN_ADDRESS)}</a> is SATORI's old contract. Some price sites still show it, at a price that is not SATORI's. Do not buy it.</p>`;

/**
 * The Satori contract page's cards from Wallet's Details: the daily batch (its gas, the last one,
 * the next check), the alias that sends it, the referral and the invite link.
 */
export function batchCard() {
  const b = () => state.base;
  const staked = () => b().wallet.staked === 'alias';
  const notStaked = () => b().wallet.staked === 'none';
  const lowEth = () => b().alias.lowEth && staked();
  return html`
  <section class="card settings-section" id="contract-batch" data-test="contract-batch-card">
    <h2>Daily batch</h2>
    <p class="muted small">Each day the app sends its predictions to the Satori contract in one batch, from its alias, which pays the gas.</p>
    <dl class="facts">
      ${fact('Daily batch gas', 'base-alias', html`<span class="${() => (lowEth() ? 'error' : '')}">${() => gasText(b().alias) + (lowEth() ? ': low, send it a little Base ETH for the Satori contract\'s daily batch' : '')}</span>`)}
      ${fact('Last contract batch', 'base-last-batch', html`<span>${() => batchText(b().lastBatch)}</span> <span>${() => (b().lastBatch ? txLink(b().lastBatch.hash) : '')}</span>`)}
      ${fact('Contract batch check', 'base-check', () => (b().checking ? workText(state.work.base) || 'Checking…'
    : notStaked() ? `Waits until you stake · ${checkText(null, b().nextCheck)}` : checkText(b().lastCheck, b().nextCheck)))}
    </dl>
  </section>`;
}

/** The referral: who referred this wallet, and its invite link. */
export function referralCard(a) {
  const b = () => state.base;
  return html`
  <section class="card settings-section" id="contract-referral" data-test="contract-referral-card">
    <h2>Referral</h2>
    <dl class="facts">${fact('Referral', 'base-referral', () => referralText(b()))}</dl>
    <div hidden="${() => !b().inviteLink}">
      ${idRow('Invite link', 'base-invite', () => b().inviteLink, a)}
      <p class="muted small">${INVITE_EARNS}</p>
    </div>
  </section>`;
}

/** The alias that sends the daily batch, with Copy. */
export function contractAliasRow(a) {
  return html`      <div class="alias">
        ${idRow('Alias', 'alias', () => state.contractAlias, a)}
        <p class="muted small">${() => (state.contractAlias && state.contractAlias !== state.alias ? 'An alias you gave this job (below), not this app\'s own. Its private key: Settings › Backup.'
          : "This app's own alias. Its private key: Settings › Backup.")}</p>
      </div>
`;
}

export function walletTab(a) {
  const b = () => state.base;
  const staked = () => b().wallet.staked === 'alias';
  const notStaked = () => b().wallet.staked === 'none';
  const lowEth = () => b().alias.lowEth && staked(); // gas matters once the alias has a batch to send
  const busy = () => !!state.baseBusy;
  const play = () => playNote(b().wallet.staked);
  const q = () => state.sendReview;
  const receiving = () => !!state.wallet && state.contractQr === state.wallet; // Receive: the wallet's address and its QR code
  // An action's outcome in the card it was done in (Claim, Stake and Unstake; Send and the rest in the first): its
  // data-test only where it shows, so each has one.
  const resultIn = () => ({ claim: 'claim', stake: 'stake', unstake: 'stake' })[state.baseDid] ?? 'base';
  const outcome = (card) => html`<div>
    <p class="small" role="status" data-test="${() => (resultIn() === card ? 'base-result' : false)}" hidden="${() => resultIn() !== card || !(state.actionLine || state.baseResult)}">${() => state.actionLine || state.baseResult}</p>
    <div class="txs" data-test="${() => (resultIn() === card ? 'base-txs' : false)}" hidden="${() => resultIn() !== card || !state.baseTxs.length}">${() => (resultIn() === card ? state.baseTxs.map((t) => txLink(t.hash, t.label, t.title).key(t.hash)) : '')}</div>
    ${passError(a, () => (resultIn() === card ? state.baseError : ''), { test: () => (resultIn() === card ? 'base-action-error' : false) })}
    ${card === 'stake' ? preloadNow(a) : ''}
  </div>`;
  return html`
  <section class="tab-page" data-test="wallet-tab" hidden="${() => state.tab !== 'wallet'}">
  <details class="card" id="wallet-receive" data-test="wallet-receive-card" open="${receiving}" @toggle="${(e) => { if (e.target.open !== receiving()) a.toggleContractQr(state.wallet); }}">
    <summary data-test="base-receive">Show address and QR code</summary>
    <div class="fund receive" data-test="base-receive-panel">
      <p class="muted small">Add Base ETH or SATORI: send it on Base to your wallet's address.</p>
      <p class="muted small" data-test="base-receive-exchange">No crypto yet? Buy ETH at an exchange, then withdraw it to this address and pick the Base network there, not Ethereum.</p>
      ${oldContractNote('base-receive-old-contract')}
      <img class="qr tap" data-test="base-qr" alt="QR code of your wallet's address (tap to copy the address)" title="Tap to copy the address" role="button" tabindex="0" src="${() => (receiving() ? qrDataUrl(state.wallet) : '')}" @click="${() => a.copy('base-receive', state.wallet)}">
      <code class="block tap" data-test="base-receive-address" title="Tap to copy" role="button" tabindex="0" @click="${() => a.copy('base-receive', state.wallet)}">${() => (state.copied === 'base-receive' ? 'Copied' : state.wallet ?? '')}</code>
      <p class="muted small address-name" data-test="base-receive-name" hidden="${() => !inUse()?.name}">${() => inUse()?.name ?? ''}</p>
      <p class="muted small center">Tap the address or the QR code to copy it.</p>
    </div>
  </details>

  <section class="card base">
    <header class="card-head">
      <h2>Base</h2>
      <button class="small-btn" data-test="base-refresh" @click="${a.baseRefresh}" disabled="${busy}">${() => (state.baseBusy === 'refresh' ? 'Reading…' : 'Refresh')}</button>
    </header>
    <p class="error small" role="status" data-test="base-error" hidden="${() => !b().error}">${() => (b().error ? `The chain did not answer: ${b().error}` : '')}</p>
    <p class="error small" role="alert" data-test="base-sync" hidden="${() => b().wallet.inSync !== false}">Staking is out of sync. ${OUT_OF_SYNC}</p>
    <div class="balance" data-test="base-balance">
      <div><div class="sub">SATORI</div><div class="big" data-test="base-wallet-satori">${() => figure(b().wallet.satori)}</div></div>
      <div><div class="sub">ETH</div><div class="big" data-test="base-wallet-eth">${() => figure(b().wallet.eth)}</div></div>
      <div title="Base ETH this app holds to send predictions for you (its alias pays their gas)"><div class="sub">Preloaded</div><div class="big" data-test="base-preloaded">${() => figure(b().alias.eth)}</div><div class="muted small" data-test="base-preloaded-days" hidden="${() => !daysText(b().alias.batchesLeft)}">${() => daysText(b().alias.batchesLeft)}</div></div>
    </div>
    ${BUY_URL ? html`<p class="buy"><a class="ext-btn" data-test="base-buy" href="${BUY_URL}" target="_blank" rel="noopener">Buy SATORI on Uniswap<span aria-hidden="true">↗</span></a><span class="muted small" data-test="base-buy-note" hidden="${() => !!state.connected}">Buy with any wallet app there, then send it to this wallet: Show address and QR code, above.</span></p>` : ''}
    ${oldContractNote('base-buy-old-contract')}
    <form class="send" hidden="${() => !!state.sendReview}" @submit="${(e) => a.reviewSend(form(e), e.target)}">
      <select name="asset" aria-label="Asset"><option>SATORI</option><option>ETH</option></select>
      <input name="amount" aria-label="Amount" placeholder="Amount" inputmode="decimal" autocomplete="off" required>
      <span class="to-field"><input name="to" aria-label="To (0x address)" placeholder="To: 0x…" autocomplete="off" spellcheck="false" required><button type="button" class="icon-btn bare scan-btn" data-test="send-scan" aria-label="Scan a QR code" title="Scan a QR code" hidden="${!CAN_SCAN}" @click="${a.scanTo}">${SCAN()}</button></span>
      <button type="submit" disabled="${() => busy() || state.sendQuoting}">${() => (state.sendQuoting ? 'Reading the fee…' : 'Send')}</button>
    </form>
    <div class="scan-panel" data-test="scan-panel" data-open="${() => String(state.scan.open && !state.sendReview)}" inert="${() => !state.scan.open}"><div class="scan-inner">
      <video data-test="scan-video" playsinline muted hidden="${() => !state.scan.camera}"></video>
      <p class="muted small" role="status" data-test="scan-note">${() => state.scan.note}</p>
      <button type="button" data-test="scan-cancel" @click="${a.stopScan}">Cancel</button>
    </div></div>
    <div class="review" data-test="send-review" hidden="${() => !state.sendReview}">
      <h3>Check before sending</h3>
      <dl class="facts">
        ${fact('Send', 'review-amount', () => (q() ? `${q().amount} ${q().asset}${q().lessFee ? ' (all of it, less the fee)' : ''}` : ''))}
        ${fact('To', 'review-to', html`<code class="block">${() => q()?.to ?? ''}</code>`)}
        ${fact('Fee', 'review-fee', () => (q() ? `about ${ethFeeText(q().fee.about)}, at most ${ethFeeText(q().fee.max)} (Base ETH, from the wallet)` : ''))}
      </dl>
      <form class="unlock" @submit="${(e) => a.confirmSend(form(e), e.target)}"><input name="pass" type="password" aria-label="Wallet passphrase to send" placeholder="Wallet passphrase" autocomplete="current-password" required hidden="${() => !!state.connected}" disabled="${() => !!state.connected}"><button class="primary" type="submit" disabled="${busy}">${() => (state.baseBusy === 'send' ? BUSY.send : state.connected ? `Send in ${state.connected.name}` : 'Send')}</button><button type="button" disabled="${busy}" @click="${a.backSend}">Back</button></form>
    </div>
    <p class="muted small" hidden="${() => !state.unlocked}">Send asks for the wallet's passphrase each time.</p>
    <p class="muted small" data-test="base-connected" hidden="${() => !state.connected}">${() => (state.connected ? `Stake, Claim and Send ask ${state.connected.name} to approve. The alias sends the daily batch to the Satori contract on its own; it uses gas (Base ETH).` : '')}</p>
    ${outcome('base')}
  </section>

  <section class="card" id="wallet-preload" data-test="wallet-preload-card">
    <p class="error small" role="alert" data-test="base-low-gas" hidden="${() => !lowEth()}">The alias is low on Base ETH for the daily batch: ${() => gasText(b().alias)}. Preload gas, below.</p>
    <div class="side-row">
      <p class="muted small">Preload gas so this app can make predictions on your behalf: it sends Base ETH from your wallet to this app.</p>
      <button data-test="base-preload" disabled="${busy}" @click="${a.preloadForm}">Preload gas</button>
    </div>
  </section>

  <section class="card" data-test="wallet-stake-card">
    <dl class="facts">${fact('Staking', 'base-staking', () => (notStaked() ? 'Not staked: Stake with this app, below' : delegationText(b())))}</dl>
    <div class="side-row">
      <p class="muted small" data-test="base-stake-note">Staking lets this app predict with your wallet's SATORI every round. The SATORI stays in the wallet and earns.</p>
      <button class="primary" data-test="base-stake" hidden="${staked}" disabled="${busy}" @click="${() => a.walletAction('wallet-stake', 'baseDelegate')}">${() => (state.baseBusy === 'stake' ? BUSY.stake : 'Stake with this app')}</button>
      <button data-test="base-unstake" hidden="${() => !staked()}" disabled="${busy}" @click="${() => a.walletAction('wallet-stake', 'baseUndelegate')}">${() => (state.baseBusy === 'unstake' ? BUSY.unstake : 'Unstake')}</button>
    </div>
    <p class="muted small" data-test="base-play" hidden="${() => !play()}">${() => play()?.[0] ?? ''}<a class="ext-btn" data-test="base-daily" href="${SATORI_DAILY_URL}" target="_blank" rel="noopener">Satori Daily<span aria-hidden="true">↗</span></a>${() => play()?.[1] ?? ''}</p>
    <p class="muted small" data-test="base-referral-note" hidden="${() => !b().pendingReferrer || !!b().wallet.referral || staked()}">${() => referralNote(shortHash(b().pendingReferrer))}</p>
    ${unlockPrompt(a, 'wallet-stake', () => (staked() ? 'unstake' : 'stake from the Staking card'))}
    ${outcome('stake')}
  </section>

  <section class="card" data-test="wallet-claim-card">
    <dl class="facts"><div class="fact"><dt>Claimable</dt><dd class="claim-dd"><span data-test="base-claimable">${CLAIM_LINES.map((i) => html`<span class="line">${() => claimLine(b().claimable, i)}</span>`)}</span>
      <button class="primary" data-test="base-claim" hidden="${() => !(Number(b().claimable?.total) > 0)}" disabled="${busy}" @click="${() => a.walletAction('wallet-claim', 'baseClaim')}">${() => (state.baseBusy === 'claim' ? BUSY.claim : 'Claim')}</button></dd></div></dl>
    <p class="muted small" data-test="base-transfers" hidden="${() => !b().transfers}">Rewards paid to this wallet are among <a href="${() => b().transfers || false}" target="_blank" rel="noopener">its SATORI transfers on BaseScan<span aria-hidden="true"> ↗</span></a>.</p>
    ${unlockPrompt(a, 'wallet-claim', 'claim from the Claimable card')}
    ${outcome('claim')}
  </section>

  <details class="card" data-test="base-details">
      <summary>Details</summary>
      <div class="muted small" title="${() => (b().config === 'central' ? 'The app\'s own Satori contract addresses (the Satori Service\'s are checked against them, never used)' : 'The app\'s own Satori contract addresses (the Satori Service serves none)')}">${() => (b().config ? `${DEFAULTS.chainName} · round ${b().round ?? '–'}` : 'Reading the chain…')}</div>
      <dl class="facts">
        ${fact('RPC', 'base-rpc', html`<span title="${() => rpcTitle(b())}">${() => rpcText(b())}</span>`)}
      </dl>
  </details>
  ${nameCard(a)}
  ${subWalletsCard(a)}
  ${walletsCard(a)}
  </section>`;
}

// a trash can: Remove, on the left of a wallet's row; the radio on the right switches to it
const TRASH = () => html`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4.5h6V7M6.5 7l1 13h9l1-13M10 11v6M14 11v6"></path></svg>`;

/** A wallet as the app bar and the Wallets list name it: its name, else its short address. */
export const walletLabel = (w) => w?.name || (w?.address ? shortHash(w.address) : '');
const inUse = () => state.wallets.wallets.find((w) => w.active);

/** The Name card (docs/design/wallets.md#names): the wallet in use named, shown in the app bar and the Wallets list. */
function nameCard(a) {
  return html`<section class="card" data-test="wallet-name-card">
    <h2>Name</h2>
    <p class="muted small">A name for this wallet, shown at the top of the app and in the Wallets list. Only on this device.</p>
    <form class="devfee-form" @submit="${(e) => a.saveWalletName(form(e).name ?? '')}">
      <input name="name" data-test="wallet-name" aria-label="This wallet's name" placeholder="This wallet's name" maxlength="40" autocomplete="off" value="${() => inUse()?.name ?? ''}">
      <button type="submit" data-test="wallet-name-save">Save</button>
    </form>
    <p class="muted small" data-test="wallet-name-auto" hidden="${() => !inUse()?.nameAuto}">Named for the special key it holds. A name you save takes its place.</p>
    <p class="small" role="status" data-test="wallet-name-said" hidden="${() => !state.walletNameSaid}">${() => state.walletNameSaid}</p>
    <p class="error small" role="alert" hidden="${() => !state.walletNameError}">${() => state.walletNameError}</p>
  </section>`;
}

/** A sub-wallet's name: the import's own key, else its chain and index. */
const subLabel = (r) => (r.kind === 'import' ? 'The key Import made' : `${r.kind === 'receive' ? 'Receive' : 'Change'} ${r.index}`);

/**
 * The Sub-wallets card (docs/design/wallets.md#sub-wallets), only for a wallet imported from words: the keys its words
 * hold, the import's own first, then receive and change alternating, each its Evrmore address (as Satori's mobile app and
 * Satori GO show it) and its Base address, a tap copying either; the radio switches this wallet to one (it asks first,
 * with the passphrase); Derive 20 more. One row template, as the Wallets card's.
 */
function subWalletsCard(a) {
  const asked = () => state.subWallets?.rows[state.subSwitch];
  const copied = (k) => state.copied === k;
  const row = (r) => html`<li class="wallet-row" data-test="sub-wallet-row" data-n="${r.n}"><span class="wallet-id"><span class="small"><b data-test="sub-wallet-label">${subLabel(r)}</b> <span class="muted" data-test="sub-wallet-path">${r.path ?? "these 24 words' own key"}</span></span><span class="sub-ids"><code title="${r.evrmore}" data-test="sub-wallet-evrmore" role="button" tabindex="0" @click="${() => a.copy(`sub-evr-${r.n}`, r.evrmore)}">${copied(`sub-evr-${r.n}`) ? 'Copied' : shortHash(r.evrmore)}</code><code title="${r.address}" data-test="sub-wallet-address" role="button" tabindex="0" @click="${() => a.copy(`sub-base-${r.n}`, r.address)}">${copied(`sub-base-${r.n}`) ? 'Copied' : shortHash(r.address)}</code></span></span><button class="wallet-radio" data-test="${r.inUse ? 'sub-wallet-in-use' : 'sub-wallet-switch'}" role="radio" aria-checked="${String(r.inUse)}" aria-label="${r.inUse ? 'In use' : 'Switch to this key'}" title="${r.inUse ? 'In use' : 'Switch to this key'}" @click="${() => !r.inUse && a.askSubSwitch(r.n)}"><i></i></button></li>`
    .key(`${r.n}:${r.address}:${r.inUse}:${copied(`sub-evr-${r.n}`)}:${copied(`sub-base-${r.n}`)}`);
  return html`<section class="card" id="wallet-sub" data-test="sub-wallets" hidden="${() => !state.subWallets}">
    <h2>Sub-wallets</h2>
    <p class="muted small">These words hold more keys than the one in use. Satori's mobile app and Satori GO keep SATORI on their receive and change addresses: switch to the one that holds yours, and derive more if it is not listed.</p>
    <ul class="wallet-list" data-test="sub-wallet-list">${() => (state.subWallets?.rows ?? []).map(row)}</ul>
    <div class="confirm" data-test="sub-wallet-confirm" hidden="${() => !asked()}">
      <p class="small">${() => (asked() ? `Switch to ${subLabel(asked())}, ${shortHash(asked().address)}? This wallet becomes that key, and the app restarts with it. Its alias and Nostr key change with it; the ones it has now stay under Settings › Backup's Earlier keys. Enter the wallet's passphrase to switch.` : '')}</p>
      <form class="unlock" @submit="${(e) => a.useSubWallet(form(e), e.target)}"><input name="pass" type="password" data-test="sub-wallet-pass" aria-label="The wallet's passphrase to switch" placeholder="Wallet passphrase" autocomplete="current-password" required><button class="primary" type="submit" data-test="sub-wallet-yes">${() => (state.busy === 'wallets' ? 'Switching…' : 'Switch')}</button><button type="button" @click="${a.cancelSubSwitch}">Cancel</button></form>
    </div>
    <div class="actions"><button data-test="sub-wallet-more" @click="${a.deriveSubWallets}">Derive 20 more</button></div>
    ${passError(a, () => state.subWalletsError, { test: 'sub-wallets-error' })}
  </section>`;
}

/**
 * The Wallets card (docs/design/wallets.md#several-wallets): this app's wallets, the one in use marked; Switch and
 * Remove on the others (Remove asks first); Add a wallet; a row dragged up or down reorders the list (src/ui/drag.js). Tapping an address copies it. One row template, its parts shown or hidden by its values:
 * ArrowJS 1.0.6 reuses a rendered chunk for any template of the same text (see txLink).
 */
function walletsCard(a) {
  const removing = () => state.wallets.wallets.find((w) => w.id === state.walletRemove);
  const drag = dragToOrder('.wallet-row', (ids) => a.orderWallets(ids)); // a row dragged up or down: that order, kept
  const row = (w) => html`<li class="wallet-row" data-test="wallet-row" data-id="${w.id}"><button class="icon-btn bare wallet-trash" data-test="wallet-remove" aria-label="Remove this wallet" title="Remove" style="${w.active ? 'visibility:hidden' : ''}" disabled="${w.active}" @click="${() => a.askRemoveWallet(w.id)}">${TRASH()}</button><span class="wallet-id"><code title="${w.address ?? ''}" data-test="wallet-address" role="${w.address ? 'button' : false}" tabindex="${w.address ? '0' : false}" @click="${() => w.address && a.copy(`wallet-${w.id}`, w.address)}">${!w.address ? 'Not set up yet' : state.copied === `wallet-${w.id}` ? 'Copied' : shortHash(w.address)}</code><span class="muted small" data-test="wallet-row-name" hidden="${!w.name}">${w.name ?? ''}</span></span><button class="wallet-radio" data-test="${w.active ? 'wallet-in-use' : 'wallet-switch'}" role="radio" aria-checked="${String(w.active)}" aria-label="${w.active ? 'In use' : 'Switch to this wallet'}" title="${w.active ? 'In use' : 'Switch to this wallet'}" @click="${() => !w.active && a.switchWallet(w.id)}"><i></i></button></li>`
    .key(`${w.id}:${w.address}:${w.name}:${w.active}:${state.copied === `wallet-${w.id}`}`); // tap the address: copied
  return html`<section class="card" data-test="wallets">
    <h2>Wallets</h2>
    <p class="muted small">Each wallet keeps its own data in this app. One runs at a time.</p>
    <p class="muted small" data-test="wallet-order-hint" hidden="${() => state.wallets.wallets.length < 2}">To reorder, press and hold a wallet, then drag it up or down.</p>
    <ul class="wallet-list" data-test="wallet-list" @pointerdown="${drag.pointerdown}" @touchstart="${drag.touchstart}" @touchmove="${drag.touchmove}" @touchend="${drag.touchend}" @touchcancel="${drag.touchcancel}" @contextmenu="${drag.contextmenu}">${() => state.wallets.wallets.map(row)}</ul>
    <div class="confirm" data-test="wallet-remove-confirm" hidden="${() => !removing()}">
      <p class="small">${() => (removing() ? removeWalletText(removing().address, state.walletRemoveNeeds) : '')}</p>
      <form class="unlock" @submit="${(e) => a.removeWallet(form(e), e.target)}"><input name="pass" type="password" data-test="wallet-remove-pass" aria-label="That wallet's passphrase to remove it" placeholder="Its wallet passphrase" autocomplete="off" required hidden="${() => state.walletRemoveNeeds !== 'passphrase'}" disabled="${() => state.walletRemoveNeeds !== 'passphrase'}"><button class="primary" type="submit" data-test="wallet-remove-yes" disabled="${() => !state.walletRemoveNeeds}">Remove it</button><button type="button" @click="${a.cancelRemoveWallet}">Cancel</button></form>
    </div>
    <div class="actions"><button data-test="add-wallet" @click="${a.addWallet}">Add a wallet</button><button data-test="forgot-passphrase" hidden="${() => !!state.connected}" @click="${() => a.openReset()}">Forgot the passphrase?</button></div>
    ${passError(a, () => state.walletsError, { test: 'wallets-error', of: () => state.walletRemove })}
  </section>`;
}
