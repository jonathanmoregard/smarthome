/**
 * Identifiers. Each kind gets its own branded type, so one kind of id cannot
 * be passed where another is expected. The constructors live only in
 * `src/adapter/codecs/ids.ts`, where the edge reads an id; they check nothing.
 */
declare const brand: unique symbol;
export type Id<Name extends string> = string & { readonly [brand]: Name };

/** A room: Home Assistant's area id (`kitchen`). */
export type RoomId = Id<'RoomId'>;
/** A lamp: the logical light the catalog's `members` names (`light.lamp`). */
export type LampId = Id<'LampId'>;
/** A bulb: one physical member of a lamp (`light.lamp_1`). */
export type BulbId = Id<'BulbId'>;
/** A switch: a switched socket's entity (`switch.plug`). */
export type SwitchId = Id<'SwitchId'>;
/** A remote: the remote control's Home Assistant device id. */
export type RemoteId = Id<'RemoteId'>;
/** A dashboard control: one control whose lamp overlay it sets, one overlay per control. */
export type DashboardControlId = Id<'DashboardControlId'>;

/** What one entry of the lighting state is about: a lamp, or a whole room. */
export type LampOrRoom = { kind: 'lamp'; lamp: LampId } | { kind: 'room'; room: RoomId };


/** `Object.entries` keeping the record's key type, which `Object.entries` widens to `string`. */
export function entriesOf<K extends string, V>(record: Readonly<Record<K, V>>): [K, V][] {
  // Cast: the record's keys are its key type by construction; Object.entries only forgets it.
  return Object.entries(record) as [K, V][];
}
