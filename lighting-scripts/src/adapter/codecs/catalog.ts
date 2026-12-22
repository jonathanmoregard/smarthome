/**
 * The runtime catalog, parsed once at the edge: each logical lamp's physical
 * members, the effects, each member's MQTT topic and the remotes. `Catalog`
 * holds only the fields the lighting logic reads (the per-bulb `candle` flag is
 * not one: candle support comes from the reported firmware, `firmware.ts`). The
 * unparsed document is served byte for byte by the `effects_catalog` shim.
 *
 * `multicast`, `ui_rows` and `ui_discovery` stay lenient: a catalog mid-pairing
 * holds pending groups and rows, which their readers skip. Everything else raises
 * at load: a number in `topics` is better caught than published to topic `7`.
 */
import { ParseError, describe, isObject, object, requireArray, requireObject, requireString } from './parse.ts';
import type { JsonObject, JsonValue } from '../ha-client.ts';
import type { BulbId, Id, LampId, RemoteId } from '../../domain/types/ids.ts';
import type { CatalogEffectName, ModeName, RemoteSource } from './ids.ts';
import { toBulbId, toLampId, toModeName, toRemoteId, toRemoteSource } from './ids.ts';

/**
 * The channels an effect drives. The document's `renderer` is not parsed: the
 * bulbs run their effects themselves.
 */
export interface CatalogEffect {
  channels: string[];
}

function parseEffect(effect: JsonObject, context: string): CatalogEffect {
  return {
    channels: effect.channels === undefined ? [] : stringList(effect.channels, `${context}.channels`),
  };
}

/** Only the remote-adjustment strategy is read. */
export interface CatalogProcessor {
  /** Absent is legal: `resolution` defaults the strategy per processor name. */
  remote_adjustment: string | undefined;
}

function parseProcessor(processor: JsonObject, context: string): CatalogProcessor {
  return {
    remote_adjustment: processor.remote_adjustment === undefined
      ? undefined
      : requireString(processor, 'remote_adjustment', context),
  };
}

export interface CatalogRemote {
  device_id: RemoteId;
  source: RemoteSource;
}

function parseRemote(remote: JsonObject, context: string): CatalogRemote {
  return {
    device_id: toRemoteId(requireString(remote, 'device_id', context)),
    source: remoteSourceOf(requireString(remote, 'source', context), context),
  };
}

function remoteSourceOf(raw: string, context: string): RemoteSource {
  try {
    return toRemoteSource(raw);
  } catch (error) {
    if (error instanceof ParseError) throw new ParseError(`${context}.source: ${error.message}`);
    throw error;
  }
}

/**
 * The house's mode: the overlay a person turns on for the whole house. The catalog names it (`"mode": "<name>"`),
 * and every Home Assistant name for it is spelled from that name, here: its overlay's key and record target
 * (`mode:<name>`), its dashboard script, the automation that reads its switch, and the switch it mirrors to.
 */
export type HouseMode = { name: ModeName; script: string; switched: string; mirror: string };

function parseMode(raw: JsonValue, context: string): HouseMode {
  if (typeof raw !== 'string' || !/^[a-z0-9_]+$/.test(raw)) {
    throw new ParseError(`${context} must be a name of lower-case letters, digits and _, got ${describe(raw)}`);
  }
  return {
    name: toModeName(raw), script: `ls_${raw}_mode`, switched: `automation.lighting_schedule_${raw}_mode_switch`,
    mirror: `input_boolean.ls_${raw}_mode_mirror`,
  };
}

export interface Catalog {
  effects: Record<CatalogEffectName, CatalogEffect>;
  /** Logical lamp to its physical member entities. */
  members: Record<LampId, BulbId[]>;
  /** Group name to its member entities. */
  groups: Record<string, string[]>;
  /** Group entity to the members it stands in for, when packing commands. */
  baseline_groups: Record<string, string[]>;
  /** Member entity to its MQTT topic. */
  topics: Record<BulbId, string>;
  processors: Record<string, CatalogProcessor>;
  /** Room to the remote that controls it; spread into the gesture arguments. */
  remotes: Record<string, CatalogRemote>;
  /** Absent means "publish the built-in two choices", which is not the same as none. */
  ui_choices: string[] | undefined;
  /** Candidate multicast groups, filtered by `bulbGroups`. */
  multicast: JsonValue[];
  /** Proxy light rows, read leniently by {@link uiRowsOf}. */
  ui_rows: JsonValue[] | undefined;
  /** The discovered lights whose effect list is republished. */
  ui_discovery: DiscoveryRow[] | undefined;
  /** The house's mode; none in a catalog that names none (a test's), which a deployed catalog may not be. */
  mode: HouseMode | undefined;
}

/** The catalog a snapshot without one gets, so `Catalog` need not be optional. */
export function emptyCatalog(): Catalog {
  return {
    effects: {}, members: {}, groups: {}, baseline_groups: {}, topics: {},
    processors: {}, remotes: {}, ui_choices: undefined,
    multicast: [], ui_rows: undefined, ui_discovery: undefined, mode: undefined,
  };
}

/**
 * The catalog a live house runs on: as {@link parseCatalog}, and it must name its members, groups and effects, and
 * its mode, which a partial catalog (a test's, a single script's snapshot) may leave out.
 */
export function parseDeployedCatalog(document: JsonValue | undefined): Catalog {
  for (const key of ['members', 'groups', 'effects']) {
    const value = isObject(document) ? document[key] : undefined;
    if (!isObject(value)) throw new ParseError(`catalog.${key} must be an object: a deployed catalog names its ${key}`);
  }
  const catalog = parseCatalog(document);
  if (catalog.mode === undefined) throw new ParseError('catalog.mode must be the house mode\'s name: a deployed catalog names its mode');
  return catalog;
}

/** Raises on anything the lighting logic would mis-read; the lenient fields are named in the module comment. */
export function parseCatalog(document: JsonValue | undefined): Catalog {
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    throw new ParseError(`catalog must be an object, got ${describe(document)}`);
  }
  const at = 'catalog';
  // Nothing is required here, so the partial catalogs of tests and single-script snapshots parse;
  // `parseDeployedCatalog` checks a deployed one.
  return {
    effects: withoutRemovedEffects(recordMap(document, 'effects', at, parseEffect)),
    members: lampMembers(document, at),
    groups: stringListMap(document, 'groups', at),
    baseline_groups: stringListMap(document, 'baseline_groups', at),
    topics: stringMap(document, 'topics', at),
    processors: recordMap(document, 'processors', at, parseProcessor),
    remotes: recordMap(document, 'remotes', at, parseRemote),
    ui_choices: document.ui_choices === undefined
      ? undefined
      : stringList(document.ui_choices, `${at}.ui_choices`).filter(choice => !REMOVED_EFFECTS.has(choice)),
    multicast: valueList(document, 'multicast', at),
    ui_rows: document.ui_rows === undefined ? undefined : requireArray(document, 'ui_rows', at),
    ui_discovery: document.ui_discovery === undefined ? undefined : discoveryRows(requireArray(document, 'ui_discovery', at)),
    mode: document.mode === undefined ? undefined : parseMode(document.mode, `${at}.mode`),
  };
}

function withoutRemovedEffects<T>(effects: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(effects).filter(([name]) => !REMOVED_EFFECTS.has(name)));
}

function recordMap<T>(document: JsonObject, key: string, context: string,
  parse: (record: JsonObject, context: string) => T): Record<string, T> {
  if (document[key] === undefined) return {};
  const mapping = requireObject(document, key, context);
  return Object.fromEntries(Object.keys(mapping).map(name =>
    [name, parse(requireObject(mapping, name, `${context}.${key}`), `${context}.${key}.${name}`)]));
}

/**
 * Effects a catalog may list that the lamps do not run. Dropped here, once, so no
 * menu offers one; a saved profile that names one shows the lamp's normal light.
 */
const REMOVED_EFFECTS: ReadonlySet<string> = new Set(['Breathe', 'Colour loop']);

/**
 * Logical lamp to its physical members. A bulb belongs to at most one lamp:
 * two lamps naming the same bulb would send it two lights in one dispatch, so
 * shared membership is a configuration error, rejected here. A lamp that lists
 * one of its own bulbs twice still owns it alone.
 */
function lampMembers(document: JsonObject, context: string): Record<LampId, BulbId[]> {
  const members = stringListMap(document, 'members', context), owner = new Map<string, string>();
  for (const [lamp, bulbs] of Object.entries(members)) for (const bulb of bulbs) {
    const other = owner.get(bulb);
    if (other !== undefined && other !== lamp) {
      throw new ParseError(`${context}.members: bulb ${bulb} belongs to both ${other} and ${lamp}; a bulb belongs to at most one lamp`);
    }
    owner.set(bulb, lamp);
  }
  return Object.fromEntries(Object.entries(members).map(([lamp, bulbs]) => [toLampId(lamp), bulbs.map(toBulbId)]));
}

/** `{}` when the key is absent: to an iteration or a lookup, absent and empty are the same. */
function stringListMap(document: JsonObject, key: string, context: string): Record<string, string[]> {
  if (document[key] === undefined) return {};
  const mapping = requireObject(document, key, context);
  return Object.fromEntries(Object.entries(mapping).map(([name, value]) =>
    [name, stringList(value, `${context}.${key}.${name}`)]));
}

function stringMap(document: JsonObject, key: string, context: string): Record<string, string> {
  if (document[key] === undefined) return {};
  const mapping = requireObject(document, key, context);
  return Object.fromEntries(Object.keys(mapping).map(name =>
    [name, requireString(mapping, name, `${context}.${key}`)]));
}

function valueList(document: JsonObject, key: string, context: string): JsonValue[] {
  return document[key] === undefined ? [] : requireArray(document, key, context);
}

/** One discovery row of the catalog: its light, the unique id its config topic is named for, and the config. */
export type DiscoveryRow = { entity: string; uniqueId: string; config: JsonObject };

/** The discovery rows, leniently: a row with no entity, or whose config has no unique id, is passed over (mid-pairing). */
function discoveryRows(raw: readonly JsonValue[]): DiscoveryRow[] {
  return raw.flatMap(value => {
    const row = object(value), config = object(row.config), uniqueId = config.unique_id;
    return typeof row.entity === 'string' && typeof uniqueId === 'string' ? [{ entity: row.entity, uniqueId, config }] : [];
  });
}

/** A UI row of the catalog: the control's source, its proxy, its profile store (none for a live control), its members and topics. */
export type UiRow = {
  source: string; proxy: string | undefined; store: string | undefined; members: string[]; topics: Partial<Record<string, string>>;
};

export function uiRowsOf(catalog: Catalog): UiRow[] {
  return (catalog.ui_rows === undefined ? [] : catalog.ui_rows).flatMap(raw => {
    const row = object(raw);
    if (typeof row.source !== 'string') return [];
    const store = typeof row.store === 'string' && row.store !== '' ? row.store : undefined;
    const topics = Object.fromEntries(Object.entries(object(row.topics)).flatMap(([key, value]) =>
      typeof value === 'string' ? [[key, value]] : []));
    const proxy = typeof row.proxy === 'string' ? row.proxy : undefined;
    const members = Array.isArray(row.members) ? row.members.flatMap(member => typeof member === 'string' ? [member] : []) : [];
    return [{ source: row.source, proxy, store, members, topics }];
  });
}

function stringList(value: JsonValue | undefined, context: string): string[] {
  if (!Array.isArray(value)) throw new ParseError(`${context} must be an array of strings, got ${describe(value)}`);
  return value.map((entry, index) => {
    if (typeof entry !== 'string') {
      throw new ParseError(`${context}[${index}] must be a string, got ${describe(entry)}`);
    }
    return entry;
  });
}
