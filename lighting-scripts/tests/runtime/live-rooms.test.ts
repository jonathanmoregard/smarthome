import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCatalog } from '../../src/adapter/codecs/catalog.ts';
import { drives, parseRooms } from '../../src/adapter/codecs/rooms.ts';
import { decodeConfig } from '../../src/adapter/codecs/config.ts';
import { toRoomId } from '../../src/adapter/codecs/ids.ts';
import type { HaInput } from '../../src/adapter/codecs/inputs.ts';
import type { EntityState, JsonObject } from '../../src/adapter/ha-client.ts';
import { outputCall } from '../../src/adapter/encode.ts';
import type { Output } from '../../src/adapter/encode.ts';
import { lampRooms, parseLiveRooms, readLiveRoomsFlag, refuseRoomsWithoutSwitch, refuseUnknownRooms, roomsGiven, shareOf } from '../../src/adapter/live-rooms.ts';
import type { RoomsGiven } from '../../src/adapter/live-rooms.ts';
import { afterOutputs, handleInput } from '../../src/adapter/loop.ts';
import type { AdapterState, Kept, Turn } from '../../src/adapter/loop.ts';
import type { JournalRecord } from '../../src/adapter/codecs/journal.ts';
import { NO_BELIEFS } from '../../src/adapter/reconcile.ts';
import type { BulbId } from '../../src/domain/types/ids.ts';
import type { FakeBulbs } from './fake-bulbs.ts';
import { houseView, syntheticStates, world, writeBack } from './fixtures/house-view.ts';
import { bridged } from './support/inputs.ts';
import { id } from './support/ids.ts';
import { SYNTHETIC_FIRMWARE } from './fixtures/synthetic-house.ts';
import { NO_FIRMWARE } from '../../src/adapter/codecs/firmware.ts';

/**
 * The rooms the live port drives (spec 5.4, plan M6 Task 1). A room is the port's when it is on the port's
 * `--live-rooms` list and its port switch is on; the old scripts drive the rest of the house, sharing the state
 * sensors with the port.
 */

/** A made-up house: two rooms with one lamp each, a lamp the registry puts in no room, and a room with only a remote. */
const catalog = parseCatalog({ members: { 'light.studio': ['light.studio_bulb'], 'light.den': ['light.den_bulb'],
  'light.loose': ['light.loose_bulb'] } });
const rooms = parseRooms({ 'light.studio': 'studio', 'light.den': 'den', 'remote-s': 'studio', 'remote-x': 'porch' });
/** The made-up house's config: with no house_schedule label, its lamps are the catalog's. */
const config = decodeConfig({ states: {}, rooms, labels: {}, timezone: undefined, firmware: NO_FIRMWARE }, catalog);

test('the live rooms are refused when the setting is missing, so a missing list never means every room', () => {
  assert.throws(() => parseLiveRooms(undefined), /--live-rooms/);
  assert.throws(() => readLiveRoomsFlag(['--live', '--config', 'catalog.json']), /--live-rooms/);
  assert.throws(() => readLiveRoomsFlag(['--live-rooms', '--live']), /--live-rooms/);
});

test('an empty live-room setting is an empty list, and a list names its rooms', () => {
  assert.equal(parseLiveRooms('').size, 0);
  assert.equal(readLiveRoomsFlag(['--live-rooms', '']).size, 0);
  assert.deepEqual([...parseLiveRooms('studio,den')].sort(), ['den', 'studio']);
  assert.deepEqual([...readLiveRoomsFlag(['--live-rooms', 'studio'])], ['studio']);
});

test('a live-room list with an empty entry is refused', () => {
  assert.throws(() => parseLiveRooms('studio,,den'), /empty room/);
  assert.throws(() => parseLiveRooms('studio,'), /empty room/);
});

test("a live room that holds no lamp of the house is refused, naming it and the house's rooms; part of the house is a list", () => {
  // Break: a misspelt room is driven by neither system; or a list that leaves rooms to the old scripts is refused.
  assert.doesNotThrow(() => refuseUnknownRooms(parseLiveRooms('studio'), config));
  assert.doesNotThrow(() => refuseUnknownRooms(parseLiveRooms(''), config));
  assert.throws(() => refuseUnknownRooms(parseLiveRooms('studio,den,stduio'), config),
    { message: '--live-rooms names stduio, which holds no lamp of the house; its rooms are den, studio' });
  assert.throws(() => refuseUnknownRooms(parseLiveRooms('studio,porch'), config), /names porch/);
});

test('a live room with no port switch helper in Home Assistant is refused at start, naming the helper', () => {
  // Closeout r3 B10. Break: the missing helper reads as a room not handed over, so the old scripts keep driving it and
  // the port idles there with nothing said.
  const helpers = { 'input_boolean.ls_studio_on_port': { state: 'off', attributes: {} } };
  assert.doesNotThrow(() => refuseRoomsWithoutSwitch(parseLiveRooms('studio'), helpers), 'an off switch is a room not yet handed over');
  assert.doesNotThrow(() => refuseRoomsWithoutSwitch(parseLiveRooms(''), {}));
  assert.throws(() => refuseRoomsWithoutSwitch(parseLiveRooms('studio,den'), helpers),
    { message: '--live-rooms names den, which has no port switch input_boolean.ls_den_on_port in Home Assistant; create it to hand the room over' });
});

test("the house's lamps are the config's: a house_schedule label decides which rooms hold one", () => {
  // Closeout r2 B10. Break: the live rooms read the catalog's lamps, a second idea of the house beside the config's.
  const labelled = decodeConfig({ states: {}, rooms: parseRooms({ 'light.studio': 'studio', 'light.porch': 'porch' }),
    labels: { house_schedule: ['light.studio', 'light.porch'] }, timezone: undefined, firmware: NO_FIRMWARE }, catalog);
  assert.deepEqual([...lampRooms(labelled)].sort(), ['porch', 'studio']);
  assert.doesNotThrow(() => refuseUnknownRooms(parseLiveRooms('porch'), labelled));
});

/**
 * The synthetic house shared with the old scripts: `room-a` (two lamps, `plug_a`, `remote-a`) and `room-b` (one
 * lamp). Monday 2026-09-21, UTC; the day block lights every lamp at 220 and 4000 K.
 */
const roomA = toRoomId('room-a'), roomB = toRoomId('room-b');
const portSwitch = (room: string) => `input_boolean.ls_${room}_on_port`;
const RUNTIME = 'sensor.ls_effects_runtime', CACHE_A = `sensor.ls_cache_${roomA}`;

/** What the old scripts keep in the shared sensors: a room-a hold, a house-wide hold, the render queue and bookkeeping. */
function sharedStates(switches: Record<string, 'on' | 'off'>): Record<string, EntityState> {
  return syntheticStates(states => {
    const sensor = states['sensor.ls_overrides']!;
    sensor.attributes = {
      ...sensor.attributes,
      overrides: {
        [`block:${roomA}`]: { kind: 'block', target: roomA, value: 'night', when: '2026-09-21T11:00:00+00:00', created: '2026-09-21T11:00:00+00:00', who: null, via: 'app' },
        'block:house': { kind: 'block', target: 'house', value: 'cosy', when: '2026-09-21T11:30:00+00:00', created: '2026-09-21T11:30:00+00:00', who: null, via: 'app' },
      },
      pending_rooms: { [roomA]: '2026-09-21T11:59:00+00:00' }, last_request: '2026-09-21T11:59:00+00:00', received_at: 1790000000,
      full_version: '2026-09-21T11:59:00+00:00', full_reason: 'config', full_lights: ['light.lamp_a1'],
    };
    sensor.last_updated = '2026-09-21T11:59:00+00:00';
    states[RUNTIME] = { state: '2026-09-21T11:59:01+00:00', attributes: {
      targets: { 'light.lamp_a1': { brightness: 30 } }, assignments: { 'light.lamp_a1': 'Candle' }, applied: { 'light.lamp_a1': { brightness: 30 } },
      revision: '2026-09-21T11:59:00+00:00', generation: 7, plan_order: 1790000000, handled_full: '2026-09-21T11:58:00+00:00',
      handled_rooms: { [roomA]: '2026-09-21T11:58:00+00:00' }, transport_recovery: { 'bulb-a1': 2 },
      candle_group: ['bulb-a1'], candle_response: {}, candle_syncing: false, candle_retry_at: null, candle_error: null } };
    states[CACHE_A] = { state: 'ok', attributes: { cache: { version: 3, room: roomA, gradients: { 'light.lamp_a1': [1, 2] } } } };
    for (const [room, power] of Object.entries(switches)) states[portSwitch(room)] = { state: power, attributes: {}, last_changed: '2026-09-21T10:00:00+00:00' };
  });
}

/** A house the port shares: the states, the bulbs, what the port kept, and the rooms it was given. */
class Shared {
  readonly bulbs: FakeBulbs = world();
  state: AdapterState | undefined;
  readonly states: Record<string, EntityState>;
  readonly given: RoomsGiven;
  /** What the journal held at the start: no beliefs, saved by a process that drove no room. */
  journal: JournalRecord = { beliefs: NO_BELIEFS, share: { kind: 'rooms', rooms: new Set() }, firmware: SYNTHETIC_FIRMWARE };
  constructor(states: Record<string, EntityState>, given: RoomsGiven) {
    this.states = states; this.given = given;
    writeBack(this.bulbs, this.states);
  }

  /** A turn whose outputs of the `refused` kinds Home Assistant refuses: they change nothing. */
  turn(time: string, input: HaInput, refused: readonly Output['kind'][] = []): Turn {
    const kept: Kept = this.state === undefined ? { kind: 'starting', ...this.journal } : { kind: 'running', state: this.state };
    const turn = handleInput(kept, houseView(this.states, `2026-09-21T${time}Z`), input, this.given);
    for (const output of turn.outputs.filter(output => !refused.includes(output.kind))) {
      if (output.kind === 'sensor') {
        const sensor = this.states[output.write.entity]!;
        this.states[output.write.entity] = { state: output.write.revision, attributes: { ...sensor.attributes, ...output.write.attributes },
          last_updated: `2026-09-21T${time}Z` };
      }
      if (output.kind === 'switch') this.states[output.switch] = { state: output.power, attributes: {} };
    }
    this.bulbs.apply(turn.outputs.flatMap(output => output.kind === 'publish' ? [output.publish] : []));
    writeBack(this.bulbs, this.states);
    this.state = afterOutputs(turn, turn.outputs.map(output => refused.includes(output.kind))).state;
    return turn;
  }
}

const listed = (...names: string[]): RoomsGiven => ({ kind: 'listed', rooms: new Set(names.map(toRoomId)) });
const bulbsSent = (turn: Turn): string[] => [...new Set<string>(turn.outputs.flatMap(output => output.kind === 'publish' ? [output.publish.topic] : []))].sort();
const sensorWrite = (turn: Turn) => turn.outputs.flatMap(output => output.kind === 'sensor' ? [output.write] : [])[0];
const pressInRoomA: HaInput = bridged('ls_remote_command', { command: 'toggle', area: roomA, source: 'remote-a' });
const holdRoomB: HaInput = bridged('ls_override_block', { scope: roomB, block: 'night' });

test('a lamp in a room that is not live is sent nothing', () => {
  // Break: the reconciler is handed the whole house's lamps, and the port fights the old scripts in room-a.
  const shared = new Shared(sharedStates({ [roomA]: 'on', [roomB]: 'on' }), listed(roomB));
  assert.deepEqual(bulbsSent(shared.turn('12:00:00', { kind: 'started' })), ['zigbee2mqtt/bulb-b1']);
});

test("a bulb's announce in a room that is not live sends it nothing; in a live room, its light", () => {
  // Closeout r2 A3. Break: the announce bypasses the share, and the port fights the old scripts over a bulb they drive.
  const shared = new Shared(sharedStates({ [roomA]: 'on', [roomB]: 'on' }), listed(roomB));
  shared.turn('12:00:00', { kind: 'started' });
  assert.deepEqual(bulbsSent(shared.turn('12:01:00', { kind: 'bulb announced', bulb: id.bulb('bulb-a1') })), []);
  assert.deepEqual(bulbsSent(shared.turn('12:01:03', { kind: 'wake' })), [], 'not after its hold either');
  shared.turn('12:01:30', { kind: 'bulb announced', bulb: id.bulb('bulb-b1') });
  assert.deepEqual(bulbsSent(shared.turn('12:01:33', { kind: 'wake' })), ['zigbee2mqtt/bulb-b1'],
    'control: the live room\'s bulb is sent its light, once its hold is over');
});

test("a room whose port switch is off is not the port's: switching it off hands the room back", () => {
  // Break: the list alone decides, so the watchdog's switch-off, or a person's, does not stop the port.
  const shared = new Shared(sharedStates({ [roomA]: 'on', [roomB]: 'off' }), listed(roomA, roomB));
  const sent = bulbsSent(shared.turn('12:00:00', { kind: 'started' }));
  assert.deepEqual(sent, ['zigbee2mqtt/bulb-a1', 'zigbee2mqtt/bulb-a2', 'zigbee2mqtt/bulb-a3']);
});

test('an input for a room that is not live changes nothing', () => {
  // Break: the port acts on a press the old scripts also act on: the room's power is toggled twice, or written by both.
  const shared = new Shared(sharedStates({ [roomA]: 'on', [roomB]: 'on' }), listed(roomB));
  shared.turn('12:00:00', { kind: 'started' });
  const model = structuredClone(shared.state!.model);
  const turn = shared.turn('12:01:00', pressInRoomA);
  assert.deepEqual(turn.outputs, []);
  assert.deepEqual(turn.state.model.overlays, model.overlays);
});

test('a house-wide input changes nothing while a room is still on the old scripts: they commit it', () => {
  // Rollout manifest: Sara mode, the house's block and clearing every overlay are the old scripts'. Break: both
  // systems commit the same toggle, or the port clears the old rooms' holds.
  const shared = new Shared(sharedStates({ [roomA]: 'on', [roomB]: 'on' }), listed(roomB));
  shared.turn('12:00:00', { kind: 'started' });
  for (const input of [{ kind: 'dashboard script', script: { kind: 'toggle mode' } }, { kind: 'dashboard script', script: { kind: 'clear overlays' } },
    bridged('ls_override_block', { scope: 'house', block: 'day' })] as HaInput[]) {
    assert.deepEqual(shared.turn('12:01:00', input).outputs, [], JSON.stringify(input));
  }
});

test("the port's rooms follow a hold over the house the old scripts commit", () => {
  // Break: the port keeps the Model it read at start, so its rooms never see the old scripts' house-wide commits.
  const states = sharedStates({ [roomA]: 'on', [roomB]: 'on' });
  const overrides = states['sensor.ls_overrides']!.attributes.overrides as JsonObject;
  delete overrides['block:house']; delete overrides[`block:${roomA}`];
  const shared = new Shared(states, listed(roomA));
  shared.turn('12:00:00', { kind: 'started' });
  // The old scripts' hold over the house holds each room of it, the port's included.
  for (const target of ['house', roomA, roomB]) {
    overrides[`block:${target}`] = { kind: 'block', target, value: 'night', when: '2026-09-21T12:00:30+00:00', who: null, via: 'app' };
  }
  const turn = shared.turn('12:01:00', { kind: 'wake' });
  assert.equal(turn.state.model.overlays.blocks.house?.block, 'night');
  assert.deepEqual(bulbsSent(turn), ['zigbee2mqtt/bulb-a1', 'zigbee2mqtt/bulb-a2', 'zigbee2mqtt/bulb-a3']);
  assert.equal(sensorWrite(turn), undefined, 'the commit is the old scripts\'; the port writes nothing back');
});

test("another room's stored overlays are byte-identical after a turn", () => {
  // Review Focus 4, spec 4.4. Break: the port's write drops or rewrites what the old scripts keep for room-a, or the
  // house-wide hold they committed.
  const states = sharedStates({ [roomA]: 'on', [roomB]: 'on' });
  const before = JSON.stringify((states['sensor.ls_overrides']!.attributes.overrides as JsonObject)[`block:${roomA}`]);
  const house = JSON.stringify((states['sensor.ls_overrides']!.attributes.overrides as JsonObject)['block:house']);
  const shared = new Shared(states, listed(roomB));
  shared.turn('12:00:00', { kind: 'started' });
  const write = sensorWrite(shared.turn('12:01:00', holdRoomB));
  assert.ok(write !== undefined, 'the hold over room-b is written');
  const overrides = write.attributes.overrides as JsonObject;
  assert.equal(JSON.stringify(overrides[`block:${roomA}`]), before);
  assert.equal(JSON.stringify(overrides['block:house']), house);
  assert.equal((overrides[`block:${roomB}`] as JsonObject).value, 'night');
});

test("a room handed to the port is sent its lamps again: the old scripts may have stopped a firmware candle meanwhile", () => {
  // The candle is not reported by the bulb, so only what the port last sent says it runs. Break: the port trusts it
  // after the old scripts drove the room, and the candle stays stopped.
  const states = sharedStates({ [roomA]: 'on', [roomB]: 'on' });
  delete (states['sensor.ls_overrides']!.attributes.overrides as JsonObject)[`block:${roomA}`];
  const shared = new Shared(states, listed(roomA));
  shared.turn('12:00:00', { kind: 'started' });
  const candle = shared.turn('12:00:05', bridged('automation.lighting_schedule_lamp_change_detector', { trigger: { event: { context: { user_id: 'someone', id: 'person' },
    data: { domain: 'light', service: 'turn_on', service_data: { entity_id: 'light.lamp_a1', effect: 'candle' } } } } }));
  assert.ok(bulbsSent(candle).includes('zigbee2mqtt/bulb-a1'), 'the candle starts');
  states[portSwitch(roomA)] = { state: 'off', attributes: {}, last_changed: '2026-09-21T12:00:10+00:00' };
  assert.deepEqual(bulbsSent(shared.turn('12:00:20', { kind: 'wake' })), []);
  states[portSwitch(roomA)] = { state: 'on', attributes: {}, last_changed: '2026-09-21T12:00:30+00:00' };
  assert.ok(bulbsSent(shared.turn('12:00:40', { kind: 'wake' })).includes('zigbee2mqtt/bulb-a1'));
});

/** A person's candle on lamp_a1, sent by the port. */
const candleOnA1: HaInput = bridged('automation.lighting_schedule_lamp_change_detector', { trigger: { event: {
  context: { user_id: 'someone', id: 'person' },
  data: { domain: 'light', service: 'turn_on', service_data: { entity_id: 'light.lamp_a1', effect: 'candle' } } } } });

test("a room's plug is taken as found when the room is handed over: the old scripts' change before is no press", () => {
  // Review finding 1. Break: the old scripts' block-time switch of plug_a, made while room-a was theirs, reads as a
  // press once the room is the port's, and the port holds the plug against the schedule.
  const shared = new Shared(sharedStates({ [roomA]: 'off', [roomB]: 'on' }), listed(roomA));
  shared.turn('12:00:00', { kind: 'started' });
  const overlays = structuredClone(shared.state!.model.overlays);
  shared.states['switch.plug_a'] = { state: 'on', attributes: {}, last_changed: '2026-09-21T12:00:10+00:00' };
  shared.states[portSwitch(roomA)] = { state: 'on', attributes: {}, last_changed: '2026-09-21T12:00:20+00:00' };
  const turn = shared.turn('12:00:30', { kind: 'wake' });
  assert.deepEqual(turn.state.model.overlays, overlays);
  // Once the room is the port's, a change is a press again. The handover sent the plug its target; each change of the
  // plug is a turn of its own, as the host runs one, so that send's landing is seen before the press.
  shared.turn('12:00:35', { kind: 'wake' });
  const pressed = shared.states['switch.plug_a']!.state === 'on' ? 'off' : 'on';
  shared.states['switch.plug_a'] = { state: pressed, attributes: {}, last_changed: '2026-09-21T12:00:40+00:00' };
  assert.notDeepEqual(shared.turn('12:00:50', { kind: 'wake' }).state.model.overlays, overlays);
});

test("a port switch whose last change moves while it stays on hands nothing over: Home Assistant only started again", () => {
  // Review finding 7. Break: a restart of Home Assistant moves every switch's `last_changed`, the port takes each
  // live room for newly handed over, forgets what it sent, and starts the room's candles again.
  const states = sharedStates({ [roomA]: 'on', [roomB]: 'on' });
  delete (states['sensor.ls_overrides']!.attributes.overrides as JsonObject)[`block:${roomA}`];
  const shared = new Shared(states, listed(roomA));
  shared.turn('12:00:00', { kind: 'started' });
  assert.ok(bulbsSent(shared.turn('12:00:05', candleOnA1)).includes('zigbee2mqtt/bulb-a1'), 'the candle starts');
  states[portSwitch(roomA)] = { state: 'on', attributes: {}, last_changed: '2026-09-21T12:00:30+00:00' };
  assert.deepEqual(bulbsSent(shared.turn('12:00:40', { kind: 'wake' })), []);
});

test("at a start, a room the journal's process did not drive is taken as found: what it sent there says nothing", () => {
  // Review finding 8. Break: room-a was handed over while the port was down, the journal still says the candle runs,
  // and the port leaves the candle the old scripts stopped meanwhile.
  const states = sharedStates({ [roomA]: 'on', [roomB]: 'on' });
  delete (states['sensor.ls_overrides']!.attributes.overrides as JsonObject)[`block:${roomA}`];
  const first = new Shared(states, listed(roomA));
  first.turn('12:00:00', { kind: 'started' });
  first.turn('12:00:05', candleOnA1);
  const restart = (share: JournalRecord['share']) => {
    const again = new Shared(structuredClone(first.states), listed(roomA));
    again.journal = { beliefs: first.state!.beliefs, share, firmware: first.state!.firmware };
    return bulbsSent(again.turn('12:01:00', { kind: 'started' }));
  };
  assert.ok(!restart({ kind: 'rooms', rooms: new Set([roomA]) }).includes('zigbee2mqtt/bulb-a1'), 'the journal\'s room: its candle is believed');
  assert.ok(restart({ kind: 'rooms', rooms: new Set() }).includes('zigbee2mqtt/bulb-a1'));
});

test("the port's own overlay still on its way holds its room while the old scripts drive the rest", () => {
  // Review finding 5. Break: while some room is the old scripts', the overlays are read from the store each turn, and
  // the port's write still waiting is not in the house it reads, so its room goes back to the schedule until the
  // write lands.
  const shared = new Shared(sharedStates({ [roomA]: 'on', [roomB]: 'on' }), listed(roomB));
  shared.turn('12:00:00', { kind: 'started' });
  const held = shared.turn('12:01:00', holdRoomB, ['sensor']);
  assert.ok(sensorWrite(held) !== undefined, 'the hold is written, and refused');
  const next = shared.turn('12:01:01', { kind: 'wake' });
  assert.equal(next.state.model.overlays.blocks[roomB]?.block, 'night');
  assert.deepEqual(bulbsSent(next), []);
});

test("a newer write to the overrides sensor keeps what the one still waiting held", () => {
  // Review finding 5. Break: with the waiting write laid over the house, the next write is made from that, holds only
  // the newer change, replaces the waiting one, and the hold is never written.
  const shared = new Shared(sharedStates({ [roomA]: 'on', [roomB]: 'on' }), listed(roomA, roomB));
  shared.turn('12:00:00', { kind: 'started' });
  shared.turn('12:01:00', holdRoomB, ['sensor']);
  const ranged = shared.turn('12:01:01', bridged('ls_range_save', { entity: 'switch.plug_a', profile: 'custom', minimum: 10, maximum: 40 }));
  const write = sensorWrite(ranged);
  assert.ok(write !== undefined && 'switch_ranges' in write.attributes, 'the range is written');
  assert.equal(((write.attributes.overrides as JsonObject)[`block:${roomB}`] as JsonObject | undefined)?.value, 'night');
});

test("the port's write of the overrides sensor is made only over the store it read, while the old scripts write it too", () => {
  // Review finding 2. Break: the write lands over an old scripts' commit made since the read, and the commit is lost;
  // or the port's harness, the whole house's, guards its writes and its flow moves.
  const write = (given: RoomsGiven) => {
    const shared = new Shared(sharedStates({ [roomA]: 'on', [roomB]: 'on' }), given);
    shared.turn('12:00:00', { kind: 'started' });
    const turn = shared.turn('12:01:00', holdRoomB);
    return turn.outputs.flatMap(output => output.kind === 'sensor' ? [{ write: output.write, call: outputCall(output, turn.now) }] : [])[0];
  };
  const shared = write(listed(roomB));
  assert.equal(shared?.write.basis, '2026-09-21T11:59:00+00:00');
  assert.deepEqual(shared?.call.guard, { entity: 'sensor.ls_overrides', lastUpdated: '2026-09-21T11:59:00+00:00' });
  const whole = write({ kind: 'house' });
  assert.equal(whole?.write.basis, undefined);
  assert.equal(whole !== undefined && 'guard' in whole.call, false);
});

/** The old scripts commit to the overrides sensor at `time`: `change` laid over its attributes. */
function oldCommit(shared: Shared, time: string, change: (attributes: JsonObject) => void): void {
  const sensor = shared.states['sensor.ls_overrides']!, attributes = structuredClone(sensor.attributes);
  change(attributes);
  shared.states['sensor.ls_overrides'] = { state: `2026-09-21T${time}+00:00`, attributes,
    last_updated: `2026-09-21T${time}+00:00`, last_changed: `2026-09-21T${time}+00:00` };
}

test("a write refused because the old scripts committed since is made again over their commit, not dropped", () => {
  // Review finding 2. Break: the refused write counts as superseded by the newer commit and the port's hold is lost;
  // or it is sent again as it was, over the old read, and refused until it is parked.
  const shared = new Shared(sharedStates({ [roomA]: 'on', [roomB]: 'on' }), listed(roomB));
  shared.turn('12:00:00', { kind: 'started' });
  shared.turn('12:01:00', holdRoomB, ['sensor']);
  // B3: the commit holds room-a, which the port does not drive, and switches off room-b's lamp, which it does.
  const lampB1 = 'channels:native:light.lamp_b1';
  oldCommit(shared, '12:01:05', attributes => {
    (attributes.overrides as JsonObject)[`block:${roomA}`] = { kind: 'block', target: roomA, value: 'day', when: '2026-09-21T12:01:05+00:00',
      created: '2026-09-21T12:01:05+00:00', who: null, via: 'app' };
    (attributes.overrides as JsonObject)[lampB1] = { kind: 'channels', key: lampB1, source: 'native:light.lamp_b1', scope: 'lamp',
      target: 'light.lamp_b1', value: { power: 'off', channels: {} }, when: '2026-09-21T12:01:05+00:00', created: '2026-09-21T12:01:05+00:00',
      who: null, via: 'app' };
  });
  const turn = shared.turn('12:01:10', { kind: 'wake' }), again = sensorWrite(turn);
  assert.equal(again?.basis, '2026-09-21T12:01:05+00:00');
  const overrides = again?.attributes.overrides as JsonObject;
  assert.equal((overrides[`block:${roomA}`] as JsonObject).value, 'day', 'the commit is kept');
  assert.equal(((overrides[lampB1] as JsonObject | undefined)?.value as JsonObject | undefined)?.power, 'off',
    "the commit's key in a room the port drives is kept");
  assert.equal(turn.state.model.overlays.lamps.length, 1, "the port holds room-b's lamp off, as committed");
  assert.equal((overrides[`block:${roomB}`] as JsonObject).value, 'night', "the port's hold is written");
});

test('a refused write is made again over a newer read even when what it writes is the same', () => {
  // Review finding 2. Break: writes are told apart by their attributes alone, so the write waiting keeps its old
  // read and is refused at every try.
  const shared = new Shared(sharedStates({ [roomA]: 'on', [roomB]: 'on' }), listed(roomB));
  shared.turn('12:00:00', { kind: 'started' });
  shared.turn('12:01:00', holdRoomB, ['sensor']);
  oldCommit(shared, '12:01:05', attributes => { attributes.last_request = '2026-09-21T12:01:05+00:00'; });
  assert.equal(sensorWrite(shared.turn('12:01:10', { kind: 'wake' }))?.basis, '2026-09-21T12:01:05+00:00');
});

test('the dashboard is left to the old scripts while a room is still theirs', () => {
  // README "Rooms on the port": the block selects, the mode mirror and the controls' proxies have one publisher.
  // Break: the port and the old scripts both publish the dashboard, each from its own view.
  const shared = new Shared(sharedStates({ [roomA]: 'on', [roomB]: 'on' }), listed(roomB));
  assert.deepEqual(shared.turn('12:00:00', { kind: 'started' }).outputs.filter(output => output.kind === 'dashboard'), []);
});

test("a remote's helpers and a block light's store of a room that is not live are not written", () => {
  // Break: the port's clock closes room-a's remote chord and writes its helpers, or it writes room-a's saved block
  // light, both the old scripts'.
  const states = sharedStates({ [roomA]: 'on', [roomB]: 'on' });
  states[`timer.ls_${roomA}_remote_chord`] = { state: 'active', attributes: { duration: '0:00:03', finishes_at: '2026-09-21T12:00:30+00:00' } };
  const shared = new Shared(states, listed(roomB));
  const helpers = (turn: Turn) => turn.outputs.filter(output => output.kind === 'helper' || output.kind === 'store');
  shared.turn('12:00:00', { kind: 'started' });
  assert.deepEqual(helpers(shared.turn('12:01:00', { kind: 'tick' })), [], 'the chord timer ran out at 12:00:30');
  assert.deepEqual(helpers(shared.turn('12:02:00', bridged('ls_store', { store: `input_text.ls_${roomA}_day`, brightness: 100 }))), []);
});

test('the whole house is the port\'s only by `--live-rooms all`, never by listing every room', () => {
  // Review finding 4. Break: handing over the last lamp room flips the turn to the whole house while the old
  // house-wide automations still run: two writers of the dashboard, the mode and the house's overlays.
  assert.deepEqual(roomsGiven(['--live', '--live-rooms', 'all']), { kind: 'house' });
  assert.deepEqual(roomsGiven(['--live-rooms', 'studio']), { kind: 'listed', rooms: new Set(['studio']) });
  const run = (given: RoomsGiven) => {
    const shared = new Shared(sharedStates({ [roomA]: 'on', [roomB]: 'on' }), given);
    shared.turn('12:00:00', { kind: 'started' });
    return shared.turn('12:02:00', { kind: 'dashboard script', script: { kind: 'toggle mode' } }).outputs;
  };
  assert.deepEqual(run(listed(roomA, roomB)), [], 'the mode is the old scripts\' while any room is listed');
  assert.notDeepEqual(run({ kind: 'house' }), []);
});

test('with every lamp room listed, a lamp in no room and a plug in a room with no lamp stay the old scripts\'', () => {
  // Review finding 4. Break: the share turns to the house, and things in no listed room get both drivers.
  const house = houseView(sharedStates({ [roomA]: 'on', [roomB]: 'on' }), '2026-09-21T12:00:00Z');
  const every = lampRooms(decodeConfig({ states: house.state, rooms: house.rooms, labels: {}, timezone: undefined, firmware: SYNTHETIC_FIRMWARE }, house.catalog));
  assert.deepEqual([...every].sort(), [roomA, roomB]);
  const share = shareOf({ kind: 'listed', rooms: every }, every);
  assert.equal(share.kind, 'rooms');
  assert.equal(drives(share, undefined), false, 'a lamp in no room');
  assert.equal(drives(share, toRoomId('room-c')), false, 'a plug in a room with no lamp');
});

/**
 * The fields the old scripts read across rooms (`docs/sensor-fields.md`, "Carried"). The old scripts keep each one
 * valid themselves as long as the port never writes it and every write of the port moves the store's revision, so
 * an old render planned before it is not marked handled and runs again.
 */
const portWrites = (): { turn: Turn; outputs: Output[]; states: Record<string, EntityState> } => {
  const states = sharedStates({ [roomA]: 'on', [roomB]: 'on' });
  const shared = new Shared(states, listed(roomB));
  const outputs = [...shared.turn('12:00:00', { kind: 'started' }).outputs];
  const turn = shared.turn('12:01:00', holdRoomB);
  return { turn, outputs: [...outputs, ...turn.outputs], states };
};
const overridesWritten = (outputs: Output[]) => outputs.flatMap(output => output.kind === 'sensor' && output.write.entity === 'sensor.ls_overrides' ? [output.write] : []);
const touches = (outputs: Output[], entity: string) => outputs.some(output =>
  (output.kind === 'sensor' || output.kind === 'helper' || output.kind === 'store') && output.write.entity === entity);

test("carried 1: every write of the port moves the store's revision", () => {
  const { turn } = portWrites();
  const write = sensorWrite(turn);
  assert.ok(write !== undefined);
  assert.notEqual(write.revision, '2026-09-21T14:13:20+00:00');
  assert.equal(write.revision, '2026-09-21T12:01:00.000000Z');
});

for (const [row, fields] of [[2, ['pending_rooms']], [3, ['last_request', 'received_at']], [4, ['full_version', 'full_reason', 'full_lights']]] as const) {
  test(`carried ${row}: the overrides sensor's ${fields.join(', ')} ${fields.length === 1 ? 'is' : 'are'} never written by the port`, () => {
    const { outputs } = portWrites();
    assert.ok(overridesWritten(outputs).length > 0);
    for (const write of overridesWritten(outputs)) for (const field of fields) assert.equal(Object.hasOwn(write.attributes, field), false, field);
  });
}

for (const [row, what] of [[5, 'the record of what every lamp was sent'], [6, 'the render requests answered'], [7, 'the retry ledger'],
  [8, "the software candle's group sync"]] as const) {
  test(`carried ${row}: the runtime sensor's ${what} is never written by the port`, () => {
    assert.equal(touches(portWrites().outputs, RUNTIME), false);
  });
}

test("carried 9: a room cache's gradients are never written by the port", () => {
  assert.equal(touches(portWrites().outputs, CACHE_A), false);
});

test("a dropped input's turn still leaves a switch of a room that is not live to the old scripts", () => {
  // Break: the turn's own messages (a plug's own button) are filtered only when the input reads, so an unreadable
  // input lets the port take room-a's plug press as an override of its own.
  const plug = id.switch('switch.plug_a');
  const run = (input: HaInput) => {
    const shared = new Shared(sharedStates({ [roomA]: 'on', [roomB]: 'on' }), listed(roomB));
    shared.turn('12:00:00', { kind: 'started' });
    shared.states['switch.plug_a'] = { state: 'on', attributes: {}, last_changed: '2026-09-21T12:00:30+00:00' };
    return shared.turn('12:01:00', input);
  };
  const dropped = run(bridged('ls_commit', { data: { op: 'no such operation' } }));
  assert.match(dropped.dropped ?? '', /no such operation/);
  assert.equal(dropped.state.model.overlays.switches[plug], undefined);
  assert.equal(run({ kind: 'wake' }).state.model.overlays.switches[plug], undefined);
});

/* Close-out round 1 reproducers: `todo` with the finding's id while the defect stands; the fixer drops the mark. */

test("closeout r1 B2/B3: an old scripts' commit to the port's own room, made after a refused write, is not undone by it", () => {
  // B3: the test above checks the commit is kept only for block:room-a, a room the port does not drive. Break (B2):
  // the refused write's whole `overrides` is laid over the newer read, so the old scripts' house hold, which they
  // commit to every room (block:room-b included), is taken back to the port's older hold and written again.
  const shared = new Shared(sharedStates({ [roomA]: 'on', [roomB]: 'on' }), listed(roomB));
  shared.turn('12:00:00', { kind: 'started' });
  shared.turn('12:01:00', holdRoomB, ['sensor']);
  oldCommit(shared, '12:01:05', attributes => {
    for (const target of ['house', roomA, roomB]) {
      (attributes.overrides as JsonObject)[`block:${target}`] = { kind: 'block', target, value: 'day', when: '2026-09-21T12:01:05+00:00',
        created: '2026-09-21T12:01:05+00:00', who: null, via: 'app' };
    }
  });
  const turn = shared.turn('12:01:10', { kind: 'wake' });
  const again = sensorWrite(turn);
  const written = (again?.attributes.overrides as JsonObject | undefined)?.[`block:${roomB}`] as JsonObject | undefined;
  assert.equal(turn.state.model.overlays.blocks[roomB]?.block, 'day',
    `the newer commit holds room-b; the write made again stores block:room-b = ${String(written?.value)}`);
  assert.ok(written === undefined || written.value === 'day', `no write takes block:room-b back to ${String(written?.value)}`);
});
