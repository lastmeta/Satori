// The Satori app on Android shows this site in a web view of its own, and keeps screenshots and screen recording out
// while a secret is on the screen. It hears of one from the page, by the object its web view gives the page
// (window.satoriGoPort): 'secret:on', 'secret:off'. A browser has no such object, and nothing is done.
//
// Whatever shows a secret, or takes one typed in clear (words, a private key, an nsec), carries data-secret. It is on
// the screen unless it or a box around it is hidden or inert.

/** Says of `root` whether anything marked data-secret is on the screen: at once when one comes, and once the page has
 *  drawn without it when it goes. */
export function watchSecrets(root, port = window.satoriGoPort) {
  if (!port) return;
  let told = false;
  const shown = () => [...root.querySelectorAll('[data-secret]')].some((el) => !el.closest('[hidden], [inert]'));
  const say = (on) => {
    told = on;
    port.postMessage(on ? 'secret:on' : 'secret:off');
  };
  const look = () => {
    if (shown() === told) return;
    if (!told) return say(true);
    requestAnimationFrame(() => requestAnimationFrame(() => { if (told && !shown()) say(false); }));
  };
  new MutationObserver(look).observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden', 'inert'] });
  look();
}
