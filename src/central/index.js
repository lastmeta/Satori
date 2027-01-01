// Central's API as Satori Lite uses it (docs/design/central.md):
//   const c = createCentral({ url, alias, version })
//   await c.register({ link, nostrPubkey })   // challenge → POST /peer/register with the alias's proof (its wallet_address: neuron register())
//   await c.register({ link, nostrPubkey, alias, scoring })   // another alias (the app's own, ONCHAIN) or one job only
//   await c.relays() / c.relayConfig()       // GET /peer/relays, /peer/relay-config (Nostr)
//   await c.observations()                   // GET /observations/batch?limit=100
//   await c.history(uuid, { limit, since })  // GET /observations/history: one stream's past (beyond Lite; may 404)
//   await c.submitPredictions(items)         // login (alias) → POST /predictions/batch; one retry on 401
//   await c.rewardAddress() / c.setRewardAddress(address | null)   // login → GET / POST /peer/reward-address
//   await c.lenderStatus(wallet) / c.openPools()   // GET /lender/status, /pool/open: the pool this wallet stakes with, the open ones
//   await c.stakeWithPool(address) / c.unstakeFromPool()   // login → POST / DELETE /lender/lend (docs/design/central.md#the-pool)
//   await c.airdropKeys(pubkeys)            // POST /airdrop/keys: the keys the airdrop's year-end load lacks
//   await c.ice()                           // login → GET /peer/ice: { ice_servers (RTCIceServer shape), ttl (s) } for a direct link
//   await c.baseConfig() / c.merkleProof(address)   // Base (docs/design/base.md); 404 is a CentralError
// Errors are CentralError: status 0 for a timeout or a network failure. A
// network error, a timeout or a 5xx is resent once.
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { base64 } from '@scure/base';
import { emit } from '../traffic.js';

/** What the app reports its alias is for, and that the app reports it (central's alias_reports): one key, used for
 * off-chain scoring (predictions to the Satori Service) and on-chain (the alias's daily batch on the Satori contract). */
export const ALIAS_REPORT = Object.freeze({ 'alias-scoring': 'offchain,onchain', 'alias-reported-by': 'app' });
/** With an alias for the Satori Service (docs/design/wallets.md#an-alias-for-each-job): each its own job. */
export const OFFCHAIN = 'offchain';
export const ONCHAIN = 'onchain';
/** The SATORI a wallet holds on Base for the Satori Service to reward it (central src/scripts/mint.py stake_requirement). */
export const SERVICE_STAKE = 250;
export const TIMEOUT_MS = 15_000; // satorilib: 10 s register, 15 s login and calls (server.py:106,207,405)

/**
 * One `/predictions/batch` item with Lite's fields (engine.py:1044-1106,
 * 1188-1206): value = t2, t1_value = t1, observed_at = unix seconds at
 * prediction, each as text (central's schema has strings and reads them with
 * float(); the text is JS's, not Python's: docs/design/central.md#the-protocol-audit),
 * hash = sha256(value + observed_at)[:16].
 * @param {{streamUuid: string, streamName: string, t1: number, t2: number, now?: number}} p
 */
export function predictionItem({ streamUuid, streamName, t1, t2, now = Date.now() / 1000 }) {
  const value = String(t2);
  const observedAt = String(now);
  return {
    stream_uuid: streamUuid,
    stream_name: streamName,
    value,
    t1_value: String(t1),
    observed_at: observedAt,
    hash: bytesToHex(sha256(utf8ToBytes(value + observedAt))).slice(0, 16),
  };
}

/** Unix seconds Lite takes as a time: 2000–2100, exclusive (data_helper.py:_parse_epoch; start.py:1413-1424 for relays). */
export const EPOCH = [946_684_800, 4_102_444_800];

function parseEpoch(raw) {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (n > EPOCH[0] && n < EPOCH[1]) return n;
  const s = String(raw);
  const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`); // no zone = UTC
  return Number.isNaN(ms) ? null : ms / 1000;
}

/**
 * A `/observations/batch` entry → `{stream_uuid, name, meta, ts, value}`, or
 * null without a stream, a finite value or a time. As Lite: the time is
 * observed_at, else ts (data_helper.py:40-93), in whole seconds (engine.py:669-673).
 */
export function normalizeObservation(obs) {
  const stream = obs?.stream ?? {};
  const uuid = obs?.stream_uuid || stream.uuid;
  const raw = obs?.value;
  const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : typeof raw === 'number' ? raw : NaN;
  const epoch = parseEpoch(obs?.observed_at || obs?.ts);
  if (!uuid || !Number.isFinite(value) || epoch == null) return null;
  const meta = stream.meta == null ? null : typeof stream.meta === 'string' ? stream.meta : JSON.stringify(stream.meta);
  return { stream_uuid: uuid, name: stream.name ?? 'unknown', meta, ts: Math.floor(epoch), value };
}

export class CentralError extends Error {
  constructor(status, detail, message = `Satori Service ${status}: ${detail}`) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

/**
 * @param {{url: string, alias: {pubkey: string, signCentralLogin: (msg: string) => string}, version: string, fetch?: typeof fetch,
 *   onTraffic?: () => void}} opts onTraffic: each request and each answer (Home's glow, src/traffic.js)
 */
export function createCentral({ url, alias, version, fetch: fetchFn = globalThis.fetch, onTraffic = () => emit('central') }) {
  const base = url.replace(/\/+$/, '');

  async function once(method, path, headers, body) {
    let res;
    let text;
    try {
      onTraffic();
      res = await fetchFn(base + path, { method, headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
      text = await res.text();
      onTraffic();
    } catch (err) {
      if (err?.name === 'TimeoutError') throw new CentralError(0, 'timeout', `Satori Service timed out (${TIMEOUT_MS / 1000} s)`);
      // nginx's 429/502 pages have no CORS header: the browser shows them as this TypeError too.
      throw new CentralError(0, 'network', `Satori Service unreachable: ${err?.message ?? err}`);
    }
    let data = text;
    try { data = JSON.parse(text); } catch { /* not JSON */ }
    if (!res.ok) throw new CentralError(res.status, typeof data?.detail === 'string' ? data.detail : text);
    return data;
  }

  /** `send()`, resent once on a network error, a timeout or a 5xx (as satorilib's _makeAuthenticatedCall, server.py:231-268). */
  async function retried(send) {
    try {
      return await send();
    } catch (err) {
      if (err.status === 0 || err.status >= 500) return send();
      throw err;
    }
  }
  const call = (method, path, headers = {}, body) => retried(() => once(method, path, headers, body));

  /**
   * A fresh token: the alias signs central's challenge, EIP-191 (login.js; satorilib server.py:87-118). A challenge
   * is used up once sent (central's src/utils/login_fresh.py), so a resend fetches a new one, as register's.
   * Central refusing it is a CentralError with `login: true` (Home's health tells it from a refused batch).
   */
  async function login() {
    return (await retried(async () => {
      const { challenge } = await once('GET', '/api/v1/auth/challenge');
      try {
        return await once('POST', '/api/v1/auth/login', { 'alias-pubkey': alias.pubkey, message: challenge,
          signature: alias.signCentralLogin(challenge) });
      } catch (err) {
        if (err instanceof CentralError && err.status > 0) err.login = true;
        throw err;
      }
    })).access_token;
  }

  /**
   * `send(token)` signed in: a fresh login, then the call with its Bearer token; a 401 logs in again and retries once
   * (server.py:210). onStep: 'login', then `step` once signed in (Settings' line, src/neuron/work.js).
   */
  async function signedIn(send, step, onStep = () => {}) {
    onStep('login');
    const token = await login();
    onStep(step);
    try {
      return await send(token);
    } catch (err) {
      if (err instanceof CentralError && err.status === 401) return send(await login());
      throw err;
    }
  }
  const bearer = (token) => ({ authorization: `Bearer ${token}` });
  const json = (token) => ({ ...bearer(token), 'content-type': 'application/json' });
  const REWARD = '/api/v1/peer/reward-address';

  return {
    url: base,

    /**
     * POST /peer/register, headers only, no token: the alias, what this app uses it for (the Satori Service and the
     * Satori contract both: ALIAS_REPORT), the Nostr key, this version (browser-0.1.0+3f11d8c), the wallet's link to
     * the alias (base64 of its text, a header being one line; docs/design/wallets.md) and the alias's proof: its
     * signature of a fresh challenge, as for login (central's src/utils/alias_proof.py: needed to move the alias to
     * another wallet or replace its Nostr key). A challenge is used up once sent, so a resend fetches a new one.
     * `as`: another alias than the one this client signs in with (the app's own, beside an alias for the Satori
     * Service), which signs its own proof; `scoring`: OFFCHAIN or ONCHAIN for an alias with one job.
     */
    async register({ link, nostrPubkey, alias: as = alias, scoring = ALIAS_REPORT['alias-scoring'] }) {
      const headers = { 'alias-pubkey': as.pubkey, ...ALIAS_REPORT, 'alias-scoring': scoring, 'neuron-version': version };
      if (nostrPubkey) headers['nostr-pubkey'] = nostrPubkey;
      if (link) Object.assign(headers, { 'wallet-link': base64.encode(utf8ToBytes(link.message)), 'wallet-signature': link.signature });
      return retried(async () => {
        const { challenge } = await once('GET', '/api/v1/auth/challenge');
        return once('POST', '/api/v1/peer/register', { ...headers, message: challenge, signature: as.signCentralLogin(challenge) });
      });
    },

    /** Central's relays, [{relay_url, nostr_pubkey, …}] (peer.py:123-163). */
    relays: () => call('GET', '/api/v1/peer/relays'),
    /** { max_streams } (peer.py:166-173). */
    relayConfig: () => call('GET', '/api/v1/peer/relay-config'),

    /** The STUN and TURN servers for a direct link (src/neuron/direct.js): { ice_servers: [{ urls, username?, credential? }], ttl }, signed in. */
    ice: () => signedIn((token) => call('GET', '/api/v1/peer/ice', bearer(token)), 'read'),

    observations: (limit = 100) => call('GET', `/api/v1/observations/batch?limit=${limit}`),
    /**
     * One stream's past, oldest first: [{id, stream_uuid, observed_at, value, ts}] (limit 1..1000, the route's
     * default 500; since: unix seconds, exclusive). An addition beyond Lite (docs/design/central.md); a central
     * without the route answers 404.
     */
    history: (uuid, { limit = 500, since } = {}) => call('GET', `/api/v1/observations/history?stream_uuid=${
      encodeURIComponent(uuid)}&limit=${limit}${since == null ? '' : `&since=${since}`}`),

    /** Base's addresses (base.py:15-19); a central without the route answers 404. */
    baseConfig: () => call('GET', '/api/v1/base/config'),
    /** { root, address, amountWei, amount, proof }; 404 = not in the drop, or none published (merkle.py:45-58). */
    merkleProof: (address) => call('GET', `/api/v1/merkle/proof/${encodeURIComponent(address)}`),

    /** Which of these keys' Evrmore addresses wait for the airdrop's year-end load: those kept for it (none since Dec 31
     * ended everywhere) → { found: [{ pubkey, address, satori }] }. At most 256 a call (docs/design/wallets.md#satori-held-on-evrmore). */
    airdropKeys: (pubkeys) => call('POST', '/api/v1/airdrop/keys', { 'content-type': 'application/json' }, JSON.stringify({ pubkeys })),
    /** The pool this wallet stakes with (docs/design/central.md#the-pool): { pool_address, pool_wallet_address, pool_id, is_pool }. */
    lenderStatus: (wallet) => call('GET', `/api/v1/lender/status?wallet_address=${encodeURIComponent(wallet)}`),
    /** The pools open to stake with: { pools: [{ address, pool_name, commission }] }. */
    openPools: () => call('GET', '/api/v1/pool/open'),
    /** Stake with a pool by its address (one at a time: another replaces it), signed in by the alias. */
    stakeWithPool: (address) => signedIn((token) => call('POST', '/api/v1/lender/lend', json(token),
      JSON.stringify({ pool_address: address })), 'save'),
    /** Stop staking with the pool. */
    unstakeFromPool: () => signedIn((token) => call('DELETE', '/api/v1/lender/lend', bearer(token)), 'clear'),
    /** The pool that lists this alias as its worker: { pool_address (null: none), pool_name }. A pool lists a worker without its yes. */
    poolMembership: () => signedIn((token) => call('GET', '/api/v1/pool/membership', bearer(token)), 'read'),
    /** Leave the pool that lists this alias as its worker. */
    leavePool: () => signedIn((token) => call('DELETE', '/api/v1/pool/membership', bearer(token)), 'clear'),

    /** Log in, POST the batch; on a 401 log in again and retry once (server.py:210). */
    submitPredictions(predictions) {
      const body = JSON.stringify({ predictions });
      return signedIn((token) => call('POST', '/api/v1/predictions/batch', json(token), body), 'send');
    },

    /**
     * Where the Satori Service sends this wallet's rewards, as central answers it: { reward_address } (a 0x address, or
     * null: the wallet; src/neuron/reward.js reads it). Signed in.
     */
    rewardAddress: ({ onStep } = {}) => signedIn((token) => call('GET', REWARD, bearer(token)), 'read', onStep),
    /** Set it (a checked 0x address: src/neuron/reward.js) or clear it (null) → the stored { reward_address }. */
    setRewardAddress: (address, { onStep } = {}) => signedIn((token) => call('POST', REWARD, json(token),
      JSON.stringify({ reward_address: address ?? null })), address ? 'save' : 'clear', onStep),
  };
}
