// The site's history entries (src/ui/historyentries.js) over a history that moves as Chrome's does: a step lands later,
// on the entry it was asked for, so a write made meanwhile is lost; `popstate` comes first, then the entry's own scroll is
// put back. What a person sees: the page on screen and its URL, what is open over it, the scroll.
import { readdirSync, readFileSync } from 'node:fs';
import { reactive } from '@arrow-js/core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

let entries; // { url, state, scroll }
let at;
let steps; // the entries asked to step to, not landed yet
let frames;
let page; // on screen
let state;
let site; // the module, as a page just loaded has it

const history = {
  get state() { return entries[at].state; },
  pushState(s, _, url) {
    entries[at].scroll = scrollY;
    entries.splice(at + 1, Infinity, { state: s, url: url ?? entries[at].url, scroll: scrollY });
    at += 1;
  },
  replaceState(s, _, url) { Object.assign(entries[at], { state: s, url: url ?? entries[at].url }); },
  go(n) { steps.push((steps.at(-1) ?? at) + n); },
  back() { this.go(-1); },
};
/** main.js's popstate listener: the module first, then the page the URL names. */
function popstate() {
  site.stepLanded();
  page = entries[at].url;
}
const location = {
  get href() { return entries[at].url; },
  get hash() { return entries[at].url; },
  set hash(url) { history.pushState(null, '', url); popstate(); },
  replace(url) { history.replaceState(null, '', url); popstate(); },
};

/** The watchers run (a microtask), as between a finger's landing and its click; no step lands yet. */
const tick = () => new Promise((r) => setTimeout(r));
async function land() {
  await tick();
  while (steps.length) {
    const to = steps.shift();
    if (!entries[to]) continue; // nowhere to go: nothing happens
    entries[at].scroll = scrollY;
    at = to;
    const kept = entries[at].scroll;
    popstate();
    globalThis.scrollY = kept;
    frames.splice(0).forEach((f) => f());
    await tick();
  }
}
/** The person's own Back and Forward. */
const back = async () => { history.go(-1); await land(); };
const forward = async () => { history.go(1); await land(); };
/** A page opened as main.js's go() does it. */
const go = (url) => {
  page = url;
  if (entries[at].url !== url) site.pushPage(url);
};
const seen = () => [entries[at].url, page, state.menuOpen || state.sortOpen];
const on = (url) => [url, url, false]; // that page, nothing over it
/** A page just loaded on the current entry. */
async function load() {
  vi.resetModules();
  site = await import('./historyentries.js');
  state = reactive({ menuOpen: false, sortOpen: false, screen: 'home', step: 'choose', passFrom: 'choose' });
  page = entries[at].url;
  steps = [];
  frames = [];
  site.keepOverlayEntry(state, () => { // actions.stepBack: none while the keys are made
    if (!state.busy) state.step = site.stepBefore(state.step, state.passFrom);
  });
  await land();
}

beforeEach(async () => {
  entries = [{ state: null, url: '#home', scroll: 0 }];
  at = 0;
  vi.stubGlobal('history', history);
  vi.stubGlobal('location', location);
  vi.stubGlobal('scrollY', 0);
  vi.stubGlobal('scrollTo', (_, y) => { globalThis.scrollY = y; });
  vi.stubGlobal('requestAnimationFrame', (f) => frames.push(f));
  await load();
});
afterEach(() => { vi.unstubAllGlobals(); });

describe.each([['the Menu', 'menuOpen'], ['the sort list', 'sortOpen']])('%s', (_, flag) => {
  const open = async () => { state[flag] = true; await land(); };
  const close = async () => { state[flag] = false; await land(); }; // its button, a tap outside, Escape, a choice

  test('B2: on the first page, Back closes it and does not leave the site', async () => {
    await open();
    expect(at).toBe(1); // something for Back, and for the web view's canGoBack
    await back();
    expect(seen()).toEqual(on('#home'));
    expect(at).toBe(0);
  });

  describe('with a page before this one', () => {
    beforeEach(() => { go('#wallet'); });

    test('B1: Back closes it, the page the same and scrolled where it was', async () => {
      scrollY = 100;
      await open();
      scrollY = 500; // scrolled under it
      await back();
      expect(seen()).toEqual(on('#wallet'));
      expect(scrollY).toBe(500);
    });

    test('B3: after a Back closed it, the next Back is the page\'s', async () => {
      await open();
      await back();
      await back();
      expect(seen()).toEqual(on('#home'));
    });

    test('B3: closed another way, the page stays where it is scrolled and one Back goes to the page before', async () => {
      scrollY = 100;
      await open();
      scrollY = 500;
      await close();
      expect(seen()).toEqual(on('#wallet'));
      expect(scrollY).toBe(500);
      await back();
      expect(seen()).toEqual(on('#home'));
    });

    test('B3: closed, opened and closed again before the step back lands: one entry is taken, not two', async () => {
      await open();
      state[flag] = false;
      await tick();
      state[flag] = true;
      await tick();
      await close();
      expect(seen()).toEqual(on('#wallet'));
      await back();
      expect(seen()).toEqual(on('#home'));
    });

    test('closed and opened again before the step back lands: it stands, and Back closes it', async () => {
      await open();
      state[flag] = false;
      await tick();
      await open();
      expect(seen()).toEqual(['#wallet', '#wallet', true]);
      await back();
      expect(seen()).toEqual(on('#wallet'));
    });

    // closed and a page opened in one handler (a row of the Menu), or closed as the finger lands and the page opened
    // at its click, with the step back still on its way (a tap outside the sort list)
    test.each([['in the same handler', false], ['before the step back lands', true]])(
      'B4: a page opened from it (%s), one Back to the page it was opened on, Forward to the page', async (_w, late) => {
        scrollY = 300;
        await open();
        state[flag] = false;
        if (late) await tick();
        go('#settings');
        scrollY = 0; // go() shows a new page from its top
        await land();
        expect(seen()).toEqual(on('#settings'));
        expect(scrollY).toBe(0);
        await back();
        expect(seen()).toEqual(on('#wallet'));
        await forward(); // no entry of its left in between
        expect(seen()).toEqual(on('#settings'));
        await back();
        await back();
        expect(seen()).toEqual(on('#home'));
      });

    test('B3: closed by the row or tab of the page on screen, one Back goes to the page before', async () => {
      await open();
      state[flag] = false;
      go('#wallet');
      await land();
      await back();
      expect(seen()).toEqual(on('#home'));
    });

    test('Forward after a Back closed it: the same page, nothing opens, and Back is the page\'s', async () => {
      await open();
      await back();
      await forward();
      expect(seen()).toEqual(on('#wallet'));
      await back();
      expect(seen()).toEqual(on('#home'));
    });

    // the model page's "← Models" is the browser's Back (actions.closeModel); tapped with something open it is also the
    // tap outside that closes it
    test('a page\'s own link back, tapped while it is open: the page before, and it is closed', async () => {
      await open();
      history.back();
      await close();
      expect(seen()).toEqual(on('#home'));
      await forward();
      expect(seen()).toEqual(on('#wallet'));
    });

    test('B5: a page loaded anew on its entry: closed, and one Back goes to the page before', async () => {
      await open();
      await load();
      expect(seen()).toEqual(on('#wallet'));
      await back();
      expect(seen()).toEqual(on('#home'));
    });

    // the site's own replace (a tab that is not this wallet's to see: Home) while something is open
    test('the page\'s entry replaced while it is open: closed any way, one Back goes to the page before', async () => {
      for (const leave of [close, back]) {
        go('#admin');
        await open();
        site.replacePage('#other');
        page = '#other';
        expect(history.state).toEqual({ overlay: 1 }); // the mark is kept
        await leave();
        expect(seen()).toEqual(on('#other'));
        await back();
        expect(seen()).toEqual(on('#wallet'));
        go('#home');
        go('#wallet');
      }
    });

    test('replaced and loaded anew before the step back lands (a switch of wallet): the URL it was given stays', async () => {
      await open();
      site.replacePage('#settings/reset');
      await load();
      expect(seen()).toEqual(on('#settings/reset'));
      await back();
      expect(seen()).toEqual(on('#home'));
    });

    test('a page asked for from outside (a notification) while it is open: one Back to the page it was on', async () => {
      await open();
      site.visitPage('#game');
      await land();
      expect(seen()).toEqual(on('#game'));
      await back();
      expect(seen()).toEqual(on('#wallet'));
      await forward(); // no entry of its left in between
      expect(seen()).toEqual(on('#game'));
    });
  });
});

describe('one opened as the other closes, in one tap', () => {
  beforeEach(() => { go('#models'); });
  /** One entry over the page: the first Back closes what is open, the next is the page's. */
  async function oneEntry(standing) {
    expect(seen()).toEqual(['#models', '#models', true]);
    expect(state[standing]).toBe(true);
    expect([at, entries[at].state]).toEqual([2, { overlay: 1 }]); // #home, #models, the one over it
    await back();
    expect(seen()).toEqual(on('#models'));
    await back();
    expect(seen()).toEqual(on('#home'));
  }

  // the Menu's button with the sort list open: the list closes as the finger lands, the Menu opens at the click
  test.each([['the step back landed first', true], ['the step back still on its way', false]])(
    'the sort list closed, then the Menu opened (%s): one entry over the page, the Menu\'s', async (_, landed) => {
      state.sortOpen = true;
      await land();
      state.sortOpen = false;
      await (landed ? land() : tick());
      state.menuOpen = true;
      await land();
      await oneEntry('menuOpen');
    });

  // the sort list's button with the Menu open: both change before anything else runs
  test('the sort list opened as the Menu closes: the one entry stays, now the list\'s', async () => {
    state.menuOpen = true;
    await land();
    state.sortOpen = true;
    state.menuOpen = false;
    await land();
    await oneEntry('sortOpen');
  });
});

describe('Setup: one entry over the page for each step back to its first screen', () => {
  /** A step taken by a tap, as actions.goStep takes it. */
  const step = async (to) => {
    if (to === 'passphrase') state.passFrom = state.step;
    state.step = to;
    await land();
  };
  const at_ = () => [state.step, at];
  beforeEach(async () => { state.screen = 'setup'; await land(); });

  test('Back goes one step, as the screen\'s own does, and only the first screen\'s Back leaves', async () => {
    for (const to of ['words', 'confirm', 'passphrase']) await step(to);
    expect(at_()).toEqual(['passphrase', 3]);
    for (const [to, n] of [['confirm', 2], ['words', 1], ['choose', 0]]) {
      await back();
      expect(at_()).toEqual([to, n]); // at 0 the next Back is not the page's: the site is left, or the web view takes it
    }
  });

  test('a step back on the screen takes its entry out', async () => {
    await step('words');
    await step('passphrase'); // Later
    state.step = 'words'; // its Back
    await land();
    expect(at_()).toEqual(['words', 1]);
    state.step = 'choose';
    await land();
    expect(at_()).toEqual(['choose', 0]);
  });

  test('Setup done: no entry of a step is left', async () => {
    await step('restore');
    await step('passphrase');
    state.screen = 'home';
    await land();
    expect(at).toBe(0);
  });

  test('Forward after a Back does not take the step again, and the next Back is the step\'s', async () => {
    await step('words');
    await step('passphrase');
    await back();
    await forward();
    expect(at_()).toEqual(['words', 1]);
    await back();
    expect(at_()).toEqual(['choose', 0]);
  });

  test('while the keys are made, Back stays where it is', async () => {
    await step('words');
    await step('passphrase');
    state.busy = 'setup';
    await back();
    expect(at_()).toEqual(['passphrase', 2]);
  });
});

test('a page asked for from outside with nothing open: as a link', async () => {
  site.visitPage('#wallet');
  expect(seen()).toEqual(on('#wallet'));
  await back();
  expect(seen()).toEqual(on('#home'));
});

test('no other file of the site writes the history: every page entry is written here, so none strips a mark', () => {
  const src = new URL('../', import.meta.url);
  const writes = /history\s*\.\s*(pushState|replaceState)\b|location\s*\.\s*((hash|href)\s*=(?!=)|replace\(|assign\()/;
  const files = readdirSync(src, { recursive: true }).filter((f) => f.endsWith('.js') && !f.endsWith('.test.js'));
  expect(files).toContain('ui/historyentries.js');
  expect(files.filter((f) => writes.test(readFileSync(new URL(f, src), 'utf8')))).toEqual(['ui/historyentries.js']);
});
