import assert from 'node:assert/strict';
import test from 'node:test';
import type { Config, PlantLight } from '../../src/domain/config.ts';
import {
  NO_PLANT_OVERRIDES, allOffHolds, plantChanges, plantLightSwitched, plantOverridesReleased, plantPower, plantSwitchOffTimes, plantsAllOffSet,
} from '../../src/domain/plant-lights.ts';
import type { PlantOverrides } from '../../src/domain/plant-lights.ts';
import type { SwitchId } from '../../src/domain/types/ids.ts';
import type { Power } from '../../src/domain/types/light.ts';
import type { Instant } from '../../src/domain/types/time.ts';
import { toInstant, toMinutes, toPlantHours, toRoomId, toSwitchId, toTimeOfDay } from '../../src/adapter/codecs/ids.ts';
import { syntheticHouse } from './fixtures/synthetic-house.ts';

/**
 * Plant lights: each is on from its start for its hours (its own start when it
 * has one, else the plant dashboard's shared start), and a hand switch or the
 * all-off hold keeps it as set until its next start. A plant light never
 * follows a day start; only `fixedDayStarts` is shared with the schedule.
 *
 * The synthetic house in UTC from Monday 2026-09-21: the plant lights' shared
 * start is 08:00 every day; the day starts at 07:00 (09:00 at the weekend; the
 * 26th is a Saturday), which plant lights ignore. Plant hours are 12. `plantA`
 * is in `room-a`, `plantHouse` in no room, both following the house's hours
 * and start.
 */

const at = (time: string, day = 21): Instant => toInstant(Date.parse(`2026-09-${day}T${time}Z`) / 1000);
const roomA = toRoomId('room-a');
const plantA = toSwitchId('switch.plant_a'), plantHouse = toSwitchId('switch.plant_house'), plugA = toSwitchId('switch.plug_a');

type Sources = { config: Config; plantOverrides: PlantOverrides };

function sources(change: (s: Sources) => void = () => {}): Sources {
  const config = structuredClone(syntheticHouse().config);
  config.plantHours = toPlantHours(12);
  config.plantStart = toTimeOfDay(8, 0);
  config.switches[plantA] = { kind: 'plant light', room: roomA, hours: { follows: 'house' }, start: { follows: 'house' } };
  config.switches[plantHouse] = { kind: 'plant light', room: undefined, hours: { follows: 'house' }, start: { follows: 'house' } };
  const s: Sources = { config, plantOverrides: structuredClone(NO_PLANT_OVERRIDES) };
  change(s);
  return s;
}

const ownDayAt0630 = (s: Sources): void => {
  const room = s.config.rooms[roomA];
  if (room === undefined) throw new Error('the synthetic house has room-a');
  s.config.rooms[roomA] = { ...room, blocks: { ...room.blocks, day: { ...room.blocks.day,
    timing: { follows: 'own', own: { weekdayStart: toTimeOfDay(6, 30), weekendStart: toTimeOfDay(6, 30), fade: toMinutes(20) } } } } };
};
const noSharedStart = (s: Sources): void => {
  s.config.plantStart = undefined;
};

const power = (s: Sources, now: Instant, id: SwitchId = plantA): Power | undefined => plantPower(s, now)[id];
const config = sources().config;
const noPlants = sources(s => { delete s.config.switches[plantA]; delete s.config.switches[plantHouse]; }).config;

test('a plant light is on from the start for its hours', () => {
  // Break: the timer starts at the fade, or the end is off by one.
  const s = sources();
  assert.equal(power(s, at('07:59:59')), 'off');
  assert.equal(power(s, at('08:00:00')), 'on');
  assert.equal(power(s, at('19:59:59')), 'on');
  assert.equal(power(s, at('20:00:00')), 'off');
});
test('the day block\'s fade does not switch it', () => {
  // Break: the timer reads the fade start.
  assert.equal(power(sources(), at('06:40:00')), 'off');
});
test('a plant light ignores the day starts, weekday, weekend and its room\'s own, and starts at the shared start', () => {
  // Break: a plant light reads the house's day start (07:00, 09:00 at the weekend) or its room's (06:30) in place of
  // the shared start, on a weekday or at the weekend, for its power or its switch-off.
  const s = sources(ownDayAt0630);
  for (const id of [plantA, plantHouse]) {
    assert.equal(power(s, at('07:30:00'), id), 'off', `${id} on Monday before the shared start`);
    assert.equal(power(s, at('08:00:00'), id), 'on', `${id} on Monday at the shared start`);
    assert.equal(power(s, at('08:00:00', 26), id), 'on', `${id} on Saturday at the shared start`);
    assert.equal(power(s, at('20:00:00', 26), id), 'off', `${id} on Saturday 12 hours after the shared start`);
  }
  assert.deepEqual(plantSwitchOffTimes(s.config, at('12:00:00', 26)), { [plantA]: at('20:00:00', 26), [plantHouse]: at('20:00:00', 26) });
});
test('0 hours is off all the time and 24 hours on all the time', () => {
  // Break: 24 hours ends at the next start, or 0 hours is on for an instant.
  const none = sources(s => { s.config.plantHours = toPlantHours(0); });
  assert.equal(power(none, at('08:00:00')), 'off');
  const all = sources(s => { s.config.plantHours = toPlantHours(24); });
  assert.equal(power(all, at('07:59:59')), 'on');
  assert.equal(power(all, at('08:00:00')), 'on');
});
test('own hours win over the default, and the default moves the rest', () => {
  // Break: the default hours override a plug's own, or a plug without its own keeps the old default.
  const s = sources(s => { s.config.switches[plantA] = { kind: 'plant light', room: roomA, hours: { follows: 'own', own: toPlantHours(4) }, start: { follows: 'house' } }; });
  assert.equal(power(s, at('11:59:59')), 'on');
  assert.equal(power(s, at('12:00:00')), 'off');
  assert.equal(power(s, at('12:00:00'), plantHouse), 'on');
  s.config.plantHours = toPlantHours(6);
  assert.equal(power(s, at('14:00:00'), plantHouse), 'off');
  assert.equal(power(s, at('11:59:59')), 'on');
});
test('a hand switch holds until the next start', () => {
  // Break: a hand switch holds past the start, or releases before it.
  const off = sources(s => { s.plantOverrides.handSwitches[plantA] = { power: 'off', since: at('10:00:00') }; });
  assert.equal(power(off, at('12:00:00')), 'off');
  assert.equal(power(off, at('07:59:59', 22)), 'off');
  assert.equal(power(off, at('08:00:00', 22)), 'on');
  const on = sources(s => { s.plantOverrides.handSwitches[plantA] = { power: 'on', since: at('21:00:00') }; });
  assert.equal(power(on, at('23:00:00')), 'on');
  assert.equal(power(on, at('20:00:00', 22)), 'off');
});
test('all off holds every plant light off until its next start', () => {
  // Break: all off skips the house's plant lights, or never lets go.
  const s = sources(s => { s.plantOverrides.allOff = { since: at('10:00:00') }; });
  assert.equal(power(s, at('12:00:00')), 'off');
  assert.equal(power(s, at('12:00:00'), plantHouse), 'off');
  assert.equal(power(s, at('08:00:00', 22)), 'on');
});
test('of a hand switch and all off, the newer wins', () => {
  // Break: all off always wins, or the hand switch always does.
  const s = sources(s => { s.plantOverrides = { allOff: { since: at('10:00:00') }, handSwitches: { [plantA]: { power: 'on', since: at('11:00:00') } } }; });
  assert.equal(power(s, at('12:00:00')), 'on');
  assert.equal(power(s, at('12:00:00'), plantHouse), 'off');
  s.plantOverrides.handSwitches[plantA] = { power: 'on', since: at('09:00:00') };
  assert.equal(power(s, at('12:00:00')), 'off');
});
test('the clock drops a hand switch at its start, not before', () => {
  // Break: a hand switch is dropped early, or kept after its start.
  const held = { handSwitches: { [plantA]: { power: 'off' as const, since: at('10:00:00') } }, allOff: undefined };
  assert.deepEqual(plantOverridesReleased(held, config, at('07:59:59', 22)), held);
  assert.deepEqual(plantOverridesReleased(held, config, at('08:00:00', 22)), NO_PLANT_OVERRIDES);
});
test('all off with no plant light in the house is released at once', () => {
  // Break: all off with nothing to hold stays saved.
  assert.equal(plantOverridesReleased({ handSwitches: {}, allOff: { since: at('10:00:00') } }, noPlants, at('10:00:01')).allOff, undefined);
});
test('switching all off on drops the hand switches; off keeps a newer one', () => {
  // Break: on keeps the older hand switches, or off drops the newer one.
  const hand = { handSwitches: { [plantA]: { power: 'on' as const, since: at('09:00:00') } }, allOff: undefined };
  const on = plantsAllOffSet(hand, { kind: 'plantsAllOffSet', on: true, at: at('10:00:00') });
  assert.deepEqual(on, { handSwitches: {}, allOff: { since: at('10:00:00') } });
  const pressed = plantLightSwitched(on, config, { kind: 'switchButtonPressed', switch: plantA, power: 'on', at: at('11:00:00') });
  assert.deepEqual(plantsAllOffSet(pressed, { kind: 'plantsAllOffSet', on: false, at: at('12:00:00') }),
    { handSwitches: { [plantA]: { power: 'on', since: at('11:00:00') } }, allOff: undefined });
});
test('a press on a lighting switch is no plant hand switch', () => {
  // Break: every press is stored as a plant hand switch.
  const press = { kind: 'switchButtonPressed', switch: plugA, power: 'off', at: at('12:00:00') } as const;
  assert.deepEqual(plantLightSwitched(NO_PLANT_OVERRIDES, config, press), NO_PLANT_OVERRIDES);
});
test('plant power has an entry for each plant light and no other switch', () => {
  // Break: the plug's lighting switch is given a plant power.
  assert.deepEqual(Object.keys(plantPower(sources(), at('12:00:00'))).sort(), [plantA, plantHouse].sort());
});
test('the next changes are the switch-off and the shared start\'s next instant', () => {
  // Break: the switch-off or the next start is left out, or the next day start is listed in its place.
  const times = plantChanges(config, at('12:00:00'));
  assert.ok(times.includes(at('20:00:00')) && times.includes(at('08:00:00', 22)));
  assert.ok(!times.includes(at('07:00:00', 22)));
});
test('with no own start and no shared start a plant light is off unless its hours are 24, and an override still applies', () => {
  // Break: no start is read as the epoch, so the timer runs from it, or the day start (07:00) stands in for it.
  const s = sources(noSharedStart);
  assert.equal(power(s, at('12:00:00')), 'off');
  assert.equal(power(s, at('12:00:00'), plantHouse), 'off');
  assert.deepEqual(plantChanges(s.config, at('12:00:00')), []);
  s.config.plantHours = toPlantHours(24);
  assert.equal(power(s, at('12:00:00')), 'on');
  s.plantOverrides.handSwitches[plantA] = { power: 'off', since: at('10:00:00', 19) };
  assert.equal(power(s, at('12:00:00')), 'off');
});

// The switch-off time each plant light shows: its timer's, whatever holds it.

test('a plant light switches off at the start plus its hours', () => {
  // Break: the hours are added to the fade start or to now, or the house's default is read for a light with its own hours.
  const s = sources(s => { s.config.switches[plantHouse] = { kind: 'plant light', room: undefined, hours: { follows: 'own', own: toPlantHours(4) }, start: { follows: 'house' } }; });
  assert.deepEqual(plantSwitchOffTimes(s.config, at('12:00:00')), { [plantA]: at('20:00:00'), [plantHouse]: at('12:00:00') });
});
test('a plant light with 24 hours, 0 hours or no start has no switch-off', () => {
  // Break: 24 hours gives a time, or 0 hours gives the start, or no start gives the epoch plus hours.
  const s = sources();
  s.config.switches[plantA] = { kind: 'plant light', room: roomA, hours: { follows: 'own', own: toPlantHours(24) }, start: { follows: 'house' } };
  s.config.switches[plantHouse] = { kind: 'plant light', room: undefined, hours: { follows: 'own', own: toPlantHours(0) }, start: { follows: 'house' } };
  assert.deepEqual(plantSwitchOffTimes(s.config, at('12:00:00')), {});
  const none = sources(noSharedStart);
  assert.deepEqual(plantSwitchOffTimes(none.config, at('12:00:00')), {});
});
test('a switch-off that has passed stays shown until the next start', () => {
  // Break: the time is dropped once it has passed, or moves to tomorrow's. (Before Monday's start it is still Sunday's.)
  assert.equal(plantSwitchOffTimes(config, at('21:00:00'))[plantA], at('20:00:00'));
  assert.equal(plantSwitchOffTimes(config, at('07:59:59'))[plantA], at('20:00:00', 20));
  assert.equal(plantSwitchOffTimes(config, at('08:00:00', 22))[plantA], at('20:00:00', 22));
});
test('no plant lights give no times', () => {
  assert.deepEqual(plantSwitchOffTimes(noPlants, at('12:00:00')), {});
});

// A plant light's own start: one time every day, in place of the shared start.

const own = (hour: number, minute: number): PlantLight['start'] => ({ follows: 'own', own: toTimeOfDay(hour, minute) });
const ownStart = (start: PlantLight['start'], id: SwitchId = plantA) => (s: Sources): void => {
  const placed = s.config.switches[id];
  if (placed?.kind !== 'plant light') throw new Error('a plant light');
  s.config.switches[id] = { ...placed, start };
};

test('an own start replaces the shared start, on every day of the week', () => {
  // Break: the shared start is still read, or a day start is read at the weekend.
  const s = sources(ownStart(own(6, 0)));
  assert.equal(power(s, at('05:59:59')), 'off');
  assert.equal(power(s, at('06:00:00')), 'on');
  assert.equal(power(s, at('17:59:59')), 'on');
  assert.equal(power(s, at('18:00:00')), 'off');
  assert.equal(power(s, at('06:00:00', 26)), 'on');
  assert.equal(power(s, at('07:59:59'), plantHouse), 'off');
  assert.equal(power(s, at('08:00:00'), plantHouse), 'on');
});
test('an own start later than the shared start keeps its plug off until its own', () => {
  // Break: the earlier of the own and shared starts is taken, or the shared start is taken whenever it is set.
  const s = sources(ownStart(own(10, 0)));
  assert.equal(power(s, at('09:00:00')), 'off');
  assert.equal(power(s, at('09:00:00'), plantHouse), 'on');
  assert.equal(power(s, at('10:00:00')), 'on');
  assert.equal(plantSwitchOffTimes(s.config, at('12:00:00'))[plantA], at('22:00:00'));
});
test('an own start runs its plug when the shared start does not read', () => {
  // Break: an unreadable shared start switches off every plant light, own start or not.
  const s = sources(s => { noSharedStart(s); ownStart(own(9, 0))(s); });
  assert.equal(power(s, at('12:00:00')), 'on');
  assert.equal(power(s, at('12:00:00'), plantHouse), 'off');
});
test('a start that follows the house is the shared start', () => {
  // Break: a house start reads as midnight, or as the day start.
  const s = sources(ownStart({ follows: 'house' }));
  assert.equal(power(s, at('07:59:59')), 'off');
  assert.equal(power(s, at('08:00:00')), 'on');
});
test('an own start in the evening is the one after it passes, not the day after', () => {
  // Break: the own start is searched for only today.
  const s = sources(ownStart(own(23, 0)));
  assert.equal(power(s, at('22:59:59')), 'off');
  assert.equal(power(s, at('23:00:00')), 'on');
  assert.equal(power(s, at('04:00:00', 22)), 'on');
  assert.equal(power(s, at('11:00:00', 22)), 'off');
});
test('a hand switch is released at the plug\'s own start', () => {
  // Break: the release is at the shared start.
  const s = sources(s => { ownStart(own(9, 0))(s); s.plantOverrides.handSwitches[plantA] = { power: 'off', since: at('10:00:00') }; });
  assert.equal(power(s, at('08:30:00', 22)), 'off');
  assert.equal(power(s, at('08:59:59', 22)), 'off');
  assert.equal(power(s, at('09:00:00', 22)), 'on');
  assert.notEqual(plantOverridesReleased(s.plantOverrides, s.config, at('08:30:00', 22)).handSwitches[plantA], undefined);
  assert.equal(plantOverridesReleased(s.plantOverrides, s.config, at('09:00:00', 22)).handSwitches[plantA], undefined);
});
test('all off is released at each plug\'s own start', () => {
  // Break: all off is released at the shared start for every plug, or at the first or last of the plugs' starts.
  const s = sources(s => { ownStart(own(9, 0))(s); s.plantOverrides.allOff = { since: at('10:00:00') }; });
  assert.equal(power(s, at('08:30:00', 22), plantHouse), 'on');
  assert.equal(power(s, at('08:59:59', 22)), 'off');
  assert.equal(power(s, at('09:00:00', 22)), 'on');
  assert.notEqual(plantOverridesReleased(s.plantOverrides, s.config, at('08:59:59', 22)).allOff, undefined);
  assert.equal(plantOverridesReleased(s.plantOverrides, s.config, at('09:00:00', 22)).allOff, undefined);
  assert.equal(allOffHolds(s.config, at('10:00:00'), at('08:59:59', 22)), true);
});
test('the switch-off time is counted from the own start', () => {
  // Break: the switch-off is counted from the shared start.
  const s = sources(ownStart(own(6, 0)));
  assert.deepEqual(plantSwitchOffTimes(s.config, at('12:00:00')), { [plantA]: at('18:00:00'), [plantHouse]: at('20:00:00') });
  assert.equal(plantSwitchOffTimes(s.config, at('05:00:00'))[plantA], at('18:00:00', 20));
});
test('the clock wakes at a plug\'s own next start', () => {
  // Break: only the shared start and the switch-off are listed, so the clock never wakes at the own start and a hold sticks.
  const s = sources(ownStart(own(5, 30)));
  assert.ok(plantChanges(s.config, at('12:00:00')).includes(at('05:30:00', 22)));
  assert.equal(plantChanges(sources(ownStart(own(5, 30))).config, at('12:00:00')).filter(t => t === at('05:30:00', 22)).length, 1);
});
test('an own start moved mid-day: later than now, the timer may switch off until it; earlier, a hand switch is released', () => {
  // Break: the own start is not the one in force at once, so a moved start waits for the next day.
  const later = sources(s => ownStart(own(15, 0))(s));
  assert.equal(power(later, at('12:00:00')), 'off');
  assert.equal(power(later, at('15:00:00')), 'on');
  const earlier = sources(s => { ownStart(own(11, 0))(s); s.plantOverrides.handSwitches[plantA] = { power: 'off', since: at('10:00:00') }; });
  assert.equal(power(earlier, at('12:00:00')), 'on');
});
test('the shared start moved mid-day is in force at once: later than now, off until it; earlier, a hand switch is released', () => {
  // Break: the shared start is read once and kept, or the moved start waits for the next day, so the clock does not wake at it.
  const later = sources(s => { s.config.plantStart = toTimeOfDay(15, 0); });
  assert.equal(power(later, at('12:00:00')), 'off');
  assert.ok(plantChanges(later.config, at('12:00:00')).includes(at('15:00:00')));
  assert.equal(power(later, at('15:00:00')), 'on');
  const earlier = sources(s => { s.config.plantStart = toTimeOfDay(11, 0); s.plantOverrides.handSwitches[plantA] = { power: 'off', since: at('10:00:00') }; });
  assert.equal(power(earlier, at('12:00:00')), 'on');
  assert.equal(plantOverridesReleased(earlier.plantOverrides, earlier.config, at('12:00:00')).handSwitches[plantA], undefined);
});
