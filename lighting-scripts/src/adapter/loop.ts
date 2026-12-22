/**
 * One turn of the adapter (spec 5.2): read the input, update the Model, write back what changed, compute the lighting
 * state and reconcile the bulbs and switches to it. The Model lives in this process between turns; at the first input
 * or a start it is read from Home Assistant.
 */
import { dashboardView } from '../domain/dashboard.ts';
import type { DashboardView } from '../domain/dashboard.ts';
import { lightingState } from '../domain/lighting-state.ts';
import { update, nextChange } from '../domain/update.ts';
import type { Config } from '../domain/config.ts';
import type { BulbId, RoomId, SwitchId } from '../domain/types/ids.ts';
import { entriesOf } from '../domain/types/ids.ts';
import type { Instant } from '../domain/types/time.ts';
import { toDashboardControlId, toInstant, toSwitchId } from './codecs/ids.ts';
import { timestamp } from './codecs/accessors.ts';
import type { HouseView } from './codecs/house.ts';
import { ParseError } from './codecs/parse.ts';
import { bulbGroups } from './codecs/bulb-groups.ts';
import { blockLightSaved, bulbTopics, decodeConfig, reportedBulbs } from './codecs/config.ts';
import type { BlockLight, ConfigSource } from './codecs/config.ts';
import type { Catalog } from './codecs/catalog.ts';
import type { FirmwareReport, KnownFirmware } from './codecs/firmware.ts';
import { configMoved, configSource, decodeModelFrom, followingSensor, overridesRead, readConfig, readsConfig } from './codecs/model.ts';
import type { ConfigFrom, OverridesRead } from './codecs/model.ts';
import { drives, portSwitchesMissing, portSwitchesOn } from './codecs/rooms.ts';
import type { Share } from './codecs/rooms.ts';
import { noPortSwitch, ownPart, shareOf } from './live-rooms.ts';
import type { RoomsGiven } from './live-rooms.ts';
import type { JournalRecord } from './codecs/journal.ts';
import { decodeRangeDefaults } from './codecs/range-defaults.ts';
import { carries, outcomeOf, publishes } from './encode.ts';
import type { Output } from './encode.ts';
import { messages, PLANTS_ALL_OFF, plantsAllOffMessages, storeSaveIn, unexplainedMessages } from './codecs/inputs.ts';
import { uiRowsOf } from './codecs/catalog.ts';
import type { HaInput, StoreSave } from './codecs/inputs.ts';
import { BRIDGE_SENSOR, decodeObserved, observedSwitch } from './codecs/observed.ts';
import type { EntityState } from './ha-client.ts';
import type { Observed } from './reconcile.ts';
import {
  afterSend, ANNOUNCE_HOLD, backOn, forgotten, holdsKept, inDoubt, nextAnswerDue, unheard, landedLate, MAX_ATTEMPTS, NO_BELIEFS, newlyParked, newlyParkedSwitches, nextRetry, nextPlan, reportedChanged,
  supersededAfter, switchesForgotten, switchesSeen, unexplained, unparked,
} from './reconcile.ts';
import type { Beliefs, Outcome, Send, Superseded } from './reconcile.ts';
import { afterTries, awaitsEcho, dueAt, heldForStore, nextTry, outputOf, queued, settled, targetOf, unparkedWrites, withWaiting } from './outbox.ts';
import type { Entry, Outbox, Tried, Write } from './outbox.ts';
import { configStoreWrite, dashboardWrites, modelWrites, plantsAllOffWrite, uiSyncWrites } from './codecs/writes.ts';
import type { ControlRow, StoreWrite } from './codecs/writes.ts';
import type { LightingState } from '../domain/lighting-state.ts';
import type { LampProfileChange } from '../domain/profiles.ts';
import type { Model, Msg } from '../domain/update.ts';

/** `observed` is what the bulbs and switches reported at the last turn, which the next one reads changes against. */
export type AdapterState = {
  model: Model; beliefs: Beliefs; view: DashboardView | undefined; observed: Observed; outbox: Outbox;
  /** The share of the house the last turn drove, so a room handed over since is taken as found. */
  share: Share;
  /** The config's bulbs the catalog gives no topic: sent nothing, and each reported once. */
  topicless: readonly BulbId[];
  /**
   * Read the config again next turn: a write was parked and the Model follows what Home Assistant holds, or the
   * catalog changed.
   */
  reread: boolean;
  /** What the config was last read from: a turn that finds any of it changed reads the config again. */
  configFrom: ConfigFrom;
  /** Whether Home Assistant had the overrides sensor at the last turn: while it is unread, the port writes it nothing. */
  overrides: OverridesRead['kind'];
  /** The switch sends whose target moved before they landed, each still on its way for a while: its landing is no press. */
  superseded: Readonly<Record<SwitchId, Superseded>>;
  /** Each bulb's last reported firmware; the config reads it, and the journal keeps it. */
  firmware: KnownFirmware;
  /** When a person's or a control's change last applied: sends shortly after go out at once ({@link actedNow}). */
  actedAt: Instant | undefined;
};

/**
 * Decoded whole at a start. Otherwise the kept Model; on the overrides sensor's first read after being unread, its
 * overlays and ranges replace the Model's. The sensor is read with the port's own waiting writes laid over it.
 */
function modelRead(state: AdapterState | undefined, input: HaInput, house: HouseView, reported: HouseView, firmware: KnownFirmware, now: Instant):
  { model: Model; from: ConfigFrom; overrides: OverridesRead } {
  const source = configSource(house, firmware);
  const overrides: OverridesRead = overridesRead(reported.state, house.catalog).kind === 'unread' ? { kind: 'unread' } : overridesRead(house.state, house.catalog);
  if (state === undefined || input.kind === 'started') return { ...decodeModelFrom(source, house.catalog), overrides };
  const again = input.kind === 'helper changed' || input.kind === 'reconnected' || state.reread || configMoved(state.configFrom, source);
  const { model, from } = again ? reread(state.model, source, house.catalog, now) : { model: state.model, from: state.configFrom };
  return { model: overrides.kind === 'read' && state.overrides === 'unread' ? { ...model, ...overrides.overrides } : model, from, overrides };
}

function reread(model: Model, source: ConfigSource, catalog: Catalog, now: Instant): { model: Model; from: ConfigFrom } {
  const { read, from } = readConfig(source, catalog);
  return { model: update(model, { kind: 'configChanged', ...read, at: now }), from };
}

/**
 * At a start, only what the journal held: the beliefs (so a restart sends nothing a bulb already shows), the share
 * they were sent under, and the firmware the bulbs last reported, with any heard since.
 */
export type Kept = { kind: 'running'; state: AdapterState } | ({ kind: 'starting' } & JournalRecord);

/** The next turn reads the config again, as after a helper change; a start reads it anyway. */
export function catalogChanged(kept: Kept): Kept {
  return kept.kind === 'running' ? { kind: 'running', state: { ...kept.state, reread: true } } : kept;
}

/**
 * Undefined when the report changes nothing; a report naming no firmware keeps the last one heard (a bulb out of
 * reach is still the bulb it was). The config reads the firmware, so the next turn reads it again (`configMoved`).
 */
export function firmwareReported(kept: Kept, bulb: BulbId, report: FirmwareReport): Kept | undefined {
  const known = keptFirmware(kept);
  if (report.kind === 'not reported' || known[bulb] === report.firmware) return undefined;
  const firmware: KnownFirmware = { ...known, [bulb]: report.firmware };
  return kept.kind === 'running' ? { kind: 'running', state: { ...kept.state, firmware } } : { ...kept, firmware };
}

export function keptFirmware(kept: Kept): KnownFirmware {
  return kept.kind === 'running' ? kept.state.firmware : kept.firmware;
}

export function keptConfig(kept: Kept, house: HouseView): Config {
  return kept.kind === 'running' ? kept.state.model.config : decodeConfig(configSource(house, kept.firmware), house.catalog);
}

/**
 * Bulbs run no turn: they report at every step of a fade and of the candle's flicker. A config switch's change of
 * power does, and its turn reads it against the look just before, so a press is told from our send without a clock
 * (`switchPressed`, reconcile.ts).
 */
export function wantsTurn(kept: Kept, entity: string, state: EntityState | undefined): boolean {
  if (kept.kind !== 'running') return false;
  const { configFrom, outbox, model, observed } = kept.state, plug = toSwitchId(entity);
  return readsConfig(configFrom, entity) || entity === PLANTS_ALL_OFF
    || outbox.some(({ write }) => write.kind === 'sensor' && write.write.entity === entity)
    || (model.config.switches[plug] !== undefined && observedSwitch(state) !== observed.switches[plug]);
}

/** Before its outputs are made: `state.beliefs` are those before any send ({@link afterOutputs}). */
export type Turn = {
  state: AdapterState; outputs: Output[]; sends: readonly Sending[]; now: Instant; nextChange: Instant | undefined;
  /** When the first bulb send held for the least gap between sends is due (`MIN_GAP`, reconcile.ts). */
  heldUntil: Instant | undefined;
  dropped: string | undefined;
  /** For the host's error log: the input dropped, and each problem found with the house, said once when first found. */
  errors: readonly string[];
  /** The outputs, by their place, after which the journal is saved: each bulb's publish, so a crash loses no send. */
  journalled: readonly number[];
  /** The bulbs this turn parked for their silence (`unheard`, reconcile.ts), before any send: each is said once, as a send's park is. */
  silenced: readonly BulbId[];
  /** The bulbs whose own topic was heard this run: each send to one is owed its answer (`nextAnswerDue`, reconcile.ts). */
  listened: readonly BulbId[];
  /** The outbox's writes the turn makes, each with its output's place. */
  writing: readonly { entry: Entry; output: number }[];
};

/** `carriedBy` indexes the turn's outputs: a bulb's publishes, or a switch's call. */
export type Sending = { send: Send; carriedBy: readonly number[] };

/**
 * A turn once its outputs have gone: the state to keep, when to be woken (the lighting's next change, a held bulb
 * send's due time, or a failed send's, an open switch send's or a write's retry when that comes first), the bulbs
 * given up on, each reported once, and the writes parked, each warned of once. A send settling asks for no wake of its own: the next minute's tick
 * looks again, as today's scripts did, and a wake seconds after every send would move the house's clock under the
 * harness's checkpoints.
 */
export type Settled = {
  state: AdapterState; wakeAt: Instant | undefined; parked: readonly BulbId[]; notes: readonly string[]; warnings: readonly string[];
};

/**
 * The turn once its first `failed.length` outputs have gone, `failed` saying which of them failed. A send whose
 * outputs have all gone is believed by how they went; one with an output still to go is not yet believed, so beliefs
 * saved part-way through a turn hold only what was sent.
 */
export function afterOutputs(turn: Turn, failed: readonly boolean[]): Settled {
  let beliefs = turn.state.beliefs;
  const tried = new Map(turn.writing.map(({ entry, output }): [Entry, Tried] =>
    [entry, output >= failed.length ? 'not made' : failed[output] === true ? 'refused' : 'taken']));
  const { outbox, parked: stopped } = afterTries(turn.state.outbox, tried, turn.now);
  for (const { send, carriedBy } of turn.sends) {
    // A bulb's send no output carries (the catalog gives the bulb no topic) was never made, so nothing is believed of it.
    if (carriedBy.some(index => index >= failed.length) || (send.kind !== 'switch' && carriedBy.length === 0)) continue;
    const lost = carriedBy.flatMap(index => {
      const output = turn.outputs[index];
      return failed[index] === true && output !== undefined ? [output] : [];
    });
    beliefs = afterSend(beliefs, send, outcomeIn(send, lost), turn.now);
  }
  const wakeAt = [turn.nextChange, turn.heldUntil, nextRetry(beliefs, turn.now), nextTry(outbox, turn.now),
    nextAnswerDue(beliefs, new Set(turn.listened), turn.now)].reduce<Instant | undefined>((first, at) =>
    at === undefined || (first !== undefined && first <= at) ? first : at, undefined);
  const parked = [...turn.silenced, ...newlyParked(turn.state.beliefs, beliefs)];
  // A bulb given up on is most often switched off at the wall: said once, for the host's info log (owner, 2026-11-20).
  const notes = [...parked.map(bulb => `lighting: ${bulb} is parked: it does not take what it is sent; left until it comes back on or its light changes`),
    ...newlyParkedSwitches(turn.state.beliefs, beliefs).map(plug =>
      `lighting: ${plug} is parked: Home Assistant did not report it switched after ${MAX_ATTEMPTS} sends; left until its target changes or Home Assistant is back`)];
  const warnings = stopped.map(entry =>
    `lighting: ${targetOf(entry.write)} is parked: Home Assistant refused it ${MAX_ATTEMPTS} times; the lighting follows what Home Assistant holds until it is written anew, changes, or Home Assistant is back`);
  return { state: { ...turn.state, beliefs, outbox, reread: turn.state.reread || stopped.length > 0 }, wakeAt, parked, notes, warnings };
}

/** How a send went, from its outputs that failed: a switch's failed call is a failed send. */
function outcomeIn(send: Send, lost: readonly Output[]): Outcome {
  if (send.kind === 'switch') return lost.length === 0 ? 'sent' : 'failed';
  return outcomeOf(send, lost.flatMap(output => output.kind === 'publish' ? [output.publish] : []));
}

/**
 * Pure but for the house it is handed, whose `now` is the clock. Every input applies the clock first, then its own
 * messages, in order; an input that cannot be read is dropped and the turn goes on with the clock. The turn acts on,
 * writes and sends only its share of the house (spec 5.4); the rest follows the store the old scripts write.
 */
export function handleInput(kept: Kept, reported: HouseView, input: HaInput, given: RoomsGiven): Turn {
  const state = kept.kind === 'running' ? kept.state : undefined;
  const now = toInstant(timestamp(reported.now));
  // The house as it will be once the writes still waiting land, so a read of the helpers keeps them.
  // A reconnect unparks every parked write, as it does every bulb.
  const landed = settled(state?.outbox ?? [], reported), waiting = input.kind === 'reconnected' ? unparkedWrites(landed, now) : landed;
  const house = withWaiting(reported, waiting), firmware = keptFirmware(kept);
  const { model: decoded, from: configFrom, overrides } = modelRead(state, input, house, reported, firmware, now);
  const share = shareOf(given, given.kind === 'listed' ? portSwitchesOn(house.state, given.rooms) : new Set());
  const before = followingSensor(decoded, overrides, share);
  // The clock runs first, and the input is read against what it leaves: a reset at this instant is already applied.
  const clocked = update(before, { kind: 'clock', now });
  const taken = takenOver(kept.kind === 'running' ? kept.state.share : kept.share, share, clocked.config);
  // Changes since the last turn that no send of ours explains; a plug's own button is pressed before the input.
  // A room handed over since was the old scripts' meanwhile, and is taken as found. A switch send of ours whose target
  // moved before it landed may land late, within its window: no press. A plant light found changed at a start or
  // reconnect is put right, not held (spec 3.7.5); a lighting switch's change stays a press.
  const seen = decodeObserved(house.state, clocked.config);
  const lookedAfresh = input.kind === 'started' || input.kind === 'reconnected';
  const changed = state === undefined ? [] : unexplained(state.observed, seen, state.beliefs)
    .filter(change => change.kind === 'switch pressed'
      ? !taken.switches.includes(change.switch) && !landedLate(state.superseded[change.switch], change.power, now)
        && !(lookedAfresh && clocked.config.switches[change.switch]?.kind === 'plant light')
      : !taken.bulbs.includes(change.bulb));
  let inputMessages: Msg[] = [], dropped: string | undefined, saved: StoreSave | undefined;
  try {
    inputMessages = [...messages(input, clocked, now, house), ...rangeDefaultsMessages(input, house, now)];
    saved = storeSaveIn(input, house, clocked);
  } catch (error) {
    if (!(error instanceof ParseError)) throw error;
    dropped = `${input.kind}: ${error.message}`;
  }
  // The all-off control, read against the Model before the clock: a hold the clock releases this turn, whose off to the
  // control is still to be written, is not read as a new on. Read whether the input read or was dropped.
  const allOffRead = plantsAllOffMessages(house, before.plantOverrides.allOff !== undefined, clocked.config, now);
  const own = [...unexplainedMessages(changed, now), ...allOffRead, ...inputMessages].flatMap(msg => {
    const part = ownPart(share, msg, clocked.config);
    return part === undefined ? [] : [part];
  });
  // A block light's save is written as it is, and goes through `update` as the config the helpers will hold once it
  // lands, so the lamps move in this turn and not on the echo.
  const light = saved?.target.kind === 'block light' && drives(share, saved.target.scope === 'house' ? undefined : saved.target.scope)
    ? saved.target : undefined;
  const configWrite = saved === undefined || light === undefined ? undefined : configStoreWrite(light, saved.change, house);
  const messaged = own.reduce(update, clocked);
  const model = saved === undefined || light === undefined || configWrite === undefined ? messaged
    : update(messaged, blockLightRead(light, saved.change, configWrite, messaged, house, firmware, now));
  const writes: Write[] = [];
  const lighting = lightingState(model, now);
  const view = dashboardView(model, lighting, now);
  const written = modelWrites(before, model, house, reported, now, share, view.plantSwitchOff);
  // An unread sensor is not an empty one: no write of it, which would delete what Home Assistant has yet to load.
  if (written.sensor !== undefined && overrides.kind === 'read') writes.push({ kind: 'sensor', write: written.sensor });
  for (const write of written.helpers) writes.push({ kind: 'helper', write });
  for (const write of written.stores) writes.push({ kind: 'store', write });
  if (configWrite !== undefined) writes.push({ kind: 'store', write: configWrite });

  const previous = state === undefined || input.kind === 'started' ? undefined : state.view;
  const sync = controlRows(model, house);
  // The dashboard is the old scripts' to show while some room is still theirs.
  if (share.kind === 'house') {
    for (const write of dashboardWrites(previous, view, sync, house)) writes.push({ kind: 'dashboard', write });
    for (const write of uiSyncWrites(house, previous === undefined)) writes.push({ kind: 'dashboard', write });
  }
  // The all-off control is the port's to mirror whatever the share: the old scripts do not know it.
  const allOffWrite = plantsAllOffWrite(view, house);
  if (allOffWrite !== undefined) writes.push({ kind: 'dashboard', write: allOffWrite });
  const { outbox, held } = heldForStore(queued(waiting, writes, now), reported, now), due = dueAt(outbox, now)
    .filter(entry => !awaitsEcho(entry, reported, share) && (entry.write.kind !== 'sensor' || overrides.kind === 'read'));
  const outputs: Output[] = due.map(entry => outputOf(entry, reported, share));
  const writing = due.map((entry, output) => ({ entry, output }));

  let beliefs = kept.kind === 'running' ? kept.state.beliefs : kept.beliefs;
  const startBeliefs = beliefs, listened = entriesOf(reported.heard ?? {}).map(([bulb]) => bulb);
  // Home Assistant back, or a start, unparks: a park the journal kept does not outlive a restart.
  if (input.kind === 'reconnected' || input.kind === 'started') beliefs = unparked(beliefs);
  // What the port sent a room before it was handed over says nothing: the old scripts drove it meanwhile.
  beliefs = switchesForgotten(forgotten(beliefs, taken.bulbs), taken.switches);
  const observed = decodeObserved(house.state, model.config);
  if (input.kind === 'state changed') {
    const reported = reportedBulbs(input.entities, model.config);
    beliefs = state === undefined ? forgotten(beliefs, reported) : reportedChanged(beliefs, state.observed, observed, reported);
  }
  // A bulb's own announce is its power-up, which a report from on to on hides: back on, parked or not (closeout r2 A3).
  beliefs = backOn(beliefs, changed.flatMap(change => change.kind === 'bulb back on' ? [change.bulb] : []));
  // An announce is sent once Zigbee2MQTT's republish of the bulb's cached report is past (ANNOUNCE_HOLD, reconcile.ts).
  if (input.kind === 'bulb announced') beliefs = backOn(beliefs, [input.bulb], toInstant(now + ANNOUNCE_HOLD));
  // A send the bulb never answered on its own topic failed, whatever its report, maybe a cache, shows (2026-12-19).
  const beforeSilence = beliefs;
  beliefs = unheard(beliefs, reported.heard ?? {}, now);
  const silenced = newlyParked(beforeSilence, beliefs);
  beliefs = holdsKept(startBeliefs, beliefs, now);
  const superseded = supersededAfter(state === undefined ? {} : state.superseded, beliefs, observed, lighting.switches, now);
  beliefs = switchesSeen(beliefs, observed, lighting.switches);
  // A person's or a control's change: the turn's messages, or a block light's save, which moves the lamps with none.
  const actedAt = own.length > 0 || configWrite !== undefined ? now : state?.actedAt;
  const { sends, heldUntil } = nextPlan(actedNow(sharedLighting(lighting, model.config, share), actedAt, now), model.config, observed,
    beliefs, now);
  const topics = bulbTopics(house.catalog), groups = bulbGroups(house.catalog);
  const topicless = entriesOf(model.config.lamps).flatMap(([, lamp]) => lamp.bulbs.flatMap(({ bulb }) => topics[bulb] === undefined ? [bulb] : []));
  const errors = [
    ...dropped === undefined ? [] : [`lighting: ${input.kind}: ${dropped}; dropped`],
    ...state?.observed.bridge !== 'unknown' && observed.bridge === 'unknown'
      ? [`lighting: Home Assistant has no ${BRIDGE_SENSOR}; Zigbee2MQTT's connection is unknown, and the bulbs are sent as if it were up`] : [],
    ...topicless.filter(bulb => state?.topicless.includes(bulb) !== true).map(bulb => `lighting: the catalog gives ${bulb} no topic; it is sent nothing`),
    // Found when the last turn's Model held no such setting for it: at the first turn, a relabel, or the sensor's first read.
    ...plantLightsWithLightingSettings(model).filter(plug => state === undefined || !plantLightsWithLightingSettings(state.model).includes(plug))
      .map(plug => `lighting: ${plug} is a plant light; its saved range rule or switch overlay is ignored`),
    ...held.map(entry => `lighting: Home Assistant has no ${targetOf(entry.write)}; the write to it waits until it does`),
    // A start refuses such a room (src/main.ts); a host started over one says it once, at its start.
    ...given.kind === 'listed' && (state === undefined || input.kind === 'started') && portSwitchesMissing(house.state, given.rooms).length > 0
      ? [`lighting: ${noPortSwitch(portSwitchesMissing(house.state, given.rooms))}`] : [],
  ];
  const sent = publishes(sends, topics, groups, inDoubt(beliefs)), first = outputs.length, sending: Sending[] = [];
  for (const publish of sent) outputs.push({ kind: 'publish', publish });
  for (const send of sends) {
    if (send.kind === 'switch') {
      sending.push({ send, carriedBy: [outputs.length] });
      outputs.push({ kind: 'switch', switch: send.switch, power: send.power });
    } else {
      sending.push({ send, carriedBy: sent.flatMap((publish, index) => carries(send, publish, topics, groups) ? [first + index] : []) });
    }
  }
  const journalled = outputs.flatMap((output, index) => output.kind === 'publish' ? [index] : []);
  const next: AdapterState = {
    model, beliefs, view, observed, outbox, reread: false, share, topicless, configFrom, overrides: overrides.kind, superseded, firmware, actedAt,
  };
  return { state: next, outputs, sends: sending, now, nextChange: nextChange(model, now), heldUntil, dropped, errors, journalled, writing, silenced, listened };
}

/** Plant lights holding a range rule or a lighting switch overlay, both ignored for them (spec 3.7.4). */
function plantLightsWithLightingSettings(model: Model): SwitchId[] {
  return entriesOf(model.config.switches).flatMap(([plug, placed]) => placed.kind === 'plant light'
    && (model.switchRanges[plug] !== undefined || model.overlays.switches[plug] !== undefined) ? [plug] : []);
}

/**
 * The bulbs and switches the turn's share drives that the last one did not: the rooms whose port switch went from off
 * to on, or, at a start, those the journal's process did not drive. A switch that stays on is no handover, even when
 * its last change moves: Home Assistant started again.
 */
function takenOver(previous: Share, share: Share, config: Config): { bulbs: BulbId[]; switches: SwitchId[] } {
  const taken = (room: RoomId | undefined) => drives(share, room) && !drives(previous, room);
  return {
    bulbs: entriesOf(config.lamps).flatMap(([, lamp]) => taken(lamp.room) ? lamp.bulbs.map(bulb => bulb.bulb) : []),
    switches: entriesOf(config.switches).flatMap(([plug, settings]) => taken(settings.room) ? [plug] : []),
  };
}

/** Saved at a start and on a helper change, when both range helpers hold a range. */
function rangeDefaultsMessages(input: HaInput, house: HouseView, now: Instant): Msg[] {
  if (input.kind !== 'started' && input.kind !== 'helper changed') return [];
  const defaults = decodeRangeDefaults(house.state);
  return defaults === undefined ? [] : [{ kind: 'rangeDefaultsSaved', defaults, at: now }];
}

/** A block light's save as the config the helpers will hold once it lands; the profiles stay as the Model has them. */
function blockLightRead(light: BlockLight, change: LampProfileChange, write: StoreWrite, model: Model, house: HouseView,
  firmware: KnownFirmware, now: Instant): Msg {
  const states = blockLightSaved(house.state, light, write.text, change);
  const config = decodeConfig({ ...configSource(house, firmware), states }, house.catalog);
  return { kind: 'configChanged', config, lampProfiles: model.lampProfiles, switchProfiles: model.switchProfiles, at: now };
}

function controlRows(model: Model, house: HouseView): ControlRow[] {
  return uiRowsOf(house.catalog).flatMap(row => {
    const control = toDashboardControlId(row.source);
    return row.store !== undefined || model.config.controls[control] === undefined ? [] : [{ control, topics: row.topics }];
  });
}

/** The lighting state of the lamps and switches the share drives: the reconciler sends nothing to the rest. */
function sharedLighting(lighting: LightingState, config: Config, share: Share): LightingState {
  return {
    lamps: Object.fromEntries(entriesOf(lighting.lamps).filter(([lamp]) => drives(share, config.lamps[lamp]?.room))),
    switches: Object.fromEntries(entriesOf(lighting.switches).filter(([plug]) => drives(share, config.switches[plug]?.room))),
  };
}

/**
 * How long after a person's or a control's change its sends go out at once, past MIN_GAP. The window is house-wide, so
 * a room's fade step inside it goes out at once too; kept short, that is rare.
 */
const ACTED_WINDOW = 2;

/**
 * While a person's or a control's change is fresh, a running fade's step is sent at once; otherwise a remote press or
 * a dashboard change during the evening fade goes out over the rest of the step. The next step fades again from there.
 */
function actedNow(lighting: LightingState, actedAt: Instant | undefined, now: Instant): LightingState {
  if (actedAt === undefined || now - actedAt >= ACTED_WINDOW) return lighting;
  const lamps = { ...lighting.lamps };
  for (const [lamp, light] of entriesOf(lamps)) {
    if (light.power === 'on' && light.transition.kind === 'scheduled fade') lamps[lamp] = { ...light, transition: { kind: 'manual' } };
  }
  return { ...lighting, lamps };
}
