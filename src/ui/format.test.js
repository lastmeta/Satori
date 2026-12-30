import { expect, test } from 'vitest';
import {
  fmtNum, fmtWhen, pickIndexes, registrationText, networkLine, mismatchText, pollText, submitText, modelTitle,
  fmtCadence, shortKey, catalogTitle, scoredText, relayText, relaysText, BLOCKED_NOTE, obsText, catalogMatch, predText,
  shortHash, amountText, delegationText, claimableText, gasText, batchText, checkText, claimLine, rpcText, rpcTitle, stepText, referralText, referralNote,
  storageText, playNote, modelText, historyText, daysText, lockInText, ethFeeText, engineText, openingText,
  saleText, forSaleText, countsFresh, boughtText, graceText, buyerText, valueText, unitText, shareText, votesText, INVITE_EARNS, invitedNote,
} from './format.js';
import { rememberOrientation } from '../chain/streamOrientation.js';

test('fmtNum', () => {
  expect(fmtNum(67123.456)).toBe('67,123.46');
  expect(fmtNum(100010)).toBe('100,010.00');
  expect(fmtNum(7)).toBe('7');
  expect(fmtNum(1.234567)).toBe('1.2346');
  expect(fmtNum(0.000123456)).toBe('0.000123');
  expect(fmtNum(null)).toBe('–');
  expect(fmtNum(NaN)).toBe('–');
});

test('fmtWhen: unix seconds → local month, day and time', () => {
  const at = new Date(2026, 9, 15, 14, 3, 9).getTime() / 1000;
  expect(fmtWhen(at)).toBe('Oct 15, 14:03');
  expect(fmtWhen(new Date(2026, 9, 16, 0, 5).getTime() / 1000)).toBe('Oct 16, 00:05');
  expect(fmtWhen(null)).toBe('–');
});

test('registrationText and mismatchText', () => {
  expect(registrationText(null)).toBe('Registering…');
  expect(registrationText({ ok: true, peer_id: 7 })).toBe('Yes · peer 7');
  expect(registrationText({ ok: false, error: 'Satori Service 409: taken' })).toBe('No: Satori Service 409: taken');
  expect(mismatchText(null)).toBe('');
  const [ours, theirs] = ['0x3a91ecc0dde5bfea5773345D5f61c894bc84B6E7', '0x5B38Da6a701c568545dCfcB03FcB875f56beddC4'];
  expect(mismatchText({ ok: true, wallet: ours, wallet_address: ours, walletMismatch: false })).toBe('');
  expect(mismatchText({ ok: true, wallet: ours, wallet_address: null, walletMismatch: null })).toBe(''); // central does not say: unknown
  expect(mismatchText({ ok: true, wallet: ours, wallet_address: theirs, walletMismatch: 'other' }))
    .toBe(`Wallet mismatch: the Satori Service pays this wallet's rewards to a different Base address, ${theirs}, not this wallet's ${ours}.`);
  expect(mismatchText({ ok: true, wallet: ours, wallet_address: null, walletMismatch: 'none' }))
    .toBe('Wallet not linked: the Satori Service has no wallet linked to this app, so it has no Base address to pay its rewards to.'
      + ' Link this wallet, on Home: it signs a fresh link.');
});

test('pollText and submitText', () => {
  const at = new Date(2026, 9, 15, 14, 3).getTime() / 1000;
  expect(pollText(null)).toBe('Not yet');
  expect(pollText({ at, streams: 83, new: 80, predicted: 80 })).toBe('Oct 15, 14:03 · 83 streams, 80 new, 80 predicted');
  expect(pollText({ at, error: 'Satori Service timed out (15 s)' })).toBe('Oct 15, 14:03 · failed: Satori Service timed out (15 s)');
  expect(submitText(null)).toBe('Not yet');
  expect(submitText({ at, total_submitted: 80, successful: 80, failed: 0 })).toBe('Oct 15, 14:03 · 80 of 80 accepted');
  expect(submitText({ at, total_submitted: 2, successful: 0, failed: 2, errors: ['x'] }))
    .toBe('Oct 15, 14:03 · 0 of 2 accepted; kept for the next poll');
  expect(submitText({ at, error: 'Satori Service 500: boom' })).toBe('Oct 15, 14:03 · failed: Satori Service 500: boom; kept for the next poll');
});

test('networkLine: the Satori Service card in one line; its facts are under Details', () => {
  const at = new Date(2026, 9, 15, 14, 3).getTime() / 1000;
  const nextPoll = new Date(2026, 9, 16, 2, 3).getTime() / 1000;
  const ok = { ok: true, peer_id: 7 };
  expect(networkLine({ registration: null })).toBe('Registering…');
  expect(networkLine({ registration: { ok: false, error: 'timed out' } })).toBe('Not registered: timed out');
  expect(networkLine({ registration: ok, lastSubmit: null, nextPoll })).toBe('Nothing sent yet · next Oct 16, 02:03');
  expect(networkLine({ registration: ok, lastSubmit: { at, total_submitted: 80, successful: 80 }, nextPoll }))
    .toBe('Sent 80 predictions Oct 15, 14:03, all accepted · next Oct 16, 02:03');
  expect(networkLine({ registration: ok, lastSubmit: { at, total_submitted: 80, successful: 78 }, nextPoll }))
    .toBe('Sent 80 predictions Oct 15, 14:03, 78 accepted · next Oct 16, 02:03');
  expect(networkLine({ registration: ok, lastSubmit: { at, error: 'Satori Service 500: boom' }, nextPoll }))
    .toBe('Sending failed Oct 15, 14:03: Satori Service 500: boom; kept for the next poll');
  expect(networkLine({ registration: ok, lastSubmit: { at, total_submitted: 2, successful: 0 }, nextPoll }))
    .toBe('Sent 2 predictions Oct 15, 14:03, none accepted; kept for the next poll');
});

test('pickIndexes', () => {
  const ix = pickIndexes(3, 24);
  expect(ix).toHaveLength(3);
  expect(new Set(ix).size).toBe(3);
  expect(ix.every((i) => i >= 0 && i < 24)).toBe(true);
  expect([...ix].sort((a, b) => a - b)).toEqual(ix);
});

test('modelTitle: the engine model in a few words (the Streams table hover)', () => {
  expect(modelTitle({ model: 'bar1', phi: -0.12345, weight: 0.8 })).toBe('Bayesian AR(1) on 12 h returns · φ −0.123 · weight 0.8');
  expect(modelTitle({ model: 'bar1', phi: 0, weight: 1 })).toBe('Bayesian AR(1) on 12 h returns · φ 0 · weight 1');
  expect(modelTitle({ model: 'naive' }))
    .toBe('the last value: bar1 needs an observation every 12 h (6 lag pairs of back-to-back 12 h buckets)');
  expect(modelTitle({ model: 'ols-20' })).toBe('ols-20');
  expect(modelTitle({ model: null })).toBe('');
});

test('fmtCadence', () => {
  expect([900, 1800, 3600, 7200, 86400, 2592000, 45, 90, null].map(fmtCadence))
    .toEqual(['15 min', '30 min', '1 h', '2 h', '1 d', '30 d', '45 s', '90 s', 'irregular']);
});

test('shortKey', () => {
  expect(shortKey('e5e6ce948344b1e0178f9ccf49fcb499b4b4f00fc09c7637535ee82fc7bf503d')).toBe('e5e6ce94…503d');
  expect(shortKey('')).toBe('');
});

test('daysText: the day strip\'s summary counts only the days since the neuron began', () => {
  const days = (codes) => codes.map((code) => ({ code }));
  expect(daysText(days(['full', 'closed', 'part', 'full']))).toBe('3 of 4 days predicted'); // part of a day predicted too
  expect(daysText(days([...Array(13).fill('before'), 'full']))).toBe('1 day predicted here'); // a new neuron's first day: this device's days, an imported wallet's others are where it was
  expect(daysText(days([...Array(13).fill('before'), 'closed']))).toBe('0 days predicted here');
  expect(daysText(days([...Array(11).fill('before'), 'full', 'error', 'full']))).toBe('2 of 3 days predicted here');
  expect(daysText([])).toBe('');
});

test('relayText: the state in a word, and read only', () => {
  expect(relayText({ state: 'open', write: true })).toBe('Connected');
  expect(relayText({ state: 'open', write: false })).toBe('Connected · read only');
  expect(relayText({ state: 'connecting', write: true })).toBe('Connecting…');
  expect(relayText({ state: 'closed', write: true, error: 'closed (1006)' })).toBe('Disconnected (closed (1006)); retrying');
  expect(relayText({ state: 'blocked', write: false, error: 'ws:// cannot be opened from an https page' })).toBe('Not reachable here');
});

test('relaysText: the relays that count (a blocked one is left out), connected of them', () => {
  const r = (state) => ({ state });
  expect(relaysText([r('open'), r('blocked')])).toBe('1 of 1 relay connected');
  expect(relaysText([r('open'), r('closed'), r('blocked')])).toBe('1 of 2 relays connected');
  expect(relaysText([r('blocked')])).toBe('no relay');
  expect(relaysText([])).toBe('no relay');
  expect(BLOCKED_NOTE).toBe("A ws:// relay can't be reached from this page (only wss:// can), so it is left out: it doesn't count as down.");
});

test('obsText: a relay value as a number when it has one, as predText; else as sent (a dict as JSON)', () => {
  expect(obsText({ raw: '82234', value: 82234 })).toBe('82,234.00');
  expect(obsText({ raw: '97.16251735526325', value: 97.16251735526325 })).toBe(predText('97.16251735526325'));
  expect(obsText({ raw: { value: 5, unit: 'C' }, value: 5 })).toBe('5');
  expect(obsText({ raw: { raw: '1', unit: 'tick' }, value: null })).toBe('{"raw":"1","unit":"tick"}');
  expect(obsText(null)).toBe('–');
});

test('predText: a published value as a number when it is one (the exact string is in the title)', () => {
  expect(predText('97.16251735526325')).toBe('97.1625');
  expect(predText('82109.0')).toBe('82,109.00');
  expect(predText('abc')).toBe('abc');
  expect(predText('{"raw": "1"}')).toBe('{"raw": "1"}');
  expect(predText(null)).toBe('–');
});

test('catalogMatch: name, stream, description or tags, any case', () => {
  const s = { stream_name: 'btc-usd-price', name: 'Bitcoin USD Price', description: 'From CoinGecko', tags: ['crypto'] };
  for (const q of ['', 'BTC', 'bitcoin usd', 'coingecko', 'CRYPTO']) expect(catalogMatch(s, q), q).toBe(true);
  expect(catalogMatch(s, 'eth')).toBe(false);
});

test('Base: amounts, the stake, what can be claimed', () => {
  expect(amountText('100', 'SATORI')).toBe('100 SATORI');
  expect(amountText('0.000123456', 'ETH')).toBe('0.000123 ETH');
  expect(amountText(null, 'ETH')).toBe('–');
  const v = { alias: { power: '100' }, wallet: { staked: 'alias', stakedWith: '0xI' } };
  expect(delegationText(v)).toBe('Staked: 100 SATORI with this app');
  expect(delegationText({ ...v, wallet: { ...v.wallet, inSync: false } })).toBe('Staked: 100 SATORI with this app · out of sync');
  // a stake counts from the round after it is made (and SATORI a staked wallet receives, from the round after it
  // arrives): said while less of the stake counts this round (alias.predictionPower less the alias's own, alias.own)
  // than is staked
  const counts = (power, predictionPower, own = '0') => delegationText({ ...v, alias: { power, predictionPower, own } });
  expect(counts('100', '0')).toBe('Staked: 100 SATORI with this app · counts from the next round');
  expect(counts('110', '100')).toBe('Staked: 110 SATORI with this app · 10 SATORI of it counts from the next round');
  expect(counts('100', '100')).toBe('Staked: 100 SATORI with this app'); // all of it counts
  expect(counts('100', '100.5', '0.5')).toBe('Staked: 100 SATORI with this app'); // and the alias's own SATORI too
  // the alias's own SATORI (its still balance and unclaimed rewards) counts in predictionPower, never as the stake's
  expect(counts('110', '105', '5')).toBe('Staked: 110 SATORI with this app · 10 SATORI of it counts from the next round');
  expect(counts('100', '10', '10')).toBe('Staked: 100 SATORI with this app · counts from the next round');
  expect(counts('100', null)).toBe('Staked: 100 SATORI with this app'); // not read
  expect(counts('100', '100', null)).toBe('Staked: 100 SATORI with this app'); // the alias's own not read
  expect(counts('100.000000001', '100')).toBe('Staked: 100 SATORI with this app'); // dust: nothing to say
  // what can be claimed, part by part: the Satori Service's drop in plain words; unknown (a central without the route) is '–', not 0
  expect(claimableText({ rewards: '3', drop: '3.61850955', airdrop: '0' })).toBe('3 SATORI rewards · 3.6185 SATORI from the Satori Service · 0 SATORI airdrop');
  expect(claimableText({ rewards: '0', drop: null, airdrop: '0' })).toBe('0 SATORI rewards · – from the Satori Service · 0 SATORI airdrop');
  expect(delegationText({ ...v, wallet: { staked: 'none' } })).toBe('Not staked');
  expect(delegationText({ ...v, wallet: { staked: 'other', stakedWith: '0xO' } })).toBe('Staked with 0xO, not this app');
  expect(delegationText(null)).toBe('–');
});

test('Base: gas, the last batch, the check, a claim', () => {
  expect(gasText({ eth: '0.1', batchesLeft: 33 })).toBe('0.1 ETH · about 33 daily batches');
  expect(gasText({ eth: '0.1', batchesLeft: 1 })).toBe('0.1 ETH · about 1 daily batch');
  expect(gasText({ eth: '9', batchesLeft: 5000 })).toBe('9 ETH · about 1,000+ daily batches');
  expect(gasText({ eth: null })).toBe('–');
  const at = new Date(2026, 9, 15, 9, 0).getTime() / 1000;
  expect(batchText(null)).toBe('None yet');
  expect(batchText({ round: 20741, at, games: [{ gameId: 1, direction: 2 }, { gameId: 3, direction: 1 }],
    dropped: [{ gameId: 4, error: 'StaleValue' }] })).toBe('Round 20741 · Oct 15, 09:00 · game 1 ↓, game 3 ↑ · left out: game 4 (StaleValue)');
  expect(checkText(null, null)).toBe('Not yet');
  expect(checkText({ round: 20741, sent: {} }, at)).toBe('sent round 20741 · next Oct 15, 09:00');
  expect(checkText({ skipped: 'already predicted this round' }, null)).toBe('already predicted this round');
  expect(checkText({ error: 'boom' }, null)).toBe('failed: boom');
  expect(checkText({ skipped: 'no game passes its simulation', dropped: [{ streamId: 1, named: true, error: 'StaleValue' }] }, null))
    .toBe('no game passes its simulation (Sentiment stream 1: no new value since the last prediction)');
  expect(shortHash('0x' + 'ab'.repeat(32))).toBe('0xabab…abab');
  expect(claimLine('Rewards', { hash: '0x' + 'ab'.repeat(32), amount: '3' })).toBe('Rewards: claimed 3 SATORI (0xabab…abab)');
  expect(claimLine('Merkle', { skipped: 'this wallet is not in the current drop' })).toBe('Merkle: this wallet is not in the current drop');
  expect(claimLine('Airdrop', { error: 'reverted: NothingToClaim' })).toBe('Airdrop: failed: reverted: NothingToClaim');
});

test('modelTitle: bar1d, the AR(1) on changes', () => {
  expect(modelTitle({ model: 'bar1d', phi: 0.51234, weight: 0.75 })).toBe('Bayesian AR(1) on 12 h changes (a series with values ≤ 0) · φ 0.512 · weight 0.75');
});

test('rpcText, rpcTitle, stepText: plain words on the card, the detail in the hover', () => {
  const fork = { rpc: ['/rpc'], rpcSetting: '', localFork: true };
  expect(rpcText(fork)).toBe('Local test chain (a fork of Base Sepolia)');
  expect(rpcTitle(fork)).toBe('/rpc → 127.0.0.1:8545 (node scripts/fork.mjs start)');
  const build = { rpc: ['https://sepolia.base.org', 'https://base-sepolia-rpc.publicnode.com'], rpcSetting: '', localFork: false };
  expect(rpcText(build)).toBe('sepolia.base.org, then base-sepolia-rpc.publicnode.com (the default)');
  expect(rpcText({ rpc: ['https://mine.example/rpc'], rpcSetting: 'https://mine.example/rpc', localFork: false })).toBe('mine.example');
  expect(rpcText({ rpc: [], rpcSetting: '', localFork: false })).toBe('–');
  expect(stepText('setPredictorFee(0)')).toBe('Alias: fee to 0');
  expect(stepText('delegatePredictionPower(alias)')).toBe('Wallet: stakes with this app');
  expect(stepText('delegatePredictionPower(0x0)')).toBe('Wallet: unstakes');
  expect(stepText('somethingNew()')).toBe('somethingNew()');
});

test('storageText: kept or not (docs/design/pwa.md), and the usage of the quota when the browser says', () => {
  expect(storageText(null)).toBe('Storage: …');
  expect(storageText({ persisted: true, usage: 41_234_567, quota: 299_000_000_000 })).toBe('Storage: kept · 41 MB of 299 GB used');
  expect(storageText({ persisted: false, usage: 512_000, quota: 1_200_000_000 }))
    .toBe('Storage: the browser may clear it; install Satori or back up your words · 0.5 MB of 1.2 GB used');
  expect(storageText({ persisted: true, usage: null, quota: null })).toBe('Storage: kept');
});

test('playNote: the neuron plays on-chain automatically, Satori Daily by hand, never both with one wallet (docs/design/base.md)', () => {
  const text = (d) => playNote(d)?.join('Satori Daily');
  expect(text('alias')).toBe("Your SATORI is staked with this app, so it can't also play Satori Daily by hand. "
    + 'Unstake to play manually.');
  expect(text('none')).toBe('Stake with this app to let it predict every round, or play Satori Daily by hand.');
  expect(playNote('other')).toBe(null); // staked elsewhere: the Staking line says with whom
  expect(playNote(null)).toBe(null); // before the first chain read
});

const SPEC = JSON.stringify({ companions: ['u-eth', 'u-gold'], lambda1: 0.2, lambda2: 0.5 });
const NAMES = new Map([['u-btc', 'bitcoin'], ['u-eth', 'eth'], ['u-gold', 'gold']]);

test('modelText: the model and its spec\'s companions (the Streams table\'s Model column)', () => {
  expect(modelText({ model: 'bvar', spec: SPEC }, NAMES)).toBe('bvar · +eth +gold');
  expect(modelText({ model: 'naive', spec: SPEC }, NAMES)).toBe('naive · spec +eth +gold'); // the spec waits for aligned rows
  expect(modelText({ model: 'bar1', spec: JSON.stringify({ companions: ['u-gone'], lambda1: 0.2, lambda2: 0.5 }) }, NAMES))
    .toBe('bar1 · spec +u-gone');
  expect(modelText({ model: 'bar1', spec: null }, NAMES)).toBe('bar1');
  expect(modelText({ model: null, spec: SPEC }, NAMES)).toBe('–');
});

test('modelTitle: bvar with its spec, score and generation; a fallback says what its spec waits for', () => {
  expect(modelTitle({ model: 'bvar', spec: SPEC, phi: 0.031, weight: 0.97, score: 0.012345, generation: 14, accepted: 3 }, NAMES))
    .toBe('Bayesian VAR(1) on 12 h steps of this stream with eth, gold · λ1 0.2 · λ2 0.5 · own φ 0.031 · weight 0.97'
      + ' · generation 14, 3 kept · score 1.23% (median 24 h error, last 28 origins)');
  expect(modelTitle({ model: 'naive', spec: SPEC, score: null, generation: 0, accepted: 0 }, NAMES))
    .toBe('the last value: bar1 needs an observation every 12 h (6 lag pairs of back-to-back 12 h buckets)'
      + ' · its spec: bvar with eth, gold, λ1 0.2, λ2 0.5, generation 0, until it has 8 aligned 12 h rows');
});

test('historyText: the Satori Service\'s history for our streams (its card on Streams)', () => {
  const at = Date.UTC(2026, 9, 16, 9, 30) / 1000;
  expect(historyText(null)).toBe('Not yet');
  expect(historyText({ at, streams: 83, rows: 81234, left: 0, error: null, retryAt: null, needed: 0 }))
    .toBe(`${fmtWhen(at)} · 83 streams, 81,234 rows`);
  expect(historyText({ at, streams: 0, rows: 0, left: 83, error: 'Satori Service 404: Not Found', retryAt: at + 86400, needed: 83 }))
    .toBe(`No history from the Satori Service yet (Satori Service 404: Not Found); next try ${fmtWhen(at + 86400)}`);
  expect(historyText({ at, streams: 2, rows: 10, left: 3, error: 'Satori Service 500: boom', retryAt: null, needed: 3 }))
    .toBe(`${fmtWhen(at)} · 2 streams, 10 rows · failed: Satori Service 500: boom; 3 streams wait for the next poll`);
  expect(historyText({ needed: 5 })).toBe('5 streams wait for the next poll');
});

test('lockInText: the wallet locks on its own, said by Lock (docs/design/keys.md#the-wallet-locks-on-its-own)', () => {
  const now = 1_800_000_000_000;
  expect(lockInText(null, now)).toBe('');
  expect(lockInText(now + 5 * 60_000, now)).toBe('Locks in 5 min');
  expect(lockInText(now + 4 * 60_000 + 1, now)).toBe('Locks in 5 min'); // whole minutes, up
  expect(lockInText(now + 4 * 60_000, now)).toBe('Locks in 4 min');
  expect(lockInText(now + 61_000, now)).toBe('Locks in 2 min');
  expect(lockInText(now + 60_000, now)).toBe('Locks in 1 min');
  expect(lockInText(now + 59_000, now)).toBe('Locks in under a minute');
  expect(lockInText(now - 1, now)).toBe('Locks in under a minute'); // due: the catch-up locks it
});

test('ethFeeText: a fee in ETH, two significant digits, never an exponent', () => {
  expect(ethFeeText('0.000000196608196608')).toBe('0.0000002 ETH');
  expect(ethFeeText('0.000000126')).toBe('0.00000013 ETH');
  expect(ethFeeText('0.0021')).toBe('0.0021 ETH');
  expect(ethFeeText('0')).toBe('0 ETH');
  expect(ethFeeText(null)).toBe('–');
});

test('engineText: the engine\'s step while Setup or Home waits for it', () => {
  expect(engineText({ step: 'download', loaded: 3_210_000, total: 7_677_553 })).toBe('downloading the engine, 3.2 of 7.7 MB');
  expect(engineText({ step: 'download', loaded: 0, total: null })).toBe('downloading the engine…');
  expect(engineText({ step: 'download', loaded: 1_500_000, total: null })).toBe('downloading the engine, 1.5 MB');
  expect(engineText({ step: 'start' })).toBe('starting the engine…');
  expect(engineText({ step: 'open' })).toBe('opening the database…');
  expect(engineText({ step: 'ready' })).toBe('');
  expect(engineText(null)).toBe('');
});

test('openingText: a revisit\'s wait, step by step', () => {
  expect(openingText(null)).toBe('Opening…');
  expect(openingText({ step: 'download', loaded: 1_200_000, total: 5_065_391 })).toBe('Opening… downloading the engine, 1.2 of 5.1 MB');
  expect(openingText({ step: 'open' })).toBe('Opening… opening the database…');
  expect(openingText({ step: 'ready' })).toBe('Opening… starting the app…'); // the database is open; the neuron starts
});

test('forSaleText: the line over Market › Find streams for sale; with none, that no one sells yet and where the free ones are', () => {
  expect(forSaleText({ discovering: true, count: 0, read: false })).toBe('Asking the relays…');
  expect(forSaleText({ discovering: true, count: 3, read: true })).toBe('Asking the relays…');
  expect(forSaleText({ discovering: false, count: 3, read: true })).toBe('3 for sale on the relays');
  expect(forSaleText({ discovering: false, count: 0, read: false })).toBe('Refresh to see what the relays offer.');
  expect(forSaleText({ discovering: false, count: 0, read: true })).toBe('No one is selling a stream yet. The free ones are on the Streams tab, under Prediction Streams.');
});

test('paid streams (docs/design/market.md): a sale and a buy in words', () => {
  expect(saleText(undefined)).toBe('Free');
  expect(saleText({ price: '0.001', buyers: [] })).toBe('0.001 SATORI each');
  expect(saleText({ price: '0.001', buyers: [{ closing: false }, { closing: true }, { closing: false }] })).toBe('0.001 SATORI each · 2 buying');
  expect(boughtText({ status: 'open', left: '0.004', deposit: '0.005' })).toBe('0.004 of 0.005 SATORI left');
  const at = Date.UTC(2026, 9, 28, 12, 0) / 1000;
  expect(boughtText({ status: 'closing', refundable: '0.004', closeAt: at })).toBe(`Stopping: 0.004 SATORI can be taken back after ${fmtWhen(at)}`);
  expect(boughtText({ status: 'closing', refundable: '0.004', closeAt: null, grace: 7 * 86_400 })).toBe('Stopping: 0.004 SATORI can be taken back after 7 days');
  expect(boughtText({ status: 'stopped', refundable: '0.004' })).toBe('Stopped: 0.004 SATORI left in the channel. Buy it again to use it, or take it back.');
  expect([graceText(7 * 86_400), graceText(86_400), graceText(1.5 * 86_400), graceText(3600), graceText(7200)]).toEqual(['7 days', '1 day', '1.5 days', '1 hour', '2 hours']);
  expect(buyerText({ paid: '0.002', toWallet: true })).toBe('0.002 SATORI paid · into the wallet');
  expect(buyerText({ paid: '0', toWallet: false, payout: '0x' + '6'.repeat(40) })).toBe('0 SATORI paid · into 0x6666…6666');
});

test('Referral: registered, held until Stake, or none; the note says what Stake does with it', () => {
  const R = '0x' + 'ab'.repeat(20);
  expect(referralText({ wallet: { referral: R }, pendingReferrer: null })).toBe(shortHash(R));
  expect(referralText({ wallet: { referral: R }, pendingReferrer: '0x' + 'cd'.repeat(20) })).toBe(shortHash(R)); // set once: the held one is moot
  expect(referralText({ wallet: { referral: null }, pendingReferrer: R })).toBe(`Invited by ${shortHash(R)}, registered when you stake`);
  expect(referralText({ wallet: { referral: null }, pendingReferrer: null })).toBe('None');
  expect(referralNote('0xabab…abab')).toBe('Invited by 0xabab…abab. Staking, or your first prediction in the Game tab, registers them as your referral, once and for good: 5% of the rewards the Satori contract pays your wallet goes to them instead of to the project, and you earn the same either way.');
  expect(stepText('setReferral(referrer)')).toBe('Wallet: registers who invited you');
});

test("a stream's value in its own units, a share of the round, a Contract Stream's votes (docs/design/base.md#vote)", () => {
  expect(valueText('999999228392505300', { decimals: 18 })).toBe('0.999999');
  expect(valueText('1234', null)).toBe('1,234.00');
  expect([0.42371, 0.01, 0.00012, 1].map(shareText)).toEqual(['42%', '1%', '0.012%', '100%']);
  const row = { approved: true, isDefault: false, weight: '0', share: null };
  expect(votesText(row)).toBe('No votes yet');
  expect(votesText({ ...row, weight: '990', share: 0.99 })).toBe('Votes: 990 SATORI · 99% of each round');
  expect(votesText({ ...row, approved: false })).toBe('Not open for votes yet');
  expect(votesText({ ...row, isDefault: true, approved: false, weight: '1' })).toBe('Its own share of each round: takes no votes');
  expect(votesText({ ...row, isDefault: true, approved: false, weight: '10', share: 0.01 })).toBe('Its own share of each round (1%): takes no votes');
});

// Base's price streams (chain/streamOrientation.js): a Uniswap V3 tick, shown as its pool's price
const TICK = { decimals: 0, unit: 'tick', label: 'Uniswap V3 TWAP tick' };
const SATORI_USDC = { ...TICK, tickPrice: { decimals0: 6, decimals1: 18, symbol0: 'USDC', symbol1: 'SATORI' } };
const WETH_USDC = { ...TICK, tickPrice: { decimals0: 18, decimals1: 6, symbol0: 'WETH', symbol1: 'USDC' } };

test("a price stream's value is its price, with the pair for its unit; a tick whose pool is not known reads as before", () => {
  expect(valueText('290116', SATORI_USDC)).toBe('0.251798'); // not '290,116.00'
  expect(valueText('-202264', WETH_USDC)).toBe('1,645.22');
  expect([unitText(SATORI_USDC), unitText(WETH_USDC)]).toEqual(['USDC per SATORI', 'USDC per WETH']);
  expect([valueText('290116', TICK), unitText(TICK)]).toEqual(['290,116.00', 'tick']);
  expect(valueText('99999999', SATORI_USDC)).toBe('99,999,999.00'); // out of range: the tick, never Infinity
  expect([unitText({ decimals: 18, unit: 'SATORI', label: 'Net prediction flow' }), unitText(null)]).toEqual(['SATORI', '']);
});

test('the last batch: a game on an inverted price stream shows the way its price was called (sent DOWN: up)', () => {
  const at = new Date(2026, 9, 15, 9, 0).getTime() / 1000;
  const games = [{ gameId: 1, streamId: 1, direction: 2 }, { gameId: 12, streamId: 72, direction: 2 }, { gameId: 13, streamId: 73, direction: 2 }];
  expect(batchText({ round: 20741, at, games })).toBe('Round 20741 · Oct 15, 09:00 · game 1 ↓, game 12 ↓, game 13 ↓'); // none known: as stored
  rememberOrientation(72, SATORI_USDC);
  rememberOrientation(73, WETH_USDC);
  expect(batchText({ round: 20741, at, games })).toBe('Round 20741 · Oct 15, 09:00 · game 1 ↓, game 12 ↑, game 13 ↓');
});

test('catalogTitle: a relay stream reads by its name, or by its plain words when its name is its code name', () => {
  const words = 'Air temperature in Bogota, Colombia, at El Dorado airport (SKBO), degrees Fahrenheit, its newest report each hour.';
  expect(catalogTitle({ name: 'temp_bogota', stream_name: 'temp_bogota', description: words })).toEqual({ title: words, desc: '' });
  expect(catalogTitle({ name: '', stream_name: 'temp_bogota', description: words })).toEqual({ title: words, desc: '' });
  expect(catalogTitle({ name: 'Bogota temperature', stream_name: 'temp_bogota', description: words })).toEqual({ title: 'Bogota temperature', desc: words });
  expect(catalogTitle({ name: 'temp_bogota', stream_name: 'temp_bogota', description: '' })).toEqual({ title: 'temp_bogota', desc: '' });
});

test('countsFresh: the card\'s counts are those of the search in the box, not the last read\'s while the next is coming', () => {
  expect(countsFresh(null, '')).toBe(false);
  expect(countsFresh({ query: '' }, '')).toBe(true);
  expect(countsFresh({}, ' ')).toBe(true); // counts with no query (the agent's, the open's) are of an empty box
  expect(countsFresh({ query: '' }, 'temperature')).toBe(false); // typed, not read yet: the open's counts are not its
  expect(countsFresh({ query: 'temperature' }, 'temperature ')).toBe(true);
  expect(countsFresh({ query: 'temperature' }, '')).toBe(false);
});

test('what an invite link earns and shows, said by Share and by the Referral card', () => {
  expect(INVITE_EARNS).toBe('Whoever opens it and stakes with their own app becomes your referral: you earn 5% of what the Satori contract pays them, and it costs them nothing. The link shows your wallet’s address, so anyone who gets it can see what that wallet holds.');
});

test('invitedNote: who invited, the address short, and what it costs', () => {
  expect(invitedNote(`0x${'ab'.repeat(20)}`)).toBe('You were invited by 0xabab…abab. When the Satori contract pays you, they earn a 5% bonus, and it costs you nothing.');
});

test("scoredText: a day's counts add up to what was sent; nothing until one is scored", () => {
  expect(scoredText({ better: 15, tie: 44, worse: 29, waiting: 100, none: 0 }))
    .toBe('24 h later, against no change: 15 better, 44 the same, 29 worse, 100 not scored yet.');
  expect(scoredText({ better: 1, tie: 0, worse: 0, waiting: 0, none: 2 }))
    .toBe('24 h later, against no change: 1 better, 0 the same, 0 worse, 2 with no value to score against.');
  expect(scoredText({ better: 0, tie: 0, worse: 0, waiting: 8, none: 0 })).toBe('');
});
