// Base (docs/design/base.md): the D7 contracts over viem, as Satori Lite calls
// them (base_predict.py, base_claim.py) and as the dapp goes further
// (hub.claim, setAllowedDelegator). Keys are injected per call: our signers
// ({ evmAddress, signDigest }, src/keys), viem accounts, or 0x private keys
// (tests and scripts). Nothing here stores a key.
//
//   const chain = createChain({ config, transport })
//   await chain.status({ alias, wallet })        // one multicall, no key needed
//   await chain.delegate({ alias, wallet }) / chain.undelegate({ wallet })
//   await chain.streams() / chain.history(id) / chain.simulateGame(alias, game) / chain.sendBatch(alias, games)
//   await chain.claimRewards(wallet) / claimMerkle(wallet, proof) / claimAirdrop(wallet) / sendEth / sendSatori
//   await chain.votes(gameIds) / chain.vote({ wallet, gameId, amount })   // SATORI burned for a game's weight
//   createChannels({ chain, config })              // payment channels on this chain (channels.js)
import {
  BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, custom, decodeFunctionData, encodeFunctionData, encodePacked, formatEther, formatGwei,
  hashTypedData, hexToBytes, keccak256, serializeSignature, serializeTransaction, zeroAddress, WaitForTransactionReceiptTimeoutError,
} from 'viem';
import { privateKeyToAccount, toAccount as customAccount } from 'viem/accounts';
import { base as baseMainnet, baseSepolia } from 'viem/chains';
import {
  adapterUiAbi, airdropAbi, engineAbi, erc20PermitAbi, gamesAbi, hubAbi, lensAbi, merkleAbi, multicall3Abi, pairAbi, registryAbi, rewardsAbi, safeAbi,
  splitterAbi, tokenAbi, uupsAbi, votingAbi,
} from './abi.js';
import { approveFor, signPermit } from './permit.js';
import { serial } from '../util.js';

export const ROUND_S = 86400; // a round is a UTC day (SatoriToken.sol:329-331)
export const UP = 1; // base_predict.py:23-24
export const DOWN = 2;
export const HISTORY = 768; // the registry's ring (SatoriRegistry.sol HISTORY_SIZE)
export const DEFAULT_GAME = 1; // the default stream's game: its own share of each round, no votes (SatoriVoting.sol:47-59)
const CAP_VOTE = 7; // the hub's capability bit for voting (SatoriHub.sol:144)
/**
 * Gas over eth_estimateGas on every write. The token runs its transfer hook in
 * a try/catch (SatoriToken.sol:831-842), so the estimate is the least gas at
 * which the hook may fail silently: SATORI minted or sent to a staked wallet
 * then leaves the alias's power short, and the wallet can never unstake
 * (Panic 0x11, docs/issues/token-hook-gas-estimate.md). Unused gas is
 * not charged.
 */
export const HOOK_GAS = 500_000n;
const SETTLE_MAX_MS = 15_000; // settled()'s reads and waits together: by the clock too, as a hidden page's timers come late
/** The contracts behind upgradeable proxies (SatoriUUPS), as config names. */
export const UPGRADEABLE = ['rewards', 'engine', 'hub', 'voting', 'registry', 'games', 'merkle'];

/**
 * SATORI's price in USDC at a tick of its pool ({ decimals0, decimals1, symbol0, symbol1 }), or null: the pool's own
 * price is token1 per token0, the decimals' gap applied (streamOrientation.js displayValueOf, which this module cannot
 * import: it imports UP and DOWN from here).
 */
export function satoriPrice(tick, pool) {
  const native = 1.0001 ** tick * 10 ** (pool.decimals0 - pool.decimals1);
  const price = pool.symbol1 === 'SATORI' ? 1 / native : native;
  return Number.isFinite(price) && price > 0 ? price : null;
}
export const same = (a, b) => typeof a === 'string' && typeof b === 'string' && !!a && a.toLowerCase() === b.toLowerCase();

/** The one-byte payload: solidityPacked(['uint8'], [direction]) (base_predict.py:237). */
export const payload = (direction) => encodePacked(['uint8'], [direction]);

/**
 * Our signer, a connected wallet (src/keys/connect.js), a viem account, or a 0x private key → a viem account. Our
 * signer signs transactions and EIP-712 typed data (a channel's vouchers, a token's permit: channels.js) by its digest,
 * inside the signer. A connected wallet is a JSON-RPC account: its wallet app signs, and sends its transactions (write).
 */
export function toAccount(key) {
  if (typeof key === 'string') return privateKeyToAccount(key);
  if (key?.signTransaction || key?.type === 'json-rpc') return key;
  if (key?.provider) {
    const app = createWalletClient({ account: key.evmAddress, transport: custom(key.provider) });
    return { address: key.evmAddress, type: 'json-rpc', provider: key.provider,
      signTypedData: (typedData) => app.signTypedData({ account: key.evmAddress, ...typedData }).catch(plainNo),
      signMessage: ({ message }) => app.signMessage({ account: key.evmAddress, message }).catch(plainNo) };
  }
  if (!key?.signDigest) throw new Error('No key to sign with');
  return customAccount({
    address: key.evmAddress,
    async signTransaction(tx, { serializer = serializeTransaction } = {}) {
      const signable = tx.type === 'eip4844' ? { ...tx, sidecars: false } : tx;
      return serializer(tx, key.signDigest(hexToBytes(keccak256(serializer(signable)))));
    },
    async signMessage() { throw new Error('Not supported'); },
    async signTypedData(typedData) { return serializeSignature(key.signDigest(hexToBytes(hashTypedData(typedData)))); },
  });
}
const addressOf = (key) => (typeof key === 'string' && key.length === 42 ? key : toAccount(key).address);

/**
 * A simulate's or a send's custom error name ('reverted' for a bare revert);
 * null when it is not a revert. viem also reads a node's internal error
 * (-32603) as a revert with only a message: one with neither revert data nor
 * "revert" in its message is the RPC failing, not the contract (as the dapp's
 * isTransient, satori-ui/src/utils/rpcProvider.ts:45-71).
 */
export function revertName(err) {
  const rev = err instanceof BaseError && err.walk((e) => e instanceof ContractFunctionRevertedError);
  if (!rev) return null;
  if (rev.data?.errorName) return rev.data.errorName;
  return rev.raw !== undefined || /revert/i.test(rev.reason ?? '') ? 'reverted' : null;
}

/** A Solidity panic's code (0x11: an arithmetic underflow or overflow), or null when it is not a panic. */
export function panicOf(err) {
  const rev = err instanceof BaseError && err.walk((e) => e instanceof ContractFunctionRevertedError);
  return rev?.data?.errorName === 'Panic' ? Number(rev.data.args?.[0]) : null;
}

/**
 * The max fee per gas over the ceiling (Settings' max fee): refused before anything is sent, for every transaction,
 * the wallet's and the alias's (the security review, 2026-10-19: an RPC quoting a huge tip must not be paid).
 */
export class FeeCeilingError extends Error {
  constructor(maxFeePerGas, ceiling) {
    super(`Gas is above the max fee: ${formatGwei(maxFeePerGas)} gwei > ${formatGwei(ceiling)} gwei. `
      + 'Try again later, or raise the max fee in Settings › Advanced › Base.');
    this.name = 'FeeCeilingError'; // no bigint fields: an error crossing to an agent's page.evaluate must serialize
  }
}

/**
 * A vote's checks and the voting contract's errors (SatoriVoting.sol:294-299), in plain words (the dapp's VotePanel).
 * vote() says them before anything is sent; errorText says the contract's should a simulate meet one.
 */
export const VOTE_TEXT = {
  amount: 'Enter how much SATORI to burn: more than 0.',
  over: (balance) => `That is more than the wallet's ${formatEther(balance)} SATORI.`, // balance: wei; a send's too (heldSatori)
  closed: 'Voting is not switched on in the Satori contract right now.',
  CannotVoteDefault: 'The default game gets its own share of each round, and takes no votes.',
  GameNotApproved: 'This game is not open for votes yet.',
  GameNotMintEligible: 'Only a game the round pays can take votes.',
  ZeroVote: 'Enter how much SATORI to burn: more than 0.',
};
const VOTE_ERRORS = ['CannotVoteDefault', 'GameNotApproved', 'GameNotMintEligible', 'ZeroVote'];

/** Contract errors said in plain words. */
const PLAIN = {
  HookFailedWithoutReason: 'The transaction ran out of gas; try again', // a starved transfer (D7)
  Locked: 'This wallet predicted or unstaked this round, so it can stake from the next round.',
  DelegateActive: 'The node this wallet stakes with predicted this round, so it can switch from the next round.',
  ...Object.fromEntries(VOTE_ERRORS.map((k) => [k, VOTE_TEXT[k]])),
};

/** An error in a line: the contract's error name (or its plain words), a wallet app's no, else viem's short message. */
export function errorText(err) {
  if (declined(err)) return DECLINED;
  const name = revertName(err);
  if (name) return PLAIN[name] ?? `reverted: ${name}`;
  return String(err?.shortMessage ?? err?.message ?? err).split('\n')[0];
}

/** The person said no in their wallet app (EIP-1193 4001), however viem wrapped it. */
function declined(err) {
  for (let e = err; e; e = e.cause) if (e.code === 4001 || e.name === 'UserRejectedRequestError') return true;
  return false;
}
export const DECLINED = 'Declined in the wallet app.';
/** A wallet app's no, too little ETH, and a nonce already used, in one line (else the error as it was). */
const plainNo = (err) => {
  if (declined(err)) throw Object.assign(new Error(DECLINED), { code: 4001 });
  for (let e = err; e; e = e.cause) if (e.name === 'InsufficientFundsError') throw new Error(NO_FUNDS);
  if (usedNonce(err)) throw new Error(USED_NONCE, { cause: err });
  throw err;
};
export const NO_FUNDS = 'Not enough Base ETH for this and its fee.';
/** A send the node refused for its nonce, already used by another transaction of the key: nothing was sent. */
export function usedNonce(err) {
  for (let e = err; e; e = e.cause) if (e.name === 'NonceTooLowError') return true;
  return false;
}
// True whichever it was: another tab or device, a send of ours the node asked had not counted, or this very one, landed
// and sent again by the transport after its answer was lost. So never a bare "try again": that could send twice.
export const USED_NONCE = 'Base has a newer transaction from this wallet already: check what went through before trying again.';

/**
 * @param {{config: object, transport: any, pollingInterval?: number, settle?: {tries: number, ms: number},
 *   maxFee?: () => Promise<bigint|null>}} opts
 *   settle: re-reads after a write until it shows (Lite: 5 × 1 s, routes.py:1449-1463);
 *   maxFee: the ceiling on every transaction's max fee per gas, in wei (Settings), asked at each write (none: no check)
 */
export function createChain({ config, transport, pollingInterval = 1000, settle = { tries: 5, ms: 1000 }, maxFee = async () => null }) {
  const known = config.chainId === baseMainnet.id ? baseMainnet : baseSepolia;
  const chain = { ...known, contracts: { ...known.contracts, multicall3: { address: config.multicall3 } } };
  // ccipRead off: a contract's revert must never make the page fetch a URL it names (EIP-3668 off-chain lookups)
  const client = createPublicClient({ chain, transport, pollingInterval, ccipRead: false });
  const c = (name, abi) => (functionName, args = []) => ({ address: config[name], abi, functionName, args });
  const engine = c('engine', engineAbi);
  const games = c('games', gamesAbi);
  const registry = c('registry', registryAbi);
  const hub = c('hub', hubAbi);
  const rewards = c('rewards', rewardsAbi);
  const lens = c('lens', lensAbi);
  const token = c('token', tokenAbi);
  const merkle = c('merkle', merkleAbi);
  const airdrop = c('airdrop', airdropAbi);
  const voting = c('voting', votingAbi);
  const satoriErc20 = c('token', erc20PermitAbi); // SATORI's allowance and permit (permit.js)
  const mc3 = c('multicall3', multicall3Abi);
  const roleCall = { rewards, hub, engine, voting, registry, games, token, merkle, airdrop,
    // the upgradeable ones' upgrade calls (docs/design/safe.md): 'uups.hub' and so on
    ...Object.fromEntries(UPGRADEABLE.map((n) => [`uups.${n}`, c(n, uupsAbi)])) };
  const read = (call) => client.readContract(call);
  const many = (contracts) => client.multicall({ contracts, allowFailure: false });
  /** A multicall whose calls may each fail, but not its request (viem gives that to each entry as aggregate3's): that throws. */
  const some = async (contracts) => {
    const results = await client.multicall({ contracts, allowFailure: true });
    const lost = results.find((r) => r.error?.functionName === 'aggregate3');
    if (lost) throw lost.error;
    return results;
  };
  /** A SATORI send within `from`'s balance, else said in a line before anything is asked (vote's words), not viem's revert. */
  async function heldSatori(from, wei) {
    const balance = await read(token('balanceOf', [from]));
    if (wei > balance) throw new Error(VOTE_TEXT.over(balance));
  }
  /** The hub's no to `wallet` staking with `to` this round, its error's name, or null (C/next/SatoriHub.sol:767-781). */
  async function stakeRefusal(wallet, to, current) {
    const round = await read(token('getCurrentRound'));
    if (!same(current, zeroAddress)) return (await read(engine('predictedStreamsCount', [current, round]))) !== 0n ? 'DelegateActive' : null;
    const [predicted, [left, unstakedRound]] = await many([engine('predictedStreamsCount', [wallet, round]),
      hub('lastPredictionDelegation', [wallet])]);
    const unstakedNow = BigInt(unstakedRound) === round;
    return (unstakedNow || predicted !== 0n) && !(unstakedNow && same(left, to)) ? 'Locked' : null;
  }
  /**
   * Each Uniswap V3 pool's pair: { decimals0, decimals1, symbol0, symbol1 }, or null where the pool or one of its
   * tokens does not answer, in the order of `pools`. Two multicalls: the pools' tokens, then each token's symbol and
   * decimals, once.
   */
  async function poolPairs(pools) {
    const of = (address) => (functionName) => ({ address, abi: pairAbi, functionName });
    const tokens = (await some(pools.flatMap((p) => ['token0', 'token1'].map(of(p)))))
      .map((r) => (r.status === 'success' ? r.result : null));
    const asked = [...new Set(tokens.filter(Boolean))];
    const said = asked.length ? await some(asked.flatMap((t) => ['symbol', 'decimals'].map(of(t)))) : [];
    const facts = new Map(asked.map((t, i) => [t, said[2 * i].status === 'success' && said[2 * i + 1].status === 'success'
      ? { symbol: said[2 * i].result, decimals: said[2 * i + 1].result } : null]));
    return pools.map((_, i) => {
      const [a, b] = [facts.get(tokens[2 * i]), facts.get(tokens[2 * i + 1])];
      return a && b ? { decimals0: a.decimals, decimals1: b.decimals, symbol0: a.symbol, symbol1: b.symbol } : null;
    });
  }
  /** A call run from `from` without sending: null when it would pass, else the revert's name; RPC errors throw. */
  const dryRun = async (call, from) => {
    try {
      await client.simulateContract({ ...call, account: addressOf(from) });
      return null;
    } catch (err) {
      const name = revertName(err);
      if (name === null) throw err;
      return name;
    }
  };

  // One write at a time, for both keys: the batch and a setup step never race for the alias's nonce.
  const queued = serial();
  const requestsOf = (list) => list.map((g) => ({ gameId: g.gameId, payload: payload(g.direction) }));
  // with a referrer: the sender's referral is set first if it has none (the dapp's first prediction from an invite)
  const batchCall = (list, referrer = null) => (referrer ? engine('predictMultipleWithReferral', [referrer, requestsOf(list)])
    : engine('predictMultipleWithPayloads', [requestsOf(list)]));

  /**
   * EIP-1559 fees: the tip the node suggests (eth_maxPriorityFeePerGas) and a
   * max fee of 2 × the latest base fee + the tip (Lite's 2× margin,
   * evm.py:74-75, on the base fee rather than the gas price).
   */
  async function fees() {
    const [block, tip] = await Promise.all([client.getBlock(), client.estimateMaxPriorityFeePerGas()]);
    return { maxFeePerGas: 2n * (block.baseFeePerGas ?? 0n) + tip, maxPriorityFeePerGas: tip };
  }
  /**
   * The review's ETH amount: `value`, or, when it fits the balance but not with the fee (`cost`, the most the gas can
   * take), the balance less the fee ("all of it"). Only the review sizes it: the send takes the amount confirmed.
   */
  async function fitted(from, value, cost) {
    const balance = await client.getBalance({ address: from });
    return value <= balance && value + cost > balance && balance > cost ? balance - cost : value;
  }
  /** `fee`, if its max fee per gas is within the ceiling; else FeeCeilingError. */
  async function capped(fee) {
    const ceiling = await maxFee();
    if (ceiling != null && fee.maxFeePerGas > ceiling) throw new FeeCeilingError(fee.maxFeePerGas, ceiling);
    return fee;
  }

  // One past the highest nonce each of our keys is known to have used: its last send mined here, or one a node refused as used.
  const used = new Map();
  /**
   * Our key's next nonce: the node's count of its sends, or one past what we know it used, whichever is higher. The RPC
   * is load-balanced and can still count from before our last send (satorilib's EvmClient.send, chain/evm.py:85-86).
   */
  const nextNonce = async (address) => Math.max(await client.getTransactionCount({ address, blockTag: 'pending' }), used.get(address) ?? 0);
  /**
   * A send of our key refused. For its nonce: the node it went to counts that one as used, so the count we read was from
   * before it (the key sent from another tab or device, or the node asked lags). The key's next send starts past it, and
   * the refusal is thrown once the node we read from shows it used too (the re-reads after a write): what a caller reads
   * next is not from before it. Any refusal in one line where it has one (plainNo).
   */
  const refused = (address, nonce) => async (err) => {
    if (usedNonce(err)) {
      used.set(address, nonce + 1);
      await settled(async () => (await client.getTransactionCount({ address })) > nonce);
    }
    plainNo(err);
  };
  /**
   * One transaction of `account`, sent and mined: `send(writer, at)` → its hash, `at` our key's next nonce ({ nonce }), or
   * {} for a connected wallet, which keeps its own (the wallet app may have sent from this account itself);
   * onSent(hash, nonce) at once; then its receipt (`timeout` ms, viem's 3 min by default), throwing unless it succeeded.
   */
  async function sendAs(account, send, what, { onSent, timeout } = {}) {
    const ours = account.type !== 'json-rpc';
    const [writer, nonce] = await Promise.all([writerFor(account), nextNonce(account.address)]);
    const hash = await send(writer, ours ? { nonce } : {}).catch(ours ? refused(account.address, nonce) : plainNo);
    await onSent?.(hash, nonce);
    const mined = await receiptOf(hash, what, timeout);
    if (ours) used.set(account.address, nonce + 1);
    return mined;
  }

  /**
   * As satorilib's EvmClient.send (evm.py:60-93): simulate and estimate first
   * (a revert throws, naming the error, before any gas), the limit with
   * HOOK_GAS over the estimate (or `pad`: more for a call that pays many), the fees within the ceiling (maxFee), send at the
   * account's next nonce (onSent(hash, { nonce, gas, maxFeePerGas,
   * maxPriorityFeePerGas }) at once: the batch keeps them to replace it if it
   * never mines), wait for the receipt, throw unless it succeeded (sendAs).
   */
  const write = (key, call, { fees: given, onSent, timeout, pad = HOOK_GAS } = {}) => queued(async () => {
    const account = toAccount(key);
    const { request } = await client.simulateContract({ ...call, account });
    const [estimate, fee] = await Promise.all([client.estimateContractGas({ ...call, account }), (given ? Promise.resolve(given) : fees()).then(capped)]);
    const gas = estimate + pad;
    return sendAs(account, (writer, at) => writer.writeContract({ ...request, gas, ...at, ...fee }), call.functionName,
      { onSent: (hash, nonce) => onSent?.(hash, { nonce, gas, ...fee }), timeout });
  });

  /**
   * Who sends a transaction: our signer's (signed here, sent to the RPC), or a connected wallet's app (it signs and
   * sends), once it is on this chain: switched, or added with the chain's EIP-3085 fields when it answers 4902 (as the
   * dapp: useWallet.ts).
   */
  async function writerFor(account) {
    if (account.type !== 'json-rpc') return createWalletClient({ account, chain, transport });
    const app = createWalletClient({ account: account.address, chain, transport: custom(account.provider) });
    if (await app.getChainId() !== chain.id) {
      try {
        await app.switchChain({ id: chain.id });
      } catch (err) {
        let e = err;
        while (e && e.code !== 4902) e = e.cause;
        if (!e) plainNo(err);
        await app.addChain({ chain: { ...chain, rpcUrls: { default: { http: [config.rpcUrl] } },
          blockExplorers: { default: { name: 'Basescan', url: config.explorerUrl } } } }).catch(plainNo);
      }
    }
    return app;
  }

  async function receiptOf(hash, what, timeout) {
    const receipt = await client.waitForTransactionReceipt({ hash, pollingInterval, ...(timeout ? { timeout } : {}) });
    if (receipt.status !== 'success') throw new Error(`${what} failed on-chain (${hash})`);
    return { hash, receipt };
  }

  /** The RPC is load-balanced and lags a block or two: re-read until `check` holds, then trust the receipt. */
  async function settled(check) {
    const end = Date.now() + SETTLE_MAX_MS;
    for (let i = 0; i < settle.tries; i++) {
      try { if (await check()) return true; } catch { /* a lagging or failing read: try again */ }
      if (Date.now() >= end) break;
      if (i < settle.tries - 1) await new Promise((r) => setTimeout(r, settle.ms));
    }
    return false;
  }

  const delegateOf = async (addr) => (await read(rewards('predictionDelegateInfo', [addr])))[0];
  /** A mined block's time. The node asked may be behind the one with the receipt: read again, and the transaction
   *  being mined is never lost to it: failing that, now, within seconds of the block. */
  const blockTime = async (blockNumber) => {
    let at = null;
    await settled(async () => { at = Number((await client.getBlock({ blockNumber })).timestamp); return true; });
    return at ?? Math.floor(Date.now() / 1000);
  };
  const minedOf = async (r) => ({ status: r.status, at: await blockTime(r.blockNumber), blockNumber: Number(r.blockNumber), hash: r.transactionHash });

  return {
    fees,
    // For modules on this chain (channels.js): its public client, and the write every contract call here goes
    // through (simulate, the pad, the max fee, one at a time with the rest, the receipt).
    client,
    write,
    config,
    /** What the RPC says it is (the app refuses a chain other than the config's). */
    chainId: () => client.getChainId(),

    /** A sent tx's { status, at (its block's time), blockNumber, hash }, or null if it is not mined within `timeout` ms. */
    async receipt(hash, { timeout = 60_000 } = {}) {
      let r;
      try {
        r = await client.waitForTransactionReceipt({ hash, pollingInterval, timeout });
      } catch (err) {
        if (err instanceof WaitForTransactionReceiptTimeoutError) return null;
        throw err;
      }
      return minedOf(r);
    },

    /**
     * The one of `hashes` (a batch and its replacements, all at one nonce) that was mined, as receipt() says it: each
     * looked up at once, then the latest waited for up to `timeout` ms; null when none is.
     */
    async minedAny(hashes, { timeout = 60_000 } = {}) {
      for (const hash of hashes) {
        const r = await client.getTransactionReceipt({ hash }).catch(() => null);
        if (r) return minedOf(r);
      }
      return this.receipt(hashes.at(-1), { timeout });
    },

    /** How many transactions `address` has had mined ('latest'), or sent ('pending'): the next nonce. */
    nonce: (address, blockTag = 'latest') => client.getTransactionCount({ address, blockTag }),

    /**
     * Everything the Base card shows, in one multicall (each read may fail on
     * its own) plus the gas price; on mainnet SATORI's price too (config.satoriPool).
     */
    async status({ alias, wallet }) {
      const calls = [
        ['round', token('getCurrentRound')], ['chainTime', mc3('getCurrentBlockTimestamp')],
        ['predictionPower', rewards('getPredictionPower', [alias])],
        ['aliasStill', engine('stillBalance', [alias])], ['aliasUnclaimed', rewards('unclaimedRewards', [alias])],
        ['aliasEth', mc3('getEthBalance', [alias])], ['aliasInfo', rewards('predictionDelegateInfo', [alias])],
        ['fee', rewards('effectivePredictorFee', [alias])], ['allowed', hub('allowedDelegator', [alias])],
        ['walletEth', mc3('getEthBalance', [wallet])], ['satori', token('balanceOf', [wallet])],
        ['walletInfo', rewards('predictionDelegateInfo', [wallet])], ['referral', rewards('referral', [wallet])],
        ['rewards', lens('getTotalClaimableRewards', [wallet])], ['airdrop', airdrop('claimableAirdrop', [wallet])],
        ['minted', merkle('alreadyMintedTo', [wallet])], // the reward drop paid so far: central's proof says the entitlement
        ...(config.satoriPool ? [['pool', { address: config.satoriPool.address, abi: pairAbi, functionName: 'slot0' }]] : []),
      ];
      const [results, gasPrice] = await Promise.all([
        client.multicall({ contracts: calls.map(([, call]) => call), allowFailure: true }),
        client.getGasPrice().catch(() => null),
      ]);
      const r = {};
      const errors = [];
      calls.forEach(([name], i) => {
        if (results[i].status === 'success') r[name] = results[i].result;
        else errors.push(`${name}: ${errorText(results[i].error)}`);
      });
      return {
        round: r.round == null ? null : Number(r.round),
        chainTime: r.chainTime == null ? null : Number(r.chainTime),
        gasPrice,
        alias: {
          address: alias, eth: r.aliasEth ?? null, delegate: r.aliasInfo?.[0] ?? null,
          // power: what is staked with it, in full at once; predictionPower: what counts this round (getPredictionPower:
          // its own still balance and unclaimed rewards, `own`, and the stakes that count already)
          power: r.aliasInfo?.[1] ?? null, predictionPower: r.predictionPower ?? null,
          own: r.aliasStill == null || r.aliasUnclaimed == null ? null : r.aliasStill + r.aliasUnclaimed,
          fee: r.fee ?? null, allowedDelegator: r.allowed ?? null,
        },
        wallet: {
          address: wallet, eth: r.walletEth ?? null, satori: r.satori ?? null, delegate: r.walletInfo?.[0] ?? null, referral: r.referral ?? null,
        },
        claimable: { rewards: r.rewards?.[0] ?? null, rewardsComplete: r.rewards?.[1] ?? null, airdrop: r.airdrop ?? null,
          minted: r.minted ?? null },
        price: r.pool ? satoriPrice(Number(r.pool[1]), config.satoriPool) : null, // USDC per SATORI (none off mainnet)
        errors,
      };
    },

    /**
     * Stake: Lite's ensure_delegation (base_predict.py:273-290) and the dapp's setup
     * (GameWalletPanel.tsx:536-595): the alias's fee to 0, the alias
     * accepts only this wallet, the wallet's delegatePredictionPower(alias). Each step
     * only when needed. onStep('send' | 'confirm', k, n) for each, then onStep('settle').
     * A `referrer` (the invite link's) is registered first, by the wallet, when it has none (set once, never the wallet
     * itself: the contract refuses both), so a failure leaves nothing staked.
     * → { steps: [{ step, by, hash }], settled }
     */
    async delegate({ alias, wallet, referrer = null, onStep = () => {} }) {
      const I = toAccount(alias);
      const V = toAccount(wallet);
      const look = () => many([rewards('effectivePredictorFee', [I.address]), hub('allowedDelegator', [I.address]),
        rewards('predictionDelegateInfo', [V.address]), rewards('referral', [V.address])]);
      const [fee, allowed, [delegate], referral] = await look();
      const refused = !same(delegate, I.address) && await stakeRefusal(V.address, I.address, delegate);
      if (refused) throw new Error(PLAIN[refused]); // before any step, so a stake the hub refuses costs no gas
      const todo = [
        referrer && !same(referrer, V.address) && same(referral, zeroAddress) && ['setReferral(referrer)', 'wallet', V, rewards('setReferral', [referrer])],
        fee !== 0 && ['setPredictorFee(0)', 'alias', I, rewards('setPredictorFee', [0])],
        !same(allowed, V.address) && ['setAllowedDelegator(wallet)', 'alias', I, hub('setAllowedDelegator', [V.address])],
        !same(delegate, I.address) && ['delegatePredictionPower(alias)', 'wallet', V, hub('delegatePredictionPower', [I.address])],
      ].filter(Boolean);
      const steps = [];
      for (const [i, [name, by, key, call]] of todo.entries()) {
        onStep('send', i + 1, todo.length);
        steps.push({ step: name, by, hash: (await write(key, call, { onSent: () => onStep('confirm', i + 1, todo.length) })).hash });
      }
      if (steps.length) onStep('settle');
      const ok = !steps.length || await settled(async () => {
        const [f, a, [d]] = await look();
        return f === 0 && same(a, V.address) && same(d, I.address);
      });
      return { steps, settled: ok };
    },

    /**
     * The votes (docs/design/base.md#vote): whether each game is approved (open for votes, and paid from the round),
     * what the approved games were voted in all (`burned`: the SATORI burned for them, their weight), and the default
     * game's own derived weight (1% of all, at least 1 SATORI's; SatoriVoting.sol:342-345). A game's share of a round:
     * its weight over burned + defaultWeight. One multicall. → { burned, defaultWeight, approved: [bool] in the order of `gameIds` }
     */
    async votes(gameIds) {
      const [burned, defaultWeight, ...approved] = await many([voting('totalBurnedWeight'), voting('defaultDerivedWeight'),
        ...gameIds.map((g) => voting('gameApproved', [g]))]);
      return { burned, defaultWeight, approved };
    },

    /**
     * A vote (docs/design/base.md#vote; the dapp's useVoting.ts): `amount` (wei) of the wallet's SATORI burned for game
     * `gameId`'s weight, for good: the tokens never come back and the weight stays. Checked first, nothing sent
     * otherwise (VOTE_TEXT): an amount above 0 and within the wallet's SATORI, a game open for votes (approved; not the
     * default game, which has its own share), voting switched on. Then one hub.voteWithPermit, its permit signed in the
     * wallet; a wallet that can't sign one (a token without a permit, a wallet app that won't sign typed data): approve
     * (when the allowance is short), then hub.vote. Each write is simulated first: a revert names its error. A staked
     * wallet can vote: its alias's power drops by the burn.
     * onStep('send' | 'confirm', k, n) for each, then onStep('settle'): the game's weight read again until it shows.
     * → { steps: [{ step, by, hash }], settled, weight }
     */
    async vote({ wallet, gameId, amount, onStep = () => {} }) {
      const V = toAccount(wallet);
      const game = Number(gameId);
      if (typeof amount !== 'bigint' || amount <= 0n) throw new Error(VOTE_TEXT.amount);
      if (game === DEFAULT_GAME) throw new Error(VOTE_TEXT.CannotVoteDefault);
      const [balance, approved, open, before, allowance] = await many([token('balanceOf', [V.address]), voting('gameApproved', [game]),
        rewards('capabilityAllowed', [CAP_VOTE, V.address]), voting('weightOf', [game]), satoriErc20('allowance', [V.address, config.hub])]);
      if (!approved) throw new Error(VOTE_TEXT.GameNotApproved);
      if (!open) throw new Error(VOTE_TEXT.closed);
      if (amount > balance) throw new Error(VOTE_TEXT.over(balance));
      // a wallet app that won't sign typed data (not a no from the person): approve, then vote, as the dapp's signPermit → null
      let cantSign = false;
      const signer = { address: V.address,
        signTypedData: async (td) => { try { return await V.signTypedData(td); } catch (err) { cantSign = !declined(err); throw err; } } };
      let permit = null;
      try {
        permit = await signPermit({ client, config }, signer, { token: config.token, spender: config.hub, value: amount });
      } catch (err) {
        if (!cantSign) throw err;
      }
      const steps = [];
      const sent = (k, n) => ({ onSent: () => onStep('confirm', k, n) });
      if (permit) {
        onStep('send', 1, 1);
        const call = hub('voteWithPermit', [game, amount, { value: amount, deadline: permit.deadline, signature: permit.signature }]);
        steps.push({ step: 'voteWithPermit(game, amount)', by: 'wallet', hash: (await write(V, call, sent(1, 1))).hash });
      } else {
        const n = allowance < amount ? 2 : 1;
        if (n === 2) {
          onStep('send', 1, 2);
          const hash = await approveFor({ client, write, settle }, V, { token: config.token, spender: config.hub, value: amount }, sent(1, 2));
          if (hash) steps.push({ step: 'approve(hub, amount)', by: 'wallet', hash });
        }
        onStep('send', n, n);
        steps.push({ step: 'vote(game, amount)', by: 'wallet', hash: (await write(V, hub('vote', [game, amount]), sent(n, n))).hash });
      }
      onStep('settle');
      let weight = null;
      const ok = await settled(async () => {
        weight = await read(voting('weightOf', [game]));
        return weight >= before + amount;
      });
      return { steps, settled: ok, weight };
    },

    /** Unstake: the wallet's delegatePredictionPower(0x0) (base_predict.py:292-301); onStep as above. → { steps, settled } */
    async undelegate({ wallet, onStep = () => {} }) {
      const V = toAccount(wallet);
      if (same(await delegateOf(V.address), zeroAddress)) return { steps: [], settled: true };
      onStep('send', 1, 1);
      const { hash } = await write(V, hub('delegatePredictionPower', [zeroAddress]), { onSent: () => onStep('confirm', 1, 1) });
      onStep('settle');
      const ok = await settled(async () => same(await delegateOf(V.address), zeroAddress));
      return { steps: [{ step: 'delegatePredictionPower(0x0)', by: 'wallet', hash }], settled: ok };
    },

    /** What the batch's due rule reads (start.py:1171-1176): the round, chain time, incoming power, this round's count. */
    async batchState(alias) {
      const [round, chainTime, [, power]] = await many([token('getCurrentRound'), mc3('getCurrentBlockTimestamp'),
        rewards('predictionDelegateInfo', [alias])]);
      const predicted = await read(engine('predictedStreamsCount', [alias, round]));
      return { round: Number(round), chainTime: Number(chainTime), power, predicted: Number(predicted) };
    },

    /**
     * The registry's streams whose binary game the engine pays: [{ streamId,
     * gameId, named, cadenceMinutes, latestHour, count, latest, weight, targetMinutes }] (the game's advertised
     * duration: "higher in 24 hours?"). Anyone can
     * add a stream (and its game) for a small burn, so only games with voting
     * weight > 0 are kept, the engine's own eligibility test
     * (SatoriEngine.sol:828: an unweighted game earns no SATORI); `all`: those too (the Game tab's ineligible ones). isNamedStream
     * reverts for an unknown id: a failure reads as not named
     * (base_predict.py:223-230). Two multicalls: the games, then their weights and durations.
     */
    async streams({ all = false } = {}) {
      const ids = await read(registry('getAllDataStreams'));
      if (!ids.length) return [];
      const res = await client.multicall({ allowFailure: true, contracts: ids.flatMap((id) => [
        games('binaryGameByStream', [id]), registry('isNamedStream', [id]), registry('getLatestUpdateInfo', [id]),
      ]) });
      const list = ids.map((streamId, i) => {
        const [game, named, info] = res.slice(3 * i, 3 * i + 3);
        const [count, latestHour, , cadenceMinutes, , latest] = info.status === 'success' ? info.result : [0, 0n, 0n, 0, false, null];
        return {
          streamId, gameId: game.status === 'success' ? game.result : 0, named: named.status === 'success' && named.result,
          cadenceMinutes, latestHour: Number(latestHour), count, latest, // latest: its newest value, in the stream's own integer units
        };
      }).filter((g) => g.gameId !== 0);
      if (!list.length) return [];
      const said = await many(list.flatMap((g) => [voting('weightOf', [g.gameId]), games('targetMinutes', [g.gameId])]));
      return list.map((g, i) => ({ ...g, weight: said[2 * i], targetMinutes: said[2 * i + 1] })).filter((g) => all || g.weight > 0n);
    },

    /** A stream's history, oldest first: [{ hour, value: bigint }] (the whole ring, SatoriRegistry.sol:1375-1393). */
    async history(streamId) {
      const [values, hours] = await read(registry('getHistoryPage', [streamId, 0n, BigInt(HISTORY)]));
      return hours.map((hour, i) => ({ hour, value: values[i] }));
    },

    /** Streams' names (the registry's metadata; '' where the read fails): one multicall. → [name] in the order of `ids` */
    async streamNames(ids) {
      if (!ids.length) return [];
      const res = await client.multicall({ allowFailure: true, contracts: ids.map((id) => registry('getDataStreamInfo', [id])) });
      return res.map((r) => (r.status === 'success' ? r.result[0] : ''));
    },

    /**
     * How streams' values read, as their adapters say (valueDisplay, IStreamAdapterUIDescriptor.sol): the values are
     * integers in the stream's own units, `decimals` of them after the point (a Sentiment stream: 18, "SATORI", "Net
     * prediction flow"). Three multicalls: the streams' adapter and config, the adapters' addresses, their displays.
     * A stream whose unit is 'tick' holds a Uniswap V3 tick and its provider is the pool: its pair is asked too
     * (poolPairs, two more multicalls), `tickPrice`, what shows the tick as a price (streamOrientation.js). A pool or
     * token that does not answer leaves it out, and the tick reads as it is. A request the chain does not answer
     * throws: a price stream read as its tick would turn a call on it round.
     * → [{ decimals, unit, label, tickPrice?: { decimals0, decimals1, symbol0, symbol1 } }] in the order of `ids`; null
     * for a stream with no adapter (set by its key) or unread
     */
    async streamDisplays(ids) {
      if (!ids.length) return [];
      const metas = (await some(ids.map((id) => registry('streams', [BigInt(id - 1)]))))
        .map((r) => (r.status === 'success' && r.result[3] ? { provider: r.result[0], adapterId: r.result[3], config: r.result[5] } : null));
      const adapterIds = [...new Set(metas.filter(Boolean).map((m) => m.adapterId))];
      if (!adapterIds.length) return ids.map(() => null);
      const at = new Map((await some(adapterIds.map((a) => registry('adapter', [a]))))
        .map((r, i) => [adapterIds[i], r.status === 'success' ? r.result : null]));
      const asked = metas.map((m) => (m && at.get(m.adapterId) ? m : null));
      const live = asked.filter(Boolean);
      const shown = live.length ? await some(live.map((m) => ({ address: at.get(m.adapterId),
        abi: adapterUiAbi, functionName: 'valueDisplay', args: [m.provider, m.config] }))) : [];
      let k = 0;
      const displays = asked.map((m) => {
        if (!m) return null;
        const r = shown[k++];
        return r.status === 'success' ? { decimals: r.result[0], unit: r.result[1], label: r.result[2] } : null;
      });
      const ticks = ids.map((_, i) => i).filter((i) => displays[i]?.unit.toLowerCase() === 'tick' && !same(metas[i].provider, zeroAddress));
      const pairs = ticks.length ? await poolPairs(ticks.map((i) => metas[i].provider)) : [];
      ticks.forEach((i, n) => { if (pairs[n]) displays[i].tickPrice = pairs[n]; });
      return displays;
    },

    /**
     * The player's streak on each game and that game's bar, the S-curve's turning point h = max(the floor f, its adaptive
     * threshold) (SatoriEngine.sol:866): a streak at or above it earns on the curve's top. One multicall.
     * → [{ streak, bar }] in the order of `gameIds`, null where unread (an engine without these views)
     */
    async streaks(player, gameIds) {
      if (!gameIds.length) return [];
      const res = await client.multicall({ allowFailure: true, contracts: [engine('curveConfig'),
        ...gameIds.flatMap((g) => [engine('streaks', [addressOf(player), g]), engine('gameStreakState', [g])])] });
      const floor = res[0].status === 'success' ? Number(res[0].result[0]) : null;
      return gameIds.map((_, i) => {
        const [s, st] = res.slice(1 + 2 * i, 3 + 2 * i);
        if (floor == null || s.status !== 'success') return null;
        return { streak: Number(s.result), bar: Math.max(floor, st.status === 'success' ? Number(st.result[0]) : 0) };
      });
    },

    /** A sent batch's calls, read from its transaction: [{ gameId, direction }]; null when it is not one. */
    async batchOf(hash) {
      const tx = await client.getTransaction({ hash });
      if (!same(tx.to, config.engine)) return null;
      let call;
      try { call = decodeFunctionData({ abi: engineAbi, data: tx.input }); } catch { return null; } // another engine call
      const { functionName, args } = call;
      const requests = { predictMultipleWithPayloads: args[0], predictMultipleWithReferral: args[1] }[functionName];
      return requests ? requests.map((r) => ({ gameId: Number(r.gameId), direction: Number(r.payload) })) : null;
    },

    /** One game alone, from the alias, without sending: null when it would pass, else the revert's name. RPC errors throw. */
    simulateGame: (alias, { gameId, direction }) => dryRun(engine('predictMultipleWithPayloads', [[{ gameId, payload: payload(direction) }]]), alias),

    /**
     * The day's batch from the alias (or the wallet's, played by hand: `referrer` sets its referral on the way, as the dapp's
     * first prediction from an invite); onSent(hash, { nonce, gas, fees }) as soon as it is sent, `fees` as given
     * (the batch checks them against its ceiling), `timeout` for its receipt.
     * → { hash, at (the block's time), blockNumber }
     */
    async sendBatch(alias, list, opts = {}) {
      const { hash, receipt } = await write(alias, batchCall(list, opts.referrer), opts);
      return { hash, at: await blockTime(receipt.blockNumber), blockNumber: Number(receipt.blockNumber) };
    },

    /**
     * A batch sent again in place of one that does not mine: the same games at the same nonce, gas limit and the
     * given (higher) fees; no simulate (the first is still pending) and no wait (the next check looks). → its hash
     */
    replaceBatch: (alias, list, { nonce, gas, fees: fee }) => queued(async () => {
      const account = toAccount(alias);
      const writer = createWalletClient({ account, chain, transport });
      return writer.writeContract({ ...batchCall(list), account, chain, nonce, gas, ...await capped(fee) });
    }),

    // the wallet's writes below: opts.onSent(hash) once sent, before the receipt (Home's "Waiting for Base to confirm…")
    /** On-chain rewards: hub.claim() from the wallet (the dapp, useDashboard.ts:288-311). */
    claimRewards: (wallet, opts) => write(wallet, hub('claim'), opts),
    /** What the merkle lane has paid `addr` (at `blockNumber`, read again while the node lags behind it; else now). */
    alreadyMinted: async (addr, blockNumber) => {
      const at = (b) => client.readContract({ ...merkle('alreadyMintedTo', [addr]), ...(b ? { blockNumber: b } : {}) });
      if (!blockNumber) return at();
      // at a claim's block: the node asked may not have it yet ("header not found"), so read again; failing that, now
      let v = null;
      await settled(async () => { v = await at(blockNumber); return true; });
      return v ?? at();
    },
    /** claimMerkle(lifetimeEntitlement, proof) from the wallet (base_claim.py:99-104). */
    claimMerkle: (wallet, { amountWei, proof }, opts) => write(wallet, merkle('claimMerkle', [BigInt(amountWei), proof]), opts),
    /** The wallet's merkle drop claimed by the alias, paid to the wallet: claimMerkle(wallet, amount, proof) (D8). */
    claimMerkleFor: (alias, owner, { amountWei, proof }, opts) => write(alias, merkle('claimMerkle', [owner, BigInt(amountWei), proof]), opts),
    /** Whether the alias may claim the wallet's merkle drop: null when it would pass, else the revert's name. */
    canClaimMerkleFor: (alias, owner, { amountWei, proof }) => dryRun(merkle('claimMerkle', [owner, BigInt(amountWei), proof]), alias),
    claimAirdrop: (wallet, opts) => write(wallet, airdrop('claimAirdrop'), opts),
    /** The wallet's rewards claimed by the alias, to the wallet: hub.claimFor(wallet, wallet). */
    claimRewardsFor: (alias, owner, opts) => write(alias, hub('claimFor', [owner, owner]), opts),
    /** What the airdrop holds for each address, not yet claimed, in wei: one request (viem would split it by 1 KB). */
    airdropOwed: (addresses) => client.multicall({ contracts: addresses.map((a) => airdrop('claimableAirdrop', [a])), allowFailure: false, batchSize: 16_384 }),
    /** The wallet's vested airdrop claimed by the alias; it is minted to the wallet (claimAirdropFor). */
    claimAirdropFor: (alias, owner, opts) => write(alias, airdrop('claimAirdropFor', [owner]), opts),
    /**
     * Whether the alias may claim the wallet's rewards to the wallet: null when it would pass, else the revert's name
     * (Unauthorized until the permissionless claim is live, or while the wallet names a claimer). RPC errors throw.
     */
    canClaimFor: (alias, owner) => dryRun(hub('claimFor', [owner, owner]), alias),

    /**
     * A send's fee before it is sent, from the sender's address (no key): the gas limit it would be sent with (ETH:
     * the estimate; SATORI: the estimate + HOOK_GAS), `about` = the estimate at the latest base fee + the tip, `max`
     * = the limit at the max fee (2 × the base fee + the tip). Wei. An estimate that reverts (too little) throws, and
     * so does a max fee over the ceiling (FeeCeilingError: the send would be refused).
     */
    async sendFee(from, { asset, to, wei }) {
      if (asset !== 'ETH') await heldSatori(from, wei);
      const [estimate, block, tip] = await Promise.all([
        asset === 'ETH' ? client.estimateGas({ account: from, to, value: wei }).catch(plainNo)
          : client.estimateContractGas({ ...token('transfer', [to, wei]), account: from }),
        client.getBlock(), client.estimateMaxPriorityFeePerGas()]);
      const base = block.baseFeePerGas ?? 0n;
      const gas = asset === 'ETH' ? estimate : estimate + HOOK_GAS;
      await capped({ maxFeePerGas: 2n * base + tip, maxPriorityFeePerGas: tip });
      const max = gas * (2n * base + tip);
      return { gas, about: estimate * (base + tip), max, ...(asset === 'ETH' && { value: await fitted(from, wei, max) }) };
    },

    // the dev fee's splitters (docs/design/devfee.md): the tree's top, the token's immutable; reads of any splitter, many
    // at once ({ status, result } each: a payee that is no splitter fails its slotCount); the wallet's writes
    /** The dev fee's top splitter: the token's PLATFORM_FEE_RECIPIENT. */
    platformFeeRecipient: () => read(token('PLATFORM_FEE_RECIPIENT')),
    /** [[splitter, functionName, args]] → [{ status: 'success' | 'failure', result }] in one multicall; an RPC error throws. */
    splitterReads: (calls) => client.multicall({ allowFailure: true,
      contracts: calls.map(([address, functionName, args = []]) => ({ address, abi: splitterAbi, functionName, args })) }),
    /** A splitter's function from `key` (the wallet). */
    splitterWrite: (key, address, functionName, args, opts) => write(key, { address, abi: splitterAbi, functionName, args }, opts),

    // the contracts' special keys (docs/design/admin.md): their reads and writes by contract name
    /** [[contract name, functionName, args]] → results in one multicall (all must answer); an RPC error throws. */
    roleReads: (calls) => many(calls.map(([name, functionName, args]) => roleCall[name](functionName, args))),
    /** A role's function on contract `name`, from `key` (the wallet). */
    roleWrite: (key, name, functionName, args, opts) => write(key, roleCall[name](functionName, args), opts),
    /** A role's call as a Safe transaction's: { to, data }. */
    roleEncode(name, functionName, args) {
      const x = roleCall[name](functionName, args);
      return { to: x.address, data: encodeFunctionData(x) };
    },
    /** A Safe transaction's call as a role's: { name, functionName, args }, or null when it is none of ours. */
    roleDecode(to, data) {
      for (const [name, f] of Object.entries(roleCall)) {
        const { address, abi } = f('');
        if (!same(address, to)) continue;
        try { return { name, ...decodeFunctionData({ abi, data }) }; } catch { /* another contract at the address: the next ABI */ }
      }
      return null;
    },
    /** A Safe's owners, threshold and nonce, for each address (null: no Safe). */
    safeReads: async (addresses) => {
      const r = await client.multicall({ allowFailure: true, contracts: addresses.flatMap((address) => ['getOwners', 'getThreshold', 'nonce']
        .map((functionName) => ({ address, abi: safeAbi, functionName }))) });
      return addresses.map((address, i) => (r.slice(3 * i, 3 * i + 3).every((x) => x.status === 'success')
        ? { address, owners: r[3 * i].result, threshold: r[3 * i + 1].result, nonce: r[3 * i + 2].result } : null));
    },
    /** A Safe transaction executed from `key` (anyone may, once enough owners signed): execTransaction(...args). */
    safeExec: (key, safe, args, opts) => write(key, { address: safe, abi: safeAbi, functionName: 'execTransaction', args }, opts),

    /** SATORI from the wallet: more than it holds throws in a line before anything is sent. */
    sendSatori: async (wallet, to, amount, opts) => {
      await heldSatori(toAccount(wallet).address, amount);
      return write(wallet, token('transfer', [to, amount]), opts);
    },
    /** ETH from the wallet: estimated first (a failure throws before sending); a plain transfer runs no hook, so no pad. */
    sendEth: (wallet, to, value, { onSent } = {}) => queued(async () => {
      const account = toAccount(wallet);
      const [gas, fee] = await Promise.all([client.estimateGas({ account, to, value }).catch(plainNo), fees().then(capped)]);
      // exactly what was confirmed
      return sendAs(account, (writer, at) => writer.sendTransaction({ to, value, gas, ...at, ...fee }), 'transfer', { onSent: (hash) => onSent?.(hash) });
    }),
  };
}
