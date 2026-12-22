/**
 * The only place a wire string becomes a domain id, and the parse layer's range
 * wrappers. Only the codecs call them. Most id constructors check nothing.
 */
import type { BulbId, DashboardControlId, Id, LampId, RemoteId, RoomId, SwitchId } from '../../domain/types/ids.ts';
import type { Brightness, BrightnessStep, ColourChannel, Kelvin, Level, Percent, PercentRange } from '../../domain/types/light.ts';
import type { Instant, Seconds, TimeOfDay, Timezone } from '../../domain/types/time.ts';
import type { Minutes, PlantHours, Step, StepCount } from '../../domain/types/range.ts';
import type { Progress } from '../../domain/types/schedule.ts';
import {
  brightnessOrThrow, brightnessStepOrThrow, colourChannelOrThrow, instantOrThrow, isWithin, kelvinOrThrow, levelOrThrow,
  minutesOrThrow, percentOrThrow, plantHoursOrThrow,
  percentRangeOrThrow, PERCENT_BOUNDS, progressOrThrow, secondsOrThrow, stepCountOrThrow, stepOrThrow, STEP_BOUNDS, timeOfDayOrThrow,
} from '../../domain/types/range.ts';
import { ParseError } from './parse.ts';

export type UserId = Id<'UserId'>;

export function toUserId(raw: string): UserId {
  // Cast: the edge read this string as a user; this is the one place that says so.
  return raw as UserId;
}

/**
 * A Home Assistant entity as a run names it (`light.kitchen`, `input_text.ls_lamp_<lamp>_<block>`): which lamp,
 * bulb, switch or store it is, if any, is the config's or the house's to say, where the input is read.
 */
export type EntityId = Id<'EntityId'>;

export function toEntityId(raw: string): EntityId {
  // Cast: the edge read this string as an entity; this is the one place that says so.
  return raw as EntityId;
}

/** The context id Home Assistant gives a change: what tells a running script's call from a person's. */
export type ContextId = Id<'ContextId'>;

export function toContextId(raw: string): ContextId {
  // Cast: the edge read this string as a change's context; this is the one place that says so.
  return raw as ContextId;
}

export type DeviceId = Id<'DeviceId'>;

export function toDeviceId(raw: string): DeviceId {
  // Cast: the edge read this string as a device; this is the one place that says so.
  return raw as DeviceId;
}

export type FloorId = Id<'FloorId'>;

export function toFloorId(raw: string): FloorId {
  // Cast: the edge read this string as a floor; this is the one place that says so.
  return raw as FloorId;
}

export type LabelId = Id<'LabelId'>;

export function toLabelId(raw: string): LabelId {
  // Cast: the edge read this string as a label; this is the one place that says so.
  return raw as LabelId;
}

/**
 * A remote's source, as its input's overlay key carries it (`channels:<source>`).
 * Never begins `ui:` or `native:`, the prefixes of a dashboard or native control's key.
 */
export type RemoteSource = Id<'RemoteSource'>;

/*
 * The overlay key ids. These two check: each refuses the text another overlay
 * key's shape claims, so `overlayKeyText` and `parseOverlayKey` stay exact
 * inverses (`./overlay-key.ts`).
 */

export function toRemoteSource(raw: string): RemoteSource {
  if (raw.startsWith('ui:') || raw.startsWith('native:')) {
    throw new ParseError(`A remote source must not begin 'ui:' or 'native:' (a dashboard or native control's key), got ${raw}`);
  }
  // Cast: checked just above; this is the one place a string becomes a remote source.
  return raw as RemoteSource;
}

/** An effect the catalog names (`Candle`): open text the catalog file defines, not the domain's closed `EffectName`. */
export type CatalogEffectName = Id<'CatalogEffectName'>;

export function toCatalogEffectName(raw: string): CatalogEffectName {
  // Cast: the edge read this string as a catalog effect; this is the one place that says so.
  return raw as CatalogEffectName;
}

/**
 * A saved overlay key of no known shape, kept as saved. Never text a known
 * shape claims (empty, `mode:...`, `block:...`, `channels:...`), so it reads
 * back as itself.
 */
export type SavedOverlayKey = Id<'SavedOverlayKey'>;

export function toSavedOverlayKey(raw: string): SavedOverlayKey {
  if (raw === '' || raw.startsWith('mode:') || raw.startsWith('block:') || raw.startsWith('channels:')) {
    throw new ParseError(`A saved overlay key of no known shape must not have a known shape, got '${raw}'`);
  }
  // Cast: checked just above; this is the one place a string becomes a saved overlay key.
  return raw as SavedOverlayKey;
}

/** The house mode's name, as the catalog names it (`catalog.mode`). */
export type ModeName = Id<'ModeName'>;

export function toModeName(raw: string): ModeName {
  // Cast: the catalog's parse checked this string as a mode's name; this is the one place that says so.
  return raw as ModeName;
}

/** A Zigbee2MQTT command topic: a bulb's (`zigbee2mqtt/<bulb>/set`) or a Zigbee group's. */
export type MqttTopic = Id<'MqttTopic'>;

export function toMqttTopic(raw: string): MqttTopic {
  // Cast: the edge read this string as a Zigbee2MQTT command topic; this is the one place that says so.
  return raw as MqttTopic;
}

export const ZIGBEE2MQTT_BASE = 'zigbee2mqtt';

export function toRoomId(raw: string): RoomId {
  // Cast: the edge read this string as a room; this is the one place that says so.
  return raw as RoomId;
}

export function toLampId(raw: string): LampId {
  // Cast: the edge read this string as a lamp; this is the one place that says so.
  return raw as LampId;
}

export function toBulbId(raw: string): BulbId {
  // Cast: the edge read this string as a bulb; this is the one place that says so.
  return raw as BulbId;
}

export function toSwitchId(raw: string): SwitchId {
  // Cast: the edge read this string as a switch; this is the one place that says so.
  return raw as SwitchId;
}

export function toRemoteId(raw: string): RemoteId {
  // Cast: the edge read this string as a remote; this is the one place that says so.
  return raw as RemoteId;
}

export function toDashboardControlId(raw: string): DashboardControlId {
  // Cast: the edge read this string as a dashboard control; this is the one place that says so.
  return raw as DashboardControlId;
}

/*
 * Range constructors. Each wraps the domain's checked constructor and turns its
 * RangeError into a ParseError. Where a saved value is read, the caller picks a
 * named default instead of calling one with a value that may be out of range.
 */

export function toLevel(raw: number): Level {
  return asParseError(() => levelOrThrow(raw));
}

function asParseError<T>(build: () => T): T {
  try {
    return build();
  } catch (error) {
    if (error instanceof RangeError) throw new ParseError(error.message);
    throw error;
  }
}

export function toBrightness(raw: number): Brightness {
  return asParseError(() => brightnessOrThrow(raw));
}

export function toBrightnessStep(raw: number): BrightnessStep {
  return asParseError(() => brightnessStepOrThrow(raw));
}

export function toKelvin(raw: number): Kelvin {
  return asParseError(() => kelvinOrThrow(raw));
}

export function toProgress(raw: number): Progress {
  return asParseError(() => progressOrThrow(raw));
}

export function toMinutes(raw: number): Minutes {
  return asParseError(() => minutesOrThrow(raw));
}

/** A plant light's hours: a finite number (not a boolean or text) held to 0..24, so an out-of-range value recovers to the nearest end. */
export function plantHoursOf(raw: unknown): PlantHours | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) ? toPlantHours(Math.min(Math.max(raw, 0), 24)) : undefined;
}

export function toPlantHours(raw: number): PlantHours {
  return asParseError(() => plantHoursOrThrow(raw));
}

export function stepBoundsOf(min: unknown, max: unknown): { min: Step; max: Step } | undefined {
  const low = stepOf(min), high = stepOf(max);
  return low !== undefined && high !== undefined && low <= high ? { min: low, max: high } : undefined;
}

/*
 * Lenient range readers, for saved and argument values: the range type when
 * the value is in range, none otherwise. They never raise; each read site
 * names its own fallback for none.
 */

export function stepOf(raw: unknown): Step | undefined {
  return typeof raw === 'number' && isWithin(raw, STEP_BOUNDS.low, STEP_BOUNDS.high) ? toStep(raw) : undefined;
}

export function toStep(raw: number): Step {
  return asParseError(() => stepOrThrow(raw));
}

export function toStepCount(raw: number): StepCount {
  return asParseError(() => stepCountOrThrow(raw));
}

export function percentRangeOf(low: unknown, high: unknown): PercentRange | undefined {
  const inPercent = (raw: unknown): raw is number => typeof raw === 'number' && isWithin(raw, PERCENT_BOUNDS.low, PERCENT_BOUNDS.high);
  return inPercent(low) && inPercent(high) && low <= high ? toPercentRange(low, high) : undefined;
}

export function toPercentRange(low: number, high: number): PercentRange {
  return asParseError(() => percentRangeOrThrow(low, high));
}

export function toPercent(raw: number): Percent {
  return asParseError(() => percentOrThrow(raw));
}

export function toColourChannel(raw: number): ColourChannel {
  return asParseError(() => colourChannelOrThrow(raw));
}

export function toInstant(raw: number): Instant {
  return asParseError(() => instantOrThrow(raw));
}

export function toSeconds(raw: number): Seconds {
  return asParseError(() => secondsOrThrow(raw));
}

export function toTimeOfDay(hour: number, minute: number): TimeOfDay {
  return asParseError(() => timeOfDayOrThrow(hour, minute));
}

export function toTimezone(raw: string): Timezone {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: raw });
  } catch {
    throw new ParseError(`A timezone must be an IANA zone id, got '${raw}'`);
  }
  // Cast: checked just above; this is the one place a string becomes a timezone.
  return raw as Timezone;
}
