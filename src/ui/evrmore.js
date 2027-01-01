// Home's card for SATORI held on Evrmore under this wallet's keys (docs/design/wallets.md#satori-held-on-evrmore):
// each key the year-end load has noted, each the airdrop holds SATORI for that is not the one in use (that one's shows
// in Claimable), and that none was found or the check did not finish: till Dec 31 ends for any wallet with keys, then
// till February for an imported one, with why (evrmoreSay).
import { html } from '@arrow-js/core';
import { state } from './state.js';
import { figure } from './format.js';
import { shortHash } from '../util.js';

/** The card's "Import another wallet": the route the next wallet's Setup opens with, on Import (main.js boot). */
export const IMPORT_ROUTE = '#home/import';
export const NONE = "No unclaimed Evrmore SATORI found for this wallet's keys. If you held some, import those words or that key by Dec 31.";
export const FAILED = 'Could not check for SATORI held on Evrmore. Try again before Dec 31.';
export const NONE_CLOSED = "Nothing to claim from Evrmore for this wallet's keys: they held none, it has been claimed, "
  + 'or the key was not in by Dec 31. SATORI from a key that was in by then shows here once the year-end load is made, in January.';
export const FAILED_CLOSED = 'Could not check for SATORI held on Evrmore.';

const place = (k) => (k.inUse ? "this wallet's key" : k.kind === 'import' ? 'the key Import made' : `${k.kind === 'receive' ? 'Receive' : 'Change'} ${k.index}`);
export const recordedText = (k) => `Recorded: ${figure(k.satori)} SATORI from Evrmore on ${place(k)} (${shortHash(k.evrmore)}). `
  + 'Nothing else to do. It can be claimed with that key once the year-end load is made, in January; nothing shows as claimable before then.';
export const loadedText = (k) => `${figure(k.satori)} SATORI from Evrmore is on ${place(k)} (${shortHash(k.evrmore)}). `
  + 'To claim it, switch to that key in Wallet, under Sub-wallets.';

/** The card's lines, [{ text, show? (the row Sub-wallets should list) }]; none: no card. */
export function evrmoreLines(e) {
  if (!e) return [];
  return [
    ...e.loaded.filter((k) => !k.inUse).map((k) => ({ text: loadedText(k), show: k.n })),
    ...e.recorded.map((k) => ({ text: recordedText(k) })),
    ...(e.none ? [{ text: e.closed ? NONE_CLOSED : NONE }] : []),
    ...(e.failed ? [{ text: e.closed ? FAILED_CLOSED : FAILED }] : []),
  ];
}

export function evrmoreCard(a) {
  const lines = () => evrmoreLines(state.evrmore);
  const show = (n) => html`<button class="primary" data-test="evrmore-show" @click="${() => a.showSubWallet(n)}">Show it in Wallet</button>`;
  const row = (l) => html`<div class="evrmore-line"><p>${l.text}</p>${l.show == null ? '' : show(l.show)}</div>`.key(`${l.text}:${l.show}`);
  return html`<div class="action evrmore" data-test="evrmore-card" data-tone="idle" hidden="${() => !lines().length}">
    ${() => lines().map(row)}
    <button data-test="evrmore-import" hidden="${() => !state.evrmore?.none || !!state.evrmore?.closed}" @click="${a.importAnother}">Import another wallet</button>
    <button data-test="evrmore-again" hidden="${() => !state.evrmore?.failed}" disabled="${() => !!state.evrmore?.checking}" @click="${a.checkEvrmore}">${() => (state.evrmore?.checking ? 'Checking…' : 'Try again')}</button>
  </div>`;
}
