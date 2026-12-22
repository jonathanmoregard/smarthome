import assert from 'node:assert/strict';
import test from 'node:test';
import { rangeSaved, switchButtonPressed } from '../../src/domain/switches.ts';
import { lightingState } from '../../src/domain/lighting-state.ts';
import type { SwitchId } from '../../src/domain/types/ids.ts';
import type { Power } from '../../src/domain/types/light.ts';
import type { Instant } from '../../src/domain/types/time.ts';
import { toBrightness, toInstant, toMinutes, toPercentRange, toRoomId, toSwitchId } from '../../src/adapter/codecs/ids.ts';
import { syntheticHouse } from './fixtures/synthetic-house.ts';
import type { Model } from '../../src/domain/update.ts';

/**
 * Whether each switch is on (`switchPower`): a switch overlay that still
 * applies, else its range rule against its room's level, else the plug's own
 * profile, else its block's on/off setting.
 *
 * The synthetic house without its overlays, Monday 2026-09-21, UTC:
 * `switch.plug_a` in `room-a` is on from 20 % to 60 % of the room's level.
 * `room-a` shows 220 (86 %) in the day and 90 (35 %) in its cosy from 17:30
 * (fade from 16:45). Night from 22:30 (fade from 22:00) switches off.
 */

const at = (time: string, day = 21): Instant => toInstant(Date.parse(`2026-09-${day}T${time}Z`) / 1000);
const plugA = toSwitchId('switch.plug_a'), roomA = toRoomId('room-a');

function house(change: (model: Model) => void = () => {}): Model {
  const model = structuredClone(syntheticHouse());
  model.overlays = { blocks: {}, remotes: [], lamps: [], roomPower: {}, switches: {} };
  model.modeOverlay = { active: false };
  change(model);
  return model;
}

function power(model: Model, now: Instant, id: SwitchId = plugA): Power | undefined {
  return lightingState(model, now).switches[id];
}

const roomLevel = (brightness: number) => (m: Model) => {
  m.overlays.lamps = [{ kind: 'parts', over: { kind: 'room', room: roomA }, from: { kind: 'person' }, since: at('11:00:00'),
    brightness: { kind: 'fixed', brightness: toBrightness(brightness), at: at('11:00:00') }, colour: undefined, effect: undefined }];
};

test('a switch with a range rule is on while its room\'s level is inside the range', () => {
  const model = house();
  assert.equal(power(model, at('12:00:00')), 'off');
  assert.equal(power(model, at('20:00:00')), 'on');
});

test('both ends of the range are inside it', () => {
  // 51 is 20 % and 153 is 60 % of 255.
  assert.equal(power(house(roomLevel(51)), at('12:00:00')), 'on');
  assert.equal(power(house(roomLevel(153)), at('12:00:00')), 'on');
  assert.equal(power(house(roomLevel(154)), at('12:00:00')), 'off');
  assert.equal(power(house(roomLevel(50)), at('12:00:00')), 'off');
});

test('the bright and cosy rules read the house\'s range defaults', () => {
  const bright = house(m => { m.switchRanges[plugA] = { kind: 'bright' }; });
  assert.equal(power(bright, at('12:00:00')), 'off');
  bright.rangeDefaults.bright = toPercentRange(80, 100);
  assert.equal(power(bright, at('12:00:00')), 'on');
  const cosy = house(m => { m.switchRanges[plugA] = { kind: 'cosy' }; });
  assert.equal(power(cosy, at('20:00:00')), 'on');
  assert.equal(power(cosy, at('12:00:00')), 'off');
});

test('a switch in a room that is off is off', () => {
  assert.equal(power(house(m => { m.overlays.roomPower[roomA] = 'off'; }), at('20:00:00')), 'off');
});

test('a switch with no rule follows its block\'s on/off setting', () => {
  const model = house(m => { delete m.switchRanges[plugA]; });
  assert.equal(power(model, at('12:00:00')), 'on');
  assert.equal(power(model, at('23:30:00')), 'off');
});

test('while its room\'s fade is moving a switch with no rule is left as it is', () => {
  // A moving stage sends a plug with no rule nothing.
  const model = house(m => { delete m.switchRanges[plugA]; });
  assert.equal(power(model, at('21:55:00')), 'on');
  assert.equal(power(model, at('22:15:00')), undefined);
  assert.equal(power(model, at('22:45:00')), 'off');
});

test('while its room\'s wake fade is moving a switch with no rule is left as it is', () => {
  // `room-a` wakes at 06:00 on Tuesday over 30 minutes.
  const model = house(m => { delete m.switchRanges[plugA]; m.config.rooms[roomA]!.wakeLight = { at: at('06:00:00', 22), fade: toMinutes(30) }; });
  assert.equal(power(model, at('05:30:00', 22)), 'off');
  assert.equal(power(model, at('06:15:00', 22)), undefined);
});

test('a range rule keeps reading its room\'s level through a fade', () => {
  // `room-a` fades from 220 to 90 between 16:45 and 17:30: 69 % at 17:00, 47 % at 17:20.
  const model = house();
  assert.equal(power(model, at('17:00:00')), 'off');
  assert.equal(power(model, at('17:20:00')), 'on');
});

test('a switch overlay holds the switch through a fade', () => {
  const model = house(m => { delete m.switchRanges[plugA]; m.overlays.switches[plugA] = { power: 'off', since: at('22:10:00') }; });
  assert.equal(power(model, at('22:15:00')), 'off');
});

test('a switch with no rule and no on/off setting is left as it is', () => {
  const model = house(m => { delete m.switchRanges[plugA]; m.config.house.day.switchesOn = undefined; });
  assert.equal(power(model, at('12:00:00')), undefined);
});

test('a switch in no room follows the house\'s on/off setting, whatever its rule', () => {
  // A rule needs a room to read.
  const plugC = toSwitchId('switch.plug_c');
  const model = house(m => { m.config.switches[plugC] = { kind: 'lighting', room: undefined, onOff: true }; m.switchRanges[plugC] = { kind: 'cosy' }; });
  assert.equal(power(model, at('12:00:00'), plugC), 'on');
  assert.equal(power(model, at('23:30:00'), plugC), 'off');
});

test('a held block decides a switch\'s on/off setting', () => {
  const model = house(m => { delete m.switchRanges[plugA]; m.overlays.blocks[roomA] = { block: 'night', since: at('11:00:00') }; });
  assert.equal(power(model, at('12:00:00')), 'off');
});

test('a switch overlay holds the switch against its range rule', () => {
  // The overlay is the plug's own button.
  const model = house(m => { m.overlays.switches[plugA] = { power: 'on', since: at('11:00:00') }; });
  assert.equal(power(model, at('12:00:00')), 'on');
  model.overlays.switches[plugA] = { power: 'off', since: at('19:00:00') };
  assert.equal(power(model, at('20:00:00')), 'off');
});

test('with the next-block rule on, a switch overlay set before the last fade start no longer applies', () => {
  // `room-a`'s cosy fade starts at 16:45.
  const model = house(m => { m.overlays.switches[plugA] = { power: 'off', since: at('12:00:00') }; });
  assert.equal(power(model, at('16:00:00')), 'off');
  assert.equal(power(model, at('20:00:00')), 'on');
  model.config.overlayReset.atNextBlock = false;
  assert.equal(power(model, at('20:00:00')), 'off');
});

/** A switch with a saved range rule that no on/off label names, in the room given. */
const ranged = toSwitchId('switch.ranged');
const rangeOnly = (room: typeof roomA | undefined) => (m: Model) => {
  delete m.switchRanges[plugA];
  m.config.switches[ranged] = { kind: 'lighting', room, onOff: false };
  m.switchRanges[ranged] = { kind: 'custom', range: toPercentRange(20, 60) };
};

test('a range-only switch follows its range rule against its room\'s level', () => {
  const model = house(rangeOnly(roomA));
  assert.equal(power(model, at('12:00:00'), ranged), 'off');
  assert.equal(power(model, at('20:00:00'), ranged), 'on');
});

test('a range-only switch whose rule decodes to nothing is sent nothing', () => {
  // The block's on/off setting is for on/off-labelled switches.
  const model = house(m => { rangeOnly(roomA)(m); delete m.switchRanges[ranged]; });
  assert.equal(power(model, at('12:00:00'), ranged), undefined);
  assert.equal(power(model, at('23:30:00'), ranged), undefined);
});

test('a range-only switch in no room is sent nothing', () => {
  // A rule needs a room's level.
  const model = house(rangeOnly(undefined));
  assert.equal(power(model, at('12:00:00'), ranged), undefined);
  assert.equal(power(model, at('20:00:00'), ranged), undefined);
});

test('a range-only switch still obeys its own button', () => {
  const model = house(m => { rangeOnly(roomA)(m); m.overlays.switches[ranged] = { power: 'on', since: at('11:00:00') }; });
  assert.equal(power(model, at('12:00:00'), ranged), 'on');
});

/** `switch.plug_a` with its own on/off profile for one block (the rest follow the room). */
const ownProfile = (block: 'day' | 'cosy' | 'night', power: Power) => (m: Model) => {
  m.switchProfiles[plugA] = { ...m.switchProfiles[plugA]!, [block]: { follows: 'own', power } };
};

test('a plug\'s own on/off profile wins over its block\'s setting', () => {
  const night = house(m => { delete m.switchRanges[plugA]; ownProfile('night', 'on')(m); });
  assert.equal(power(night, at('23:30:00')), 'on');
  const day = house(m => { delete m.switchRanges[plugA]; ownProfile('day', 'off')(m); });
  assert.equal(power(day, at('12:00:00')), 'off');
});

test('a plug\'s own profile is the one of the block the stage holds', () => {
  const model = house(m => { delete m.switchRanges[plugA]; ownProfile('night', 'off')(m); });
  assert.equal(power(model, at('12:00:00')), 'on');
  const held = house(m => {
    delete m.switchRanges[plugA]; ownProfile('day', 'off')(m); ownProfile('night', 'on')(m);
    m.overlays.blocks[roomA] = { block: 'night', since: at('11:00:00') };
  });
  assert.equal(power(held, at('12:00:00')), 'on');
});

test('a range rule wins over a plug\'s own profile', () => {
  // The order is overlay, range rule, own profile, block setting.
  const model = house(m => { ownProfile('day', 'on')(m); ownProfile('cosy', 'off')(m); });
  assert.equal(power(model, at('12:00:00')), 'off');
  assert.equal(power(model, at('20:00:00')), 'on');
});

test('a switch overlay wins over a plug\'s own profile', () => {
  const model = house(m => { delete m.switchRanges[plugA]; ownProfile('day', 'on')(m); m.overlays.switches[plugA] = { power: 'off', since: at('11:00:00') }; });
  assert.equal(power(model, at('12:00:00')), 'off');
});

test('a plug\'s own profile is left alone while its room\'s stage moves', () => {
  const model = house(m => { delete m.switchRanges[plugA]; ownProfile('cosy', 'off')(m); ownProfile('night', 'off')(m); });
  assert.equal(power(model, at('22:15:00')), undefined);
});

test('a range-only switch ignores a profile of its own', () => {
  // Only on/off-labelled switches read it.
  const model = house(m => {
    rangeOnly(roomA)(m);
    delete m.switchRanges[ranged];
    m.switchProfiles[ranged] = { day: { follows: 'own', power: 'on' }, cosy: { follows: 'own', power: 'on' }, night: { follows: 'own', power: 'on' } };
  });
  assert.equal(power(model, at('12:00:00'), ranged), undefined);
});

test('a press on a plant light makes no lighting switch overlay', () => {
  const plantA = toSwitchId('switch.plant_a');
  const model = house(m => { m.config.switches[plantA] = { kind: 'plant light', room: roomA, hours: { follows: 'house' }, start: { follows: 'house' } }; });
  const press = { kind: 'switchButtonPressed', switch: plantA, power: 'off', at: at('12:00:00') } as const;
  assert.deepEqual(switchButtonPressed({}, model.config, press), {});
});

test('a range saved for a plant light changes nothing', () => {
  const plantA = toSwitchId('switch.plant_a');
  const model = house(m => { m.config.switches[plantA] = { kind: 'plant light', room: roomA, hours: { follows: 'house' }, start: { follows: 'house' } }; });
  const saved = { kind: 'rangeSaved', switch: plantA, rule: { kind: 'bright' }, room: roomA, at: at('12:00:00') } as const;
  assert.deepEqual(rangeSaved(model.config, model.switchRanges, saved), { config: model.config, switchRanges: model.switchRanges });
});

test('a range saved for an unknown plug makes a lighting switch', () => {
  const model = house();
  const saved = { kind: 'rangeSaved', switch: toSwitchId('switch.new'), rule: { kind: 'bright' }, room: roomA, at: at('12:00:00') } as const;
  assert.deepEqual(rangeSaved(model.config, model.switchRanges, saved).config.switches[toSwitchId('switch.new')],
    { kind: 'lighting', room: roomA, onOff: false });
});
