// Pieces the screens share.
import { html } from '@arrow-js/core';
import { state } from './state.js';
import { NEED_ALIAS_GAS } from '../neuron/base.js';
import { WRONG_PASSPHRASE } from '../keys/wallet.js';

/** A submitted form's fields, the default prevented. */
export const form = (e) => {
  e.preventDefault();
  return Object.fromEntries(new FormData(e.target));
};

/**
 * The 24 numbered words (a key's backup, Setup's new wallet). Fixed slots, each a reactive text, never list items made
 * per word: ArrowJS keeps a list's unmounted <li>s, their text in them, to reuse (the security review, 2026-10-19), so
 * clearing the words here blanks every slot in place.
 */
export const wordList = (words, n = 24) => html`<ol class="words">${Array.from({ length: n }, (_, i) => html`<li>${() => words()[i] ?? ''}</li>`)}</ol>`;

export const fact = (label, test, text) => html`<div class="fact"><dt>${label}</dt><dd data-test="${test}">${text}</dd></div>`;

/** One of a key's identifiers (`value` a function), with Copy. */
export function idRow(kind, test, value, a, title = () => '') {
  return html`<div class="id"><span class="label">${kind}</span><code data-test="${test}" title="${title}">${value}</code><button class="small-btn" @click="${() => a.copy(test, value())}">${() => (state.copied === test ? 'Copied' : 'Copy')}</button></div>`;
}

/** The toggle for predictions to the Satori Service: Settings and Home's Service card (docs/design/central.md#pausing). */
export const servicePause = (a, test) => html`<div class="actions"><button class="small-btn" data-test="${test}" disabled="${() => state.screen !== 'home'}" aria-pressed="${() => String(!!state.central.paused)}" @click="${() => a.setServicePaused(!state.central.paused)}">${() => (state.central.paused ? 'Resume predictions to the Satori Service' : 'Pause predictions to the Satori Service')}</button></div>`;

/**
 * A passphrase prompt's error, the one place a wrong passphrase is answered (docs/design/keys.md#a-forgotten-passphrase):
 * after it, the way back and the button that opens the form. Any other error is said alone. `error` a function; `test`
 * the error's data-test; `of` the id of the wallet asked about when it is not the one in use (Remove): that one opens
 * first. The box eases open and shut, its last words kept while it shuts.
 */
export function passError(a, error, { test = false, of = () => 0 } = {}) {
  let last = '';
  const said = () => (error() ? (last = error()) : last);
  return html`<div class="said pass-error" data-open="${() => String(!!error())}"><div><p class="error small" role="alert" data-test="${test}">${said}</p><div class="forgot" data-test="forgot" hidden="${() => said() !== WRONG_PASSPHRASE}"><p class="muted small">${() => (of() ? "Forgot it? Switch to that wallet: its words or private key set a new one there." : "Forgot it? The wallet's words or private key set a new one.")}</p><button class="small-btn" type="button" @click="${() => a.openReset(of())}">Set a new passphrase</button></div></div></div>`;
}

/**
 * The inline Unlock prompt (docs/design/health.md): shown at `slot` when an action that needs the wallet was asked
 * for while it is locked; Unlock, then the action.
 */
export function unlockPrompt(a, slot, verb) {
  return html`<form class="inline-unlock" data-test="unlock-prompt" data-unlock-for="${slot}" hidden="${() => state.unlockFor !== slot}" @submit="${(e) => a.unlockThen(form(e), e.target)}"><input name="pass" type="password" aria-label="${typeof verb === 'function' ? () => `Wallet passphrase to ${verb()}` : `Wallet passphrase to ${verb}`}" placeholder="Wallet passphrase" autocomplete="current-password" required><button class="primary" type="submit" disabled="${() => !!state.busy}">${() => (state.busy === 'unlock' ? 'Unlocking…' : 'Unlock')}</button><button type="button" @click="${a.cancelUnlock}">Cancel</button>${passError(a, () => state.unlockError)}</form>`;
}

/** A health state's mark: a colored disc with its icon (the shape from the state, in CSS). */
/**
 * Preload now, beside "you must preload some gas" (staking with the alias out of gas): the Wallet tab's Preload gas, from
 * wherever it was said.
 */
export const preloadNow = (a) => html`<div class="actions" hidden="${() => state.baseError !== NEED_ALIAS_GAS}"><button class="primary" data-test="preload-now" @click="${a.preloadNow}">Preload now</button></div>`;

export const mark = (s) => html`<span class="state" data-s="${s}"><i class="ico"></i></span>`;

export { sparkPath } from './format.js'; // a trend line (pure, so the views that draw one are tested without a page)

/**
 * A backup's passphrase prompt and what it shows, for the keys this place offers (`keys`: Settings 'wallet' and
 * 'nostr'; the Wallet tab 'alias'): each place shows only its own. `test` prefixes its data-test names.
 */
export function backupPanel(a, keys, test = 'backup', label = 'Wallet passphrase to show the backup') {
  const mine = (k) => keys.includes(k);
  return html`<form class="inline-unlock" data-test="${`${test}-prompt`}" hidden="${() => !mine(state.backupAsk)}" @submit="${(e) => a.showBackup(form(e), e.target)}"><input name="pass" type="password" aria-label="${label}" placeholder="Wallet passphrase" autocomplete="current-password" required hidden="${() => !!state.connected}" disabled="${() => !!state.connected}"><button class="primary" type="submit" disabled="${() => state.revealing}">${() => (state.revealing ? 'Checking…' : state.connected ? `Confirm in ${state.connected.name}` : 'Show')}</button><button type="button" @click="${a.cancelBackup}">Cancel</button>${passError(a, () => state.backupError)}</form>
    <div class="backup" data-secret hidden="${() => !mine(state.backup)}">
      <div hidden="${() => state.backup === 'nostr' || state.backup === 'retired'}">
        <h3>${() => ({ alias: 'Alias', offchain: 'Satori Service alias', onchain: 'Satori contract alias' }[state.backup] ?? 'Wallet')} words</h3>
        ${wordList(() => state.backupWords.split(' ').filter(Boolean))}
        <div class="label">Private key (imports into a Base wallet)</div>
      </div>
      <div hidden="${() => state.backup !== 'nostr'}">
        <h3>Nostr key</h3>
        <div class="label">nsec</div>
      </div>
      <div hidden="${() => state.backup !== 'retired'}">
        <h3>Earlier keys</h3>
        <p class="muted small">Keys this wallet's app used before. Anything sent to an earlier alias is still there: import its private key into a Base wallet to move it.</p>
      </div>
      <code class="block" data-test="${`${test}-key`}">${() => state.backupKey}</code>
      <div hidden="${() => !state.backupHex}">
        <div class="label">Secret (hex)</div>
        <code class="block" data-test="${`${test}-hex`}">${() => state.backupHex}</code>
      </div>
      <div class="actions"><button @click="${a.hideBackup}">Hide</button></div>
    </div>`;
}
