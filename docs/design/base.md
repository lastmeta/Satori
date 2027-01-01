# Base: stake, the daily batch, claims, send

[← OVERVIEW](OVERVIEW.md)

The neuron predicts on Base the way Satori Lite (`../neuron`, the Docker
neuron) does: the **wallet** stakes with this app, and the **alias**
signs one batch of up/down predictions a day on its own, with no passphrase.
The wallet signs what moves or stakes its funds, and its own game when
unstaked, each after **Unlock**. Where the dapp (`../contract/satori-ui`)
goes further than Lite (it claims on-chain rewards, lets only our wallet
stake with the alias, mirrors the engine's predict gate), the browser
follows the dapp.

**Staking.** On-chain, staking with this
neuron is the wallet's `delegatePredictionPower(alias)`: the SATORI stays
in the wallet and earns. Everything
people and agents read says stake and unstake (Lite's word); the contracts
and the code keep their names, and Lock and Unlock stay the passphrase's.

**Automatic by default.** On-chain the neuron plays
through the alias's daily batch; by hand is the Game tab
([Played by hand](#played-by-hand)) or **Satori Daily**, the dapp at
https://games.satorinet.io (`SATORI_DAILY_URL`, `src/chain/config.js`). The
engine refuses a staked wallet's own predictions
(`if (delegate != address(0)) revert Delegated();`,
`C/next/SatoriEngine.sol:711`).

```
page load ─▶ config (bundled D7 addresses, central's /api/v1/base/config over them, 1 h)
          └─▶ status: one multicall (ETH ×2, SATORI, stake ×2, fee, allowedDelegator, round, claimable ×2, alreadyMintedTo)
                      + central's merkle proof for the wallet (at most hourly)
Unlock ─▶ Stake with this app: alias setPredictorFee(0) → alias setAllowedDelegator(wallet) → wallet delegatePredictionPower(alias)
       └─▶ Claim: hub.claim() · merkle (central's proof) · airdrop      Send: ETH or SATORI
       └─▶ Vote (Streams): the wallet's hub.voteWithPermit(game, amount): SATORI burned for the game's weight
each round (the alias, no unlock): a batch already sent? wait for it ─▶ power > 0 and no batch yet
          ─▶ registry streams whose game has voting weight ─▶ history ─▶ engine ─▶ UP/DOWN per game
          ─▶ simulate each game alone ─▶ fees under the ceiling? ─▶ predictMultipleWithPayloads(the ones that pass)
          ─▶ keep the hash ─▶ receipt ─▶ persist (its round from its block)
```

Short names: `BP` = `neuron/neuron-lite/satorineuron/base_predict.py`, `BC` =
`base_claim.py`, `BCFG` = `base_config.py` (same folder); `START` =
`neuron/neuron-lite/start.py`; `ROUTES` = `neuron/web/routes.py`; `EVM` =
satorilib's `src/satorilib/chain/evm.py`; `UI` =
`contract/satori-ui/src`; `C` = `contract/satori/contracts`. Lite is at
639e3ce, the contracts and the dapp at 4844c901 (the D6 stack on Base
Sepolia, chain 84532).

## Keys on Base

Each key's 32-byte secret is also its EVM private key, as satorilib makes it
(`Account.from_key(entropy)`, satorilib `wallet/wallet.py:220-232`,
`wallet/ethereum/wallet.py:114-121`): the Base address is keccak-256 of the
uncompressed public key. The wallet's Base address is computed from its public
key, kept in clear in the keys record ([keys.md](keys.md#the-record)), so the
status needs no Unlock (Lite's `wallet.ethAddress` needs the decrypted wallet).
Each key's address in the app is its Base address (Sub-wallets adds Evrmore
ones). Transactions are signed inside the key's signer
(`src/keys/index.js`), which Lock wipes; the private key is never handed to
viem as a string (`src/chain/index.js` wraps the signer in a viem custom
account).

## Config

- **Addresses** (`src/chain/config.js`): one chain a build (`VITE_CHAIN_ID`,
  [deploy.md](deploy.md#build-variables)): Base mainnet's (`mainnet.js`, as
  `contract/satori/deployments/base.json` and BCFG's DEFAULTS) on 8453, the
  live build's; else Base Sepolia's (`config.js`, D8 of 2026-10-26, as
  `contract/satori/deployments/baseSepolia.json`, which `config.test.js`
  checks when that file is there), the test build's and the dev server's.
  Each also holds `lens`, `voting` (`SatoriEngine.satoriVoting()`) and
  Multicall3, as the dapp (`UI/contracts/addresses.ts`). A wallet staked on
  an earlier Sepolia deployment is not seen from here. `explorerUrl` links tx hashes on the
  card (not on a local fork). Central's `GET /api/v1/base/config` is read
  (only for this build's chain), cached 1 h in memory as BCFG does (`:16,66-88`), but
  **its contract addresses are never used**: the app keeps its own, and an
  address central names that is not the app's (case aside) is a quiet warning
  in the activity feed, "The Satori Service's contract addresses differ from
  the app's (token): the app's are used" (`config` row, merged), and a
  `console.warn` (the security review, 2026-10-19: Lite takes them, BCFG's
  overlay, but a central that could point the wallet at other contracts would
  move its funds; a new deployment is a new build). central2 answers with the
  bundle's own values (`base().config` `'central'`: it answered; the
  Details tooltip says its addresses are checked, never used) once it
  serves D7, and until then (central2 still answered with D6's on 2026-10-23)
  says they differ, as above; prod answers with its own, chain 8453 (read 2026-12-10). Central's payload has no `lens` or `voting`.
- **RPC** (Settings, `meta.base_rpc_url`): empty means the default. **A build
  pins its RPC** (`VITE_BASE_RPC`; the live build `https://mainnet.base.org`),
  then the chain's publicnode (`https://base-rpc.publicnode.com`) as a fallback (viem's
  `fallback` transport); central's `rpcUrl` and `explorerUrl` never override
  it (2026-10-19). A build that pins none takes central's `rpcUrl` (https
  only, else the chain's own), then publicnode, as the dapp lists
  them (`UI/contracts/addresses.ts:218-221`), and its `explorerUrl`. On the
  dev server the default is `/rpc`, which Vite proxies to a local anvil fork
  of Base Sepolia on `127.0.0.1:8545` (`scripts/fork.mjs`), alone, so by
  default a dev checkout does not send to a public chain, the same rule as the
  dev central and the test relay; a saved RPC replaces the default
  ([deploy.md](deploy.md#build-variables)). A changed RPC is noted on Home for
  24 h ([health.md](health.md#address-changes)). The card shows the active RPC
  as its first fact. A setting is an `https://` URL or a same-origin path; the
  page's CSP (`connect-src 'self' https:`) allows both.
- **Chain id**: a new RPC is asked `eth_chainId` once. Another chain than
  84532 is refused: the card says so, and nothing is read, sent or batched
  until the RPC changes.

## Status (no Unlock)

One `aggregate3` call to Multicall3 (`src/chain/index.js`, `status()`), plus
`eth_gasPrice`:

| Read | For |
|---|---|
| `getEthBalance(alias)`, `getEthBalance(wallet)` | gas; the alias's balance is shown as days of batches left |
| `token.balanceOf(wallet)` | the wallet's SATORI |
| `rewards.predictionDelegateInfo(wallet)` | whom the wallet stakes with |
| `rewards.predictionDelegateInfo(alias)` | the alias's incoming power (BP:243-248) |
| `rewards.effectivePredictorFee(alias)` | 10 % until set to 0 (`C/SatoriRewards.sol:119-143`) |
| `hub.allowedDelegator(alias)` | the one wallet that may stake with the alias (`C/next/SatoriHub.sol:813-819,1007`) |
| `rewards.getPredictionPower(alias)` | what counts this round: the alias's own SATORI and the stake that counts already |
| `engine.stillBalance(alias)`, `rewards.unclaimedRewards(alias)` | the alias's own SATORI (`alias.own`), so what counts of the stake is the prediction power less it |
| (the alias's power and `allowedDelegator`, the wallet's SATORI, above) | whether the stake is booked right: `wallet.inSync` ([below](#staking-out-of-sync-the-token-hook-bug)) |
| `token.getCurrentRound()`, `getCurrentBlockTimestamp()` | the round (`block.timestamp / 86400`, `C/next/SatoriToken.sol:329-331`) and chain time |
| `lens.getTotalClaimableRewards(wallet)` | on-chain rewards (`C/SatoriRewardsLens.sol:319-324`) |
| `airdrop.claimableAirdrop(wallet)` | the vested airdrop (`C/SatoriAirdrop.sol:187-191`) |
| `rewards.referral(wallet)` | who the wallet's referral is, if set ([Referral](#referral-invite-links)) |
| `merkle.alreadyMintedTo(wallet)` | the Satori Service's reward drop paid so far: with central's proof, what is left to claim ([Claims](#claims)) |

Each read may fail on its own (`allowFailure`), so one reverting view does
not hide the rest.

**No wallet is locked.** Base runs the lock-free contracts since 2026-12-04,
and since 2026-12-05 the token's controller is fixed for good to
`SatoriController` (`C/next/SatoriController.sol`), which can set no lock. A
staked wallet sends its SATORI at any time and the alias's power follows. A
wallet's first stake counts from the next round, and so does SATORI a staked
wallet receives: while less of the stake counts this round (the prediction power
less the alias's own SATORI) than is staked, the Staking line ends "· counts from the next round".

## Stake with this app (Unlock)

Lite's "Enable staking" (`ensure_delegation`, BP:273-290; ROUTES:1485-1529)
plus the dapp's instant-signing setup (`UI/components/GameWalletPanel.tsx:536-595`):

1. If `effectivePredictorFee(alias) != 0`, the alias sends
   `rewards.setPredictorFee(0)` (BP:281-282). It is set-once
   (`C/SatoriRewards.sol:651-669`, `AlreadySet`): a key whose fee was ever
   set to something else keeps it, and the simulate says so before any gas.
2. If `allowedDelegator(alias) != wallet`, the alias sends
   `hub.setAllowedDelegator(wallet)`, as the dapp does (`GameWalletPanel.tsx:545`):
   only our wallet can then stake with the alias
   (`C/next/SatoriHub.sol:842-846`). Lite skips this step.
3. If `predictionDelegateInfo(wallet).delegate != alias`, the wallet sends
   `hub.delegatePredictionPower(alias)` (BP:286-287).

A referrer the app is holding ([Referral](#referral-invite-links)) is
registered first: if `rewards.referral(wallet)` is zero, the wallet sends
`rewards.setReferral(referrer)`, before the stake, so a failure leaves nothing
half done and Stake can be tried again.

**Unstake**: the wallet sends `delegatePredictionPower(0x0)`
(BP:292-301).

## Referral (invite links)

The dapp's referral (`UI/components/ReferralTab.tsx`, `InviteLinkCard.tsx`,
`hooks/useReferralAutoSet.ts`), for the neuron. Lite has none
(`start.py:4914`, "central-lite doesn't use referrer system").

On the contract the cut is the earner's: `_creditReward` takes
`REFERRAL_BPS` (5 %) of every reward credited to `who` and pays it to
`referral[who]`, or to the marketing wallet when `who` has none
(`C/SatoriRewards.sol:826-837`). `referral` is set once, by the address itself
(`setReferral`, `:847-852`) or, in the dapp, for the predictor by
`predictMultipleWithReferral`. Here the earner is the **wallet**: the alias's
fee is 0 and the wallet is its delegator, so the rewards are the wallet's
delegator accrual (`:380-383`). The dapp's way, setting it on the first
prediction, would register the alias, which earns nothing; so the wallet
registers it, as part of Stake.

- **Capture.** `?ref=<0x address>` on any URL of the app is kept in `meta`
  (`referrer`), checked as an address; the newest link wins. Nothing is sent on
  the visit, no transaction; Set up's card says who invited, under what Satori
  is (`setup-invited`: "You were invited by 0xabab…abab. When the Satori
  contract pays you, they earn a 5% bonus, and it costs you nothing."), and no
  other screen does.
- **Register.** [Stake](#stake-with-this-neuron-unlock) sends
  `setReferral(referrer)` from the wallet when `referral(wallet)` is zero, then
  forgets the held referrer; when the wallet already has a referral (set once,
  never changed), or the held one is the wallet itself (the contract refuses a
  self-referral), it is dropped with no transaction. Or, as the dapp does,
  on the wallet's first prediction by hand (the Game tab, not staked):
  `predictMultipleWithReferral(referrer, requests)` sets it on the way
  (`setReferralFor`: a no-op when one is set), then the held one is
  forgotten. The alias's predictions can't carry it (they would register the
  alias). A neuron already staked has no Stake to press, so a link opened
  later does nothing until the wallet plays by hand. Any link counts: the
  app's (`/?ref=`) and the Game tab's (`/?ref=…#game`).
- **Invite.** `<this origin>/?ref=<the wallet's Base address>`: the referrer is
  paid into `unclaimedRewards[wallet]`, which Claim already collects. The
  Referral card on the **Satori Contract** tab shows the link with a Copy
  button (any wallet reaches it, staked or not: the top nav, a phone's Menu;
  the Wallet tab has no invite link), and the header's **Share**
  (top right, on every tab once the neuron runs) sends it to the device's share
  sheet, or copies it where there is none (a computer without one): the button
  then reads "Invite link copied", in three small lines in its own 44 px so the
  header never moves, and for 6 s a line under the header says what the link
  earns and that it shows the wallet's address (`share-said`; the Referral
  card's own words, `INVITE_EARNS`). The
  Game's screen shrinks by the line's height, so its buttons stay in reach.
- **Said before it happens.** While one is held, the Wallet tab's Staking card
  says what Stake does with it (`base-referral-note`), and the Satori Contract
  tab's Referral fact reads "Invited by 0x…, registered when you stake"; once
  set it is the address, else "None".
- **Not built:** the dapp's earnings and "You've referred" lists, which read an
  indexer (`/referrals`, `/referred-by`) the neuron does not use; what a
  referrer earns is already in Claimable.

### Staking out of sync (the token-hook bug)

On D6 (D7, 2026-10-23, carries the fix from `humble` 86e2bdb3: see the last
bullet), SATORI that reaches
a staked wallet in a transaction sent with the node's gas estimate (anyone's
1 wei, `claimAirdropFor(wallet)`) skips the hook that books it into the
alias's power, and unstaking then underflows (Panic 0x11) for good
([issue](../issues/token-hook-gas-estimate.md)). The checks below stay as a guard. While it was live:

- Home offers Stake as advice (not warn), and its card, like the Wallet
  card's staking note, said the risk before staking: "A known contract issue
  can block unstaking; a fix is coming in the next contract release."
- `stakeSync` (`src/neuron/base.js`) checks it exactly from the status
  multicall: once the alias accepts only this wallet (`allowedDelegator ==
  wallet`) and the wallet stakes with it, the wallet is its only staker, so
  `predictionDelegateInfo(alias).power` must equal `balanceOf(wallet)`.
  `status().base.wallet.inSync`: `true`; `false` when the power is under the
  balance (`shortfall`: the SATORI not booked), Home's bad reason
  `stake-out-of-sync` ([health.md](health.md#staking-out-of-sync)) and the
  Wallet card's line; `null` (not checked) when `allowedDelegator` is
  another address or none (other stakers are possible, so their SATORI
  could hide or fake a shortfall), when not staked here, or not read.
- Unstake simulates first: the underflow is said plainly ("Staking is out of
  sync. Unstaking will fail until the contract fix. Don't add SATORI to the
  wallet.") and nothing is sent.
- On D7 a starved transfer reverts with `HookFailedWithoutReason()` instead
  (`src/chain/abi.js`), said as "The transaction ran out of gas; try again".
  The Stake and Unstake words above are still those of D6 and not yet changed.

Reproduced on the fork (the real D6 contracts, 2026-10-19): Stake, then
`node scripts/fork.mjs grief <wallet>` (1 wei at the bare estimate, 110,514
gas, `TransferHookFailed`): power 100, balance 100.000000000000000001,
`inSync: false`, Home red, Unstake refused in plain words
([screenshots](health.md#staking-out-of-sync)).

Words: "Stake with this app" / "Unstake", "Staked: 100 SATORI with this
app" / "Not staked", as Lite says it ("Stake your wallet & predict on
Base"). Unlock and Lock are the wallet's passphrase.

**Sending a transaction** (`src/chain/index.js`, `write()`), as EVM:60-93:
simulate the call first (a revert throws with the contract's error name and
costs no gas), estimate, send, wait for the receipt, and throw unless its
status is success. Fees: the tip is the node's `eth_maxPriorityFeePerGas`,
and `maxFeePerGas = 2 × the latest base fee + the tip` (Lite's 2× margin,
EVM:74-75, on the base fee instead of the gas price). **Every transaction**
(Stake's three, Unstake, the three claims, both sends, the batch and its
replacement) is refused before it is sent when that max fee is over the
ceiling, Settings' max fee (2 gwei by default; `FeeCeilingError`, "Gas is
above the max fee: 3 gwei > 2 gwei. Try again later, or raise the max fee in
Settings › Advanced › Base."): the RPC quotes the tip, so a hostile or broken
one must not set what the wallet pays (the security review, 2026-10-19). The
send's review says it before the passphrase. viem's **CCIP-read is off**
(`ccipRead: false`): a contract revert asking for an EIP-3668 off-chain
lookup is a revert, and the page fetches nothing it names. The gas limit of a
contract call is the estimate + 500,000 (`HOOK_GAS`; unused gas is not
charged): the token runs its transfer hook in a try/catch, so the bare
estimate starves the hook, and SATORI that reaches a staked wallet that way
(any claim) leaves it unable to ever unstake. Found on the fork while
building this step ([issue](../issues/token-hook-gas-estimate.md));
Lite and the dapp send with the bare estimate. **The pad protects only our
own writes**: a transfer or a `claimAirdropFor(wallet)` someone else sends
to our staked wallet with a bare estimate (1 wei is enough) still bricks
it; that needs the contract fix. A plain ETH transfer runs no hook and is
sent with its estimate. After a write the app re-reads until the change shows, 5 × 1 s
as Lite (`_stake_status_after`, ROUTES:1449-1463), then trusts the receipt:
the public RPC is load-balanced and lags a block or two. Writes run one at a
time (one queue for both keys), so the alias's batch and its setup never
race for a nonce.

**A key's next nonce** is the node's count of its sends or one past our own
last send mined here, whichever is higher (satorilib's `EvmClient.send`,
`chain/evm.py:85-86`): the node asked can still count from before that send,
and the next one, a claim's second part or the batch after a claim, was then
refused ("nonce too low"). A send refused that way all the same (this wallet
sent from another tab or device, or from this one before a reload) sent
nothing: the key's next send starts past the refused nonce, and the refusal
is said in a line (`USED_NONCE`) once the node we read from shows that nonce
used too (the re-reads after a write). A connected wallet keeps its own
nonce.

## The daily batch (the alias, on its own)

Port of `submitBasePredictions` (START:1143-1236) and `submit_batch`
(BP:157-174), with the dapp's predict gate done by simulation
(`UI/lib/predictGate.ts:14-50`).

0. **A batch already sent**: its hash is kept (`meta.base_pending_batch`),
   with its nonce, gas limit, fees and when it was sent, the moment the send
   returns. A check that finds one waits for its receipt (up to 30 s) instead
   of simulating and sending again: mined, it becomes the last batch, and
   one of an earlier round (the tab closed on it, or the daily push's worker
   sent it) does not end the check, which logs it on the day it was sent and
   goes on to this round's batch, [never held](#when-in-the-round);
   reverted, or its nonce taken by another transaction, it is let go; still
   pending, the check says so and the next one looks again 10 min after it
   was sent ([a batch that never mines](#a-batch-that-never-mines)). The
   send's own wait for the receipt ends after viem's 3 min the same way.
   **A batch refused for its nonce** sent nothing, and the alias has sent
   from elsewhere since its count was read: the check runs once more from
   here, on the chain as it now stands. It sends the batch at the next
   nonce, or finds the round predicted (this wallet's app on another device
   has the same alias) and says so. Lite shows the error and waits for its
   next check.
1. **Due** once per UTC round: skip when the alias's incoming power is 0
   (START:1171) or `engine.predictedStreamsCount(alias, round) != 0`
   (START:1174, BP:213-217).
2. **Streams**: `registry.getAllDataStreams()`, then in one multicall
   `games.binaryGameByStream(id)` (keep `!= 0`), `registry.isNamedStream(id)`
   (a revert reads as not named, as BP:223-230; on D6 it reverts for unknown
   ids) and `registry.getLatestUpdateInfo(id)` (the cadence), then in a
   second multicall `voting.weightOf(gameId)`, keeping games with weight > 0:
   the engine's own eligibility test (`C/next/SatoriEngine.sol:828`, an
   unweighted game earns no SATORI). Anyone can add a stream, and its game,
   for a 0.001 SATORI burn: on the fork 10 such streams took a batch from 1
   game and 408k gas to 11 games and 1.83M gas. Lite instead predicts the
   bridge's Nostr streams `satori-84532-1…32` (START:457-517), a list the
   bridge chooses; the browser reads the registry, as the dapp does, so it
   needs no relay.
3. **History**: `registry.getHistoryPage(id, 0, 768)` (the whole ring,
   oldest first; `C/SatoriRegistry.sol:1375-1393`). Values are `int232`;
   only their ratios matter here.
4. **Forecast** with the engine (`src/engine/`) one cadence ahead, and at
   least the 24 h a round scores
   ([engine.md](engine.md#the-step-and-the-horizon)): horizon = max(24 h, the
   cadence), cut into n = max(1, floor(horizon / max(12 h, cadence))) equal
   steps, step = horizon / n, so the forecast lands exactly on the horizon. A
   stream that updates at least every 12 h is forecast in two 12 h steps,
   24 h ahead, the game's daily target (`targetMinutes` 1440) and central's
   horizon; a 13–24 h cadence in one 24 h step (a step shorter than the
   cadence would leave `bar1` no back-to-back buckets); a slower one in one
   step of its cadence. D6's one stream, the default stream, is daily
   (1440 min): one 24 h step. (Until the rule it took t2 there, two days
   ahead; and until the review a 13 h cadence went 26 h ahead, an 18 h one
   18 h.)
5. **Direction**: UP (`0x01`) if the forecast at the horizon > the latest
   value, else DOWN (`0x02`); payload = the one byte
   (`solidityPacked(['uint8'])`). This is Lite's
   `direction_from(forecast, latest)` (BP:141-143), where `forecast` is
   Lite's latest relay `_pred` for the stream (START:1200-1206), t2 at the
   stream's cadence ([nostr.md](nostr.md#the-engines-step)).
   **A tie follows the stream's last move**
   (`directionFor`, `src/neuron/base.js`): a forecast equal to the latest
   value (a `naive` or no-opinion model: too little history, or `bar1` with
   weight or φ 0) answers UP if the most recent change in the stream's
   registry history was up, DOWN if it was down; the int232 values are
   compared exactly. **The last fallback:** a history with no change at all
   (flat, or a single value) stays DOWN, and so does a stream with **no
   values yet** (`rule: 'no-history'`, 2026-10-24): a Sentiment stream records
   its first value when it is first predicted (the engine's
   `updateValuesStrict` at predict time), so skipping an empty one, as the
   batch did, left D7's default stream empty and every batch skipped. The
   simulate still decides: an empty stream the contract refuses is left out
   (`EmptyStream`). A forecast above or below the latest
   is decided as before. Each stored game says which rule decided it,
   `rule: 'forecast' | 'last-move' | 'flat' | 'no-history'` (`base_last_batch`, the Models
   drill-in: "UP (a tie: its last move)"). Lite answers DOWN on every tie, so
   a `naive` neuron voted DOWN forever (D6's daily default stream has two
   values, 0 then its first, so a browser neuron now votes UP there). The
   parked seeded slope rule ([../plans/engine.md](../plans/engine.md)) stays
   set aside. A **named** stream's value is a
   signed counter that starts at 0; the engine models any series with a
   value ≤ 0 on changes (`bar1d`, [engine.md](engine.md#bar1d-a-series-with-values--0-step-6)),
   where before it fell back to `naive` and so voted DOWN forever.
6. **Simulate each game alone** as a one-game `predictMultipleWithPayloads`
   from the alias, and keep the ones that pass. A revert names the reason
   (`StaleValue`, `EmptyStream`, `DuplicatePrediction`, …); an RPC failure is
   not a revert and stops the batch until the next check. This fixes Lite's
   "one stale game sinks the batch"
   ([issue](../issues/base-batch-one-bad-game-reverts-all.md)): the
   simulate runs the contract's own pull and checks
   (`C/next/SatoriEngine.sol:777-810`), which no off-chain read reproduces,
   including once a round for every game, named ones too (no 24-hour wait:
   M22 reverted, live since D8). Lite's own named-game rule (BP:146-149, 24 h
   since its last submit) and its resend without named games on
   `DuplicatePrediction` (BP:157-174) exist because Lite does not simulate;
   neither is kept.
7. **The spending ceiling**: the batch's max fee per gas must be at most the
   setting (Settings, `meta.base_max_fee_gwei`, default 2 gwei), as every
   transaction's is; above it the check skips, says why, and the next one
   tries again. Base's fees are about 0.01 gwei (Base Sepolia, 2026-10-15:
   base fee 0.005 gwei, tip 0.001 gwei, so a max fee of 0.011 gwei): 2 gwei
   stops only a spike of ~200× or an RPC quoting nonsense, and caps a batch
   at about 0.003 ETH (its 1.5M gas limit). It sits above the 1 gwei tip
   anvil quotes, so the local fork works. Since 2026-10-19 the wallet's
   actions have the same ceiling (above): attended or not, a quoted fee over
   it is not paid.
8. **Send** `predictMultipleWithPayloads` with the games that passed, and
   keep its hash at once (step 0).
9. **Persist after the receipt**: `meta.base_last_batch` = `{round, at, hash,
   games: [{streamId, gameId, named, direction, model, latest, forecast,
   horizon, step, rule, score?, persist?}], dropped:
   [{streamId, gameId, error}]}`. `step` is the engine's step; `score` and
   `persist` (when the engine had 5 backtest origins) are its median error
   and no change's, which the Models tab shows ([models.md](models.md)); the
   batch does not read them. `at` is the block's time (read again while the RPC's node lags the receipt's; failing that, now: a mined batch is never an error) and `round` is
   `floor(at / 86400)`: a batch sent at 23:59:59 can land in the next round.
   Lite writes its time before sending (START:1228-1232), so a revert loses
   the day; here a failed send is shown, and the next check tries again.

### Played by hand

The Game tab is where the person plays the Satori contract
themselves. The game clashes with the daily batch, so there is one switch,
`base_play` (`'auto'`, the default, or `'manual'`), kept in the database and
in `base().play`:

- **auto**: as above.
- **manual**: the check runs as always (the chain is read, the models make
  the day's calls, each is simulated) and stops before sending:
  `{ skipped: 'played by hand: the batch is not sent', games, dropped }`.
  The activity log keeps quiet about it, and Home's Contract chip says
  "Played by hand", grey. Nothing else changes: the stake, claims, the Satori
  Service and the models.

The Game tab while automatic: the game greyed out under "The app plays for
you" and **Play by hand**. By hand: the game alone; the way back is
Automatic, on **Satori Contract** or Home's Contract card. The switch
shows at once and is stored meanwhile (`setPlay`, `src/actions.js`). Agents:
`satori.setPlay('auto' | 'manual')`.

### The game

The Game tab's game is a much simplified dapp
(`contract/satori-ui`), one stream at a time, filling the phone's screen
between the header and the tab bar.

- **Who plays**: the alias when the wallet is staked with it (no Unlock),
  else the wallet (Unlock in place, or its wallet app), as the dapp would.
- **The streams**: every stream with a game (`chain.streams({ all: true })`)
  that the player can predict now: each is simulated from the player
  (`blocked`: the revert's name). Their names: `getDataStreamInfo`. Order:
  the reward-eligible ones (voting weight > 0) first, favorites as starred
  then by weight; then the ineligible ones, favorites first. Favorites are
  kept on this device per wallet (`satori-favorites-<address>`, the dapp's key).
- **The wallet, on top**: while something can be claimed, the amount in bold on the left and
  a big green CLAIM, shaded inside like a toggle that is on, (the size of the buttons below) on the right:
  Home's Claim (Unlock in place), then CLAIMED, the amount at 0 as the balance rises by it. The chart gives way to it.
- **A stream**: on top, the left half a card, "Balance:" on its left and the
  wallet's SATORI right aligned, above the star; the right half the player's
  streak on this stream's game, above the value (no label, no card): a dot
  per prediction in the streak, centred, smaller to fit, and its number
  right aligned: blue while short of the game's turning point,
  green at or past it (2026-10-27). The turning point is the S-curve's
  inflection, h = max(the floor f, the game's adaptive threshold)
  (`curveConfig`, `gameStreakState`, `streaks`; SatoriEngine.sol:866): a
  streak at or above it earns on the curve's top. Then its name with a star
  on the left, its latest value on the right, its line alone (no axes, grid, bars or numbers), then two big
  buttons: down, red, an arrow at -45° (pointing right and down), and up,
  green, at 45°, each over what it asks in the game's own duration
  (`targetMinutes`: "Higher in 24 hours?", `askText`, as the dapp words it). A press picks and moves on; a swipe left skips, a swipe
  right goes back. Every move slides: the stream (name, star, value and
  line) follows the finger, then slides off as the next slides on; the
  buttons stay, except at the last stream, when they slide off with it and
  the submit screen slides on (back: the same, reversed).
- **Submit**: the submit screen comes after the eligible streams and again
  after the last (`stepOf`, `src/ui/gameflow.js`). On it: "For a more
  detailed experience…" and **Satori Daily** (games.satorinet.io, a new
  tab); the calls (name and a green or red arrow, centred, scrolling when
  long); SUBMIT at the bottom (one `predictMultipleWithPayloads`). No Back:
  a swipe right goes back, a swipe left goes on to more streams (the
  ineligible ones) when there are any. With more than one favorite, once all
  of them were shown and something was picked, Submit slides in under the
  buttons (pushing them up; the chart gives way) and opens it at once; it
  shows likewise on the streams past the submit screen.
- **Dismiss** (on that Sent screen, for the session): the streams again to
  look at and swipe through, and where the buttons were "Come back tomorrow
  to see how your predictions were scored."
- **Played with the game this round**: each Submit is noted
  (`game_last_play`: round, time, count, hash or none, and the calls), and
  while it is the same round the tab opens on its Sent screen: a countdown to
  when the player can predict again ("You can predict again in 7 h 12 min.":
  the next round, at 00:00 UTC, every game taking one prediction a round;
  `opensAgain`, `src/ui/gameflow.js`), **Remind me** (one notification then,
  [push.md](push.md#remind-me); shown where push works) left of Dismiss,
  and the calls listed under them (scrolling).
  A play noted without its calls (before they were kept) has them read from
  its transaction (`chain.batchOf`).
- **Already predicted, not with the game** (this round, e.g. the app's own batch): the game plays as usual, and Submit says it was sent
  without sending those (it changes nothing for the person, and must not
  confuse them). Only the others go in the transaction; none left: nothing sent.
- Nothing to play otherwise (no games, staked elsewhere, a stream's value
  too old): why, calmly, and Check again.
- **A price stream** (a Uniswap V3 stream: its value is a tick, its provider
  the pool) is shown as the pool's price, as the dapp shows it
  (`src/chain/streamOrientation.js`, its `streamOrientation.ts` ported).
  `chain.streamDisplays` asks the pool for its pair (`tickPrice`: each
  token's symbol and decimals; a pool that does not answer: the tick as it
  is. A request the chain does not answer throws: the game says so, as its
  tick read as a price would turn a call round; what takes no call reads the
  pair kept). A pool whose own price is under 1 at tick 0 reads upside down
  (SATORI/USDC: tick 290116 is 3.97 SATORI per USDC, shown as 0.252, "USDC per
  SATORI"), so the price falls as the tick rises, and everything shown flips
  with it from that one flag: the value, the chart's line, each Up and Down
  (the calls, the Sent screen, the last batch, a model, a day's calls), and
  what a press sends (Up sends DOWN: `callOf`, `src/ui/gameflow.js`). The
  chain scores the tick, the daily batch forecasts the tick, and the app
  keeps every direction as it was sent (`base_last_batch`, `game_last_play`,
  the activity's calls, the relays' `satori-contract-<id>_pred`). What holds
  only a stream id reads the pair kept on this device
  (`satori-stream-orientation`, written by each read of the displays; a
  stream not read here yet shows as stored).
- Not ported from the dapp: the soft limit of 5 and Continue Predicting,
  payouts, streaks, the countdown.

### A batch that never mines

The reliability review (2026-10-19) found a batch that is never mined was
silent, and worse: it holds the alias's nonce, so every later batch waits
behind it. Now (`runBatch`, `unstick`, `src/neuron/base.js`):

1. **10 minutes** (`STUCK_S`) after it was sent, a check looks at the
   alias's mined nonce (`eth_getTransactionCount(alias, 'latest')`).
   Above the batch's: its nonce was used (by one of ours, or another
   transaction): let go, and the round's batch is made afresh.
2. **Still pending**: logged (`console.warn` and the activity log, amber),
   and Home says "The Satori contract batch is stuck; retrying with a higher
   fee." ([health.md](health.md#a-batch-that-never-mines)). The same games
   are sent again at the same nonce and gas limit, each fee a quarter higher
   (`bumpFees`: a node replaces a pending transaction at 10 % more on both
   the max fee and the tip), or the market's when higher, with no simulate
   (`chain.replaceBatch`). Every hash is kept (`hashes`): whichever is mined
   is the round's batch (`chain.minedAny`). It looks again 10 min later, and
   bumps again if it must.
3. **Within the max fee** only (the batch's ceiling, 2 gwei by default):
   past it, nothing is sent; Home says so, with Settings ("a higher fee
   (2.5 gwei) would pass the max fee (2 gwei)"), and the hourly check looks
   again (sooner after Settings raise it, by `predictBase()`).

A pending batch at load is checked at once ([when in the round](#when-in-the-round)),
and one already 10 min old is looked at without another 30 s wait. Lite
sends with its node's nonce and never replaces a stuck batch.

Checked on the fork (`src/chain/fork.test.js`, anvil's interval mining off
and automine off): the batch waits in the pool; replaced at its nonce with a
quarter more fee, which anvil's pool takes in its place; a second alias's
stuck batch past the ceiling is not sent again; mining resumed, the
replacement is mined (the first never is), and the other batch at its old
fee.

### When in the round

**At the first check of the round, never held.** Checks run 10 s after the
page loads, or at once when a batch is due (the alias has power and no
batch this round, or a batch sent before waits for its receipt: the first
status read says so; 2026-10-19), and 10 s after Stake (the load-balanced
RPC lags a block or two behind the stake), then at the next round's start
(00:01 UTC on the chain's clock) and at least hourly;
`window.satori.predictBase()` runs one at once. A check whose time passed while the device slept (its timer fires
late) runs within one heartbeat of waking, by the
[catch-up pass](../plans/runtime.md#catch-up-pass) (`base.catchUp()`). Why:

- A tab can close at any moment. One batch per round
  (`AlreadyPredicted`, `C/next/SatoriEngine.sol:716`) means a held batch that
  never goes loses every game of the round; a game dropped at send time loses
  only itself, for one round.
- The trade-off: the streams update during the day, and the contract
  compares **clock hours**. A game fails `StaleValue` when its stream's
  newest value is in the same clock hour as our last prediction on it, or
  earlier (`streamLastHour <= lastPredHour`, `C/next/SatoriEngine.sol:810`).
  So a provider that writes once a day later in hour 0 than our 00:01 batch
  (at 00:30, say) is stale at 00:01 every other round: its 00:30 value has
  the hour of yesterday's 00:01 prediction; the game is dropped that round,
  passes the next (its last prediction is then two days old), and so on.
  Sending later in the round would catch more games when
  the tab stays open, and lose the whole round when it doesn't; we keep the
  first check. The default stream (id 1) is written by the batch's own
  predict (`flushDefaultStream`, `C/next/SatoriEngine.sol:619-638`), so it
  always passes.
- A game that fails is listed with its reason under the last batch, and the
  next round takes it again.

Lite instead sends every 24 h from its last submit (START:1256-1274), which
suits an always-on process; a tab open only part of the day would lose
whole rounds (sent at 16:00 one day, open 09:00–15:30 the next: nothing).

## Claims

`claim()` runs three independent claims; each says what it did (and `by`:
`'alias'` or `'wallet'`), why it skipped, or its error.

**Who sends each** (no Unlock for what anyone may
claim to the wallet; `claimPlan`, `src/neuron/base.js`): the alias, with its
own gas, where the contract lets anyone claim to the wallet; else the wallet.
Claim asks for Unlock only when a part is the wallet's own, so the wallet's
gas is checked only then. With the alias short of gas, the wallet sends them all.

- the airdrop: `airdrop.claimAirdropFor(wallet)` (anyone; minted to the
  wallet, `C/SatoriAirdrop.sol:118-124`);
- the on-chain rewards: `hub.claimFor(wallet, wallet)`: anyone may claim to
  the credited address (D8's Rewards upgrade, contract ce2ce664, 2026-10-29).
  While the wallet names a claimer of its own, that reverts `Unauthorized` in
  the dry run and the wallet sends `hub.claim()`;
- the merkle drop: `merkle.claimMerkle(wallet, amountWei, proof)` (anyone;
  paid to the wallet, the proof bound to it: D8's upgrade, contract
  fd7edee3), checked by a dry run too; the wallet's own `claimMerkle(amountWei,
  proof)` where that is refused.

1. **On-chain rewards**: `hub.claim()` (`C/next/SatoriHub.sol:802`) when
   `lens.getTotalClaimableRewards(wallet)` > 0, as the dapp
   (`UI/hooks/useDashboard.ts:128,288-311`). The wallet earns as a staker:
   its share of the alias's correct calls (fee 0), folded in at claim time
   (`C/SatoriRewards.sol:1285-1320`). Lite never claims these.
2. **Merkle**: `GET {central}/api/v1/merkle/proof/{wallet}` alone, as Lite
   (ROUTES:1321-1331). Its 404 says which case
   (`central/src/api/v1/endpoints/merkle.py:45-58`): "no reward drop has been
   published yet", or "… is not in the current drop". Then `merkle.claimMerkle(amountWei, proof)`
   when `amountWei > alreadyMintedTo(wallet)` (ROUTES:1360-1388, BC:94-104), or
   from the alias with the wallet's address first (above).
   The contract pays what its reserve allows and keeps the rest for a later
   claim (`C/SatoriMerkle.sol:196-201`), so the amount reported is
   `alreadyMintedTo` at the claim's block minus before.
3. **Airdrop**: `airdrop.claimAirdropFor(wallet)` by the alias, or the wallet's `claimAirdrop()`, when `claimableAirdrop(wallet)` > 0
   (ROUTES:1394-1440, BC:107-121).

**What can be claimed, before claiming** (2026-10-19; Home said 0 while the
wallet had an unclaimed drop: it summed only the first and the third). The
status reads all three: the lens's rewards, the airdrop, and the Satori
Service's reward drop, `max(0, amountWei − alreadyMintedTo(wallet))`
(`dropClaimable`), from central's proof for the wallet (`proofState`: cached,
asked again at most hourly, since central publishes a new drop after its
daily run, and kept from a claim's own call) and `alreadyMintedTo` in the
status multicall. No drop published, or this wallet not in it: 0. A central
without the route (prod on `main`): unknown (`null`), not 0; a central that
did not answer keeps the last answer and is asked again at the next read.
Nothing is shown as an error. `base().claimable` = `{ rewards, drop, airdrop,
total }` (`total`: the parts known). Home shows the total, the parts above 0
under it ("2 from the Satori Service · 1 airdrop"; all three on hover), the
Claimable card all three, a line each ("0 SATORI rewards", "3.6185 SATORI
from the Satori Service", "0 SATORI airdrop"), with Claim on their right only
when the total is above 0. Claim stays one button and runs the three.
Read-only, the wallet `0xda47…8c91`: central2's proof 3.61850955
SATORI, `alreadyMintedTo` 0, so 3.61850955 claimable.

**Gas.** While the wallet's ETH is under one transaction's gas (1.5M gas at
twice the gas price, the batch's measure; `wallet.lowEth`), a Claim the wallet
sends says "The wallet needs a little Base ETH for gas to claim." before it
tries (before Unlock too), and `claim()` throws it.
Stake the same way, on both keys: the alias signs two of its steps (and then
the daily batch), so while the alias is under that (`alias.noGas`) it says
"Before you can stake with this app, you must preload some gas.", and while
the wallet is, "The wallet needs a little Base ETH for gas to stake."
(2026-10-24: a raw "gas required exceeds
allowance (0)" before).

## Send: the passphrase each time

From the wallet: ETH (a plain transfer, estimated first, no pad), or SATORI
(`token.transfer`). Two steps (2026-10-19, the security
review):

1. **The review** (`base.quoteSend`, no key): the inputs are checked
   (`checkSend`: the asset, a 0x address, a positive amount; **the zero
   address is refused**, "The zero address (0x000…000) burns what is sent to
   it: refused."), and the fee is estimated
   from the wallet's address: "about" = the estimate at the latest base fee +
   the tip, "at most" = the gas limit (SATORI: + `HOOK_GAS`) at the max fee.
   The card shows **Check before sending**: the amount and the asset ("1.5
   SATORI"), the recipient in full, the fee ("about 0.00000013 ETH, at most
   0.0000003 ETH (Base ETH, from the wallet)"), the passphrase, **Send** and
   **Back** (the form again, as typed).
2. **Send** with the wallet's passphrase, asked each time, unlocked or not:
   the wallet is derived for this send alone and wiped after it
   (`withPassphrase`, [keys.md](keys.md#backup)), so a wallet left unlocked
   can't move funds without it. A wrong passphrase sends nothing.

`window.satori.quoteSend({ asset, to, amount })` is the review for agents
and `send({ asset, to, amount, passphrase })` the send.

<img src="../screenshots/send-review.png" alt="Check before sending: the amount, the recipient in full, the fee, the passphrase, Send and Back" width="320">

The card shows the alias's ETH as
daily batches of gas and warns below 7: a batch is counted at 1,500,000 gas
(the estimate + `HOOK_GAS`, which the node wants covered up front) at 2 × the
gas price. Measured on the fork: 408k gas for a round's first one-game batch,
645k–790k once it also scores the previous prediction.

### Scan a QR code

The Wallet tab scans a QR code, so an address is never typed: Send's To has **Scan** at its right end (shown where the
browser can ask for a camera: https, or localhost). It eases a panel open under
the form with the camera, the back one on a phone, and "Point the camera at the
QR code of a 0x address." Its frames are read by jsQR (`src/ui/scan.js`, loaded
on the first Scan as its own chunk), a few a second. A code is taken only when
it is an address alone or an EIP-681 link to one (`ethereum:0x…@8453`); an
ERC-20 transfer link (`ethereum:<token>/transfer?address=<to>`) gives its
`address`, never the token, and any other function nothing. A code with no
address says "That QR code holds no 0x address. Try another." and reading goes
on; a link or text that merely contains an address is not taken. The address
read fills To, checksummed, the camera goes off and the amount is asked; the
review then shows the recipient in full, as for a typed one. The camera also
goes off on Cancel, on another tab, when the app is hidden and on the review. A
camera the browser blocks says "The camera is blocked for this app: allow it in
the browser's settings, or type the address." Agents have no call for it: they
pass `to` (`e2e/scan.spec.js`).

<img src="../screenshots/scan-open-phone.png" alt="Send with Scan in the To field, the camera open under it reading a code that holds no address" width="320">

### Buy SATORI

People need a way to get SATORI. Under the balances, on Base mainnet only, **Buy SATORI on Uniswap**
opens Uniswap's swap from Base ETH into SATORI (`buyUrl`, `src/chain/config.js`)
in a new tab, the amount the person's to type. The app moves no funds for it: the person buys with a wallet app
there, and the line beside the link says to send the SATORI to this wallet
("Show address and QR code, above"); a connected wallet buys there itself, so
the line is not shown for one.

Some price sites still show SATORI's old contract (`SATORI_OLD_TOKEN_ADDRESS`,
`src/chain/mainnet.js`), so under that link, and in Receive, one line in
satorinet.io's words says it is the old one and not to buy it, its first six
and last four characters linking to its Basescan page (`oldContractNote`,
`src/ui/wallet.js`).

### Preload gas (2026-10-27)

The alias pays the daily batch's gas, so it needs Base ETH: the Wallet tab
shows its balance as **Preloaded** (beside the wallet's SATORI and ETH,
with about how many days it lasts) and a **Preload gas** button. The button
fills the Send form, ETH to the alias, with half the wallet's ETH, up to
0.1 ETH (`alias.preload`); the person can change the amount, then
sends as any Send (the review, the passphrase). Agents: `preloadGas()`.

## Vote

A vote burns the wallet's SATORI for a Satori contract game's weight, so
people can vote for a game without leaving this app, as the dapp's Vote panel does (`UI/hooks/useVoting.ts`,
`UI/components/VotePanel.tsx`), simplified. Lite has no voting.

- **What it is.** `hub.vote(gameId, amount)` burns `amount` SATORI from the
  caller (`token.burnFrom`) and adds it to the game's weight
  (`C/next/SatoriHub.sol:727-822`, `C/SatoriVoting.sol:270-299`): the tokens
  never come back and the weight stays (it moves only off a game that loses
  its approval, `moveVotes`, which the app doesn't offer). Each round's SATORI
  is split across the games predicted that round by their weight. The default
  game (1, the Sentiment stream "satori") has its own derived weight, 1% of
  all (`DEFAULT_SHARE_BPS`, at least 1 SATORI's), and takes no votes
  (`CannotVoteDefault`). A game is open for votes once the admin approves it
  (`gameApproved`, else `GameNotApproved`), binary games only
  (`GameNotMintEligible`), while the hub's vote capability (bit 7) is on.
- **Reads.** `chain.votes(gameIds)`, one multicall: `gameApproved` for each
  game, `totalBurnedWeight` (all approved games' weight) and
  `defaultDerivedWeight`; a game's share of a round is its `weightOf` over
  the two together. `chain.streams()` also gives each stream's latest value
  (`getLatestUpdateInfo`'s, which it read already). `base.voteStreams()` puts
  them together with the names, the adapters' displays and the wallet's SATORI.
- **The write**, `chain.vote({ wallet, gameId, amount, onStep })`. Checked
  first, in one multicall, nothing sent otherwise (`VOTE_TEXT`, plain words):
  an amount above 0, within the wallet's SATORI, not the default game, an
  approved game, voting on. Then one `hub.voteWithPermit(gameId, amount,
  { value, deadline, signature })`: SATORI's ERC-2612 permit for the hub,
  signed by the wallet (`src/chain/permit.js`, shared with the payment
  channels: the domain from ERC-5267, checked against `DOMAIN_SEPARATOR`;
  the deadline chain time + 1 h); the hub tries it and `burnFrom` decides. A
  wallet that can't sign typed data (a wallet app without
  `eth_signTypedData_v4`; a person's no stops it instead) approves exactly
  the amount, then `hub.vote`: two transactions, as the dapp. Each write is
  simulated first, so a revert names its error. Then the game's weight is
  read until it shows the vote. Its steps (the `vote` task): "Sending…",
  "Waiting for Base to confirm…" ("Step 1 of 2: …" for approve, then vote),
  "Checking it on Base…". It needs Unlock and the wallet's Base ETH (said
  before it tries, as the Admin tab's actions).
- **A staked wallet** can vote: the alias's power drops by the amount.
- **The card**, Streams › **Contract Streams** (first, folded; read each
  time it opens): "Each round's SATORI is split across these games by their
  votes." and what was voted in all; each stream with a game, its name, its
  latest value in its own units (the adapter's `valueDisplay`, as the Game
  tab) and its votes: "Votes: 12 SATORI · 42% of each round" (the share once
  any votes exist), "No votes yet", the default game's "Its own share of each
  round (1%): takes no votes" (1% of all once enough is voted; under 99 SATORI
  in all its floor of 1 SATORI's weight is more), or "Not open for votes
  yet". A game open for votes has **Vote**, which
  eases open a composer under its row: "SATORI to burn", typed by the person
  (never a default), the wallet's balance beside it, "Voting burns this
  SATORI for good: it is destroyed and can't be taken back." in bold before
  **Burn and vote** and Cancel. Locked, the passphrase is asked in place
  (and the wallet locks again after). Under them one line eases in: the step
  with the small turning ring, then "Voted: 2 SATORI burned for
  SATORI/USDC.", or why not (red only for an error); the rows' votes are
  read again. The amount and the balance are checked before the passphrase.
- **Agents**: `votes()` (free to call) and `vote({ stream, amount })` (only
  on the person's request), in [/llms.txt](../../public/llms.txt).
- Not ported from the dapp: Max, moving weight off a game that lost its
  approval (`moveVotes`), the gasless relayer, creating streams.

<img src="../screenshots/vote-open-phone.png" alt="Streams › Contract Streams on a phone: SATORI/USDC's composer open, the amount, the balance, the burn said plainly, Burn and vote" width="320">

## Deviations from Lite and the dapp, and why

| Deviation | Why |
|---|---|
| Base streams come from the registry (`getAllDataStreams`, `binaryGameByStream`, `getHistoryPage`), not from the bridge's Nostr streams `satori-84532-1…32` (START:457-517); only games with voting weight > 0 are kept. | No relay needed, and the same values the engine anchors on; the dapp reads the registry too. The weight test replaces the bridge's choice: anyone can add streams for a tiny burn, and an unweighted game earns nothing (SatoriEngine.sol:828). |
| The forecast is made at batch time from the registry's history, horizon max(24 h, cadence) in n = max(1, floor(horizon / max(12 h, cadence))) equal steps; Lite reads its latest relay `_pred` (t2 at the stream's cadence). | Lite's step = cadence gives a 2 h horizon on an hourly stream for a 24 h game, and two days on a daily one; the rule here is one cadence ahead, and the round scores 24 h. |
| Due once per UTC round at the first check, not every 24 h from the last submit (START:1256-1274). | A tab is open part of the day ([when in the round](#when-in-the-round)). |
| Each game is simulated alone and only passing games are sent; Lite sends all. Lite's named-game wait (24 h since its last submit) and its resend without named games are not kept. | One stale game no longer sinks the batch. Lite needs the wait and the resend because it does not simulate; the simulate applies the contract's own named rule. |
| The hash is kept when the batch is sent and the batch stored after its receipt; Lite stores its time before sending. | A reverted send no longer loses the day, and a tab closed before the receipt never sends twice. |
| A batch not mined for 10 min is sent again at its nonce with a quarter more fee, within the ceiling; Lite never replaces one. | A stuck batch holds the alias's nonce: every later batch would wait behind it, silently (the review, 2026-10-19). |
| A batch refused for its nonce runs its check once more, at once; Lite shows the error and waits for its next check. | Where the day's run comes once (the app closed, woken for it) the next check is tomorrow's: the day was lost to a count read a block late (#help, 2026-12-28). |
| A max-fee ceiling on every transaction, the batch's and the wallet's (2 gwei by default); the tip from `eth_maxPriorityFeePerGas`. | Nobody watches the batch, and the RPC quotes the tip: a hostile one must not set what the wallet pays. Lite pays whatever the gas price is. |
| Central's contract addresses are never used (a different one is said in the feed); a build's pinned RPC is never overridden by central's `rpcUrl` or `explorerUrl`. Lite overlays central's config on its defaults (BCFG:66-88). | A central, or whoever controls it, must not choose the contracts the wallet talks to or the RPC that quotes its fees (the security review, 2026-10-19). |
| viem's CCIP-read is off. | A contract's revert must not make the page fetch a URL it names. |
| An RPC on another chain is refused. | A wrong RPC must not take writes. |
| `setAllowedDelegator(wallet)` is sent by the alias (the dapp); Lite does not. | Only our wallet can stake with the alias. |
| Referral: the wallet's `setReferral` at Stake, and an invite link with the wallet's address; the dapp sets the predictor's through `predictMultipleWithReferral`, and Lite has none. | The wallet is the earner here ([Referral](#referral-invite-links)); the alias's referral would never be paid. |
| `hub.claim()` when the lens says > 0 (the dapp); Lite never claims on-chain rewards. | They are the wallet's staking earnings. |
| Words: Lite's "Stake" / "Unstake", not the dapp's. | The app's Lock/Unlock is the passphrase. |
| A send has a review step (the recipient in full, the amount, the asset, the fee), asks for the passphrase each time, and refuses the zero address; Lite sends from its unlocked dashboard. | The security review (2026-10-19): an unlocked tab must not move funds without the passphrase, and a typo should be seen before it is sent. |
| The wallet's Base address is computed from its public key, in clear in the keys record. | Status without Unlock; Lite needs the decrypted wallet. |
| The dev server's default RPC is a local fork (`/rpc`). | By default a dev checkout does not send to a public chain. |
| Every contract write's gas limit is the estimate + 500,000. | The token's try/catch hook ([issue](../issues/token-hook-gas-estimate.md)). |
| Stake is offered as advice, and a stake out of sync is detected and shown (Lite and the dapp do neither). | The token-hook bug was live on D6 (fixed in D7): staking could freeze the wallet, through anyone else's transaction. |
| A Sentiment stream (a signed counter) is forecast on changes (`bar1d`). | Lite's engine falls back to the last value, which votes DOWN forever. |
| A tie (the forecast equals the latest value) follows the stream's last move; only a flat history is DOWN. Lite answers DOWN on every tie (`direction_from`, BP:141-143). | A no-opinion model should not cast the same DOWN on every stream and every neuron. |

## UI and agents

- The wallet's Base address is in **Settings › Keys** and under the **Wallet**
  tab's "Show address and QR code"; the alias's is on **Satori Contract**.
  Home has the claimable rewards with Claim and the wallet, and on a computer
  the gas in days ([health.md](health.md)).
- The **Wallet** tab's **Base** card: the wallet's SATORI and ETH, "Preloaded"
  (the alias's ETH, [Preload gas](#preload-gas-2026-10-27)) and Send (SATORI or
  ETH: [the review and the passphrase each
  time](#send-the-passphrase-each-time)). Under it: Preload gas, with a red line
  once staked when that gas runs low (`base-low-gas`); Staking ("Staked: 100
  SATORI with this app", or "Not staked: Stake with this app, below"), Stake
  with this app or Unstake, and who plays (`base-play`, Satori Daily linked);
  Claimable ([rewards, from the Satori Service, airdrop](#claims)), with Claim
  when above 0; then **Details** (`base-details`, closed until tapped), holding
  only the chain, the round and the RPC in plain words (the URLs on hover).
  Under the Claimable card, a link to BaseScan's list of the wallet's SATORI
  transfers (`base().transfers`, null on a local fork): what it has been paid
  over time, the rewards among them.
- **Satori Contract** has the alias's gas in daily batches (`base-alias`, red
  once staked and under 7), the last batch (`base-last-batch`: round, time,
  each game's direction, what was left out, the tx), the last check and the
  next (`base-check`; "Waits until you stake" until then), and the Referral
  card with your invite link (`<origin>/?ref=<the wallet>`, with Copy:
  [Referral](#referral-invite-links)).
- Stake, Unstake and a Claim the wallet must send ask for the passphrase in
  place while the wallet is locked, and lock it again after
  ([keys.md](keys.md#the-wallet-locks-on-its-own)). Each action lists its
  transactions in its card, linked to the explorer except on a local fork;
  Stake's and Unstake's in plain words ("Alias: fee to 0"; the call on hover).
- **Settings › Advanced**: "Base RPC" and "Max fee (gwei)", prefilled with
  what is stored, both checked before either is saved (`base.setSettings`).
- Agents: `window.satori`'s Base methods and their shapes are in
  [/llms.txt](../../public/llms.txt), the one reference.

## Storage

`meta` keys only, no migration: `base_rpc_url` and `base_max_fee_gwei` (the
settings), `base_pending_batch` (a batch sent and not yet confirmed: its
round, hash, games, dropped; since 2026-10-19 also `nonce`, `gas`, `fees`
(wei, decimal strings), `sentAt` (local seconds), and once stuck `hashes`
(each sent) and `stuck` ({ at, fee, replaced } or { at, ceiling, fee, max });
`base().pendingBatch`) and `base_last_batch` (the last batch mined, above; a
game's `latest` and `forecast` as decimal strings; a batch from before the
horizon rule has `t2` instead) ([storage.md](storage.md)). The
config cache (1 h) is in memory and per central: another central URL is
asked at once.

## Testing

- `npm test`: `src/chain/chain.test.js` (viem against `test/fake-rpc.js`, a small
  in-memory Satori behind a custom transport: the status multicall,
  stake and unstake, streams kept by voting weight, votes (the checks,
  the permit, approve then vote, a staked wallet, a connected wallet), per-game
  simulation, payload bytes, fees from `eth_maxPriorityFeePerGas` and the
  pad, the max fee on every write and on a send's quote, CCIP-read off (an
  `OffchainLookup` revert fetches nothing), receipts, claims' branches,
  sends), `src/neuron/base.test.js` (the
  batch flow: forecast, direction, a named game dropped by its simulate,
  unweighted games left out, the hash kept at send and waited for, the round
  from the block, the fee ceiling, persist only after success, the schedule;
  the merkle claim's 404s and a partial payment; an RPC on another chain),
  `abi.test.js` (every ABI entry against the deployed D7 build,
  `test/fixtures/abi-deployed.json`, and, when the public RPC answers, against
  the deployed code: every selector, and each view's answer in the shape
  `abi.js` decodes; a local build of the contracts can run ahead of the chain,
  so it is not the reference; D7's snapshot came from the dapp's ABI files,
  `contract/satori-ui/src/contracts`, regenerated in its commit),
  `config.test.js` (central's addresses only when they are the bundle's, the
  ones that differ listed; its rpcUrl and explorer only without a pinned RPC;
  a build's pinned RPC then publicnode), and the keys' Base addresses against
  viem.
- `npm run e2e`: `e2e/base.spec.js`, the app with the same fake chain behind
  `/rpc` and a stub central serving a merkle proof: status, Unlock, Stake,
  the batch, claims, Unstake, a send through its
  review (the zero address refused, the
  recipient in full and the fee, Back, a wrong passphrase sending nothing),
  `quoteSend()` and `send()` needing the passphrase while unlocked, Claim's
  inline Unlock locking again after, and `stake()` / `unstake()` from the
  agent API.
- `e2e/vote.spec.js`, against the local fork on :8545 (skipped when it is
  not running): a stream approved there, Streams › Contract Streams on a
  phone, Vote, the amount, Burn and vote with the passphrase in place, the
  weight read again; `e2e/agent.spec.js`'s "votes by call", on the fork too:
  `votes()` and `vote()`, their checks, a staked wallet's vote.
- Against a fork: `BASE_FORK=http://127.0.0.1:8546 npx vitest run
  src/chain/fork.test.js` runs the chain module against the real contracts
  on an anvil fork (written on D6; not run on D7, whose airdrop table is
  closed, which `scripts/fork.mjs` `airdrop` needs) (`node scripts/fork.mjs start --port 8546`):
  stake (three steps), the registry's streams (a new junk stream left
  out: no voting weight) and history, a batch and
  `AlreadyPredicted` after it, the airdrop and merkle claims a round later
  (and that the alias's power then equals the wallet's balance), unstake,
  a SATORI send, an ETH send.

### Live, in the running app (2026-10-15)

The dev server (`/rpc` → the fork on 8545), a fresh throwaway browser
profile, central2 for register (its `base/config` answered, so the card says
"central addresses"), its merkle routes stubbed with the fork's proof:

1. Funded: the wallet 100 SATORI and 0.1 ETH, the alias 0.1 ETH. Before:
   `predictionDelegateInfo(wallet).delegate` 0x0, `effectivePredictorFee(alias)`
   1000, `transferLockedUntil(wallet)` 0.
2. Unlock → Stake: `setPredictorFee(0)` and
   `setAllowedDelegator(wallet)` by the alias, `delegatePredictionPower(alias)`
   by the wallet. After: `predictionDelegateInfo(wallet)` = the alias, the alias's
   power 100 SATORI, fee 0, `transferLockedUntil` 16,777,215.
3. 10 s later the alias's batch, on its own: round 20741, game 1 DOWN;
   `predictedStreamsCount(alias, 20741)` = 1.
4. Airdrop loaded (600) and a merkle root (5); a round later: the next batch
   (round 20742), then Claim: merkle 5 SATORI and airdrop 100.69 SATORI
   claimed, on-chain rewards skipped (the lens said 0: a staker's share
   needs its loyalty, which lags). The alias's power followed the wallet's
   balance (205.69). Batches each round to 20752, the deployer predicting
   every other round so the default stream moves; at round 20752 the lens
   said 341.82 SATORI and Claim sent `hub.claim()`: claimed.
5. Unstake at round 20752: `transferLockedUntil` 20753. A SATORI
   send was refused in round 20752 ("until round 20753") and the card still
   said locked in round 20753; in round 20754 it said free and 1 SATORI
   went to 0x…dEaD.

After the review (the same day, a fresh fork and profile): a junk stream
made with `fork.mjs stream` (stream 2, game 2, voting weight 0) was on the
registry; Unlock → Stake (three transactions, listed on the card); 10 s
later the alias's batch held one game, game 1 DOWN (`predictedStreamsCount`
1), stream 2 left out; the card's first fact named the RPC "/rpc: the local
fork of Base Sepolia"; Unstake: `transferLockedUntil` 20742 at round
20741.

The finishing pass's smoke (2026-10-15 21:05, a fresh profile, the UI only):
setup, Poll now (central2: 83 of 83 accepted), subscribe to `demo-walk` on
the test relay, `fork.mjs fund` (the alias 0.1 ETH; the wallet 0.1 ETH and
50 SATORI), Unlock → Stake (three transactions) → 12 s later the
alias's batch, round 20741, game 1 DOWN.

The staking words, live (2026-10-18 01:48 UTC chain time, a fresh profile on
the dev app, the fork; `fork.mjs fund`: the alias 0.1 ETH, the wallet 0.1
ETH and 100 SATORI): Home's card said "Your wallet's SATORI isn't earning on
Base. Stake with this app." (button Stake, chip "Not staked"); Settings ›
Unlock, then the Wallet's "Stake with this app": "Staked with this
neuron." with its three transactions, Staking "Staked: 100 SATORI with this
neuron", Transfers "Staked SATORI can't be sent until you unstake"; 19 s
later the alias's batch, round 20744, game 1 DOWN, and Home's Base chip
"Round 20744 sent", the wallet "100 SATORI · staked"; Unstake: "Unstaked.",
Transfers "SATORI can be sent from Oct 20, 00:00 UTC (round 20746)",
`transferLockedUntil` 20745; `window.satori` has `stake` and `unstake`, the old names gone.
The Wallet's card staked, with the batch and the Stake transactions
(`docs/screenshots/base.png`), and Home then
([phone](../screenshots/home-staked-live-phone.png),
[computer](../screenshots/home-staked-live-desktop.png)).

## The local fork (dev)

`node scripts/fork.mjs` (anvil 1.8.5 at `~/.foundry/bin`):

- `start [--port 8545]`: an anvil fork of Base Sepolia (chain 84532, the real
  addresses) with 2 s blocks, as Base makes them, so chain time moves.
- `fund <address…> [--eth 0.1] [--satori 100]`: ETH by `anvil_setBalance`;
  SATORI from the deployer (`0x9d31…8817`, impersonated).
- `airdrop <address> <SATORI>`: loads an airdrop allocation.
- `merkle <address> <SATORI>`: sets a merkle root over that address and a
  filler entry, and prints the proof as central's `/merkle/proof` shape (a
  stub central serves it). The merkle lane's reserve is 0 in the round D6
  was deployed and accrues each round, so claim a round later.
- `advance [days]`: moves chain time and mines.
- `predict [up|down]`: the deployer predicts the default game, so the default
  stream's next value moves (and stakers' rewards can show).
- `stream [name]`: a new stream from the deployer (a 0.001 SATORI burn) with
  one value; its game has no voting weight, so the batch leaves it out.
- `approve <gameId>`: the admin (read from the contract, impersonated)
  approves the game: open for votes ([Vote](#vote)).
- `grief <address>`: the token-hook bug: 1 wei of SATORI from the deployer
  with the bare gas estimate, as any wallet sends it; it prints the hook
  events (`TransferHookFailed` on anvil). A staked wallet is then out of
  sync and can't unstake until D7.
- `stop [--port 8545]`: stops the fork `start` began (its pid is in
  `.fork.<port>.pid`, its log in `.fork.<port>.log`).
