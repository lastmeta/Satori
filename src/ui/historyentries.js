// The site's history entries, all written here. A page has one. What is over the page holds one more on top of it, at the
// page's URL: what is open over it (OVERLAYS), and each step Setup is past its first screen. So a Back (the browser's, or
// the Satori phone app's, which asks its web view to go back) closes it, or goes one step as the screen's own Back does,
// and leaves the page. Closed or stepped any other way, the entry is taken out again, so the next Back is the page's. A
// tap opens or takes each, so Chrome's Back does not pass over the entry.
import { watch } from '@arrow-js/core';

/** The state's flags of what opens over the page: the phone's Menu, the Models tab's Sort list. */
const OVERLAYS = ['menuOpen', 'sortOpen'];

/** Setup's step before this one (none for its first): where its Back goes (actions.stepBack, and the browser's). */
export const stepBefore = (step, passFrom) => (step === 'passphrase' ? passFrom
  : { words: 'choose', confirm: 'words', restore: 'choose', docker: 'choose', connect: 'choose' }[step]);

/** The entries over the page, up to and with this one. */
const over = () => history.state?.overlay ?? 0;
const onOverlayEntry = () => over() > 0;

let state = {}; // the app's, once keepOverlayEntry has it
let stepBack = () => {}; // and Setup's Back
let leaving = false; // a step back of ours is on its way
let held = null; // a page asked for meanwhile: Chrome drops a write made before the step lands
let renamed = null; // the URL the overlay's entry was given: the page's entry takes it when that one is left

const open = () => OVERLAYS.some((k) => state[k]);

/** The entries there should be over the page. */
function wanted() {
  let n = open() ? 1 : 0;
  // passFrom names an earlier step, so this ends; the bound is for one that named itself
  for (let step = state.screen === 'setup' ? state.step : null, i = 0; stepBefore(step, state.passFrom) && i < 4; i++, n++) {
    step = stepBefore(step, state.passFrom);
  }
  return n;
}

/** A new page's entry. Over the overlay's it takes that one's place: one Back then returns to the page under it. */
export function pushPage(url) {
  if (leaving) return void (held = url);
  history[onOverlayEntry() ? 'replaceState' : 'pushState'](null, '', url);
  renamed = null;
}

/** The page's entry under another URL. With something open over the page, its entry stays marked as that's. */
export function replacePage(url) {
  history.replaceState(history.state, '', url);
  if (onOverlayEntry()) renamed = location.href;
}

/** A page asked for from outside it (a notification's tap), shown as a link's: main.js's popstate reads it. */
export function visitPage(hash) {
  if (onOverlayEntry()) location.replace(hash || '#');
  else location.hash = hash;
}

/**
 * Close what is open over the page, then `fn`, once its entry is left: the step off it puts the page's scroll back, over
 * one `fn` made before (a section of the page on screen).
 */
export function closeThen(fn) {
  for (const k of OVERLAYS) state[k] = false;
  if (!onOverlayEntry()) return void fn();
  addEventListener('popstate', () => setTimeout(fn), { once: true });
}

/** As many entries over the page as are wanted. */
function match() {
  if (leaving) return;
  const n = wanted();
  while (over() < n) history.pushState({ overlay: over() + 1 }, '');
  if (over() === n) return;
  leaving = true;
  history.go(n - over());
}

/**
 * Keeps that so as `app`'s flags and Setup's step change; at once too, so a page loaded anew on an entry over it leaves it.
 * `back`: Setup's Back, one step.
 */
export function keepOverlayEntry(app, back = () => {}) {
  state = app;
  stepBack = back;
  if (onOverlayEntry()) renamed = location.href;
  watch(() => [...OVERLAYS.map((k) => state[k]), state.screen, state.step, state.passFrom], match);
}

/** A step in the history has landed: the popstate listener calls this before it reads the URL. */
export function stepLanded() {
  const ours = leaving;
  leaving = false;
  if (renamed !== null && !onOverlayEntry()) {
    history.replaceState(history.state, '', renamed);
    renamed = null;
  }
  // the browser puts the landed entry's kept scroll back right after this event
  if (held !== null) {
    pushPage(held);
    held = null;
    setTimeout(() => scrollTo(0, 0)); // a page newly opened shows from its top
  } else if (ours || open()) { // the overlay's entry left, the page the same: it stays where it is scrolled
    const y = scrollY;
    requestAnimationFrame(() => scrollTo(0, y));
  }
  if (!ours) { // the person's own Back or Forward
    for (const k of OVERLAYS) state[k] = false;
    for (let n = wanted() - over(); n > 0; n--) stepBack(); // a Back over a Setup step
  }
  match(); // opened again meanwhile, or Forward onto the entry of what has since closed: past it
}
