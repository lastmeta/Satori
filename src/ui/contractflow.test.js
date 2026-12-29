import { expect, test } from 'vitest';
import { predictedToday, contractChecks, gameNeeds } from './contractflow.js';

const base = (o = {}) => ({ config: 'bundled', round: 20, play: 'auto', lastBatch: null, lastPlay: null,
  wallet: { staked: 'alias', address: '0xW', lowEth: false, satori: '100' }, alias: { address: '0xA', noGas: false, lowEth: false, batchesLeft: 40 }, ...o });
const states = (b) => contractChecks(b).map((c) => `${c.id}:${c.state}${c.fix ? `:${c.fix}` : ''}`);

test('predictedToday: the batch or the game, this round', () => {
  expect(predictedToday(base())).toBe(false);
  expect(predictedToday(base({ lastBatch: { round: 20 } }))).toBe(true);
  expect(predictedToday(base({ lastPlay: { round: 20 } }))).toBe(true);
  expect(predictedToday(base({ lastBatch: { round: 19 } }))).toBe(false);
});

test('automatic: staked, gas, predicted today; each missing one says its fix', () => {
  expect(states(base({ lastBatch: { round: 20 } }))).toEqual(['satori:ok', 'stake:ok', 'gas:ok', 'today:ok']);
  expect(states(base({ wallet: { staked: 'none', satori: '0.5' } }))).toEqual(['satori:bad', 'stake:bad:stake', 'gas:ok', 'today:wait']);
  const low = contractChecks(base({ alias: { address: '0xA', lowEth: true, batchesLeft: 3 } }));
  expect(low[2]).toMatchObject({ state: 'bad', fix: 'fund', address: '0xA', text: expect.stringMatching(/about 3 days left/) });
  expect(states(base({ wallet: { staked: 'other' } }))[1]).toBe('stake:bad');
});

test("by hand: the player's gas, staked (else Stake), played today (else Play)", () => {
  expect(states(base({ play: 'manual', lastPlay: { round: 20 } }))).toEqual(['satori:ok', 'gas:ok', 'stake:ok', 'today:ok']);
  expect(states(base({ play: 'manual' }))).toEqual(['satori:ok', 'gas:ok', 'stake:ok', 'today:wait:game']);
  const wallet = contractChecks(base({ play: 'manual', wallet: { staked: 'none', address: '0xW', lowEth: true } }));
  expect(wallet[2]).toMatchObject({ id: 'stake', state: 'wait', fix: 'stake' }); // not staked: invited to, calmly
  expect(wallet[1]).toMatchObject({ state: 'bad', fix: 'fund', address: '0xW', who: 'wallet' });
  expect(contractChecks(base({ play: 'manual' }))[0].text).toBe('Must have at least 1 SATORI in your wallet to participate');
  expect(states(base({ play: 'manual', wallet: { staked: 'other' } })).slice(0, 2)).toEqual(['satori:bad', 'free:bad']);
  expect(contractChecks(base({ play: null }))).toEqual([]);
});

import { networkSent, networkChecks, relaysOn, relayChecks, directCheck } from './contractflow.js';
const NOW = 1_000_000;
const ids = (list) => list.map((c) => `${c.id}:${c.state}${c.fix ? `:${c.fix}` : ''}`);

test('the Network card: registered, rewards to the wallet, sent in the last day', () => {
  const sent = { at: NOW - 7200, successful: 82 };
  const c = { registration: { ok: true }, lastSubmit: sent };
  expect(networkSent(c, NOW)).toBe(true);
  expect(ids(networkChecks(c, NOW))).toEqual(['register:ok', 'sent:ok']);
  expect(networkChecks(c, NOW)[1].text).toBe('Sent 82 predictions 2 h ago.');
  expect(ids(networkChecks({ registration: { ok: false, error: 'HTTP 500' }, lastSubmit: null }, NOW))).toEqual(['register:bad:poll', 'sent:wait']);
  expect(ids(networkChecks({ ...c, paused: true }, NOW))).toEqual(['register:ok', 'sent:wait']);
  expect(networkSent({ ...c, paused: true }, NOW)).toBe(false);
  expect(ids(networkChecks({ registration: { ok: true, walletMismatch: 'none' }, lastSubmit: { at: NOW, error: 'timeout' } }, NOW)))
    .toEqual(['register:ok', 'sent:bad:poll']);
  expect(networkSent({ lastSubmit: { at: NOW - 2 * 86400, successful: 5 } }, NOW)).toBe(false);
});

test('the Relays card: connected, watching, publishing', () => {
  const n = { relays: [{ state: 'open' }, { state: 'closed' }, { state: 'blocked' }], watching: { streams: 112 }, subscriptions: [{}, {}], own: { streams: 83 } };
  expect(relaysOn(n)).toBe(true);
  expect(ids(relayChecks(n))).toEqual(['connected:ok', 'watching:ok', 'own:ok', 'publishing:ok']);
  expect(relayChecks(n)[0].text).toBe('Connected to 1 of 2 relays.');
  expect(ids(relayChecks({ relays: [{ state: 'closed' }], watching: { streams: 0 }, subscriptions: [] })))
    .toEqual(['connected:bad', 'watching:wait', 'own:wait', 'publishing:wait:streams']);
  expect(relaysOn({ relays: [] })).toBe(false);
});

test("the Relays card names only the predictions of ours that went out: the Satori Service's, the Satori contract's", () => {
  const own = (o) => relayChecks({ relays: [{ state: 'open' }], watching: { streams: 1 }, subscriptions: [], own: o }).find((c) => c.id === 'own').text;
  expect(own({ streams: 100, contract: 0 })).toBe("Publishing this app's 100 other streams: its Satori Service predictions.");
  expect(own({ streams: 103, contract: 3 })).toBe("Publishing this app's 103 other streams: its Satori Service and Satori contract predictions.");
  expect(own({ streams: 1, contract: 1 })).toBe("Publishing this app's 1 other stream: its Satori contract predictions.");
  expect(own({ streams: 0, contract: 0 })).toBe("This app's Satori Service predictions are published after its next poll.");
});

test('the Relays card says its direct links calmly: none, linking, linked (by stream, else npub)', () => {
  const l = (o) => ({ with: 'ab'.repeat(32), npub: 'npub1qqqqqqqqqqqqqqqq', direction: 'out', state: 'open', streams: [], ...o });
  expect(directCheck([])).toMatchObject({ id: 'direct', state: 'wait', text: expect.stringContaining('No direct links yet') });
  expect(directCheck([l({ state: 'connecting' })])).toMatchObject({ state: 'wait', text: 'Linking directly with 1 app…' });
  expect(directCheck([l({ streams: ['btc'] }), l({}), l({ state: 'connecting' })])).toEqual({ id: 'direct', state: 'ok',
    text: 'Linked directly with 2 apps: btc, npub1qqqqqqq….' });
  expect(directCheck(Array.from({ length: 5 }, () => l({ streams: ['s'] }))).text).toBe('Linked directly with 5 apps: s, s, s and 2 more.');
  const n = { relays: [{ state: 'open' }], watching: { streams: 1 }, subscriptions: [], own: { streams: 0 }, links: [] };
  expect(relayChecks(n).map((c) => c.id)).toEqual(['connected', 'watching', 'own', 'publishing', 'direct']);
});

test('gameNeeds: what SUBMIT needs that the player lacks, said on the Game before the first call', () => {
  const empty = base({ play: 'manual', wallet: { staked: 'none', address: '0xW', lowEth: true, satori: '0' } });
  expect(gameNeeds(empty)).toBe('Must have at least 1 SATORI in your wallet to participate. Your wallet needs a little Base ETH to send predictions.');
  expect(gameNeeds(base({ play: 'manual', wallet: { staked: 'none', address: '0xW', lowEth: false, satori: '0.5' } })))
    .toBe('Must have at least 1 SATORI in your wallet to participate.');
  expect(gameNeeds(base({ play: 'manual', wallet: { staked: 'none', address: '0xW', lowEth: false, satori: '2' } }))).toBe(''); // Stake and Play are no lack
  expect(gameNeeds(base({ play: 'manual', wallet: { staked: 'none', address: '0xW', lowEth: true, satori: null } }))).toBe(''); // not read yet: nothing said
  expect(gameNeeds(base({ play: 'auto', wallet: { staked: 'none', address: '0xW', lowEth: true, satori: '0' } }))).toBe(''); // automatic: the Game is not played
});
