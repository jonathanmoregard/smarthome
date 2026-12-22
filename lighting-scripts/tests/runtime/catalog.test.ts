import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCatalog, parseDeployedCatalog, emptyCatalog } from '../../src/adapter/codecs/catalog.ts';
import type { JsonObject } from '../../src/adapter/ha-client.ts';
import { toCatalogEffectName } from '../../src/adapter/codecs/ids.ts';

/**
 * The runtime catalog arrives as JSON from three edges (the catalog file, the HA snapshot, the parity harness RPC).
 * These tests pin the parse decisions that are not mechanical.
 */

const minimal: JsonObject = { members: {}, groups: {}, effects: {} };
const PULSE = toCatalogEffectName('Pulse'), CANDLE = toCatalogEffectName('Candle');

test('a non-mapping members rejects the whole catalog', () => {
  // Break: a silent {} here makes every lamp lose its physical members, so
  // effects_frame_plan emits nothing and the lights simply stop responding.
  assert.throws(() => parseCatalog({ ...minimal, members: 0 }), /members must be an object/);
  assert.throws(() => parseCatalog({ ...minimal, members: null }), /members must be an object/);
  assert.throws(() => parseCatalog({ ...minimal, members: [] }), /members must be an object/);
});

test('a members entry that is not a list of strings rejects the catalog', () => {
  // Break: a non-string member flows into an MQTT topic lookup and publishes
  // to `undefined`, which silently addresses nothing.
  assert.throws(() => parseCatalog({ ...minimal, members: { 'light.a': 'light.a_1' } }), /members/);
  assert.throws(() => parseCatalog({ ...minimal, members: { 'light.a': [1] } }), /members/);
  assert.deepEqual(parseCatalog({ ...minimal, members: { 'light.a': ['light.a_1'] } }).members,
    { 'light.a': ['light.a_1'] });
});

test('an effect without a renderer is accepted, because nothing renders frames', () => {
  // The bulbs run the effect, so nothing reads a renderer; requiring one would fail the load for every catalog reader.
  assert.deepEqual(parseCatalog({ ...minimal, effects: { Pulse: {} } }).effects[PULSE], { channels: [] });
  assert.deepEqual(parseCatalog({ ...minimal, effects: { Candle: { renderer: 7 } } }).effects[CANDLE], { channels: [] });
  const parsed = parseCatalog({ ...minimal, effects: { Candle: { renderer: 'fx_candle', channels: ['brightness'] } } });
  assert.deepEqual(parsed.effects[CANDLE], { channels: ['brightness'] });
});

test('an effect may declare no channels, and that is an empty list', () => {
  // state-store treats a missing channel list as absence, not as an error.
  assert.deepEqual(parseCatalog({ ...minimal, effects: { Candle: { renderer: 'fx' } } }).effects[CANDLE],
    { channels: [] });
});

test('an absent ui_choices stays absent so the two-choice fallback still fires', () => {
  // effects_ui_catalog publishes ['Normal Light', 'Candle'] when the catalog names no choices; an empty list would
  // strip the effect picker from every HA light.
  assert.equal(parseCatalog(minimal).ui_choices, undefined);
  assert.deepEqual(parseCatalog({ ...minimal, ui_choices: ['Normal Light'] }).ui_choices, ['Normal Light']);
  assert.throws(() => parseCatalog({ ...minimal, ui_choices: 'Normal Light' }), /ui_choices/);
});

test('fields no consumer raises on default to empty instead of absent', () => {
  // Each is only iterated or looked up, and every consumer treats a missing one as nothing.
  const parsed = parseCatalog(minimal);
  assert.deepEqual(parsed.baseline_groups, {});
  assert.deepEqual(parsed.multicast, []);
  assert.deepEqual(parsed.topics, {});
  assert.deepEqual(parsed.processors, {});
  assert.deepEqual(parsed.remotes, {});
});

test('the two row arrays keep absence distinct from emptiness', () => {
  // Break: effects_ui_sync raises when the document names no rows, so a [] default would let a catalog that forgot
  // its UI rows publish nothing instead of complaining.
  const parsed = parseCatalog(minimal);
  assert.equal(parsed.ui_rows, undefined);
  assert.equal(parsed.ui_discovery, undefined);
  assert.deepEqual(parseCatalog({ ...minimal, ui_rows: [] }).ui_rows, []);
  assert.throws(() => parseCatalog({ ...minimal, ui_rows: {} }), /ui_rows must be an array/);
});

test('the discovery rows are parsed once, at load, a malformed one passed over', () => {
  // Break: ui_discovery stays raw JSON, re-read every turn by the dashboard sync.
  const config = { unique_id: 'ep_room_a_all', name: 'Room A' };
  const parsed = parseCatalog({ ...minimal, ui_discovery: [{ entity: 'light.ep_room_a_all', config }, { entity: 'light.no_id', config: {} }, 'x'] });
  assert.deepEqual(parsed.ui_discovery, [{ entity: 'light.ep_room_a_all', uniqueId: 'ep_room_a_all', config }]);
});

test('multicast records are carried through unvalidated', () => {
  // effects_group_plan skips an unverified group, a missing topic or a one-member group; parsing them strictly here
  // would turn that skip into a raise.
  const groups = [{ verified: false }, { topic: 7 }, { members: ['light.a'] }, 'not even a record'];
  assert.deepEqual(parseCatalog({ ...minimal, multicast: groups }).multicast, groups);
  assert.throws(() => parseCatalog({ ...minimal, multicast: {} }), /multicast must be an array/);
});

test('unknown document fields are absent from the parsed view', () => {
  // Unknown fields stay in the raw document the effects_catalog shim serves. `phases` and `renderer` are not read:
  // the bulbs run every effect, so a malformed one must not fail the load.
  const parsed = parseCatalog({ ...minimal, budget: 12, phases: { 'light.a': null }, something_new: { a: 1 } });
  assert.ok(!Object.hasOwn(parsed, 'something_new'));
  assert.ok(!Object.hasOwn(parsed, 'budget'));
  assert.ok(!Object.hasOwn(parsed, 'phases'));
});

test('topic values must be strings', () => {
  // Topics are published to; a number would reach the MQTT layer as a topic of `7`.
  assert.throws(() => parseCatalog({ ...minimal, topics: { 'light.a_1': 7 } }), /topics/);
  assert.deepEqual(parseCatalog({ ...minimal, topics: { 'light.a_1': 'zigbee2mqtt/a' } }).topics,
    { 'light.a_1': 'zigbee2mqtt/a' });
});

test('a processor may omit its remote adjustment, and a present one must be a string', () => {
  // Resolution defaults the adjustment per processor name when the key is absent. The record's other fields are not
  // parsed, since nothing reads them and captured fixtures omit `animated`.
  const absent = parseCatalog({ ...minimal, processors: { 'Normal light': {} } });
  assert.equal(absent.processors['Normal light']?.remote_adjustment, undefined);
  assert.deepEqual(parseCatalog({ ...minimal, processors: { 'Normal light': { animated: 'not a boolean' } } }).processors,
    { 'Normal light': { remote_adjustment: undefined } });
  assert.throws(() => parseCatalog({ ...minimal, processors: { Normal: { remote_adjustment: 3 } } }),
    /remote_adjustment/);
});

test('a remote must name its device and source', () => {
  // The engine spreads the remote record into the gesture handler's arguments.
  assert.deepEqual(parseCatalog({ ...minimal, remotes: { studio: { device_id: 'abc', source: 'light.studio' } } }).remotes,
    { studio: { device_id: 'abc', source: 'light.studio' } });
  assert.throws(() => parseCatalog({ ...minimal, remotes: { studio: { source: 'light.studio' } } }), /device_id/);
});

test('a partial catalog parses, because requiring a registry is the loading edge\'s job', () => {
  // parseDeployedCatalog refuses a catalog without members, groups and effects. Repeating that here would reject the
  // single-script snapshots that carry only the collection under test.
  assert.deepEqual(parseCatalog({}).members, {});
  assert.deepEqual(parseCatalog({ members: { 'light.a': ['light.a_1'] } }).effects, {});
  assert.throws(() => parseCatalog({ groups: 7 }), /groups must be an object/);
});

test('a missing catalog is an explicit empty catalog, not a parse error', () => {
  // Most scripts never read the catalog, and the unit suite's snapshots omit it; emptyCatalog() lets the context hold
  // a real Catalog rather than an optional one.
  const empty = emptyCatalog();
  assert.deepEqual(empty.members, {});
  assert.deepEqual(empty.effects, {});
  assert.equal(empty.ui_choices, undefined);
  assert.equal(empty.ui_rows, undefined);
});

test('a non-mapping document is rejected', () => {
  assert.throws(() => parseCatalog([]), /catalog must be an object/);
  assert.throws(() => parseCatalog('{}'), /catalog must be an object/);
  assert.throws(() => parseCatalog(null), /catalog must be an object/);
});

test('a bulb listed under two lamps rejects the catalog, naming the bulb and both lamps', () => {
  // Break: two lamps send one bulb different lights in one dispatch; the group planner drops its row as a conflict
  // and the bulb gets nothing.
  assert.throws(() => parseCatalog({ ...minimal, members: { 'light.a': ['light.bulb_1'], 'light.b': ['light.b_1', 'light.bulb_1'] } }),
    /light\.bulb_1.*light\.a.*light\.b/);
});

test('a lamp listing the same bulb twice still owns it alone', () => {
  assert.deepEqual(parseCatalog({ ...minimal, members: { 'light.a': ['light.a_1', 'light.a_1'] } }).members,
    { 'light.a': ['light.a_1', 'light.a_1'] });
});

test('a catalog remote whose source spells a dashboard or native key is refused when the catalog is parsed', () => {
  // Break: the source stays plain text, so the catalog loads and the refusal waits for the first press.
  for (const source of ['ui:light.studio', 'native:room:studio']) {
    assert.throws(() => parseCatalog({ ...minimal, remotes: { studio: { device_id: 'abc', source } } }),
      /A remote source must not begin/, source);
  }
});

test('a deployed catalog names its members, groups and effects', () => {
  // Break: the live process starts on a catalog with no members.
  assert.throws(() => parseDeployedCatalog({ groups: {}, effects: {} }), /catalog\.members must be an object/);
  assert.throws(() => parseDeployedCatalog({ members: {}, effects: {} }), /catalog\.groups must be an object/);
  assert.deepEqual(parseDeployedCatalog({ members: {}, groups: {}, effects: {}, mode: 'evening' }).members, {});
});

test("the catalog names the house's mode, and each name Home Assistant spells from it", () => {
  // The mode's name is the household's, so it is configuration, not code. Break: a name built in.
  assert.deepEqual(parseCatalog({ ...minimal, mode: 'evening' }).mode, {
    name: 'evening', script: 'ls_evening_mode', switched: 'automation.lighting_schedule_evening_mode_switch',
    mirror: 'input_boolean.ls_evening_mode_mirror',
  });
  assert.equal(parseCatalog(minimal).mode, undefined);
  for (const name of ['', 'Evening', 'evening mode', 7]) {
    assert.throws(() => parseCatalog({ ...minimal, mode: name }), /catalog\.mode/, String(name));
  }
  // Break: the live process starts with no mode, and every mode press is dropped as not an input.
  assert.throws(() => parseDeployedCatalog({ members: {}, groups: {}, effects: {} }), /catalog\.mode must be/);
});
