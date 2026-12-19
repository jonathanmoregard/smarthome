import assert from 'node:assert/strict';
import test from 'node:test';
import type { HaInput } from '../../src/adapter/codecs/inputs.ts';
import type { Output, Publish } from '../../src/adapter/encode.ts';
import type { EntityState } from '../../src/adapter/ha-client.ts';
import type { AdapterState, Kept, Settled, Turn } from '../../src/adapter/loop.ts';
import { afterOutputs, handleInput } from '../../src/adapter/loop.ts';
import type { RoomsGiven } from '../../src/adapter/live-rooms.ts';
import { NO_BELIEFS } from '../../src/adapter/reconcile.ts';
import type { BulbId, RoomId } from '../../src/domain/types/ids.ts';
import type { FakeBulbs } from './fake-bulbs.ts';
import { SYNTHETIC_FIRMWARE } from './fixtures/synthetic-house.ts';
import { houseView, syntheticStates, world, writeBack } from './fixtures/house-view.ts';

/**
 * A wall switch turned on is a person asking for light (owner, 2026-12-19, "a"): a bulb's power-up, its announce, in a
 * room switched off (the remote's power, a dashboard control) switches the room on, and it shows its block's light. A
 * room already on is unchanged: the bulb is sent its light, as before.
 */

const HOUSE: RoomsGiven = { kind: 'house' };
const STARTING: Kept = { kind: 'starting', beliefs: NO_BELIEFS, share: { kind: 'house' }, firmware: SYNTHETIC_FIRMWARE };
const roomA = 'room-a' as RoomId, bulbA2 = 'bulb-a2' as BulbId, bulbA3 = 'bulb-a3' as BulbId, bulbB1 = 'bulb-b1' as BulbId;

class House {
  readonly states: Record<string, EntityState> = syntheticStates(change => { change['input_text.ls_house_day'] = { state: '', attributes: {} }; });
  readonly bulbs: FakeBulbs = world();
  state: AdapterState | undefined;
  constructor() { writeBack(this.bulbs, this.states); }

  turn(time: string, input: HaInput): Turn & Settled {
    const turn = handleInput(this.state === undefined ? STARTING : { kind: 'running', state: this.state },
      houseView(this.states, `2026-09-21T${time}Z`), input, HOUSE);
    this.bulbs.apply(turn.outputs.flatMap((output: Output) => output.kind === 'publish' ? [output.publish] : []));
    writeBack(this.bulbs, this.states);
    const settled = afterOutputs(turn, turn.outputs.map(() => false));
    this.state = settled.state;
    return { ...turn, ...settled };
  }
}

const roomOff: HaInput = { kind: 'overlay event', event: { op: 'room power', room: roomA, power: 'off' } };
const shows = (house: House, bulb: BulbId) => {
  const shown = house.bulbs.shows(bulb);
  return shown.reach === 'reachable' ? shown.light.power : 'unreachable';
};
const publishedTo = (turn: Turn, bulb: BulbId): Publish[] =>
  turn.outputs.flatMap(output => output.kind === 'publish' && output.publish.topic === `zigbee2mqtt/${bulb}` ? [output.publish] : []);

test('a bulb powered up at the wall in a room switched off switches the room on', () => {
  // Break: the room's off wins, so the bulb that lit at the wall is sent off again and the room stays dark.
  const house = new House();
  house.turn('12:00:00', { kind: 'started' });
  house.turn('12:00:10', roomOff);
  assert.deepEqual([shows(house, bulbA2), shows(house, bulbA3)], ['off', 'off'], 'the room is off');
  house.turn('12:01:00', { kind: 'bulb announced', bulb: bulbA3 });
  assert.equal(house.state?.model.overlays.roomPower[roomA], 'on', 'the room is switched on');
  house.turn('12:01:03', { kind: 'wake' });
  assert.deepEqual([shows(house, bulbA2), shows(house, bulbA3)], ['on', 'on'], 'the room shows its light');
});

test('a bulb powered up in a room already on changes no room\'s power', () => {
  // Break: the announce toggles the room, or writes a power nobody asked for.
  const house = new House();
  house.turn('12:00:00', { kind: 'started' });
  const before = structuredClone(house.state?.model.overlays.roomPower);
  house.turn('12:01:00', { kind: 'bulb announced', bulb: bulbB1 });
  assert.deepEqual(house.state?.model.overlays.roomPower, before);
  assert.equal(publishedTo(house.turn('12:01:03', { kind: 'wake' }), bulbB1).length, 1, 'the bulb is sent its light, as before');
});
