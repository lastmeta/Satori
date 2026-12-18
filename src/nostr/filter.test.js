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

// What a filter's lists were before they were sets: an item-by-item `includes`. The sets must answer as it did.
function matchesByLists(f, e) {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return false;
  if (Array.isArray(f.ids) && !f.ids.includes(e.id)) return false;
  if (Array.isArray(f.authors) && !f.authors.includes(e.pubkey)) return false;
  if (Array.isArray(f.kinds) && !f.kinds.includes(e.kind)) return false;
  if (Number.isFinite(f.since) && e.created_at < f.since) return false;
  if (Number.isFinite(f.until) && e.created_at > f.until) return false;
  for (const [k, want] of Object.entries(f)) {
    if (k[0] !== '#' || k.length !== 2 || !Array.isArray(want)) continue;
    if (!e.tags.some((t) => t[0] === k[1] && want.includes(t[1]))) return false;
  }
  return true;
}

test('the lists as sets answer as the lists did: 1 is not "1", 2 is 2.0, null and lists and objects match what they equal', () => {
  const events = [ev('1'), ev('2', { kind: 1, pubkey: 'b', tags: [['d', 1], ['e']] }), ev('3', { kind: 2, tags: [['d', 's', 'x'], ['t', null]] }), ev('4', { kind: 34601, tags: [] })];
  const lists = [[], ['1'], [1], ['s'], [1, 'b'], [2.0], ['1', 2], [null], [[1]], [{}], [true], [NaN], ['a', 34601, 'b']];
  const fields = ['ids', 'authors', 'kinds', '#d', '#t', '#e', '#dd'];
  for (const list of lists) {
    for (const field of fields) {
      for (const e of events) {
        const f = { [field]: list };
        expect(matches(f, e), JSON.stringify([f, e.id])).toBe(matchesByLists(f, e));
      }
    }
  }
  const mixed = { ids: ['1', '2'], authors: ['a', 'b'], kinds: [1, 34601], '#d': ['s', 1], since: 50, until: 200, ignored: [1], '#x': 'not a list' };
  for (const e of events) expect(matches(mixed, e)).toBe(matchesByLists(mixed, e));
  for (const f of [null, undefined, [], 'x', 3, { ids: 'a' }, { kinds: {} }]) for (const e of events) expect(matches(f, e)).toBe(matchesByLists(f, e));
});

test('a filter costs an event the length of its tags, not of its lists: 20000 ids and 20000 #d over 1000 events', () => {
  const hex = (i) => i.toString(16).padStart(64, '0');
  const events = Array.from({ length: 1000 }, (_, i) => ev(hex(i + 1), { created_at: i, tags: [['d', `s${i % 7}`]] }));
  const ids = Array.from({ length: 20_000 }, (_, i) => hex(5_000_000 + i));
  const ds = Array.from({ length: 20_000 }, (_, i) => `none${i}`);
  const t0 = performance.now();
  expect(select([{ ids }, { '#d': ds }, { ids: [hex(3)], '#d': ['s2', ...ds] }], events).map((e) => e.id)).toEqual([hex(3)]);
  expect(performance.now() - t0).toBeLessThan(500); // as lists: 20 s and more
});
