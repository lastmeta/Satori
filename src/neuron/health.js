// Home's answer to "is my neuron predicting every day on its own, and is
// anything broken?" (docs/design/health.md): the activity log and the current
// state in, one object out. Pure: the UI and window.satori.health() draw the same.
import { FIXABLE_SKIPS } from './skip.js';
import { POLL_EVERY_S } from './index.js';
import { leading, workText, HERO } from './work.js';
import { nextStep } from './play.js';
import { SERVICE_STAKE } from '../central/index.js';
import { here, dataLost, runsDaily } from '../ui/phone.js';

export const CADENCE_S = POLL_EVERY_S; // 11 h, Lite's
export const GRACE_S = 3600;
export const WINDOW_S = CADENCE_S + GRACE_S; // open time a good cycle may take after the last one
export const FIRST_S = GRACE_S; // … and the first one (it polls at once)
export const HEARTBEAT_S = 300;
export const SLEEP_S = 900; // a heartbeat this late: the page did not run (closed, asleep, frozen)
export const KEEP_S = 90 * 86400;
export const RELAY_GRACE_S = 600; // a relay reconnecting counts as up this long (its backoff reaches 5 min)
export const DAYS = 30;
export const PHONE_DAYS = 14; // of them, what a phone's strip shows (src/ui/home.js) and the reminder's offer looks at
export const FEED = 20;
export const NOTICE_S = 86400; // an address change is noted on Home this long

/**
 * Each reason's level, highest first (docs/design/health.md#reasons-in-priority-order). bad and warn: something is
 * wrong for predicting or earning (red, amber); idle: a calm state (starting, catching up), green on Home; advice:
 * nothing is wrong, a suggestion for the card only, never the status, the tone or the line; note: words on its
 * channel's chip only (grey: a channel not used), no card. The status is the worst bad, warn or idle; the card is the
 * first with an action, so advice only when no warn or bad has one.
 */
export const LEVEL = {
  'db-error': 'bad', 'login-refused': 'bad', 'central-failing': 'bad', 'central-overdue': 'bad', 'base-failing': 'bad',
  'stake-out-of-sync': 'bad', 'relays-down': 'bad',
  'central-failed': 'warn', 'wallet-mismatch': 'warn', 'not-registered': 'warn', 'gas-low': 'warn', 'base-skipped': 'warn',
  'base-stuck': 'warn', 'base-unreachable': 'warn',
  'central-paused': 'idle', asleep: 'idle', starting: 'idle',
  backup: 'advice', reminder: 'advice', 'next-step': 'advice', stake: 'advice', 'staked-elsewhere': 'advice', install: 'advice', 'relay-down': 'advice',
  'base-unused-unreachable': 'note',
};
export const PRIORITY = Object.keys(LEVEL);
const FRESH_LINK = ' Link this wallet: it signs a fresh link, and the Satori Service pays it.';

/** The engine's refusals a batch's simulate names (SatoriEngine.sol predictMultipleWithPayloads), in a few words. */
const REFUSED = {
  DuplicatePrediction: 'already predicted this round', AlreadyPredicted: 'already predicted this round',
  StaleValue: 'no new value since the last prediction', EmptyStream: 'the stream has no values yet',
  StreamPullFailed: "the stream's source did not answer", Delegated: 'the alias has staked its own power elsewhere',
  ZeroBalance: 'no prediction power yet (the stake may not show on the chain yet)', UnknownStream: 'the game has no stream',
};
/** A check's skip, with each game left out and why: 'no game passes … (Sentiment stream 1: already predicted this round)'. */
export function skipText(check) {
  const why = (check?.dropped ?? []).map((g) => `${g.named ? 'Sentiment stream' : 'stream'} ${g.streamId}: ${
    REFUSED[g.error] ?? (g.error ? `the contract refused it, ${g.error}` : 'refused')}`);
  return why.length ? `${check.skipped} (${why.join('; ')})` : check?.skipped ?? '';
}

// ── times in a few words ──
const M = 60;
const H = 3600;
const D = 86400;
const round = (x) => Math.max(1, Math.round(x));
/** 'just now', '5 min ago', '2 h ago', '3 d ago' */
export function fmtAgo(s) {
  if (s < M) return 'just now';
  if (s < H) return `${Math.floor(s / M)} min ago`;
  if (s < D) return `${Math.floor(s / H)} h ago`;
  return `${Math.floor(s / D)} d ago`;
}
/** 'soon' (due: the catch-up pass runs it), 'in 12 min', 'in 9 h' */
export function fmtIn(s) {
  if (s <= 0) return 'soon';
  if (s < H) return `in ${Math.ceil(s / M)} min`;
  if (s < D) return `in ${Math.round(s / H)} h`;
  return `in ${Math.round(s / D)} d`;
}
/** '45 min', '13 h', '3 days' (short: '3 d') */
export function fmtDur(s, short = false) {
  if (s < H) return `${round(s / M)} min`;
  if (s < D) return `${round(s / H)} h`;
  const n = round(s / D);
  return short ? `${n} d` : `${n} day${n === 1 ? '' : 's'}`;
}

// ── the log ──

/** A central cycle with no error that had central take predictions, or had nothing to send. */
export const isGood = (r) => r.kind === 'central' && !r.data?.error && !(r.data?.sent > 0 && !(r.data?.accepted > 0));
const isFailed = (r) => r.kind === 'central' && !isGood(r);
const end = (r) => r.until ?? r.at;

/** The sessions ([at, until]) from the `open` rows, oldest first; the last one runs to `now`. */
export function sessionsOf(rows, now) {
  const opens = rows.filter((r) => r.kind === 'open');
  return opens.map((r, i) => ({ at: r.at, until: i === opens.length - 1 ? Math.max(now, end(r)) : end(r) }));
}

/** Seconds the app ran between `from` and `to`. */
export function openTime(sessions, from, to) {
  return sessions.reduce((n, s) => n + Math.max(0, Math.min(s.until, to) - Math.max(s.at, from)), 0);
}

/**
 * Whether a session starting at `at` missed work: the poll due after the last good cycle (+ 11 h) came while
 * nothing ran. gap: how long nothing ran before `at` (null before the first session).
 */
export function missedBy(rows, at) {
  const before = rows.filter((r) => r.at < at);
  const sessions = before.filter((r) => r.kind === 'open').map((r) => ({ at: r.at, until: end(r) }));
  const gap = sessions.length ? at - sessions.at(-1).until : null;
  const good = before.filter(isGood).at(-1);
  if (!good) return { missed: false, gap };
  const due = good.at + CADENCE_S;
  return { missed: due < at && !sessions.some((s) => s.at <= due && due <= s.until), gap };
}

// ── the reasons (docs/design/health.md#reasons-in-priority-order) ──

/**
 * What a failed cycle's row says failed, in words and as the chip says it: central refused the login, was not reached
 * at all (a network error, a timeout), took none of a batch or refused it (sending), or answered the poll with an error.
 */
function failedWhat(d) {
  if (d.login) return ['Login refused', 'Login refused'];
  if (d.unreachable) return ["Couldn't reach the Satori Service", 'Unreachable'];
  if (d.sent > 0) return ['Sending failed', 'Sending failed'];
  return ['The poll failed', 'Poll failed'];
}

const go = (tab, section) => (section ? { do: 'go', tab, section } : { do: 'go', tab });
const reason = (id, channel, o) => ({ id, status: LEVEL[id], channel, ...o });

function centralReasons({ now, rows, sessions, central, work }) {
  const out = [];
  const cycles = rows.filter((r) => r.kind === 'central');
  const last = cycles.at(-1);
  const lastGood = cycles.filter(isGood).at(-1);
  const failed = !!last && isFailed(last);
  const next = fmtIn((central?.nextPoll ?? now) - now);
  // "now" only while central's work runs (the poll, or its sign-in before it): a poll that is due with nothing running
  // (a timer that slept with the device) is "soon", until the catch-up pass runs it
  const atOnce = !!central?.polling || !!work?.central;
  // open time with nothing good: red once failures (or no tries) span a real cycle, not after two quick failures
  const since = lastGood?.at ?? sessions[0]?.at;
  const ran = since == null ? 0 : openTime(sessions, since, now);
  const overdue = ran > (lastGood ? WINDOW_S : FIRST_S);

  // the person's choice: nothing about the Satori Service is wrong or late while it lasts
  if (central?.paused) {
    return { out: [reason('central-paused', 'network', { line: 'Predictions to the Satori Service are paused.', chip: 'Paused' })], lastGood, title: 'Service paused' };
  }

  if (failed) {
    const d = last.data;
    const err = d.error ?? `The Satori Service took none of ${d.sent} predictions`;
    const [what, chip] = failedWhat(d);
    if (d.local) {
      out.push(reason('db-error', 'network', { line: 'The database failed.', chip: 'Database error',
        text: `Saving or forecasting failed: ${err}. Reload Satori; your keys are safe.`, button: 'Reload', act: { do: 'reload' } }));
    } else if (d.login) {
      out.push(reason('login-refused', 'network', { line: "The Satori Service refused this app's login.", chip: 'Login refused',
        text: "The Satori Service rejects this app's login. Check its address on the Service page.", button: 'Open Service', act: go('service', 'central') }));
    } else if (overdue) {
      out.push(reason('central-failing', 'network', { line: `Nothing sent for ${fmtDur(ran)}: ${what[0].toLowerCase()}${what.slice(1)}.`, chip,
        text: `${err}. Nothing went out for ${fmtDur(ran)} while Satori was open. It keeps trying; try now, or check the Satori Service's address in Settings.`,
        button: 'Try again', act: { do: 'poll' } }));
    } else {
      out.push(reason('central-failed', 'network', { line: `${what}; ${central?.polling ? 'trying again now…' : `next try ${next}.`}`, chip,
        text: `${err}. It tries again ${next}; try now if something was fixed.`, button: 'Try again', act: { do: 'poll' } }));
    }
  }
  if (overdue && !out.some((r) => r.id === 'central-failing')) {
    out.push(reason('central-overdue', 'network', { line: `Nothing sent for ${fmtDur(ran)}.`, chip: `Nothing sent for ${fmtDur(ran)}`,
      text: `No predictions went out for ${fmtDur(ran)} while Satori was open. Try a poll now.`, button: 'Poll now', act: { do: 'poll' } }));
  }

  // register's wallet_address: 'other' or 'none'; false (it pays this wallet) and null (this central does not say) are fine
  const reg = central?.registration;
  if (reg?.ok && reg.walletMismatch) {
    const other = reg.walletMismatch === 'other';
    const refused = reg.walletLinkError ? ` It refused the wallet's link: ${reg.walletLinkError}.` : '';
    out.push(reason('wallet-mismatch', 'network', { chip: other ? 'Wallet mismatch' : 'Wallet not linked',
      line: other ? "The Satori Service pays this wallet's rewards to another address." : 'The Satori Service has no wallet linked to this app.',
      text: `${other ? `The Satori Service pays this wallet's rewards to a different Base address, ${reg.wallet_address}, not this wallet's ${reg.wallet}.`
        : 'The Satori Service has no wallet linked to this app, so it has no Base address to pay its rewards to.'}${refused}${FRESH_LINK}`,
      button: 'Link this wallet', act: { do: 'relink' } }));
  }
  if (reg && !reg.ok) {
    out.push(reason('not-registered', 'network', { line: "The Satori Service didn't register this app.", chip: 'Not registered',
      text: `Registering with the Satori Service failed: ${reg.error}. It registers again before each poll until it succeeds.`,
      button: 'Try again', act: { do: 'poll' } }));
  }

  // was asleep: the latest session that missed work, until the next normal cycle (the second good one after it)
  const woke = rows.filter((r) => r.kind === 'open' && r.data?.missed).at(-1);
  const after = woke ? cycles.filter((r) => isGood(r) && r.at >= woke.at) : [];
  if (woke && after.length < 2) {
    const caught = after[0];
    const catching = atOnce ? 'Catching up now…' : `Catching up ${next}`;
    // not how long it was closed (it once read 3 h for a night); waiting, a Check in now on the hero
    out.push(reason('asleep', 'network', {
      line: caught ? `Caught up ${fmtAgo(now - caught.at)}.` : `${catching}${atOnce ? '' : '.'}`,
      chip: caught ? null : catching, checkIn: !caught && !atOnce }));
  }
  if (!lastGood && !failed && !overdue) {
    out.push(reason('starting', 'network', { line: atOnce ? 'Getting its first predictions…' : `First predictions ${next}.`,
      chip: atOnce ? 'First poll now…' : `First poll ${next}` }));
  }
  // central's part of the title, from the log, whichever reason leads (failing: a bad one above); healthOf adds Base's
  const title = out.some((r) => r.status === 'bad') ? 'Not predicting' : !lastGood ? 'Starting'
    : woke && !after.length ? 'Was asleep' : 'Predicting';
  return { out, lastGood, title };
}

function baseReasons({ rows, base }) {
  const out = [];
  if (!base) return out;
  const d = base.wallet?.staked;
  // in use: staked with this neuron, or a batch went out before (the stake may not be read: the RPC down since load)
  const inUse = d === 'alias' || !!base.lastBatch;
  const lastRow = rows.filter((r) => r.kind === 'base').at(-1);
  const repeated = lastRow?.level === 'bad' && lastRow.count >= 2;
  const check = base.lastCheck;
  const failingErr = base.error || check?.error;
  if (failingErr && !inUse) {
    // not used: nothing to predict or earn there, so a note on its chip (grey), never Home's colour (the review, 2026-10-19)
    out.push(reason('base-unused-unreachable', 'contract', { chip: 'Unreachable', // unused, its check fails only on the RPC
      line: `Can't reach Base: ${failingErr}. Not staked, so nothing is lost; the Wallet works once it answers.` }));
  } else if (failingErr) {
    if (repeated) {
      out.push(reason('base-failing', 'contract', { line: `The Satori contract batch failed ${lastRow.count} times.`, chip: `Failed ${lastRow.count} times`,
        text: `${failingErr}. Check the Base RPC in Settings.`, button: 'Open Settings', act: go('settings', 'base') }));
    } else {
      out.push(reason('base-unreachable', 'contract', { line: base.error ? "Can't reach Base." : 'The Satori contract batch failed.',
        chip: base.error ? 'Unreachable' : 'Batch failed', text: `${failingErr}. Check the Base RPC in Settings.`,
        button: 'Open Settings', act: go('settings', 'base') }));
    }
  }
  // a batch sent and not mined for STUCK_S: sent again with a higher fee (base.js), or waiting under the max fee
  const stuck = base.pendingBatch?.stuck;
  if (stuck) {
    out.push(stuck.ceiling
      ? reason('base-stuck', 'contract', { line: 'The Satori contract batch is stuck.', chip: 'Batch stuck',
        text: `The Satori contract batch is stuck: a higher fee (${stuck.fee} gwei) would pass the max fee (${stuck.max} gwei), so it waits. `
          + 'Raise the max fee in Settings.', button: 'Open Settings', act: go('settings', 'base') })
      : reason('base-stuck', 'contract', { line: 'The Satori contract batch is stuck; retrying with a higher fee.', chip: 'Batch stuck',
        text: `The Satori contract batch was not mined for 10 min, so it was sent again with a higher fee (${stuck.fee} gwei), within the max fee. `
          + 'It keeps checking.' }));
  }
  if (base.error || !base.config) return out;
  // advice: the card offers it; the chip keeps the plain "Not staked" (off)
  if (d === 'none' && Number(base.wallet.satori) >= 1) { // the contract takes 1 SATORI (contractflow.js): under it, next-step
    out.push(reason('stake', 'contract', { text: 'Stake with this app to earn on the Satori contract.', button: 'Stake', act: { do: 'stake' } }));
  }
  // staked with another address (another app's alias: a new phone, a restore): Stake moves it here in one step
  if (d === 'other') {
    out.push(reason('staked-elsewhere', 'contract', { text: "Your wallet is staked with another address, so this app doesn't send "
      + 'its predictions to the Satori contract. Stake with this app to move the stake here.', button: 'Stake here', act: { do: 'stake' } }));
  }
  // the wallet is the alias's only staker, and its SATORI is more than the power booked: unstaking underflows until the fix
  if (d === 'alias' && base.wallet?.inSync === false) {
    out.push(reason('stake-out-of-sync', 'contract', { line: 'Staking is out of sync.', chip: 'Out of sync',
      text: "Unstaking will fail until the contract fix. Don't add SATORI to the wallet." }));
  }
  if (d === 'alias' && base.alias?.lowEth) {
    const n = base.alias.batchesLeft;
    out.push(reason('gas-low', 'contract', { line: 'Gas for the daily batch is running low.', chip: `Gas: ${n} batch${n === 1 ? '' : 'es'}`,
      text: `The app has gas for about ${n} daily batch${n === 1 ? '' : 'es'}. Send a little Base ETH to its alias, on the Wallet tab.`,
      button: 'Add gas', act: go('wallet') }));
  }
  if (d === 'alias' && check?.skipped && FIXABLE_SKIPS.has(check.skip) && (check.round == null || check.round === base.round)) {
    const why = check.skipped.split(':')[0];
    const gas = why.startsWith('gas');
    out.push(reason('base-skipped', 'contract', { line: 'The Satori contract batch was skipped.', chip: `Skipped: ${why}`,
      text: gas ? `Satori contract batch skipped: ${check.skipped}.` : `Satori contract batch skipped: ${skipText(check)}. The next check tries again.`,
      button: gas ? 'Open Settings' : 'Open Wallet',
      act: gas ? go('settings', 'base') : go('wallet') }));
  }
  return out;
}

/**
 * A relay that is down: not open for RELAY_GRACE_S (its reconnects get that long; downSince, ms, from src/nostr/relay.js).
 * One not asked to connect yet (closed, no downSince: the page just loaded) is starting, not down (no red
 * flash at load). A blocked one (ws:// on an https page) is neither down nor counted.
 */
const relayDown = (r, now) => r.state !== 'open' && r.downSince != null && now - r.downSince / 1000 >= RELAY_GRACE_S;
/** The relays that count: not blocked (ws:// on an https page can never open there). */
export const usableRelays = (nostr) => (nostr?.relays ?? []).filter((r) => r.state !== 'blocked');

function networkReasons({ nostr, now }) {
  const out = [];
  if (!nostr?.subscriptions?.length) return out;
  const relays = usableRelays(nostr);
  const down = relays.filter((r) => relayDown(r, now));
  // none usable: every one blocked is down for good; none listed yet is the page starting
  if (relays.length ? down.length === relays.length : nostr.relays?.length > 0) {
    out.push(reason('relays-down', 'relays', { line: 'Every relay is down.', chip: 'Relays down',
      text: "No relay is connected, so subscribed streams aren't predicted. Check the relays in Settings.",
      button: 'Open Settings', act: go('settings', 'relays') }));
  } else if (down.length) {
    out.push(reason('relay-down', 'relays', { chip: `${down.length} of ${relays.length} relays down`,
      text: `${down.map((r) => r.url).join(', ')} not connected; it keeps retrying. Check the relays in Settings.`,
      button: 'Open Settings', act: go('settings', 'relays') }));
  }
  return out;
}

// ── the next step ──
export const NEXT_STEP_DAYS = 3; // shown from the third day the app was opened; Not now puts it away this long
/** n SATORI in dollars at `price` (USDC per SATORI), as the card says it: ' (about $0.18 today)', '' unknown. */
const dollars = (n, price, today = '') => {
  if (!(price > 0)) return '';
  const d = n * price;
  return ` (about $${d < 10 ? d.toFixed(2) : Math.round(d).toLocaleString('en-US')}${today})`;
};
/**
 * Under 1 SATORI: what each reward needs, its price beside it when known (most assume
 * crypto is dear), and that the contract's is earned staked with this app (the SATORI stays in the wallet:
 * delegatePredictionPower) or by hand, the Satori Service's by holding.
 */
const satoriText = ({ price, play }) => 'Your wallet holds under 1 SATORI, so its predictions earn no rewards yet. '
  + `Hold 1 SATORI or more${dollars(1, price, ' today')} ${play === 'manual' ? 'and play the game to earn on the Satori contract.'
    : 'and stake it with this app to earn on the Satori contract: staked, it stays in your wallet.'} `
  + `Hold ${SERVICE_STAKE} or more${dollars(SERVICE_STAKE, price)} to earn on the Satori Service too.`;
const NEXT_STEP = {
  satori: [satoriText, 'Get SATORI', 'receive'],
  eth: ['To earn more, let this app predict for you each day. The first step: add a little Base ETH to your wallet.', 'Open Wallet', 'receive'],
  gas: ['To earn more, preload a little gas: this app spends it to stake and to send your predictions each day.', 'Preload gas', 'preload'],
  auto: ["To earn more without playing every day, turn on Automatic: this app sends your predictions each day on its own.", 'Turn on Automatic', 'auto'],
};
/**
 * A helpful nudge, as advice: someone who keeps opening the app but whose contract predictions aren't automatic yet
 * may not know what's missing. The first step (nextStep, src/ui/contractflow.js), its button, and Not now (away
 * NEXT_STEP_DAYS, then back while the step is still missing). Under 1 SATORI it says so from the first day, as the
 * Stake card does Stake.
 */
function nextStepReason({ base, days, dismissed, now }) {
  const id = nextStep(base);
  const step = NEXT_STEP[id];
  if (!step || (id !== 'satori' && days.filter((d) => d.ran).length < NEXT_STEP_DAYS)
    || (dismissed != null && now - dismissed < NEXT_STEP_DAYS * 86400)) return [];
  const [text, button, act] = step;
  return [reason('next-step', 'contract', { text: typeof text === 'function' ? text(base) : text, button, act: { do: act }, dismiss: 'Not now' })];
}

/** How each browser without an install prompt adds Satori (docs/design/pwa.md#install): the card's words. */
const STARTS_EMPTY = 'The added app starts empty: set it up there, or restore it from your 24 words.';
export const ADD_TO = {
  ios: `Add it to your Home Screen (Share › Add to Home Screen): it opens on its own screen and keeps your keys. ${STARTS_EMPTY}`,
  mac: `Add it to the Dock (File › Add to Dock): it opens in its own window and keeps your keys. ${STARTS_EMPTY}`,
  android: "Add it to your Home screen (the browser's menu › Add app to Home screen): it opens in its own window.",
};

/**
 * Install, as advice, once (docs/design/pwa.md#install): wherever this browser can add Satori (its prompt, or the
 * steps where it has none) and it is not installed, until the person installs it or puts the card away (Not now,
 * Got it: installDismissed, kept on this device).
 */
function installReason({ app, installDismissed }) {
  if (!app || app.installed || installDismissed) return [];
  if (app.canInstall) {
    return [reason('install', null, { text: 'Install it: it opens in its own window, and keeps your keys.',
      button: 'Install', act: { do: 'install' }, dismiss: 'Not now' })];
  }
  if (ADD_TO[app.addTo]) return [reason('install', null, { text: ADD_TO[app.addTo], button: 'Got it', act: { do: 'dismiss' } })];
  return [];
}

/** What the daily reminder does, however the app plays and whatever is staked (src/pwa/wake.js): Settings' words and the Home card's. */
export const REMINDS = "Satori sends today's predictions if it can, or reminds you to open it.";

/**
 * The daily reminder, as advice, for someone who missed a day (docs/design/push.md): a day of the last PHONE_DAYS (what
 * every strip shows, a phone's too) the app never ran ('closed' and not `ran`: a closed day that ran had nothing due), a
 * browser that can take the reminder, the reminder off, and no phone app running the day itself. Till it is turned on, or
 * put away on this device (Not now).
 */
function reminderReason({ days, reminder, reminderDismissed }) {
  if (!reminder?.supported || reminder.on || reminderDismissed || runsDaily() || !days.slice(-PHONE_DAYS).some((d) => d.code === 'closed' && !d.ran)) return [];
  return [reason('reminder', null, { text: `Missed a day? Each day at this time, ${REMINDS}`,
    button: 'Turn on reminder', act: { do: 'remind' }, dismiss: 'Not now' })];
}

// ── the tone: the colour Home shows (docs/design/health.md#the-tone) ──

/**
 * warn and bad win; else green: 'critical' (vivid: closing now would lose work), 'working' (regular), or 'idle' (sky:
 * all good, waiting for the next cycle). Never gray: starting and catching up are working. ('off', gray, is only a
 * channel deliberately not used.)
 */
export const toneOf = (status, work) => (status === 'warn' || status === 'bad' ? status
  : work ? (work.critical ? 'critical' : 'working') : 'idle');

/**
 * The channels, by the words people see (docs/words.md): `network` the Satori Service (central, free to
 * submit to), `contract` the Satori contract (Base, uses gas), `relays` the Satori Network (Nostr). Each one's work:
 * central's poll; the batch and the wallet's actions; discover and subscribe. TRAFFIC: each one's traffic channel
 * (src/traffic.js keeps the code's names).
 */
const CHANNEL_WORK = { network: ['central'], contract: ['base', 'stake', 'unstake', 'claim', 'send'], relays: ['discover', 'subscribe', 'watch'] };
export const TRAFFIC = { network: 'central', contract: 'base', relays: 'network' };
/** A traffic channel's chip (src/traffic.js's name → the channel's). */
export const CHIP_OF = Object.fromEntries(Object.entries(TRAFFIC).map(([chip, t]) => [t, chip]));

// ── the channels (chips) ──

/** The last good cycle in a few words: what central took, or, with nothing to send, up to date (never "0 sent"). */
const sentText = (lg, now, next) => (lg.data.accepted > 0 ? `${lg.data.accepted} sent ${fmtAgo(now - lg.at)}` : `Up to date · next ${next}`);

function chips({ now, next, reasons, lastGood, base, nostr, traffic, work = {} }) {
  const top = (channel) => reasons.find((r) => r.channel === channel && r.chip);
  // the chip: no next time, just up to date (the hero's line says when)
  const sent = !lastGood ? '–' : lastGood.data.accepted > 0 ? sentText(lastGood, now, next) : 'Up to date';
  const c = top('network');
  const central = c ? { state: c.status, text: c.chip, off: c.id === 'central-paused' } : { state: lastGood ? 'ok' : 'idle', text: sent };

  const b = top('contract');
  let baseChip;
  if (b) baseChip = { state: b.status, text: b.chip, off: b.status === 'note' }; // a note: a channel not used, grey
  else if (!base?.config) baseChip = { state: 'idle', text: 'Connecting…', busy: true };
  else if (base.play === 'manual' && base.wallet?.staked !== 'other') { // the Game tab sends, staked or not: green once played this round
    baseChip = base.lastPlay?.round === base.round || base.lastBatch?.round === base.round ? { state: 'ok', text: 'Played today' }
      : { state: 'idle', text: 'Not played today', off: true };
  }
  else if (base.wallet?.staked === 'other') baseChip = { state: 'idle', text: 'Staked elsewhere', off: true };
  else if (base.wallet?.staked !== 'alias') baseChip = { state: 'idle', text: 'Not staked', off: true };
  else if (!(Number(base.alias?.power) > 0)) baseChip = { state: 'idle', text: 'No SATORI staked', off: true };
  else if (base.lastBatch?.round === base.round) baseChip = { state: 'ok', text: `Round ${base.round} sent` };
  else baseChip = { state: 'ok', text: base.checking ? 'Sending…' : `Round ${base.round} due` };

  const n = top('relays');
  // watching prediction streams (the track record, docs/design/track-record.md#home) is use of the relays, but predicts
  // nothing: "Watching 112", and with every relay down the chip alone says so (no reason: the hero is the predicting's)
  const watched = nostr?.watching?.streams ?? 0;
  const allDown = () => { const r = usableRelays(nostr); return r.length ? r.every((x) => relayDown(x, now)) : nostr.relays?.length > 0; };
  const relays = n ? { state: n.status, text: n.chip }
    : nostr?.subscriptions?.length ? { state: 'ok', text: `${usableRelays(nostr).length} relay${usableRelays(nostr).length === 1 ? '' : 's'}` }
      : watched > 0 ? (allDown() ? { state: 'warn', text: 'Relays down' } : { state: 'ok', text: `Watching ${watched}` })
        : { state: 'idle', text: 'No streams', off: true };
  // the tone: warn and bad as they are; working (its channel has work in progress, or is connecting); off (deliberately
  // not used: Base not staked here, no stream subscribed); else idle (sky: healthy, waiting). Advice is calm: its
  // words, a green tone.
  const toned = (key, { off, busy, ...chip }) => {
    const working = busy || CHANNEL_WORK[key].some((t) => work[t]);
    const tone = chip.state === 'warn' || chip.state === 'bad' ? chip.state : working ? 'working' : off ? 'off' : 'idle';
    return { state: chip.state, tone, text: chip.text, ...(traffic ? { lastTraffic: traffic[TRAFFIC[key]] ?? null } : {}) }; // ms; the glow's
  };
  return { network: toned('network', central), contract: toned('contract', baseChip), relays: toned('relays', relays) };
}

// ── the day strip ──

const isoDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** What a row says about a channel: ['network' | 'contract' | 'relays', 'ok' | 'fail'], or null. */
function outcome(r) {
  if (r.kind === 'central') return ['network', isGood(r) ? 'ok' : 'fail'];
  if (r.kind === 'base') {
    if (r.data?.unused) return null; // the contract not used: its RPC's trouble is no failure (docs/design/health.md#the-day-strip)
    return r.level === 'ok' ? ['contract', 'ok'] : r.level === 'bad' || r.level === 'warn' ? ['contract', 'fail'] : null;
  }
  if (r.kind === 'nostr') return ['relays', 'ok'];
  if (r.kind === 'error') return [r.data?.where === 'nostr' ? 'relays' : 'network', 'fail'];
  return null;
}

/** A half of a day: ok (it worked at least once that day), error (it only failed), none. */
const halfOf = (ok, fail) => (ok ? 'ok' : fail ? 'error' : 'none');

/**
 * The last `n` local days, oldest first: { date, code: full | part | error | closed | before, ran, today, network,
 * contract }. `before`: the day ended before the neuron began, its first session or `since` (the keys' creation, the
 * log's first session) when earlier. network and contract: each a half of the day's cell (halfOf): the Satori
 * Service's scoring off-chain, the Satori contract's on-chain (a batch sent, or the game played by hand, `played`:
 * its last Submit's time, with nothing to send too). A skipped check is no failure: only an error is.
 */
export function daysOf(rows, now, since = null, n = DAYS, played = null) {
  const sessions = sessionsOf(rows, now);
  const known = [since, sessions[0]?.at].filter(Number.isFinite);
  const born = known.length ? Math.min(...known) : -Infinity; // nothing known: no day is before
  const today = new Date(now * 1000);
  today.setHours(0, 0, 0, 0);
  const out = [];
  for (let k = n - 1; k >= 0; k--) {
    const start = new Date(today);
    start.setDate(today.getDate() - k);
    const stop = new Date(start);
    stop.setDate(start.getDate() + 1);
    const [a, b] = [start.getTime() / 1000, stop.getTime() / 1000];
    const ok = new Set();
    const fail = new Set();
    for (const r of rows) {
      const o = outcome(r);
      if (o && r.at < b && end(r) >= a) (o[1] === 'ok' ? ok : fail).add(o[0]);
    }
    const code = ok.size ? ([...fail].every((c) => ok.has(c)) ? 'full' : 'part') : fail.size ? 'error' : b <= born ? 'before' : 'closed';
    const byHand = (played != null && played >= a && played < b) || rows.some((r) => r.kind === 'wallet' && r.data?.action === 'play' && r.at >= a && r.at < b);
    const baseFailed = rows.some((r) => r.kind === 'base' && r.level === 'bad' && !r.data?.unused && r.at < b && end(r) >= a);
    out.push({ date: isoDay(start), code, ran: sessions.some((s) => s.at < b && s.until >= a), today: k === 0,
      network: halfOf(ok.has('network'), fail.has('network')), contract: halfOf(ok.has('contract') || byHand, baseFailed) });
  }
  return out;
}

// ── the feed ──

const times = (r) => (r.count > 1 ? ` (×${r.count})` : '');
/**
 * An address change in words: 'Satori Service address changed to https://…', 'Base RPC changed to the default,
 * https://…', 'Reward address set to 0x…' (the whole address: a swap is seen), 'Reward address cleared: …'.
 */
const settingText = (d) => {
  if (d.what === 'reward') return d.to ? `Reward address set to ${d.to}` : 'Reward address cleared: rewards go to your wallet';
  const to = d.to || (d.default ? `the default, ${d.default}` : 'the default');
  return d.what === 'rpc' ? `Base RPC changed to ${to}` : `Satori Service address changed to ${to}`;
};
const games = (n) => `${n} game${n === 1 ? '' : 's'}`;

function feedText(r) {
  const d = r.data ?? {};
  switch (r.kind) {
    case 'open': return d.missed ? 'Satori was closed' : null;
    case 'central':
      if (d.local) return `Saving or forecasting failed: ${d.error}`;
      if (d.login) return `The Satori Service refused the login: ${d.error}`;
      if (d.error) return `${d.sent > 0 ? 'The Satori Service refused the batch' : 'The poll failed'}: ${d.error}`;
      if (d.sent > 0 && !(d.accepted > 0)) return `The Satori Service took none of ${d.sent} predictions`;
      if (d.caughtUp != null) return `Caught up after being closed: ${d.accepted > 0 ? `sent ${d.accepted} predictions` : 'up to date'}`;
      return d.accepted > 0 ? `Sent ${d.accepted} predictions to the Satori Service` : 'Checked the Satori Service: up to date';
    case 'history': return d.error ? `History not loaded: ${d.error}` : `History loaded for ${d.streams} streams`;
    case 'base':
      if (d.error && d.unused) return `Couldn't reach the Satori contract (not staked): ${d.error}${times(r)}`;
      if (d.error) return `Satori contract batch failed: ${d.error}${times(r)}`;
      if (d.stuck) {
        return `Satori contract batch stuck: ${d.stuck.ceiling ? `a higher fee (${d.stuck.fee} gwei) would pass the max fee`
          : `sent again with a higher fee (${d.stuck.fee} gwei)`}${times(r)}`;
      }
      if (d.skipped) return `Satori contract batch skipped: ${d.skipped.split(':')[0]}${times(r)}`;
      return `Satori contract batch for round ${d.round}: ${games(d.games?.length ?? 0)}`;
    case 'nostr': return `Published ${d.published} forecast${d.published === 1 ? '' : 's'} to the Satori Network`;
    case 'wallet': return d.text;
    case 'setting': return settingText(d);
    case 'config': return `The Satori Service's contract addresses differ from the app's (${(d.keys ?? []).join(', ')}): the app's are used${times(r)}`;
    case 'error': return `${d.where === 'nostr' ? 'A relay forecast failed' : 'Something failed'}: ${d.message}`;
    default: return null;
  }
}

/**
 * The log, newest first (by when each happened: a cycle is logged when it ends, at its start), `n` rows. A catch-up
 * cycle's row says the app was closed, so the sessions that missed work before it have none of their own.
 */
export function feedOf(rows, n = FEED) {
  const out = [];
  const sorted = rows.map((r, i) => [r, i]).sort(([a, i], [b, j]) => b.at - a.at || j - i).map(([r]) => r);
  let caughtUp = false; // the next cycle after this row was a catch-up
  for (const r of sorted) {
    if (out.length >= n) break;
    if (r.kind === 'central') caughtUp = r.data?.caughtUp != null;
    else if (r.kind === 'open' && caughtUp) continue;
    const text = feedText(r);
    if (text) out.push({ at: r.at, level: r.level, text });
  }
  return out;
}

/**
 * The address changes of the last 24 h, newest first: Home's quiet notes and health().notices (the security review,
 * 2026-10-19: a central or an RPC swapped by Settings or an agent is seen).
 */
export const noticesOf = (rows, now) => rows.filter((r) => r.kind === 'setting' && now - r.at < NOTICE_S)
  .sort((a, b) => b.at - a.at).map((r) => ({ at: r.at, what: r.data?.what, text: settingText(r.data ?? {}) }));

// ── it all ──

/**
 * @param {object} o
 * @param {number} o.now unix seconds
 * @param {object[]} o.rows the activity log, oldest first (db.activity)
 * @param {object} o.central status().central; o.base status().base; o.nostr status().nostr
 * @param {{persisted: boolean}|null} o.storage
 * @param {{installed: boolean, canInstall: boolean, addTo?: string|null}} o.app
 * @param {boolean} [o.installDismissed] the Install card was put away on this device (Not now, Got it)
 * @param {number|null} [o.nextStepDismissed] when the next step's card was put away (Not now), s
 * @param {{supported: boolean, on: boolean}} [o.reminder] the daily reminder, as src/pwa/push.js reads it (state.reminder)
 * @param {boolean} [o.reminderDismissed] its Home card was put away on this device (Not now)
 * @param {boolean} o.backedUp the wallet's words confirmed (meta.backup_at)
 * @param {boolean} [o.backupSkipped] Create's words left for Later or their check skipped (meta.backup_skipped_at): the card shows, storage kept or not
 * @param {number|null} o.since when the neuron began, if earlier than the rows show: the keys' creation, the log's first session
 * @param {{central, base, network}} [o.traffic] each traffic channel's last traffic, ms (src/traffic.js): channels[x].lastTraffic
 * @param {Object<string, object>} [o.work] the work in progress, { [task]: entry } (src/neuron/work.js): the tones, `work`
 * @returns {{status, tone, title, line, action, days, channels, feed, reasons, work, notices}}
 */
export function healthOf({ now, rows = [], central, base, nostr, storage, app, backedUp, backupSkipped = false, installDismissed = false, nextStepDismissed = null,
  reminder, reminderDismissed = false, since = null, traffic, work = {} }) {
  const sessions = sessionsOf(rows, now);
  const days = daysOf(rows, now, since, DAYS, base?.lastPlay?.at ?? null);
  const c = centralReasons({ now, rows, sessions, central, work });
  const reasons = [...c.out, ...baseReasons({ rows, base }), ...networkReasons({ nostr, now }), ...installReason({ app, installDismissed }),
    ...nextStepReason({ base, days, dismissed: nextStepDismissed, now }), ...reminderReason({ days, reminder, reminderDismissed })];
  if (!backedUp && (backupSkipped || storage?.persisted === false)) {
    reasons.push(reason('backup', null, { button: 'Back up', act: { do: 'backup' }, text: backupSkipped
      ? `Your wallet’s 24 words are not backed up yet. They are the only way to recover your wallet if ${dataLost()}.`
      : `${here('This browser', 'The phone')} may clear Satori’s storage, your keys with it. Back up your wallet’s 24 words.` }));
  }
  reasons.sort((a, b) => PRIORITY.indexOf(a.id) - PRIORITY.indexOf(b.id));
  const told = reasons.filter((r) => r.status !== 'advice' && r.status !== 'note'); // what the hero says: advice is the card's, a note the chip's
  const status = told[0]?.status ?? 'ok'; // the worst: PRIORITY is by level
  // The title: is the neuron predicting on the channels that pay? Central (Not predicting wins), and Base when it should
  // be predicting: staked with this neuron, or not read (its RPC down) after a batch went out. Nostr never moves it.
  const d = base?.wallet?.staked;
  const baseRed = (d === 'alias' || (d == null && !!base?.lastBatch)) && reasons.some((r) => r.id === 'base-failing'); // the batch fails
  const tone = toneOf(status, leading(work, HERO));
  // at rest and all good (sky): what it did, 'Predicted'; 'Predicting' while it works
  const title = baseRed && c.lastGood && c.title !== 'Not predicting' ? 'Partly predicting'
    : c.title === 'Predicting' && tone === 'idle' ? 'Predicted' : c.title;
  const top = told[0];
  const centralTop = told.find((r) => r.channel === 'network');

  let line;
  const lg = c.lastGood;
  const next = central?.polling ? 'now…' : fmtIn((central?.nextPoll ?? now) - now);
  if (!top) { // no reason but advice: a good cycle is in the log
    // under 1 SATORI the green says it too, not only the card below it
    const nothing = nextStep(base) === 'satori' ? ' · earning nothing yet' : '';
    line = lg.data.accepted > 0 ? `Sent ${lg.data.accepted} predictions ${fmtAgo(now - lg.at)}${nothing} · next ${next}` : sentText(lg, now, next);
  } else {
    line = top.channel === 'network' || centralTop ? top.line : `The Satori Service is fine. ${top.line}`;
  }

  // the card: the highest reason with words for it, most with a button (one without: what to know, nothing to press)
  const a = reasons.find((r) => r.text);
  const action = a ? { id: a.id, text: a.text, ...(a.act ? { button: a.button, ...a.act } : {}), ...(a.dismiss ? { dismiss: a.dismiss } : {}) } : null;
  const doing = leading(work);
  return {
    status, tone, title, line, action, checkIn: !!top?.checkIn,
    days,
    channels: chips({ now, next, reasons, lastGood: lg, base, nostr, traffic, work }),
    feed: feedOf(rows),
    reasons: reasons.map((r) => ({ id: r.id, status: r.status, channel: r.channel, text: r.text ?? r.line })),
    work: doing && { ...doing, text: workText(doing) },
    notices: noticesOf(rows, now),
  };
}
