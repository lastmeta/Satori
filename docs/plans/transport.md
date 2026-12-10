# Transport (Nostr): what is left after step 5

[← Roadmap](README.md)

Step 5 built Nostr as Satori Lite runs it for free streams: the Nostr key,
relays (central's and the user's), discover, subscribe, intake, `_pred`
publish and announce, unsubscribe, hourly reconcile and NIP-65
([../design/nostr.md](../design/nostr.md), with Lite's file:line
references and every deviation). This file keeps only what is still to do.

"origin client" below means
`git show dec62db:src/satorilib/satori_nostr/client.py` (satorilib, 2026-10-02).

## Still to do

- **Central's relay plan.** A deployed (https) app can't open `ws://`, and
  the relay list the app asks central for (`GET /peer/relays`) holds only
  `ws://satorian.satorinet.io:7777`, reached through its wss stand-in,
  `wss://relay.satorinet.io`
  ([../design/nostr.md](../design/nostr.md#relays-and-the-read-only-flag)).
  Since central ab76abb (2026-11-29) a neuron's own plan,
  `GET /peer/relays?for=<its Nostr pubkey>`, lists Satori's relays first, as
  `wss://` (the network setting `always_relays`: `wss://relay.satorinet.io`,
  `wss://nostr.satorinet.io`), the neuron holding the first `keep`
  (`/peer/relay-config`; `central/src/utils/relay_plan.py`); a neuron outside
  the rollout (`rollout_percent`) gets an empty plan. Asking for its plan, the
  app needs no stand-in for central's relays.
- **Paid and encrypted streams.** Per-subscriber NIP-04 events, a payment on
  Base (to design: Lite pays over Evrmore payment channels, 34603-34606, which
  this app does not take up), the `#p` personal filter and kind 34604 in the
  follow (origin client 1687-1745). Port the live-push decrypt path, not origin
  client's `parse_observation_event`, which returns None for paid events
  ([issue](../issues/satorilib-paid-observation-parse.md)).
- **Approval-gated streams and access requests** (34609), **bounties**
  (34607-34608; `start.py:669-882,1334-1362`).
- **Own data sources and publications** (Lite's `data_sources` and
  publications that are not `_pred`; they count toward `max_streams`).
- **Staleness.** Lite marks a subscription stale after 1.5 × cadence with no
  observation and hunts other relays for it, rechecking after 24 h
  (`start.py:4407-4547`). The browser stays connected to every listed relay;
  with more relays listed, hunting may be worth adding.

Not to do: **Base bridge streams** (`satori-<chainId>-<id>`, which Lite
subscribes to automatically, `neuron/neuron-lite/start.py:453-517`, and
dedupes by the on-chain round, `network_db.py:597-636`). Step 6 reads the
registry on the chain instead, the values the engine anchors on, with no
relay ([base.md](../design/base.md#the-daily-batch-the-alias-on-its-own)).

## Inherent and accepted

- For non-Base Nostr streams, history is what the node received while open; a
  reopened node gets each stream's latest value, not the ones it missed.
- A browser cannot host a relay ([issues](../issues/README.md#inherent-browser-limits)).
