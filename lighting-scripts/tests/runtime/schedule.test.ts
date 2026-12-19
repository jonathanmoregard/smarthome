import assert from 'node:assert/strict';
import test from 'node:test';
import type { BlockSchedule, Config, Room, RoomBlock } from '../../src/domain/config.ts';
import type { EffectName } from '../../src/domain/effect.ts';
import { blockLight, blockPosition, FADE_STEP, sceneBetween, scheduleChanges, scheduledStage, wakeStage } from '../../src/domain/schedule.ts';
import type { RoomId } from '../../src/domain/types/ids.ts';
import type { Colour, SceneLight } from '../../src/domain/types/light.ts';
import type { Instant } from '../../src/domain/types/time.ts';
import {
  toBrightness, toColourChannel, toInstant, toKelvin, toMinutes, toPlantHours, toProgress, toRoomId, toTimeOfDay, toTimezone,
} from '../../src/adapter/codecs/ids.ts';
import type { Block } from '../../src/domain/types/schedule.ts';

/**
 * The schedule on the new types: where a room is in its blocks, the wake
 * light, and the light part way through a fade. Moved from
 * `src/legacy/domain/schedule.ts` (`scheduleDetails`, `initialStage`,
 * `wakeStage`, `interpolate`, `scopeFor`); the flow cases of
 * `off-on-fade.test.ts` and `off-lamp-schedule.test.ts` are carried here.
 *
 * An invented house, in UTC unless a test says otherwise: day 07:00 on
 * weekdays and 09:00 at the weekend, cosy 18:00 and 19:00 at the weekend,
 * night 23:00; every fade 20 minutes. 2026-11-23 is a Monday.
 */

const t = (iso: string): Instant => toInstant(Date.parse(iso) / 1000);
const kelvin = (value: number): Colour => ({ kind: 'kelvin', kelvin: toKelvin(value) });
const lit = (brightness: number, colour: Colour | undefined, effect: EffectName = 'Normal'): SceneLight =>
  ({ power: 'on', brightness: toBrightness(brightness), colour, effect });
const OFF: SceneLight = { power: 'off' };

const DAY = lit(240, kelvin(4500)), COSY = lit(90, kelvin(2500));

function houseBlock(weekday: [number, number] | undefined, weekend: [number, number] | undefined, light: SceneLight): BlockSchedule {
  return {
    weekdayStart: weekday === undefined ? undefined : toTimeOfDay(...weekday),
    weekendStart: weekend === undefined ? undefined : toTimeOfDay(...weekend),
    fade: toMinutes(20), light, switchesOn: undefined,
  };
}

const followsHouse: RoomBlock = { timing: { follows: 'house' }, light: { follows: 'house' }, switchesOn: { follows: 'house' } };
const plainRoom: Room = { blocks: { day: followsHouse, cosy: followsHouse, night: followsHouse }, wakeLight: undefined, bedtimeAlarm: undefined, private: false };
const roomA = toRoomId('room-a'), roomB = toRoomId('room-b');

function config(change: (house: Record<Block, BlockSchedule>) => void = () => {}, rooms: Record<RoomId, Room> = {}, zone = 'UTC',
  bedtimeAlarm: Instant | undefined = undefined): Config {
  const house: Record<Block, BlockSchedule> = {
    day: houseBlock([7, 0], [9, 0], DAY),
    cosy: houseBlock([18, 0], [19, 0], COSY),
    night: houseBlock([23, 0], [23, 0], OFF),
  };
  change(house);
  // The bedtime alarm is room A's, as the phone's is the bedroom's: room A is added, following the house, where absent.
  if (bedtimeAlarm !== undefined) rooms = { ...rooms, [roomA]: { ...(rooms[roomA] ?? plainRoom), bedtimeAlarm } };
  return {
    timezone: toTimezone(zone), house, rooms, lamps: {}, switches: {}, remotes: {}, controls: {},
    overlayReset: { atNextBlock: false, atSetTime: undefined, afterAge: undefined },
    warmEnd: { red: toColourChannel(255), green: toColourChannel(126), blue: toColourChannel(0) },
    plantHours: toPlantHours(12),
    plantStart: undefined,
  };
}

/** What a lamp following the schedule shows: the wake light where it applies, else the block or the fade between two. */
function scheduledLight(house: Config, room: RoomId | undefined, now: Instant): SceneLight | undefined {
  const position = blockPosition(house, room, now);
  const placed = room === undefined ? undefined : house.rooms[room];
  const wake = placed === undefined ? undefined : wakeStage(placed, position, now, house.timezone);
  const stage = wake === undefined ? scheduledStage(position) : wake;
  if (stage.from.kind !== 'block' || stage.into.kind !== 'block') throw new Error('the schedule alone never fades out of a held light');
  const from = blockLight(house, room, stage.from.block), into = blockLight(house, room, stage.into.block);
  if (from === undefined || into === undefined) return undefined;
  return stage.moving ? sceneBetween(from, into, stage.progress) : into;
}

test('a block starts at its weekday time on a weekday and its weekend time at the weekend', () => {
  // Break: the weekend start is read on weekdays, or the wrong days count as the weekend.
  const house = config();
  assert.deepEqual(pick(blockPosition(house, undefined, t('2026-11-23T08:00:00Z'))), { current: 'day', since: t('2026-11-23T07:00:00Z') });
  // Saturday morning: day waits for 09:00; night has held since Friday's 23:00.
  const saturday = blockPosition(house, undefined, t('2026-11-21T08:00:00Z'));
  assert.deepEqual(pick(saturday), { current: 'night', since: t('2026-11-20T23:00:00Z') });
  assert.equal(saturday.nextStart, t('2026-11-21T09:00:00Z'));
  // Cosy and night take the weekend time on the evenings before a weekend day: Friday and Saturday, not Sunday.
  assert.deepEqual(pick(blockPosition(house, undefined, t('2026-11-20T18:30:00Z'))), { current: 'day', since: t('2026-11-20T07:00:00Z') });
  assert.deepEqual(pick(blockPosition(house, undefined, t('2026-11-22T18:30:00Z'))), { current: 'cosy', since: t('2026-11-22T18:00:00Z') });
});

test('the fade begins its minutes before the start', () => {
  // Break: the fade is measured from the start instead of before it, or uses the current block's fade.
  const house = config(blocks => { blocks.day.fade = toMinutes(20); });
  const inFade = blockPosition(house, undefined, t('2026-11-23T06:50:00Z'));
  assert.equal(inFade.current, 'night');
  // 06:50 is half way; its step runs to 06:55 and aims at three quarters.
  assert.deepEqual(inFade.fade, { into: 'day', progress: toProgress(0.75), until: t('2026-11-23T06:55:00Z') });
  assert.equal(inFade.lastFadeStart, t('2026-11-23T06:40:00Z'));
  const before = blockPosition(house, undefined, t('2026-11-23T06:39:00Z'));
  assert.equal(before.fade, undefined);
  assert.equal(before.nextFadeStart, t('2026-11-23T06:40:00Z'));
  assert.equal(before.nextStart, t('2026-11-23T07:00:00Z'));
});

test('a block with no start never starts', () => {
  // Break: an absent start is read as midnight, or as the other day kind's time.
  const house = config(blocks => { blocks.night.weekendStart = undefined; });
  // Friday night is a weekend evening, so night has no start: cosy holds until Saturday's day.
  const friday = blockPosition(house, undefined, t('2026-11-20T23:30:00Z'));
  assert.deepEqual(pick(friday), { current: 'cosy', since: t('2026-11-20T19:00:00Z') });
  assert.equal(friday.nextStart, t('2026-11-21T09:00:00Z'));
  // Sunday evening is a weekday evening: night starts.
  assert.equal(blockPosition(house, undefined, t('2026-11-22T23:30:00Z')).current, 'night');
});

test('a night that starts after midnight belongs to the evening before', () => {
  // Break: a start before noon is put on the evening's own date, or its weekend is read from the morning's day.
  const house = config(blocks => { blocks.night.weekdayStart = toTimeOfDay(0, 30); blocks.night.weekendStart = toTimeOfDay(1, 30); });
  // Friday 01:00 is Thursday evening's, a weekday evening: night started at 00:30.
  assert.deepEqual(pick(blockPosition(house, undefined, t('2026-11-20T01:00:00Z'))), { current: 'night', since: t('2026-11-20T00:30:00Z') });
  // Sunday 01:00 is Saturday evening's, a weekend evening: its 01:30 has not come.
  assert.deepEqual(pick(blockPosition(house, undefined, t('2026-11-22T01:00:00Z'))), { current: 'cosy', since: t('2026-11-21T19:00:00Z') });
});

test('with no start in reach the default block holds, since no start', () => {
  // Break: an invented start (the epoch) for a block that never started.
  const house = config(blocks => { for (const block of ['day', 'cosy', 'night'] as const) { blocks[block].weekdayStart = undefined; blocks[block].weekendStart = undefined; } });
  const position = blockPosition(house, undefined, t('2026-11-23T12:00:00Z'));
  assert.deepEqual(position, {
    current: 'night', currentSince: undefined, fade: undefined, lastFadeStart: undefined, nextFadeStart: undefined, nextStart: undefined,
    justStarted: false, stepEnd: t('2026-11-23T12:05:00Z'),
  });
});

test('a block has just started for 90 seconds after its start', () => {
  // Break: the 90 s window moves.
  const house = config();
  assert.equal(blockPosition(house, undefined, t('2026-11-23T07:01:29Z')).justStarted, true);
  assert.equal(blockPosition(house, undefined, t('2026-11-23T07:01:30Z')).justStarted, false);
});

test('a room without its own timing follows the house', () => {
  // Break: a room's position is read from the room even where its timing follows the house.
  const ownCosy: Room = { ...plainRoom, blocks: { ...plainRoom.blocks, cosy: {
    ...followsHouse, timing: { follows: 'own', own: { weekdayStart: toTimeOfDay(17, 30), weekendStart: toTimeOfDay(17, 30), fade: toMinutes(10) } },
  } } };
  const roomB = toRoomId('room-b');
  const house = config(() => {}, { [roomA]: plainRoom, [roomB]: ownCosy });
  // It keeps the house's blocks and fades, at its own step offset.
  const timing = ({ fade, stepEnd: _, ...rest }: ReturnType<typeof blockPosition>) => ({ ...rest, fading: fade?.into });
  for (const iso of ['2026-11-23T06:50:00Z', '2026-11-23T17:45:00Z', '2026-11-21T08:00:00Z']) {
    assert.deepEqual(timing(blockPosition(house, roomA, t(iso))), timing(blockPosition(house, undefined, t(iso))), iso);
  }
  // A room with its own cosy timing is in cosy while the house is still fading towards it.
  assert.deepEqual(pick(blockPosition(house, roomB, t('2026-11-23T17:45:00Z'))), { current: 'cosy', since: t('2026-11-23T17:30:00Z') });
  const housePosition = blockPosition(house, undefined, t('2026-11-23T17:45:00Z'));
  assert.equal(housePosition.current, 'day');
  assert.equal(housePosition.fade?.into, 'cosy');
});

test('a lamp in no room follows the house', () => {
  // Break: a lamp with no room (or a room the config does not hold) gets no schedule, or a room's.
  const ownLight: Room = { ...plainRoom, blocks: { ...plainRoom.blocks, cosy: { ...followsHouse, light: { follows: 'own', own: lit(50, kelvin(2000), 'Candle') } } } };
  const house = config(() => {}, { [roomA]: ownLight });
  const now = t('2026-11-23T20:00:00Z');
  assert.deepEqual(blockPosition(house, toRoomId('room-x'), now), blockPosition(house, undefined, now));
  assert.deepEqual(blockLight(house, undefined, 'cosy'), COSY);
  assert.deepEqual(blockLight(house, toRoomId('room-x'), 'cosy'), COSY);
  assert.deepEqual(blockLight(house, roomA, 'cosy'), lit(50, kelvin(2000), 'Candle'));
  assert.deepEqual(blockLight(house, roomA, 'day'), DAY);
});

test('a lamp shows its block light, and an off or colourless block light as it is', () => {
  // Carried from off-lamp-schedule.test.ts: nothing is invented, no white, no 255.
  const house = config(blocks => { blocks.cosy.light = lit(90, undefined); });
  assert.deepEqual(scheduledLight(house, undefined, t('2026-11-23T20:00:00Z')), lit(90, undefined));
  assert.deepEqual(scheduledLight(house, undefined, t('2026-11-24T01:00:00Z')), OFF);
  assert.equal(scheduledLight(config(blocks => { blocks.day.light = undefined; }), undefined, t('2026-11-23T12:00:00Z')), undefined);
});

test('the wake light fades night into day from the wake time', () => {
  // Break: the wake fade starts late, runs at the wrong speed, or fades the wrong way.
  const waking: Room = { ...plainRoom, wakeLight: { at: t('2026-11-23T06:00:00Z'), fade: toMinutes(30) } };
  const house = config(() => {}, { [roomA]: waking });
  const stage = (iso: string) => wakeStage(waking, blockPosition(house, roomA, t(iso)), t(iso), house.timezone);
  const fade = (progress: number, until: string) =>
    ({ from: { kind: 'block', block: 'night' }, into: { kind: 'block', block: 'day' }, progress, moving: true, until: t(until) });
  assert.equal(stage('2026-11-23T05:59:00Z'), undefined);
  // Room A steps at 05:57:30, 06:02:30, ...: each step aims at where the fade is at its end.
  assert.deepEqual(stage('2026-11-23T06:00:00Z'), fade(150 / 1800, '2026-11-23T06:02:30Z'));
  assert.deepEqual(stage('2026-11-23T06:15:00Z'), fade(1050 / 1800, '2026-11-23T06:17:30Z'));
  // A fade moves in steps (live 2026-12-02): inside a step it shows that step's light, so a look inside the step
  // sends the lamps nothing new. Break: progress read at the instant of each look.
  assert.deepEqual(stage('2026-11-23T06:00:59Z'), fade(150 / 1800, '2026-11-23T06:02:30Z'));
  assert.deepEqual(stage('2026-11-23T06:15:30Z'), fade(1050 / 1800, '2026-11-23T06:17:30Z'));
  // Carried from off-on-fade.test.ts: from an off night the lamp comes on low in the day colour and ramps like a sunrise.
  assert.deepEqual(scheduledLight(house, roomA, t('2026-11-23T06:00:00Z')), sceneBetween(OFF, DAY, toProgress(150 / 1800)));
  assert.deepEqual(scheduledLight(house, roomA, t('2026-11-23T06:15:00Z')), sceneBetween(OFF, DAY, toProgress(1050 / 1800)));
});

test('after the wake fade the room holds day until the day block', () => {
  // Break: the completed wake drops back to night, or still holds once the day block runs.
  const waking: Room = { ...plainRoom, wakeLight: { at: t('2026-11-23T06:00:00Z'), fade: toMinutes(30) } };
  const house = config(() => {}, { [roomA]: waking });
  const stage = (iso: string) => wakeStage(waking, blockPosition(house, roomA, t(iso)), t(iso), house.timezone);
  const held = { from: { kind: 'block', block: 'day' }, into: { kind: 'block', block: 'day' }, progress: 0, moving: false, until: undefined };
  assert.deepEqual(stage('2026-11-23T06:35:00Z'), held);
  // Still held while the house fades into day (06:40 to 07:00).
  assert.deepEqual(stage('2026-11-23T06:50:00Z'), held);
  assert.equal(stage('2026-11-23T07:05:00Z'), undefined);
  assert.deepEqual(scheduledLight(house, roomA, t('2026-11-23T06:35:00Z')), DAY);
});

test('a wake time outside the night block does nothing', () => {
  // Break: a wake set during the day, or before the night started, lights the room.
  const wakingAt = (iso: string): Room => ({ ...plainRoom, wakeLight: { at: t(iso), fade: toMinutes(30) } });
  const stage = (room: Room, iso: string) => {
    const house = config(() => {}, { [roomA]: room });
    return wakeStage(room, blockPosition(house, roomA, t(iso)), t(iso), house.timezone);
  };
  assert.equal(stage(wakingAt('2026-11-23T12:00:00Z'), '2026-11-23T12:10:00Z'), undefined);
  // Yesterday's wake: tonight's night started after it.
  assert.equal(stage(wakingAt('2026-11-22T06:00:00Z'), '2026-11-23T01:00:00Z'), undefined);
  // A wake at 03:00 fades, but once done holds nothing: the hold is for wakes from 04:00 to 10:59.
  assert.equal(stage(wakingAt('2026-11-23T03:00:00Z'), '2026-11-23T03:10:00Z')?.moving, true);
  assert.equal(stage(wakingAt('2026-11-23T03:00:00Z'), '2026-11-23T03:40:00Z'), undefined);
});

test('a fade from an off block ramps up in the lit end\'s colour', () => {
  // Carried from off-on-fade.test.ts (2026-11-20, gradual in both directions). Level at p: max(1, round(1 + 239 p)).
  assert.deepEqual(sceneBetween(OFF, DAY, toProgress(0.05)), lit(13, kelvin(4500)));
  assert.deepEqual(sceneBetween(OFF, DAY, toProgress(0.5)), lit(120, kelvin(4500)));
  assert.deepEqual(sceneBetween(OFF, DAY, toProgress(0.95)), lit(228, kelvin(4500)));
  // The same through the schedule: night (off) fades into day from 06:40, its first step aimed at 06:45, a quarter in.
  assert.deepEqual(scheduledLight(config(), undefined, t('2026-11-23T06:41:00Z')), sceneBetween(OFF, DAY, toProgress(0.25)));
  assert.deepEqual(scheduledLight(config(), undefined, t('2026-11-23T07:30:00Z')), DAY);
});

test('a fade into an off block dims towards 1 and stays lit until the block starts', () => {
  // Carried from off-on-fade.test.ts.
  assert.deepEqual(sceneBetween(COSY, OFF, toProgress(0.5)), lit(45, kelvin(2500)));
  assert.deepEqual(sceneBetween(COSY, OFF, toProgress(1 - 1 / 1200)), lit(1, kelvin(2500)));
  // 22:50's step aims at 22:55, three quarters of the way into night.
  assert.deepEqual(scheduledLight(config(), undefined, t('2026-11-23T22:50:00Z')), sceneBetween(COSY, OFF, toProgress(0.75)));
  assert.deepEqual(sceneBetween(OFF, OFF, toProgress(0.5)), OFF);
});

test('a fade between two lit blocks mixes level and colour; a missing colour takes the one there is', () => {
  // Break: the mix runs the wrong way, or a colourless end invents one.
  assert.deepEqual(sceneBetween(DAY, COSY, toProgress(0.5)), lit(165, kelvin(3500)));
  assert.deepEqual(sceneBetween(lit(90, undefined), lit(240, undefined), toProgress(0.5)), lit(165, undefined));
  assert.deepEqual(sceneBetween(lit(90, undefined), DAY, toProgress(0.5)), lit(165, kelvin(4500)));
  assert.deepEqual(sceneBetween(DAY, lit(90, undefined), toProgress(0.5)), lit(165, kelvin(4500)));
});

test('a fade keeps the effect of the block it leaves', () => {
  // Amendment 4: the lamp keeps the current block's effect through the fade and switches at the block start.
  assert.deepEqual(sceneBetween(lit(90, kelvin(2200), 'Candle'), DAY, toProgress(0.9)), lit(225, kelvin(4270), 'Candle'));
  // Out of an off block there is no effect to keep: the lit end's.
  assert.deepEqual(sceneBetween(OFF, lit(90, kelvin(2200), 'Candle'), toProgress(0.5)), lit(46, kelvin(2200), 'Candle'));
});

test('spring and autumn clock changes keep block starts at local time', () => {
  // Break: starts computed with a fixed offset drift by an hour across the change.
  const house = config(() => {}, {}, 'Europe/Stockholm');
  const since = (iso: string) => blockPosition(house, undefined, t(iso)).currentSince;
  // Spring: 2026-03-29, 02:00 CET becomes 03:00 CEST.
  assert.equal(since('2026-03-28T10:00:00+01:00'), t('2026-03-28T09:00:00+01:00'));
  assert.equal(since('2026-03-29T10:00:00+02:00'), t('2026-03-29T09:00:00+02:00'));
  assert.equal(blockPosition(house, undefined, t('2026-03-28T23:30:00+01:00')).nextStart, t('2026-03-29T09:00:00+02:00'));
  // Autumn: 2026-10-25, 03:00 CEST becomes 02:00 CET.
  assert.equal(since('2026-10-24T10:00:00+02:00'), t('2026-10-24T09:00:00+02:00'));
  assert.equal(since('2026-10-25T10:00:00+01:00'), t('2026-10-25T09:00:00+01:00'));
  assert.equal(blockPosition(house, undefined, t('2026-10-24T23:30:00+02:00')).nextStart, t('2026-10-25T09:00:00+01:00'));
});

function pick(position: ReturnType<typeof blockPosition>): { current: Block; since: Instant | undefined } {
  return { current: position.current, since: position.currentSince };
}


test("the bedtime alarm moves that evening's night to ten minutes after it", () => {
  // Owner, 2026-12-04: the phone alarm goes off ten minutes before bedtime, and full night is bedtime exactly. Break:
  // the alarm is ignored, night lands at the alarm itself, or the fade does not move with it.
  const house = config(() => {}, {}, 'UTC', t('2026-11-23T22:20:00Z'));
  assert.deepEqual(pick(blockPosition(house, roomA, t('2026-11-23T22:30:00Z'))), { current: 'night', since: t('2026-11-23T22:30:00Z') });
  const fading = blockPosition(house, roomA, t('2026-11-23T22:20:00Z'));
  // Room A steps at 22:17:30 and 22:22:30: 22:20's step aims at 22:22:30, and the last step ends at bedtime.
  assert.deepEqual(fading.fade, { into: 'night', progress: 1 - 450 / 1200, until: t('2026-11-23T22:22:30Z') }, 'the 20 minute fade toward bedtime');
  assert.deepEqual(blockPosition(house, roomA, t('2026-11-23T22:28:00Z')).fade, { into: 'night', progress: 1, until: t('2026-11-23T22:30:00Z') },
    'the 20 minute fade ends at bedtime');
  assert.equal(blockPosition(house, roomA, t('2026-11-23T22:09:00Z')).fade, undefined, 'cosy holds until the fade starts');
});

test('a bedtime alarm after midnight, up to 02:00, is the evening before', () => {
  const house = config(() => {}, {}, 'UTC', t('2026-11-24T01:50:00Z'));
  assert.deepEqual(pick(blockPosition(house, roomA, t('2026-11-24T02:05:00Z'))), { current: 'night', since: t('2026-11-24T02:00:00Z') });
  assert.equal(blockPosition(house, roomA, t('2026-11-23T23:30:00Z')).current, 'cosy', "the schedule's 23:00 gives way to the alarm");
});

test('an alarm outside 21:00 to 02:00, or on another evening, leaves the night at its schedule time', () => {
  // Break: a morning alarm, an early-evening one, or yesterday's moves tonight's night.
  for (const alarm of ['2026-11-23T20:59:00Z', '2026-11-24T02:01:00Z', '2026-11-24T06:30:00Z', '2026-11-22T22:00:00Z']) {
    const house = config(() => {}, {}, 'UTC', t(alarm));
    assert.deepEqual(pick(blockPosition(house, roomA, t('2026-11-23T23:30:00Z'))), { current: 'night', since: t('2026-11-23T23:00:00Z') }, alarm);
  }
  for (const alarm of ['2026-11-23T21:00:00Z', '2026-11-24T02:00:00Z']) {
    const house = config(() => {}, {}, 'UTC', t(alarm));
    assert.equal(blockPosition(house, roomA, toInstant(t(alarm) + 600)).currentSince, toInstant(t(alarm) + 600), `edge ${alarm}`);
  }
});

test('the bedtime alarm moves only its own room: the house and every other room keep their schedule night', () => {
  // Owner, 2026-12-14: the bedtime alarm is like the wake light, for the bedroom alone. Break: the alarm moves the
  // house's night, or another room's, as it did when it was one house-wide helper.
  const rooms = { [roomB]: plainRoom };
  const house = config(() => {}, rooms, 'UTC', t('2026-11-23T22:20:00Z'));
  assert.deepEqual(pick(blockPosition(house, roomA, t('2026-11-23T22:30:00Z'))), { current: 'night', since: t('2026-11-23T22:30:00Z') });
  for (const room of [undefined, roomB, toRoomId('room-not-held')]) {
    assert.deepEqual(pick(blockPosition(house, room, t('2026-11-23T22:30:00Z'))), { current: 'cosy', since: t('2026-11-23T18:00:00Z') }, String(room));
    assert.equal(blockPosition(house, room, t('2026-11-23T22:30:00Z')).fade, undefined, `${String(room)} not yet fading at 22:30`);
    assert.deepEqual(pick(blockPosition(house, room, t('2026-11-23T23:05:00Z'))), { current: 'night', since: t('2026-11-23T23:00:00Z') }, String(room));
  }
});

test('the bedtime alarm moves its room\'s own night timing too, with its own fade', () => {
  const own: RoomBlock = { ...followsHouse, timing: { follows: 'own', own: { weekdayStart: toTimeOfDay(23, 45), weekendStart: toTimeOfDay(23, 45), fade: toMinutes(10) } } };
  const rooms = { [roomA]: { ...plainRoom, blocks: { ...plainRoom.blocks, night: own } } };
  const house = config(() => {}, rooms, 'UTC', t('2026-11-23T22:20:00Z'));
  assert.deepEqual(pick(blockPosition(house, roomA, t('2026-11-23T22:30:00Z'))), { current: 'night', since: t('2026-11-23T22:30:00Z') });
  assert.deepEqual(blockPosition(house, roomA, t('2026-11-23T22:25:00Z')).fade, { into: 'night', progress: 0.75, until: t('2026-11-23T22:27:30Z') },
    "the room's 10 minute fade, its step aimed at 22:27:30");
  assert.equal(blockPosition(house, roomA, t('2026-11-23T22:19:00Z')).fade, undefined);
});

test('the bedtime window is read in the local zone', () => {
  // Break: the window is taken in UTC. Stockholm is UTC+1 in November.
  const at = (alarm: string) => config(() => {}, {}, 'Europe/Stockholm', t(alarm));
  // 20:30 UTC is 21:30 local: inside, though outside in UTC.
  assert.equal(blockPosition(at('2026-11-23T20:30:00Z'), roomA, t('2026-11-23T21:00:00Z')).currentSince, t('2026-11-23T20:40:00Z'));
  // 01:30 UTC is 02:30 local: outside, though inside in UTC. The schedule's 23:00 local holds.
  assert.equal(blockPosition(at('2026-11-24T01:30:00Z'), roomA, t('2026-11-24T01:45:00Z')).currentSince, t('2026-11-23T22:00:00Z'));
});

test('the bedtime alarm leaves a night already under way at 20:00, and one that would come before cosy', () => {
  // Review r1. Break: a room's night begun before the alarm is read is undone, and cosy comes back until day; or a
  // bedtime before a late cosy start puts cosy after the night, holding until day.
  const early: RoomBlock = { ...followsHouse, timing: { follows: 'own', own: { weekdayStart: toTimeOfDay(20, 0), weekendStart: toTimeOfDay(20, 0), fade: toMinutes(20) } } };
  const rooms = { [roomA]: { ...plainRoom, blocks: { ...plainRoom.blocks, night: early } } };
  const house = config(() => {}, rooms, 'UTC', t('2026-11-23T23:00:00Z'));
  assert.deepEqual(pick(blockPosition(house, roomA, t('2026-11-23T20:05:00Z'))), { current: 'night', since: t('2026-11-23T20:00:00Z') });
  assert.equal(blockPosition(house, undefined, t('2026-11-23T23:10:00Z')).currentSince, t('2026-11-23T23:00:00Z'), 'the house keeps its schedule');
  const lateCosy = config(blocks => { blocks.cosy.weekdayStart = toTimeOfDay(22, 0); }, {}, 'UTC', t('2026-11-23T21:00:00Z'));
  assert.deepEqual(pick(blockPosition(lateCosy, roomA, t('2026-11-23T23:30:00Z'))), { current: 'night', since: t('2026-11-23T23:00:00Z') });
});

test('the 20:00 read is local time: a room night fading from 20:10 local is still moved', () => {
  // Review r2. Break: the read is taken at 20:00 UTC, 21:00 in Stockholm, so a night fading from 20:10 local counts as
  // under way and keeps its schedule time.
  const own: RoomBlock = { ...followsHouse, timing: { follows: 'own', own: { weekdayStart: toTimeOfDay(20, 30), weekendStart: toTimeOfDay(20, 30), fade: toMinutes(20) } } };
  const rooms = { [roomA]: { ...plainRoom, blocks: { ...plainRoom.blocks, night: own } } };
  const house = config(() => {}, rooms, 'Europe/Stockholm', t('2026-11-23T23:00:00Z'));
  assert.deepEqual(pick(blockPosition(house, roomA, t('2026-11-23T19:45:00Z'))), { current: 'cosy', since: t('2026-11-23T17:00:00Z') });
  assert.equal(blockPosition(house, roomA, t('2026-11-23T23:15:00Z')).currentSince, t('2026-11-23T23:10:00Z'));
});

test('the bedtime alarm starts a night whose time is absent that day', () => {
  // The alarm is the owner's bedtime whatever the schedule holds.
  const house = config(blocks => { blocks.night.weekdayStart = undefined; }, {}, 'UTC', t('2026-11-23T22:20:00Z'));
  assert.deepEqual(pick(blockPosition(house, roomA, t('2026-11-23T22:40:00Z'))), { current: 'night', since: t('2026-11-23T22:30:00Z') });
});

test('the bedtime window takes both 02:00s on the night the clocks go back, and neither 02:30', () => {
  // CodeRabbit r1. Break: the window ends at the first local 02:00, so an alarm at the second (one hour later) is
  // dropped; or it ends at the second, so an alarm at the first 02:30 counts. Stockholm falls back 03:00 CEST to
  // 02:00 CET on 2026-10-25: the first 02:00 is 00:00 UTC, the second 01:00 UTC. Saturday evening: weekend night 23:00.
  const at = (alarm: string) => blockPosition(config(() => {}, {}, 'Europe/Stockholm', t(alarm)), roomA, t('2026-10-25T01:30:00Z')).currentSince;
  assert.equal(at('2026-10-25T00:00:00Z'), t('2026-10-25T00:10:00Z'), 'the first 02:00');
  assert.equal(at('2026-10-25T01:00:00Z'), t('2026-10-25T01:10:00Z'), 'the second 02:00');
  assert.equal(at('2026-10-25T00:30:00Z'), t('2026-10-24T21:00:00Z'), "the first 02:30: the schedule's 23:00 CEST");
});

test('a block with no start that day reads nothing of its fade', () => {
  // CodeRabbit r3. Break: the fade is converted before the start is looked at, so a fade too long to convert throws
  // even for a block that does not start that day, which the merge base skipped.
  const house = config(blocks => { blocks.night.weekdayStart = undefined; blocks.night.weekendStart = undefined; blocks.night.fade = toMinutes(1e308); });
  assert.equal(blockPosition(house, undefined, t('2026-11-23T23:30:00Z')).current, 'cosy');
});

// Fade steps (owner, 2026-12-19): each group send is a Zigbee broadcast, and the coordinator refuses broadcasts past a
// few in its window (status=BUSY), so a fade moves in five-minute steps the bulbs run themselves, each room at its own
// offset so no two rooms step together, and each step aims at where the fade is at the step's end.

test('a fade moves in five-minute steps, each aimed at its end', () => {
  // Break: steps of another length, a step read at its start (the bulbs lag a step), or progress read at the look.
  const house = config();
  // The house steps on the five-minute grid: 06:40 to 06:45 is the first step of the 06:40 to 07:00 fade into day.
  assert.equal(FADE_STEP, 300);
  assert.deepEqual(blockPosition(house, undefined, t('2026-11-23T06:40:01Z')).fade, { into: 'day', progress: 0.25, until: t('2026-11-23T06:45:00Z') });
  assert.deepEqual(blockPosition(house, undefined, t('2026-11-23T06:44:59Z')).fade, { into: 'day', progress: 0.25, until: t('2026-11-23T06:45:00Z') });
  assert.deepEqual(blockPosition(house, undefined, t('2026-11-23T06:45:00Z')).fade, { into: 'day', progress: 0.5, until: t('2026-11-23T06:50:00Z') });
});

test('each room steps at its own offset', () => {
  // Break: every room steps together, so a step is one burst of broadcasts across the house.
  const house = config(() => {}, { [roomA]: plainRoom, [roomB]: plainRoom });
  // The house, room A and room B step a third of a step apart: on the grid, 100 s after it and 200 s after it.
  const at = (room: RoomId | undefined) => blockPosition(house, room, t('2026-11-23T06:41:00Z')).fade;
  assert.deepEqual(at(undefined), { into: 'day', progress: 0.25, until: t('2026-11-23T06:45:00Z') });
  assert.deepEqual(at(roomA), { into: 'day', progress: 1 - 1100 / 1200, until: t('2026-11-23T06:41:40Z') });
  assert.deepEqual(at(roomB), { into: 'day', progress: 1 - 1000 / 1200, until: t('2026-11-23T06:43:20Z') });
  // The room's look for its next step comes at its own step's end.
  assert.ok(scheduleChanges(house, t('2026-11-23T06:41:00Z')).includes(t('2026-11-23T06:41:40Z')));
  assert.ok(scheduleChanges(house, t('2026-11-23T06:41:00Z')).includes(t('2026-11-23T06:43:20Z')));
});

test("a fade's last step ends at the block's start", () => {
  // Break: the last step overshoots the start, or stops short of the next block's light.
  const house = config(() => {}, { [roomA]: plainRoom });
  // Room A's step from 06:57:30 would end at 07:02:30, past day's start: it ends at 07:00 instead, at the day light.
  assert.deepEqual(blockPosition(house, roomA, t('2026-11-23T06:58:00Z')).fade, { into: 'day', progress: 1, until: t('2026-11-23T07:00:00Z') });
});

test('the wake fade moves in its room\'s steps, aimed at their ends', () => {
  // Break: the wake fade keeps one-minute steps, or its last step runs past the wake fade's end.
  const waking: Room = { ...plainRoom, wakeLight: { at: t('2026-11-23T06:00:00Z'), fade: toMinutes(30) } };
  const house = config(() => {}, { [roomA]: waking });
  const stage = (iso: string) => wakeStage(waking, blockPosition(house, roomA, t(iso)), t(iso), house.timezone);
  const fade = (progress: number, until: string) =>
    ({ from: { kind: 'block', block: 'night' }, into: { kind: 'block', block: 'day' }, progress, moving: true, until: t(until) });
  // Room A steps 150 s after the grid (the house and room A, half a step apart): 05:57:30, 06:02:30, ...
  assert.deepEqual(stage('2026-11-23T06:00:00Z'), fade(150 / 1800, '2026-11-23T06:02:30Z'));
  assert.deepEqual(stage('2026-11-23T06:02:29Z'), fade(150 / 1800, '2026-11-23T06:02:30Z'));
  assert.deepEqual(stage('2026-11-23T06:02:30Z'), fade(450 / 1800, '2026-11-23T06:07:30Z'));
  assert.deepEqual(stage('2026-11-23T06:28:00Z'), fade(1, '2026-11-23T06:30:00Z'));
  assert.ok(scheduleChanges(house, t('2026-11-23T06:00:00Z')).includes(t('2026-11-23T06:02:30Z')));
});

test('a fade starts for every room at its own start; only its steps are staggered', () => {
  // Review r2: staggering a fade's start too released held lamps at the fade's start while the room did not yet fade,
  // and squeezed short fades. Rooms on one timing enter a fade together, once per fade; their steps after the first
  // fall apart. Break: a room's fade waits for its first step.
  const house = config(() => {}, { [roomA]: plainRoom, [roomB]: plainRoom });
  assert.deepEqual(blockPosition(house, roomA, t('2026-11-23T06:40:01Z')).fade, { into: 'day', progress: 1 - 1100 / 1200, until: t('2026-11-23T06:41:40Z') });
  assert.deepEqual(blockPosition(house, roomB, t('2026-11-23T06:40:01Z')).fade, { into: 'day', progress: 1 - 1000 / 1200, until: t('2026-11-23T06:43:20Z') });
});

test('a fade shorter than its room\'s offset keeps its whole length', () => {
  // Break: a short fade is squeezed into what is left after the room's first step, or dropped.
  const house = config(blocks => { blocks.day.fade = toMinutes(1); }, { [roomA]: plainRoom, [roomB]: plainRoom });
  assert.deepEqual(blockPosition(house, roomB, t('2026-11-23T06:59:30Z')).fade, { into: 'day', progress: 1, until: t('2026-11-23T07:00:00Z') });
});

test("a look at a fade's start instant is inside the fade, and asks for the step's end", () => {
  // Review r3 (pre-existing). Break: at the fade's start exactly there is no fade, and no next fade start either, so
  // the next look is asked for at the block's start and the room skips its fade. The host's wake can land on it.
  const house = config();
  assert.deepEqual(blockPosition(house, undefined, t('2026-11-23T06:40:00Z')).fade, { into: 'day', progress: 0.25, until: t('2026-11-23T06:45:00Z') });
  assert.ok(scheduleChanges(house, t('2026-11-23T06:40:00Z')).includes(t('2026-11-23T06:45:00Z')));
});
