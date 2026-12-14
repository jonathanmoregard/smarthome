import type { BulbInfo } from './effect.ts';
import type { DashboardControlId, LampId, LampOrRoom, RemoteId, RoomId, SwitchId } from './types/ids.ts';
import type { RGB, SceneLight } from './types/light.ts';
import type { Minutes, PlantHours } from './types/range.ts';
import type { Instant, TimeOfDay, Timezone } from './types/time.ts';
import type { Block } from './types/schedule.ts';

/**
 * The config: what the house is and how its schedule runs, as the helpers and
 * the catalog say. People change it from the dashboard; the lighting reads it
 * and never writes it.
 */
export type Config = {
  timezone: Timezone;
  house: Schedule;
  rooms: Record<RoomId, Room>;
  lamps: Record<LampId, Lamp>;
  switches: Record<SwitchId, Switch>;
  remotes: Record<RemoteId, Remote>;
  overlayReset: OverlayReset;
  /** The dashboard's live controls, in the catalog's order, each over the room whose every lamp it holds, else a lamp. */
  controls: Record<DashboardControlId, LampOrRoom>;
  /** The warm end of the cosy-day blend, and the colour a candle holds. */
  warmEnd: RGB;
  /** How long a plant light is on from its start, when it has no hours of its own. */
  plantHours: PlantHours;
  /**
   * When a plant light with no start of its own switches on, every day: the plant dashboard's shared start. Plant lights
   * do not follow a room's day start. None when the dashboard's time does not read: such a plant light has no start, so it is off.
   */
  plantStart: TimeOfDay | undefined;
};

/** The house's schedule: each block's timing and light. */
export type Schedule = Record<Block, BlockSchedule>;

/** A start is absent when its helper holds no time: the block then never starts on those days. */
export type BlockSchedule = {
  weekdayStart: TimeOfDay | undefined;
  weekendStart: TimeOfDay | undefined;
  fade: Minutes;
  light: SceneLight | undefined;
  /** Whether switches are on in this block; undefined when no helper says, which leaves a switch as it is. */
  switchesOn: boolean | undefined;
};

/** A room follows the house for a block's timing or light unless it has its own. */
export type OwnOrHouse<T> = { follows: 'house' } | { follows: 'own'; own: T };

export type BlockTiming = Pick<BlockSchedule, 'weekdayStart' | 'weekendStart' | 'fade'>;

export type RoomBlock = { timing: OwnOrHouse<BlockTiming>; light: OwnOrHouse<SceneLight | undefined>; switchesOn: OwnOrHouse<boolean | undefined> };

/** A private room is left out of house-wide overlays and the mode overlay. */
export type Room = {
  blocks: Record<Block, RoomBlock>;
  wakeLight: WakeLight | undefined;
  /**
   * The room's bedtime alarm (`input_datetime.ls_<room>_bedtime_alarm`), like its wake light: recorded by Home Assistant
   * from 20:00 with the wake light's filters, Samsung Clock alarms only, ringing 21:00 to 02:00 (automation "Lighting:
   * bedtime alarm"). One between 21:00 and 02:00 is that evening's bedtime alarm: this room's full night is ten minutes
   * after it ({@link bedtimeNight}, schedule.ts); the rest of the house keeps its schedule. None when the helper is
   * absent or holds no time.
   */
  bedtimeAlarm: Instant | undefined;
  private: boolean;
};

/** The morning wake light: from `at`, the night block's light fades to day over `fade`. */
export type WakeLight = { at: Instant; fade: Minutes };

/** A lamp in no room follows the house. */
export type Lamp = { room: RoomId | undefined; bulbs: readonly BulbInfo[] };

/** A switch is a lighting switch, which the schedule and the overlays run, or a plant light, which keeps its own hours. */
export type Switch = LightingSwitch | PlantLight;

/**
 * A light or switch labelled on/off, or one with a saved range rule. Only an on/off-labelled one
 * (`onOff`) follows its block's on/off setting; a range-only switch follows its range rule or is left as it is.
 */
export type LightingSwitch = { kind: 'lighting'; room: RoomId | undefined; onOff: boolean };

/**
 * A grow-lamp plug: on from its start for its hours, each its own or the house's. The house's start is the plant
 * dashboard's shared start, never a room's day start; either start is one time for every day of the week. Its room
 * places it in the room-by-room rollout and plays no part in its timer.
 */
export type PlantLight = { kind: 'plant light'; room: RoomId | undefined; hours: OwnOrHouse<PlantHours>; start: OwnOrHouse<TimeOfDay> };

/** No room: the remote does nothing. */
export type Remote = { room: RoomId | undefined };

/** The three rules that end overlays; each is on or off. */
export type OverlayReset = {
  /** An overlay set before the lamp's last fade start no longer applies. */
  atNextBlock: boolean;
  /** Every overlay is removed at this time each day; off when undefined. */
  atSetTime: TimeOfDay | undefined;
  /** An overlay older than this is removed; off when undefined. */
  afterAge: Minutes | undefined;
};
