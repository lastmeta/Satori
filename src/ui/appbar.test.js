// The site's bar in the Satori phone app (src/ui/appbar.js): told to the app as it comes and goes, and its Wallet
// button's press, only where the app said it can stand its own bar aside.
import { afterEach, describe, expect, test, vi } from 'vitest';
import { appBar, toWallet, watchBar } from './appbar.js';

let resized;
function inPage(window) {
  const said = [];
  vi.stubGlobal('window', { ...window, ...(window.app ? { satoriGoPort: { postMessage: (t) => said.push(t) } } : {}) });
  vi.stubGlobal('ResizeObserver', class {
    constructor(told) { resized = told; }
    observe() {} // no call here: for a box that is not drawn, the spec promises none
  });
  return said;
}
afterEach(() => { vi.unstubAllGlobals(); resized = undefined; });

describe('in a phone app that can stand its own bar aside', () => {
  const APP = { app: true, satoriAppBar: true };

  test('says at once how its bar stands, then each time it comes or goes, and nothing when it only changes size', () => {
    const said = inPage(APP);
    const bar = { offsetHeight: 0 }; // Setup: no bar
    watchBar(bar);
    expect(said).toEqual(['bar:off']); // a new page puts the app right, whatever the app last heard
    bar.offsetHeight = 61;
    resized();
    expect(said).toEqual(['bar:off', 'bar:on']);
    bar.offsetHeight = 90;
    resized();
    expect(said).toEqual(['bar:off', 'bar:on']);
    bar.offsetHeight = 0; // a window as wide as a computer's
    resized();
    expect(said).toEqual(['bar:off', 'bar:on', 'bar:off']);
  });

  test('has the button, and a press says the word', () => {
    const said = inPage(APP);
    expect(appBar()).toBe(true);
    toWallet();
    expect(said).toEqual(['bar:wallet']);
  });
});

test.each([['an older phone app', { app: true }], ['a browser', {}]])('%s: no button, and nothing is told', (_, window) => {
  const said = inPage(window);
  expect(appBar()).toBe(false);
  const bar = { offsetHeight: 61 };
  watchBar(bar);
  resized?.();
  expect(said).toEqual([]);
});
