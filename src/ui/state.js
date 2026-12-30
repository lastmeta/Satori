// The UI's one reactive state (ArrowJS). main.js and src/pwa/ write it; the screens read it.
import { reactive } from '@arrow-js/core';
import { themeOf } from './theme.js';
import { readPref, readTime, SORT_KEY, INSTALL_KEY, NEXT_STEP_KEY } from './prefs.js';

export const state = reactive({
  screen: 'loading', // loading | elsewhere | fatal | damaged (the database file won't open) | setup | finish (an earlier version's wallet: Unlock once) | home
  // the database's start (src/db/opfs.js): { step: 'download', loaded, total } (bytes on the wire) | { step: 'start' |
  // 'open' | 'ready' }; null before it begins (docs/design/storage.md#the-first-visit)
  engine: null,
  setupWaiting: false, // Setup's keys wait for the database: "Finishing setup… downloading the engine, 3.2 of 7.6 MB"
  cached: null, // while loading on a revisit: the last visit's Home (src/ui/prefs.js snapshotOf), painted until live
  lastCard: undefined, // a revisit's: the last visit's card (null: none), held on Home till Base answers (src/ui/home.js card)
  tab: 'home', // game | home | models | streams | wallet | settings (the URL's #game … #settings; #models/<id> opens a model)
  menuOpen: false, // the phone bar's menu (Streams, Wallet, Settings)
  now: Date.now() / 1000, // ticks every 30 s: relative times and the health's thresholds
  fatal: '',
  busy: '', // what is running: '' | 'setup' | 'unlock'
  error: '',
  // setup
  step: 'choose', // choose | words | confirm | restore | docker | passphrase
  words: [],
  confirmAt: [],
  passNote: '', // the passphrase step's note (an import whose password can't be reused)
  passFrom: 'choose', // the step the passphrase step was reached from: its Back
  wordsSkipped: false, // Create's words left for Later, or their check skipped: no backup confirmed, Home asks (docs/design/health.md)
  already: 0, // Setup refused a wallet already in the app: its id, for the button that opens it, else 0
  alreadyConnected: false, // that one is a connected wallet: the button only switches to it
  // the keys
  alias: '', // the alias's Base address
  serviceAlias: '', // the alias the Satori Service knows this app by (docs/design/wallets.md#an-alias-for-each-job)
  contractAlias: '', // the alias on the Satori contract: stake with, the daily batch
  aliasError_offchain: '',
  aliasError_onchain: '',
  retiredKeys: 0, // the earlier aliases and Nostr keys the record keeps (keepRetired): Backup's "Earlier keys"
  keysFrom: '', // where the alias and the Nostr key came from: 'wallet' (derived) | 'random' (docs/design/wallets.md#derived-keys)
  evrmore: null, // SATORI held on Evrmore under this wallet's keys (main.js checkEvrmore): { loaded, recorded, failed, none, checking }
  wallet: '', // the wallet's Base address (shown while locked)
  connected: null, // a connected wallet (docs/design/wallets.md#a-connected-wallet): { name, found }, else null
  connectFound: null, // Setup's Connect: [{ rdns, name }] found in this browser; null while looking
  connecting: '', // the wallet whose app is being asked to connect
  walletConnectReady: false, // this build has a WalletConnect project id: Connect offers "Other wallet"
  wallets: { active: 1, wallets: [] }, // this app's wallets (src/wallets.js walletsView): the Wallets card, Setup's switch back
  walletRemove: 0, // the wallet whose Remove asks to confirm (its id), or 0
  walletRemoveNeeds: '', // that wallet's kind (keys' removalKind): '' (being read), 'passphrase' (asked), 'wallet', 'random', 'unset'
  subWallets: null, // a wallet imported from words: its sub-wallets (src/keys/hd.js subWallets), else null
  subSwitch: -1, // the sub-wallet row whose switch asks to confirm, or -1
  subWalletsError: '', // the Sub-wallets card's Derive or Switch failed
  unlocked: false,
  lockAt: null, // when the wallet locks on its own (ms), or null (src/keys/autolock.js)
  lockNow: 0, // the clock "Locks in 4 min" is counted from (ms; moves every 15 s while unlocked)
  walletError: '',
  resetOpen: false, // Settings › Keys: the form for a forgotten passphrase
  resetError: '',
  resetDone: '', // what the last one did
  unlockFor: '', // the inline Unlock prompt that is open: '' | 'card' | 'claim' | 'wallet' | 'buy'
  unlockError: '',
  backupAsk: '', // the key whose backup asks for the passphrase (each time): '' | 'alias' | 'wallet' | 'nostr'
  backupError: '',
  revealing: false, // a backup's passphrase is being checked (~0.3 s)
  backup: '', // '' | 'alias' | 'wallet' | 'nostr' | 'retired': which key's backup is shown
  backupWords: '', // alias, wallet: the 24 words
  backupKey: '', // alias, wallet: the private key (0x hex); nostr: the nsec
  backupHex: '', // nostr: the secret (hex)
  backupAt: null, // when the wallet's backup was confirmed (meta.backup_at), or null
  backupSkipped: false, // Create's words left for Later or their check skipped (meta.backup_skipped_at): Home asks for the backup until it is confirmed
  copied: '',
  invitedBy: null, // the ?ref= this page was opened with (main.js): Set up's card says who invited
  shareSaid: false, // Share copied the invite link: the line saying what it earns (view.js)
  // health (docs/design/health.md): the activity log's revision, and Home's answer
  activityRev: 0,
  health: null,
  // what the neuron is doing (src/neuron/work.js: { [task]: { task, step, done, total, since } }), and, at a pace a person
  // can read (src/ui/hold.js), the hero's view ({ key, working, status, title, line }) and the action lines
  work: {},
  hero: null,
  actionLine: '', // the wallet's action in progress: its card's line
  networkLine: '', // discover or subscribe, once it lasts a second
  // Models (docs/design/models.md): the list and the open model live in src/ui/models.js's box; these say they changed
  modelsRev: 0,
  modelSort: readPref(SORT_KEY, ['quality', 'name'], 'quality'), // quality | name: this device's choice (src/ui/prefs.js)
  sortOpen: false, // the Sort menu is open
  modelTo: ['network', 'contract', 'relays'], // the filters on (where predictions go); not kept: each visit to the tab starts with all
  modelQuery: '', // Find a model's box: the list shows those whose names hold it
  modelOpen: '', // the drill-in's model id (#models/<id>), or ''
  modelRev: 0,
  modelOutput: 0, // whose inputs In shows (a model with several outputs)
  modelError: '',
  modelWidth: 320, // the Out block's width: the charts are drawn at it
  modelHover: null, // { out, i }: the chart point under the pointer
  engineWork: null, // the poll's or the Base batch's step, paced as Home's hero: { line, critical }
  retrainRev: 0, // Retrain's statuses changed (they live in src/ui/models.js's box.retrains, out of the reactive state)
  retrainError: '', // why the open model's Retrain could not start
  // central
  central: { url: '', registration: null, lastPoll: null, nextPoll: null, polling: false, lastSubmit: null, pending: 0, paused: false },
  centralDefault: '',
  streams: [],
  sparks: {}, // uuid → its last observations (trend lines)
  streamOpen: '', // the stream whose detail is open (Streams)
  streamPreds: [], // its latest predictions
  chipOpen: '', // Home's chip card open under the chips: '' | 'network' | 'contract' | 'relays'
  contractQr: '', // the address whose QR code it shows
  dayOpen: '', // the strip day opened on Home ('2026-10-24'), '' for none
  day: null, // that day (src/neuron/day.js dayOf), its contract calls with their results; kept while it fades out
  // the Game tab (src/ui/game.js, src/ui/gameflow.js): the streams to play in order, where the player is, their calls
  gameScrub: null, // the Game chart under a finger: { streamId, i, x, y } (src/ui/game.js)
  game: { loading: false, loaded: 0, error: '', rest: false, claimAmount: 0, by: null, round: null, streams: [], queue: [], split: 0, favorites: [], favs: 0, index: 0, picks: {},
    screen: 'play', move: '', sending: false, sendError: '', sent: null },
  // the Streams tab's Contract Streams (src/ui/streams.js; docs/design/base.md#vote): base.voteStreams()'s (loaded: when, ms),
  // the stream whose Vote composer is open (0: none), the vote's step at a readable pace, what it did, or why it could not
  votes: { loading: false, loaded: 0, error: '', balance: null, burned: null, streams: [] },
  voteOpen: 0,
  voteLine: '',
  voteDone: '',
  voteError: '',
  settingsError: '',
  // the reward address (src/neuron/reward.js; Settings): { address, at, error, reading } as last read, what runs ('' | 'save' |
  // 'clear'), its step at Home's pace, the last result's words and error
  reward: { address: null, at: null, error: null, reading: false },
  // the pool this wallet stakes with (src/neuron/pool.js; Service › Pool): as last read, what runs ('' | 'stake' |
  // 'unstake'), the last result's words and error
  pool: { address: null, name: null, commission: null, isPool: false, open: [], worker: null, workerError: null, at: null, error: null, reading: false },
  poolBusy: '',
  poolDone: '',
  poolError: '',
  workerPoolError: '',
  workerPoolAsk: false, // the Worker card asking before it leaves
  rewardBusy: '',
  rewardLine: '',
  rewardDone: '',
  rewardError: '',
  restoreError: '', // Settings › Restore keys failed
  walletsError: '', // the Wallets card's Add, Switch or Remove failed
  walletNameSaid: '', walletNameError: '', // the Name card's outcome (docs/design/wallets.md#names)
  // Nostr (docs/design/nostr.md): the flow's status, the last catalog
  nostr: { pubkey: '', npub: '', maxStreams: 0, centralWrite: false, userRelays: [], relays: [], subscriptions: [],
    watching: { streams: 0, sources: 0, found: 0, left: 0, at: null, error: null }, market: { selling: [], bought: [], error: null } },
  marketBusy: '', // a paid-stream action in flight: 'sell:<stream>' | 'buy:<pubkey>:<stream>' | 'stop:<pubkey>:<stream>' (docs/design/market.md)
  marketError: '',
  // the Dev Fee tab (docs/design/devfee.md): shown only to a wallet in the dev fee's splitters; tree: devFeeOf's; did: the
  // card an action was asked from (its outcome shows there: result, txs, actionError); proposal: Redirect's tally
  devFee: { shown: false, tree: null, error: '', did: '', result: '', txs: [], actionError: '', proposal: null },
  devFeeBusy: '', // a Dev Fee action in flight: '<op>:<splitter>'
  devFeeGiveUp: '', // the splitter whose "Give up the authority" asks first
  // the Admin tab (docs/design/admin.md): shown only to the Satori contract's admin; levers: adminState's; did: the card
  // whose action ran (its outcome shows there)
  admin: { shown: false, address: '', levers: null, error: '', did: '', result: '', txs: [], actionError: '' },
  adminBusy: '', // an Admin action in flight: its op
  // the other special keys' tabs (docs/design/roles.md): of: rolesOf's ({ [id]: { holder, pending, isHolder, isPending,
  // held, values } }); did: the card ('<role>:<action>') whose action ran; ask: the card asking before it acts
  roles: { of: null, error: '', did: '', result: '', txs: [], actionError: '', ask: '' },
  rolesBusy: '', // a special key's action in flight: '<role>:<action>'
  // the Safe tab (docs/design/safe.md): safes: base.safes()'s (null: not read); did: the card whose action ran; ask: the
  // card asking before it proposes
  safe: { safes: null, error: '', did: '', result: '', txs: [], actionError: '', ask: '' },
  safeBusy: '', // a Safe action in flight
  catalog: [],
  // the track record (docs/design/track-record.md): records() as last read (while Streams shows), the scan's step at a
  // readable pace, the open stream's key and its record() (with its pairs), the whole list asked for
  records: [],
  watchLine: '',
  recordOpen: '',
  recordDetail: null,
  recordError: '',
  recordsAll: false,
  catalogQuery: '',
  catalogCounts: null, // the Network Streams card's: { announced, hidden, matching } as the relays announce them, before any check; whole: of every relay's catalog, else of its newest pages
  sale: [], // Market › Find streams for sale: the announcements with a listing, checked
  saleRead: false,
  forSaleOpen: false, // Market › Buying › Find streams for sale: the streams for sale shown
  discovering: false,
  subscribing: '', // `${pubkey}:${stream}` in flight
  networkError: '',
  relaysError: '',
  // Base (docs/design/base.md): the status (window.satori.base()'s shape), what runs, the last action's result
  base: {
    rpc: [], rpcSetting: '', maxFeeSetting: null, maxFeeGwei: null, localFork: false, explorer: null, transfers: null, config: null, error: '', round: null,
    alias: { address: '', eth: null, power: null, predictionPower: null, own: null, batchesLeft: null, lowEth: false, noGas: false, preload: null },
    wallet: { address: '', eth: null, satori: null, stakedWith: null, referral: null, staked: null, inSync: null, shortfall: null, lowEth: false },
    claimable: { rewards: null, drop: null, airdrop: null, total: null }, pendingReferrer: null, inviteLink: '', lastBatch: null, lastCheck: null, nextCheck: null, checking: false,
    play: null, // 'auto' | 'manual' (the Game tab); null until read
  },
  baseBusy: '', // '' | 'refresh' | 'stake' | 'unstake' | 'claim' | 'send'
  baseDid: '', // the last wallet action ('stake' | 'unstake' | 'claim' | 'send'): where its result shows
  baseError: '',
  baseResult: '',
  baseTxs: [], // the last action's transactions: [{ label, hash }]
  sendReview: null, // Send's review step: base.quoteSend()'s { asset, to, amount, fee: { gas, about, max } }, or null
  sendQuoting: false, // the review is being read (the fee's estimate)
  scan: { open: false, camera: false, note: '' }, // Send's Scan (src/ui/scan.js): the panel open, its camera wanted, what it says
  baseRpcError: '',
  // the installed app (docs/design/pwa.md): status().app (addTo: how this browser adds Satori without a prompt, or
  // null), status().storage; the Install card put away on this device (Not now, Got it)
  app: { installed: false, canInstall: false, update: false, addTo: null },
  installDismissed: readPref(INSTALL_KEY, ['dismissed'], '') === 'dismissed',
  nextStepDismissed: readTime(NEXT_STEP_KEY), // Home's next-step card put away (Not now), s
  phone: false, // a phone (a coarse pointer, or a small screen): Home's hero says "Keep Satori open · " while it works
  storage: null, // { persisted, usage, quota }
  daily: null, // the phone app's daily run (src/neuron/daily.js status()), read where that app runs it: Settings' row
  reminder: { supported: false, on: false, minute: null, note: '', busy: false, error: '', once: null }, // the daily reminder (src/pwa/push.js); once: the Game's Remind me (unix s)
  version: '', // browser-<package version>+<git short sha> (main.js; Settings › This device)
  theme: themeOf(), // Settings → Appearance: 'system' | 'light' | 'dark', this device's (src/ui/theme.js)
  systemDark: globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false, // what 'system' shows (main.js keeps it)
  // the database (docs/design/storage.md#recovery): the name a WAL DuckDB could not replay was set aside under
  recovered: null,
  setAside: null, // the name a database file that would not open was set aside under ("Set aside and start again"), this page load
  setAsideError: '',
  keyGone: null, // this browser's own key gone, its keys sealed with it ("Import the wallet again"): { wallet, connected, unlock, from }, this page load
  noticeDismissed: false,
});

/** The wallet in use is the phone's, connected, its alias and Nostr key made from it (src/keys/connect.js derivedKeys):
 * what comes back with that wallet is said of it alone. Not so once Restore keys has put others in their place. */
export const keysFromPhone = () => !!state.connected && state.keysFrom === 'wallet';

/** The app's other wallets that were set up: Setup's way back to them, and what else goes with this page's data. */
export const otherWallets = () => state.wallets.wallets.filter((w) => !w.active && w.address);

/**
 * How a page load starts what a wallet's Setup, or one that did not open, leaves on screen: another wallet opened without a
 * reload (main.js openWalletHere) starts from these, as a reload would.
 */
export const atLoad = Object.fromEntries(['step', 'error', 'already', 'alreadyConnected', 'walletError', 'fatal', 'keyGone',
  'setAside', 'setAsideError', 'recovered', 'noticeDismissed'].map((k) => [k, state[k]]));
