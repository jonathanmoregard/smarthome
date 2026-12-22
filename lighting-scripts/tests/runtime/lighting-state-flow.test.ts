import assert from 'node:assert/strict';
import test from 'node:test';
import { blend } from '../../src/domain/blend.ts';
import { bulbAppearance, candle, normal } from '../../src/domain/effect.ts';
import { lightingState, overlaysOn } from '../../src/domain/lighting-state.ts';
import { IDLE_REMOTE } from '../../src/domain/remote.ts';
import { sceneBetween } from '../../src/domain/schedule.ts';
import type { LampId } from '../../src/domain/types/ids.ts';
import type { Colour, LampLight, OnLight } from '../../src/domain/types/light.ts';
import { blendPositionOrThrow } from '../../src/domain/types/range.ts';
import type { Instant } from '../../src/domain/types/time.ts';
import {
  toBrightness, toBulbId, toColourChannel, toDashboardControlId, toInstant, toKelvin, toLampId, toLevel, toMinutes, toProgress,
  toRemoteId, toRoomId, toSeconds, toStep, toStepCount, toSwitchId, toTimeOfDay,
} from '../../src/adapter/codecs/ids.ts';
import { syntheticHouse } from './fixtures/synthetic-house.ts';
import { MODE_COLOUR } from '../../src/domain/mode.ts';
import { nextChange } from '../../src/domain/update.ts';
import type { LitLight } from '../../src/domain/profiles.ts';
import type { Model } from '../../src/domain/update.ts';
import type { LampOverlay } from '../../src/domain/lamp-overlays.ts';
import type { RemoteAdjustment, RemoteOverlay } from '../../src/domain/remote.ts';

/**
 * The lighting state: the schedule with every overlay over it. Every test
 * starts from the synthetic house with its overlays taken away and changes one
 * thing. Times are UTC, on Monday 2026-09-21 unless a test names another day.
 */

const at = (time: string, day = 21): Instant => toInstant(Date.parse(`2026-09-${day}T${time}Z`) / 1000);
const kelvin = (value: number): Colour => ({ kind: 'kelvin', kelvin: toKelvin(value) });
const rgb = (red: number, green: number, blue: number): Colour =>
  ({ kind: 'rgb', rgb: { red: toColourChannel(red), green: toColourChannel(green), blue: toColourChannel(blue) } });
const lit = (brightness: number, colour: Colour | undefined, effect: 'Candle' | 'Normal' = 'Normal'): LitLight =>
  ({ power: 'on', brightness: toBrightness(brightness), colour, effect });

const MANUAL = { kind: 'manual' } as const;
/** A scheduled fade's move over what is left of its step. Room A steps 100 s past the five-minute grid, room B 200 s. */
const fading = (over: number) => ({ kind: 'scheduled fade', over: toSeconds(over) }) as const;
const shows = (level: number, colour: Colour | undefined, effect: OnLight['effect'] = normal, transition: OnLight['transition'] = MANUAL): LampLight =>
  ({ power: 'on', level: toLevel(level), colour, effect, transition });
const OFF: LampLight = { power: 'off', transition: MANUAL };
/** Off by its room's power switch: at once, as today's `homeassistant.turn_off`. */
const SWITCHED_OFF: LampLight = { power: 'off', transition: { kind: 'switch' } };

const lampA1 = toLampId('light.lamp_a1'), lampA2 = toLampId('light.lamp_a2'), lampB1 = toLampId('light.lamp_b1');
const roomA = toRoomId('room-a'), roomB = toRoomId('room-b');
const DAY_LIGHT = lit(220, kelvin(4000)), ROOM_A_COSY = lit(90, rgb(255, 150, 60), 'Candle');
const ORANGE = rgb(255, 150, 60), WARM_END = rgb(255, 126, 0);

/** The synthetic house with no overlays, the mode overlay off and every remote idle; `change` makes the test's one change. */
function house(change: (model: Model) => void = () => {}): Model {
  const model = structuredClone(syntheticHouse());
  model.overlays = { blocks: {}, remotes: [], lamps: [], roomPower: {}, switches: {} };
  model.modeOverlay = { active: false };
  model.remotes = { [toRemoteId('remote-a')]: IDLE_REMOTE, [toRemoteId('remote-b')]: IDLE_REMOTE };
  change(model);
  return model;
}

function lamp(model: Model, id: LampId, now: Instant): LampLight | undefined {
  return lightingState(model, now).lamps[id];
}

type PartsOverlay = Extract<LampOverlay, { kind: 'parts' }>;
const person = (over: LampOverlay['over'], parts: Partial<Pick<PartsOverlay, 'brightness' | 'colour' | 'effect'>>, since: Instant): LampOverlay =>
  ({ kind: 'parts', over, from: { kind: 'person' }, since, brightness: undefined, colour: undefined, effect: undefined, ...parts });
const dashboard = (over: LampOverlay['over'], parts: Partial<Pick<PartsOverlay, 'brightness' | 'colour' | 'effect'>>, since: Instant): LampOverlay =>
  ({ ...person(over, parts, since), from: { kind: 'dashboard', control: toDashboardControlId('control-x') } });
/** A person's off in Home Assistant, held over a lamp or a room. */
const switchedOff = (over: LampOverlay['over'], since: Instant): LampOverlay => ({ kind: 'off', over, from: { kind: 'person' }, since });
const onLamp = (id: LampId) => ({ kind: 'lamp', lamp: id }) as const;
const fixed = (brightness: number, setAt: Instant) => ({ kind: 'fixed', brightness: toBrightness(brightness), at: setAt }) as const;

function steps(count: number, setAt: Instant, lower = -20, upper = 20): RemoteAdjustment {
  return {
    steps: toStepCount(count), lower: toStep(Math.max(-20, lower)), upper: toStep(Math.min(20, upper)), from: 'current', at: setAt,
    lastPress: count < 0 ? 'down' : 'up', everBrighter: count > 0,
  };
}
function remote(id: string, since: Instant, parts: Partial<RemoteOverlay>): RemoteOverlay {
  return {
    remote: toRemoteId(id), room: roomA, since, stepRange: { min: toStep(-20), max: toStep(20) }, adjustment: undefined,
    preset: { choice: 'none' }, remembered: {}, ...parts,
  };
}

test('a lamp shows its room\'s block light', () => {
  const model = house();
  assert.deepEqual(lamp(model, lampA2, at('12:00:00')), shows(220, kelvin(4000)));
  assert.deepEqual(lamp(model, lampA2, at('20:00:00')), shows(90, ORANGE));
  assert.deepEqual(lamp(model, lampB1, at('20:00:00')), shows(120, kelvin(2700)));
  assert.deepEqual(lamp(model, lampA2, at('23:30:00')), OFF);
});

test('during a fade it is between the two', () => {
  // Room B's step from 17:43:20 runs to 17:48:20: the lamp is sent where the fade is then, over the 200 s left.
  const model = house();
  assert.deepEqual(lamp(model, lampB1, at('17:45:00')), shows(159, kelvin(3206), normal, fading(200)));
});

test('a fade into the candle moves towards the candle\'s colour, and the candle starts only at the block\'s start', () => {
  const model = house();
  const into = lit(100, WARM_END, 'Candle');
  // Room A's step from 17:01:40 aims at 17:06:40, 1300 s into 16:45-17:30; 17:03:30 shows the same step's light.
  const step = sceneBetween(lit(220, kelvin(4000)), into, toProgress(1300 / 2700));
  assert.ok(step.power === 'on');
  assert.deepEqual(lamp(model, lampA1, at('17:03:00')), shows(162, step.colour, normal, fading(220)));
  const light = (time: string) => ({ ...lamp(model, lampA1, at(time)), transition: undefined });
  assert.deepEqual(light('17:03:30'), light('17:03:00'));
  assert.deepEqual(lamp(model, lampA1, at('17:30:00')), shows(100, WARM_END, candle));
});

test('a lamp with its own profile shows that', () => {
  const model = house(m => { m.lampProfiles[lampA2] = { ...m.lampProfiles[lampA2]!, day: { follows: 'own', own: { power: 'on', light: lit(60, kelvin(3000)) } } }; });
  assert.deepEqual(lamp(model, lampA2, at('12:00:00')), shows(60, kelvin(3000)));
  assert.deepEqual(lamp(model, lampA1, at('12:00:00')), shows(220, kelvin(4000)));
});

test('a lit light with no colour takes the colour of the block it is in', () => {
  const model = house(m => { m.lampProfiles[lampA2] = { ...m.lampProfiles[lampA2]!, cosy: { follows: 'own', own: { power: 'on', light: lit(70, undefined) } } }; });
  assert.deepEqual(lamp(model, lampA2, at('20:00:00')), shows(70, ORANGE));
});

test('with none there it keeps the colour of the newest earlier block that has one', () => {
  const model = house(m => { m.config.house.cosy.light = lit(120, undefined); });
  assert.deepEqual(lamp(model, lampB1, at('20:00:00')), shows(120, kelvin(4000)));
});

test('a held block looks back from itself, not from the scheduled block', () => {
  // Cosy is colourless and the block before it is day, so its 4000 K, not the night before the scheduled day.
  const model = house(m => {
    m.config.house.cosy.light = lit(120, undefined);
    m.config.house.night.light = lit(30, kelvin(2000));
    m.overlays.blocks[roomB] = { block: 'cosy', since: at('11:00:00') };
  });
  assert.deepEqual(lamp(model, lampB1, at('12:00:00')), shows(120, kelvin(4000)));
});

test('with no colour in any block the lamp has none, and each bulb keeps its own', () => {
  const model = house(m => { m.config.house.day.light = lit(220, undefined); m.config.house.cosy.light = lit(120, undefined); });
  const shown = lamp(model, lampB1, at('12:00:00'));
  assert.deepEqual(shown, shows(220, undefined));
  assert.deepEqual(bulbAppearance(shown!, { bulb: toBulbId('bulb-b1'), firmware: 'stock' }),
    { power: 'on', level: toLevel(220), colour: undefined, firmwareEffect: 'none' });
});

test('a block held over a room replaces its scheduled block', () => {
  const model = house(m => { m.overlays.blocks[roomA] = { block: 'cosy', since: at('11:00:00') }; });
  assert.deepEqual(lamp(model, lampA2, at('12:00:00')), shows(90, ORANGE));
  assert.deepEqual(lamp(model, lampB1, at('12:00:00')), shows(220, kelvin(4000)));
});

test('over the house it reaches every room but not as a room\'s own', () => {
  // The house's hold reaches a room through the room's own hold, which holding a block over the house also writes for
  // every room. On its own it reaches the lamps in no room.
  const lampC = toLampId('light.lamp_c');
  const model = house(m => {
    m.config.lamps[lampC] = { room: undefined, bulbs: [{ bulb: toBulbId('bulb-c'), firmware: 'stock' }] };
    m.overlays.blocks.house = { block: 'cosy', since: at('11:00:00') };
  });
  assert.deepEqual(lamp(model, lampC, at('12:00:00')), shows(120, kelvin(2700)));
  assert.deepEqual(lamp(model, lampA2, at('12:00:00')), shows(220, kelvin(4000)));
  model.overlays.blocks[roomA] = { block: 'cosy', since: at('11:00:00') };
  model.overlays.blocks[roomB] = { block: 'cosy', since: at('11:00:00') };
  assert.deepEqual(lamp(model, lampA2, at('12:00:00')), shows(90, ORANGE));
  assert.deepEqual(lamp(model, lampB1, at('12:00:00')), shows(120, kelvin(2700)));
});

test('a remote\'s day preset holds day like a block overlay, and the newer of the two wins', () => {
  const preset = remote('remote-a', at('19:00:00'), { preset: { choice: 'day', since: at('19:00:00') } });
  const model = house(m => { m.overlays.remotes = [preset]; });
  assert.deepEqual(lamp(model, lampA2, at('20:00:00')), shows(220, kelvin(4000)));
  model.overlays.blocks[roomA] = { block: 'night', since: at('19:30:00') };
  assert.deepEqual(lamp(model, lampA2, at('20:00:00')), OFF);
  model.overlays.blocks[roomA] = { block: 'night', since: at('18:30:00') };
  assert.deepEqual(lamp(model, lampA2, at('20:00:00')), shows(220, kelvin(4000)));
});

test('a person\'s fixed brightness holds across a block start while colour follows the schedule', () => {
  const model = house(m => {
    m.config.overlayReset.atNextBlock = false;
    m.overlays.lamps = [person(onLamp(lampA2), { brightness: fixed(50, at('12:00:00')) }, at('12:00:00'))];
  });
  assert.deepEqual(lamp(model, lampA2, at('12:30:00')), shows(50, kelvin(4000)));
  assert.deepEqual(lamp(model, lampA2, at('20:00:00')), shows(50, ORANGE));
});

test('a dashboard control\'s candle shows the candle on that lamp only', () => {
  // The candle holds the warm end.
  const model = house(m => { m.overlays.lamps = [dashboard(onLamp(lampA1), { effect: { kind: 'candle', at: at('12:00:00') } }, at('12:00:00'))]; });
  assert.deepEqual(lamp(model, lampA1, at('12:30:00')), shows(220, WARM_END, candle));
  assert.deepEqual(lamp(model, lampA2, at('12:30:00')), shows(220, kelvin(4000)));
});

test('a newer brightness or colour keeps the candle running at it; only a newer normal light ends it', () => {
  const lit12 = dashboard(onLamp(lampA1), { effect: { kind: 'candle', at: at('12:00:00') } }, at('12:00:00'));
  const level = person(onLamp(lampA1), { brightness: fixed(60, at('12:10:00')), colour: { kind: 'fixed', colour: kelvin(3000), at: at('12:10:00') } },
    at('12:10:00'));
  const model = house(m => { m.overlays.lamps = [lit12, level]; });
  assert.deepEqual(lamp(model, lampA1, at('12:30:00')), shows(60, kelvin(3000), candle));
  model.overlays.lamps = [lit12, level, dashboard(onLamp(lampA1), { effect: { kind: 'normal', at: at('12:20:00') } }, at('12:20:00'))];
  assert.deepEqual(lamp(model, lampA1, at('12:30:00')), shows(60, kelvin(3000)));
});

test('the newer of two overlays on a lamp wins per part', () => {
  const model = house(m => {
    m.overlays.lamps = [
      person(onLamp(lampA2), { brightness: fixed(80, at('12:10:00')) }, at('12:10:00')),
      dashboard(onLamp(lampA2), { brightness: fixed(40, at('12:00:00')), colour: { kind: 'fixed', colour: kelvin(3000), at: at('12:00:00') } },
        at('12:00:00')),
    ];
  });
  assert.deepEqual(lamp(model, lampA2, at('12:30:00')), shows(80, kelvin(3000)));
});

test('a part handed back to the schedule shows the schedule over older overlays', () => {
  const older = dashboard(onLamp(lampA2), { brightness: fixed(40, at('12:00:00')) }, at('12:00:00'));
  const model = house(m => { m.overlays.lamps = [older, person(onLamp(lampA2), { brightness: { kind: 'schedule', at: at('12:10:00') } }, at('12:10:00'))]; });
  assert.deepEqual(lamp(model, lampA2, at('12:30:00')), shows(220, kelvin(4000)));
  model.overlays.lamps = [dashboard(onLamp(lampA2), { brightness: fixed(40, at('12:20:00')) }, at('12:20:00')),
    person(onLamp(lampA2), { brightness: { kind: 'schedule', at: at('12:10:00') } }, at('12:10:00'))];
  assert.deepEqual(lamp(model, lampA2, at('12:30:00')), shows(40, kelvin(4000)));
});

test('a room overlay reaches every lamp in the room', () => {
  const model = house(m => { m.overlays.lamps = [person({ kind: 'room', room: roomA }, { brightness: fixed(30, at('12:00:00')) }, at('12:00:00'))]; });
  assert.deepEqual(lamp(model, lampA1, at('12:30:00')), shows(30, kelvin(4000)));
  assert.deepEqual(lamp(model, lampA2, at('12:30:00')), shows(30, kelvin(4000)));
  assert.deepEqual(lamp(model, lampB1, at('12:30:00')), shows(220, kelvin(4000)));
});

/** The light of `light.lamp_a2` at a place on its day-cosy blend, as the remote steps it at noon. */
function onTheBlend(position: number): LampLight {
  const light = blend(DAY_LIGHT, ROOM_A_COSY, blendPositionOrThrow(position), { red: toColourChannel(255), green: toColourChannel(126), blue: toColourChannel(0) });
  if (light === undefined || light.power === 'off') throw new Error('the blend at noon is lit');
  return shows(Math.min(254, light.brightness), light.colour);
}

test('brighter moves every lamp in the room up the blend, dimmer down', () => {
  // At noon the room is at day, 1 on the blend; three steps are 0.3.
  // `light.lamp_a1` follows its room in cosy here, so both lamps share the room's blend.
  const brighter = house(m => {
    m.lampProfiles[lampA1] = { ...m.lampProfiles[lampA1]!, cosy: { ...m.lampProfiles[lampA1]!.cosy, follows: 'room' } };
    m.overlays.remotes = [remote('remote-a', at('11:00:00'), { adjustment: steps(3, at('11:00:00'), -17, 20) })];
  });
  assert.deepEqual(lamp(brighter, lampA2, at('12:00:00')), shows(230, kelvin(4750)));
  assert.deepEqual(lamp(brighter, lampA1, at('12:00:00')), shows(230, kelvin(4750)));
  assert.deepEqual(lamp(brighter, lampB1, at('12:00:00')), shows(220, kelvin(4000)));
  const dimmer = house(m => { m.overlays.remotes = [remote('remote-a', at('11:00:00'), { adjustment: steps(-3, at('11:00:00'), -20, 17) })]; });
  assert.deepEqual(lamp(dimmer, lampA2, at('12:00:00')), onTheBlend(0.7));
  assert.equal((lamp(dimmer, lampA2, at('12:00:00')) as OnLight).level, 181);
});

test('only the newest remote\'s overlay in a room applies', () => {
  const model = house(m => {
    m.overlays.remotes = [
      remote('remote-b', at('11:30:00'), { adjustment: steps(-3, at('11:30:00'), -20, 17) }),
      remote('remote-a', at('11:00:00'), { adjustment: steps(3, at('11:00:00'), -17, 20) }),
    ];
  });
  assert.deepEqual(lamp(model, lampA2, at('12:00:00')), onTheBlend(0.7));
});

test('of two remote overlays set at the same instant, the one whose remote id sorts last applies', () => {
  // The tie goes by the remote's id, not by the source its overlay is saved under.
  const tied = (first: string, second: string) => house(m => {
    m.overlays.remotes = [
      remote(first, at('11:00:00'), { adjustment: steps(first === 'remote-b' ? -3 : 3, at('11:00:00'), -20, 20) }),
      remote(second, at('11:00:00'), { adjustment: steps(second === 'remote-b' ? -3 : 3, at('11:00:00'), -20, 20) }),
    ];
  });
  assert.deepEqual(lamp(tied('remote-a', 'remote-b'), lampA2, at('12:00:00')), onTheBlend(0.7));
  assert.deepEqual(lamp(tied('remote-b', 'remote-a'), lampA2, at('12:00:00')), onTheBlend(0.7));
});

test('a lamp steps from its room\'s place on the blend, not from its own level', () => {
  // The room at day places three steps at 1.3, and a lamp held dimmer uses that place.
  const model = house(m => {
    m.overlays.lamps = [person(onLamp(lampA2), { brightness: fixed(100, at('10:00:00')) }, at('10:00:00'))];
    m.overlays.remotes = [remote('remote-a', at('11:00:00'), { adjustment: steps(3, at('11:00:00'), -17, 20) })];
  });
  assert.deepEqual(lamp(model, lampA2, at('12:00:00')), shows(230, kelvin(4750)));
});

test('dimming from below cosy with no brighter press never brightens a lamp', () => {
  // The room held at 40, below cosy's 76.5 floor; one dimmer press lands on the blend's floor (76) above it.
  const model = house(m => {
    m.overlays.lamps = [person({ kind: 'room', room: roomA }, { brightness: fixed(40, at('19:00:00')) }, at('19:00:00'))];
    m.overlays.remotes = [remote('remote-a', at('19:30:00'), { adjustment: steps(-1, at('19:30:00'), -20, 19) })];
  });
  assert.equal((lamp(model, lampA2, at('20:00:00')) as OnLight).level, 40);
});

test('a step leaves a lamp whose blend has a lit end with no colour', () => {
  // `light.lamp_a1`'s own cosy light names no colour, so its blend gives nothing while its room's moves.
  const model = house(m => { m.overlays.remotes = [remote('remote-a', at('11:00:00'), { adjustment: steps(3, at('11:00:00'), -17, 20) })]; });
  assert.deepEqual(lamp(model, lampA1, at('12:00:00')), shows(220, kelvin(4000)));
  assert.deepEqual(lamp(model, lampA2, at('12:00:00')), shows(230, kelvin(4750)));
});

test('steps towards an off end stay in the lit end\'s colour, dimming to off at the off end', () => {
  const cosyOff = (m: Model) => { m.config.rooms[roomA]!.blocks.cosy.light = { follows: 'own', own: { power: 'off' } }; };
  const expected = (position: number): LampLight => {
    const light = blend(DAY_LIGHT, { power: 'off' }, blendPositionOrThrow(position), { red: toColourChannel(255), green: toColourChannel(126), blue: toColourChannel(0) });
    if (light === undefined || light.power === 'off') throw new Error(`the blend at ${position} is lit`);
    return shows(Math.min(254, light.brightness), light.colour);
  };
  const dimmer = house(m => { cosyOff(m); m.overlays.remotes = [remote('remote-a', at('11:00:00'), { adjustment: steps(-3, at('11:00:00')) })]; });
  assert.deepEqual(lamp(dimmer, lampA2, at('12:00:00')), expected(0.7));
  assert.deepEqual((lamp(dimmer, lampA2, at('12:00:00')) as OnLight).colour, kelvin(4000));
  const atOffEnd = house(m => { cosyOff(m); m.overlays.remotes = [remote('remote-a', at('11:00:00'), { adjustment: steps(-10, at('11:00:00')) })]; });
  assert.equal(lamp(atOffEnd, lampA2, at('12:00:00'))?.power, 'off');
  const inCosy = house(cosyOff);
  assert.equal(lamp(inCosy, lampA2, at('20:00:00'))?.power, 'off');
  const brighter = house(m => { cosyOff(m); m.overlays.remotes = [remote('remote-a', at('19:00:00'), { adjustment: steps(3, at('19:00:00')) })]; });
  assert.deepEqual(lamp(brighter, lampA2, at('20:00:00')), expected(0.3));
});

test('steps beyond day and below cosy stay inside the step range', () => {
  // Twenty steps from day would be 3, clamped to the blend's 2; inside a range of -5..5 they stop at 0.5, and down at -0.5.
  const up = house(m => { m.overlays.remotes = [remote('remote-a', at('11:00:00'), { adjustment: steps(20, at('11:00:00')) })]; });
  assert.deepEqual(lamp(up, lampA2, at('12:00:00')), onTheBlend(2));
  const narrow = { min: toStep(-5), max: toStep(5) };
  const inside = house(m => { m.overlays.remotes = [remote('remote-a', at('11:00:00'), { stepRange: narrow, adjustment: steps(20, at('11:00:00')) })]; });
  assert.deepEqual(lamp(inside, lampA2, at('12:00:00')), onTheBlend(0.5));
  const below = house(m => { m.overlays.remotes = [remote('remote-a', at('11:00:00'), { stepRange: narrow, adjustment: steps(-20, at('11:00:00')) })]; });
  assert.deepEqual(lamp(below, lampA2, at('12:00:00')), onTheBlend(-0.5));
});

test('a remote step does nothing on a lamp running the candle', () => {
  // The catalog's candle has remote_adjustment `ignore`. `light.lamp_a1` follows its room in cosy here, so its blend
  // could move it.
  const model = house(m => {
    m.lampProfiles[lampA1] = { ...m.lampProfiles[lampA1]!, cosy: { ...m.lampProfiles[lampA1]!.cosy, follows: 'room' } };
    m.overlays.lamps = [dashboard(onLamp(lampA1), { effect: { kind: 'candle', at: at('11:00:00') } }, at('11:00:00'))];
    m.overlays.remotes = [remote('remote-a', at('11:30:00'), { adjustment: steps(3, at('11:30:00'), -17, 20) })];
  });
  assert.deepEqual(lamp(model, lampA1, at('12:00:00')), shows(220, WARM_END, candle));
  assert.deepEqual(lamp(model, lampA2, at('12:00:00')), shows(230, kelvin(4750)));
});

test('the mode overlay colours every lamp outside private rooms', () => {
  const model = house(m => { m.modeOverlay = { active: true, since: at('12:00:00') }; });
  assert.deepEqual(lamp(model, lampA1, at('12:30:00')), shows(220, MODE_COLOUR));
  assert.deepEqual(lamp(model, lampA2, at('12:30:00')), shows(220, MODE_COLOUR));
  assert.deepEqual(lamp(model, lampB1, at('12:30:00')), shows(220, kelvin(4000)));
  assert.deepEqual(MODE_COLOUR, rgb(255, 105, 180));
});

test('the mode overlay does nothing in the night block', () => {
  // A lamp lit at night by its own night profile, so there is a colour to keep.
  const model = house(m => {
    m.lampProfiles[lampA2] = { ...m.lampProfiles[lampA2]!, night: { follows: 'own', own: { power: 'on', light: lit(30, kelvin(3000)) } } };
    m.modeOverlay = { active: true, since: at('23:00:00') };
  });
  assert.deepEqual(lamp(model, lampA2, at('23:30:00')), shows(30, kelvin(3000)));
});

test('a room switched off is off whatever its overlays say, switched at once', () => {
  const model = house(m => {
    m.overlays.roomPower[roomA] = 'off';
    m.overlays.lamps = [person(onLamp(lampA2), { brightness: fixed(200, at('12:00:00')) }, at('12:00:00'))];
  });
  assert.deepEqual(lamp(model, lampA2, at('12:30:00')), SWITCHED_OFF);
  assert.deepEqual(lamp(model, lampA1, at('12:30:00')), SWITCHED_OFF);
  assert.deepEqual(lamp(model, lampB1, at('12:30:00')), shows(220, kelvin(4000)));
});

test("a person's off holds the lamp off over its lit block", () => {
  const model = house(m => { m.overlays.lamps = [switchedOff(onLamp(lampA2), at('12:00:00'))]; });
  assert.deepEqual(lamp(model, lampA2, at('12:30:00')), OFF);
  assert.deepEqual(lamp(model, lampA1, at('12:30:00')), shows(220, kelvin(4000)));
});

test('a later brightness, colour or effect, from anyone, ends the off hold', () => {
  const off = switchedOff(onLamp(lampA2), at('12:00:00'));
  const brighter = house(m => { m.overlays.lamps = [off, dashboard(onLamp(lampA2), { brightness: fixed(80, at('12:10:00')) }, at('12:10:00'))]; });
  assert.deepEqual(lamp(brighter, lampA2, at('12:30:00')), shows(80, kelvin(4000)));
  const coloured = house(m => {
    m.overlays.lamps = [off, person(onLamp(lampA2), { colour: { kind: 'fixed', colour: kelvin(3000), at: at('12:10:00') } }, at('12:10:00'))];
  });
  assert.deepEqual(lamp(coloured, lampA2, at('12:30:00')), shows(220, kelvin(3000)));
  const older = house(m => { m.overlays.lamps = [dashboard(onLamp(lampA2), { brightness: fixed(80, at('11:50:00')) }, at('11:50:00')), off]; });
  assert.deepEqual(lamp(older, lampA2, at('12:30:00')), OFF);
});

test('a room switched off by a person, then a colour on one lamp, lights that lamp only', () => {
  // The off is its own flag, so a colour change, which leaves `lit` alone, still ends it.
  const model = house(m => {
    m.overlays.lamps = [
      switchedOff({ kind: 'room', room: roomA }, at('12:00:00')),
      person(onLamp(lampA2), { colour: { kind: 'fixed', colour: kelvin(3000), at: at('12:10:00') } }, at('12:10:00')),
    ];
  });
  assert.deepEqual(lamp(model, lampA2, at('12:30:00')), shows(220, kelvin(3000)));
  assert.deepEqual(lamp(model, lampA1, at('12:30:00')), OFF);
  assert.deepEqual(lamp(model, lampB1, at('12:30:00')), shows(220, kelvin(4000)));
});

test('a later remote step ends the off hold', () => {
  const model = house(m => {
    m.overlays.lamps = [switchedOff({ kind: 'room', room: roomA }, at('11:00:00'))];
    m.overlays.remotes = [remote('remote-a', at('11:30:00'), { adjustment: steps(3, at('11:30:00'), -17, 20) })];
  });
  assert.deepEqual(lamp(model, lampA2, at('12:00:00')), shows(230, kelvin(4750)));
});

test("the next block's fade start releases the off hold", () => {
  // `room-a`'s cosy fade starts at 16:45.
  const model = house(m => { m.overlays.lamps = [switchedOff(onLamp(lampA2), at('12:00:00'))]; });
  assert.deepEqual(lamp(model, lampA2, at('16:00:00')), OFF);
  assert.deepEqual(lamp(model, lampA2, at('20:00:00')), shows(90, ORANGE));
});

test("a room's off hold leaves its range switch as the room's light has it", () => {
  // The plug's range rule (20..60 %) reads its room's own light, cosy's 90 at 20:00, and a person's off is not part of
  // that light.
  const model = house(m => { m.overlays.lamps = [switchedOff({ kind: 'room', room: roomA }, at('19:00:00'))]; });
  assert.equal(lightingState(house(), at('20:00:00')).switches[toSwitchId('switch.plug_a')], 'on');
  assert.equal(lightingState(model, at('20:00:00')).switches[toSwitchId('switch.plug_a')], 'on');
  assert.deepEqual(lamp(model, lampA2, at('20:00:00')), OFF);
});

const heldAtNoon = person(onLamp(lampA2), { brightness: fixed(50, at('12:00:00')) }, at('12:00:00'));

test('with the next-block rule on, an overlay set before the last fade start no longer applies', () => {
  // `room-a`'s cosy fade starts at 16:45.
  const model = house(m => { m.overlays.lamps = [heldAtNoon]; });
  assert.deepEqual(lamp(model, lampA2, at('16:00:00')), shows(50, kelvin(4000)));
  assert.deepEqual(lamp(model, lampA2, at('20:00:00')), shows(90, ORANGE));
  assert.equal(overlaysOn(model, lampA2, at('16:00:00')).lamps.length, 1);
  assert.equal(overlaysOn(model, lampA2, at('20:00:00')).lamps.length, 0);
});

test('during that fade the lamp fades out of the held light', () => {
  // The step aimed at 17:06:40, 1300 s into 16:45-17:30: between the held 50 at 4000 K and the cosy 90 in orange, not
  // between day and cosy.
  const model = house(m => { m.overlays.lamps = [heldAtNoon]; });
  const between = sceneBetween(lit(50, kelvin(4000)), ROOM_A_COSY, toProgress(1300 / 2700));
  if (between.power === 'off') throw new Error('lit');
  assert.deepEqual(lamp(model, lampA2, at('17:03:00')), shows(69, between.colour, normal, fading(220)));
  assert.equal(overlaysOn(model, lampA2, at('17:03:00')).fadingOut, true);
});

test('with the next-block rule off the overlay holds', () => {
  const model = house(m => { m.config.overlayReset.atNextBlock = false; m.overlays.lamps = [heldAtNoon]; });
  assert.deepEqual(lamp(model, lampA2, at('20:00:00')), shows(50, ORANGE));
});

test('a room\'s lamps follow the wake fade before the day block', () => {
  // `room-b` wakes at 06:00 on Tuesday over 30 minutes; day starts at 07:00. At 06:15 the wake is half way, ramping up
  // from off; its step runs to 06:18:20, 1100 s in.
  const model = house(m => { m.config.rooms[roomB]!.wakeLight = { at: at('06:00:00', 22), fade: toMinutes(30) }; });
  assert.deepEqual(lamp(model, lampB1, at('06:15:00', 22)), shows(135, kelvin(4000), normal, fading(200)));
  assert.deepEqual(lamp(model, lampA2, at('06:15:00', 22)), OFF);
});

test('a candle lamp with no candle bulb shows its normal light', () => {
  // `room-a`'s cosy runs the candle.
  const model = house();
  assert.deepEqual(lamp(model, lampA2, at('20:00:00')), shows(90, ORANGE));
  model.overlays.lamps = [dashboard(onLamp(lampA2), { effect: { kind: 'candle', at: at('12:00:00') } }, at('12:00:00'))];
  assert.deepEqual(lamp(model, lampA2, at('12:30:00')), shows(220, kelvin(4000)));
});

test('a lamp with one candle bulb shows the candle; its stock bulb shows the normal light', () => {
  const model = house();
  const shown = lamp(model, lampA1, at('20:00:00'));
  assert.deepEqual(shown, shows(100, WARM_END, candle));
  assert.deepEqual(bulbAppearance(shown!, { bulb: toBulbId('bulb-a1'), firmware: 'candle' }),
    { power: 'on', level: toLevel(100), colour: WARM_END, firmwareEffect: 'candle' });
  assert.deepEqual(bulbAppearance(shown!, { bulb: toBulbId('bulb-a2'), firmware: 'stock' }),
    { power: 'on', level: toLevel(100), colour: WARM_END, firmwareEffect: 'none' });
});

test('the synthetic house with its overlays has a light for every lamp and a power for its switch', () => {
  const state = lightingState(syntheticHouse(), at('15:30:00'));
  assert.deepEqual(Object.keys(state.lamps).sort(), [lampA1, lampA2, lampB1]);
  assert.equal(state.lamps[lampB1]!.power, 'off');
  assert.equal(state.lamps[lampA1]!.power === 'on' && state.lamps[lampA1]!.effect, candle);
  assert.deepEqual(Object.keys(state.switches), ['switch.plug_a']);
});

test("nextChange is the room's next fade step during a fade, else the next fade start, wake time or reset", () => {
  const plain = house();
  assert.equal(nextChange(plain, at('12:00:30')), at('16:45:00'));
  assert.equal(nextChange(plain, at('16:50:10')), at('16:51:40'), "room A's step end");
  const waking = house(m => { m.config.rooms[roomB]!.wakeLight = { at: at('06:00:00', 22), fade: toMinutes(30) }; });
  assert.equal(nextChange(waking, at('23:00:00')), at('06:00:00', 22));
  assert.equal(nextChange(waking, at('06:10:20', 22)), at('06:13:20', 22), "room B's step end");
  const aged = house(m => { m.overlays.lamps = [heldAtNoon]; });
  assert.equal(nextChange(aged, at('12:00:30')), at('15:00:00'));
  const daily = house(m => { m.config.overlayReset.atSetTime = toTimeOfDay(14, 0); });
  assert.equal(nextChange(daily, at('12:00:30')), at('14:00:00'));
});
