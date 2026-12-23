// The pool this wallet stakes with, for off-chain scoring (docs/design/central.md#the-pool), as Satori Lite's Stake page:
// the Satori Service counts the wallet's stake toward the pool and shares its rewards. The Satori Service keeps it
// (GET /lender/status, GET /pool/open; POST and DELETE /lender/lend, signed in by the alias: no wallet, no gas).
// Also the pool that lists this app's alias as its worker, which a pool does without asking, and leaving it
// (GET and DELETE /pool/membership, signed in by the alias).
//   checkPoolAddress(input, { wallet, alias }) → checksummed, or throws in plain words (before any call)
//   createPool({ central, wallet, alias }) → { status, known, read(), stake(address), unstake(), leave(), reset() }
//   offered(status.open) → the ones the page lists to pick
import { getAddress, isAddress, zeroAddress } from 'viem';

export const NOT_BASE = 'A pool address is a Base address: 0x and 40 hex characters.';
export const BAD_CHECKSUM = "That address's capital letters don't match its checksum: check it for a typo.";
export const OWN = "That is this app's own address, not a pool.";
export const NOT_STAKED = "This wallet doesn't stake with a pool.";
export const NOT_WORKER = 'No pool lists this app as its worker.';

const HEX40 = /^0x[0-9a-fA-F]{40}$/;
const nowS = () => Date.now() / 1000;
const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** The open pools the page offers to pick: one that keeps 90% or more of the rewards is left out. A fee of 1 to 100 is
 *  what opens a pool, so such a pool is its owner's own, and a stake there earns next to nothing; its address still
 *  stakes with it when pasted. */
export const offered = (open) => open.filter((p) => (p.commission ?? 0) < 90);

/** A pool address typed or given → it, EIP-55 checksummed; refused: not 0x and 40 hex, a bad checksum, zero, this app's own. */
export function checkPoolAddress(input, { wallet = null, alias = null } = {}) {
  const s = typeof input === 'string' ? input.trim() : '';
  if (!HEX40.test(s) || s.toLowerCase() === zeroAddress) throw new Error(NOT_BASE);
  const hex = s.slice(2);
  if (hex !== hex.toLowerCase() && hex !== hex.toUpperCase() && !isAddress(s)) throw new Error(BAD_CHECKSUM);
  if (same(s, wallet) || same(s, alias)) throw new Error(OWN);
  return getAddress(s);
}

/**
 * The pool as this page knows it: status { address (the pool's, or null: none), name, commission, isPool (this wallet
 * runs a pool, so it can't stake with one), open: [{ address, name, commission }] (lowest fee first), worker ({ address,
 * name } of the pool that lists this app as its worker, or null), workerError (that read's, alone), at, error, reading }. read() never throws (the status says); stake() and unstake() throw the check's words or the Satori Service's.
 * @param {{central: () => object, wallet: string, alias?: string|null, now?: () => number, onChange?: (s: object) => void}} o
 */
export function createPool({ central, wallet, alias = null, now = nowS, onChange = () => {} }) {
  let st = { address: null, name: null, commission: null, isPool: false, open: [], worker: null, workerError: null, at: null, error: null,
    reading: false };
  let asked = 0; // the latest read wins
  const put = (patch) => {
    st = { ...st, ...patch };
    const p = st.open.find((x) => same(x.address, st.address));
    st.name = p?.name ?? null;
    st.commission = p?.commission ?? null;
    onChange({ ...st });
  };

  async function read() {
    const n = ++asked;
    put({ reading: true });
    try {
      // an older Satori Service has no /pool/membership: the rest still reads
      const [s, o, m] = await Promise.all([central().lenderStatus(wallet), central().openPools(),
        central().poolMembership().then((r) => ({ r }), (err) => ({ err: String(err?.message ?? err) }))]);
      const open = (o?.pools ?? []).filter((p) => HEX40.test(p?.address ?? ''))
        .map((p) => ({ address: getAddress(p.address), name: p.pool_name || null, commission: p.commission ?? null }))
        .sort((a, b) => (a.commission ?? 0) - (b.commission ?? 0));
      const address = HEX40.test(s?.pool_address ?? '') ? getAddress(s.pool_address) : null;
      const worker = HEX40.test(m.r?.pool_address ?? '') ? { address: getAddress(m.r.pool_address), name: m.r.pool_name || null } : null;
      if (n === asked) put({ address, isPool: !!s?.is_pool, open, worker, workerError: m.err ?? null, at: now(), error: null, reading: false });
    } catch (err) {
      if (n === asked) put({ error: String(err?.message ?? err), reading: false });
    }
    return { ...st };
  }

  return {
    get status() { return { ...st }; },
    /** The Satori Service has answered since the last reset. */
    get known() { return st.at != null; },
    read,
    /** Stake with the pool at `input` (another replaces the one it had) → the status, read again. */
    async stake(input) {
      const address = checkPoolAddress(input, { wallet, alias });
      await central().stakeWithPool(address);
      return read();
    },
    /** Stop staking with the pool → the status, read again. */
    async unstake() {
      if (st.at != null && !st.address) throw new Error(NOT_STAKED);
      await central().unstakeFromPool();
      return read();
    },
    /** Leave the pool that lists this app as its worker → the status, read again. */
    async leave() {
      if (st.at != null && !st.worker) throw new Error(NOT_WORKER);
      await central().leavePool();
      return read();
    },
    /** Another Satori Service: nothing is known of it yet. */
    reset() {
      asked++;
      put({ address: null, isPool: false, open: [], worker: null, workerError: null, at: null, error: null, reading: false });
    },
  };
}
