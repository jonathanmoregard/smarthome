/**
 * Which firmware each bulb runs, read from what the bulb reports: the OTA file version Zigbee2MQTT keeps for it and
 * publishes in every state message on the bulb's own topic (`update.installed_version`), as Home Assistant's
 * `mqtt/subscribe` forwards it. Our candle builds carry file versions of their own family, `0x1940CAxx` (Innr's
 * builds are not in it), so a newly flashed bulb runs the candle with no hand mark anywhere.
 *
 * Not Home Assistant's `update.*` entities: Zigbee2MQTT gives the RB 282 C no OTA support, so Home Assistant has no
 * update entity for any candle bulb. Not the device's `software_build_id` either, which is no file version.
 *
 * Three readings, parsed here once: the candle, stock, or not reported. A message with no file version in it (none
 * at all, or Zigbee2MQTT's `-1` for a device it never checked) reports nothing, and what was last heard of the bulb
 * stands (`firmwareReported`, loop.ts): a bulb switched off at the wall stops reporting, and is still the bulb it was.
 *
 * A bulb's state topic is its Zigbee2MQTT friendly name. The catalog's command topic may address the bulb by its IEEE
 * address instead, which Zigbee2MQTT takes for a command but never publishes state under, so the name is looked up in
 * Zigbee2MQTT's device list (`bridge/devices`), never spelled from the command topic.
 */
import type { BulbId } from '../../domain/types/ids.ts';
import { entriesOf } from '../../domain/types/ids.ts';
import type { Firmware } from '../../domain/types/light.ts';
import type { JsonValue, ServiceCall } from '../ha-client.ts';
import { mqttPublishCall } from '../encode.ts';
import type { Catalog } from './catalog.ts';
import { announcedName, friendlyName, jsonOf } from './bridge-event.ts';
import { ZIGBEE2MQTT_BASE, toMqttTopic } from './ids.ts';
import { isObject } from './parse.ts';

/** What one message on a bulb's topic says of its firmware: the candle or stock, or nothing. */
export type FirmwareReport = { kind: 'reported'; firmware: Firmware } | { kind: 'not reported' };

/** A state message's text read for its file version: the candle or stock, or nothing for a message that names none. */
export function firmwareOfMessage(payload: JsonValue | undefined): FirmwareReport {
  const message = typeof payload === 'string' ? jsonOf(payload) : undefined;
  const update = isObject(message) ? message.update : undefined;
  const version = isObject(update) ? fileVersionOf(update.installed_version) : undefined;
  return version === undefined ? { kind: 'not reported' } : { kind: 'reported', firmware: firmwareOf(version) };
}

/** The high 24 bits every candle build's file version shares (`0x1940CA4D`, `0x1940CA4E`, `0x1940CA4F`, ...). */
const CANDLE_BUILDS = 0x1940CA;

/** The firmware each bulb last reported; a bulb never heard from is absent. */
export type KnownFirmware = Readonly<Record<BulbId, Firmware>>;

/** Nothing heard from any bulb yet. */
export const NO_FIRMWARE: KnownFirmware = {};

/** An OTA file version: a whole number, 0..0xFFFFFFFF. */
type FileVersion = number & { readonly fileVersion: unique symbol };

/** A file version, as a number or as its decimal digits; none for anything else, `-1` and out-of-range numbers included. */
function fileVersionOf(value: JsonValue | undefined): FileVersion | undefined {
  const number = typeof value === 'number' ? value : typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : undefined;
  if (number === undefined || !Number.isInteger(number) || number < 0 || number > 0xFFFFFFFF) return undefined;
  // Cast: checked just above; this is the one place a number becomes a file version.
  return number as FileVersion;
}

/** A candle build's version is in the candle family; every other version is stock. */
function firmwareOf(version: FileVersion): Firmware {
  return version >>> 8 === CANDLE_BUILDS ? 'candle' : 'stock';
}

/** A device Zigbee2MQTT lists: its IEEE address and the friendly name its state is published under. */
export type ZigbeeDevice = { address: string; name: string };

/** The topic Zigbee2MQTT publishes its device list on, retained. */
export const DEVICES_TOPIC = `${ZIGBEE2MQTT_BASE}/bridge/devices`;

/** Zigbee2MQTT's device list, from its text; a device without both an address and a name is skipped; none for a payload that is no list. */
export function parseDevices(payload: JsonValue | undefined): ZigbeeDevice[] | undefined {
  const devices = typeof payload === 'string' ? jsonOf(payload) : undefined;
  if (!Array.isArray(devices)) return undefined;
  return devices.flatMap(device => isObject(device) && typeof device.ieee_address === 'string' && typeof device.friendly_name === 'string'
    ? [{ address: device.ieee_address, name: device.friendly_name }] : []);
}

/**
 * Each catalog bulb's state topic, `zigbee2mqtt/<friendly name>`, with the bulb heard on it: the device its command
 * topic addresses, by friendly name or by IEEE address, as Zigbee2MQTT lists it. A bulb with no topic, or one the
 * list does not hold, is heard on none.
 */
export function bulbStateTopics(catalog: Catalog, devices: readonly ZigbeeDevice[]): Record<string, BulbId> {
  const placed = new Set(Object.values(catalog.members).flat());
  return Object.fromEntries(entriesOf(catalog.topics).flatMap(([bulb, command]) => {
    const addressed = placed.has(bulb) ? friendlyName(toMqttTopic(command)) : undefined;
    const device = addressed === undefined ? undefined : devices.find(known => known.name === addressed || known.address === addressed);
    return device === undefined ? [] : [[`${ZIGBEE2MQTT_BASE}/${device.name}`, bulb]];
  }));
}

/**
 * The wait before each ask for a bulb's state, the first included. Between asks it keeps a start's asks from reaching
 * the Zigbee network in a burst. Before the first it outlasts Home Assistant's subscribe debounce: HA acknowledges an
 * `mqtt/subscribe` at once but sends the broker SUBSCRIBE only after a cooldown (0.1 s, 0.5 s at its own start; HA
 * 2026.7 `mqtt/client.py` SUBSCRIBE_COOLDOWN / INITIAL_SUBSCRIBE_COOLDOWN), so an ask sent on the ack could be
 * answered before the broker forwards the bulb's topic, and the reply would be lost.
 */
export const FIRMWARE_ASK_GAP_MS = 1_000;

/** A bulb to ask for its state, and where the ask goes: its state topic's `/get`. */
export type FirmwareAsk = { bulb: BulbId; topic: string };

/** The ask as Home Assistant's `mqtt.publish` call: `{"state":""}`, which Zigbee2MQTT answers with the bulb's state. */
export function askCall(ask: FirmwareAsk): ServiceCall {
  return mqttPublishCall(ask.topic, JSON.stringify({ state: '' }), false);
}

/** The ask for the bulb a bridge event announces (it just powered up), if its firmware is still not known; none otherwise. */
export function announcedAsk(payload: JsonValue | undefined, routes: Readonly<Record<string, BulbId>>, known: KnownFirmware): FirmwareAsk | undefined {
  const name = announcedName(payload);
  return name === undefined ? undefined : unreportedAsks(routes, known).find(ask => ask.topic === `${ZIGBEE2MQTT_BASE}/${name}/get`);
}

/**
 * The bulbs heard on `routes` (state topic to bulb, `bulbStateTopics`) whose firmware is not known, each with its ask.
 * Zigbee2MQTT keeps no state message retained, so a bulb not yet heard from would stay stock until it next reports on
 * its own, which may be hours; asked, Zigbee2MQTT reads the bulb and publishes its state, file version included. A bulb
 * off at the wall answers nothing. A bulb never updated over the air reports no version (or `-1`), stays unknown and
 * is asked again each start: harmless.
 */
export function unreportedAsks(routes: Readonly<Record<string, BulbId>>, known: KnownFirmware): FirmwareAsk[] {
  return Object.entries(routes).flatMap(([topic, bulb]) => Object.hasOwn(known, bulb) ? [] : [{ bulb, topic: `${topic}/get` }]);
}
