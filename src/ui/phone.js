// The Satori phone app's Satori tab is this site in the app's web view, where a few of a browser's sentences are untrue:
// here(a browser's words, what is true in the app). Told by the keys, never the user agent: only that app gives a
// connected wallet its alias and Nostr key (src/keys/connect.js derivedKeys). Before there are keys (Setup) nothing
// tells, and the browser's words stand.
import { state } from './state.js';

export const here = (browser, app) => (state.connected && state.keysFrom === 'wallet' ? app : browser);
