/**
 * The live process: Home Assistant's events into the host, the catalog read
 * at start and on every change, the journal kept in a file, the heartbeat.
 * The test harness does not come here; it runs `src/rpc.ts`.
 */
import { watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { mkdir, open, readFile, rename } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDeployedCatalog } from './adapter/codecs/catalog.ts';
import type { Catalog } from './adapter/codecs/catalog.ts';
import { HA_EVENTS, houseMirrorOf, houseView, stateChangedOf } from './adapter/codecs/house.ts';
import { decodeConfig } from './adapter/codecs/config.ts';
import { configSource } from './adapter/codecs/model.ts';
import { parseRooms } from './adapter/codecs/rooms.ts';
import type { HouseMirror } from './adapter/codecs/house.ts';
import { bridgeRunOf } from './adapter/codecs/inputs.ts';
import { BRIDGE_EVENT_TOPIC } from './adapter/codecs/bridge-event.ts';
import { announcedAsk, askCall, bulbStateTopics, DEVICES_TOPIC, FIRMWARE_ASK_GAP_MS, NO_FIRMWARE, parseDevices, unreportedAsks } from './adapter/codecs/firmware.ts';
import type { ZigbeeDevice } from './adapter/codecs/bridge-event.ts';
import type { KnownFirmware } from './adapter/codecs/firmware.ts';
import type { BulbId } from './domain/types/ids.ts';
import { toInstant } from './adapter/codecs/ids.ts';
import { bounded, HomeAssistantClient } from './adapter/ha-client.ts';
import type { JsonValue, ServiceCall } from './adapter/ha-client.ts';
import { heartbeatCall, timingCall } from './adapter/encode.ts';
import { lockJournal } from './journal-lock.ts';
import { refuseRoomsWithoutSwitch, refuseUnknownRooms, roomsGiven } from './adapter/live-rooms.ts';
import type { LiveRooms } from './adapter/live-rooms.ts';
import { Host } from './host.ts';
import type { Journal, Timer } from './host.ts';
import type { Instant } from './domain/types/time.ts';

/** What hearing the bulbs needs: the subscriptions, where a message goes, the firmware known, and asking a bulb. */
export type BulbsHeardIo = {
  subscribe(topic: string, heard: (payload: JsonValue | undefined) => void): Promise<void>;
  heard(bulb: BulbId, payload: JsonValue | undefined): void;
  known(): KnownFirmware;
  ask(call: ServiceCall): Promise<unknown>;
  wait(ms: number): Promise<void>;
  report(message: string): void;
};

/** Hearing the bulbs: told each catalog, each Zigbee2MQTT device list and each bridge event, as they come. */
export type BulbsHeard = {
  catalog(catalog: Catalog): Promise<void>;
  devices(payload: JsonValue | undefined): Promise<void>;
  announced(payload: JsonValue | undefined): void;
};

export async function main(argv = process.argv.slice(2)): Promise<void> {
  // First: a port started without its rooms must not touch anything.
  const given = roomsGiven(argv);
  const option = (name: string): string | undefined => {
    const index = argv.indexOf(name);
    if (index < 0) return undefined;
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${name}`);
    return value;
  };
  if (!argv.includes('--live')) throw new Error('The host runs live only (--live); the test harness runs src/rpc.ts');
  const configuration = option('--config');
  if (configuration === undefined) throw new Error('Live mode requires --config with the runtime catalog');
  const url = process.env.HA_URL, tokenFile = process.env.HA_TOKEN_FILE;
  if (url === undefined || tokenFile === undefined) throw new Error('Live mode requires HA_URL and an existing HA_TOKEN_FILE');
  // Watched before its first read, as fs.watch reports no change made before it was set up: a change until the start's
  // turn is queued is read once it is, and every later one at once.
  let started: Host | undefined, missed = false, hearing: BulbsHeard | undefined;
  const reload = reloading(configuration, read => {
    if (started === undefined) return;
    started.catalogChanged(read);
    void hearing?.catalog(read).catch(notSubscribed);
    started.accept({ kind: 'wake' });
    console.error('Runtime config reloaded.');
  }, message => console.error(message));
  const watcher = watchRuntimeCatalog(configuration, () => { if (started === undefined) missed = true; else reload(started.house()); });
  const opening = async () => {
    const catalog = await readRuntimeCatalog(configuration);
    const journal = resolve(option('--state') ?? '.runtime/journal.json'), unlock = await lockJournal(journal);
    const ha = await HomeAssistantClient.connect(url, await readFile(tokenFile, 'utf8'))
      .catch(async (error: unknown) => { await unlock(); throw error; });
    return { catalog, journal, unlock, ha };
  };
  const { catalog, journal, unlock, ha } = await opening().catch((error: unknown) => { watcher.close(); throw error; });
  const read = async () => houseMirrorOf(await ha.read());
  let stopHeartbeat = () => {};
  try {
    // Subscribed before the house is read, as Home Assistant hands an event only to the subscriptions live when it
    // fires: what comes before the host is open is held, and handed to it in order once it is.
    const held: ((host: Host) => void)[] = [];
    let opened: Host | undefined;
    const toHost = (step: (host: Host) => void) => { if (opened === undefined) held.push(step); else step(opened); };
    await ha.subscribe(HA_EVENTS.stateChanged, event => {
      const changed = stateChangedOf(event.data);
      toHost(host => host.stateChanged(changed.entity, changed.state));
    });
    let reread = () => {};
    for (const event of HA_EVENTS.registries) await ha.subscribe(event, () => toHost(() => reread()));
    const mirror = await read(), clock = () => toInstant(Date.now() / 1000), warn = (message: string) => console.warn(message);
    if (given.kind === 'listed') {
      refuseUnknownRooms(given.rooms, decodeConfig(configSource(houseView(mirror, clock(), catalog), NO_FIRMWARE), catalog));
      refuseRoomsWithoutSwitch(given.rooms, mirror.state);
    }
    // The host bounds its own calls; the beat and the timing go through the same bound.
    const beats = bounded(ha, warn);
    const host = await Host.open({ ha, journal: fileJournal(journal), clock, log: console,
      timer, rooms: given, took: seconds => void beats.call(timingCall(seconds)).catch(() => undefined) }, mirror, catalog);
    // A registry change may move a lamp or a label the config is read from: the turn after the read takes it.
    reread = rereading(read, (house, startedAt) => { host.houseRead(house, startedAt); host.accept({ kind: 'wake' }); }, warn, clock, timer);
    opened = host;
    for (const step of held.splice(0)) step(host);
    const reconnect = rereading(read, (house, startedAt) => host.reconnected(house, startedAt), warn, clock, timer);
    ha.onConnection(connected => { if (connected) reconnect(); else host.disconnected(); });
    await ha.subscribe(HA_EVENTS.started, reconnect);
    // Home Assistant keeps the triggers only; every decision runs in this process.
    await ha.subscribe(HA_EVENTS.bridgeRun, event => { const run = bridgeRunOf(event.data); host.script(run.script, run.args); });
    // A bulb's own power-up, which its report hides when its wall power came back before Home Assistant saw it gone.
    await ha.subscribeMqtt(BRIDGE_EVENT_TOPIC, payload => { host.bridgeEvent(payload); hearing?.announced(payload); });
    // Each bulb's own state messages, for the firmware it reports, on the topics Zigbee2MQTT's device list names; before
    // the start, so a report on its way is read. A bulb whose firmware is not known is asked; the asks go through the
    // same bound as the beat.
    const heard = bulbsHeard({ subscribe: (topic, handler) => ha.subscribeMqtt(topic, handler), heard: (bulb, payload) => host.bulbReported(bulb, payload),
      // An empty --live-rooms sends nothing (README), so it asks no bulb either.
      known: () => host.firmware(), ask: call => given.kind === 'listed' && given.rooms.size === 0 ? Promise.resolve(undefined) : beats.call(call),
      wait: ms => new Promise(done => setTimeout(done, ms)),
      report: message => console.error(message) });
    hearing = heard;
    await heard.catalog(catalog);
    await ha.subscribeMqtt(DEVICES_TOPIC, payload => void heard.devices(payload).catch(notSubscribed));
    // Each beat names every room the port may drive as it stands: with the whole house, each room of the config's lamps.
    stopHeartbeat = startHeartbeat(() => host.liveRooms(), call => beats.call(call), message => console.error(message), HEARTBEAT_MS, () => host.paused());
    host.accept({ kind: 'started' });
    started = host;
    if (missed) reload(host.house());
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true; stopHeartbeat(); watcher.close(); await host.close(); await ha.close(); await unlock();
    };
    process.once('SIGINT', () => { void stop().then(() => process.exit()); });
    process.once('SIGTERM', () => { void stop().then(() => process.exit()); });
    console.error('Home Assistant host ready.');
  } catch (error) {
    stopHeartbeat(); watcher.close(); await ha.close(); await unlock();
    throw error;
  }
}

/**
 * Each call reads the catalog again, checked over the house it is given, and hands it to `accept`; one the check
 * refuses leaves the running catalog in use and is reported, once for as long as the file fails the same way. Only
 * the latest read is taken.
 */
export function reloading(path: string, accept: (catalog: Catalog) => void, report: (message: string) => void): (house: HouseMirror) => void {
  let revision = 0, refused: string | undefined;
  return house => {
    const current = ++revision;
    readRuntimeCatalog(path, house).then(catalog => {
      if (current !== revision) return;
      refused = undefined;
      accept(catalog);
    }, (error: unknown) => {
      const message = String(error);
      if (current !== revision || message === refused) return;
      refused = message;
      report(`Runtime config rejected; previous config retained: ${message}`);
    });
  };
}

/**
 * The runtime catalog, parsed in full and its config decoded over `house` (at load, before the house is read, over
 * none: the catalog's own), so a catalog the lighting would refuse at a turn never replaces the running one.
 */
export async function readRuntimeCatalog(path: string, house: HouseMirror = NO_HOUSE): Promise<Catalog> {
  const document: JsonValue = JSON.parse(await readFile(path, 'utf8'));
  const catalog = parseDeployedCatalog(document);
  decodeConfig(configSource({ state: house.state, rooms: parseRooms(house.areas), labels: house.labels ?? {}, timezone: house.timezone }, NO_FIRMWARE), catalog);
  return catalog;
}

/** A bulb's state topic that could not be subscribed to: logged; the bulb is taken for what was last heard of it. */
function notSubscribed(error: unknown): void {
  console.error(`lighting: a bulb's state topic was not subscribed to: ${error instanceof Error ? error.message : String(error)}`);
}

/** The house before it is read: no states and no registry. */
const NO_HOUSE: HouseMirror = { state: {}, areas: {} };

/** The catalog's file watched: `changed` at each change of it from now on. */
export function watchRuntimeCatalog(path: string, changed: () => void): FSWatcher {
  return watch(dirname(resolve(path)), (_event, filename) => { if (filename === basename(path)) changed(); });
}

/** The journal in a file: none before the first save; each save written whole and renamed into place. */
function fileJournal(path: string): Journal {
  return {
    async load() {
      try {
        return await readFile(path, 'utf8');
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
        throw error;
      }
    },
    async save(text) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const temporary = `${path}.tmp`, file = await open(temporary, 'w', 0o600);
      try { await file.writeFile(text); await file.sync(); } finally { await file.close(); }
      await rename(temporary, path);
    },
  };
}

/** Node's timer as the host's. */
const timer: Timer = (delayMs, wake) => { const handle = setTimeout(wake, delayMs); return () => clearTimeout(handle); };

/** The longest wait between two reads of the house that failed. */
const READ_RETRY_CAP_SECONDS = 60;

/**
 * A whole read of the house, handed to `land` with the instant it started. A read that fails (or a house that cannot
 * be mirrored) is reported and tried again on a backoff, 1 s doubling up to a minute, until one lands, so a host paused
 * for the read does not stay paused. Starting again drops a retry still waiting.
 */
export function rereading(read: () => Promise<HouseMirror>, land: (house: HouseMirror, startedAt: Instant) => void,
  report: (message: string) => void, clock: () => Instant, after: Timer): () => void {
  let round = 0, cancel = () => {};
  const attempt = (current: number, tries: number): void => {
    const startedAt = clock();
    read().then(house => { if (current === round) land(house, startedAt); }, (error: unknown) => {
      if (current !== round) return;
      const seconds = Math.min(READ_RETRY_CAP_SECONDS, 2 ** tries);
      report(`lighting: the house was not read (${error instanceof Error ? error.message : String(error)}); read again in ${seconds} s`);
      cancel = after(seconds * 1000, () => attempt(current, tries + 1));
    });
  };
  return () => { cancel(); round++; attempt(round, 0); };
}

/** How often the port beats; Home Assistant's watchdog treats 30 s without a beat as the port gone. */
export const HEARTBEAT_MS = 10_000;
/**
 * Subscribing to the state topic of every catalog bulb Zigbee2MQTT lists, each topic once, a bulb a reloaded catalog or
 * a new device list adds from then on; each message is handed to `heard` with the bulb its topic names now. A device
 * list that does not read leaves the last one. A topic whose subscription fails is reported and tried again after
 * `SUBSCRIBE_RETRY_MS`, or sooner at the next catalog or device list. Each bulb whose firmware is not known is asked for its state once this start, as soon as its
 * topic's subscription is confirmed (asked sooner, its reply would be lost), and once more each time it announces
 * itself while still not known (`unreportedAsks`, `announcedAsk`); the asks go out one at a time,
 * `FIRMWARE_ASK_GAP_MS` apart, and one whose bulb reported meanwhile is not sent.
 */
/** The pause before a failed state-topic subscription is tried again. */
export const SUBSCRIBE_RETRY_MS = 30_000;

export function bulbsHeard(io: BulbsHeardIo): BulbsHeard {
  let catalog: Catalog | undefined, devices: readonly ZigbeeDevice[] = [], routes: Readonly<Record<string, BulbId>> = {};
  const subscribed = new Set<string>(), subscribing = new Map<string, Promise<void>>(), asked = new Set<BulbId>(), waiting: BulbId[] = [];
  let retrying = false;
  /** The routes whose topics Home Assistant confirmed it forwards: a bulb is asked only on one, or its reply is lost. */
  const heardRoutes = () => Object.fromEntries(Object.entries(routes).filter(([topic]) => subscribed.has(topic)));
  /** A topic subscribed to once at a time; one that fails is reported and left to the next pass to try again. */
  const subscribe = (topic: string): Promise<void> => {
    const inFlight = subscribing.get(topic);
    if (inFlight !== undefined) return inFlight;
    const subscription = io.subscribe(topic, payload => {
      const bulb = routes[topic];
      if (bulb !== undefined) io.heard(bulb, payload);
    }).then(() => { subscribed.add(topic); }, (error: unknown) => {
      io.report(`lighting: subscribing to ${topic} failed: ${error instanceof Error ? error.message : String(error)}`);
      // Tried again after a pause, not only at the next catalog or device list, which may not come for days. One retry
      // at a time: the pass it runs tries every failed topic, so a timer per failure would multiply the attempts.
      if (!retrying) {
        retrying = true;
        void io.wait(SUBSCRIBE_RETRY_MS).then(() => { retrying = false; return route(); });
      }
    }).finally(() => subscribing.delete(topic));
    subscribing.set(topic, subscription);
    return subscription;
  };
  let asking = false;
  const send = async () => {
    if (asking) return;
    asking = true;
    for (let bulb = waiting.shift(); bulb !== undefined; bulb = waiting.shift()) {
      // The gap comes before each ask, the first included: Home Assistant confirms a subscription before its broker
      // subscription is made (FIRMWARE_ASK_GAP_MS), so an ask sent at once could be answered before anyone listens.
      await io.wait(FIRMWARE_ASK_GAP_MS);
      const ask = unreportedAsks(heardRoutes(), io.known()).find(unreported => unreported.bulb === bulb);
      if (ask === undefined) continue;
      await io.ask(askCall(ask)).catch((error: unknown) =>
        io.report(`lighting: asking ${ask.topic} for its firmware failed: ${error instanceof Error ? error.message : String(error)}`));
    }
    asking = false;
  };
  const queue = (bulbs: readonly BulbId[]) => { waiting.push(...bulbs); void send(); };
  const route = async () => {
    routes = catalog === undefined ? {} : bulbStateTopics(catalog, devices);
    for (const topic of Object.keys(routes)) if (!subscribed.has(topic)) await subscribe(topic);
    const fresh = unreportedAsks(heardRoutes(), io.known()).map(ask => ask.bulb).filter(bulb => !asked.has(bulb));
    for (const bulb of fresh) asked.add(bulb);
    queue(fresh);
  };
  return {
    async catalog(next) { catalog = next; await route(); },
    async devices(payload) {
      const read = parseDevices(payload);
      if (read === undefined) return;
      devices = read;
      await route();
    },
    announced(payload) {
      const ask = announcedAsk(payload, heardRoutes(), io.known());
      if (ask !== undefined) queue([ask.bulb]);
    },
  };
}

/**
 * Beat now and every `intervalMs` until the answer is called, naming the rooms `live` gives at each beat, but not while `paused` (the host waits for Home
 * Assistant), so the watchdog sees the port stall. A failed beat is reported and the next one still goes.
 */
export function startHeartbeat(live: () => LiveRooms, send: (call: ServiceCall) => Promise<unknown>, report: (message: string) => void,
  intervalMs = HEARTBEAT_MS, paused: () => boolean = () => false): () => void {
  const beat = () => {
    if (paused()) return;
    const call = heartbeatCall(live(), Date.now());
    if (call !== undefined) void send(call).catch(error => report(`Heartbeat not sent: ${error instanceof Error ? error.message : String(error)}`));
  };
  beat();
  const timer = setInterval(beat, intervalMs);
  return () => clearInterval(timer);
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  void main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
