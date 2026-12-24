// The Satori phone app's Satori tab is this site in the app's web view, where a few of a browser's sentences are untrue.
// Never told by the user agent. Of a wallet in use, here(a browser's words, what is true in the app), told by its keys:
// only that app gives a connected wallet its alias and Nostr key (src/keys/connect.js derivedKeys). Setup has no keys
// yet: atSetup(a browser's words, what is true in the app), told by the object the app's web view puts in this site's
// page before anything of the site's runs (the one src/ui/secretshown.js writes to). No browser has it.
import { state } from './state.js';

export const here = (browser, app) => (state.connected && state.keysFrom === 'wallet' ? app : browser);
export const atSetup = (browser, app) => (globalThis.window?.satoriGoPort ? app : browser);
