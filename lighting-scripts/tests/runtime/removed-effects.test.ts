import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCatalog } from '../../src/adapter/codecs/catalog.ts';
import type { JsonObject } from '../../src/adapter/ha-client.ts';

/**
 * The lamps run Candle and their normal light only; a saved profile that
 * names Breathe or Colour loop shows the normal light instead of failing (`lamp-profiles-codec.test.ts`).
 */

const catalogDocument: JsonObject = {
  effects: { Candle: { channels: ['brightness', 'color'] }, Breathe: { channels: ['brightness'] }, 'Colour loop': { channels: ['color'] },
    'Normal light': { channels: [] } },
  members: { 'light.lamp': ['light.bulb', 'light.second', 'light.off'] },
  topics: { 'light.bulb': 'z2m/bulb/set', 'light.second': 'z2m/second/set', 'light.off': 'z2m/off/set' }, multicast: [],
};
test('the catalog parse drops Breathe and Colour loop, from the effects and from the UI choices', () => {
  const parsed = parseCatalog({ ...catalogDocument, ui_choices: ['Candle', 'Breathe', 'Colour loop', 'Normal light'] });
  assert.deepEqual(Object.keys(parsed.effects), ['Candle', 'Normal light']);
  assert.deepEqual(parsed.ui_choices, ['Candle', 'Normal light']);
});
