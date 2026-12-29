# The Satori app (browser neuron)

Read first: `README.md` (what the app does, running and testing it),
`docs/design/OVERVIEW.md` (what is built, and the file map) and
`docs/plans/README.md` (what is left). Satori-wide rules:
`/code/Satori/CLAUDE.md`. Words people see: `docs/words.md`.

## Rules
- **Stair-step MVPs.** The smallest working slice per step; propose the next
  step rather than bundling several. Research is parked in `docs/future/`; the
  half-built full v1 is on branch `draft/v1-full`.
- **Scope.** For the MVP the app predicts everything it sees, with no user
  controls. Long-term ideas are recorded in `docs/plans/`, never turned into
  the next build step. After in-flight work finishes, propose a whole-setup
  review, not features.
- **Port what Satori already does.** Before designing anything, look at how
  Satori Lite and satorilib do it and port that, simplified: their network
  behaviour (central, the contracts, the relays), not their local formats. A
  deviation is written down, with its why, in the design doc. Keep it small
  and correct.
- **Docs first, then tests, then code** (vitest). `docs/design` and
  `public/llms.txt` match the code. Screenshots go to `docs/screenshots/`;
  look at them.
- **Plain JavaScript; dependencies pinned exactly.** Add one only if it is
  essential and at least two weeks old.
- **What a test or a dev run may touch.** The tests write only to stubs (the
  stub central, the e2e's relays on 7781 and 7782, the fake chain) and to a
  local fork. The dev server writes to the dev central (central2), the test
  relay on 7778 and the local fork. The production Satori Service
  (`network.satorinet.io`) is read only, satorian is production, and no test
  or dev run sends a transaction on a public chain. Keys are throwaway. The
  one run against production is the smoke test after a deploy
  ([docs/design/deploy.md](docs/design/deploy.md#redeploy)). One heavy suite
  at a time.
- **Deploy without asking.** Finished, reviewed, tested work is deployed to
  app.satorinet.io and smoke-tested live
  ([docs/design/deploy.md](docs/design/deploy.md#redeploy)), then reported as
  done. **Deploy first, then test**: once a change works in the dev app, deploy
  it right away and run the long test suites afterwards; fix and redeploy if
  they fail. Nothing waits on the suites.
- **Live checks never use a wallet in use.** Never import a wallet someone is
  using (their own, or a WALLET_NN test key being tested) into
  app.satorinet.io from a headless browser to check a screen: setup registers
  with the Satori Network and signs a newer wallet link, which moves the wallet
  off their own app ("the link is older than the one held for this wallet"). For
  live visual checks, `satori.setup({ passphrase })` with no words (random keys);
  for a given wallet's balances, read the chain directly.
- **Autonomous by default; the Game tab plays by hand.** The app plays
  off-chain (the Satori Service) and on-chain (the alias's daily batch once the
  wallet stakes) automatically. The Game tab is a much simplified dapp;
  playing there means switching the app to "by hand": one flag (`base_play`),
  and the only thing it changes is that the daily batch is worked out but not
  sent. Data, models, the Satori Service and the stake are all left alone.
  While automatic, the Game tab is greyed out with the switch. The game:
  base.md "The game" (alias if staked with it, else the wallet). Note
  `SatoriEngine.sol` reverts `Delegated` for a staked wallet playing itself.
- **The alias and the Nostr key are not throwaway.** Both are kept for good,
  replaced only if the device is compromised (their private keys sit in the
  app). Don't argue for a design from "the alias is replaceable" (wallets.md's
  old wording), and don't weigh keeping old history: the network is small,
  there is none worth keeping.
- **Migrate in, never back.** Import and translate Dockerized Neuron (Lite) data;
  never keep legacy formats or limits so things can go back.
- **Waits aren't problems.** When something the user can't fix just has to
  wait (the contract won't take a prediction yet, a retry is coming), say it
  calmly with what to do: "Unable to predict right now. Come back in about 3
  hours." Never a warning colour or error wording. Orange/red are for things
  that are actually wrong.
- **No layout snaps.** A box whose content changes with state (a status line
  appears or goes) must not jump the page under it. First choice: give it one
  static height that fits every state. If that can't work, animate between
  states (height eased, content faded), never an instant switch. A fixed height
  must not leave visible blank space in the short states; Home's hero couldn't,
  so it animates (main.js `smoothHero`).
- **Every screen action has an agent call.** Anything a person can do on a
  screen, an agent can do through `window.satori` (src/agent.js), with a stable
  name, its checks, and its entry in public/llms.txt (and llms-changelog.txt).
  Add the call in the same change as the screen feature, never later; test it
  in e2e (e2e/agent.spec.js). Screen-only exceptions: pure display (copy,
  scroll, open/close a panel).
- **Every stream we produce goes to the relays.** Any data stream this app
  produces, a prediction stream or a raw one, is announced and published to the
  Nostr relays, unless it is private: the predictions sent to the Satori
  Service and the Satori contract too. And **subscribing is not predicting**: a
  person can follow a stream without predicting it, and chooses which streams
  to predict (a Predict action on the Streams tab).
- Before engine work read `docs/design/engine.md`; before relay, Nostr or
  market work read `docs/design/nostr.md` and `docs/plans/market.md`. The
  market's contracts are written in the contract repo as part of this app's
  market work. Hold the relay flaws found 2026-10-20 until the network design
  settles.
