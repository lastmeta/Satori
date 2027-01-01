// Who plays the Satori contract's games, the one rule (docs/design/base.md#the-game): the alias when the wallet is
// staked with it (it sends with no passphrase), else the wallet itself.
/** `staked`: base().wallet.staked ('alias' | 'none' | 'other' | null) → 'alias' | 'wallet' */
export const playerOf = (staked) => (staked === 'alias' ? 'alias' : 'wallet');
/**
 * Whom the daily reminder watches on the chain (docs/design/push.md): whoever sends today's predictions. Automatic: the
 * alias (the daily batch); by hand: the player, null while the chain has not said whose stake it is.
 */
export const sendsToday = ({ play, staked }) => (play !== 'manual' ? 'alias' : staked ? playerOf(staked) : null);
/**
 * Whether the chain can never say that today is done, so the reminder's server hears it from the app (src/pwa/push.js):
 * Automatic with nothing staked with this app (the alias's `power` 0), which sends no batch. By hand the player is asked
 * on the chain, staked or not: the contract has no minimum to play. null: not read, or its last read failed.
 */
export const chainSilent = ({ play, power, error }) => (play === 'manual' ? false
  : play == null || power == null || error ? null : Number(power) === 0);

/**
 * The next step to earning more on the contract (Home's nudge): the first thing missing for the
 * app to predict there by itself each day, in the order they can be done: 'satori' (1 SATORI in the wallet: under it
 * neither the contract nor the Satori Service rewards it), 'eth' (Base ETH in the wallet:
 * Preload gas and Stake spend it), 'gas' (gas preloaded to this app's address: Stake needs it there first, then each
 * day's batch), 'stake' (staked with this app), 'auto' (Automatic, not by hand). null: nothing missing, or the balance
 * not read yet.
 */
export function nextStep(b) {
  if (!b?.config || b.play == null || b.wallet?.satori == null) return null;
  if (Number(b.wallet.satori) < 1) return 'satori';
  const staked = b.wallet?.staked === 'alias';
  const gas = staked ? !(b.alias?.noGas || b.alias?.lowEth) : !b.alias?.noGas; // before staking: enough for Stake's own
  if ((!staked || !gas) && (b.wallet?.lowEth || !(Number(b.wallet?.eth) > 0))) return 'eth';
  if (!gas) return 'gas';
  if (!staked) return 'stake';
  return b.play === 'manual' ? 'auto' : null;
}
