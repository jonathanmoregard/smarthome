import assert from 'node:assert/strict';
import test from 'node:test';
import { candle, normal } from '../../src/domain/effect.ts';
import { lightingState } from '../../src/domain/lighting-state.ts';
import { IDLE_REMOTE } from '../../src/domain/remote.ts';
import { update } from '../../src/domain/update.ts';
import type { LampId, RoomId } from '../../src/domain/types/ids.ts';
import type { Colour, LampLight, OnLight } from '../../src/domain/types/light.ts';
import type { Instant } from '../../src/domain/types/time.ts';
import {
  toBrightness, toBulbId, toColourChannel, toDashboardControlId, toInstant, toKelvin, toLampId, toLevel, toPercentRange,
  toBrightnessStep, toRemoteId, toRoomId, toStep, toSwitchId, toTimeOfDay,
} from '../../src/adapter/codecs/ids.ts';
import { syntheticHouse } from './fixtures/synthetic-house.ts';
import { MODE_COLOUR } from '../../src/domain/mode.ts';
import type { LitLight } from '../../src/domain/profiles.ts';
import type { Model, Msg, OverlayRequest } from '../../src/domain/update.ts';
import type { RequestedLight } from '../../src/domain/lamp-overlays.ts';
import { clearRoom } from '../../src/domain/overlay-resets.ts';

/**
 * `update` for overlays, resets, ranges and profiles: each test sends one
 * message, then reads the lighting state and the model. The synthetic house
 * without its overlays, Monday 2026-09-21, UTC. `switch.plug_a` is on from 20 %
 * to 60 % of its room's level, so off at noon; the after-age reset is 180
 * minutes.
 */

const at = (time: string, day = 21): Instant => toInstant(Date.parse(`2026-09-${day}T${time}Z`) / 1000);
const kelvin = (value: number): Colour => ({ kind: 'kelvin', kelvin: toKelvin(value) });
const rgb = (red: number, green: number, blue: number): Colour =>
  ({ kind: 'rgb', rgb: { red: toColourChannel(red), green: toColourChannel(green), blue: toColourChannel(blue) } });
const shows = (level: number, colour: Colour | undefined, effect: OnLight['effect'] = normal): LampLight =>
  ({ power: 'on', level: toLevel(level), colour, effect, transition: { kind: 'manual' } });
const OFF: LampLight = { power: 'off', transition: { kind: 'manual' } };
/** Off by the room's power switch: at once. */
const SWITCHED_OFF: LampLight = { power: 'off', transition: { kind: 'switch' } };
const DAY = shows(220, kelvin(4000)), ORANGE = rgb(255, 150, 60), WARM_END = rgb(255, 126, 0);

const lampA1 = toLampId('light.lamp_a1'), lampA2 = toLampId('light.lamp_a2'), lampB1 = toLampId('light.lamp_b1');
const roomA = toRoomId('room-a'), roomB = toRoomId('room-b');
const plugA = toSwitchId('switch.plug_a');
const controlX = toDashboardControlId('control-x');
const onLamp = (lamp: LampId) => ({ kind: 'lamp', lamp }) as const;

/** The synthetic house with no overlays, the mode overlay off and every remote idle; `change` makes the test's one change. */
function house(change: (model: Model) => void = () => {}): Model {
  const model = structuredClone(syntheticHouse());
  model.overlays = { blocks: {}, remotes: [], lamps: [], roomPower: {}, switches: {} };
  model.modeOverlay = { active: false };
  model.remotes = { [toRemoteId('remote-a')]: IDLE_REMOTE, [toRemoteId('remote-b')]: IDLE_REMOTE };
  change(model);
  return model;
}

function after(model: Model, ...msgs: Msg[]): Model {
  return msgs.reduce(update, model);
}

const lamp = (model: Model, id: LampId, now: Instant) => lightingState(model, now).lamps[id];
const plug = (model: Model, now: Instant) => lightingState(model, now).switches[plugA];

const requested = (request: OverlayRequest, time: string): Msg => ({ kind: 'overlayRequested', request, at: at(time) });
const clock = (time: string, day = 21): Msg => ({ kind: 'clock', now: at(time, day) });
/** A person's call: the lamps it reaches, and the rooms it named whole (an area, or a group covering the room). */
const person = (lamps: readonly LampId[], light: RequestedLight, time: string, rooms: readonly RoomId[] = []): Msg =>
  ({ kind: 'lampChangedByPerson', lamps, rooms, light, at: at(time) });
const brightness = (lamps: readonly LampId[], value: number, time: string, rooms: readonly RoomId[] = []): Msg =>
  person(lamps, { power: 'on', brightness: { kind: 'fixed', brightness: toBrightness(value) }, colour: undefined, effect: undefined }, time, rooms);
const personOff = (lamps: readonly LampId[], time: string, rooms: readonly RoomId[] = []): Msg => person(lamps, { power: 'off' }, time, rooms);
const PLAIN_ON: RequestedLight = { power: 'on', brightness: undefined, colour: undefined, effect: undefined };
const pressed = (power: 'on' | 'off', time: string): Msg => ({ kind: 'switchButtonPressed', switch: plugA, power, at: at(time) });
const control = (light: Extract<OverlayRequest, { kind: 'dashboard control' }>['light'], time: string, over = onLamp(lampA1)) =>
  requested({ kind: 'dashboard control', control: controlX, over, light }, time);

test("holding a block shows that block's light at once", () => {
  const model = after(house(), requested({ kind: 'hold block', over: roomA, block: 'cosy' }, '12:00:00'));
  assert.deepEqual(lamp(model, lampA2, at('12:00:00')), shows(90, ORANGE));
  assert.deepEqual(lamp(model, lampB1, at('12:00:00')), DAY);
  assert.deepEqual(model.overlays.blocks, { [roomA]: { block: 'cosy', since: at('12:00:00') } });
});

test('holding the block the schedule is in clears the hold', () => {
  const model = after(house(), requested({ kind: 'hold block', over: roomA, block: 'cosy' }, '12:00:00'),
    requested({ kind: 'hold block', over: roomA, block: 'day' }, '12:10:00'));
  assert.deepEqual(model.overlays.blocks, {});
  assert.deepEqual(lamp(model, lampA2, at('12:10:00')), DAY);
});

test('a block held over the house is also held over each room but the private one', () => {
  const model = after(house(), requested({ kind: 'hold block', over: 'house', block: 'cosy' }, '12:00:00'));
  const held = { block: 'cosy', since: at('12:00:00') };
  assert.deepEqual(model.overlays.blocks, { house: held, [roomA]: held });
  assert.deepEqual(lamp(model, lampA2, at('12:00:00')), shows(90, ORANGE));
  assert.deepEqual(lamp(model, lampB1, at('12:00:00')), DAY);
});

test('clear all returns every lamp to the schedule', () => {
  // The room's saved power is no overlay and stays.
  const busy = house(m => { m.overlays.roomPower[roomB] = 'off'; });
  const held = after(busy,
    requested({ kind: 'hold block', over: roomA, block: 'night' }, '11:00:00'),
    brightness([lampA2], 50, '11:10:00'),
    { kind: 'modeToggled', on: true, at: at('11:20:00') },
    pressed('on', '11:30:00'));
  held.overlays.remotes = [{ remote: toRemoteId('remote-a'), room: roomA, since: at('11:40:00'), stepRange: { min: toStep(-20), max: toStep(20) },
    adjustment: undefined, preset: { choice: 'day', since: at('11:40:00') }, remembered: {} }];
  const cleared = after(held, requested({ kind: 'clear all' }, '12:00:00'));
  assert.deepEqual(cleared.overlays, { blocks: {}, remotes: [], lamps: [], roomPower: { [roomB]: 'off', [roomA]: 'on' }, switches: {} });
  assert.deepEqual(cleared.modeOverlay, { active: false });
  assert.deepEqual(lamp(cleared, lampA2, at('12:00:00')), DAY);
  assert.equal(plug(cleared, at('12:00:00')), 'off');
});

test("a person's brightness change holds the lamp and switches its room on", () => {
  const model = after(house(m => { m.overlays.roomPower[roomA] = 'off'; }), brightness([lampA2], 80, '12:00:00'));
  assert.deepEqual(lamp(model, lampA2, at('12:00:00')), shows(80, kelvin(4000)));
  assert.deepEqual(lamp(model, lampA1, at('12:00:00')), DAY);
  assert.deepEqual(model.overlays.roomPower, { [roomA]: 'on' });
  assert.deepEqual(model.overlays.lamps, [{ kind: 'parts', over: onLamp(lampA2), from: { kind: 'person' }, since: at('12:00:00'),
    brightness: { kind: 'fixed', brightness: toBrightness(80), at: at('12:00:00') }, colour: undefined, effect: undefined }]);
});

test("a person's change of a lamp in no room holds that lamp and switches no room on", () => {
  const lampC = toLampId('light.lamp_c');
  const model = after(house(m => {
    m.config.lamps[lampC] = { room: undefined, bulbs: [{ bulb: toBulbId('bulb-c'), firmware: 'stock' }] };
  }), brightness([lampC], 80, '12:00:00'));
  assert.deepEqual(model.overlays.lamps.map(overlay => overlay.over), [onLamp(lampC)]);
  assert.deepEqual(lamp(model, lampC, at('12:00:00')), shows(80, kelvin(4000)));
  assert.deepEqual(model.overlays.roomPower, {});
});

test("a person's change of a whole room is one room overlay", () => {
  // The call named the room (an area or a group covering it).
  const model = after(house(), brightness([lampA1, lampA2], 60, '12:00:00', [roomA]));
  assert.deepEqual(model.overlays.lamps.map(overlay => overlay.over), [{ kind: 'room', room: roomA }]);
  assert.deepEqual(lamp(model, lampA1, at('12:00:00')), shows(60, kelvin(4000)));
  assert.deepEqual(lamp(model, lampA2, at('12:00:00')), shows(60, kelvin(4000)));
  assert.deepEqual(lamp(model, lampB1, at('12:00:00')), DAY);
});

test("a person's brightness step moves each lamp it reaches from that lamp's own level", () => {
  const step = (by: number): RequestedLight => ({ power: 'on', brightness: { kind: 'step', by: toBrightnessStep(by) }, colour: undefined,
    effect: undefined });
  const held = after(house(), brightness([lampA1], 80, '11:00:00'));
  const model = after(held, person([lampA1, lampA2], step(30), '12:00:00'));
  assert.deepEqual(lamp(model, lampA1, at('12:00:00')), shows(110, kelvin(4000)));
  assert.deepEqual(lamp(model, lampA2, at('12:00:00')), shows(250, kelvin(4000)));
  const down = after(held, person([lampA1, lampA2], step(-100), '12:00:00'));
  const a1 = down.overlays.lamps.find(overlay => overlay.over.kind === 'lamp' && overlay.over.lamp === lampA1);
  assert.ok(a1 !== undefined && a1.kind === 'parts');
  assert.deepEqual(a1.brightness, { kind: 'fixed', brightness: toBrightness(0), at: at('12:00:00') }, 'held at 80, stepped down 100: held at 0');
  assert.deepEqual(lamp(down, lampA2, at('12:00:00')), shows(120, kelvin(4000)));
});

test("a call naming each lamp of a room is one overlay per lamp, as today", () => {
  // Only a named area or group gives a room overlay.
  const model = after(house(), brightness([lampA1, lampA2], 60, '12:00:00'), brightness([lampB1], 60, '12:00:00'));
  assert.deepEqual(model.overlays.lamps.map(overlay => overlay.over), [onLamp(lampA1), onLamp(lampA2), onLamp(lampB1)]);
  assert.deepEqual(lamp(model, lampA1, at('12:00:00')), shows(60, kelvin(4000)));
});

test("a person's second change of a lamp keeps the part the first set", () => {
  const colour = person([lampA2], { power: 'on', brightness: undefined, colour: kelvin(3000), effect: undefined }, '12:10:00');
  const model = after(house(), brightness([lampA2], 80, '12:00:00'), colour);
  assert.equal(model.overlays.lamps.length, 1);
  assert.deepEqual(lamp(model, lampA2, at('12:10:00')), shows(80, kelvin(3000)));
});

test("a person's brightness change on a candle lamp keeps the candle", () => {
  const model = after(house(), control({ power: 'on', brightness: undefined, colour: undefined, effect: { kind: 'candle' } }, '12:00:00'),
    brightness([lampA1], 60, '12:10:00'));
  assert.deepEqual(lamp(model, lampA1, at('12:10:00')), shows(60, WARM_END, candle));
});

test("a person's change to the normal light pins the level and colour the lamp shows, and ends the candle", () => {
  // A dimmed candle switched to the normal light stays dim, at the colour under the candle.
  const candleAt60 = person([lampA1], { power: 'on', brightness: { kind: 'fixed', brightness: toBrightness(60) }, colour: undefined, effect: { kind: 'candle' } }, '12:00:00');
  const toNormal = person([lampA1], { power: 'on', brightness: undefined, colour: undefined, effect: { kind: 'normal' } }, '12:10:00');
  const model = after(house(), candleAt60);
  assert.deepEqual(lamp(model, lampA1, at('12:00:00')), shows(60, WARM_END, candle));
  const normalLight = after(model, toNormal);
  assert.deepEqual(lamp(normalLight, lampA1, at('12:10:00')), shows(60, kelvin(4000)));
  const pinned = normalLight.overlays.lamps[0];
  assert.deepEqual(pinned?.kind === 'parts' ? [pinned.brightness, pinned.colour, pinned.effect] : undefined, [
    { kind: 'fixed', brightness: toBrightness(60), at: at('12:10:00') },
    { kind: 'fixed', colour: kelvin(4000), at: at('12:10:00') },
    { kind: 'normal', at: at('12:10:00') },
  ]);
});

test('the normal light on a lamp that shows off hands both parts back to the schedule', () => {
  // An off lamp has no level and no colour to pin.
  const model = after(house(m => { m.overlays.roomPower[roomA] = 'off'; }),
    person([lampA2], { power: 'on', brightness: undefined, colour: undefined, effect: { kind: 'normal' } }, '12:00:00'));
  const pinned = model.overlays.lamps[0];
  assert.deepEqual(pinned?.kind === 'parts' ? [pinned.brightness, pinned.colour] : undefined,
    [{ kind: 'schedule', at: at('12:00:00') }, { kind: 'schedule', at: at('12:00:00') }]);
});

test("a person's off holds the lamp off and leaves the room's power alone", () => {
  const model = after(house(), personOff([lampA2], '12:00:00'));
  assert.deepEqual(lamp(model, lampA2, at('12:00:00')), OFF);
  assert.deepEqual(lamp(model, lampA1, at('12:00:00')), DAY);
  assert.deepEqual(model.overlays.roomPower, {});
  assert.deepEqual(model.overlays.lamps, [{ kind: 'off', over: onLamp(lampA2), from: { kind: 'person' }, since: at('12:00:00') }]);
});

test("a person's off replaces their earlier light, and a later light replaces the off", () => {
  const off = after(house(), brightness([lampA2], 80, '12:00:00'), personOff([lampA2], '12:10:00'));
  assert.deepEqual(off.overlays.lamps, [{ kind: 'off', over: onLamp(lampA2), from: { kind: 'person' }, since: at('12:10:00') }]);
  const relit = after(off, person([lampA2], { power: 'on', brightness: undefined, colour: kelvin(3000), effect: undefined }, '12:20:00'));
  assert.equal(relit.overlays.lamps.length, 1);
  assert.deepEqual(lamp(relit, lampA2, at('12:20:00')), shows(220, kelvin(3000)));
});

test("a person's off of a whole room is one room overlay, released by the next block", () => {
  // room-a's cosy fade starts at 16:45.
  const model = after(house(), personOff([lampA1, lampA2], '12:00:00', [roomA]));
  assert.deepEqual(model.overlays.lamps.map(overlay => [overlay.kind, overlay.over]), [['off', { kind: 'room', room: roomA }]]);
  assert.deepEqual(lamp(model, lampA1, at('12:00:00')), OFF);
  assert.deepEqual(lamp(model, lampA2, at('20:00:00')), shows(90, ORANGE));
});

test("a dashboard control's off holds the lamp off like a person's", () => {
  const model = after(house(), control({ power: 'on', brightness: { kind: 'fixed', brightness: toBrightness(40) }, colour: undefined, effect: undefined },
    '12:00:00'), control({ power: 'off' }, '12:10:00'));
  assert.deepEqual(lamp(model, lampA1, at('12:10:00')), OFF);
  assert.deepEqual(model.overlays.lamps, [{ kind: 'off', over: onLamp(lampA1), from: { kind: 'dashboard', control: controlX }, since: at('12:10:00') }]);
});

test("a person's plain switch-on ends their off and switches the room on", () => {
  const model = after(house(m => { m.overlays.roomPower[roomA] = 'off'; }), personOff([lampA2], '12:00:00'), person([lampA2], PLAIN_ON, '12:10:00'));
  assert.deepEqual(lamp(model, lampA2, at('12:10:00')), DAY);
  assert.deepEqual(model.overlays.roomPower, { [roomA]: 'on' });
});

test('switching one lamp of a room held off back on leaves the others off', () => {
  const model = after(house(), personOff([lampA1, lampA2], '12:00:00', [roomA]), person([lampA2], PLAIN_ON, '12:10:00'));
  assert.deepEqual(lamp(model, lampA2, at('12:10:00')), DAY);
  assert.deepEqual(lamp(model, lampA1, at('12:10:00')), OFF);
});

test("the dashboard's power on does the same, over a person's off too", () => {
  // The dashboard's ON maps to the plain switch-on.
  const model = after(house(m => { m.overlays.roomPower[roomA] = 'off'; }), personOff([lampA1], '12:00:00'),
    control({ power: 'on', brightness: undefined, colour: undefined, effect: undefined }, '12:10:00'));
  assert.deepEqual(lamp(model, lampA1, at('12:10:00')), DAY);
  assert.deepEqual(model.overlays.roomPower, { [roomA]: 'on' });
});

test('choosing the candle from the dashboard starts it on that lamp', () => {
  const model = after(house(), control({ power: 'on', brightness: undefined, colour: undefined, effect: { kind: 'candle' } }, '12:00:00'));
  assert.deepEqual(lamp(model, lampA1, at('12:00:00')), shows(220, WARM_END, candle));
  assert.deepEqual(lamp(model, lampA2, at('12:00:00')), DAY);
});

test('choosing the normal light ends it', () => {
  const model = after(house(), control({ power: 'on', brightness: undefined, colour: undefined, effect: { kind: 'candle' } }, '12:00:00'),
    control({ power: 'on', brightness: undefined, colour: undefined, effect: { kind: 'normal' } }, '12:10:00'));
  assert.deepEqual(lamp(model, lampA1, at('12:10:00')), DAY);
  assert.equal(model.overlays.lamps.length, 1);
});

test("a control's second change keeps the part its first set", () => {
  const model = after(house(), control({ power: 'on', brightness: { kind: 'fixed', brightness: toBrightness(40) }, colour: undefined, effect: undefined },
    '12:00:00'), control({ power: 'on', brightness: undefined, colour: { kind: 'fixed', colour: kelvin(3000) }, effect: undefined }, '12:10:00'));
  assert.deepEqual(lamp(model, lampA1, at('12:10:00')), shows(40, kelvin(3000)));
});

test("a room control's power switches the room off and on", () => {
  const off = after(house(), requested({ kind: 'room power', room: roomA, power: 'off' }, '12:00:00'));
  assert.deepEqual(lamp(off, lampA2, at('12:00:00')), SWITCHED_OFF);
  const on = after(off, requested({ kind: 'room power', room: roomA, power: 'on' }, '12:10:00'));
  assert.deepEqual(lamp(on, lampA2, at('12:10:00')), DAY);
});

test('the mode overlay toggles', () => {
  // Switching it on again keeps its age.
  const on = after(house(), { kind: 'modeToggled', on: true, at: at('12:00:00') }, { kind: 'modeToggled', on: true, at: at('12:30:00') });
  assert.deepEqual(on.modeOverlay, { active: true, since: at('12:00:00') });
  assert.deepEqual(lamp(on, lampA2, at('12:30:00')), shows(220, MODE_COLOUR));
  const off = after(on, { kind: 'modeToggled', on: false, at: at('12:40:00') });
  assert.deepEqual(off.modeOverlay, { active: false });
  assert.deepEqual(lamp(off, lampA2, at('12:40:00')), DAY);
});

test('an overlay older than the limit is removed on the next clock', () => {
  // 180 minutes from 12:00 is 15:00, the limit included.
  const held = after(house(), brightness([lampA2], 50, '12:00:00'), { kind: 'modeToggled', on: true, at: at('13:00:00') });
  const before = after(held, clock('14:59:59'));
  assert.equal(before.overlays.lamps.length, 1);
  const due = after(held, clock('15:00:00'));
  assert.deepEqual(due.overlays.lamps, []);
  assert.deepEqual(due.modeOverlay, { active: true, since: at('13:00:00') });
  assert.deepEqual(lamp(due, lampA2, at('15:00:00')), shows(220, MODE_COLOUR));
});

test('the at-set-time reset removes every overlay', () => {
  // Every overlay set before the reset time, at the first clock after it; one set after it stays.
  const daily = house(m => { m.config.overlayReset = { atNextBlock: true, atSetTime: toTimeOfDay(13, 0), afterAge: undefined }; });
  const held = after(daily,
    requested({ kind: 'hold block', over: roomA, block: 'cosy' }, '12:00:00'),
    brightness([lampA2], 50, '12:10:00'),
    { kind: 'modeToggled', on: true, at: at('12:20:00') },
    pressed('on', '12:30:00'));
  assert.equal(after(held, clock('12:59:00')).overlays.lamps.length, 1);
  const reset = after(held, clock('13:00:00'));
  assert.deepEqual(reset.overlays, { blocks: {}, remotes: [], lamps: [], roomPower: { [roomA]: 'on' }, switches: {} });
  assert.deepEqual(reset.modeOverlay, { active: false });
  const later = after(reset, brightness([lampA2], 40, '13:05:00'), clock('13:10:00'));
  assert.equal(later.overlays.lamps.length, 1);
});

test('with both rules off nothing is removed', () => {
  const quiet = house(m => { m.config.overlayReset = { atNextBlock: false, atSetTime: undefined, afterAge: undefined }; });
  const held = after(quiet, brightness([lampA2], 50, '12:00:00'), pressed('on', '12:00:00'), { kind: 'modeToggled', on: true, at: at('12:00:00') });
  assert.deepEqual(after(held, clock('12:00:00', 23)), held);
});

test('saving a range rule changes when the switch is on', () => {
  // Day's 86 % is outside 20..60 and inside 80..90.
  const model = house();
  assert.equal(plug(model, at('12:00:00')), 'off');
  const saved = after(model, { kind: 'rangeSaved', switch: plugA, rule: { kind: 'custom', range: toPercentRange(80, 90) }, room: roomA, at: at('12:00:00') });
  assert.equal(plug(saved, at('12:00:00')), 'on');
});

test('saving the range defaults changes a switch on a default rule', () => {
  const bright = house(m => { m.switchRanges[plugA] = { kind: 'bright' }; });
  assert.equal(plug(bright, at('12:00:00')), 'off');
  const saved = after(bright, { kind: 'rangeDefaultsSaved', defaults: { bright: toPercentRange(80, 100), cosy: toPercentRange(30, 60) },
    at: at('12:00:00') });
  assert.equal(plug(saved, at('12:00:00')), 'on');
});

test("saving a lamp profile changes that lamp's block light", () => {
  const model = after(house(), { kind: 'lampProfileSaved', lamp: lampA2, block: 'day', at: at('12:00:00'),
    change: { own: true, power: undefined, brightness: toBrightness(60), colour: kelvin(3000), effect: undefined } });
  assert.deepEqual(lamp(model, lampA2, at('12:00:00')), shows(60, kelvin(3000)));
  assert.deepEqual(lamp(model, lampA2, at('20:00:00')), shows(90, ORANGE));
  assert.deepEqual(lamp(model, lampA1, at('12:00:00')), DAY);
});

test('a profile save with a field missing keeps the saved value', () => {
  const saved = after(house(), { kind: 'lampProfileSaved', lamp: lampA2, block: 'day', at: at('12:00:00'),
    change: { own: true, power: undefined, brightness: toBrightness(60), colour: kelvin(3000), effect: 'Candle' } });
  const dimmer = after(saved, { kind: 'lampProfileSaved', lamp: lampA2, block: 'day', at: at('12:10:00'),
    change: { own: undefined, power: undefined, brightness: toBrightness(40), colour: undefined, effect: undefined } });
  const kept: LitLight = { power: 'on', brightness: toBrightness(40), colour: kelvin(3000), effect: 'Candle' };
  assert.deepEqual(dimmer.lampProfiles[lampA2]!.day, { follows: 'own', own: { power: 'on', light: kept } });
  const off = after(dimmer, { kind: 'lampProfileSaved', lamp: lampA2, block: 'day', at: at('12:20:00'),
    change: { own: undefined, power: 'off', brightness: undefined, colour: undefined, effect: undefined } });
  assert.deepEqual(lamp(off, lampA2, at('12:20:00')), OFF);
  const room = after(off, { kind: 'lampProfileSaved', lamp: lampA2, block: 'day', at: at('12:30:00'),
    change: { own: false, power: undefined, brightness: undefined, colour: undefined, effect: undefined } });
  assert.deepEqual(room.lampProfiles[lampA2]!.day, { follows: 'room', own: { power: 'off', remembered: kept } });
});

test('owning a profile again after it followed its room keeps the light it saved', () => {
  // own -> follow room -> own with only a brightness keeps the colour and the effect.
  const saved = after(house(), { kind: 'lampProfileSaved', lamp: lampA2, block: 'day', at: at('12:00:00'),
    change: { own: true, power: undefined, brightness: toBrightness(60), colour: kelvin(3000), effect: 'Candle' } });
  const room = after(saved, { kind: 'lampProfileSaved', lamp: lampA2, block: 'day', at: at('12:10:00'),
    change: { own: false, power: undefined, brightness: undefined, colour: undefined, effect: undefined } });
  assert.deepEqual(lamp(room, lampA2, at('12:10:00')), DAY);
  const again = after(room, { kind: 'lampProfileSaved', lamp: lampA2, block: 'day', at: at('12:20:00'),
    change: { own: true, power: undefined, brightness: toBrightness(40), colour: undefined, effect: undefined } });
  assert.deepEqual(again.lampProfiles[lampA2]!.day,
    { follows: 'own', own: { power: 'on', light: { power: 'on', brightness: toBrightness(40), colour: kelvin(3000), effect: 'Candle' } } });
});

test('switching an off profile back on takes back the light it saved', () => {
  const saved = after(house(), { kind: 'lampProfileSaved', lamp: lampA2, block: 'day', at: at('12:00:00'),
    change: { own: true, power: 'off', brightness: toBrightness(60), colour: kelvin(3000), effect: undefined } });
  assert.deepEqual(lamp(saved, lampA2, at('12:00:00')), OFF);
  const on = after(saved, { kind: 'lampProfileSaved', lamp: lampA2, block: 'day', at: at('12:10:00'),
    change: { own: undefined, power: 'on', brightness: undefined, colour: undefined, effect: undefined } });
  assert.deepEqual(lamp(on, lampA2, at('12:10:00')), shows(60, kelvin(3000)));
});

test("saving a plug's own on/off profile changes the plug in that block", () => {
  // With no range rule the plug follows its block's setting, on in the day. A save that names no own flag
  // leaves it following its room.
  const noRule = house(m => { delete m.switchRanges[plugA]; });
  assert.equal(plug(noRule, at('12:00:00')), 'on');
  const own = after(noRule, { kind: 'switchProfileSaved', switch: plugA, block: 'day', change: { own: true, power: 'off' }, at: at('12:00:00') });
  assert.equal(plug(own, at('12:00:00')), 'off');
  const unsaid = after(noRule, { kind: 'switchProfileSaved', switch: plugA, block: 'day', change: { own: undefined, power: 'off' }, at: at('12:00:00') });
  assert.equal(plug(unsaid, at('12:00:00')), 'on');
  // The power saved while the plug follows its room is the one owning it again takes.
  const savedOn = after(noRule, { kind: 'switchProfileSaved', switch: plugA, block: 'day', change: { own: false, power: 'on' }, at: at('12:00:00') });
  const owned = after(savedOn, { kind: 'switchProfileSaved', switch: plugA, block: 'day', change: { own: true, power: undefined }, at: at('12:10:00') });
  assert.deepEqual(owned.switchProfiles[plugA]!.day, { follows: 'own', power: 'on' });
});

test('a switch\'s own button holds it over its range rule across the next clock', () => {
  const model = after(house(), pressed('on', '12:00:00'), clock('12:01:00'));
  assert.equal(plug(model, at('12:01:00')), 'on');
  assert.deepEqual(model.overlays.switches, { [plugA]: { power: 'on', since: at('12:00:00') } });
});

test('a range save for that switch does not release it', () => {
  const model = after(house(), pressed('on', '12:00:00'),
    { kind: 'rangeSaved', switch: plugA, rule: { kind: 'cosy' }, room: roomA, at: at('12:10:00') });
  assert.equal(plug(model, at('12:10:00')), 'on');
});

test('the after-age reset releases a switch overlay', () => {
  const model = after(house(), pressed('on', '12:00:00'), clock('15:00:00'));
  assert.deepEqual(model.overlays.switches, {});
  assert.equal(plug(model, at('15:00:00')), 'off');
});

test('clear all releases it', () => {
  const model = after(house(), pressed('on', '12:00:00'), requested({ kind: 'clear all' }, '12:10:00'));
  assert.deepEqual(model.overlays.switches, {});
  assert.equal(plug(model, at('12:10:00')), 'off');
});

test('a reset of its room releases it', () => {
  // A room's reset removes the room's overlays and no other room's.
  const held = after(house(), pressed('on', '12:00:00'), brightness([lampA2], 50, '12:00:00'), brightness([lampB1], 50, '12:00:00'),
    requested({ kind: 'hold block', over: roomA, block: 'cosy' }, '12:00:00'));
  const reset = clearRoom(held, roomA);
  assert.deepEqual(reset.overlays.switches, {});
  assert.deepEqual(reset.overlays.blocks, {});
  assert.deepEqual(reset.overlays.lamps.map(overlay => overlay.over), [onLamp(lampB1)]);
  assert.equal(plug(reset, at('12:10:00')), 'off');
  assert.deepEqual(lamp(reset, lampA2, at('12:10:00')), DAY);
});

test('a second press replaces the first', () => {
  // The range 80..90 says on at noon, so only the second press can hold it off.
  const onAtNoon = house(m => { m.switchRanges[plugA] = { kind: 'custom', range: toPercentRange(80, 90) }; });
  const model = after(onAtNoon, pressed('on', '12:00:00'), pressed('off', '12:05:00'));
  assert.deepEqual(model.overlays.switches, { [plugA]: { power: 'off', since: at('12:05:00') } });
  assert.equal(plug(model, at('12:05:00')), 'off');
});

test('a config change is taken whole', () => {
  const config = structuredClone(house().config);
  config.house.day.light = { power: 'on', brightness: toBrightness(100), colour: kelvin(5000), effect: 'Normal' };
  const model = after(house(), { kind: 'configChanged', config, lampProfiles: house().lampProfiles, switchProfiles: house().switchProfiles, at: at('12:00:00') });
  assert.equal(model.config, config);
  assert.deepEqual(lamp(model, lampA2, at('12:00:00')), shows(100, kelvin(5000)));
});

test('a config change takes the profiles read with it, and keeps the overlays', () => {
  const held = after(house(), { kind: 'overlayRequested', request: { kind: 'room power', room: roomA, power: 'off' }, at: at('12:00:00') });
  const lampProfiles = structuredClone(held.lampProfiles);
  const profile = lampProfiles[lampA1];
  assert.ok(profile !== undefined, 'control: lamp_a1 has profiles');
  const was = profile.cosy;
  profile.cosy = { ...was, follows: was.follows === 'room' ? 'own' : 'room' };
  const switchProfiles = structuredClone(held.switchProfiles);
  const model = after(held, { kind: 'configChanged', config: held.config, lampProfiles, switchProfiles, at: at('12:01:00') });
  assert.deepEqual(model.lampProfiles, lampProfiles);
  assert.deepEqual(model.switchProfiles, switchProfiles);
  assert.deepEqual(model.overlays, held.overlays);
});

test('a first range save for a switch the config does not hold takes it into its room', () => {
  // A plug with no on/off label and no saved rule is no switch of the house until its first range save,
  // which names its room.
  const fresh = toSwitchId('switch.plug_new');
  const model = after(house(), { kind: 'rangeSaved', switch: fresh, rule: { kind: 'custom', range: toPercentRange(80, 90) }, room: roomA,
    at: at('12:00:00') });
  assert.equal(lightingState(model, at('12:00:00')).switches[fresh], 'on');
});

test('an overlay the next-block reset released leaves the model once its fade is over', () => {
  // room-a fades into its cosy from 16:45 to 17:30; inside the fade the lamp still fades out of the overlay.
  const nextBlockOnly = () => house(m => { m.config.overlayReset = { ...m.config.overlayReset, afterAge: undefined }; });
  const held = after(nextBlockOnly(), brightness([lampA2], 50, '12:00:00'), { kind: 'modeToggled', on: true, at: at('12:00:00') });
  const fading = after(held, clock('16:50:00'));
  assert.equal(fading.overlays.lamps.length, 1);
  const done = after(fading, clock('17:31:00'));
  assert.deepEqual(done.overlays.lamps, []);
  assert.deepEqual(done.modeOverlay, { active: false });
  assert.deepEqual(lightingState(done, at('17:31:00')), lightingState(after(nextBlockOnly(), clock('17:31:00')), at('17:31:00')));
});

test('a released overlay stays in the model at the instant its fade starts', () => {
  // At 16:45:00 exactly the fade has not moved yet, but the lamp fades out of the overlay from the next minute.
  const nextBlockOnly = () => house(m => { m.config.overlayReset = { ...m.config.overlayReset, afterAge: undefined }; });
  const held = after(nextBlockOnly(), brightness([lampA2], 50, '12:00:00'), clock('16:45:00'));
  assert.equal(held.overlays.lamps.length, 1);
  assert.deepEqual(lamp(after(held, clock('16:50:00')), lampA2, at('16:50:00')), lamp(after(nextBlockOnly(), brightness([lampA2], 50,
    '12:00:00'), clock('16:50:00')), lampA2, at('16:50:00')));
});

test('with the next-block rule off a released overlay stays in the model', () => {
  const off = house(m => { m.config.overlayReset = { ...m.config.overlayReset, atNextBlock: false, afterAge: undefined }; });
  const model = after(off, brightness([lampA2], 50, '12:00:00'), clock('17:31:00'));
  assert.equal(model.overlays.lamps.length, 1);
});
