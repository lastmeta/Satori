// A NIP-01 filter against an event, as a relay reads it (the direct links' relay half, src/neuron/direct.js):
//   matches(filter, event) → boolean       ids, authors, kinds, since, until, and "#x" tag lists (each filter's fields are AND-ed)
//   select(filters, events, max) → events  those any filter takes (a REQ's filters are OR-ed), newest first, each filter's `limit` kept
export function matches(f, e) {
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

export function select(filters, events, max = 500) {
  const out = new Map();
  for (const f of filters) {
    const hit = events.filter((e) => matches(f, e)).sort((a, b) => b.created_at - a.created_at);
    const limit = Number.isSafeInteger(f?.limit) && f.limit >= 0 ? f.limit : max;
    for (const e of hit.slice(0, Math.min(limit, max))) out.set(e.id, e);
  }
  return [...out.values()].sort((a, b) => b.created_at - a.created_at);
}
