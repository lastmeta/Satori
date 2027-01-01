# The daily push

[← OVERVIEW](OVERVIEW.md)

The app works only while its tab is open, and a phone
can't keep a web page running. Push messages are the web's way to wake it once
a day, as a setting the person turns on or off. Built 2026-10-27, both steps of
the proposal at once.

## What the platform allows

- **Web Push** (the Push API + the Notifications API): a server sends a
  message to the browser's push service (Google's FCM for Chrome, Apple's for
  Safari, Mozilla's for Firefox); the browser wakes the app's service worker
  with a `push` event, even when the app is closed.
- **A notification each time.** Chrome subscribes only with
  `userVisibleOnly: true`, and Safari requires it too: every push must show a
  notification, or the browser shows a generic one and may drop the
  subscription.
- **iPhone**: only for a web app added to the Home Screen (iOS 16.4+); not in a
  Safari tab. Android Chrome, desktop Chrome, Edge and Firefox: in a tab too.
- **Permission** is asked only on a tap (Safari refuses it otherwise).
- **A short wake.** The service worker runs until the promise passed to
  `event.waitUntil` settles, and browsers stop it after a few minutes at most.
  It can't start DuckDB ([runtime.md](../plans/runtime.md#periodic-background-sync)):
  no database, so no stored data, models or keys, unless the app copies what it
  needs into IndexedDB first.
- **A server** must send the messages: the VAPID key pair (RFC 8292), the
  subscriptions, a daily job. A message with a payload is encrypted to the
  subscription's keys (RFC 8291); ours have none.

## The setting

**Settings › This device › Daily reminder**: Off and On, off by default
(`src/ui/settings.js`, `src/pwa/push.js`). In a Satori phone app that runs the
daily job, the daily run's row is in its place ([daily.md](daily.md)).

Home offers it too, to someone who missed one of the last 14 days and has it off
([health.md](health.md#reasons-in-priority-order), `reminder`): **Turn on
reminder** there is On, as here; **Not now** puts the offer away on this device
(`localStorage` `satori-reminder-advice`).

<img src="../screenshots/home-reminder-phone-light.png" alt="Home after two missed days: the offer of the daily reminder, Turn on reminder and Not now" width="240"> <img src="../screenshots/home-reminder-phone-dark.png" alt="The same, dark" width="240">

- **On**: asks for notification permission, subscribes
  (`pushManager.subscribe`, `userVisibleOnly`, the server's VAPID key from
  `GET /push/key`) and sends the subscription with the **player** and the
  device's time zone. The player is whom the chain is asked about: the alias
  (it sends the batch, and plays the Game when staked with it), or the wallet
  when it plays the Game by hand itself (`sendsToday`, `src/neuron/play.js`).
  It is asked as the server is told, not at the press: the chain may answer
  while the permission prompt is open. By hand, while the chain has not said
  whose stake it is, the player is not known, and a guess never replaces the
  player the server has: only an On with none told yet tells the wallet, and
  the alias follows once the chain says so.
- **Off**: the server is told, the subscription dropped.
- The browser's subscription is the switch's truth. The server is told only
  what changes (not at each start): the player, when it
  changes (Stake, Unstake, Automatic or By hand: `followPlayer`), a
  subscription the browser replaces (the service worker's
  `pushsubscriptionchange`: the new one told with the same player, time zone
  and time, the old one dropped), and, where the chain cannot say it, that
  today is done (`followDay`; the [server's rule](#the-server)). What the server was told is kept in IndexedDB
  (`push-reminder`); the switch and its time are read from it and the
  subscription at start, with no request. The time zone is the one it was
  turned on in, until it is turned off and on again.
- **Can't**: the dev server (no service worker), a browser without the Push
  API: "This browser can't wake Satori with a notification."; a Safari tab on
  iPhone or iPad: "add Satori to the Home Screen first". Permission refused:
  "Notifications are blocked for this site…".
- Agents: `setReminder(on)`, `reminder()` ([llms.txt](../../public/llms.txt)).

## Remind me

The Game's Sent screen: **Remind me**, left of Dismiss, sets one notification
for when the player can predict again (`remindOnce`, `src/pwa/push.js`), the
daily reminder on or not. It asks for permission and subscribes if the browser
hasn't, then `POST /push/once {subscription, at}`; the button then says
"Reminder set" (IndexedDB `push-once`). At that time the server sends one push,
with no chain read, and the service worker shows its notification as for the
daily push ("Today's game is ready." by hand). One per subscription (a new one
replaces it); turning the daily reminder off drops it too. Agents: `remindMe()`.

## The server

`push/` (`server.mjs` around `push.mjs`; Node's own modules, no npm), the
container `satori-push` on central's box, on the docker network the app's
nginx is on; that nginx passes `/push/` to it (`deploy/nginx.conf`, resolved
per request, so the app serves whether it is up or not). Same origin: the CSP
needs nothing new.

- `GET /push/key`, `POST /push/subscribe {subscription, player, tz, minute?}`
  (→ `{ minute }`),
  `POST /push/unsubscribe {endpoint}` (its one-off too), `POST /push/once
  {subscription, at}` (unix seconds, within 2 days; kept in `once.json`, sent
  at the first tick after, tried for an hour), `POST /push/done {endpoint,
  at}` (below); bodies up to 4 KB, at most 100,000
  subscriptions.
- Only the browsers' push services are taken as endpoints (FCM, Apple's,
  Mozilla's, Windows'): the server never posts to an address a page chose.
- **Each person's own time** (not everyone at once, and
  not while they sleep): the time of day they turned it on, sent as `minute`
  (of the local day, 0-1439) with that subscribe; the first is the next day.
  A new player is told with none, and the kept one stays (a subscription that
  never had one takes the server's now). A minute already past today counts as
  done today (`subscribed`, push.mjs). Settings says it: "Each day at 9:41 AM, …".
- Every minute: each subscription whose local time has reached its minute and
  that has had nothing that local day is due. One JSON-RPC batch reads the
  round (`getCurrentRound`) and each due player's `predictedStreamsCount` this
  round. A player with predictions gets nothing; one without gets a push. A
  chain read that fails is tried at the next tick.
- **Where the chain cannot say** (Automatic with nothing staked with this app:
  no batch is ever sent, so the player never has predictions), the app says it:
  `POST /push/done {endpoint, at}`, `at` the time of the send the Satori Service
  took, once a local day, and no push goes on the local day of `at` in the
  subscription's zone (`quiet`, kept with it through a subscribe and a
  restart). Should that day turn out the chain's after all (a stake, or By
  hand, where a wallet plays with no stake), the app takes it back (`at:
  null`); with the day's minute passed by then, the day is over. Nothing is
  told while the stake is not read. A day with no send is pushed, though the
  app ran. The Service scores by the UTC date, this is the local day: a send
  before 00:00 UTC quiets a minute after it on the same local day.
- The push has **no payload** (so no message encryption, RFC 8291): VAPID
  (RFC 8292, an ES256 JWT for the push service's origin, 12 h), `TTL` 12 h.
  404 or 410: the subscription is deleted.
- Kept in its volume: `vapid.json` (the private key, made at first start; the
  public key is derived) and `subscriptions.json`.

## The wake

The service worker (`src/pwa/sw.js`, bundled with what it imports by the
build's plugin, `vite.config.js`) takes the push (`src/pwa/wake.js`) and always
shows one notification (tag `satori-daily`):

| The handoff says | It does | The notification |
|---|---|---|
| nothing (no handoff yet) | — | "Today's predictions aren't sent yet. Open the app to send them." |
| by hand | — | "Today's game is ready." (tap: the Game) |
| automatic, nothing staked with this app | — | the reminder |
| automatic, staked | the day's batch, as the app sends it | "Satori sent today's predictions." |
| … the round has them already | — | "Today's predictions are in." |
| … anything fails, the alias has a transaction pending, or the app holds the batch lock | — | the reminder |

**The batch** is the app's own `runBatch` (`src/neuron/base.js`): the streams
and their histories read from the chain, the engine's forecasts, the
contract's simulation, the max fee. None of it needs the database. Measured on
the fork: 6 s.

**The handoff** (IndexedDB `satori`/`app`, `push-handoff`), left by the app
after each Base check and when the play or the Base settings change
(`leave()`): the RPCs, the chain's config, the max fee, Automatic or By hand,
whether anything is staked with the alias, and the alias's secret, sealed with
this browser's non-extractable key as in the keys record
([keys.md](keys.md#at-rest)), or in hex where it keeps none. Switching to
another wallet drops it until that wallet's first check.

**One sender at a time**: the app works out and sends a batch under the Web
Lock `satori-batch`; the worker only takes it if it is free
(`ifAvailable`). It also leaves alone an alias with a transaction pending
(its 'pending' nonce above its 'latest'). What the worker sends it keeps in
`push-batch` (`base_pending_batch`, `base_last_batch`); the app takes it in at
its next check (`adopt`, `src/pwa/handoff.js`), and waits for that batch as for
its own. Each batch the worker saw mined it also notes there with the time
(`sent`, the last 30), one a day the app stays closed: the app writes each into
its activity log at that time, so Home's day strip says "Predicted" for a day
the worker sent, not "App closed" (`src/pwa/wake.strip.test.js`). A batch not
mined while the worker waited is found mined by the next day's wake or the
app's next check, whichever comes first: it is noted on the day it was sent,
and that run goes on to its own day's batch
([base.md](base.md#the-daily-batch-the-alias-on-its-own), step 0), so "sent"
is said of that one alone.

**A tap** focuses the app's window (at the notification's page, by a message to
the page) or opens one.

## Not done

- **Periodic Background Sync**: Chromium only, the browser picks the times
  ([runtime.md](../plans/runtime.md#periodic-background-sync)).
- **A native app** (an APK through Capacitor and Android's WorkManager): the
  only daily background run with no notification, at the cost of a store
  listing and a second release process.
- The Satori Service's predictions and the relays still need the app open: the
  worker sends only the Satori contract's batch.
