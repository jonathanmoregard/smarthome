/**
 * Switches: whether each switch is on, from a press on its own button (a
 * switch overlay), its range rule against its room's level, the plug's own
 * profile for the block, or the block's on/off setting. The range rules and
 * their bright and cosy defaults are saved from the dashboard.
 */
import type { Config, Switch } from './config.ts';
import { ownSwitchSetting } from './profiles.ts';
import type { SwitchProfiles } from './profiles.ts';
import { blockPosition } from './schedule.ts';
import type { RoomId, SwitchId } from './types/ids.ts';
import { entriesOf } from './types/ids.ts';
import type { Brightness, PercentRange, Power } from './types/light.ts';
import type { Block, RoomOrHouse } from './types/schedule.ts';
import type { Instant } from './types/time.ts';

/** Holds the switch over its range rule and its block until a reset removes it. */
export type SwitchOverlay = { power: Power; since: Instant };

export type SwitchOverlays = Partial<Record<SwitchId, SwitchOverlay>>;

/** Which levels of its room a switch is on for: the bright or cosy default range, or its own. */
export type RangeRule = { kind: 'bright' } | { kind: 'cosy' } | { kind: 'custom'; range: PercentRange };

export type RangeRules = Record<SwitchId, RangeRule>;

/** The bright and cosy default ranges. Saved from the dashboard's range helpers at run time, so Model, not Config. */
export type RangeDefaults = Record<'bright' | 'cosy', PercentRange>;

/**
 * What a room's switches read: the room's stage, still in a block or moving (a
 * fade or the wake fade), and the room's own light, its block light with the
 * room's overlays, whose level a range rule reads.
 */
export type RoomLight = {
  stage: { moving: false; block: Block } | { moving: true };
  light: { power: 'off' } | { power: 'on'; brightness: Brightness };
};

export type SwitchButtonPressed = { kind: 'switchButtonPressed'; switch: SwitchId; power: Power; at: Instant };

/**
 * A switch's range rule saved from the dashboard. `room` is the room the
 * config codec reads the switch in: a plug with no on/off label is a switch of
 * the house from its first range save on, in that room.
 */
export type RangeSaved = { kind: 'rangeSaved'; switch: SwitchId; rule: RangeRule; room: RoomId | undefined; at: Instant };

export type RangeDefaultsSaved = { kind: 'rangeDefaultsSaved'; defaults: RangeDefaults; at: Instant };

/**
 * A press on a plug's own button: an overlay on that switch, replacing any it
 * had, that holds it over its range rule and its block until a reset releases
 * it. A switch the config does not hold is left alone.
 */
export function switchButtonPressed(overlays: SwitchOverlays, config: Config, press: SwitchButtonPressed): SwitchOverlays {
  if (config.switches[press.switch]?.kind !== 'lighting') return overlays;
  return { ...overlays, [press.switch]: { power: press.power, since: press.at } };
}

/**
 * A switch's range rule saved from the dashboard; the checks that read Home
 * Assistant's devices stay at the edge. A switch overlay on the switch stays. A
 * plug the config does not hold yet (no on/off label, no rule before) becomes
 * one of the house's switches, in the room the save names, as reading the
 * config again would make it; until then a room the config holds no schedule
 * for follows the house's.
 */
export function rangeSaved(config: Config, rules: RangeRules, saved: RangeSaved): { config: Config; switchRanges: RangeRules } {
  const held = config.switches[saved.switch];
  if (held?.kind === 'plant light') return { config, switchRanges: rules };
  const switches = held === undefined
    ? { ...config.switches, [saved.switch]: { kind: 'lighting', room: saved.room, onOff: false } satisfies Switch } : config.switches;
  return { config: { ...config, switches }, switchRanges: { ...rules, [saved.switch]: saved.rule } };
}

/**
 * Whether each lighting switch is on; plant lights are `plantPower`'s. A switch
 * overlay that still applies wins, unless the next-block reset released it.
 * Then a switch with a range rule is on while its room is on and the room's
 * level, as a percent of 255, is inside the range, ends included. An
 * on/off-labelled switch with no rule, or in no room (a rule needs a room's
 * level), follows the plug's own profile for the block, else the block's
 * on/off setting, once its room's stage is still; while the stage moves it is
 * left out. A range-only switch with no rule, or in no room, is left out too,
 * so it stays as it is.
 */
export function switchPower(
  model: {
    config: Config; overlays: { switches: SwitchOverlays }; switchRanges: RangeRules; rangeDefaults: RangeDefaults; switchProfiles: SwitchProfiles;
  },
  rooms: Readonly<Record<RoomOrHouse, RoomLight>>, now: Instant,
): Record<SwitchId, Power> {
  const config = model.config;
  const power: Record<SwitchId, Power> = {};
  for (const [id, placed] of entriesOf(config.switches)) {
    if (placed.kind !== 'lighting') continue;
    // The switch's room is the config's, as decoded or saved; a room the config holds no schedule for follows the house's.
    const room = placed.room, scheduled = room !== undefined && config.rooms[room] !== undefined ? room : undefined;
    const light = rooms[scheduled === undefined ? 'house' : scheduled];
    if (light === undefined) continue;
    const held = model.overlays.switches[id];
    const lastFadeStart = blockPosition(config, scheduled, now).lastFadeStart;
    const released = held !== undefined && config.overlayReset.atNextBlock && lastFadeStart !== undefined && held.since <= lastFadeStart;
    const rule = model.switchRanges[id];
    if (held !== undefined && !released) power[id] = held.power;
    else if (rule !== undefined && room !== undefined) {
      const range = rule.kind === 'custom' ? rule.range : model.rangeDefaults[rule.kind];
      const share = light.light.power === 'on' ? light.light.brightness * 100 / 255 : undefined;
      power[id] = share !== undefined && range.low <= share && share <= range.high ? 'on' : 'off';
    } else if (placed.onOff && !light.stage.moving) {
      const own = ownSwitchSetting(model.switchProfiles[id]?.[light.stage.block]);
      const setting = own !== undefined ? own : switchesOn(config, scheduled, light.stage.block);
      if (setting !== undefined) power[id] = setting ? 'on' : 'off';
    }
  }
  return power;
}

/** A block's on/off setting for a room's switches: the room's own where it has one, the house's otherwise; undefined where no helper says. */
function switchesOn(config: Config, room: RoomId | undefined, block: Block): boolean | undefined {
  const own = room === undefined ? undefined : config.rooms[room]?.blocks[block].switchesOn;
  return own !== undefined && own.follows === 'own' ? own.own : config.house[block].switchesOn;
}
