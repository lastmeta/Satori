// The chain module (docs/design/base.md) against test/fake-satori.js: viem over a
// custom transport to a small stateful D7. Keys are our signers (src/keys),
// so every transaction here is signed the way the app signs it.
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { ContractFunctionExecutionError, ContractFunctionRevertedError, custom, encodeErrorResult, zeroAddress } from 'viem';
import { tokenAbi } from './abi.js';
import { publicKey, evmAddress, signDigest } from '../keys/keys.js';
import { DEFAULTS, SATORI_POOL } from './config.js';
import { fakeSatori, E18, POOL } from '../../test/fake-satori.js';
import { fakeWallet } from '../../test/fake-wallet.js';
import { connectedWallet } from '../keys/connect.js';

import { createChain, payload, revertName, errorText, panicOf, satoriPrice, usedNonce, UP, DOWN, HOOK_GAS, NO_FUNDS, USED_NONCE, VOTE_TEXT } from './index.js';

const signerOf = (hex) => {
  const secret = Uint8Array.from(hex.match(/../g), (b) => parseInt(b, 16));
  return { evmAddress: evmAddress(publicKey(secret)), signDigest: (h) => signDigest(secret, h) };
};
const alias = signerOf('11'.repeat(32));
const wallet = signerOf('22'.repeat(32));
const I = alias.evmAddress.toLowerCase();
const V = wallet.evmAddress.toLowerCase();
const ROUND = 20741;

let s, rpc, chain;
beforeEach(() => {
  ({ s, rpc } = fakeSatori({ round: ROUND, hour: 9, eth: { [I]: 10n ** 16n, [V]: 10n ** 16n } }));
  s.balance[V] = 100n * E18;
  chain = createChain({ config: DEFAULTS, transport: rpc.transport, pollingInterval: 1, settle: { tries: 5, ms: 1 } });
});
const sentBy = () => rpc.sent.map((t) => [t.from === I ? 'alias' : t.from === V ? 'wallet' : t.from, t.functionName, t.args]);

describe('status: one multicall', () => {
  test('balances, the stake, fee, the round, claimables', async () => {
    s.rewards[V] = 3n * E18;
    s.airdrop[V] = 7n * E18;
    const before = rpc.log.length;
    const st = await chain.status({ alias: alias.evmAddress, wallet: wallet.evmAddress });
    expect(rpc.log.slice(before).filter((m) => m === 'eth_call')).toHaveLength(1);
    expect(st).toMatchObject({
      round: ROUND, chainTime: ROUND * 86400 + 9 * 3600, gasPrice: 1_000_000n,
      alias: { eth: 10n ** 16n, delegate: zeroAddress, power: 0n, predictionPower: 0n, own: 0n, fee: 1000, allowedDelegator: zeroAddress },
      wallet: { eth: 10n ** 16n, satori: 100n * E18, delegate: zeroAddress, referral: zeroAddress },
      claimable: { rewards: 3n * E18, rewardsComplete: true, airdrop: 7n * E18 },
      price: null, // no pool off mainnet
      errors: [],
    });
  });
  test("on mainnet SATORI's price, from its pool's tick in the same multicall; a pool that fails leaves the rest", async () => {
    const priced = createChain({ config: { ...DEFAULTS, satoriPool: { ...SATORI_POOL, address: POOL } }, transport: rpc.transport, pollingInterval: 1 });
    const before = rpc.log.length;
    const st = await priced.status({ alias: alias.evmAddress, wallet: wallet.evmAddress });
    expect(rpc.log.slice(before).filter((m) => m === 'eth_call')).toHaveLength(1);
    expect(st.price).toBeCloseTo(0.1833, 4); // tick 293290: 5.455 SATORI per USDC (token1 per token0), so 0.1833 USDC per SATORI
    expect(satoriPrice(293290, SATORI_POOL)).toBe(st.price);
    expect(satoriPrice(-293290, { ...SATORI_POOL, decimals0: 18, decimals1: 6, symbol0: 'SATORI', symbol1: 'USDC' })).toBeCloseTo(0.1833, 4); // the other order
    s.tick = null;
    const down = await priced.status({ alias: alias.evmAddress, wallet: wallet.evmAddress });
    expect(down).toMatchObject({ price: null, wallet: { satori: 100n * E18 } });
    expect(down.errors).toEqual([expect.stringMatching(/^pool: /)]);
  });
});

describe('stake: delegatePredictionPower(alias) (Lite\'s Enable staking + the dapp\'s instant signing)', () => {
  test('a stake counts from the next round; the staked wallet sends, and the alias\'s power follows', async () => {
    const TO = '0x' + '44'.repeat(20);
    const status = () => chain.status({ alias: alias.evmAddress, wallet: wallet.evmAddress });
    await chain.delegate({ alias, wallet });
    let st = await status();
    expect(st.alias).toMatchObject({ power: 100n * E18, predictionPower: 0n }); // staked in full at once; none of it counts this round
    expect(st.wallet).toMatchObject({ delegate: alias.evmAddress });
    await chain.sendSatori(wallet, TO, 10n * E18);
    expect(s.balance[TO]).toBe(10n * E18);
    rpc.advance(86400);
    st = await status();
    expect(st.alias).toMatchObject({ power: 90n * E18, predictionPower: 90n * E18 });
    await chain.undelegate({ wallet });
    expect((await status()).wallet).toMatchObject({ delegate: zeroAddress });
  });
  test('the alias\'s own SATORI and unclaimed rewards count in its prediction power, apart from the stake (own)', async () => {
    s.balance[I] = 5n * E18;
    s.rewards[I] = 2n * E18;
    const status = () => chain.status({ alias: alias.evmAddress, wallet: wallet.evmAddress });
    await chain.delegate({ alias, wallet });
    expect((await status()).alias).toMatchObject({ power: 100n * E18, predictionPower: 7n * E18, own: 7n * E18 });
    rpc.advance(86400);
    expect((await status()).alias).toMatchObject({ power: 100n * E18, predictionPower: 107n * E18, own: 7n * E18 });
  });
  test('fee → 0 and allowedDelegator → wallet (alias), then the wallet\'s delegatePredictionPower(alias); the reads show it', async () => {
    const r = await chain.delegate({ alias, wallet });
    expect(sentBy()).toEqual([
      ['alias', 'setPredictorFee', [0]],
      ['alias', 'setAllowedDelegator', [wallet.evmAddress]],
      ['wallet', 'delegatePredictionPower', [alias.evmAddress]],
    ]);
    expect(r).toEqual({ settled: true, steps: rpc.sent.map((t, i) => ({ ...r.steps[i], hash: t.hash })) });
    const st = await chain.status({ alias: alias.evmAddress, wallet: wallet.evmAddress });
    expect(st.alias).toMatchObject({ fee: 0, power: 100n * E18, allowedDelegator: wallet.evmAddress });
    expect(st.wallet).toMatchObject({ delegate: alias.evmAddress });
  });
  test('only the missing steps: nothing at all when in place', async () => {
    s.feeStored[I] = 1000; // fee already 0
    await chain.delegate({ alias, wallet });
    expect(sentBy().map((x) => x[1])).toEqual(['setAllowedDelegator', 'delegatePredictionPower']);
    expect(await chain.delegate({ alias, wallet })).toEqual({ steps: [], settled: true });
    expect(rpc.sent).toHaveLength(2);
  });
  describe('a referrer (docs/design/base.md#referral-invite-links)', () => {
    const R = '0x' + 'ab'.repeat(20);
    test('the wallet registers it first, once; the status reads it', async () => {
      const r = await chain.delegate({ alias, wallet, referrer: R });
      expect(sentBy().map((x) => x.slice(0, 2).join(':'))).toEqual(['wallet:setReferral', 'alias:setPredictorFee', 'alias:setAllowedDelegator',
        'wallet:delegatePredictionPower']);
      expect(sentBy()[0][2].map((a) => a.toLowerCase())).toEqual([R]);
      expect(r.steps[0]).toMatchObject({ step: 'setReferral(referrer)', by: 'wallet' });
      expect((await chain.status({ alias: alias.evmAddress, wallet: wallet.evmAddress })).wallet.referral.toLowerCase()).toBe(R);
    });
    test('none when the wallet has a referral already (set once)', async () => {
      s.referral[V] = '0x' + 'cd'.repeat(20);
      await chain.delegate({ alias, wallet, referrer: R });
      expect(sentBy().map((x) => x[1])).toEqual(['setPredictorFee', 'setAllowedDelegator', 'delegatePredictionPower']);
      expect(s.referral[V]).toBe('0x' + 'cd'.repeat(20));
    });
    test('none when it is the wallet itself (the contract refuses it), or when none is held', async () => {
      await chain.delegate({ alias, wallet, referrer: wallet.evmAddress });
      expect(sentBy().map((x) => x[1])).toEqual(['setPredictorFee', 'setAllowedDelegator', 'delegatePredictionPower']);
      expect(s.referral[V]).toBeUndefined();
    });
  });
  test('a wallet that predicted this round by hand: the hub would say Locked, so it is said plainly and nothing is sent', async () => {
    s.predicted[`${V}:${ROUND}`] = 1;
    const err = await chain.delegate({ alias, wallet }).catch((e) => e);
    expect(errorText(err)).toBe('This wallet predicted or unstaked this round, so it can stake from the next round.');
    expect(rpc.sent).toHaveLength(0);
  });
  test('unstaked this round: back to the neuron it left passes; another is said plainly, nothing sent', async () => {
    await chain.delegate({ alias, wallet });
    await chain.undelegate({ wallet });
    rpc.sent.length = 0;
    const other = signerOf('33'.repeat(32));
    const err = await chain.delegate({ alias: other, wallet }).catch((e) => e);
    expect(errorText(err)).toMatch(/^This wallet predicted or unstaked this round/);
    expect(rpc.sent).toHaveLength(0);
    await chain.delegate({ alias, wallet });
    expect(sentBy()).toEqual([['wallet', 'delegatePredictionPower', [alias.evmAddress]]]);
  });
  test('switching from a neuron that predicted this round: said plainly, nothing sent', async () => {
    await chain.delegate({ alias, wallet });
    s.predicted[`${I}:${ROUND}`] = 1;
    rpc.sent.length = 0;
    const err = await chain.delegate({ alias: signerOf('33'.repeat(32)), wallet }).catch((e) => e);
    expect(errorText(err)).toMatch(/^The node this wallet stakes with predicted this round/);
    expect(rpc.sent).toHaveLength(0);
  });
  test('a fee set once to something else: the simulate says AlreadySet, nothing is sent', async () => {
    s.feeStored[I] = 500;
    const err = await chain.delegate({ alias, wallet }).catch((e) => e);
    expect(revertName(err)).toBe('AlreadySet');
    expect(errorText(err)).toBe('reverted: AlreadySet');
    expect(rpc.sent).toHaveLength(0);
  });
  test('a frozen stake: unstaking underflows (Panic 0x11), named by panicOf; nothing is sent', async () => {
    await chain.delegate({ alias, wallet });
    rpc.sent.length = 0;
    s.skipHook(V, 1n);
    const err = await chain.undelegate({ wallet }).catch((e) => e);
    expect([revertName(err), panicOf(err)]).toEqual(['Panic', 0x11]);
    expect(rpc.sent).toHaveLength(0);
    expect(panicOf(new Error('x'))).toBeNull();
  });
  test("a starved transfer (HookFailedWithoutReason, D7): a plain line", () => {
    const data = encodeErrorResult({ abi: tokenAbi, errorName: 'HookFailedWithoutReason' });
    const err = new ContractFunctionExecutionError(new ContractFunctionRevertedError({ abi: tokenAbi, data, functionName: 'transfer' }),
      { abi: tokenAbi, functionName: 'transfer', args: [] });
    expect(revertName(err)).toBe('HookFailedWithoutReason');
    expect(errorText(err)).toBe('The transaction ran out of gas; try again');
  });
  test('a lagging read after the receipt: re-read 5 × (Lite), then trust the receipt', async () => {
    let lag = 99;
    const real = s.delegateOf;
    s.delegateOf = new Proxy(real, { get: (t, k) => (k === V && lag-- > 0 ? undefined : t[k]) });
    const r = await chain.delegate({ alias, wallet });
    expect(r.settled).toBe(false);
    expect(rpc.sent).toHaveLength(3);
  });
  test('unstake: delegatePredictionPower(0x0)', async () => {
    await chain.delegate({ alias, wallet });
    const r = await chain.undelegate({ wallet });
    expect(sentBy().at(-1)).toEqual(['wallet', 'delegatePredictionPower', [zeroAddress]]);
    expect(r).toMatchObject({ settled: true, steps: [{ step: 'delegatePredictionPower(0x0)', by: 'wallet' }] });
    const st = await chain.status({ alias: alias.evmAddress, wallet: wallet.evmAddress });
    expect(st.alias.power).toBe(0n);
    expect(await chain.undelegate({ wallet })).toEqual({ steps: [], settled: true });
  });
  test('accounts as 0x private keys too (scripts, the fork test)', async () => {
    await chain.delegate({ alias: '0x' + '11'.repeat(32), wallet: '0x' + '22'.repeat(32) });
    expect(rpc.sent.map((t) => t.from)).toEqual([I, I, V]);
  });
});

describe('the batch\'s pieces', () => {
  test('batchState: round, chain time, the alias\'s power and this round\'s count', async () => {
    expect(await chain.batchState(alias.evmAddress)).toEqual({ round: ROUND, chainTime: ROUND * 86400 + 9 * 3600, power: 0n, predicted: 0 });
  });
  test('streams with a game the engine pays (voting weight > 0, SatoriEngine.sol:828); named; the cadence; the latest value', async () => {
    s.streams[2] = { game: 0, named: false, cadence: 60, history: [] }; // no game
    s.streams[3] = { game: 9, named: true, cadence: 60, history: [{ hour: ROUND * 24 + 8, value: 5n }] };
    s.streams[4] = { game: 10, named: false, cadence: 60, history: [{ hour: ROUND * 24 + 8, value: 5n }] }; // anyone's stream: weight 0
    s.streams[3].target = 10080; // its game asks about a week ahead
    s.weights[9] = 5n * E18;
    expect(await chain.streams()).toEqual([
      { streamId: 1, gameId: 1, named: false, cadenceMinutes: 1440, latestHour: ROUND * 24, count: 2, latest: 59058240589371161n, weight: E18, targetMinutes: 1440 },
      { streamId: 3, gameId: 9, named: true, cadenceMinutes: 60, latestHour: ROUND * 24 + 8, count: 1, latest: 5n, weight: 5n * E18, targetMinutes: 10080 },
    ]);
  });
  test('a revert of isNamedStream (unknown ids) reads as not named', async () => {
    s.streams[3] = { game: 9, named: true, cadence: 60, history: [{ hour: 1, value: 5n }], namedReverts: true };
    s.weights[9] = 1n;
    expect((await chain.streams()).find((g) => g.streamId === 3).named).toBe(false);
  });
  test('streamDisplays: each adapter stream\'s decimals, unit and label (valueDisplay); a simple stream null', async () => {
    s.streams[1].display = { decimals: 18, unit: 'SATORI', label: 'Net prediction flow' };
    s.streams[2] = { game: 0, named: false, cadence: 60, history: [] };
    expect(await chain.streamDisplays([1, 2, 9])).toEqual([{ decimals: 18, unit: 'SATORI', label: 'Net prediction flow' }, null, null]);
    expect(await chain.streamDisplays([])).toEqual([]);
  });
  test('streamDisplays: a tick stream with its pool\'s pair (`tickPrice`), two more multicalls; a pool or token that does not answer: the tick alone', async () => {
    const tick = { decimals: 0, unit: 'tick', label: 'Uniswap V3 TWAP tick' };
    s.streams[1].display = { decimals: 18, unit: 'SATORI', label: 'Net prediction flow' };
    s.streams[2] = { game: 2, named: false, cadence: 60, history: [], display: tick, pool: true };
    s.streams[3] = { game: 3, named: false, cadence: 60, history: [], display: { ...tick, unit: 'Tick' }, pool: true };
    s.streams[4] = { game: 4, named: false, cadence: 60, history: [], display: tick }; // no provider: nothing to ask
    const calls = async (fn) => { const before = rpc.log.length; const r = await fn(); return [r, rpc.log.slice(before).filter((m) => m === 'eth_call').length]; };
    const tickPrice = { decimals0: 6, decimals1: 18, symbol0: 'USDC', symbol1: 'SATORI' };
    expect(await calls(() => chain.streamDisplays([1, 2, 3, 4]))).toEqual([[s.streams[1].display, { ...tick, tickPrice }, { ...tick, unit: 'Tick', tickPrice }, tick], 5]);
    expect(await calls(() => chain.streamDisplays([1, 4]))).toEqual([[s.streams[1].display, tick], 3]); // no pool: as before
    s.pair[1] = null; // a token that does not answer
    expect(await chain.streamDisplays([2])).toEqual([tick]);
    s.pair = null; // the pool does not answer
    expect(await chain.streamDisplays([1, 2])).toEqual([s.streams[1].display, tick]);
  });
  test('streamDisplays: a request the chain does not answer throws, at each of its multicalls (a price read as none would turn a call round)', async () => {
    s.streams[2] = { game: 2, named: false, cadence: 60, history: [], display: { decimals: 0, unit: 'tick', label: 'Uniswap V3 TWAP tick' }, pool: true };
    for (let lost = 1; lost <= 5; lost++) {
      let n = 0;
      const request = (r) => (r.method === 'eth_call' && ++n === lost ? Promise.reject(new Error('Too Many Requests')) : rpc.request(r));
      const cut = createChain({ config: DEFAULTS, transport: custom({ request }, { retryCount: 0 }) });
      await expect(cut.streamDisplays([2]), `the ${lost}. request lost`).rejects.toThrow('Too Many Requests');
    }
  });
  test('history: the whole ring, oldest first', async () => {
    s.streams[1].history = Array.from({ length: 900 }, (_, i) => ({ hour: i, value: BigInt(i) }));
    const h = await chain.history(1);
    expect(h).toHaveLength(768);
    expect(h[0]).toEqual({ hour: 132, value: 132n });
    expect(h.at(-1)).toEqual({ hour: 899, value: 899n });
  });
  test('the payload is the direction byte, 0x01 UP / 0x02 DOWN (solidityPacked uint8)', () => {
    expect([payload(UP), payload(DOWN)]).toEqual(['0x01', '0x02']);
  });
  test('simulateGame: null when it passes, the error name when not; an RPC failure throws', async () => {
    expect(await chain.simulateGame(alias, { gameId: 1, direction: DOWN })).toBe(null);
    s.deadGames[1] = 'StaleValue';
    expect(await chain.simulateGame(alias, { gameId: 1, direction: DOWN })).toBe('StaleValue');
    s.streams[4] = { game: 4, named: false, cadence: 60, history: [{ hour: 1, value: 1n }] };
    s.deadGames[4] = ''; // a bare revert: no error data
    expect(await chain.simulateGame(alias, { gameId: 4, direction: UP })).toBe('reverted');
    rpc.state.down = true; // the node's internal error (-32603), which viem reads as a revert with a message
    await expect(chain.simulateGame(alias, { gameId: 1, direction: DOWN })).rejects.toThrow();
  });
  test('sendBatch: one tx from the alias; the hash as soon as it is sent; the receipt\'s block time', async () => {
    s.streams[3] = { game: 9, named: false, cadence: 60, history: [{ hour: 1, value: 5n }] };
    const seen = [];
    const r = await chain.sendBatch(alias, [{ gameId: 1, direction: DOWN }, { gameId: 9, direction: UP }],
      { onSent: (hash) => seen.push([hash, rpc.sent.length]) });
    expect(sentBy()).toEqual([['alias', 'predictMultipleWithPayloads', [[{ gameId: 1, payload: '0x02' }, { gameId: 9, payload: '0x01' }]]]]);
    expect(r).toEqual({ hash: rpc.sent[0].hash, at: ROUND * 86400 + 9 * 3600, blockNumber: 1 });
    expect(seen).toEqual([[r.hash, 1]]);
    expect(s.predicted[`${I}:${ROUND}`]).toBe(2);
    await expect(chain.sendBatch(alias, [{ gameId: 1, direction: DOWN }])).rejects.toThrow(/AlreadyPredicted/);
    expect(rpc.sent).toHaveLength(1); // the simulate stopped it: no gas
  });
});

describe('fees, receipts, the chain id', () => {
  test('the tip from eth_maxPriorityFeePerGas, max fee = 2 × the base fee + the tip; the limit the estimate + HOOK_GAS', async () => {
    rpc.state.tip = 3n;
    rpc.state.baseFee = 7n;
    expect(await chain.fees()).toEqual({ maxFeePerGas: 17n, maxPriorityFeePerGas: 3n });
    await chain.claimAirdrop(wallet).catch(() => {});
    s.airdrop[V] = 1n;
    await chain.claimAirdrop(wallet);
    expect(rpc.sent[0]).toMatchObject({ maxFeePerGas: 17n, maxPriorityFeePerGas: 3n, gas: 0x30000n + HOOK_GAS });
    await chain.sendEth(wallet, '0x' + '55'.repeat(20), 1n);
    expect(rpc.sent[1]).toMatchObject({ maxFeePerGas: 17n, maxPriorityFeePerGas: 3n, gas: 0x30000n }); // a plain transfer: no hook, no pad
  });
  test('given fees are used as they are (the batch checks them against its ceiling first)', async () => {
    await chain.sendBatch(alias, [{ gameId: 1, direction: DOWN }], { fees: { maxFeePerGas: 99n, maxPriorityFeePerGas: 9n } });
    expect(rpc.sent[0]).toMatchObject({ maxFeePerGas: 99n, maxPriorityFeePerGas: 9n });
  });
  test('a block the RPC does not show yet: read again; the mined batch is never an error', async () => {
    const lagging = (misses) => {
      const seen = { n: 0 };
      const transport = custom({ request: async (q) => {
        if (q.method === 'eth_getBlockByNumber' && q.params[0] !== 'latest' && seen.n++ < misses) return null;
        return rpc.request(q);
      } });
      return { seen, chain: createChain({ config: DEFAULTS, transport, pollingInterval: 1, settle: { tries: 5, ms: 1 } }) };
    };
    const behind = lagging(2); // the receipt's node ahead of the one asked for its block (a load-balanced RPC)
    const r = await behind.chain.sendBatch(alias, [{ gameId: 1, direction: DOWN }]);
    expect(r).toEqual({ hash: rpc.sent[0].hash, at: ROUND * 86400 + 9 * 3600, blockNumber: 1 });
    expect(await behind.chain.receipt(r.hash)).toMatchObject({ status: 'success', at: ROUND * 86400 + 9 * 3600 });
    vi.setSystemTime(new Date(1_800_000_000_000)); // never shown: the moment stands in for the block's time
    const never = await lagging(Infinity).chain.receipt(r.hash);
    vi.useRealTimers();
    expect(never).toMatchObject({ status: 'success', at: 1_800_000_000, blockNumber: 1 });
  });
  test('receipt: the status and the block time of a sent tx; null while it is not mined', async () => {
    const { hash } = await chain.sendBatch(alias, [{ gameId: 1, direction: DOWN }]);
    expect(await chain.receipt(hash)).toEqual({ status: 'success', at: ROUND * 86400 + 9 * 3600, blockNumber: 1, hash });
    expect(await chain.receipt('0x' + '12'.repeat(32), { timeout: 50 })).toBe(null);
  });
  test('minedAny: the one of a batch and its replacements that was mined; the nonce, mined and sent', async () => {
    const A = alias.evmAddress;
    expect([await chain.nonce(A), await chain.nonce(A, 'pending')]).toEqual([0, 0]);
    rpc.state.mine = false;
    const sent = [];
    // its own wait ends (timeout) before the replacement: writes are one at a time, the wait included
    const p = chain.sendBatch(alias, [{ gameId: 1, direction: DOWN }], { timeout: 300, onSent: (hash, tx) => sent.push({ hash, ...tx }) });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ nonce: 0, gas: expect.any(BigInt), maxFeePerGas: expect.any(BigInt), maxPriorityFeePerGas: expect.any(BigInt) });
    expect([await chain.nonce(A), await chain.nonce(A, 'pending')]).toEqual([0, 1]); // sent, not mined
    expect(await chain.minedAny([sent[0].hash], { timeout: 50 })).toBe(null);
    const fees = { maxFeePerGas: sent[0].maxFeePerGas * 2n, maxPriorityFeePerGas: sent[0].maxPriorityFeePerGas * 2n };
    const again = await chain.replaceBatch(alias, [{ gameId: 1, direction: DOWN }], { nonce: 0, gas: sent[0].gas, fees });
    expect(rpc.sent.map((t) => [t.nonce, !!t.replaced])).toEqual([[0, true], [0, false]]);
    rpc.release();
    expect(await chain.minedAny([sent[0].hash, again], { timeout: 1000 })).toMatchObject({ status: 'success', hash: again });
    await expect(p).rejects.toThrow(/Timed out/); // the first's own wait: it timed out, then it was replaced
  }, 20_000);
  test('chainId: what the RPC says', async () => {
    expect(await chain.chainId()).toBe(84532);
  });
});

describe('claims and sends (the wallet)', () => {
  test('hub.claim()', async () => {
    s.rewards[V] = 3n * E18;
    const { hash } = await chain.claimRewards(wallet);
    expect(sentBy()).toEqual([['wallet', 'claim', undefined]]);
    expect(hash).toBe(rpc.sent[0].hash);
    expect(s.balance[V]).toBe(103n * E18);
  });
  test('claimMerkle with central\'s proof; a wrong proof is refused before sending', async () => {
    const proof = ['0x' + 'ab'.repeat(32)];
    s.merkle.drop[V] = { amount: 5n * E18, proof };
    await expect(chain.claimMerkle(wallet, { amountWei: '5000000000000000000', proof: ['0x' + 'cd'.repeat(32)] }))
      .rejects.toThrow(/InvalidProof/);
    expect(await chain.alreadyMinted(wallet.evmAddress)).toBe(0n);
    await chain.claimMerkle(wallet, { amountWei: '5000000000000000000', proof });
    expect(sentBy()).toEqual([['wallet', 'claimMerkle', [5n * E18, proof]]]);
    expect(await chain.alreadyMinted(wallet.evmAddress)).toBe(5n * E18);
  });
  test("what the merkle lane paid, at a claim's block the RPC does not show yet: read again, else now", async () => {
    s.merkle.drop[V] = { amount: 5n * E18, proof: ['0x' + 'ab'.repeat(32)] };
    const { receipt } = await chain.claimMerkle(wallet, { amountWei: '5000000000000000000', proof: s.merkle.drop[V].proof });
    const lagging = (misses) => {
      let n = 0;
      const transport = custom({ request: async (q) => {
        if (q.method === 'eth_call' && q.params[1] !== 'latest' && n++ < misses) throw Object.assign(new Error('header not found'), { code: -32000 });
        return rpc.request(q);
      } });
      return createChain({ config: DEFAULTS, transport, pollingInterval: 1, settle: { tries: 5, ms: 1 } });
    };
    expect(await lagging(2).alreadyMinted(wallet.evmAddress, receipt.blockNumber)).toBe(5n * E18);
    expect(await lagging(Infinity).alreadyMinted(wallet.evmAddress, receipt.blockNumber)).toBe(5n * E18);
  });
  // a hidden page's timers come a minute apart after a while, and the daily run sends its batch in one
  test('a lagging node is read again for 15 s by the clock, however late the waits come', async () => {
    let asked = 0;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const transport = custom({ request: async (q) => {
        if (q.method === 'eth_call' && q.params[1] !== 'latest') {
          asked++;
          vi.setSystemTime(Date.now() + 20_000);
          throw Object.assign(new Error('header not found'), { code: -32000 });
        }
        return rpc.request(q);
      } }, { retryCount: 0 });
      const c = createChain({ config: DEFAULTS, transport, pollingInterval: 1, settle: { tries: 5, ms: 1 } });
      expect(await c.alreadyMinted(wallet.evmAddress, 100n)).toBe(0n);
      expect(asked).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
  test('claimAirdrop', async () => {
    s.airdrop[V] = 7n * E18;
    await chain.claimAirdrop(wallet);
    expect(sentBy()).toEqual([['wallet', 'claimAirdrop', undefined]]);
    expect(s.balance[V]).toBe(107n * E18);
  });
  test('SATORI: sent from the wallet', async () => {
    const to = '0x' + '33'.repeat(20);
    await chain.sendSatori(wallet, to, E18);
    expect(s.balance[to]).toBe(E18);
  });
  test("SATORI: more than the wallet's is said in a line before anything is asked or sent, the review too", async () => {
    const to = '0x' + '34'.repeat(20);
    const over = "That is more than the wallet's 100 SATORI."; // the vote's words, not viem's paragraph on ERC20InsufficientBalance
    await expect(chain.sendFee(V, { asset: 'SATORI', to, wei: 101n * E18 })).rejects.toThrow(over);
    await expect(chain.sendSatori(wallet, to, 101n * E18)).rejects.toThrow(over);
    expect(rpc.sent).toHaveLength(0);
    expect((await chain.sendFee(V, { asset: 'SATORI', to, wei: 100n * E18 })).gas).toBeGreaterThan(0n); // all of it: quoted
  });
  test('ETH: estimated first; more than the balance throws before sending', async () => {
    const to = '0x' + '44'.repeat(20);
    await expect(chain.sendEth(wallet, to, 10n ** 18n)).rejects.toThrow(NO_FUNDS); // in a line, not viem's paragraph
    await expect(chain.sendFee(V, { asset: 'ETH', to, wei: 10n ** 18n })).rejects.toThrow(NO_FUNDS);
    expect(rpc.sent).toHaveLength(0);
    await chain.sendEth(wallet, to, 10n ** 15n);
    expect(rpc.eth[to]).toBe(10n ** 15n);
  });
  test('ETH, all of it: the quote and the send take the fee out of the balance; less than all is sent as asked', async () => {
    const to = '0x' + '45'.repeat(20);
    const all = rpc.eth[V.toLowerCase()];
    const q = await chain.sendFee(V, { asset: 'ETH', to, wei: all });
    expect(q.value).toBe(all - q.max);
    expect((await chain.sendFee(V, { asset: 'ETH', to, wei: 10n ** 15n })).value).toBe(10n ** 15n);
    await chain.sendEth(wallet, to, q.value); // the amount the review showed, exactly
    expect(rpc.eth[to]).toBe(q.value);
  });
});

describe("a key's next nonce: the node's count of its sends, or one past our own last, whichever is higher (satorilib's EvmClient.send)", () => {
  const to = '0x' + '45'.repeat(20);
  // this wallet in another tab or on another device: the same key, and nothing known of what was sent here
  const elsewhere = () => createChain({ config: DEFAULTS, transport: rpc.transport, pollingInterval: 1, settle: { tries: 5, ms: 1 } });
  const sends = () => rpc.sent.map((t) => [t.functionName ?? 'transfer', t.nonce, t.status]);
  beforeEach(() => { s.rewards[V] = 3n * E18; s.airdrop[V] = 7n * E18; });

  test('back to back, the node still counting from before the first: each goes at the next nonce, none refused', async () => {
    rpc.state.behind = 1;
    await chain.claimRewards(wallet);
    await chain.sendEth(wallet, to, 1n);
    await chain.claimAirdrop(wallet);
    expect(sends()).toEqual([['claim', 0, true], ['transfer', 1, true], ['claimAirdrop', 2, true]]);
  });
  test('the node wins when it is ahead: the key sent from elsewhere meanwhile', async () => {
    await chain.claimRewards(wallet);
    await elsewhere().sendEth(wallet, to, 1n);
    await elsewhere().sendEth(wallet, to, 1n);
    await chain.claimAirdrop(wallet);
    expect(sends()).toEqual([['claim', 0, true], ['transfer', 1, true], ['transfer', 2, true], ['claimAirdrop', 3, true]]);
  });
  test('refused for its nonce (sent from elsewhere, the count read from before it): said in a line, nothing sent; the next send starts past it', async () => {
    await elsewhere().sendEth(wallet, to, 1n);
    rpc.state.behind = 1;
    for (const send of [() => chain.claimAirdrop(wallet), () => elsewhere().sendEth(wallet, to, 1n)]) {
      const no = await send().catch((e) => e);
      expect([no.message, errorText(no), usedNonce(no)]).toEqual([USED_NONCE, USED_NONCE, true]);
      // thrown once the count read shows the refused nonce used: here it never does, so after settle's 5 reads
      expect(rpc.log.slice(rpc.log.lastIndexOf('eth_sendRawTransaction') + 1)).toEqual(Array(5).fill('eth_getTransactionCount'));
    }
    expect(sends()).toEqual([['transfer', 0, true]]);
    expect(usedNonce(new Error('boom'))).toBe(false);
    await chain.claimAirdrop(wallet); // the count still from before it
    expect(sends()).toEqual([['transfer', 0, true], ['claimAirdrop', 1, true]]);
  });
  test('a connected wallet keeps its own nonce: its wallet app is given none of ours', async () => {
    const app = fakeWallet({ key: `0x${'33'.repeat(32)}`, transport: rpc.transport });
    rpc.eth[app.address.toLowerCase()] = 10n ** 16n;
    s.airdrop[app.address.toLowerCase()] = 7n * E18;
    const asked = [];
    const provider = { ...app.provider, request: (q) => { if (q.method === 'eth_sendTransaction') asked.push(q.params[0]); return app.provider.request(q); } };
    const key = connectedWallet({ address: app.address, name: 'TestWallet', provider });
    await chain.sendEth(key, to, 1n);
    await chain.claimAirdrop(key);
    expect(asked.map((tx) => tx.nonce)).toEqual([undefined, undefined]);
    expect(sends()).toEqual([['transfer', 0, true], ['claimAirdrop', 1, true]]);
  });
});

describe('the max fee on every transaction (the security review, 2026-10-19)', () => {
  const GWEI = 10n ** 9n;
  test("above the ceiling, each write is refused before it is sent: stake's three steps, unstake, claims, sends, the batch; and the quote", async () => {
    const capped = createChain({ config: DEFAULTS, transport: rpc.transport, pollingInterval: 1, settle: { tries: 5, ms: 1 },
      maxFee: async () => 2n * GWEI });
    rpc.state.tip = 3n * GWEI; // a max fee of 3 gwei + 2 wei
    s.rewards[V] = E18;
    s.airdrop[V] = E18;
    s.merkle.drop[V] = { amount: E18, proof: ['0x' + 'ab'.repeat(32)] };
    const to = '0x' + '44'.repeat(20);
    const over = /above the max fee: 3.000000002 gwei > 2 gwei/;
    await expect(capped.delegate({ alias, wallet })).rejects.toThrow(over); // the alias's setPredictorFee(0), the first step
    await expect(capped.undelegate({ wallet })).resolves.toEqual({ steps: [], settled: true }); // not staked: nothing to send
    await expect(capped.claimRewards(wallet)).rejects.toThrow(over);
    await expect(capped.claimMerkle(wallet, { amountWei: E18.toString(), proof: ['0x' + 'ab'.repeat(32)] })).rejects.toThrow(over);
    await expect(capped.claimAirdrop(wallet)).rejects.toThrow(over);
    await expect(capped.sendEth(wallet, to, 1n)).rejects.toThrow(over);
    await expect(capped.sendSatori(wallet, to, 1n)).rejects.toThrow(over);
    await expect(capped.sendBatch(alias, [{ gameId: 1, direction: DOWN }])).rejects.toThrow(over);
    await expect(capped.sendFee(wallet.evmAddress, { asset: 'ETH', to, wei: 1n })).rejects.toThrow(over); // the send's review says it
    expect(rpc.sent).toHaveLength(0);
    rpc.state.tip = 10n ** 6n; // Base's usual 0.001 gwei
    await capped.delegate({ alias, wallet });
    await capped.undelegate({ wallet });
    expect(rpc.sent.map((t) => t.functionName)).toEqual(['setPredictorFee', 'setAllowedDelegator', 'delegatePredictionPower', 'delegatePredictionPower']);
  });
  test('no ceiling given (tests, scripts): no check', async () => {
    rpc.state.tip = 3n * GWEI;
    s.airdrop[V] = 1n;
    await chain.claimAirdrop(wallet);
    expect(rpc.sent).toHaveLength(1);
  });
});

describe("viem's CCIP-read is off (the security review, 2026-10-19)", () => {
  test('a revert asking for an off-chain lookup (EIP-3668) is a revert: the page fetches nothing', async () => {
    const lookup = encodeErrorResult({
      abi: [{ type: 'error', name: 'OffchainLookup', inputs: [{ name: 'sender', type: 'address' }, { name: 'urls', type: 'string[]' },
        { name: 'callData', type: 'bytes' }, { name: 'callbackFunction', type: 'bytes4' }, { name: 'extraData', type: 'bytes' }] }],
      errorName: 'OffchainLookup', args: [DEFAULTS.registry, ['https://evil.example/{sender}/{data}.json'], '0x1234', '0x12345678', '0x'],
    });
    const transport = custom({
      async request({ method }) {
        if (method === 'eth_chainId') return '0x14a34';
        if (method === 'eth_call') throw Object.assign(new Error('execution reverted'), { code: 3, data: lookup });
        throw new Error(`no ${method}`);
      },
    });
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{"data":"0x"}'));
    try {
      const c = createChain({ config: DEFAULTS, transport, pollingInterval: 1 });
      await expect(c.history(1n)).rejects.toThrow();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  });
});

describe('a connected wallet (docs/design/wallets.md#a-connected-wallet): its wallet app signs and sends', () => {
  const connected = (app) => connectedWallet({ address: app.address, name: 'TestWallet', provider: app.provider });
  test('Stake: the alias\'s steps signed here, the wallet\'s sent by its wallet app; the reads show it', async () => {
    const app = fakeWallet({ key: `0x${'33'.repeat(32)}`, transport: rpc.transport });
    const W = app.address.toLowerCase();
    rpc.eth[W] = 10n ** 16n;
    s.balance[W] = 100n * E18;
    const r = await chain.delegate({ alias, wallet: connected(app) });
    expect(r.steps.map((x) => [x.step, x.by])).toEqual([['setPredictorFee(0)', 'alias'], ['setAllowedDelegator(wallet)', 'alias'],
      ['delegatePredictionPower(alias)', 'wallet']]);
    expect(rpc.sent.at(-1)).toMatchObject({ from: W, functionName: 'delegatePredictionPower' });
    expect(app.calls.filter((m) => m === 'eth_sendTransaction')).toHaveLength(1);
    expect(app.calls.indexOf('eth_requestAccounts')).toBeLessThan(app.calls.indexOf('eth_sendTransaction')); // its account checked first
    expect(r.settled).toBe(true);
  });
  test('a wallet on another chain is switched first; one that does not know Base Sepolia is offered it (EIP-3085)', async () => {
    const app = fakeWallet({ key: `0x${'44'.repeat(32)}`, transport: rpc.transport, chainId: 1, knowsChain: false });
    rpc.eth[app.address.toLowerCase()] = 10n ** 16n;
    await chain.sendEth(connected(app), '0x' + '55'.repeat(20), 1000n);
    expect(app.state.added).toEqual([expect.objectContaining({ chainId: '0x14a34', rpcUrls: [DEFAULTS.rpcUrl], blockExplorerUrls: [DEFAULTS.explorerUrl] })]);
    expect(app.state.chainId).toBe(84532);
    expect(rpc.sent.at(-1)).toMatchObject({ from: app.address.toLowerCase(), value: 1000n });
  });
  test('on another account, or declined: said plainly, nothing sent', async () => {
    const app = fakeWallet({ key: `0x${'66'.repeat(32)}`, transport: rpc.transport });
    rpc.eth[app.address.toLowerCase()] = 10n ** 16n;
    const before = rpc.sent.length;
    app.state.accounts = ['0x' + '77'.repeat(20)];
    await expect(chain.sendEth(connected(app), '0x' + '55'.repeat(20), 1n)).rejects.toThrow(`TestWallet is on another account: choose ${app.address} in it`);
    app.state.accounts = [app.address];
    app.state.reject = true;
    const err = await chain.sendEth(connected(app), '0x' + '55'.repeat(20), 1n).catch((e) => e);
    expect(errorText(err)).toBe('Declined in the wallet app.');
    expect(rpc.sent.length).toBe(before);
  });
});

describe('votes: SATORI burned for a game\'s weight (docs/design/base.md#vote; SatoriHub.sol:727-822)', () => {
  const connected = (app) => connectedWallet({ address: app.address, name: 'TestWallet', provider: app.provider });
  const steps = () => {
    const seen = [];
    return { seen, onStep: (...a) => seen.push(a.join(' ')) };
  };
  beforeEach(() => {
    s.streams[2] = { game: 2, named: false, cadence: 60, name: 'SATORI/USDC', history: [{ hour: ROUND * 24, value: 123n }] };
    s.streams[3] = { game: 3, named: false, cadence: 60, history: [{ hour: ROUND * 24, value: 7n }] };
    s.approved[2] = true; // game 3: not approved
  });

  test('votes(): each game approved or not, all approved games\' weight, the default game\'s own; streams() say the latest value', async () => {
    expect(await chain.votes([1, 2, 3])).toEqual({ burned: 0n, defaultWeight: E18, approved: [false, true, false] });
    s.weights[2] = 990n * E18;
    expect(await chain.votes([2])).toEqual({ burned: 990n * E18, defaultWeight: 10n * E18, approved: [true] }); // the default: 1% of all
    expect((await chain.streams({ all: true })).find((g) => g.streamId === 2)).toMatchObject({ gameId: 2, latest: 123n, weight: 990n * E18 });
  });

  test('one voteWithPermit from the wallet, its permit signed here: the SATORI burned, the weight up by it, read back', async () => {
    const { seen, onStep } = steps();
    const r = await chain.vote({ wallet, gameId: 2, amount: 5n * E18, onStep });
    expect(sentBy()).toEqual([['wallet', 'voteWithPermit', [2, 5n * E18, expect.objectContaining({ value: 5n * E18 })]]]);
    expect(seen).toEqual(['send 1 1', 'confirm 1 1', 'settle']);
    expect(r).toEqual({ steps: [{ step: 'voteWithPermit(game, amount)', by: 'wallet', hash: rpc.sent[0].hash }], settled: true, weight: 5n * E18 });
    expect(s.votes).toEqual([{ from: V, gameId: 2, amount: 5n * E18, permit: true }]);
    expect(s.balance[V]).toBe(95n * E18);
    expect(s.nonces[V]).toBe(1n); // the permit was used
    expect(s.allowance[`${V}:${DEFAULTS.hub.toLowerCase()}`]).toBe(0n); // nothing left over
    expect(await chain.votes([2])).toMatchObject({ burned: 5n * E18 });
  });

  test('checked first, nothing sent: an amount above 0 and within the wallet\'s SATORI, a game open for votes, voting on', async () => {
    const no = (o) => chain.vote({ wallet, gameId: 2, amount: E18, ...o }).catch((e) => e.message);
    expect(await no({ amount: 0n })).toBe(VOTE_TEXT.amount);
    expect(await no({ amount: 1 })).toBe(VOTE_TEXT.amount); // wei, a bigint
    expect(await no({ amount: 101n * E18 })).toBe("That is more than the wallet's 100 SATORI.");
    expect(await no({ gameId: 1 })).toBe('The default game gets its own share of each round, and takes no votes.');
    expect(await no({ gameId: 3 })).toBe('This game is not open for votes yet.');
    s.caps &= ~(1n << 7n);
    expect(await no({})).toBe('Voting is not switched on in the Satori contract right now.');
    expect(rpc.sent).toHaveLength(0);
    expect(s.balance[V]).toBe(100n * E18);
  });

  test('a contract error a simulate meets is said in plain words', async () => {
    s.approved[3] = true;
    const err = await chain.vote({ wallet, gameId: 3, amount: E18, onStep: () => { s.approved[3] = false; } }).catch((e) => e); // approval taken back meanwhile
    expect(revertName(err)).toBe('GameNotApproved');
    expect(errorText(err)).toBe('This game is not open for votes yet.');
    expect(rpc.sent).toHaveLength(0);
  });

  test('a token without a permit: approve, then vote (two steps); an allowance already there: the vote alone', async () => {
    s.permit = false;
    const { seen, onStep } = steps();
    const r = await chain.vote({ wallet, gameId: 2, amount: 2n * E18, onStep });
    expect(sentBy()).toEqual([['wallet', 'approve', [DEFAULTS.hub, 2n * E18]], ['wallet', 'vote', [2, 2n * E18]]]);
    expect(seen).toEqual(['send 1 2', 'confirm 1 2', 'send 2 2', 'confirm 2 2', 'settle']);
    expect(r.steps.map((x) => x.step)).toEqual(['approve(hub, amount)', 'vote(game, amount)']);
    expect(s.votes.at(-1)).toMatchObject({ amount: 2n * E18, permit: false });
    s.allowance[`${V}:${DEFAULTS.hub.toLowerCase()}`] = 10n * E18;
    rpc.sent.length = 0;
    await chain.vote({ wallet, gameId: 2, amount: E18 });
    expect(sentBy().map((x) => x[1])).toEqual(['vote']);
    expect((await chain.votes([2])).burned).toBe(3n * E18);
  });

  test('a staked wallet votes: the alias\'s power drops by the burn and it stays staked', async () => {
    await chain.delegate({ alias, wallet });
    await chain.vote({ wallet, gameId: 2, amount: 10n * E18 });
    const st = await chain.status({ alias: alias.evmAddress, wallet: wallet.evmAddress });
    expect(st.wallet).toMatchObject({ satori: 90n * E18, delegate: alias.evmAddress });
    expect(st.alias.power).toBe(90n * E18);
  });

  test('a connected wallet: its wallet app signs the permit; one that can\'t sign typed data approves, then votes; a no sends nothing', async () => {
    const app = fakeWallet({ key: `0x${'33'.repeat(32)}`, transport: rpc.transport });
    const W = app.address.toLowerCase();
    rpc.eth[W] = 10n ** 16n;
    s.balance[W] = 10n * E18;
    await chain.vote({ wallet: connected(app), gameId: 2, amount: E18 });
    expect(app.calls.filter((m) => m === 'eth_signTypedData_v4')).toHaveLength(1);
    expect(rpc.sent.map((t) => t.functionName)).toEqual(['voteWithPermit']);
    app.state.typedData = false;
    await chain.vote({ wallet: connected(app), gameId: 2, amount: E18 });
    expect(rpc.sent.map((t) => t.functionName)).toEqual(['voteWithPermit', 'approve', 'vote']);
    app.state.typedData = true;
    app.state.reject = true;
    const err = await chain.vote({ wallet: connected(app), gameId: 2, amount: E18 }).catch((e) => e);
    expect(errorText(err)).toBe('Declined in the wallet app.');
    expect(rpc.sent).toHaveLength(3);
    expect(s.balance[W]).toBe(8n * E18);
  });
});
