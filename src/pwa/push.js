// The daily reminder (docs/design/push.md): Settings › This device's switch. On, this browser subscribes to the push
// server (/push/, the push/ folder) with the player's address, its time zone and the time of day it was turned on (each
// person's own time, one they are awake at); once a day at that time, if that player hasn't predicted this round, the
// server wakes the service worker (src/pwa/wake.js), which sends the day's batch or reminds. On means both: the
// browser's subscription, and what the server was told (IndexedDB REMINDER), written only once it said yes; a
// subscription the server never took is not On. The server is told only what changes: the player (followPlayer), and a subscription the
// browser replaces (the service worker's pushsubscriptionchange, src/pwa/sw.js), and, where the chain cannot say it, that
// today is done (followDay). What it was told is kept in IndexedDB.
import { state } from '../ui/view.js';
import { here } from '../ui/phone.js';
import { visitPage } from '../ui/historyentries.js';
import { appGet, appPut } from '../wallets.js';
import { chainSilent, sendsToday } from '../neuron/play.js';
import { REMINDER } from './handoff.js';

const ONCE = 'push-once'; // the Game's Remind me: the time it was set for (unix seconds)

export const BLOCKED = "Notifications are blocked for this site: allow them in the browser's settings, then turn this on.";
export const NO_PUSH = "This browser can't wake Satori with a notification.";
export const IOS_FIRST = 'On iPhone and iPad, add Satori to the Home Screen first, then turn this on there.';

const setReminder = (o) => { state.reminder = { ...state.reminder, ...o }; };
const supported = () => !!(import.meta.env.PROD && navigator.serviceWorker && globalThis.PushManager && globalThis.Notification);
const registration = () => navigator.serviceWorker.ready;

async function post(path, body) {
  const r = await fetch(`/push/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`The reminder server answered ${r.status}${r.status === 400 ? `: ${(await r.json().catch(() => ({}))).error}` : ''}.`);
  return r.json();
}

/**
 * The switch's state at start, from the browser's subscription and what the server was told: no request. `read` once it
 * is known, or could not be: the last visit's offer of it waits till then (src/ui/home.js).
 */
export async function startReminder() {
  try {
    await readSwitch();
  } finally {
    setReminder({ read: true });
  }
}

async function readSwitch() {
  if (!supported()) return setReminder({ supported: false, on: false, note: state.app.addTo === 'ios' && !state.app.installed ? IOS_FIRST : here(NO_PUSH, "This app can't wake Satori with a notification.") });
  const [sub, told, once] = await Promise.all([registration().then((reg) => reg.pushManager.getSubscription()), appGet(REMINDER), appGet(ONCE)]);
  const on = !!sub && !!told;
  setReminder({ supported: true, note: '', on, minute: on ? told.minute ?? null : null, once: sub ? once : null });
}

/** The address the server is to watch on the chain (neuron/play.js sendsToday); null while that is not known. */
function watched() {
  const who = sendsToday({ play: state.base.play, staked: state.base.wallet?.staked });
  return who && (who === 'alias' ? state.contractAlias : state.wallet);
}

/**
 * Another player (Stake, Unstake, Automatic or By hand): the server told, if the reminder is on and it was told another.
 * One at a time: refreshes that overlap tell it once.
 */
let following = Promise.resolve();
export function followPlayer() {
  following = following.catch(() => {}).then(tellPlayer);
  return following;
}
async function tellPlayer() {
  const player = watched();
  if (!supported() || !player) return;
  const told = await appGet(REMINDER);
  if (!told || told.player === player) return;
  const sub = await (await registration()).pushManager.getSubscription();
  if (!sub) return;
  await post('subscribe', { subscription: sub.toJSON(), player, tz: told.tz });
  await appPut(REMINDER, { ...told, player });
}

/** The local date (YYYY-MM-DD) at `s` (unix seconds) in `tz`, as the server counts days (push/push.mjs localTime). */
const dayOf = (tz, s) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(s * 1000);

/**
 * Where the chain cannot say that today is done (neuron/play.js chainSilent), the server is told that the Satori Service
 * took predictions today, once a local day, so it pushes nothing that day; should the chain be able to say later that day
 * (a stake, By hand), the word is taken back. Read from the state as it is: a telling that failed is asked again at the
 * next send, after a reload too. In followPlayer's line, as both write what the server was told.
 */
export function followDay() {
  following = following.catch(() => {}).then(tellDay);
  return following;
}
let asked = null; // the last telling asked of the server: one that failed waits for another send
async function tellDay() {
  const silent = chainSilent({ play: state.base.play, power: state.base.alias?.power, error: state.base.error });
  if (!supported() || silent === null) return;
  const told = await appGet(REMINDER);
  if (!told) return;
  const today = dayOf(told.tz, Date.now() / 1000);
  const last = state.central?.lastSubmit;
  const at = last?.successful > 0 ? Math.floor(last.at) : null;
  const marked = told.quiet?.day === today;
  if (silent ? marked || at == null || dayOf(told.tz, at) !== today : !marked) return;
  const telling = `${silent}:${at}`;
  if (telling === asked) return;
  const sub = await (await registration()).pushManager.getSubscription();
  if (!sub) return;
  asked = telling;
  await post('done', { endpoint: sub.endpoint, at: silent ? at : null });
  await appPut(REMINDER, { ...told, quiet: silent ? { day: today, at } : null });
}

/** Permission (on a tap), and this browser's subscription: the one it has, else a new one. → { sub, had } */
async function subscription(reg) {
  if ((await Notification.requestPermission()) !== 'granted') throw new Error(BLOCKED);
  const had = await reg.pushManager.getSubscription();
  if (had) return { sub: had, had };
  const r = await fetch('/push/key');
  if (!r.ok) throw new Error(`The reminder server answered ${r.status}.`);
  const { key } = await r.json();
  return { sub: await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }), had: null };
}

/**
 * The Game's Remind me: one notification at `at` (unix seconds: when the game opens again), whether or not the daily
 * reminder is on. The browser subscribes if it hasn't; a server that refuses leaves nothing set (a new subscription
 * dropped). Kept in IndexedDB (ONCE) so the button says it is set. → at
 */
export async function remindOnce(at) {
  if (!supported()) throw new Error(state.reminder?.note || NO_PUSH);
  const { sub, had } = await subscription(await registration());
  try {
    await post('once', { subscription: sub.toJSON(), at });
  } catch (err) {
    if (!had) await sub.unsubscribe().catch(() => {});
    throw err;
  }
  await appPut(ONCE, at);
  setReminder({ once: at });
  return at;
}

/**
 * On: permission, the subscription, the server told whom to watch and this time of day. Off: the server told, the
 * subscription dropped. Whom to watch is read as the server is told, not at the press: the chain may answer while the
 * permission prompt is open. While that is not known, a guess (the wallet) never replaces the player the server has.
 */
export async function turnReminder(on) {
  if (!supported()) throw new Error(state.reminder?.note || NO_PUSH);
  const reg = await registration();
  if (on) {
    const { sub, had } = await subscription(reg);
    const now = new Date();
    const told = { player: watched() ?? (await appGet(REMINDER))?.player ?? state.wallet, tz: Intl.DateTimeFormat().resolvedOptions().timeZone, minute: now.getHours() * 60 + now.getMinutes() };
    let minute;
    try {
      ({ minute } = await post('subscribe', { subscription: sub.toJSON(), ...told })); // this time of day, each day from tomorrow
    } catch (err) {
      if (!had) await sub.unsubscribe().catch(() => {}); // the server never took it: not On
      throw err;
    }
    const quiet = (await appGet(REMINDER))?.quiet; // the server keeps it through a subscribe, so this does too
    await appPut(REMINDER, { ...told, minute, ...(quiet ? { quiet } : {}) });
    setReminder({ on, minute });
    await followPlayer().catch((err) => console.warn('[satori] reminder', err)); // it changed while being told
  } else {
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      await post('unsubscribe', { endpoint: sub.endpoint }).catch((err) => console.warn('[satori] reminder', err));
      await sub.unsubscribe();
    }
    await appPut(REMINDER, null);
    await appPut(ONCE, null); // the subscription is gone, and the server dropped it with the daily one
    setReminder({ on, minute: null, once: null });
  }
  return state.reminder;
}

/** A notification's tap with the app open: the service worker asks the page to go to its page (src/pwa/sw.js). */
export function followNotifications() {
  navigator.serviceWorker?.addEventListener('message', (e) => {
    const url = e.data?.open;
    if (typeof url === 'string' && url.startsWith('/')) visitPage(new URL(url, location.origin).hash);
  });
}
