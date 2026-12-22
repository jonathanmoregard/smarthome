import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRooms } from '../../src/adapter/codecs/rooms.ts';

const areas = { 'light.lamp': 'studio', remote_device: 'kitchen', 'switch.plug': 'hall' };

test("a device's room is its remote's room; an entity is not a remote", () => {
  assert.deepEqual(parseRooms(areas).ofRemote, { remote_device: 'kitchen' });
});

test('every entity and device keeps its room under its own id', () => {
  assert.deepEqual(parseRooms(areas).ofId, areas);
});
