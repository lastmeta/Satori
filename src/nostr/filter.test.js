import { expect, test } from 'vitest';
import { matches, select } from './filter.js';

const ev = (id, o = {}) => ({ id, pubkey: 'a', kind: 34601, created_at: 100, tags: [['d', 's']], content: '', ...o });

test('every field given must hold; tags by their letter', () => {
  const e = ev('1');
  expect(matches({}, e)).toBe(true);
  expect(matches({ kinds: [34601], authors: ['a'], '#d': ['s'], since: 100, until: 100 }, e)).toBe(true);
  for (const f of [{ kinds: [1] }, { authors: ['b'] }, { '#d': ['t'] }, { '#p': ['s'] }, { since: 101 }, { until: 99 }, { ids: ['2'] }]) {
    expect(matches(f, e)).toBe(false);
  }
  expect(matches(null, e)).toBe(false);
});

test('select: filters OR-ed, newest first, limit per filter, no event twice', () => {
  const list = [ev('1', { created_at: 1 }), ev('2', { created_at: 2 }), ev('3', { created_at: 3, tags: [['d', 'x']] })];
  expect(select([{ '#d': ['s'] }, { kinds: [34601], limit: 1 }], list).map((e) => e.id)).toEqual(['3', '2', '1']);
  expect(select([{ '#d': ['s'], limit: 1 }], list).map((e) => e.id)).toEqual(['2']);
  expect(select([{ limit: 0 }], list)).toEqual([]);
});
