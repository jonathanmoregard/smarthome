import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCatalog } from '../../src/adapter/codecs/catalog.ts';
import { bulbStateTopics, DEVICES_TOPIC, FIRMWARE_ASK_GAP_MS, firmwareOfMessage, NO_FIRMWARE, parseDevices } from '../../src/adapter/codecs/firmware.ts';
import type { KnownFirmware } from '../../src/adapter/codecs/firmware.ts';
import type { JsonValue } from '../../src/adapter/ha-client.ts';
import type { BulbId } from '../../src/domain/types/ids.ts';
import { toBulbId } from '../../src/adapter/codecs/ids.ts';
import { bulbsHeard, SUBSCRIBE_RETRY_MS } from '../../src/main.ts';
import type { BulbsHeardIo } from '../../src/main.ts';

/**
 * Whether a bulb can run the candle comes from the OTA file version Zigbee2MQTT reports for it in the state messages
 * on the bulb's own topic (`update.installed_version`): our candle builds are the `0x1940CAxx` family, anything else is
 * stock, and a message that carries no version reports nothing, so what was last heard stands. A bulb's state topic is
 * its Zigbee2MQTT friendly name, which the catalog's command topic may not carry (it may address the bulb by its IEEE
 * address), so it is looked up in Zigbee2MQTT's device list.
 */

/** A bulb's state message as Zigbee2MQTT publishes it, its update block carrying `installed`. */
const stateWith = (installed: JsonValue): string =>
  JSON.stringify({ state: 'ON', brightness: 254, update: { installed_version: installed, latest_version: installed, state: 'idle' } });
/** Zigbee2MQTT's device list as it publishes it on `bridge/devices`: each device's IEEE address and friendly name. */
const deviceList = (devices: readonly [string, string][]): string =>
  JSON.stringify(devices.map(([ieee_address, friendly_name]) => ({ ieee_address, friendly_name, type: 'Router', definition: null })));

test('each of our candle builds, 0x1940CA4D, 0x1940CA4E and 0x1940CA4F, reports the candle firmware', () => {
  // Break: the family is matched on the whole version, or on the wrong bits, so a rebuild with a new low byte is stock.
  for (const version of [0x1940CA4D, 0x1940CA4E, 0x1940CA4F, 0x1940CA00, 0x1940CAFF]) {
    assert.deepEqual(firmwareOfMessage(stateWith(version)), { kind: 'reported', firmware: 'candle' }, version.toString(16));
  }
});

test("Innr's own builds, and any version outside the candle family, report stock", () => {
  // Break: any version at all is taken as the candle, or a neighbour of the family (one high byte off) is.
  for (const version of [0x10013000, 421672581, 422983301, 423900805, 0x1940CB4F, 0x1941CA4F, 0x0040CA4F, 0, 0xFFFFFFFF]) {
    assert.deepEqual(firmwareOfMessage(stateWith(version)), { kind: 'reported', firmware: 'stock' }, version.toString(16));
  }
});

test('a version given as decimal text is read as the number it names', () => {
  assert.deepEqual(firmwareOfMessage(stateWith('423676495')), { kind: 'reported', firmware: 'candle' });
  assert.deepEqual(firmwareOfMessage(stateWith('423900805')), { kind: 'reported', firmware: 'stock' });
});

test('no version, or no file version, reports nothing: never a stock that would end a known candle', () => {
  // Break: a message with no version, or Zigbee2MQTT's -1 for a device it never checked, reads as stock, so a candle
  // bulb's every plain report takes its candle away.
  const nothing = { kind: 'not reported' };
  for (const version of [-1, 0x100000000, 423676495.5, '', '0x1940CA4F', '-1', ' 423676495', 'candle', true, null, [], {}]) {
    assert.deepEqual(firmwareOfMessage(stateWith(version)), nothing, JSON.stringify(version));
  }
  assert.deepEqual(firmwareOfMessage(JSON.stringify({ state: 'ON', brightness: 254 })), nothing, 'no update block');
  assert.deepEqual(firmwareOfMessage(JSON.stringify({ state: 'ON', update: { state: 'idle' } })), nothing, 'no installed version');
  assert.deepEqual(firmwareOfMessage(JSON.stringify({ state: 'ON', update: 'idle' })), nothing, 'an update that is no object');
  assert.deepEqual(firmwareOfMessage('{"update": {"installed_version": 423676495'), nothing, 'not JSON');
  assert.deepEqual(firmwareOfMessage('offline'), nothing, 'text that is no JSON object');
  assert.deepEqual(firmwareOfMessage(JSON.stringify([1])), nothing, 'a list');
  assert.deepEqual(firmwareOfMessage(undefined), nothing, 'no payload');
  assert.deepEqual(firmwareOfMessage({ update: { installed_version: 423676495 } }), nothing, 'an object, not its text');
});

test("a bulb is heard on its Zigbee2MQTT friendly name's topic, whether the catalog addresses it by that name or by its IEEE address", () => {
  // Break: the state topic is the catalog's command topic less `/set`, so a bulb the catalog reaches by its IEEE address
  // but Zigbee2MQTT names otherwise (live: four of the candle bulbs) is never heard.
  const catalog = parseCatalog({
    members: { 'light.desk': ['light.desk_1'], 'light.hall': ['light.hall_1', 'light.hall_2'], 'light.loft': ['light.loft_1'] },
    topics: { 'light.desk_1': 'zigbee2mqtt/0x00000000000000d1/set', 'light.hall_1': 'zigbee2mqtt/Hall lamp 1/set',
      'light.hall_2': 'zigbee2mqtt/0x00000000000000d2', 'light.loft_1': 'zigbee2mqtt/0x00000000000000d3/set', 'light.group': 'zigbee2mqtt/fx/set' },
  });
  const devices = parseDevices(deviceList([['0x00000000000000d1', 'Desk lamp'], ['0x00000000000000d4', 'Hall lamp 1'],
    ['0x00000000000000d2', '0x00000000000000d2'], ['0x00000000000000d3', 'upstairs/landing/lamp']]));
  assert.ok(devices !== undefined);
  assert.deepEqual(bulbStateTopics(catalog, devices), {
    'zigbee2mqtt/Desk lamp': 'light.desk_1', 'zigbee2mqtt/Hall lamp 1': 'light.hall_1',
    'zigbee2mqtt/0x00000000000000d2': 'light.hall_2', 'zigbee2mqtt/upstairs/landing/lamp': 'light.loft_1',
  });
  const unlisted = parseDevices(deviceList([['0x00000000000000d1', 'Desk lamp']]));
  assert.ok(unlisted !== undefined);
  assert.deepEqual(bulbStateTopics(catalog, unlisted), { 'zigbee2mqtt/Desk lamp': 'light.desk_1' },
    'a bulb Zigbee2MQTT does not list is not heard');
});

test("Zigbee2MQTT's device list is read leniently: a malformed device is skipped, a payload that is no list is none", () => {
  assert.deepEqual(parseDevices(JSON.stringify([{ ieee_address: '0x1', friendly_name: 'one' }, { ieee_address: 2, friendly_name: 'two' },
    { friendly_name: 'three' }, 'four', null])), [{ address: '0x1', name: 'one' }]);
  for (const payload of [undefined, 'not json', '{}', JSON.stringify({ devices: [] }), JSON.parse('[]') as JsonValue]) {
    assert.equal(parseDevices(payload), undefined, JSON.stringify(payload));
  }
  assert.deepEqual(parseDevices('[]'), []);
  assert.equal(DEVICES_TOPIC, 'zigbee2mqtt/bridge/devices');
});

test("the live process hears each bulb's state topic once, follows the device list and the catalog, and names the bulb heard", async () => {
  // Break: a reload subscribes every topic again, so each message is heard twice; a bulb the catalog or the device list
  // adds is never heard; or a message is handed on under the bulb its topic named when it was first subscribed.
  const subscribed: string[] = [], heard: [BulbId, JsonValue | undefined][] = [];
  const handlers = new Map<string, (payload: JsonValue | undefined) => void>();
  const hearing = bulbsHeard({ ...quietIo(), subscribe: async (topic, handler) => { subscribed.push(topic); handlers.set(topic, handler); },
    heard: (bulb, payload) => heard.push([bulb, payload]) });
  const one = parseCatalog({ members: { 'light.a': ['bulb-1'] }, topics: { 'bulb-1': 'zigbee2mqtt/0x1/set' } });
  const two = parseCatalog({ members: { 'light.a': ['bulb-1', 'bulb-2'] }, topics: { 'bulb-1': 'zigbee2mqtt/0x1/set', 'bulb-2': 'zigbee2mqtt/0x2/set' } });
  await hearing.catalog(one);
  assert.deepEqual(subscribed, [], 'no device list yet: no topic is known');
  await hearing.devices(deviceList([['0x1', 'Desk'], ['0x2', 'Hall']]));
  await hearing.catalog(two);
  await hearing.devices('not a list');
  await hearing.devices(deviceList([['0x1', 'Desk'], ['0x2', 'Hall']]));
  assert.deepEqual(subscribed, ['zigbee2mqtt/Desk', 'zigbee2mqtt/Hall']);
  handlers.get('zigbee2mqtt/Hall')?.(stateWith(0x1940CA4F));
  assert.deepEqual(heard, [['bulb-2', stateWith(0x1940CA4F)]]);
  await hearing.devices(deviceList([['0x1', 'Desk'], ['0x2', 'Hall renamed']]));
  handlers.get('zigbee2mqtt/Hall')?.(stateWith(0x1940CA4F));
  assert.equal(heard.length, 1, 'a topic no bulb is on any more hands nothing on');
  assert.deepEqual(subscribed, ['zigbee2mqtt/Desk', 'zigbee2mqtt/Hall', 'zigbee2mqtt/Hall renamed']);
});

/** A hearing's io that hears, asks and waits for nothing: each test sets the part it watches. */
function quietIo(): BulbsHeardIo {
  return { subscribe: async () => {}, heard: () => {}, known: () => NO_FIRMWARE, ask: async () => undefined, wait: async () => {}, report: () => {} };
}

/** A hearing over one catalog and device list, recording each ask's topic and payload and each wait between them. */
async function asking(known: () => KnownFirmware = () => NO_FIRMWARE) {
  const asks: [string, JsonValue | undefined][] = [], waits: number[] = [];
  const hearing = bulbsHeard({ ...quietIo(), known, wait: async ms => { waits.push(ms); },
    ask: async call => { asks.push([String(call.data?.topic), call.data?.payload]); } });
  const catalog = parseCatalog({ members: { 'light.a': ['bulb-1', 'bulb-2'], 'light.b': ['bulb-3'] },
    topics: { 'bulb-1': 'zigbee2mqtt/0x01/set', 'bulb-2': 'zigbee2mqtt/0x02/set', 'bulb-3': 'zigbee2mqtt/Hall/set' } });
  const devices = deviceList([['0x01', 'Desk'], ['0x02', 'Shelf'], ['0x03', 'Hall']]);
  await hearing.catalog(catalog);
  await hearing.devices(devices);
  await settled();
  return { asks, waits, hearing, catalog, devices };
}
/** Every queued ask sent: they run on promises alone once waiting is instant. */
const settled = () => new Promise<void>(done => setImmediate(done));
const announce = (name: string) => JSON.stringify({ type: 'device_announce', data: { friendly_name: name, ieee_address: '0x02' } });

test("a bulb whose firmware is not known is asked once for its state, on its Zigbee2MQTT name's topic, a bulb known is not", async () => {
  // Break: no bulb is asked, so after a deploy every candle bulb is stock until it happens to report (hours); the ask
  // goes to the catalog's command topic (an IEEE address or a group, which Zigbee2MQTT answers under another name);
  // or a bulb already known is asked too.
  const { asks } = await asking(() => ({ [toBulbId('bulb-1')]: 'candle' }));
  assert.deepEqual(asks, [['zigbee2mqtt/Shelf/get', '{"state":""}'], ['zigbee2mqtt/Hall/get', '{"state":""}']]);
});

test('asks go out one at a time, the named gap between them', async () => {
  // Break: every unknown bulb is asked in the same instant, a burst on the Zigbee network at each start.
  const { asks, waits } = await asking();
  assert.equal(asks.length, 3);
  assert.deepEqual(waits, [FIRMWARE_ASK_GAP_MS, FIRMWARE_ASK_GAP_MS, FIRMWARE_ASK_GAP_MS]);
  assert.ok(FIRMWARE_ASK_GAP_MS >= 100);
});

test("the first ask waits the gap too, longer than Home Assistant's subscribe debounce, before it goes out", async () => {
  // Break: the first ask goes out on Home Assistant's subscribe ack. HA sends the broker SUBSCRIBE only after a cooldown
  // (0.5 s at its own start), so a quick reply arrives before the topic is forwarded and is lost: the bulb stays stock.
  const events: string[] = [];
  let release: () => void = () => {};
  const hearing = bulbsHeard({ ...quietIo(),
    wait: ms => { events.push(`wait ${ms}`); return new Promise<void>(done => { release = done; }); },
    ask: async call => { events.push(`ask ${String(call.data?.topic)}`); } });
  await hearing.catalog(parseCatalog({ members: { 'light.a': ['bulb-1'] }, topics: { 'bulb-1': 'zigbee2mqtt/Desk/set' } }));
  await hearing.devices(deviceList([['0x01', 'Desk']]));
  await settled();
  assert.deepEqual(events, [`wait ${FIRMWARE_ASK_GAP_MS}`]);
  release();
  await settled();
  assert.deepEqual(events, [`wait ${FIRMWARE_ASK_GAP_MS}`, 'ask zigbee2mqtt/Desk/get']);
  assert.ok(FIRMWARE_ASK_GAP_MS > 500);
});

test('a bulb is asked once a start: a new device list or a reloaded catalog asks no bulb again', async () => {
  // Break: each retained device list or catalog reload asks every unknown bulb again, so a bulb that never reports a
  // version (never updated over the air) is asked on and on.
  const { asks, hearing, catalog, devices } = await asking();
  await hearing.devices(devices);
  await hearing.catalog(catalog);
  await hearing.devices(deviceList([['0x01', 'Desk'], ['0x02', 'Shelf renamed'], ['0x03', 'Hall']]));
  await settled();
  assert.equal(asks.length, 3);
});

test('a bulb that announces itself while its firmware is not known is asked once more; one known is not', async () => {
  // Break: a bulb that was off at the wall at the start's ask, and so answered nothing, is never asked again; or an
  // announce asks a bulb already known, or asks more than once.
  let known: KnownFirmware = NO_FIRMWARE;
  const { asks, hearing } = await asking(() => known);
  hearing.announced(announce('Shelf'));
  await settled();
  assert.deepEqual(asks.slice(3), [['zigbee2mqtt/Shelf/get', '{"state":""}']]);
  known = { [toBulbId('bulb-2')]: 'stock' };
  hearing.announced(announce('Shelf'));
  hearing.announced(announce('Nobody'));
  hearing.announced(JSON.stringify({ type: 'device_joined', data: { friendly_name: 'Hall' } }));
  await settled();
  assert.equal(asks.length, 4);
});

test('a bulb that reports while its ask waits its turn is not asked', async () => {
  // Break: the queue sends every ask it planned, so a bulb heard meanwhile is asked anyway.
  let known: KnownFirmware = NO_FIRMWARE;
  const asks: string[] = [];
  const hearing = bulbsHeard({ ...quietIo(), known: () => known, ask: async call => {
    asks.push(String(call.data?.topic));
    known = { [toBulbId('bulb-1')]: 'candle', [toBulbId('bulb-2')]: 'candle' };
  } });
  await hearing.catalog(parseCatalog({ members: { 'light.a': ['bulb-1', 'bulb-2'] },
    topics: { 'bulb-1': 'zigbee2mqtt/0x01/set', 'bulb-2': 'zigbee2mqtt/0x02/set' } }));
  await hearing.devices(deviceList([['0x01', 'Desk'], ['0x02', 'Shelf']]));
  await settled();
  assert.deepEqual(asks, ['zigbee2mqtt/Desk/get']);
});

/** Two bulbs, Desk and Shelf, neither of known firmware: the catalog and the device list that name them. */
const twoBulbs = parseCatalog({ members: { 'light.a': ['bulb-1', 'bulb-2'] },
  topics: { 'bulb-1': 'zigbee2mqtt/0x01/set', 'bulb-2': 'zigbee2mqtt/0x02/set' } });
const twoDevices = deviceList([['0x01', 'Desk'], ['0x02', 'Shelf']]);

test('a state topic whose subscription fails is reported and subscribed again on the next device list; the other bulbs are still heard and asked', async () => {
  // Break: the topic is marked subscribed before its subscription is confirmed, so one that fails is never tried again
  // and that bulb's firmware is never heard (it stays stock); or the failure ends the pass, so the bulbs after it are
  // neither subscribed nor asked.
  const tried: string[] = [], asks: string[] = [], reports: string[] = [], heard: BulbId[] = [];
  const handlers = new Map<string, (payload: JsonValue | undefined) => void>();
  const hearing = bulbsHeard({ ...quietIo(), report: message => reports.push(message), heard: bulb => heard.push(bulb),
    subscribe: async (topic, handler) => {
      tried.push(topic);
      if (topic === 'zigbee2mqtt/Desk' && tried.filter(one => one === topic).length === 1) throw new Error('not connected');
      handlers.set(topic, handler);
    },
    ask: async call => { asks.push(String(call.data?.topic)); } });
  await hearing.catalog(twoBulbs);
  await hearing.devices(twoDevices).catch(() => undefined);
  await settled();
  const afterFailure = { tried: [...tried], asks: [...asks] };
  await hearing.devices(twoDevices).catch(() => undefined);
  await settled();
  handlers.get('zigbee2mqtt/Desk')?.(stateWith(0x1940CA4F));
  assert.deepEqual({ afterFailure, tried, asks, heard }, {
    afterFailure: { tried: ['zigbee2mqtt/Desk', 'zigbee2mqtt/Shelf'], asks: ['zigbee2mqtt/Shelf/get'] },
    tried: ['zigbee2mqtt/Desk', 'zigbee2mqtt/Shelf', 'zigbee2mqtt/Desk'],
    asks: ['zigbee2mqtt/Shelf/get', 'zigbee2mqtt/Desk/get'],
    heard: ['bulb-1'],
  });
  assert.equal(reports.length, 1);
  assert.match(reports[0]!, /zigbee2mqtt\/Desk.*not connected/);
});

test('a state topic whose subscription fails is tried again after the retry pause, with no new device list, and its bulb is then asked', async () => {
  // Break: a failed subscription is retried only by a new catalog or device list, which may not come for days, so the
  // bulb is never asked and stays stock.
  const tried: string[] = [], asks: string[] = [], waits: number[] = [];
  const pauses: (() => void)[] = [];
  const hearing = bulbsHeard({ ...quietIo(),
    wait: ms => { waits.push(ms); return ms === SUBSCRIBE_RETRY_MS ? new Promise<void>(done => { pauses.push(done); }) : Promise.resolve(); },
    subscribe: async topic => {
      tried.push(topic);
      if (tried.length === 1) throw new Error('not connected');
    },
    ask: async call => { asks.push(String(call.data?.topic)); } });
  await hearing.catalog(parseCatalog({ members: { 'light.a': ['bulb-1'] }, topics: { 'bulb-1': 'zigbee2mqtt/Desk/set' } }));
  await hearing.devices(deviceList([['0x01', 'Desk']]));
  await settled();
  assert.deepEqual({ tried, asks, pausing: pauses.length }, { tried: ['zigbee2mqtt/Desk'], asks: [], pausing: 1 });
  pauses[0]!();
  await settled();
  await settled();
  assert.deepEqual({ tried, asks }, { tried: ['zigbee2mqtt/Desk', 'zigbee2mqtt/Desk'], asks: ['zigbee2mqtt/Desk/get'] });
  assert.ok(waits.includes(SUBSCRIBE_RETRY_MS));
});

test('topics that keep failing are retried once each per retry pause, not once per failure', async () => {
  // Break: every failed subscription arms its own retry, and each retry pass tries every failing topic, so with two
  // failing topics the attempts double every pause.
  const tried: string[] = [];
  const pauses: (() => void)[] = [];
  const hearing = bulbsHeard({ ...quietIo(),
    wait: ms => ms === SUBSCRIBE_RETRY_MS ? new Promise<void>(done => { pauses.push(done); }) : Promise.resolve(),
    subscribe: async topic => { tried.push(topic); throw new Error('not connected'); } });
  await hearing.catalog(twoBulbs);
  await hearing.devices(twoDevices);
  await settled();
  const rounds = [tried.length];
  for (let round = 0; round < 3; round++) {
    assert.equal(pauses.length, round + 1, 'one retry pending at a time');
    pauses[round]!();
    await settled();
    await settled();
    rounds.push(tried.length);
  }
  assert.deepEqual(rounds, [2, 4, 6, 8]);
});

/** A hearing of one bulb, Desk, whose state topic's subscription is confirmed only when `confirm` is called; each subscription confirmed and each ask, in order. */
async function confirmedLater() {
  const events: string[] = [];
  let confirm = () => {};
  const confirmed = new Promise<void>(done => { confirm = done; });
  const hearing = bulbsHeard({ ...quietIo(),
    subscribe: async topic => { await confirmed; events.push(`subscribed ${topic}`); },
    ask: async call => { events.push(`ask ${String(call.data?.topic)}`); } });
  await hearing.catalog(parseCatalog({ members: { 'light.a': ['bulb-1'] }, topics: { 'bulb-1': 'zigbee2mqtt/0x01/set' } }));
  return { events, confirm, hearing };
}

test("a bulb is asked only once its state topic's subscription is confirmed, also when a second device list comes while it is in flight", async () => {
  // Break: a second pass skips a topic whose subscription is still in flight and asks its bulb at once, so the reply
  // comes before Home Assistant forwards the topic and is lost, and the bulb is never asked again this start.
  const { events, confirm, hearing } = await confirmedLater();
  const first = hearing.devices(deviceList([['0x01', 'Desk']]));
  const second = hearing.devices(deviceList([['0x01', 'Desk']]));
  await settled();
  const inFlight = [...events];
  confirm();
  await Promise.all([first, second]);
  await settled();
  assert.deepEqual({ inFlight, events }, { inFlight: [], events: ['subscribed zigbee2mqtt/Desk', 'ask zigbee2mqtt/Desk/get'] });
});

test("a bulb that announces itself while its state topic's subscription is in flight is not asked before it is confirmed", async () => {
  // Break: the announce asks on the device list's routes whether or not their topics are heard yet, so the reply is lost.
  const { events, confirm, hearing } = await confirmedLater();
  const listed = hearing.devices(deviceList([['0x01', 'Desk']]));
  await settled();
  hearing.announced(JSON.stringify({ type: 'device_announce', data: { friendly_name: 'Desk', ieee_address: '0x01' } }));
  await settled();
  const inFlight = [...events];
  confirm();
  await listed;
  await settled();
  assert.deepEqual({ inFlight, events }, { inFlight: [], events: ['subscribed zigbee2mqtt/Desk', 'ask zigbee2mqtt/Desk/get'] });
});

test('an ask that fails is reported, and the asks after it still go out', async () => {
  const reports: string[] = [], asks: string[] = [];
  const hearing = bulbsHeard({ ...quietIo(), report: message => reports.push(message), ask: async call => {
    asks.push(String(call.data?.topic));
    if (asks.length === 1) throw new Error('not connected');
  } });
  await hearing.catalog(parseCatalog({ members: { 'light.a': ['bulb-1', 'bulb-2'] },
    topics: { 'bulb-1': 'zigbee2mqtt/0x01/set', 'bulb-2': 'zigbee2mqtt/0x02/set' } }));
  await hearing.devices(deviceList([['0x01', 'Desk'], ['0x02', 'Shelf']]));
  await settled();
  assert.deepEqual(asks, ['zigbee2mqtt/Desk/get', 'zigbee2mqtt/Shelf/get']);
  assert.equal(reports.length, 1);
  assert.match(reports[0]!, /not connected/);
});
