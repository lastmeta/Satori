// A NIP-01 filter against an event, as a relay reads it (the direct links' relay half, src/neuron/direct.js):
//   matches(filter, event) → boolean       ids, authors, kinds, since, until, and "#x" tag lists (each filter's fields are AND-ed)
//   select(filters, events, max) → events  those any filter takes (a REQ's filters are OR-ed), newest first, each filter's `limit` kept
// A filter's lists are sets while it is applied, made once for a select call: an event costs the length of its tags and not of the
// lists (a stranger's REQ of 20000 ids over 1000 events was 20 s as `includes`). A Set's `has` is `includes`' equality (SameValueZero).
function compile(f) {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return () => false;
  const set = (list) => (Array.isArray(list) ? new Set(list) : null);
  const ids = set(f.ids);
  const authors = set(f.authors);
  const kinds = set(f.kinds);
  const tags = [];
  for (const [k, want] of Object.entries(f)) if (k[0] === '#' && k.length === 2 && Array.isArray(want)) tags.push([k[1], new Set(want)]);
  return (e) => {
    if (ids && !ids.has(e.id)) return false;
    if (authors && !authors.has(e.pubkey)) return false;
    if (kinds && !kinds.has(e.kind)) return false;
    if (Number.isFinite(f.since) && e.created_at < f.since) return false;
    if (Number.isFinite(f.until) && e.created_at > f.until) return false;
    for (const [name, values] of tags) if (!e.tags.some((t) => t[0] === name && values.has(t[1]))) return false;
    return true;
  };
}

export const matches = (f, e) => compile(f)(e);

export function select(filters, events, max = 500) {
  const out = new Map();
  for (const f of filters) {
    const test = compile(f);
    const hit = events.filter((e) => test(e)).sort((a, b) => b.created_at - a.created_at);
    const limit = Number.isSafeInteger(f?.limit) && f.limit >= 0 ? f.limit : max;
    for (const e of hit.slice(0, Math.min(limit, max))) out.set(e.id, e);
  }
  return [...out.values()].sort((a, b) => b.created_at - a.created_at);
}
