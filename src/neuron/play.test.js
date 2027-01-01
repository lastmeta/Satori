// Who plays, and the next step to earning on the contract (src/neuron/play.js).
import { expect, test } from 'vitest';
import { chainSilent, nextStep, playerOf, sendsToday } from './play.js';

const base = (o = {}) => ({ config: 'bundled', round: 20, play: 'auto', lastBatch: null, lastPlay: null,
  wallet: { staked: 'alias', address: '0xW', lowEth: false, satori: '100' }, alias: { address: '0xA', noGas: false, lowEth: false, batchesLeft: 40 }, ...o });

test('the player: the alias when staked with it, else the wallet; the reminder watches whoever sends today', () => {
  expect([playerOf('alias'), playerOf('none'), playerOf('other'), playerOf(null)]).toEqual(['alias', 'wallet', 'wallet', 'wallet']);
  expect([sendsToday({ play: 'auto', staked: null }), sendsToday({ play: 'manual', staked: 'none' }), sendsToday({ play: 'manual', staked: 'alias' })])
    .toEqual(['alias', 'wallet', 'alias']);
  expect(sendsToday({ play: 'manual', staked: null })).toBe(null); // the chain has not said whose stake it is: not known
});

test('the chain cannot say today is done only when no batch can ever go: Automatic, nothing staked with this app', () => {
  expect(chainSilent({ play: 'auto', power: '0', error: '' })).toBe(true);
  expect(chainSilent({ play: 'auto', power: '0.5', error: '' })).toBe(false);
  // by hand the player is asked on the chain, with a stake or with none: the contract lets a wallet holding nothing play
  expect([chainSilent({ play: 'manual', power: '0', error: '' }), chainSilent({ play: 'manual', power: null, error: 'x' })]).toEqual([false, false]);
  // not read is not nothing: no stake yet, a read that failed (the old figure stays), how it plays unknown
  expect([chainSilent({ play: 'auto', power: null, error: '' }), chainSilent({ play: 'auto', power: '0', error: 'x' }), chainSilent({ play: null, power: '0', error: '' })])
    .toEqual([null, null, null]);
});

test('nextStep: the first thing missing for the app to predict on the contract by itself (Home\'s nudge)', () => {
  const w = (o) => ({ staked: 'none', address: '0xW', lowEth: false, satori: '100', eth: '0.01', ...o });
  const noGas = { address: '0xA', noGas: true, lowEth: true, batchesLeft: 0 };
  expect(nextStep(base({ wallet: w({ eth: '0', lowEth: true }), alias: noGas }))).toBe('eth'); // Stake and Preload gas spend it
  expect(nextStep(base({ wallet: w(), alias: noGas }))).toBe('gas'); // Stake needs gas at this app's address first
  expect(nextStep(base({ wallet: w({ staked: 'other' }), alias: noGas }))).toBe('gas');
  expect(nextStep(base({ wallet: w() }))).toBe('stake');
  expect(nextStep(base({ wallet: w({ staked: 'other' }) }))).toBe('stake');
  expect(nextStep(base({ wallet: w({ staked: 'alias' }), alias: noGas }))).toBe('gas');
  expect(nextStep(base({ wallet: w({ staked: 'alias' }), alias: { address: '0xA', lowEth: true, batchesLeft: 3 } }))).toBe('gas');
  expect(nextStep(base({ wallet: w(), alias: { address: '0xA', lowEth: true, batchesLeft: 3 } }))).toBe('stake'); // enough to stake
  expect(nextStep(base({ wallet: w({ staked: 'alias', eth: '0', lowEth: true }), alias: noGas }))).toBe('eth');
  expect(nextStep(base({ play: 'manual' }))).toBe('auto');
  expect(nextStep(base({ play: 'manual', wallet: w({ staked: 'alias', eth: '0', lowEth: true }) }))).toBe('auto'); // its gas is in the alias
  expect(nextStep(base())).toBe(null); // automatic, staked, gas: nothing to do
  // under 1 SATORI: no rewards yet, SATORI first (before ETH: nothing to stake or send without it)
  expect(nextStep(base({ wallet: w({ satori: '0.5', eth: '0', lowEth: true }) }))).toBe('satori');
  expect(nextStep(base({ wallet: w({ satori: '0' }), alias: noGas }))).toBe('satori');
  expect(nextStep(base({ play: 'manual', wallet: w({ satori: '0.999' }) }))).toBe('satori');
  expect(nextStep(base({ wallet: w({ satori: '1' }) }))).toBe('stake'); // 1 is enough
  expect(nextStep(base({ wallet: w({ satori: null }) }))).toBe(null); // the balance not read yet: nothing said
  expect(nextStep(base({ play: null }))).toBe(null);
});
