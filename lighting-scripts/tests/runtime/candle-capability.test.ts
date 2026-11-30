import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseCatalog } from '../../src/adapter/codecs/catalog.ts';
import { decodeConfig } from '../../src/adapter/codecs/config.ts';
import type { KnownFirmware } from '../../src/adapter/codecs/firmware.ts';
import { NO_FIRMWARE } from '../../src/adapter/codecs/firmware.ts';
import { toBulbId, toLampId } from '../../src/adapter/codecs/ids.ts';
import { parseRooms } from '../../src/adapter/codecs/rooms.ts';
import { readRuntimeCatalog } from '../../src/main.ts';

/**
 * Candle runs on the bulb's own firmware, so whether a bulb can run it is what the bulb reports (its OTA file version,
 * `firmware.ts`), never a mark kept by hand: a newly flashed bulb runs the candle once it reports.
 */

const document = { members: { 'light.a': ['light.a_1', 'light.a_2'] }, bulbs: { 'light.a_2': { candle: true } } };
const bulbsOf = (firmware: KnownFirmware) =>
  decodeConfig({ states: {}, rooms: parseRooms({}), labels: {}, timezone: undefined, firmware }, parseCatalog(document)).lamps[toLampId('light.a')]?.bulbs;

test("each bulb runs the firmware it reported; one not heard from is stock", () => {
  // Break: the config ignores what the bulbs report, or takes a bulb not heard from for the candle.
  assert.deepEqual(bulbsOf({ [toBulbId('light.a_1')]: 'candle' }),
    [{ bulb: 'light.a_1', firmware: 'candle' }, { bulb: 'light.a_2', firmware: 'stock' }]);
  assert.deepEqual(bulbsOf({ [toBulbId('light.a_1')]: 'stock', [toBulbId('light.a_2')]: 'candle' }),
    [{ bulb: 'light.a_1', firmware: 'stock' }, { bulb: 'light.a_2', firmware: 'candle' }]);
});

test("the catalog's retired per-bulb candle flag is not read", () => {
  // Break: the hand-set flag still makes a bulb that never reported a candle build run the candle.
  assert.deepEqual(bulbsOf(NO_FIRMWARE), [{ bulb: 'light.a_1', firmware: 'stock' }, { bulb: 'light.a_2', firmware: 'stock' }]);
});

test('a runtime catalog that still carries the retired flags, well formed or not, loads', async () => {
  // Break: the server's catalog, whose flags nobody edits by hand, is refused once the flag is retired.
  const directory = await mkdtemp(join(tmpdir(), 'lighting-candle-'));
  const path = join(directory, 'catalog.json');
  await writeFile(path, JSON.stringify({ groups: {}, effects: {}, members: {}, mode: 'sara',
    bulbs: { 'light.a_1': { candle: true }, 'light.b_1': { candle: 1 } } }));
  await readRuntimeCatalog(path);
});
