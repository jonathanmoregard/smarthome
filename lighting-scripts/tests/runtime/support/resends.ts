/**
 * A bulb's park, read from its resend ledger beside its belief (`Resends`, reconcile.ts): the one place tests ask
 * whether a bulb is parked.
 */
import type { Beliefs } from '../../../src/adapter/reconcile.ts';
import type { BulbId } from '../../../src/domain/types/ids.ts';

/** Whether `bulb`'s ledger in `beliefs` holds a park, whether or not its time is over. */
export function parked(beliefs: Beliefs | undefined, bulb: BulbId): boolean {
  return beliefs !== undefined && beliefs.resends[bulb]?.kind === 'parked';
}
