/**
 * The schedule: where a room (or the house) is in its blocks at an instant,
 * the morning wake light, each block's light, and the light part way through a
 * fade between two blocks.
 *
 * Moved from `src/legacy/domain/schedule.ts` (`scheduleDetails`,
 * `initialStage`, `wakeStage`, `interpolate`, `scopeFor`, `localParts`,
 * `localTime`, `nextMidnight`). Block starts are wall-clock times in the
 * config's zone, so they stay at their local time across clock changes.
 */
import { mixColour, OFF_END_LEVEL, rampUp, roundEven } from './blend.ts';
import type { BlockTiming, Config, Room, RoomBlock } from './config.ts';
import type { RoomId } from './types/ids.ts';
import { entriesOf } from './types/ids.ts';
import type { Colour, SceneLight } from './types/light.ts';
import { brightnessOrThrow, instantOrThrow, kelvinOrThrow, progressOrThrow, secondsOrThrow } from './types/range.ts';
import type { Block, Progress } from './types/schedule.ts';
import type { Instant, Seconds, TimeOfDay, Timezone } from './types/time.ts';
import { BLOCKS, DEFAULT_BLOCK } from './types/schedule.ts';

/**
 * Where a room (or the house) is in its blocks at an instant (today's
 * `ScheduleDetails`). The search looks at block starts from two evenings
 * before to the evening after the local date; a block whose start is absent on
 * a day does not start that day.
 */
export type BlockPosition = {
  /** The block that started last; the default block when none started in reach. */
  current: Block;
  /** When the current block started; undefined when none started in reach, so the current block is the default. */
  currentSince: Instant | undefined;
  /**
   * Inside the fade before the next block's start: the block faded into, how far the fade has got at the end of the
   * room's step (`until`, the instant the step's light is sent to be reached by).
   */
  fade: { into: Block; progress: Progress; until: Instant } | undefined;
  /** The last fade start at or before the instant, which the next-block reset measures against; undefined when none in reach. */
  lastFadeStart: Instant | undefined;
  /** When the room's next fade starts moving: its first step at or after the fade's start (see {@link movesFrom}). */
  nextFadeStart: Instant | undefined;
  nextStart: Instant | undefined;
  /** Within {@link JUST_STARTED} of the current block's start. */
  justStarted: boolean;
  /** The end of the room's fade step `now` is in ({@link FADE_STEP}, at the room's offset): what a fade under way aims at. */
  stepEnd: Instant;
};

/**
 * Where a room is in its blocks at `now`. A room follows the house's timing
 * for each block it has no own timing for; no room, or a room the config does
 * not hold (a lamp in no room), follows the house.
 *
 * Day starts in the morning after each evening; cosy and night start that
 * evening, or after midnight when their time is before noon. Day takes its
 * weekend time on Saturday and Sunday mornings; cosy and night take theirs on
 * Friday and Saturday evenings, so a night past midnight into Saturday is
 * Friday's. A block fades into the next over the next block's fade, ending at
 * its start; a fade of zero minutes, or into the block already current, is no fade.
 */
export function blockPosition(config: Config, room: RoomId | undefined, now: Instant): BlockPosition {
  const today = localParts(now, config.timezone);
  let started: Block | undefined, currentSince: Instant | undefined;
  let next: Block | undefined, nextStart: Instant | undefined, nextFade = 0, nextMoves: Instant | undefined;
  let lastFadeStart: Instant | undefined, nextFadeStart: Instant | undefined;
  const offset = stepOffset(config, room);
  for (const eve of eves(today)) {
    for (const block of BLOCKS) {
      const placed = startOf(config, room, block, eve);
      if (placed === undefined) continue;
      const { start, fade } = placed;
      const fadeStart = instantOrThrow(start - fade), moves = movesFrom(fadeStart, start, offset);
      if (start <= now && (currentSince === undefined || start > currentSince)) { started = block; currentSince = start; }
      if (start > now && (nextStart === undefined || start < nextStart)) { next = block; nextStart = start; nextFade = fade; nextMoves = moves; }
      if (moves > now && (nextFadeStart === undefined || moves < nextFadeStart)) nextFadeStart = moves;
      if (fadeStart <= now && (lastFadeStart === undefined || fadeStart > lastFadeStart)) lastFadeStart = fadeStart;
    }
  }
  const stepEnd = stepEndOf(now, offset);
  const aim = nextStart === undefined ? stepEnd : instantOrThrow(Math.min(stepEnd, nextStart));
  const fade = next !== undefined && nextStart !== undefined && nextMoves !== undefined && nextFade > 0 && now >= nextMoves && next !== started
    ? { into: next, progress: progressOrThrow(Math.max(0, 1 - (nextStart - aim) / nextFade)), until: aim }
    : undefined;
  return {
    current: started === undefined ? DEFAULT_BLOCK : started,
    currentSince,
    fade,
    lastFadeStart,
    nextFadeStart,
    nextStart,
    justStarted: currentSince !== undefined && now - currentSince < JUST_STARTED,
    stepEnd,
  };
}

/**
 * The days a block's start is searched on, as the evening each begins: from two
 * evenings before the local date to the evening after it.
 */
function eves(today: { year: number; month: number; day: number }): Date[] {
  return [-2, -1, 0, 1].map(offset => new Date(Date.UTC(today.year, today.month - 1, today.day + offset)));
}

/**
 * When a block starts for the room on the day whose evening is `eve`, and its
 * fade in seconds; undefined when its time is absent on that day. A night the
 * room's bedtime alarm moves starts at bedtime, its time absent or not.
 */
function startOf(config: Config, room: RoomId | undefined, block: Block, eve: Date): { start: Instant; fade: Seconds } | undefined {
  const timing = timingOf(config, room, block);
  const isDay = block === 'day';
  const weekday = (eve.getUTCDay() + (isDay ? 1 : 0)) % 7;
  const weekend = isDay ? weekday === 6 || weekday === 0 : weekday === 5 || weekday === 6;
  const time = weekend ? timing.weekendStart : timing.weekdayStart;
  // The fade is read only for a block that starts, as before the bedtime alarm: one that does not reads nothing of it.
  const fade = () => secondsOrThrow(timing.fade * 60);
  const scheduled = time === undefined ? undefined : instantOrThrow(localTime(eve.getUTCFullYear(), eve.getUTCMonth() + 1,
    eve.getUTCDate() + (isDay || time.hour < 12 ? 1 : 0), time.hour, time.minute, config.timezone));
  const bedtime = block === 'night' ? bedtimeNight(config, room, eve, scheduled, fade) : undefined;
  if (bedtime !== undefined) return { start: bedtime, fade: fade() };
  return scheduled === undefined ? undefined : { start: scheduled, fade: fade() };
}

/**
 * Home Assistant records the bedtime alarm from this local hour on (automation "Lighting: bedtime alarm"); later too,
 * once an alarm of another app that was next has passed. A room night under way at this hour is never moved.
 */
const BEDTIME_READ_HOUR = 20;
/** Bedtime alarms count from this local hour on the evening... */
const BEDTIME_FROM_HOUR = 21;
/** ...to this local hour the morning after, both ends included. */
const BEDTIME_UNTIL_HOUR = 2;
/** The alarm goes off this long before bedtime, when full night is. */
const BEDTIME_AFTER_ALARM = 10 * 60;

/** A block's timing for the room: its own where it has one, the house's otherwise. */
function timingOf(config: Config, room: RoomId | undefined, block: Block): BlockTiming {
  const placed = roomBlock(config, room, block);
  return placed !== undefined && placed.timing.follows === 'own' ? placed.timing.own : config.house[block];
}

/**
 * The room's night start from its bedtime alarm: ten minutes after it, where it falls between 21:00 that evening and
 * 02:00 the morning after, local time. It moves that room's night only, and the night's fade with it, as the wake light
 * moves only its room's morning (owner, 2026-12-14); the house and every other room keep their schedule. None, so the
 * schedule's night time holds, for no room or a room with no alarm; for an alarm outside that window; for a room whose night
 * already fades or holds at 20:00, when Home Assistant starts recording the alarm, which the alarm would undo; and where bedtime is not after
 * the evening's cosy start, which would follow the night and hold until day.
 */
function bedtimeNight(config: Config, room: RoomId | undefined, eve: Date, scheduled: Instant | undefined, fade: () => Seconds):
  Instant | undefined {
  const alarm = room === undefined ? undefined : config.rooms[room]?.bedtimeAlarm;
  if (alarm === undefined) return undefined;
  const year = eve.getUTCFullYear(), month = eve.getUTCMonth() + 1, day = eve.getUTCDate();
  if (!inBedtimeWindow(localParts(alarm, config.timezone), eve)) return undefined;
  const read = localTime(year, month, day, BEDTIME_READ_HOUR, 0, config.timezone);
  if (scheduled !== undefined && scheduled - fade() <= read) return undefined;
  const bedtime = instantOrThrow(alarm + BEDTIME_AFTER_ALARM), cosy = startOf(config, room, 'cosy', eve);
  return cosy !== undefined && bedtime <= cosy.start ? undefined : bedtime;
}

/**
 * Whether an alarm's local date and clock time fall in the evening's bedtime window. Read off the wall clock, not
 * against instants, so both 02:00s of the night the clocks go back count, and neither 02:30.
 */
function inBedtimeWindow(local: { year: number; month: number; day: number; hour: number; minute: number; second: number }, eve: Date): boolean {
  const morning = new Date(Date.UTC(eve.getUTCFullYear(), eve.getUTCMonth(), eve.getUTCDate() + 1));
  const on = (date: Date) => local.year === date.getUTCFullYear() && local.month === date.getUTCMonth() + 1 && local.day === date.getUTCDate();
  const seconds = (local.hour * 60 + local.minute) * 60 + local.second;
  return (on(eve) && seconds >= BEDTIME_FROM_HOUR * 3600) || (on(morning) && seconds <= BEDTIME_UNTIL_HOUR * 3600);
}

/**
 * When a fade from `fadeStart` into a block starting at `start` starts moving: at the room's first step at or after
 * its start, so rooms on one timing enter it apart, as they step apart (review r1: every room's first step went out in
 * one turn). A fade over before that step moves from its own start, as no step of the room falls inside it.
 */
function movesFrom(fadeStart: Instant, start: Instant, offset: number): Instant {
  const step = instantOrThrow(Math.ceil((fadeStart - offset) / FADE_STEP) * FADE_STEP + offset);
  return step < start ? step : fadeStart;
}

/** The end of the step `now` is in, for steps `offset` seconds past the grid. */
function stepEndOf(now: Instant, offset: number): Instant {
  return instantOrThrow(Math.floor((now - offset) / FADE_STEP) * FADE_STEP + offset + FADE_STEP);
}

/**
 * When a room's steps fall, as seconds past the five-minute grid: the house and the rooms the config holds, in id
 * order, spread evenly over a step, so no two step together. A room the config does not hold follows the house.
 */
function stepOffset(config: Config, room: RoomId | undefined): number {
  const rooms = entriesOf(config.rooms).map(([id]) => id).sort();
  const index = room === undefined ? -1 : rooms.indexOf(room);
  return (index + 1) * FADE_STEP / (rooms.length + 1);
}

/** A daily start either side of an instant: the newest at or before it and the first after; none where there is no start. */
export type DayStarts = { last: Instant | undefined; next: Instant | undefined };

/** How long after its start a block counts as just started. */
const JUST_STARTED: Seconds = secondsOrThrow(90);

/**
 * The starts of a fixed daily time either side of `now`: the same time on every day, read in the zone
 * (daylight saving included) by {@link lastTimeOfDay} and {@link nextTimeOfDay}, so there is one copy of that logic.
 */
export function fixedDayStarts(zone: Timezone, time: TimeOfDay, now: Instant): DayStarts {
  return { last: lastTimeOfDay(now, time, zone), next: nextTimeOfDay(now, time, zone) };
}

/** The last instant at or before `at` at which the clock in `zone` showed `time`: today's, or else yesterday's. */
export function lastTimeOfDay(at: Instant, time: TimeOfDay, zone: Timezone): Instant {
  const today = localParts(at, zone);
  const sameDay = localTime(today.year, today.month, today.day, time.hour, time.minute, zone);
  return instantOrThrow(sameDay <= at ? sameDay : localTime(today.year, today.month, today.day - 1, time.hour, time.minute, zone));
}

/** The first instant after `at` at which the clock in `zone` shows `time`: today's, or else tomorrow's. */
export function nextTimeOfDay(at: Instant, time: TimeOfDay, zone: Timezone): Instant {
  const today = localParts(at, zone);
  const sameDay = localTime(today.year, today.month, today.day, time.hour, time.minute, zone);
  return instantOrThrow(sameDay > at ? sameDay : localTime(today.year, today.month, today.day + 1, time.hour, time.minute, zone));
}

/**
 * The light a lamp moves between and how far it has got: a held block, a fade, or the wake light. A moving stage's
 * progress is where it is at `until`, the end of its step, which its light is sent to reach.
 */
export type Stage = { from: StageEnd; into: StageEnd; progress: Progress; moving: boolean; until: Instant | undefined };

/**
 * The completed wake's hold: within a day of the wake, and only for a wake hour
 * from 4 up to 11 (today's deployed hold, separate from the alarm's 05-12 input).
 */
const WAKE_HOLD = { within: secondsOrThrow(86400), fromHour: 4, beforeHour: 11 };

/** A held block: no fade, from and into the same block. */
export function still(block: Block): Stage {
  const end: StageEnd = { kind: 'block', block };
  return { from: end, into: end, progress: progressOrThrow(0), moving: false, until: undefined };
}

/** The light a stage shows: held, the destination; moving, part way between its ends. A missing light is off. */
export function stageLight(stage: Stage, lightIn: (block: Block) => SceneLight | undefined, held: SceneLight | undefined): SceneLight {
  const end = (at: StageEnd): SceneLight => {
    const light = at.kind === 'held light' ? held : lightIn(at.block);
    return light === undefined ? OFF : light;
  };
  return stage.moving ? sceneBetween(end(stage.from), end(stage.into), stage.progress) : end(stage.into);
}

/**
 * The light `progress` of the way through a moving stage from one light into
 * another. Off into lit switches the lamp on at {@link OFF_END_LEVEL} in the
 * lit end's colour and ramps the level up to the lit end's; lit into off dims
 * towards level 1 and stays lit (the lamp goes off when the next block starts
 * and the stage stops moving); lit into lit mixes level and colour, an end
 * with no colour giving the colour there is, the destination's first. Both
 * off: off. The light keeps the effect of the lit light it leaves; out of an
 * off light, the lit end's.
 *
 * Divergence from today's scripts, named (2026-11-20, "Scheduled fades are
 * gradual in both directions"): they jump an off-into-lit fade straight to the lit end.
 */
export function sceneBetween(from: SceneLight, into: SceneLight, progress: Progress): SceneLight {
  if (from.power === 'off') {
    if (into.power === 'off') return into;
    return { ...into, brightness: brightnessOrThrow(Math.max(OFF_END_LEVEL, rampUp(into.brightness, progress))) };
  }
  if (into.power === 'off') {
    return { ...from, brightness: brightnessOrThrow(Math.max(OFF_END_LEVEL, roundEven(from.brightness * (1 - progress)))) };
  }
  return {
    power: 'on',
    brightness: brightnessOrThrow(roundEven(from.brightness + (into.brightness - from.brightness) * progress)),
    colour: colourBetween(from.colour, into.colour, progress),
    effect: from.effect,
  };
}

/** Two colours part way, a colour temperature rounded half to even; where one end has none, the other's, the destination's first. */
function colourBetween(from: Colour | undefined, into: Colour | undefined, progress: Progress): Colour | undefined {
  if (from === undefined || into === undefined) return into === undefined ? from : into;
  const mixed = mixColour(from, into, progress);
  return mixed.kind === 'kelvin' ? { kind: 'kelvin', kelvin: kelvinOrThrow(roundEven(mixed.kelvin)) } : mixed;
}

/** One end of a stage: a block's light, or the light an overlay held, which the lamp fades out of. */
export type StageEnd = { kind: 'block'; block: Block } | { kind: 'held light' };

/** A stage end's block; the light a hold kept is in `otherwise`. */
export function blockAt(end: StageEnd, otherwise: Block): Block {
  return end.kind === 'block' ? end.block : otherwise;
}

/**
 * The length of a fade's step. A fade moves in steps the bulbs run themselves: each step's light is sent once, with a
 * transition to the step's end, aimed at where the fade is then. Progress read at each look instead moved on with
 * every look (a bulb's report, a wake, a retry), and each look sent it again: one group broadcast a second per fading
 * lamp, refused by the coordinator (BUSY, 2026-12-02). A group send is a broadcast, of which the coordinator takes a
 * few in its window; one-minute steps across the house still filled it at each minute, with a remote's press waiting
 * behind them (2026-12-16), so a step is five minutes (owner, 2026-12-19).
 */
export const FADE_STEP: Seconds = secondsOrThrow(300);

/**
 * When the schedule next moves a light by itself: inside a fade or a wake
 * fade, the end of the room's step (which makes a fade a series of
 * {@link FADE_STEP} moves); else each room's (and the house's) next fade start
 * and block start, and each wake time and wake end.
 */
export function scheduleChanges(config: Config, now: Instant): Instant[] {
  const times: Instant[] = [];
  for (const room of [undefined, ...entriesOf(config.rooms).map(([id]) => id)]) {
    const position = blockPosition(config, room, now);
    if (position.fade !== undefined) times.push(position.fade.until);
    if (position.nextFadeStart !== undefined) times.push(position.nextFadeStart);
    if (position.nextStart !== undefined) times.push(position.nextStart);
  }
  for (const [id, room] of entriesOf(config.rooms)) {
    const wake = room.wakeLight;
    if (wake === undefined) continue;
    const until = wakeStage(room, blockPosition(config, id, now), now, config.timezone)?.until;
    if (until !== undefined) times.push(until);
    times.push(wake.at, instantOrThrow(wake.at + wake.fade * 60));
  }
  return times;
}

/**
 * The wake light's stage, where it replaces the room's night: from the wake
 * time, night fades into day over the wake fade. Once the fade is done the
 * room holds day until the day block (or a fade into another block), for a
 * wake from 04:00 to 10:59 and within 24 hours of it. Undefined where the
 * room has no wake light, is not in a night that started by the wake time,
 * or the wake is neither fading nor holding.
 */
export function wakeStage(room: Room, position: BlockPosition, now: Instant, zone: Timezone): Stage | undefined {
  const wake = room.wakeLight;
  if (wake === undefined) return undefined;
  if (position.current !== 'night' || position.currentSince === undefined || position.currentSince > wake.at) return undefined;
  const duration = wake.fade * 60;
  const elapsed = now - wake.at;
  if (elapsed >= 0 && elapsed < duration) {
    const until = instantOrThrow(Math.min(position.stepEnd, wake.at + duration));
    const progress = progressOrThrow((until - wake.at) / duration);
    return { from: { kind: 'block', block: 'night' }, into: { kind: 'block', block: 'day' }, progress, moving: true, until };
  }
  const hour = localParts(wake.at, zone).hour;
  const held = elapsed >= duration && elapsed < WAKE_HOLD.within && hour >= WAKE_HOLD.fromHour && hour < WAKE_HOLD.beforeHour;
  if (held && (position.fade === undefined || position.fade.into === 'day')) {
    return still('day');
  }
  return undefined;
}

/** An instant as the wall clock in `zone` shows it. */
function localParts(at: number, zone: Timezone): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = formatterFor(zone).formatToParts(new Date(at * 1000));
  const part = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.find(p => p.type === type)?.value);
  return { year: part('year'), month: part('month'), day: part('day'), hour: part('hour'), minute: part('minute'), second: part('second') };
}

function formatterFor(zone: Timezone): Intl.DateTimeFormat {
  const known = FORMATTERS.get(zone);
  if (known !== undefined) return known;
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  FORMATTERS.set(zone, formatter);
  return formatter;
}

/** A room's stage with no hold: its wake light where it applies, else its blocks. */
export function roomStage(config: Config, room: RoomId | undefined, position: BlockPosition, now: Instant): Stage {
  const placed = room === undefined ? undefined : config.rooms[room];
  const wake = placed === undefined ? undefined : wakeStage(placed, position, now, config.timezone);
  return wake === undefined ? scheduledStage(position) : wake;
}

/** The stage the blocks alone give: the current block held, or the fade into the next. */
export function scheduledStage(position: BlockPosition): Stage {
  const from: StageEnd = { kind: 'block', block: position.current };
  return position.fade === undefined
    ? { from, into: from, progress: progressOrThrow(0), moving: false, until: undefined }
    : { from, into: { kind: 'block', block: position.fade.into }, progress: position.fade.progress, moving: true, until: position.fade.until };
}

/**
 * The colour for a lit light with none (the lighting state's rule 2). The
 * room's light for the block the lamp is in (a held block, where one is held);
 * else the newest colour for the lamp (`lightIn`, its light in a block) among
 * the blocks before that block's last start, looking back one cycle of blocks;
 * else none.
 */
export function fallbackColour(config: Config, lightIn: (block: Block) => SceneLight | undefined, room: RoomId | undefined, block: Block,
  now: Instant): Colour | undefined {
  const own = colourOf(blockLight(config, room, block));
  if (own !== undefined) return own;
  let since = lastStart(config, room, block, now);
  for (let looked = 0; looked < BLOCKS.length && since !== undefined; looked++) {
    const earlier = blockPosition(config, room, instantOrThrow(since - 1));
    const lamps = colourOf(lightIn(earlier.current));
    const colour = lamps === undefined ? colourOf(blockLight(config, room, earlier.current)) : lamps;
    if (colour !== undefined) return colour;
    since = earlier.currentSince;
  }
  return undefined;
}

function colourOf(light: SceneLight | undefined): Colour | undefined {
  return light === undefined || light.power === 'off' ? undefined : light.colour;
}

/**
 * A block's light for a room: the room's own where it has one for the block,
 * the house's otherwise and for no room. Undefined when the light is missing
 * or unreadable. A lamp's own profile is read over this, by its caller.
 */
export function blockLight(config: Config, room: RoomId | undefined, block: Block): SceneLight | undefined {
  const placed = roomBlock(config, room, block);
  return placed !== undefined && placed.light.follows === 'own' ? placed.light.own : config.house[block].light;
}

/** The room's settings for a block; undefined for no room, or a room the config does not hold. */
function roomBlock(config: Config, room: RoomId | undefined, block: Block): RoomBlock | undefined {
  const placed = room === undefined ? undefined : config.rooms[room];
  return placed === undefined ? undefined : placed.blocks[block];
}

/**
 * When the room's schedule last started `block`, at or before `now`, looking
 * back one cycle of blocks. A block the schedule did not start in that cycle
 * (held, but never scheduled) has no start of its own, so the look-back starts
 * from the current block's.
 */
function lastStart(config: Config, room: RoomId | undefined, block: Block, now: Instant): Instant | undefined {
  const current = blockPosition(config, room, now);
  let position = current;
  for (let looked = 0; looked < BLOCKS.length; looked++) {
    if (position.current === block) return position.currentSince;
    if (position.currentSince === undefined) break;
    position = blockPosition(config, room, instantOrThrow(position.currentSince - 1));
  }
  return current.currentSince;
}

/** The next local midnight after `at`. */
export function nextMidnight(at: Instant, zone: Timezone): Instant {
  const today = localParts(at, zone);
  return instantOrThrow(localTime(today.year, today.month, today.day + 1, 0, 0, zone));
}

/**
 * The instant a wall-clock time in `zone` names, as Python's ZoneInfo reads it
 * by default: a time the clock shows twice (autumn) is its first showing; a
 * time it skips (spring) is read with the offset before the change.
 * The day may run past the month's end; `Date.UTC` carries it over.
 */
function localTime(year: number, month: number, day: number, hour: number, minute: number, zone: Timezone): number {
  const wall = Date.UTC(year, month - 1, day, hour, minute) / 1000;
  const offsets = new Set([-86400, 0, 86400].map(delta => {
    const shown = localParts(wall + delta, zone);
    return Date.UTC(shown.year, shown.month - 1, shown.day, shown.hour, shown.minute, shown.second) / 1000 - wall - delta;
  }));
  const candidates = [...offsets].map(offset => wall - offset);
  const valid = candidates.filter(candidate => {
    const shown = localParts(candidate, zone);
    return Date.UTC(shown.year, shown.month - 1, shown.day, shown.hour, shown.minute) / 1000 === wall;
  });
  return valid.length > 0 ? Math.min(...valid) : Math.max(...candidates);
}

/** One formatter per zone: building one is slow, and the schedule asks many times a pass. */
const FORMATTERS = new Map<Timezone, Intl.DateTimeFormat>();

const OFF: SceneLight = { power: 'off' };
