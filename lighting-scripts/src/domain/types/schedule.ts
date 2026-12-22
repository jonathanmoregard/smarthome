import type { RoomId } from './ids.ts';
import type { Ranged } from './ranged.ts';

/**
 * The schedule's three fixed blocks (never a circadian curve), as a closed
 * union: a saved value becomes a block, or is rejected, once at the boundary.
 */
export const BLOCKS = ['day', 'cosy', 'night'] as const;

export type Block = (typeof BLOCKS)[number];

/** The block used when nothing has decided one yet, or a saved one is unreadable. */
export const DEFAULT_BLOCK: Block = 'night';

/** How far a transition between two blocks has got, 0 (at the first) to 1 (at the second). */
export type Progress = Ranged<'Progress'>;

/** Whose schedule something follows: a room's own, or the house's (a lamp in no scheduled room). */
export type RoomOrHouse = RoomId | 'house';
