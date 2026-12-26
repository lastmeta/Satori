// The Satori phone app's Satori tab is this site in the app's web view, where a few of a browser's sentences are untrue:
// here(a browser's words, what is true in the app). Told by the object that web view puts in this site's page before
// anything of the site's runs (the one src/ui/secretshown.js writes to), whatever the wallet: none yet, made or imported
// in the tab, or the phone's connected one. No browser has it; never the user agent.
export const here = (browser, app) => (globalThis.window?.satoriGoPort ? app : browser);

/**
 * Whether the phone app runs the daily job (src/neuron/daily.js): its web view puts `window.satoriGoDaily = true` there
 * with `satoriGoPort`, from the build that has the job. A browser, and a phone app before it, have none. Read when used.
 */
export const runsDaily = () => globalThis.window?.satoriGoDaily === true;

/** Create's step and Home's card: what takes a wallet with it, said once. */
export const dataLost = () => here('this browser loses its data', 'you uninstall the Satori app, clear its storage or lose this phone');
