// What Settings' row of the daily run says (src/ui/dailyrow.js), from the run's status (src/neuron/daily.js status())
// and the app's wallets: where the phone app runs the job.
import { describe, expect, test } from 'vitest';
import { dailySentence, dailyWhen, dailyRows } from './dailyrow.js';
import { fmtWhen, timeOfDay } from './format.js';

const ONE = '0x1111111111111111111111111111111111111111';
const TWO = '0x2222222222222222222222222222222222222222';
const WALLETS = [{ id: 1, address: ONE, name: 'Main' }, { id: 2, address: TWO, name: null }];
const status = (o = {}) => ({ on: true, minute: 545, time: '09:05', due: false, next: 0, running: false, last: null, ...o });
const sent = (count) => ({ state: 'sent', count });
/** A last run of wallet 1 alone, each part as given. */
const ran = (offchain, game, o = {}) => status({ last: { at: 1_800_000_000, wallets: [{ id: 1, address: ONE, done: true, offchain, game }] }, ...o });
const lines = (d) => dailyRows(d, WALLETS)[0].lines;

test('the sentence: the first prediction sets the time; then the time of day; off; nothing until read', () => {
  expect(dailySentence(status({ minute: null, time: null }))).toBe('Satori predicts once a day for every wallet here, with the app closed. Your first prediction sets the time.');
  expect(dailySentence(status())).toBe(`Satori predicts once a day at about ${timeOfDay(545)} for every wallet here, with the app closed.`);
  expect(dailySentence(status({ on: false }))).toBe("Off: Satori predicts only while it's open.");
  expect(dailySentence(null)).toBe('');
});

test('when it ran: not yet; its last time; running, with the last one under it', () => {
  const at = 1_800_000_000;
  expect(dailyWhen(status())).toBe('Not run yet');
  expect(dailyWhen(status({ running: true }))).toBe('Running now…');
  expect(dailyWhen(status({ last: { at, wallets: [] } }))).toBe(`Last run ${fmtWhen(at)}`);
  expect(dailyWhen(status({ running: true, last: { at, wallets: [] } }))).toBe(`Running now… · last run ${fmtWhen(at)}`);
  expect(dailyWhen(null)).toBe('');
});

describe('what it did, for each wallet', () => {
  test("by the wallet's name, or its address while it has none; a removed one is not shown", () => {
    const d = status({ last: { at: 1, wallets: [
      { id: 1, address: ONE, done: true, offchain: sent(3) }, { id: 2, address: TWO, done: true, offchain: sent(1) },
      { id: 3, address: ONE, done: true, offchain: sent(1) }] } });
    expect(dailyRows(d, WALLETS).map((w) => w.name)).toEqual(['Main', '0x2222…2222']);
    expect(dailyRows(d, [WALLETS[1]]).map((w) => w.name)).toEqual(['0x2222…2222']);
  });

  test('each of its two predictions', () => {
    expect(lines(ran(sent(12), sent(3)))).toEqual(['Satori Service: sent 12 predictions', 'Satori contract: sent 3 predictions']);
    expect(lines(ran(sent(1), { state: 'played' }))).toEqual(['Satori Service: sent 1 prediction', 'Satori contract: already sent this round']);
    expect(lines(ran({ state: 'none' }, { state: 'unstaked' }))).toEqual(['Satori Service: nothing to send', 'Satori contract: not staked, so nothing to send']);
    expect(lines(ran({ state: 'not', why: 'paused' }, { state: 'manual' }))).toEqual(['Satori Service: not sent: paused', 'Satori contract: not sent: you play it by hand']);
    expect(lines(ran({ state: 'none' }, { state: 'none', why: 'no streams with a game' }))[1]).toBe('Satori contract: nothing to send: no streams with a game');
    expect(lines(ran({ state: 'not', why: 'Unlock it once' }, { state: 'not', why: 'no gas' }))).toEqual(
      ['Satori Service: not sent: Unlock it once', 'Satori contract: not sent: no gas']);
  });

  test('one that failed for now will be tried again, unless the run is off', () => {
    const failed = { state: 'not', why: 'the Satori Service took none', retry: true };
    expect(lines(ran(failed, { state: 'played' }))[0]).toBe('Satori Service: not sent: the Satori Service took none · will try again');
    expect(lines(ran(failed, { state: 'played' }, { on: false }))[0]).toBe('Satori Service: not sent: the Satori Service took none');
  });

  test('a wallet whose run broke off before or between its parts says so', () => {
    const d = status({ last: { at: 1, wallets: [{ id: 1, address: ONE, why: 'the database would not open', offchain: sent(2) }] } });
    expect(lines(d)).toEqual(['Satori Service: sent 2 predictions', 'Not finished: the database would not open · will try again']);
    expect(lines({ ...d, on: false })[1]).toBe('Not finished: the database would not open');
  });

  test('nothing before a first run', () => {
    expect(dailyRows(status(), WALLETS)).toEqual([]);
    expect(dailyRows(null, WALLETS)).toEqual([]);
  });
});
