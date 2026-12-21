/**
 * Zigbee2MQTT's bridge events, as Home Assistant's `mqtt/subscribe` forwards them (closeout r2 A3). A bulb announces
 * itself when it powers up, its wall power back, whether or not Home Assistant ever saw it unavailable; the announce
 * names the device by its friendly name and its IEEE address, and a bulb's command topic reaches it by either
 * ({@link addresses}). Read leniently: anything that is no announce of a bulb the catalog gives a topic is none, never
 * an error.
 */
import type { BulbId } from '../../domain/types/ids.ts';
import { entriesOf } from '../../domain/types/ids.ts';
import type { JsonValue } from '../ha-client.ts';
import type { Catalog } from './catalog.ts';
import { bulbTopics } from './config.ts';
import type { MqttTopic } from './ids.ts';
import { ZIGBEE2MQTT_BASE } from './ids.ts';
import { isObject } from './parse.ts';

/** The topic Zigbee2MQTT publishes its bridge's events on. */
export const BRIDGE_EVENT_TOPIC = `${ZIGBEE2MQTT_BASE}/bridge/event`;

/** A device as Zigbee2MQTT knows it: its IEEE address and the friendly name its state is published under. */
export type ZigbeeDevice = { address: string; name: string };

/**
 * Does a command topic's device name, `addressed`, reach the device? Zigbee2MQTT takes a command for a device by its
 * friendly name or by its IEEE address; the house's catalog uses the address, which is never the name it announces or
 * publishes its state under unless the device was never named (2026-12-20, the living room's desk ceiling).
 */
export function addresses(addressed: string, device: ZigbeeDevice): boolean {
  return addressed === device.name || addressed === device.address;
}

/** The device a bridge event announces; none for a payload that is no text, no JSON, another event, or no name and address. */
function announcedDevice(payload: JsonValue | undefined): ZigbeeDevice | undefined {
  const event = typeof payload === 'string' ? jsonOf(payload) : undefined;
  if (!isObject(event) || event.type !== 'device_announce' || !isObject(event.data)) return undefined;
  const name = event.data.friendly_name, address = event.data.ieee_address;
  return typeof name === 'string' && name !== '' && typeof address === 'string' && address !== '' ? { address, name } : undefined;
}

/** JSON text read; none for text that is no JSON. */
export function jsonOf(text: string): JsonValue | undefined {
  try {
    return JSON.parse(text) as JsonValue;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/**
 * The bulb a bridge event announces: its payload, JSON text, is `{type: 'device_announce', data: {friendly_name,
 * ieee_address}}`, and the bulb is the one whose command topic addresses that device. None for a payload that is no
 * text, no JSON or another event, or for a device the catalog gives no bulb topic.
 */
export function announcedBulb(payload: JsonValue | undefined, catalog: Catalog): BulbId | undefined {
  const device = announcedDevice(payload);
  if (device === undefined) return undefined;
  const found = entriesOf(bulbTopics(catalog)).find(([, topic]) => {
    const addressed = friendlyName(topic);
    return addressed !== undefined && addresses(addressed, device);
  });
  return found === undefined ? undefined : found[0];
}

/** The friendly name a bulb's topic reaches it by: the topic under the base, its command suffix dropped; none outside the base. */
export function friendlyName(topic: MqttTopic): string | undefined {
  const base = `${ZIGBEE2MQTT_BASE}/`, command = '/set';
  if (!topic.startsWith(base)) return undefined;
  const name = topic.slice(base.length);
  return name.endsWith(command) ? name.slice(0, -command.length) : name;
}

/** The friendly name of the device a bridge event announces; none for a payload that is no announce. */
export function announcedName(payload: JsonValue | undefined): string | undefined {
  const device = announcedDevice(payload);
  return device === undefined ? undefined : device.name;
}
