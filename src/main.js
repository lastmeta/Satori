// App wiring: one tab → open the database → Setup, or Home with the neuron
// running on the alias key from page load: register with central, then
// poll on Satori Lite's schedule (docs/design/central.md), and follow the
// subscribed Nostr streams, publishing `<stream>_pred` (docs/design/nostr.md),
// and the alias's daily batch on Base (docs/design/base.md).
// Unlock/Lock open and wipe the wallet; the neuron never needs it (Base's
// Stake, claims and sends do). The keys are one record of this app's own
// (meta `keys`, docs/design/keys.md); Base is the only chain shown.
// window.satori is the same surface for agents (public/llms.txt). The
// installed app (service worker, Install, persistent storage) is src/pwa/.
import { version } from '../package.json';
import { watch } from '@arrow-js/core';
import { state, render, TABS } from './ui/view.js';
import { pushPage, replacePage, stepLanded } from './ui/historyentries.js';
import { atLoad } from './ui/state.js';
import { openOpfsDb, hasDatabase, setAsideOpfsDb, readStoredKeys } from './db/opfs.js';
import { checkWalletPassphrase, removalKind, connectedBackup, evmAddress, connectedRecord, restoredRecord, linkMessage, sealBackup, withAliasFor, withSubWallet, JOBS, NO_SUB_WALLETS } from './keys/index.js';
import { subWallets, MORE } from './keys/hd.js';
import { evrmoreSay, keysOf, evrmoreHeld } from './neuron/evrmore.js';
import { requestAddress, derivedKeys, signText } from './keys/connect.js';
import { openRelay, RELAYS } from './keys/relay.js';
import { DEFAULTS as CHAIN } from './chain/config.js';
import { same } from './chain/index.js';
import { directionToDisplay, orientationFor } from './chain/streamOrientation.js';
import { createAutoLock } from './keys/autolock.js';
import { createCentral } from './central/index.js';
import { cycle, registerSession, createPoller, centralStatus as statusOf, claimTab, firstPollAt, SERVICE_PAUSED } from './neuron/index.js';
import { catchUpAll } from './neuron/schedule.js';
import { modelsOf, modelDetail, DESTS } from './neuron/models.js';
import { createTrainer } from './neuron/train.js';
import { createRetrain } from './neuron/retrain.js';
import { box as modelBox, modelHref } from './ui/models.js';
import { backfillHistory } from './neuron/history.js';
import { createNostr, networkStreams, contractCalls } from './neuron/nostr.js';
import { createDirect } from './neuron/direct.js';
import { callResult, dayOf, dayRange, networkMark } from './neuron/day.js';
import { createBase, checkSend } from './neuron/base.js';
import { dataOf, modelsFile, putData, putModels } from './neuron/transfer.js';
import { referrerOf } from './neuron/referral.js';
import { played } from './ui/gameflow.js';
import { formatEther, getAddress, isAddress, zeroAddress } from 'viem';
import { ROLE_IDS, roleOf, doneText } from './neuron/roles.js';
import { payeeName } from './neuron/devfee.js';
import { createReward } from './neuron/reward.js';
import { createPool } from './neuron/pool.js';
import { createActivity } from './neuron/activity.js';
import { healthOf, toneOf, CHIP_OF } from './neuron/health.js';
import { createWork, workText, leading, HERO } from './neuron/work.js';
import { createHold } from './ui/hold.js';
import { subscribe } from './traffic.js';
import { createGlow } from './ui/glow.js';
import { applyTheme } from './ui/theme.js';
import { readPref, writePref, GAME_KEY, snapshotOf, readSnapshot, writeSnapshot, dropSnapshot, readDismissed, readFavorites, writeFavorites } from './ui/prefs.js';
import { readWallets, writeWallets, setAsideWalletFile, activeOf, pathOf, withAdded, withAddress, withActive, withName, withOrder, withoutWallet, walletsView, appGet, appPut, ALREADY_CONNECTED } from './wallets.js';
import { deviceKey } from './keys/atrest.js';
import { createSession } from './session.js';
import { createKeyring } from './keyring.js';
import { createAgent } from './agent.js';
import { createActions } from './actions.js';
import { HANDOFF, SW_BATCH } from './pwa/handoff.js';
import { isHttps } from './util.js';
import { defaultsFrom, DEV_DEFAULTS, BUILD_DEFAULTS, versionOf } from './config.js';
import { shortHash, fmtNum } from './ui/format.js';
import { RESET_ROUTE } from './ui/settings.js';
import { IMPORT_ROUTE } from './ui/evrmore.js';
import { runsDaily } from './ui/phone.js';
import { createDaily } from './neuron/daily.js';
import { createClosedWallets, sendOwn, walletRunner } from './neuron/dailywallet.js';
import { startPwa, registerWorker, keepStorage } from './pwa/index.js';
import { startReminder, followPlayer, followDay, followNotifications } from './pwa/push.js';

// Settings' defaults: the dev server's (the dev central, the test relay, the local fork, so a dev
// checkout writes nothing to production) or a build's, each replaceable by a VITE_* variable.
const DEFAULTS = defaultsFrom(import.meta.env, import.meta.env.DEV ? DEV_DEFAULTS : BUILD_DEFAULTS);
/* global __NEURON_VERSION__ */
/** browser-<package version>+<git short sha>, stamped by vite.config.js: register's neuron-version, Settings, status().version. */
const VERSION = typeof __NEURON_VERSION__ === 'string' ? __NEURON_VERSION__ : versionOf(version);
state.version = VERSION;
const DEFAULT_CENTRAL = DEFAULTS.central;

let db;
let wallets = null; // this app's wallets as stored (src/wallets.js; null: one, in the first file)
let dbPath = pathOf(activeOf(null)); // the active wallet's database
let releaseTab = () => {}; // lets the one-tab lock go (claimTab)
let dbOpening = null; // the database's open, begun at boot: a first visit's Setup runs meanwhile, and its keys wait for it
let nostr = null; // the Nostr flow
let foundWallets = []; // Setup's Connect: the wallets in this browser, with their providers
let pending = null; // setup only: { wallet, alias?, nostr? } secrets
let central = null;
let registration = null; // this page load's register result
let poller = null;
let base = null; // the Base flow
const invitedBy = referrerOf(location.search); // an invite link's ?ref= (docs/design/base.md#referral-invite-links), read once at load
state.invitedBy = invitedBy; // Set up's card says who invited
let imported = false; // Setup brought this wallet in on this page load (Import, Docker files, a backup): not Create, not Connect
let pool = null; // the pool this wallet stakes with (src/neuron/pool.js): read when Settings opens
let reward = null; // the reward address, as the Satori Service keeps it (src/neuron/reward.js): read when Settings opens
let activity = null; // the activity log Home's health reads (docs/design/health.md)
let trainer = null; // the training pass (src/neuron/train.js): every model's current fit, from stored history
let retrain = null; // Retrain (src/neuron/retrain.js): a model trained on until it beats no change, as the user asked
let afterUnlock = null; // the action an inline Unlock prompt was opened for
const nowS = () => Date.now() / 1000;
/** What the neuron is doing now (src/neuron/work.js): Home's hero and action lines, and health().work. */
const work = createWork({ onChange: () => { state.work = work.all(); } });
/** This browser's key for the alias and the Nostr key at rest (docs/design/keys.md#at-rest), or null: checked once a page. */
let restKeyOf;
const restKey = () => (restKeyOf ??= deviceKey({ get: appGet, put: appPut }));
/** The keys (src/session.js): the record and everything read from it, kept nowhere else. */
const session = createSession({ db: { get: (k) => db.get(k), set: (k, v) => db.set(k, v), checkpoint: () => db.checkpoint() }, restKey });
/** The wallet's signer while it is open (src/keyring.js): held nowhere else. */
const keyring = createKeyring({ session, projectId: DEFAULTS.walletConnect });

// ── the daily run (src/neuron/daily.js): the phone app's, on only where it says it runs the job (runsDaily) ──
/** The list's wallets not open in this page, each opened for its run alone (src/neuron/dailywallet.js). */
const closedWallets = createClosedWallets({ has: hasDatabase, open: openOpfsDb, restKey, version: VERSION, defaults: DEFAULTS,
  ws: import.meta.env.DEV });
const daily = createDaily({
  onChange: readDaily,
  store: { get: appGet, put: appPut },
  // no list yet: the one wallet, its address unknown until its keys are read
  wallets: async () => (await readWallets())?.wallets ?? [{ ...activeOf(null), address: state.wallet || undefined }],
  runWallet: walletRunner({ closed: closedWallets, page: () => ({ path: dbPath, screen: state.screen, db, poller, pollNow, base }) }),
});
/** The daily run as it is now, for Settings' row (src/ui/settings.js). */
function readDaily() {
  if (runsDaily()) daily.status().then((s) => { state.daily = s; }).catch((err) => console.warn('[satori] daily run: reading it', err));
}
/** The daily run, if it is due. */
function runDue() {
  if (runsDaily()) daily.run().catch((err) => console.error('[satori] daily run', err));
}
/** A prediction was sent: the first one saves the time of day the run keeps. */
function predicted() {
  if (runsDaily()) daily.predicted().catch((err) => console.warn('[satori] daily run: saving its time', err));
}

// the door (window.satori, agent.js): the phone app's job calls it on a page it has just loaded, and may close it at the answer
const PHONE_ONLY = 'Only the Satori phone app predicts by itself once a day';
let pageUp; // boot()'s end: the screen that stands
let begun; // the neuron's first register, then its poll schedule
let heldElsewhere; // boot() found another page holding the neuron
const inAnotherPage = new Promise((r) => { heldElsewhere = r; });
/** Why this page can't answer for the daily run, or null once its neuron is up; another page is never waited for. */
async function notUp() {
  await Promise.race([pageUp, inAnotherPage]);
  if (state.screen === 'elsewhere') return 'Satori is open in another page';
  await pageUp;
  await begun;
  return null;
}
async function runDaily() {
  const why = runsDaily() ? await notUp() : PHONE_ONLY;
  if (why) return { ran: false, why };
  const r = await daily.run();
  await Promise.all(sends); // the open wallet's, whether this call made the run or the page's own start did
  return r;
}
async function setDaily(on) {
  const why = runsDaily() ? await notUp() : PHONE_ONLY;
  if (why) throw new Error(why);
  await daily.setOn(on);
  return daily.status();
}

/** status().central: central's state, and the reward address as last read ({ address, at, error, reading }). */
const centralStatus = async () => ({ ...(await statusOf({ db, central, registration, poller })), reward: reward?.status ?? null });

async function refresh() {
  state.central = await centralStatus();
  state.streams = await db.streams();
  state.sparks = await db.sparks();
  if (state.streamOpen) state.streamPreds = await db.predictions(state.streamOpen, 10);
}

/**
 * `fn` one run at a time: calls during a run ask for one more run after it,
 * however many there were. Never rejects (an error is logged).
 */
function coalesce(name, fn) {
  let running = null;
  let stale = false;
  return () => {
    stale = true;
    running ??= (async () => {
      while (stale) {
        stale = false;
        await fn();
      }
    })().catch((err) => console.error(`[satori] ${name}`, err)).finally(() => { running = null; });
    return running;
  };
}

/** The Nostr and Base cards: their status, read again on each change. */
const refreshNostr = coalesce('nostr status', async () => { state.nostr = await nostr.status(); });
/**
 * The track record (docs/design/track-record.md): records() and the open stream's record(), read again when a watched
 * stream gets an observation, only while Streams shows, at most about once a second.
 */
const recordOf = (key) => nostr.record(key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1));
const refreshRecords = coalesce('records', async () => {
  if (state.tab !== 'streams' || state.screen !== 'home' || !nostr) return;
  state.records = await nostr.records();
  if (state.recordOpen) state.recordDetail = await recordOf(state.recordOpen);
  await new Promise((r) => setTimeout(r, 1000));
});
/** Where the chain cannot say today is done, the reminder's server hears it here: after a send, and as Base is read. */
const tellReminderDay = () => void followDay().catch((err) => console.warn('[satori] reminder', err));
const refreshBase = coalesce('base status', async () => {
  state.base = await base.status();
  void refreshDevFee();
  void refreshAdmin();
  void refreshRoles();
  void refreshSafe();
  // staked or unstaked, by hand or not: the reminder server's player follows (only when it changed)
  if (state.reminder.on) followPlayer().catch((err) => console.warn('[satori] reminder', err));
  tellReminderDay();
});

/**
 * A special key's tab read (Dev Fee, Admin, the keys, Safe): with the Base card at most every 15 min, at once when the
 * tab opens and after each of its actions (refresh(true)); one that fails keeps the last answer (the tab is never
 * hidden by a read that did not come) and says why at state[slot].error. → { read, refresh }
 */
function tabRead(name, slot, read) {
  let at = 0;
  const run = coalesce(name, async () => {
    try {
      await read(); // in place: an action's outcome and the tally stay
      state[slot].error = '';
      at = nowS();
    } catch (err) {
      state[slot].error = err?.shortMessage ?? err?.message ?? String(err);
    }
  });
  return { read: run, refresh: (now = false) => (now || nowS() - at > 900 ? run() : undefined) };
}
/** The Dev Fee tab (docs/design/devfee.md): the splitters and the wallet in them. */
const { read: readDevFee, refresh: refreshDevFee } = tabRead('dev fee', 'devFee', async () => {
  const tree = await base.devFee();
  Object.assign(state.devFee, { tree, shown: tree.shown });
});
/** The Admin tab (docs/design/admin.md): whether the wallet is the admin, then (only then) its levers. */
const { read: readAdmin, refresh: refreshAdmin } = tabRead('admin', 'admin', async () => {
  const { admin, isAdmin } = await base.adminRole();
  const levers = isAdmin ? await base.adminState() : null;
  Object.assign(state.admin, { address: admin, shown: isAdmin, levers });
});
/** The other special keys' tabs (docs/design/roles.md): which the wallet holds, and their pages. */
const { read: readRoles, refresh: refreshRoles } = tabRead('special keys', 'roles', async () => {
  state.roles.of = await base.roles();
});
/** The Safe tab (docs/design/safe.md): the Safes the wallet owns, their keys and waiting transactions. */
const { read: readSafe, refresh: refreshSafe } = tabRead('safe', 'safe', async () => {
  state.safe.safes = (await base.safes()).safes;
});
const NOT_SAFE = "The Safe tab is only for an owner of the Safe that holds the token's keys (docs/design/safe.md).";
const theSafe = () => {
  const x = state.safe.safes?.[0];
  if (!x) throw new Error(NOT_SAFE);
  return x.address;
};
/** A Safe action (propose and sign need Unlock; execute, gas too), one at a time; then the Safe is read again. */
function safeAction(name, fn) {
  return exclusive(name, fn, 'safeBusy').finally(() => {
    autoLock.touch();
    void refreshSafe(true);
    void refreshRoles(true);
    void refreshBase();
  });
}
const notHeld = (id) => {
  const r = roleOf(id);
  return `The ${r.label} tab is only for the wallet that holds the ${r.name.toLowerCase()} key (docs/design/roles.md).`;
};
/** A special key's action (needs Unlock), one at a time; then the keys are read again. → [{ hash, label }] */
function roleAction(role, action, typed) {
  const values = state.roles.of?.[role]?.values;
  return exclusive(`${role}:${action}`, async () => {
    const txs = await base.roleAct(role, action, typed);
    return { txs, said: doneText(role, action, typed, values) };
  }, 'rolesBusy').finally(() => {
    autoLock.touch();
    void refreshRoles(true);
    void refreshAdmin(true);
    void refreshBase();
  });
}


// ── the Models tab (docs/design/models.md) ──
/** Every model (models()), from the given statuses, each with the backtest kept with it (the training pass's for Base's older ones). */
async function listModels({ streams, nostrStatus, baseStatus }) {
  return modelsOf({ streams, subscriptions: nostrStatus.subscriptions, lastBatch: baseStatus.lastBatch, baseFits: trainer?.baseFits });
}
/**
 * The Models list, read again when central's streams, the Nostr status or the Base status change; the open model
 * with it (a poll, a `_pred` published or a Base batch may have changed it). Then the training pass, when a model lacks a
 * current fit (src/neuron/train.js: not awaited, it runs one at a time and refreshes this when it is done).
 */
const refreshModels = coalesce('models', async () => {
  modelBox.list = await listModels({ streams: state.streams, nostrStatus: state.nostr, baseStatus: state.base });
  state.modelsRev++;
  if (state.modelOpen) await loadModel(state.modelOpen);
  trainer?.run();
});
/** One model's drill-in (model(id)), from the given statuses: recomputed from its stored spec and history. */
const detailOf = (id, { streams, nostrStatus, baseStatus }) => modelDetail({ db, id, streams, subscriptions: nostrStatus.subscriptions,
  lastBatch: baseStatus.lastBatch, baseHistory: (streamId) => base.history(streamId) });
/** A central model's uuid from an id as models() gives it ('central:<uuid>'), its bare uuid or its name; else null. */
function centralUuid(id) {
  const s = String(id ?? '');
  if (/^(nostr|base):/.test(s)) return null;
  const key = s.replace(/^central:/, '');
  return state.streams.find((r) => r.uuid === key || r.name === key)?.uuid ?? null;
}
/** model(id).retrain: whether Retrain is offered, and the runner's status ({ running, waiting, after, tried, best, result }). */
const retrainOf = (d) => {
  const uuid = d.source === 'central' ? d.id.slice('central:'.length) : null;
  const s = uuid && retrain ? retrain.status(uuid) : { running: false, waiting: null, after: null, tried: 0, best: null, result: null };
  return { available: d.retrain.available, why: d.retrain.why, ...s, result: s.result ?? d.retrain.last };
};
let modelAsked = 0; // the latest drill-in asked for wins
/** The open model, (re)computed; its error is shown in place. */
async function loadModel(id) {
  const n = ++modelAsked;
  try {
    const d = await detailOf(id, { streams: state.streams, nostrStatus: state.nostr, baseStatus: state.base });
    if (n !== modelAsked || state.modelOpen !== id) return;
    if (d) console.info(`[satori] model ${d.id} in ${d.ms} ms`);
    modelBox.detail = d;
    state.modelError = d ? '' : `No such model: ${id}. It may not have predicted yet.`;
  } catch (err) {
    if (n !== modelAsked) return;
    modelBox.detail = null;
    state.modelError = `This model could not be opened: ${err?.message ?? err}`;
  }
  state.modelRev++;
}
let listScroll = 0; // the list's scroll, kept while a model is open
let fromList = false; // the open model was opened from the list: its back link is the browser's back

// ── core: used by the UI and by window.satori ───────────────────────────────

/** The stored (or default) central; a new client means a new register result. */
async function connect() {
  const url = (await db.get('central_url')) || DEFAULT_CENTRAL;
  central = createCentral({ url, alias: session.serviceAlias, version: VERSION });
  registration = null;
  return central;
}

/** Register, as Lite does on every start (neuron/index.js registerSession); the result is shown, never thrown. */
async function registerWith(c) {
  const r = await registerSession(c, session);
  if (c !== central) return; // the URL changed meanwhile
  registration = r;
  console[r.ok && !r.walletMismatch ? 'info' : 'warn']('[satori] central register', c.url, r);
  await refresh();
}

/**
 * Central's history for the streams that need it (src/neuron/history.js): at
 * load and in each poll, one run at a time (a call during a run gets one more
 * run after it). Never throws. The screen is read again by the caller (the
 * cycle does at its end), not here: the poll waits for this.
 */
const backfill = coalesce('history', () => work.run('central', async (step) => {
  const t0 = nowS();
  const r = await backfillHistory({ db, central, onProgress: (done, total) => step('history', done, total) });
  if (r?.streams) console.info('[satori] central history', r);
  if (r?.at >= t0) await activity.history(r); // this run's, not the last one's kept result
}));

/** A poll (createPoller's run): its steps are central's work on Home, which ends once the next poll is armed. */
async function runCycle(report) {
  if (await db.get(SERVICE_PAUSED)) return { paused: true };
  // the last register failed: again before each poll until it succeeds (Lite registers on every start, and restarts daily)
  if (!registration?.ok) {
    report('register');
    await registerWith(central);
  }
  // never throws: errors are in r and in the status; seed: the alias draws each target's spec
  const r = await cycle({ db, central, seed: session.alias.pubkey, backfill, report });
  console[r.poll.error || r.submit?.error ? 'warn' : 'info']('[satori] central cycle', r);
  if (r.submit?.successful > 0) predicted();
  await refresh();
  tellReminderDay();
  await activity.central(r, state.central.pending); // Home still shows the last step, then the answer (src/ui/hold.js)
  if (r.poll?.predicted > 0) publishNetwork(r.poll.at);
  return r;
}

/** The open wallet's streams under way to the relays: runDaily() answers once they are out. */
const sends = new Set();
/** Our own streams to the relays, never failing what made them; in the phone app, once a relay is open (sendOwn). */
function publishMine(list) {
  const sent = Promise.resolve(list).then((l) => (runsDaily() ? sendOwn(nostr, l) : nostr?.publishOwn(l)))
    .catch((err) => console.warn('[satori] publishing to the relays', err))
    .finally(() => sends.delete(sent));
  sends.add(sent);
}

/** Every stream this app produces goes to the relays (CLAUDE.md): a poll's Satori Service predictions. */
function publishNetwork(since) {
  publishMine(db.streams().then((rows) => networkStreams(rows, since)));
}

/** The Satori contract's predictions to the relays too, whether the app's batch or the game played by hand. */
function publishContract(games, at) {
  publishMine(contractCalls(games, at));
}

async function startNeuron() {
  const { alias, walletPublic } = session;
  state.alias = alias.evmAddress;
  // what each job's alias is: the app's own unless another was imported for it (docs/design/wallets.md#an-alias-for-each-job)
  state.serviceAlias = session.serviceAlias.evmAddress;
  state.contractAlias = session.contractAlias.evmAddress;
  state.wallet = walletPublic.evmAddress;
  state.keysFrom = session.from; // docs/design/wallets.md#derived-keys: derived keys need no backup of their own
  if (walletPublic.connected) await findConnected();
  if (wallets && activeOf(wallets).address !== state.wallet) await keepWallets(withAddress(wallets, state.wallet)).catch(() => {});
  state.wallets = walletsView(wallets, state.wallet);
  showSubWallets();
  state.centralDefault = DEFAULT_CENTRAL;
  state.backupAt = (await db.get('backup_at')) ?? null;
  state.backupSkipped = !!(await db.get('backup_skipped_at'));
  activity = createActivity({ db, onChange: () => { state.activityRev++; } });
  await activity.start(); // this session, and whether a poll came due while Satori was closed
  // the training pass: what the screen shows is what it trains (it waits for central's work); the list read again after it
  trainer = createTrainer({ db, work, baseHistory: (streamId) => base.history(streamId),
    read: async () => ({ streams: state.streams, subscriptions: state.nostr.subscriptions, lastBatch: state.base.lastBatch }),
    after: async (r) => {
      console.info('[satori] training pass', r);
      if (r.central) await refresh();
      if (r.nostr) await refreshNostr();
      await refreshModels();
    } });
  // Retrain (docs/design/models.md#retrain): one at a time, waiting for central's work; the list read again after each
  retrain = createRetrain({ db, work, seed: () => alias.pubkey, nameOf: (u) => state.streams.find((r) => r.uuid === u)?.name ?? u,
    onChange: () => {
      modelBox.retrains = retrain.all();
      state.retrainRev++;
    },
    after: async (uuid, result) => {
      console.info('[satori] retrain', uuid, result);
      await refresh();
      await refreshModels();
    } });
  state.now = nowS();
  const c = await connect();
  reward = createReward({ central: () => central, work, alias: alias.evmAddress, wallet: walletPublic.evmAddress,
    onChange: (st) => { state.reward = st; } });
  pool = createPool({ central: () => central, wallet: walletPublic.evmAddress, alias: session.serviceAlias.evmAddress,
    onChange: (st) => { state.pool = st; } });
  poller = createPoller(runCycle, { db, work, onChange: ({ next, running }) => {
    state.now = nowS(); // Home's "next try in 2 min" from now, not from the last 30 s tick (it read 3 min)
    state.central = { ...state.central, nextPoll: next, polling: running };
  } });
  await refresh();
  nostr = createNostr({ db, key: session.nostr, direct: createDirect({ key: session.nostr, central: () => central, onChange: () => refreshNostr() }), aliasPubkey: alias.pubkey, central: () => central, ws: import.meta.env.DEV, // csp.js: only the dev page allows ws:
    defaults: { relays: DEFAULTS.relays, centralWrite: DEFAULTS.centralWrite, wss: DEFAULTS.wss }, // wss: relays' stand-ins (config.js)
    onChange: refreshNostr, onPublished: () => activity.published(), onError: (err) => activity.error('nostr', err),
    onRecords: refreshRecords, work,
    // paid streams (docs/design/market.md): the alias signs and settles, the wallet is paid and funds a Buy, on Base's chain
    alias, walletAddress: walletPublic.evmAddress, wallet: () => keyring.wallet, chain: () => base.channels() });
  await refreshNostr();
  base = createBase({ db, alias: session.contractAlias, walletAddress: walletPublic.evmAddress, wallet: () => keyring.wallet, central: () => central, defaultRpc: DEFAULTS.rpc,
    onChange: refreshBase, onCheck: (r) => {
    activity.base(r);
    if (!r.sent) return;
    publishContract(r.sent.games, r.sent.at);
    predicted();
  }, onConfigDiffers: (keys, url) => activity.configDiffers(keys, url), work,
    sw: { get: appGet, put: appPut, handoff: leaveHandoff } });
  if (invitedBy) await base.holdReferrer(invitedBy); // the invite link's ?ref=, kept until Stake registers it
  state.base = { ...state.base, play: await base.play() }; // at once (the database): the Game tab never shows the wrong switch
  await refreshBase();
  // when a poll is due (a new neuron, or one reopened late) it runs at once, after register: signing in is its first
  // step on Home, set before Home shows
  const signIn = firstPollAt(await db.get('next_poll_at'), nowS()) <= nowS() ? work.start('central') : null;
  signIn?.step('register');
  Object.assign(state, { screen: 'home', cached: null }); // live: the last visit's Home gives way
  fillSettings();
  keepStorage(); // after setup and on each load until the browser keeps it: the keys live in this storage
  // register, as Lite does, then the schedule: a new neuron or a due poll polls at once, a time still ahead is kept
  begun = registerWith(c).catch((err) => console.error('[satori] register', err))
    .then(() => poller.start()).catch((err) => console.error('[satori] poll schedule', err))
    .finally(() => {
      signIn?.end();
      runDue(); // after the schedule's own start: the open wallet's part waits for that poll, and counts what it sends
    });
  backfill().then(refresh).catch((err) => console.error('[satori] history', err)); // streams still needing history get it now, not at the first poll
  nostr.start().catch((err) => console.error('[satori] nostr start', err));
  base.start();
  checkEvrmore().catch((err) => console.warn('[satori] SATORI held on Evrmore', err));
  startReminder().catch((err) => console.warn('[satori] reminder', err));
  wakeUps();
  if (state.modelOpen) loadModel(state.modelOpen); // a link to a model (#models/<id>), now that every flow is up
  retrain.resume().catch((err) => console.error('[satori] retrain resume', err)); // pending work: a retrain asked before continues
}

/**
 * The heartbeat, and every wake (docs/plans/runtime.md#catch-up-pass): the session's heartbeat first (a late one means
 * the page did not run: a new session, *Was asleep*), then the catch-up pass. Browser timers don't count the time a
 * device sleeps, so every job whose time has passed and isn't running runs now: the poll, the Base batch check, the
 * relays' reconnects and hourly pass, and the training pass. Each job's own single flight keeps it from running twice.
 */
async function tick(why) {
  state.now = nowS();
  autoLock.check(); // a device that slept past the wallet's deadline locks it now
  await activity.beat();
  catchUpAll({ poll: poller.catchUp, base: base.catchUp, relays: nostr.catchUp, train: () => void trainer.run() }, why);
  runDue();
}
function wakeUps() {
  setInterval(() => void tick('tick'), 30_000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void tick('visible'); });
  document.addEventListener('resume', () => void tick('resume')); // a frozen tab, thawed (Page Lifecycle)
  addEventListener('pageshow', (e) => { if (e.persisted) void tick('pageshow'); }); // back from the back-forward cache
  addEventListener('online', () => {
    poller.online()?.catch((err) => console.error('[satori] poll', err)); // after a failed cycle, the poll now: no 2 min wait
    void tick('online');
  });
}

/** A cycle now (the UI's Poll now, agents' poll()); one at a time. */
const pollNow = () => poller.poll();

/** The models alone, for an agent to keep between visits (src/neuron/transfer.js). */
const exportModels = () => modelsFile(db, central.url);
const importModels = async (file) => {
  const n = await putModels(db, file, central.url);
  await refreshModels();
  return n;
};

/** Pause predictions to the Satori Service, or resume them with a poll at once (docs/design/central.md#pausing). */
async function setServicePaused(on) {
  const paused = !!on;
  state.central = { ...state.central, paused }; // at once; stored meanwhile
  await db.set(SERVICE_PAUSED, paused);
  if (!paused) void pollNow().catch((err) => console.error('[satori] poll', err));
}

/**
 * Save the central URL ('' = the default) and register there at once. Another
 * central has other stream uuids, so its pending predictions and stream list
 * are dropped (after a poll still running with the old one); the list refills
 * with the next poll. Its relays and its Base config follow.
 */
async function setCentral(raw) {
  const url = String(raw ?? '').trim().replace(/\/+$/, '');
  if (url && !isHttps(url)) throw new Error('The Satori Service address must be an https:// address.');
  const moved = (url || DEFAULT_CENTRAL) !== central.url;
  if (moved) {
    await poller.idle(); // its rows are the old central's
    await db.resetCentral();
    reward.reset(); // that one's reward address is not known yet, and the last one's words go with it
    pool.reset();
    Object.assign(state, { rewardDone: '', rewardError: '', poolDone: '', poolError: '', workerPoolError: '', workerPoolAsk: false });
  }
  await db.set('central_url', url);
  if (moved) await activity.setting('central', url, url ? undefined : DEFAULT_CENTRAL); // Home notes it for 24 h
  await db.checkpoint();
  const c = await connect();
  await refresh();
  await registerWith(c);
  await nostr.reconcile(); // this central's relays
  await base.refresh(); // this central's Base config
  readReward();
}

/** The reward address read now; the last save's words go, as they may no longer hold (it may have changed elsewhere). */
function readRewardNow() {
  state.rewardDone = '';
  return reward.read();
}

/** The reward address and the pool, read once the Satori Service page shows: once per page load and central, again after a failed read. */
function readReward() {
  if (state.tab === 'service' && reward && !reward.known && !reward.status.reading) void readRewardNow();
  if (state.tab === 'service' && pool && !pool.known && !pool.status.reading) void readPoolNow();
}

/** The pool this wallet stakes with and the open ones, read now (docs/design/central.md#the-pool). */
function readPoolNow() {
  state.poolDone = '';
  return pool.read();
}

/**
 * Stake with a pool (its 0x address) or unstake (null or ''), from Settings or an agent (docs/design/central.md#the-pool):
 * signed in by the alias, no wallet, no gas; one at a time. → its status
 */
const setPool = (address) => exclusive(address == null || !String(address).trim() ? 'unstake' : 'stake', async () => {
  state.poolDone = '';
  const unstake = address == null || !String(address).trim();
  const st = unstake ? await pool.unstake() : await pool.stake(address);
  if (st.error) throw new Error(st.error);
  state.poolDone = unstake ? 'Unstaked: this wallet no longer stakes with a pool.'
    : `Staked with ${st.name ? `${st.name} (${st.address})` : st.address}.`;
  return st;
}, 'poolBusy');

/** Leave the pool that lists this app as its worker (a pool does that without asking), from Service › Worker or an agent. → its status */
const leaveWorkerPool = () => exclusive('leave', async () => {
  const st = await pool.leave();
  state.workerPoolAsk = false;
  await readRewardNow(); // the Satori Service clears a reward address that paid the pool left
  if (st.error) throw new Error(st.error);
  return st;
}, 'poolBusy');

/**
 * Set the reward address (a 0x address) or clear it (null or ''), from Settings or an agent (docs/design/central.md#the-reward-address):
 * signed in by the alias, no wallet; one at a time. A change is logged, so Home notes it for 24 h. → its status
 */
const setReward = (address) => exclusive(address == null || !String(address).trim() ? 'clear' : 'save', async () => {
  state.rewardDone = '';
  const r = await reward.set(address);
  if (r.changed) await activity.setting('reward', r.address ?? '');
  state.rewardDone = !r.address ? 'Cleared: rewards go to your wallet.'
    : `Saved: the Satori Service sends this app's rewards to ${r.address}${r.whose === 'wallet' ? ', your wallet' : ''}.`;
  return reward.status;
}, 'rewardBusy');

/**
 * The Base RPC and the max fee (Settings, agents): base.setSettings, and a changed RPC is logged, so Home notes it for
 * 24 h (the security review, 2026-10-19). → base's status
 */
async function setBaseSettings(o) {
  const before = (await db.get('base_rpc_url')) || '';
  const s = await base.setSettings(o);
  if (o.rpc !== undefined && s.rpcSetting !== before) await activity.setting('rpc', s.rpcSetting, s.rpcSetting ? undefined : s.rpc[0]);
  return s;
}

/**
 * The daily push's handoff (docs/design/push.md, src/pwa/wake.js): what the service worker needs to send the day's batch
 * with the app closed. The alias sealed with this browser's key, as in the keys record; in hex where it keeps none.
 */
async function leaveHandoff(info) {
  await appPut(HANDOFF, { ...info, ...await session.handoffAlias(), at: Date.now() });
}

/** The keys record, stored in one commit (session.save: every key it replaces kept); critical work. */
const storeKeys = (next) => work.run('keys', async (step) => {
  step('save');
  await session.save(next);
  state.retiredKeys = session.retired;
});

/**
 * The keys, then the neuron; backedUp: the wallet's words were confirmed, given or brought; backupSkipped: Create's words
 * were left for Later or their check skipped, so Home asks for the backup (docs/design/health.md). On a first visit the database may still be
 * loading: Setup says "Finishing setup… downloading the engine, 3.2 of 7.6 MB".
 */
async function saveKeys(r, { backedUp = false, backupSkipped = false, data = null, imported: brought = false } = {}) {
  const listed = await listedWith(r.wallet.address ?? evmAddress(r.wallet.pubkey)); // throws: already in this app
  state.setupWaiting = true; // until Home: the engine's step, then "saving your keys…"
  try {
    db ??= await dbOpening;
    await storeKeys(r);
    if (listed) await keepWallets(listed);
    if (backedUp) await markBackup();
    if (backupSkipped) await db.set('backup_skipped_at', nowS());
    if (data) await restoreData(data, r);
    imported = brought;
    if (brought) await db.set('imported_at', nowS());
    await startNeuron();
  } finally {
    state.setupWaiting = false;
  }
}

/** A whole backup's models, settings and subscriptions, before the neuron starts. The keys are in: a bad file doesn't stop them. */
async function restoreData(data, r) {
  try {
    if (!await putData(db, data, { chain: CHAIN.chainId, defaultService: DEFAULT_CENTRAL })) return console.warn('[satori] a backup from another chain: only its keys were restored');
    writeFavorites(r.wallet.address ?? evmAddress(r.wallet.pubkey), data.favorites ?? []);
  } catch (err) {
    console.warn('[satori] restoring the backup\'s data', err);
  }
}

/** A connected wallet's app found again in this browser (src/keyring.js), or not: the app still predicts. */
async function findConnected() {
  state.connected = await keyring.findConnected();
}

const notHere = () => keyring.notHere();

/** Reconnect a phone path whose session ended: the person approves again, and it must be the same account. */
const reconnect = () => exclusive('reconnect', async () => {
  state.connected = await keyring.reconnect();
});

/** The list stored and shown. */
async function keepWallets(list) {
  await writeWallets(list);
  wallets = list;
  state.wallets = walletsView(wallets, state.wallet);
}

/** The wallet in use named (docs/design/wallets.md#names): a person's name, or (`auto`) its special key's; '' clears. */
async function nameWallet(name, { auto = false } = {}) {
  if (!state.wallet) throw new Error('Set up a wallet first.');
  await keepWallets(withName(wallets, name, { auto, address: state.wallet }));
}
/** The Wallets card's order (each wallet's id once), kept for the next visit. No list yet: one wallet, no order to keep. */
const orderWallets = async (ids) => { if (wallets) await keepWallets(withOrder(wallets, ids)); };
/** The special key the wallet holds, as its name while it has none of its own: the admin first, then the most powerful. */
const NAMED = ['appoint', 'wiring', 'schedule', 'split', 'publisher'];
const roleName = () => (state.admin.shown ? 'Admin' : roleOf(NAMED.find((id) => state.roles.of?.[id]?.isHolder) ?? '')?.name
  ?? (state.safe.safes?.length ? 'Safe owner' : payeeName(state.devFee.tree)));
/** Another wallet opens: the keys wiped (Lock), the list's active one set, the last visit's Home dropped, the page reloaded. */
async function reopenWith(list) {
  lock();
  await writeWallets(list);
  dropSnapshot();
  const other = pathOf(activeOf(list)) !== dbPath;
  // the push's wake (src/pwa/wake.js) is this wallet's alias's: gone until the next wallet's first check leaves its own
  if (other) await Promise.all([appPut(HANDOFF, null), appPut(SW_BATCH, null)]).catch(() => {});
  if (other) await closedWallets.letGo(activeOf(list).file); // the daily run's, if it holds it: the next page opens it
  setTimeout(() => {
    if (other) releaseTab(); // the next page opens another wallet's file: this page's open database is not in its way
    location.reload();
  }, 50); // after an agent's call has its answer
}

/** The Sub-wallets card's list (docs/design/wallets.md#sub-wallets), or null: the wallet was not imported from words. */
const showSubWallets = () => { state.subWallets = subWallets(session.record?.hd); };
/** Derive 20 more: 10 more receive and 10 more change (or as many as `to` of each), kept with the keys; no passphrase. */
const deriveSubWallets = (to) => exclusive('wallets', async () => {
  const { record } = session;
  if (!record?.hd) throw new Error(NO_SUB_WALLETS);
  await storeKeys({ ...record, hd: { ...record.hd, count: to ?? record.hd.count + MORE } });
  showSubWallets();
});
/** The Sub-wallets card, listing as far as row n (Home's Evrmore card: its button). */
async function showSubWallet(n) {
  const listed = Math.ceil(n / 2); // of each chain, to reach row n
  if (listed > session.record.hd.count) await deriveSubWallets(Math.ceil(listed / MORE) * MORE);
  go('wallet', 'sub');
}
/**
 * SATORI held on Evrmore under this wallet's keys (src/neuron/evrmore.js), for Home's card: asked once a page, and again
 * on its button. Its lines for none found and a failed check: every wallet with keys till Dec 31 ends, then an imported
 * one's (a key of its own, or brought in by Setup) till February.
 */
async function checkEvrmore() {
  const { record } = session;
  const keys = record ? keysOf(record) : [];
  if (!keys.length) return null;
  state.evrmore = { loaded: [], recorded: [], failed: false, none: false, ...state.evrmore, checking: true };
  const r = await evrmoreHeld({ keys, owed: (a) => base.airdropOwed(a), send: (p) => central.airdropKeys(p) });
  const say = evrmoreSay();
  const told = say === 'open' || (say === 'closed' && (!record.hd || imported || !!(await db.get('imported_at'))));
  state.evrmore = { loaded: r.loaded, recorded: r.recorded, failed: r.failed && told,
    none: told && !r.failed && !r.loaded.length && !r.recorded.length, closed: say === 'closed', checking: false };
  return state.evrmore;
}
/**
 * This wallet switched to sub-wallet row n, with its passphrase (withSubWallet): refused when another wallet in the list
 * has that address; then the app starts again with it, as on another wallet (reopenWith). Its entry in the list stays
 * one, and the next start writes its new address there.
 */
const useSubWallet = (n, passphrase) => exclusive('wallets', async () => {
  const next = await withSubWallet(session.record, n, passphrase);
  await listedWith(evmAddress(next.wallet.pubkey)); // throws: already in this app
  await storeKeys(next);
  lock();
  dropSnapshot();
  await Promise.all([appPut(HANDOFF, null), appPut(SW_BATCH, null)]).catch(() => {}); // the push's wake is the old alias's
  setTimeout(() => location.reload(), 50); // after an agent's call has its answer
});

const addWallet = () => exclusive('wallets', () => reopenWith(withAdded(wallets, state.wallet || null)));
const switchWallet = (id) => exclusive('wallets', () => reopenWith(withActive(wallets, Number(id))));
/**
 * The list with `address` as the wallet in use's (wallets.js withAddress; null: no list yet). Refused when another
 * wallet has it, said for that one: a connected wallet has no passphrase to set, so its sentence ends at "switch to it".
 */
async function listedWith(address) {
  if (!wallets) return null;
  try {
    return withAddress(wallets, address);
  } catch (err) {
    const other = wallets.wallets.find((w) => w.id === err.walletId);
    const done = other && await closedWallets.letGo(other.file); // the daily run may hold it
    const stored = other && await readStoredKeys(other.file).catch(() => null).finally(done); // one that won't read: the switch says so
    if (stored?.wallet?.kind === 'connected') Object.assign(err, { message: ALREADY_CONNECTED, connected: true });
    throw err;
  }
}
/** Import's Continue: throws for a wallet already in the app. Busy meanwhile: that wallet's file is read for its kind. */
const checkNewWallet = (address) => exclusive('wallets', () => listedWith(address));
/**
 * Another wallet opened in this page, without a reload: Setup's way to one already in the app, so what was typed stays in
 * the page's memory for its form (docs/design/keys.md#a-forgotten-passphrase). Setup's own database is empty and nothing
 * runs on it: it is closed, and the other wallet's opened as boot does.
 */
const openWalletHere = (id) => exclusive('wallets', async () => {
  const own = await dbOpening; // Setup's database (on a first visit, perhaps still opening)
  await keepWallets(withActive(wallets, Number(id))); // first, as reopenWith: a failed write leaves Setup as it was
  await own.close().catch(() => {}); // empty: failing to close it stops nothing
  dbPath = pathOf(activeOf(wallets));
  session.forget(); // and with atLoad, nothing of the wallet Setup was for: as a reload would start
  Object.assign(state, atLoad, { screen: 'loading', engine: null });
  const done = await closedWallets.letGo(activeOf(wallets).file); // the daily run may hold it
  dbOpening = openOpfsDb(dbPath, { onStep: (e) => { state.engine = e; } });
  dbOpening.catch(() => {}); // openWallet's own await reports it
  await openWallet().finally(done);
});
/** What removing a wallet asks for and says: its kind (removalKind), read from its file. 'passphrase' alone asks one. */
async function removeNeeds(id) {
  const { file } = withoutWallet(wallets, Number(id));
  const done = await closedWallets.letGo(file);
  return removalKind(await readStoredKeys(file).finally(done));
}
/**
 * Remove a wallet that is not in use, with that wallet's passphrase: its entry gone, its database
 * file (its keys among it) set aside, never deleted.
 */
const removeWallet = (id, passphrase) => exclusive('wallets', async () => {
  const { list, file } = withoutWallet(wallets, Number(id));
  const done = await closedWallets.letGo(file); // the daily run may hold it
  try {
    const stored = await readStoredKeys(file);
    if (stored) await checkWalletPassphrase(stored, passphrase);
    await setAsideWalletFile(file);
    await keepWallets(list);
  } finally {
    done();
  }
  Object.assign(state, { walletRemove: 0, walletRemoveNeeds: '' });
});

/** Backup's "Earlier keys" (keepRetired), as text: each earlier alias's address and private key, its Nostr key. */
const retiredText = (list) => list.map((k) => `Alias ${k.address}\nPrivate key ${k.privateKey}\nNostr ${k.npub}\nnsec ${k.nsec}`).join('\n\n');

/** The wallet's backup is confirmed (meta.backup_at): Home stops asking for it while storage is not kept. */
async function markBackup() {
  if (state.backupAt) return;
  state.backupAt = nowS();
  await db.set('backup_at', state.backupAt);
  await db.checkpoint();
}

async function unlock(passphrase) {
  const { linked, rekeyed, opened } = await keyring.unlock(passphrase, (fn) => work.run('keys', fn)); // an upgrade saved
  state.retiredKeys = session.retired;
  if (rekeyed && base) { // the running app is the old alias's: start again with the new one (docs/design/wallets.md#derived-keys)
    keyring.lock();
    return void location.reload();
  }
  if (linked && central) registerWith(central).catch(() => {}); // the Satori Service learns the link at once
  if (!opened) return;
  state.unlocked = true;
  state.unlockFor = '';
  autoLock.start();
}

/**
 * A forgotten passphrase (docs/design/keys.md#a-forgotten-passphrase): the wallet in use sealed with a new one, by its own
 * words or private key (session.resetPassphrase), then unlocked with it. → { keptAs }
 */
const resetPassphrase = (text, passphrase) => exclusive('reset', async () => {
  const { keptAs } = await work.run('keys', () => session.resetPassphrase(text, passphrase));
  showSubWallets(); // none, where the words they come from could not be sealed again
  await unlock(passphrase);
  checkEvrmore().catch((err) => console.warn('[satori] SATORI held on Evrmore', err)); // words kept from now have more keys to look under
  return { keptAs };
});

/** Lock: the wallet wiped from memory, and any backup on screen hidden. */
function lock() {
  keyring.lock();
  afterUnlock = null;
  autoLock.stop();
  Object.assign(state, { unlocked: false, unlockFor: '', backup: '', backupWords: '', backupKey: '', backupHex: '', backupAsk: '', backupError: '' });
}

/**
 * The wallet locks on its own (docs/design/keys.md#the-wallet-locks-on-its-own): 5 minutes after the last interaction (a
 * key, a tap, the wheel, a wallet action) while it is unlocked or a backup is on screen, never in the middle of a wallet
 * action, and at once on a wake past the deadline. An action an inline Unlock was opened for locks it when it ends.
 */
const autoLock = createAutoLock({ onLock: () => lock(), busy: () => !!state.baseBusy || !!state.busy || state.revealing,
  onChange: (at) => Object.assign(state, { lockAt: at, lockNow: Date.now() }) });
for (const type of ['pointerdown', 'keydown', 'wheel']) addEventListener(type, () => autoLock.touch(), { capture: true, passive: true });
setInterval(() => { if (state.lockAt) state.lockNow = Date.now(); }, 15_000); // "Locks in 4 min" by Lock

/**
 * An earlier version's wallet with no public key in clear: its first Unlock stores it in this app's format, then the
 * neuron starts. This browser's own key gone (the fatal card's Unlock): the Unlock makes the keys again, then the same.
 */
async function finishUpdate(passphrase) {
  await exclusive('unlock', () => unlock(passphrase));
  if (state.screen !== 'fatal') return startNeuron();
  Object.assign(state, { screen: 'loading', fatal: '', keyGone: null });
  await startNeuron().catch((err) => {
    Object.assign(state, { screen: 'fatal', fatal: `The app did not start: ${err?.message ?? err}` });
    throw err;
  });
}

/**
 * One key's backup ({ words, privateKey }, or the Nostr key's { nsec, secret }), or all three (which null or undefined),
 * from the passphrase each time, unlocked or not (keys' backupKeys: ~0.3 s; docs/design/keys.md#backup).
 */
async function backupOf(which, passphrase) {
  const b = session.walletPublic.connected ? await keyring.connectedBackup(which) : await session.backup(which, passphrase);
  if (which == null || which === 'wallet') markBackup().catch((err) => console.warn('[satori] backup_at', err)); // the wallet's words shown: backed up
  return b;
}

/**
 * The whole backup: every key, the models, the settings, sealed with `passphrase`. A connected wallet's keys are sealed
 * without asking its wallet app, which an agent may not have: nothing is shown, and they sit in this app in clear.
 */
async function backupFile(passphrase) {
  const { record, walletPublic } = session;
  const address = walletPublic.evmAddress;
  const { rdns, name } = record.wallet;
  const keys = walletPublic.connected ? connectedBackup(record) : await backupOf(undefined, passphrase);
  const data = await dataOf(db, { chain: CHAIN.chainId, service: central.url, favorites: readFavorites(address) });
  return sealBackup({ address, keys, passphrase, data, connected: walletPublic.connected ? { rdns, name, link: record.link } : null });
}

/**
 * "Set aside and start again" (the database file won't open, docs/design/storage.md#recovery): the file renamed, never
 * deleted; a fresh database; Setup, which offers Import and Import Docker files. The UI's button and setAside().
 */
const setAsideDb = () => exclusive('setAside', async () => {
  if (state.screen !== 'damaged') throw new Error(`Nothing to set aside (screen: ${state.screen}).`);
  state.setAsideError = '';
  try {
    state.setAside = await setAsideOpfsDb(dbPath);
    console.warn('[satori] the database file that would not open was set aside as', state.setAside);
    dbOpening = openOpfsDb(dbPath, { onStep: (e) => { state.engine = e; } });
    db = await dbOpening;
  } catch (err) {
    state.setAsideError = `It could not be set aside: ${err?.message ?? err}`;
    throw err;
  }
  state.engine = { step: 'ready' };
  registerWorker();
  Object.assign(state, { screen: 'setup', step: 'choose', fatal: '', cached: null });
});

/**
 * "Import the wallet again" (this browser's own key is gone, so the keys it sealed can't be opened,
 * docs/design/keys.md#at-rest): Setup, whose save keeps the record it could not open (session.save). The UI's button
 * and importAgain().
 */
const importAgain = () => exclusive('importAgain', async () => {
  if (state.screen !== 'fatal' || !state.keyGone) throw new Error(`Nothing to import again (screen: ${state.screen}).`);
  Object.assign(state, { screen: 'setup', step: 'choose', fatal: '', cached: null });
});

/** Subscribe or unsubscribe, then the catalog's mark follows. */
async function setSubscribed(pubkey, stream, on, { predict = false } = {}) {
  const r = on ? await nostr.subscribe(pubkey, stream, { predict }) : await nostr.unsubscribe(pubkey, stream);
  state.catalog = state.catalog.map((s) => (s.pubkey === pubkey && s.stream_name === stream ? { ...s, subscribed: on } : s));
  await refreshNostr();
  return r;
}

/**
 * One action at a time per slot, for the UI and agents alike; state[slot]
 * says which: 'busy' (setup, unlock) or 'baseBusy' (the Base card's).
 */
async function exclusive(what, fn, slot = 'busy') {
  if (state[slot]) throw new Error(`Busy (${state[slot]}). Try again when it is done.`);
  state[slot] = what;
  try {
    return await fn();
  } finally {
    state[slot] = '';
  }
}

/** A paid-stream action (docs/design/market.md), one at a time; then the relays card is read again. An interaction, as Base's. */
const marketAction = (what, fn) => exclusive(what, fn, 'marketBusy').finally(() => {
  autoLock.touch();
  void refreshNostr();
});

/**
 * The game's calls sent ([{ stream, direction }], docs/design/base.md#the-game), from the alias when the wallet is staked
 * with it, else the wallet (unlocked, or its wallet app): those already predicted are done without sending; none
 * left, nothing is sent. Noted (the Game tab opens on its Sent screen this round). → { count, hash, by, at, round }
 */
async function playCalls(calls, { by, round }) {
  const real = calls.filter((c) => !played(c.stream));
  const made = calls.map((c) => ({ streamId: c.stream.streamId, name: c.stream.name, direction: c.direction })); // the Sent screen lists them
  let sent = { hash: null, by, count: calls.length, calls: made, at: Math.floor(nowS()), round };
  if (!real.length) activity.wallet('play', `Played the game by hand: ${calls.length} prediction${calls.length === 1 ? '' : 's'}`); // the round's were sent already
  if (real.length) {
    const r = await baseAction('play', () => base.playHand(real.map((c) => ({ gameId: c.stream.gameId, direction: c.direction }))));
    publishContract(real.map((c) => ({ streamId: c.stream.streamId, direction: c.direction })), r.at);
    activity.wallet('play', `Sent ${real.length} prediction${real.length === 1 ? '' : 's'} to the Satori contract by hand`);
    sent = { ...r, count: calls.length, calls: made };
  }
  await base.notePlay(sent).catch((err) => console.warn('[satori] game', err));
  return sent;
}

/** A Base action, one at a time; then the card is read again. It counts as an interaction (the wallet's 5 minutes). */
const baseAction = (what, fn) => exclusive(what, fn, 'baseBusy').finally(() => {
  autoLock.touch();
  void refreshBase();
});

const NOT_ADMIN = "The Admin tab is only for the Satori contract's admin (docs/design/admin.md).";
const fixAddress = (a) => (isAddress(String(a ?? '').trim()) ? getAddress(String(a).trim()) : '');
/** What an Admin action did, in its card (docs/design/admin.md#the-cards). */
const ADMIN_DONE = {
  capabilities: () => 'Saved: the capabilities are as ticked now.',
  game: (gameId, approved) => {
    const g = state.admin.levers?.games.find((x) => x.gameId === Number(gameId));
    const name = g ? `"${g.name}"` : `Game ${gameId}`;
    return approved ? `${name} is approved: it can earn now.` : `${name} is disapproved: it earns nothing now.`;
  },
  relayer: (to) => (fixAddress(to) && fixAddress(to) !== zeroAddress ? `The official relayer is ${shortHash(fixAddress(to))} now.` : 'There is no official relayer now.'),
  registrationFee: (v) => `The registration fee is ${String(v).trim()} SATORI now.`,
  reporter: (to) => (fixAddress(to) && fixAddress(to) !== zeroAddress ? `The off-chain reporter is ${shortHash(fixAddress(to))} now.` : 'Off-chain reporting is off.'),
  registerAdapter: (kind, impl, name) => `Registered the ${kind} adapter "${String(name).trim()}".`,
  transfer: (to) => `Transferred: ${shortHash(fixAddress(to))} is the admin now.`,
};
/** An Admin action (needs Unlock), one at a time; then the tab is read again. → [{ hash, label }] */
function adminAction(op, ...args) {
  return exclusive(op, () => base.adminAct(op, ...args), 'adminBusy').finally(() => {
    autoLock.touch();
    void refreshAdmin(true);
    void refreshBase();
  });
}

const NOT_DEV_FEE = "The Dev Fee tab is only for a wallet in the dev fee's splitters (docs/design/devfee.md).";
/** What a Dev Fee action did, in its card (docs/design/devfee.md#the-cards). */
const DEV_FEE_DONE = {
  claim: (amount) => `Claimed ${amount} SATORI.`,
  trigger: (caller) => (caller ? `Only ${shortHash(caller)} (and you) can trigger your payout now.` : 'Anyone can trigger your payout again.'),
  moveSlot: (to) => `Moved: ${shortHash(to)} holds the slot now.`,
  vote: (to) => `You agreed to redirect it to ${shortHash(to)}.`,
  unvote: () => 'Your agreement is taken back.',
  redirect: (to) => `Redirected to ${shortHash(to)}.`,
  offer: (to) => `Offered to ${shortHash(to)}: it moves when they accept.`,
  accept: () => 'You hold its authority now.',
  giveUp: () => "Given up for good: only its payees' agreement can redirect it now.",
};
/** A Dev Fee action (needs Unlock), one at a time; the activity log says a claim; then the tab is read again. → [{ hash, label }] */
function devFeeAction(op, splitter, ...args) {
  return exclusive(`${op}:${splitter}`, async () => {
    const mine = state.devFee.tree?.mine.find((m) => same(m.node, splitter));
    const txs = await base.devFeeAct(op, splitter, ...args);
    if (op === 'claim' && mine) activity.wallet('claim', `Claimed ${fmtNum(Number(formatEther(mine.claimable + mine.waiting)))} SATORI of the dev fee`);
    return txs;
  }, 'devFeeBusy').finally(() => {
    autoLock.touch();
    void refreshDevFee(true);
    void refreshBase();
  });
}

/** The wallet's Base actions (Unlock), for the UI and agents alike; the activity log says what each did. */
const walletOps = {
  async delegate() {
    const r = await base.delegate();
    if (r.steps.length) activity.wallet('stake', 'Staked with this app');
    state.game = { ...state.game, loaded: 0 }; // the player changed (the alias now): the Game tab reads again
    return r;
  },
  async undelegate() {
    const r = await base.undelegate();
    if (r.steps.length) activity.wallet('unstake', 'Unstaked');
    state.game = { ...state.game, loaded: 0 }; // the player changed (the wallet now): the Game tab reads again
    return r;
  },
  async claim() {
    const r = await base.claim();
    const sum = [r.rewards, r.merkle, r.airdrop].filter((x) => x?.hash).reduce((n, x) => n + Number(x.amount), 0);
    if (sum > 0) activity.wallet('claim', `Claimed ${fmtNum(sum)} SATORI`);
    return r;
  },
  /** A vote: SATORI burned for a stream's game (docs/design/base.md#vote). */
  async vote(o) {
    const r = await base.vote(o);
    activity.wallet('vote', `Voted for ${r.name}: burned ${fmtNum(Number(r.amount))} SATORI`);
    return r;
  },
  /** { asset, to, amount, passphrase }: the inputs checked first, then the wallet opened from the passphrase for this send alone. */
  async send(o = {}) {
    const { asset, amount } = checkSend(o);
    const r = session.walletPublic.connected ? await base.send(o, keyring.wallet ?? (() => { throw notHere(); })())
      : await session.withPassphrase(o.passphrase, (v) => base.send(o, v));
    activity.wallet('send', `Sent ${amount} ${asset} from the wallet`);
    return r;
  },
};

/**
 * Connect a wallet found in this browser: its chosen account, the alias and Nostr key from the Satori phone app, then the link it
 * signs (the wallet app asks the person); no passphrase. Its words are in its wallet app, so there is no backup to ask for.
 */
const connectTo = (rdns) => setup(async () => {
  const relay = RELAYS.includes(rdns);
  const w = relay ? null : foundWallets.find((x) => x.rdns === rdns);
  if (!relay && !w) throw new Error('That wallet is not in this browser.');
  state.connecting = relay ? (rdns === RELAYS[0] ? 'MetaMask' : 'your wallet app') : w.name;
  try {
    const { provider, name } = relay ? await openRelay(rdns, { config: CHAIN, projectId: DEFAULTS.walletConnect, connect: true }) : w;
    state.connecting = name;
    const address = await requestAddress(provider);
    const keys = await derivedKeys(provider, address, rdns); // the Satori phone app's alone; null: random ones
    return await connectedRecord({ address, rdns, name, keys, signLink: (m) => signText(provider, address, m) });
  } finally {
    state.connecting = '';
  }
}, { backedUp: true });

/**
 * Setup, from the UI or an agent: one at a time, and only on the Setup screen. `makeRecord` → the keys, or null (not
 * yet). backedUp: the wallet's words were confirmed (Create), given (Restore) or brought (a Dockerized Neuron's files);
 * backupSkipped: Create's words were left for Later, or their check skipped.
 */
const setup = (makeRecord, { backedUp = false, backupSkipped = false, data = null, imported = false } = {}) => exclusive('setup', async () => {
  if (state.screen !== 'setup') throw new Error(`Already set up (screen: ${state.screen}).`);
  const r = await makeRecord();
  if (r) await saveKeys(r, { backedUp, backupSkipped, data, imported });
});

// ── tabs (hash routes) and the inline Unlock ──

/** A route ('#models/central:…', 'settings') → { tab, model } (tab null: none such; model '': the list). */
function routeOf(where) {
  const [t, ...rest] = String(where ?? '').replace(/^#/, '').split('/');
  const model = t === 'models' && rest.length ? decodeURIComponent(rest.join('/')) : '';
  return { tab: TABS.includes(t) ? t : null, model };
}

/** Open a model's drill-in ('' closes it): its route's data, computed now; the list's scroll kept for the way back. */
function showModel(id) {
  if (id === state.modelOpen) return;
  if (id && !state.modelOpen) listScroll = scrollY;
  const back = !id && state.modelOpen;
  fromList = false;
  Object.assign(state, { modelOpen: id, modelOutput: 0, modelHover: null, modelError: '', retrainError: '' });
  modelBox.detail = null;
  state.modelRev++;
  if (id && db) loadModel(id);
  requestAnimationFrame(() => scrollTo(0, back ? listScroll : 0));
}

/**
 * Show a tab (#home, #models, #streams, #wallet, #service, #contract, #settings) and, given one, scroll to its section
 * (#<tab>-<section>); 'models/<id>' opens a model's drill-in.
 */
function go(where, section) {
  const { tab, model } = routeOf(where);
  if (!tab) throw new Error(`No such tab: ${where}. One of ${TABS.join(', ')}, or models/<id>.`);
  if (tab === 'devfee' && state.devFee.tree && !state.devFee.shown) throw new Error(NOT_DEV_FEE);
  if (tab === 'admin' && state.admin.address && !state.admin.shown) throw new Error(NOT_ADMIN);
  if (ROLE_IDS.includes(tab) && state.roles.of && !state.roles.of[tab].held) throw new Error(notHeld(tab));
  if (tab === 'safe' && state.safe.safes && !state.safe.safes.length) throw new Error(NOT_SAFE);
  const hash = model ? modelHref(model) : `#${tab}`;
  if (location.hash !== hash) pushPage(hash);
  const changed = state.tab !== tab;
  const opened = tab === 'models' && model !== state.modelOpen; // showModel scrolls
  if (changed && tab === 'models') state.modelTo = [...DESTS]; // a visit to the tab: every filter on (not kept)
  state.tab = tab;
  if (changed) fillSettings();
  if (tab === 'models') showModel(model);
  requestAnimationFrame(() => {
    const el = section && document.getElementById(`${tab}-${section}`);
    if (el) {
      const folded = el.closest('details'); // Settings › Advanced
      if (folded) folded.open = true;
      el.scrollIntoView({ block: 'start' });
    }
    else if (changed && !opened) scrollTo(0, 0);
  });
  return model ? `models/${model}` : tab;
}
addEventListener('popstate', () => {
  stepLanded(); // first: it may write the URL (src/ui/historyentries.js)
  const { tab, model } = routeOf(location.hash);
  const page = tab ?? 'home';
  // the page its entry names is on screen already (the entry over it left or met): Settings' forms keep what is typed
  if (page === state.tab && (page !== 'models' || model === state.modelOpen)) return;
  if (tab === 'models' && state.tab !== 'models') state.modelTo = [...DESTS]; // a visit to the tab: every filter on
  state.tab = page;
  if (state.tab === 'models') showModel(model);
  fillSettings();
});

/**
 * Settings' forms show what is stored, each time the tab opens (typing there is kept until it closes); the Satori
 * Service page reads the reward address and the pool.
 */
function fillSettings() {
  if (state.tab === 'service') readReward();
  if (state.tab !== 'settings' || !nostr || !base) return;
  actions.fillRelays(document.querySelector('form.relays-form'));
  actions.fillBase(document.querySelector('form.base-rpc-form'));
}

/** Run `fn` now if the wallet is open; else open the inline Unlock prompt at `slot`, and run it after Unlock. */
function withWallet(slot, fn) {
  if (keyring.wallet) return fn();
  if (state.connected) return void (state.baseError = notHere().message); // nothing to unlock: its wallet app is elsewhere
  afterUnlock = fn;
  Object.assign(state, { unlockFor: slot, unlockError: '' });
  requestAnimationFrame(() => document.querySelector(`[data-unlock-for="${slot}"] input`)?.focus());
  return undefined;
}

/**
 * A fresh link (issued now), signed by the wallet, kept with the keys and sent with a register at once. The Satori Service
 * keeps the newest link per wallet, so this takes the wallet back from another app's alias (docs/design/wallets.md).
 */
async function relinkWallet() {
  const { wallet } = keyring;
  if (!wallet) throw new Error(session.walletPublic.connected ? notHere().message : 'Unlock the wallet first.');
  const linkTo = linker(wallet);
  const { record } = session;
  const next = { ...record, link: await linkTo(session.alias.evmAddress) };
  for (const job of JOBS) if (record[job]) next[job] = { ...record[job], link: await linkTo(session[job].alias.evmAddress) };
  await storeKeys(next);
  await registerWith(central);
  if (registration?.ok && registration.walletMismatch) {
    throw new Error(`The Satori Service did not take the link${registration.walletLinkError ? `: ${registration.walletLinkError}` : ''}.`);
  }
  return registration;
}

/**
 * The wallet's link to an alias, issued now: `linker(wallet)(aliasAddress)` → { message, signature }. A wallet in the
 * app signs it; a connected one's wallet app asks the person.
 */
function linker(wallet) {
  const issued = Math.floor(nowS()); // whole seconds: the network refuses any other issued line
  const address = session.walletPublic.evmAddress;
  if (!session.walletPublic.connected) return async (alias) => wallet.signLink(alias, issued);
  return async (alias) => {
    const message = linkMessage({ alias, wallet: address, issued });
    return { message, signature: await signText(wallet.provider, address, message) };
  };
}

/**
 * Another alias for a job (docs/design/wallets.md#an-alias-for-each-job): 'offchain' (the Satori Service) or 'onchain'
 * (the Satori contract); `alias` its private key or 24 words (a Docker install's, another app's), linked by the wallet
 * (`passphrase` for a wallet in the app; a connected wallet's app asks); '' or null: back to the app's own. The one it
 * replaces is kept; the page reloads with the new one. → { serviceAlias, contractAlias }
 */
const setAliasFor = (job, { alias, passphrase } = {}) => baseAction(`alias-${job}`, async () => {
  const sign = async (fn) => {
    if (!session.walletPublic.connected) return session.withPassphrase(passphrase, (wallet) => fn(linker(wallet)));
    if (!keyring.wallet) throw notHere();
    return fn(linker(keyring.wallet));
  };
  const one = !String(alias ?? '').trim();
  // back to one needs no new link: the app's own alias keeps its link
  const next = one ? await withAliasFor(session.record, job, '', null) : await sign((linkTo) => withAliasFor(session.record, job, alias, linkTo));
  await storeKeys(next);
  if (job === 'onchain') await Promise.all([appPut(HANDOFF, null), appPut(SW_BATCH, null)]).catch(() => {}); // the push's wake is the old alias's
  setTimeout(() => location.reload(), 50); // after an agent's call has its answer: everything signed in starts again
  return { serviceAlias: session.serviceAlias.evmAddress, contractAlias: session.contractAlias.evmAddress };
});

/**
 * A connected wallet's alias and Nostr key put back from a backup (docs/design/wallets.md#restoring-a-connected-wallets-keys):
 * its wallet app signs the new link, the keys they replace are kept, and the app starts again with these.
 */
const restoreKeys = (keys) => baseAction('restore', async () => {
  const { wallet } = keyring;
  const address = session.walletPublic.evmAddress;
  await storeKeys(await restoredRecord(session.record, keys, (message) => {
    if (!wallet) throw notHere();
    return signText(wallet.provider, address, message);
  }));
  await Promise.all([appPut(HANDOFF, null), appPut(SW_BATCH, null)]).catch(() => {}); // the push's wake is the old alias's
  setTimeout(() => location.reload(), 50); // after an agent's call has its answer
});

// ── UI actions (src/actions.js) ──────────────────────────────────────────────
const actions = createActions({
  ADMIN_DONE, DEFAULTS, DEV_FEE_DONE, addWallet, adminAction, autoLock, backupOf, baseAction, connectTo, dayDetail,
  devFeeAction, exclusive, finishUpdate, go, keyring, lock, marketAction, nameWallet, nowS, orderWallets, playCalls, pollNow, setServicePaused,
  readPoolNow, readRewardNow, reconnect, recordOf, refreshAdmin, refreshBase, refreshDevFee, refreshNostr, refreshRoles,
  refreshSafe, relinkWallet, removeNeeds, removeWallet, restoreKeys, retiredText, roleAction, safeAction, session,
  setAsideDb, importAgain, setBaseSettings, setCentral, setAliasFor, setPool, setReward, setSubscribed, setup, switchWallet, theSafe,
  unlock, walletOps, withWallet, leaveWorkerPool, deriveSubWallets, useSubWallet, resetPassphrase, checkNewWallet, openWalletHere, checkEvrmore, showSubWallet,
  setDailyOn: daily.setOn, // Settings' switch: at once, not the door's wait for the neuron (this page shows it, so it runs it)
  get afterUnlock() { return afterUnlock; },
  set afterUnlock(v) { afterUnlock = v; },
  get base() { return base; },
  get db() { return db; },
  get foundWallets() { return foundWallets; },
  set foundWallets(v) { foundWallets = v; },
  get fromList() { return fromList; },
  set fromList(v) { fromList = v; },
  get nostr() { return nostr; },
  get pending() { return pending; },
  set pending(v) { pending = v; },
  get retrain() { return retrain; },
  get reward() { return reward; },
});

/** When this neuron began: the log's first session, or the keys' creation when earlier (records before it have none). */
const since = () => Math.min(activity.first() ?? Infinity, session.record?.created ?? Infinity);

/** Home's health, kept current from the log and the statuses (the UI's; agents' health() reads fresh). */
watch(() => {
  if (state.screen !== 'home' || !activity) return;
  void state.activityRev; // the log changed
  state.health = healthOf({ now: state.now, rows: activity.rows(), central: state.central, base: state.base, nostr: state.nostr,
    storage: state.storage, app: state.app, backedUp: !!state.backupAt, backupSkipped: state.backupSkipped, since: since(),
    installDismissed: state.installDismissed,
    nextStepDismissed: state.nextStepDismissed, reminder: state.reminder, reminderDismissed: state.reminderDismissed, work: state.work });
});

/**
 * What the neuron is doing, at a pace a person can read (src/ui/hold.js; docs/design/health.md#work): the hero (central's
 * poll, the Base batch, the wallet's actions, a critical one first: its ring turns, its line says the step, its tone is
 * green, vivid while closing would lose work), the Wallet card's line (the wallet's actions, there) and the network's
 * (the Network streams line, only once one lasts a second). At rest the hero turns sky green from the tone before it
 * (data-from: over 2.5 min after work, style.css); back to work, at once.
 */
const WALLET_TASKS = ['stake', 'unstake', 'claim', 'send'];
let heroWas = null; // the hero's view shown last (not read from state: the watch below would depend on what it writes)
const heroHold = createHold({ show: (v) => {
  const from = v.tone !== 'idle' ? null : heroWas?.tone === 'idle' ? heroWas.from : heroWas?.tone ?? null;
  state.hero = heroWas = { ...v, from };
} });
/** A phone (a coarse pointer, or a small screen) stops a tab as soon as it leaves the screen: the hero says so while it works. */
const PHONE = matchMedia('(pointer: coarse), (max-width: 640px)');
state.phone = PHONE.matches;
PHONE.addEventListener('change', (e) => { state.phone = e.matches; });
watch(() => {
  const h = state.health;
  if (!h) return;
  const w = leading(state.work, HERO);
  const view = { status: h.status, tone: toneOf(h.status, w), title: h.title };
  heroHold(w ? { ...view, key: `${w.task}:${w.step}`, working: true, line: workText(w, { keepOpen: state.phone }) }
    : { ...view, key: 'idle', working: false, line: h.line });
});
const lineOf = (tasks, hold) => () => {
  const w = tasks.map((t) => state.work[t]).find(Boolean);
  hold(w ? { key: `${w.task}:${w.step}:${w.done}`, working: true, line: workText(w) } : { key: 'idle', working: false, line: '' });
};
watch(lineOf(WALLET_TASKS, createHold({ show: (v) => { state.actionLine = v.line; } })));
watch(lineOf(['discover', 'subscribe'], createHold({ delay: 1000, show: (v) => { state.networkLine = v.line; } })));
watch(lineOf(['watch'], createHold({ show: (v) => { state.watchLine = v.line; } }))); // Streams › Prediction streams: the scan's step
watch(lineOf(['vote'], createHold({ show: (v) => { state.voteLine = v.line; } }))); // Streams › Contract Streams: a vote's step
/** Streams › Prediction streams: read when the tab shows, and when the watched set changes (nostr's status). */
watch(() => {
  void state.nostr.watching;
  if ((state.tab === 'streams' || state.tab === 'market') && state.screen === 'home') refreshRecords();
});
/** The Dev Fee tab: read again when it opens; not for this wallet (a #devfee link, or a slot moved away): Home. */
watch(() => state.tab === 'devfee' && state.screen === 'home', (open) => { if (open) void refreshDevFee(true); });
watch(() => {
  if (state.tab === 'devfee' && state.devFee.tree && !state.devFee.shown) {
    state.tab = 'home';
    replacePage('#home');
  }
});
/** A wallet with no name of its own takes its special key's ("Admin"); one that no longer holds it loses that name. */
watch(() => {
  const me = state.wallets.wallets.find((w) => w.active);
  if (!me || !state.wallet || !state.admin.address || !state.roles.of || !state.safe.safes || !state.devFee.tree) return; // the keys not read yet
  if (me.name && !me.nameAuto) return; // the person's own name wins
  const role = roleName();
  if (role && me.name !== role) nameWallet(role, { auto: true }).catch((err) => console.warn('[satori] wallet name', err));
  else if (!role && me.nameAuto) nameWallet('').catch((err) => console.warn('[satori] wallet name', err));
});
/** A special key's tab: read again when it opens; not held (a link, or handed on): Home. */
watch(() => ROLE_IDS.includes(state.tab) && state.screen === 'home', (open) => { if (open) void refreshRoles(true); });
watch(() => {
  if (ROLE_IDS.includes(state.tab) && state.roles.of && !state.roles.of[state.tab]?.held) {
    state.tab = 'home';
    replacePage('#home');
  }
});
/** The Safe tab: read again when it opens; no Safe of this wallet's: Home. */
watch(() => state.tab === 'safe' && state.screen === 'home', (open) => { if (open) void refreshSafe(true); });
watch(() => {
  if (state.tab === 'safe' && state.safe.safes && !state.safe.safes.length) {
    state.tab = 'home';
    replacePage('#home');
  }
});
/** The Admin tab: read again when it opens; not for this wallet (a #admin link, or the admin handed on): Home. */
watch(() => state.tab === 'admin' && state.screen === 'home', (open) => { if (open) void refreshAdmin(true); });
watch(() => {
  if (state.tab === 'admin' && state.admin.address && !state.admin.shown) {
    state.tab = 'home';
    replacePage('#home');
  }
});
/** The Market tab: what the relays offer, asked for when it opens and nothing is known yet. */
watch(() => state.tab === 'market' && state.screen === 'home', (open) => {
  if (open && !state.saleRead && !state.discovering) void actions.discoverSale();
});
watch(lineOf(['reward'], createHold({ show: (v) => { state.rewardLine = v.line; } }))); // Service › Reward address
/** The Models tab's status: the poll's, the Base batch's, the training pass's or a Retrain's step, in Home's hero's words at its pace (no ring). */
const engineHold = createHold({ show: (v) => { state.engineWork = v.working ? { line: v.line, critical: v.critical } : null; } });
watch(() => {
  const w = leading(state.work, ['central', 'base', 'train', 'retrain']);
  engineHold(w ? { key: `${w.task}:${w.step}`, working: true, line: workText(w), critical: w.critical } : { key: 'idle', working: false, line: '' });
});
/** The Models list follows central's streams, the Nostr status and the Base status. */
watch(() => {
  void state.streams;
  void state.nostr;
  void state.base;
  if (state.screen === 'home') refreshModels();
});
/** The training pass and a Retrain wait while central's work runs (a poll, its sign-in, the history): its end runs them. */
let centralWas = false;
watch(() => {
  const now = !!state.work.central;
  if (centralWas && !now && state.screen === 'home') {
    trainer?.run();
    retrain?.wake();
  }
  centralWas = now;
});

/**
 * A day on Home's strip: its network predictions marked against no change (each stream's values from the day before
 * to two days after), its contract calls with their results (each stream's history on the chain, once per stream).
 * A call is scored as it was sent, then said the way its stream's shown value was called (streamOrientation.js).
 */
async function dayDetail(date) {
  const [a, b] = dayRange(date);
  const sent = await db.sentBetween(a, b);
  const obs = await db.observationsBetween([...new Set(sent.map((p) => p.stream_uuid))], a - 86400, b + 2 * 86400);
  const predictions = sent.map((p) => ({ ...p, mark: networkMark(p, obs.get(p.stream_uuid)) }));
  const day = dayOf({ date, rows: activity.rows(), predictions });
  const histories = new Map();
  const historyOf = (id) => {
    if (!histories.has(id)) histories.set(id, base.chainHistory(id).then((h) => h.map((v) => ({ hour: Number(v.hour), value: v.value }))).catch(() => null));
    return histories.get(id);
  };
  for (const batch of day.contract.batches) {
    if (!batch.calls) continue;
    batch.calls = await Promise.all(batch.calls.map(async (c) => {
      const h = await historyOf(c.streamId);
      return { ...c, direction: directionToDisplay(c.direction, orientationFor(c.streamId)), result: h ? callResult(c, h) : null };
    }));
  }
  return day;
}

/** Home's chips glow while their channel has real traffic (src/traffic.js, src/ui/glow.js): data-live on the chip. */
function glowChips() {
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  subscribe(createGlow({ reduced: () => motion.matches,
    apply: (channel, on) => document.querySelector(`[data-test=chip][data-channel=${CHIP_OF[channel]}]`)?.toggleAttribute('data-live', on) }));
}

/**
 * Home's hero fits its text; when that changes height (a line wraps, the last visit's line goes) the box grows or
 * shrinks over 250 ms instead of snapping the page under it (docs/design/health.md#the-hero). Reduced motion: none.
 */
function smoothHero() {
  const hero = document.querySelector('[data-test=health]');
  if (!hero || typeof ResizeObserver === 'undefined') return;
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  let last = 0;
  let easing = null; // its own height animation: only that is cancelled (the fade to sky is a CSS transition on the hero)
  new ResizeObserver(() => {
    easing?.cancel();
    easing = null;
    const now = hero.getBoundingClientRect().height;
    if (last && now && now !== last && !motion.matches) {
      easing = hero.animate([{ height: `${last}px` }, { height: `${now}px` }], { duration: 250, easing: 'ease' });
    }
    if (now) last = now;
  }).observe(hero.lastElementChild);
}

/**
 * The last visit's Home (docs/design/health.md#the-last-visit): painted at once on a revisit, marked "From your last
 * visit", until the neuron's own health arrives. Kept at most every 10 s while Home's health changes, and when the page
 * is hidden or left.
 */
let snapshotAt = 0;
const keepSnapshot = () => {
  if (state.screen !== 'home' || !state.health) return;
  snapshotAt = Date.now();
  writeSnapshot(snapshotOf({ health: state.health, base: state.base.config ? state.base : null, at: snapshotAt }));
};
watch(() => {
  if (state.health && state.screen === 'home' && Date.now() - snapshotAt > 10_000) keepSnapshot();
});
addEventListener('pagehide', keepSnapshot);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') keepSnapshot(); });

/**
 * The start (docs/design/storage.md#the-first-visit): DuckDB loads in the background (7.6 MB on a first visit, its
 * progress in state.engine). A first visit (no database on this origin) shows Setup at once: its first steps need no
 * database, and writing the keys waits for it. A revisit paints the last visit's Home meanwhile (Home's route only),
 * else "Opening…" with the engine's step. The service worker is registered once the database is open.
 */
async function boot() {
  const root = document.getElementById('app');
  root.replaceChildren(); // index.html's "Opening…", painted before any module loads
  const { tab, model } = routeOf(location.hash);
  const toReset = location.hash === RESET_ROUTE; // switched to for its forgotten passphrase (actions.openReset)
  const toImport = location.hash === IMPORT_ROUTE; // added to import into (actions.importAnother)
  if (tab) Object.assign(state, { tab, modelOpen: model });
  else if (readPref(GAME_KEY, ['in', 'out'], 'out') === 'in') { // no route: where they were playing
    state.tab = 'game';
    replacePage('#game'); // its entry names it, so a Back to it shows it
  }
  render(root, actions);
  watch(() => writePref(GAME_KEY, state.tab === 'game' ? 'in' : 'out'));
  // the Game tab reads its streams when it opens (again after 5 min or a send), once the app runs; not while it is open
  watch(() => state.tab === 'game' && state.screen === 'home', (open) => {
    const g = state.game;
    if (open && !g.loading && (!g.loaded || g.sent || Date.now() - g.loaded > 5 * 60_000)) void actions.loadGame();
  });
  applyTheme(state.theme); // public/theme.js set data-theme before the first paint; this, the browser bar's color too
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => { state.systemDark = e.matches; });
  glowChips();
  smoothHero();
  startPwa();
  followNotifications();
  // one tab runs the neuron; another waits, says so, and takes over when that one closes (no reload)
  releaseTab = await claimTab(undefined, undefined, { onWait: () => { state.screen = 'elsewhere'; heldElsewhere(); } });
  if (state.screen === 'elsewhere') state.screen = 'loading';
  Object.assign(state, readDismissed()); // only now: what a tab this one waited for put away stays away
  wallets = await readWallets().catch(() => null); // IndexedDB can't say: the first wallet, as before any list
  dbPath = pathOf(activeOf(wallets));
  state.wallets = walletsView(wallets);
  readDaily(); // here, not at the neuron's start: Setup says by it how Satori runs, before any database is open
  const fresh = await hasDatabase(dbPath).then((has) => !has, () => false); // OPFS can't say: the usual way
  dbOpening = openOpfsDb(dbPath, { onStep: (e) => { state.engine = e; } });
  dbOpening.catch(() => {}); // openWallet's own await reports it
  if (toImport) replacePage('#home');
  if (fresh) Object.assign(state, { screen: 'setup' }, toImport && { step: 'restore' });
  else if (state.tab === 'home') {
    state.cached = readSnapshot();
    if (state.cached) state.lastCard = state.cached.health.action ?? null;
  }
  await openWallet({ fresh });
  if (state.screen !== 'home') runDue(); // the open wallet on Setup, or not running: the others' run all the same
  if (toReset && state.screen === 'home') actions.openReset();
}

/**
 * The wallet in use, once its database is open: its keys read and the neuron started, or Setup when it has none; a failure
 * is said on its own screen. `fresh`: the database is new, so Setup is on screen already.
 */
async function openWallet({ fresh = false } = {}) {
  try {
    db = await dbOpening;
    state.engine = { step: 'ready' };
    registerWorker();
    state.recovered = db.recovered; // a WAL DuckDB could not replay, set aside (docs/design/storage.md#recovery)
    if (fresh) return; // Setup is on screen: it writes the keys (saveKeys)
    if (!(await session.load())) return void Object.assign(state, { screen: 'setup', cached: null }); // migration 7 translated earlier rows
    state.retiredKeys = session.retired;
    // an earlier version's wallet whose public key was not in clear: the neuron needs it (register, the Base address)
    const w = session.walletPublic;
    if (!w.pubkey && !w.connected) return void Object.assign(state, { screen: 'finish', cached: null });
    await startNeuron();
  } catch (err) {
    // the database file itself won't open (damaged): offer to set it aside; this browser's own key gone: offer to import
    // the wallet again; anything else, "could not start"
    if (err?.keyGone) {
      const w = session.unopened?.wallet;
      state.keyGone = { wallet: w?.address ?? (w?.pubkey ? evmAddress(w.pubkey) : null), connected: w?.kind === 'connected',
        unlock: typeof w?.data === 'string', // a sealed wallet: its passphrase makes the keys again (session.unlock)
        from: session.unopened?.from }; // 'wallet', on a connected one: its wallet app gives them again at Connect
    }
    state.fatal = err?.dbFile ? `The database file could not be opened: ${err?.message ?? err}` : `The app did not start: ${err?.message ?? err}`;
    Object.assign(state, { screen: err?.dbFile ? 'damaged' : 'fatal', cached: null });
  }
}

/** window.satori (src/agent.js): the same app for agents (see /llms.txt). */
window.satori = createAgent({
  DEFAULTS, VERSION, actions, addWallet, adminAction, backupOf, baseAction, centralStatus, centralUuid, connectTo,
  dayDetail, detailOf, devFeeAction, exclusive, finishUpdate, go, listModels, lock, marketAction, nameWallet, orderWallets,
  backupFile, exportModels, importModels, nowS, playCalls, pollNow, setServicePaused, readAdmin, readDevFee, readPoolNow, readRewardNow, readRoles, readSafe, refreshBase, refreshNostr,
  relinkWallet, removeWallet, restoreKeys, retrainOf, roleAction, safeAction, session, setAsideDb, importAgain,
  setBaseSettings, setCentral, setAliasFor, setPool, setReward, setSubscribed, setup, since, switchWallet, theSafe, unlock, walletOps,
  work, leaveWorkerPool, deriveSubWallets, useSubWallet, resetPassphrase, checkEvrmore,
  runDaily, setDaily, dailyStatus: daily.status,
  get activity() { return activity; },
  get base() { return base; },
  get db() { return db; },
  get foundWallets() { return foundWallets; },
  set foundWallets(v) { foundWallets = v; },
  get nostr() { return nostr; },
  get retrain() { return retrain; },
  get trainer() { return trainer; },
  get wallets() { return wallets; },
});

pageUp = boot();
