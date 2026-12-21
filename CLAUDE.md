# The Satori app (browser neuron)

Read `docs/BRIEF.md` first: where everything is, how the owner wants work done,
what's live, what's next. Satori-wide rules: `/code/Satori/CLAUDE.md`. Words people see:
`docs/words.md`.

## Owner rulings
- **Stair-step MVPs.** The smallest working slice per step; propose the next
  step rather than bundling several. Research is parked in `docs/future/`; the
  half-built full v1 is on branch `draft/v1-full`.
- **Scope.** For the MVP the app predicts everything it sees, with no user
  controls. Long-term intent goes into `docs/intent/`, never into the next build
  step. After in-flight work finishes, propose a whole-setup review, not features.
- **Deploy without asking.** Finished, reviewed, tested work is deployed to
  app.satorinet.io and smoke-tested live (BRIEF: "Deploying app.satorinet.io"),
  then reported as done. **Deploy first, then test** (2026-10-25): once a
  change works in the dev app, deploy it right away and run the long test
  suites afterwards; fix and redeploy if they fail. The owner doesn't wait on
  suites.
- **Live checks never use a wallet in use** (2026-11-07). Never import a wallet
  someone is using (their own, or a WALLET_NN test key being tested) into
  app.satorinet.io from a headless browser to check a screen: setup registers
  with the Satori Network and signs a newer wallet link, which moves the wallet
  off their own app ("the link is older than the one held for this wallet"). For
  live visual checks, `satori.setup({ passphrase })` with no words (random keys);
  for a given wallet's balances, read the chain directly.
- **Autonomous by default; the Game tab plays by hand** (2026-10-25,
  replacing "Autonomous only"). The app plays off-chain (the Satori Service)
  and on-chain (the alias's daily batch once the wallet stakes) automatically.
  The Game tab is a much simplified dapp; playing there means switching the
  app to "by hand": one flag (`base_play`), and the only thing it changes is
  that the daily batch is worked out but not sent. Data, models, the Satori
  Service and the stake are all left alone. While automatic, the Game tab is
  greyed out with the switch. The game: base.md "The game" (alias if staked
  with it, else the wallet). Note `SatoriEngine.sol` reverts `Delegated` for a staked wallet
  playing itself.
- **The alias and the Nostr key are not throwaway** (2026-10-26). Both are
  kept for good, replaced only if the device is compromised (their private
  keys sit in the app). Don't argue for a design from "the alias is
  replaceable" (wallets.md's old wording), and don't weigh keeping old
  history: the network is small, there is none worth keeping.
- **Migrate in, never back.** Import and translate Dockerized Neuron (Lite) data;
  never keep legacy formats or limits so things can go back.
- **Waits aren't problems** (2026-10-25). When something the user can't fix
  just has to wait (the contract won't take a prediction yet, a retry is
  coming), say it calmly with what to do: "Unable to predict right now. Come
  back in about 3 hours." Never a warning colour or error wording. Orange/red
  are for things that are actually wrong.
- **No layout snaps** (2026-10-25). A box whose content changes with state
  (a status line appears or goes) must not jump the page under it. First
  choice: give it one static height that fits every state. If that can't
  work, animate between states (height eased, content faded), never an
  instant switch. A fixed height must not leave visible blank space in
  the short states; Home's hero couldn't, so it animates (main.js `smoothHero`).
- **Every screen action has an agent call** (2026-10-25). Anything a person can
  do on a screen, an agent can do through `window.satori` (src/agent.js), with a
  stable name, its checks, and its entry in public/llms.txt (and
  llms-changelog.txt). Add the call in the same change as the screen feature,
  never later; test it in e2e (e2e/agent.spec.js). Screen-only exceptions:
  pure display (copy, scroll, open/close a panel).
- **Every stream we produce goes to the relays** (2026-10-25). Any data stream
  this app produces, a prediction stream or a raw one, is announced and
  published to the Nostr relays, unless it is private: the predictions sent
  to the Satori Service and the Satori contract too. And **subscribing is not
  predicting**: a person can follow a stream without predicting it, and
  chooses which streams to predict (a Predict action on the Streams tab).
  Not built yet: plan it with the owner before building.
- Before engine work read `docs/intent/engine.md`; before relay, Nostr or market
  work read `docs/intent/network.md` and `docs/plans/market.md`. Market
  contracts are built from this session in the contract repo. Hold the relay
  flaws found 2026-10-20 until the network design settles.
