# Paid observations never parse through the fetch helper

**Status:** open · **Kind:** fixable flaw · **Fix in:** satorilib (`main`) · **Matters for:** paid streams (later)

## Precondition

Fetching the latest observation of a **paid** stream (freshness check,
backfill) instead of receiving it live.

## Finding (verified on satorilib `main` 605bf84, 2026-12-10)

`parse_observation_event` decrypts a paid event and passes the plaintext to
`DatastreamObservation.from_json`
(`satorilib/src/satorilib/satori_nostr/client.py:780-804`). Paid content is
only `str(observation.value)` (`deliver_observation`, `client.py:681-683`), so
the result is `None`. Only the live push path (`_handle_observation_event`,
`client.py:1660-1716`), which rebuilds seq/timestamp from tags, works.

## Fix

In `parse_observation_event`, rebuild the observation from tags after
decrypting, as the live path does. The browser port will copy the live path.
