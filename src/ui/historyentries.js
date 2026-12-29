// The site's history entries, all written here. A page has one. What is open over the page (OVERLAYS) holds one more on
// top of it, at the page's URL, so a Back (the browser's, or the Satori phone app's, which asks its web view to go back)
// closes it and leaves the page. Closed any other way, that entry is taken out again, so the next Back is the page's. A
// tap opens each, so Chrome's Back does not pass over the entry.
import { watch } from '@arrow-js/core';

/** The state's flags of what opens over the page: the phone's Menu, the Models tab's Sort list. */
const OVERLAYS = ['menuOpen', 'sortOpen'];
const onOverlayEntry = () => !!history.state?.overlay;

let state = {}; // the app's, once keepOverlayEntry has it
let leaving = false; // a step back of ours is on its way
let held = null; // a page asked for meanwhile: Chrome drops a write made before the step lands
let renamed = null; // the URL the overlay's entry was given: the page's entry takes it when that one is left

const open = () => OVERLAYS.some((k) => state[k]);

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

/** One entry over the page while something is open over it, none otherwise. */
function match() {
  if (leaving || open() === onOverlayEntry()) return;
  if (open()) return void history.pushState({ overlay: true }, '');
  leaving = true;
  history.back();
}

/** Keeps that so as `app`'s flags change; at once too, so a page loaded anew on the overlay's entry leaves it. */
export function keepOverlayEntry(app) {
  state = app;
  if (onOverlayEntry()) renamed = location.href;
  watch(() => OVERLAYS.map((k) => state[k]), match);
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
  if (!ours) for (const k of OVERLAYS) state[k] = false; // the person's own Back or Forward
  match(); // opened again meanwhile, or Forward onto the entry of what has since closed: past it
}
