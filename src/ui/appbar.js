// The Satori phone app has a bar of its own along the bottom, over its Satori tab, which is this site. It takes that
// bar out while the site draws one, so there is one bar, with a button in it that goes back to the wallet. The app says
// it can by `window.satoriAppBar`, put in the page before anything of the site's runs; an app that does not is shown no
// button and told nothing. The site says by the app's object (src/ui/phone.js) when its bar comes and goes, 'bar:on'
// and 'bar:off', and that the button was pressed, 'bar:wallet'.

export const appBar = () => !!globalThis.window?.satoriAppBar;

export const toWallet = () => window.satoriGoPort.postMessage('bar:wallet');

/** Says whether `bar` is drawn: at once, whichever it is, so every new page puts the app right by itself, then at
 *  each change. It is not drawn on the screens before Home, nor in a window as wide as a computer's, whose tabs are on
 *  top. */
export function watchBar(bar) {
  if (!appBar()) return;
  let told;
  const look = () => {
    const on = bar.offsetHeight > 0;
    if (on === told) return;
    told = on;
    window.satoriGoPort.postMessage(on ? 'bar:on' : 'bar:off');
  };
  new ResizeObserver(look).observe(bar);
  look(); // said here: a browser need not call the observer for a box that is not drawn
}
