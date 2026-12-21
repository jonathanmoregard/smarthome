import assert from 'node:assert/strict';
import test from 'node:test';
import type { Catalog } from '../../src/adapter/codecs/catalog.ts';
import { parseCatalog } from '../../src/adapter/codecs/catalog.ts';
import type { HaInput } from '../../src/adapter/codecs/inputs.ts';
import { haInput } from '../../src/adapter/codecs/inputs.ts';
import { toBulbId, toInstant, toKelvin, toLampId, toLevel, toMqttTopic, toRoomId } from '../../src/adapter/codecs/ids.ts';
import { portSwitch } from '../../src/adapter/codecs/rooms.ts';
import type { Ask, Output, Publish } from '../../src/adapter/encode.ts';
import { publishes } from '../../src/adapter/encode.ts';
import type { EntityState, JsonValue } from '../../src/adapter/ha-client.ts';
import type { BulbGroups } from '../../src/adapter/codecs/bulb-groups.ts';
import { bulbGroups } from '../../src/adapter/codecs/bulb-groups.ts';
import { bulbTopics } from '../../src/adapter/codecs/config.ts';
import type { AdapterState, Kept, Settled, Turn } from '../../src/adapter/loop.ts';
import { afterOutputs, catalogChanged, handleInput } from '../../src/adapter/loop.ts';
import type { RoomsGiven } from '../../src/adapter/live-rooms.ts';
import type { Beliefs, Observed } from '../../src/adapter/reconcile.ts';
import {
  ASK_GAP, ASKS_PER_TURN, backOn, MIN_GAP, NO_BELIEFS, nextPlan, ownTopic, REAPPLY_LIMIT, REAPPLY_WINDOW, REPORT_WAIT, RETRY_CAP, RETRY_FIRST,
} from '../../src/adapter/reconcile.ts';
import type { BulbId, RoomId } from '../../src/domain/types/ids.ts';
import { entriesOf } from '../../src/domain/types/ids.ts';
import type { MqttTopic } from '../../src/adapter/codecs/ids.ts';
import type { LampLight, Level } from '../../src/domain/types/light.ts';
import type { LightingState } from '../../src/domain/lighting-state.ts';
import type { Instant, Seconds } from '../../src/domain/types/time.ts';
import { FakeBulbs, lit } from './fake-bulbs.ts';
import type { FakeBulb, FakeLight } from './fake-bulbs.ts';
import { parked } from './support/resends.ts';
import { SYNTHETIC_FIRMWARE, syntheticHouse } from './fixtures/synthetic-house.ts';
import { CATALOG, houseView, syntheticStates, world, writeBack } from './fixtures/house-view.ts';

/**
 * Close-out review of the read-back (2026-12-20): each test is named after its finding and asserts the behaviour the
 * finding says is missing, so it fails while the defect stands. Finding 5's tests pin the ask step's limits (the cap
 * per turn, no ask to a bulb sent in the same turn, no ask to a bulb the turn does not drive).
 */

const HOUSE: RoomsGiven = { kind: 'house' };
const roomA = toRoomId('room-a'), roomB = toRoomId('room-b');
const bulbA1 = toBulbId('bulb-a1'), bulbA2 = toBulbId('bulb-a2'), bulbA3 = toBulbId('bulb-a3'), bulbB1 = toBulbId('bulb-b1');
const instant = (time: string): Instant => toInstant(Date.parse(`2026-09-21T${time}Z`) / 1000);
const clock = (at: Instant): string => new Date(at * 1000).toISOString().slice(11, 23);
const listed = (...rooms: RoomId[]): RoomsGiven => ({ kind: 'listed', rooms: new Set(rooms) });

/**
 * A house whose turns are read with the heard times `heard` holds, whose publishes `lost` says were lost never reach a
 * bulb, and whose port drives the rooms `given` names whose port switch is on.
 */
class House {
  readonly states: Record<string, EntityState>;
  readonly bulbs: FakeBulbs = world();
  state: AdapterState | undefined;
  heard: Record<BulbId, Instant> = {};
  readonly given: RoomsGiven;
  readonly lost: (publish: Publish) => boolean;
  constructor({ given = HOUSE, lost = () => false, portOn = [] }:
    { given?: RoomsGiven; lost?: (publish: Publish) => boolean; portOn?: readonly RoomId[] } = {}) {
    this.given = given; this.lost = lost;
    this.states = syntheticStates(change => {
      change['input_text.ls_house_day'] = { state: '', attributes: {} };
      for (const room of portOn) change[portSwitch(room)] = { state: 'on', attributes: {}, last_changed: '2026-09-21T10:00:00+00:00' };
    });
    writeBack(this.bulbs, this.states);
  }

  turn(at: Instant, input: HaInput, kept?: Kept): Turn & Settled {
    const view = { ...houseView(this.states, `2026-09-21T${clock(at)}Z`), heard: this.heard };
    const starting: Kept = { kind: 'starting', beliefs: NO_BELIEFS, share: { kind: 'house' }, firmware: SYNTHETIC_FIRMWARE };
    const turn = handleInput(kept ?? (this.state === undefined ? starting : { kind: 'running', state: this.state }), view, input, this.given);
    this.bulbs.apply(turn.outputs.flatMap((output: Output) => output.kind === 'publish' ? [output.publish] : []), this.lost);
    writeBack(this.bulbs, this.states);
    const settled = afterOutputs(turn, turn.outputs.map(() => false));
    this.state = settled.state;
    return { ...turn, ...settled };
  }

  /** A room's port switch moved: on hands the room to the port, off hands it back to the old scripts. */
  portSwitched(room: RoomId, power: 'on' | 'off'): void {
    this.states[portSwitch(room)] = { state: power, attributes: {}, last_changed: '2026-09-21T10:00:00+00:00' };
  }

  /** The bulb lights at full, cool white, as another command crossing ours mid-fade left the window lamp. */
  litWhite(bulb: BulbId): void {
    this.bulbs.apply([{ topic: toMqttTopic(`zigbee2mqtt/${bulb}`), payload: { brightness: 254 as Level, color_temp: 250, transition: 1 as Seconds } }]);
    writeBack(this.bulbs, this.states);
  }
}

const roomOff: HaInput = { kind: 'overlay event', event: { op: 'room power', room: roomA, power: 'off' } };
/** Home Assistant's `lamp_on` for a lamp that went from off to on, read by the codec as the host reads it. */
function lampOn(entity: string): HaInput {
  const input = haInput('automation.lighting_schedule_engine', { trigger: { id: 'lamp_on', entity_id: entity } }, undefined);
  assert.ok(input !== undefined);
  return input;
}
const lampA2On: HaInput = lampOn('light.lamp_a2');
const asks = (turn: Turn): Ask[] => turn.outputs.flatMap(output => output.kind === 'ask' ? [output.ask] : []);
const asksTo = (turn: Turn, bulb: BulbId): Ask[] => asks(turn).filter(ask => ask.bulb === bulb);
const publishedTo = (turn: Turn, bulb: BulbId): Publish[] =>
  turn.outputs.flatMap(output => output.kind === 'publish' && output.publish.topic === `zigbee2mqtt/${bulb}` ? [output.publish] : []);
const beliefOf = (house: House, bulb: BulbId) => house.state?.beliefs.bulbs[bulb];
/** The next turn's time: when the last asked to be woken, at least half a second on, at most a minute. */
const nextAt = (at: Instant, turn: Settled): Instant => toInstant(Math.max(at + 0.5, Math.min(turn.wakeAt ?? at + 60, at + 60)));

test('finding 1: a candle send a lit candle bulb never received is sent again, though its ask is answered on', () => {
  // Break: the ask asks the power only, and its answer makes the bulb heard after the send, so the silence that
  // origin/main reads as the lost send it retries is no longer seen, and the bulb is left white for good.
  const house = new House({ lost: publish => publish.topic === `zigbee2mqtt/${bulbA1}` });
  house.heard = { [bulbA1]: instant('18:29:00') };
  const start = house.turn(instant('18:30:00'), { kind: 'started' });
  const sent = beliefOf(house, bulbA1);
  assert.ok(sent?.kind === 'sent' && sent.shows.power === 'on' && sent.shows.firmwareEffect === 'candle', 'the cosy candle is sent');
  assert.ok(publishedTo(start, bulbA1).length > 0);
  let at = nextAt(instant('18:30:00'), start), resent = 0;
  while (at < instant('18:31:00')) {
    const turn = house.turn(at, { kind: 'wake' });
    resent += publishedTo(turn, bulbA1).length;
    // Zigbee2MQTT answers the /get with the bulb's state: on, at full white, as the lost send left it.
    if (asksTo(turn, bulbA1).length > 0) house.heard = { [bulbA1]: toInstant(at + 0.3) };
    at = nextAt(at, turn);
  }
  const shown = house.bulbs.shows(bulbA1);
  assert.deepEqual(shown.reach === 'reachable' && shown.light.power === 'on' ? shown.light.effect : shown, 'none', 'the bulb never got the candle');
  assert.ok(resent > 0, `the lost candle is sent again within the minute; belief: ${JSON.stringify(beliefOf(house, bulbA1))}`);
});

test('finding 2: a bulb that answers on to every off is parked by the flap limit when Home Assistant reports its lamp on', () => {
  // Break: the answer that lights the lamp fires Home Assistant's lamp_on, whose turn forgets the asked bulb and its
  // put-backs (it was sent off, so our send did not light it), and the bulb is sent off for ever.
  const house = new House();
  house.heard = { [bulbA3]: instant('11:59:00') };
  house.turn(instant('12:00:00'), { kind: 'started' });
  house.heard = { [bulbA3]: instant('12:00:01') };
  house.turn(instant('12:00:10'), roomOff);
  house.heard = { [bulbA3]: instant('12:00:11') };
  let at = instant('12:00:16'), offs = 1, input: HaInput = { kind: 'wake' };
  for (let step = 0; step < 80 && !parked(house.state?.beliefs, bulbA3); step++) {
    const turn = house.turn(at, input);
    input = { kind: 'wake' };
    if (publishedTo(turn, bulbA3).length > 0) { offs++; house.heard = { [bulbA3]: toInstant(at + 0.1) }; }
    if (asksTo(turn, bulbA3).length > 0) { house.litWhite(bulbA3); house.heard = { [bulbA3]: toInstant(at + 0.3) }; input = lampA2On; }
    at = toInstant(Math.max(at + 0.5, turn.wakeAt ?? at + 60));
  }
  assert.ok(parked(house.state?.beliefs, bulbA3), `sent off ${offs} times, never parked`);
  assert.equal(offs, 1 + REAPPLY_LIMIT, 'the room\'s off and a put-back for each the flap limit allows');
});

test('finding 3: a heard bulb of a room handed back does not wake the port every second', () => {
  // Break: the next ask's wake counts every heard bulb, the ask itself only the bulbs the turn drives, so a settled,
  // unasked send to a bulb of a room handed back asks for a wake a second on, every turn, without end.
  const house = new House({ given: listed(roomA), portOn: [roomA] });
  house.heard = { [bulbA3]: instant('11:59:00') };
  house.turn(instant('12:00:00'), { kind: 'started' });
  house.heard = { [bulbA3]: instant('12:00:01') };
  house.portSwitched(roomA, 'off');
  let at = instant('12:00:02'), last: (Turn & Settled) | undefined;
  for (let step = 0; step < 40; step++) {
    last = house.turn(at, { kind: 'wake' });
    at = nextAt(at, last);
  }
  assert.ok(last !== undefined);
  const after = last.wakeAt === undefined ? undefined : last.wakeAt - last.now;
  assert.ok(after === undefined || after > ASK_GAP, `the 40th turn, at ${clock(last.now)}, asks to be woken ${String(after)} s on`);
});

test('finding 4: a send asked before a restart is not failed for an answer the new run could not hear', () => {
  // Break: the asked send's wait for its answer has no heard-this-run guard (the silent send's has), so a restart,
  // which hears nothing yet, fails it at once and sends the bulb the light it already shows.
  const shows = { power: 'on', level: toLevel(220), colour: { kind: 'kelvin', kelvin: toKelvin(4000) }, firmwareEffect: 'none' } as const;
  const beliefs: Beliefs = { switches: {}, resends: {}, bulbs: { [bulbA3]: { kind: 'sent', shows, sentAt: instant('11:58:50'), settlesAt: instant('11:58:55.200'),
    reportedWhenSent: { power: 'on', level: toLevel(254), colour: undefined }, readBack: { kind: 'asked', at: instant('11:59:00') } } } };
  const house = new House();
  house.bulbs.set(bulbA3, { reach: 'reachable', light: lit(220, { kind: 'kelvin', kelvin: toKelvin(4000) }) });
  writeBack(house.bulbs, house.states);
  const start = house.turn(instant('12:00:00'), { kind: 'started' }, { kind: 'starting', beliefs, share: { kind: 'house' }, firmware: SYNTHETIC_FIRMWARE });
  let at = nextAt(instant('12:00:00'), start), resent = publishedTo(start, bulbA3).length;
  while (at < instant('12:00:30')) {
    const turn = house.turn(at, { kind: 'wake' });
    resent += publishedTo(turn, bulbA3).length;
    at = nextAt(at, turn);
  }
  assert.equal(resent, 0, `the bulb shows what it was sent; belief: ${JSON.stringify(beliefOf(house, bulbA3))}`);
});

test('finding 5a: a room settling at once is asked at most ASKS_PER_TURN bulbs a turn, the rest the next turn', () => {
  // Break: the cap is dropped, and every bulb of the house is asked in one burst.
  const house = new House();
  house.heard = { [bulbA1]: instant('11:59:00'), [bulbA2]: instant('11:59:00'), [bulbA3]: instant('11:59:00'), [bulbB1]: instant('11:59:00') };
  house.turn(instant('12:00:00'), { kind: 'started' });
  house.heard = { [bulbA1]: instant('12:00:01'), [bulbA2]: instant('12:00:01'), [bulbA3]: instant('12:00:01'), [bulbB1]: instant('12:00:01') };
  const first = house.turn(instant('12:00:06'), { kind: 'wake' });
  assert.equal(asks(first).length, ASKS_PER_TURN);
  assert.equal(first.wakeAt, toInstant(instant('12:00:06') + ASK_GAP), 'woken a gap on for the rest');
  const second = house.turn(instant('12:00:07'), { kind: 'wake' });
  assert.deepEqual([...asks(first), ...asks(second)].map(ask => ask.bulb).sort(), [bulbA1, bulbA2, bulbA3, bulbB1]);
});

test('finding 5b: a bulb sent anew in the turn its last send would be asked is not asked in that turn', () => {
  // Break: the bulb is asked about the send it is being sent over, and the ask is put on the new send, whose echo
  // then reads as its answer.
  const house = new House();
  house.heard = { [bulbA3]: instant('11:59:00') };
  house.turn(instant('12:00:00'), { kind: 'started' });
  house.heard = { [bulbA3]: instant('12:00:01') };
  const off = house.turn(instant('12:00:06'), roomOff);
  assert.equal(publishedTo(off, bulbA3).length, 1, 'the room\'s off is sent');
  assert.deepEqual(asksTo(off, bulbA3), []);
  const sent = beliefOf(house, bulbA3);
  assert.deepEqual(sent?.kind === 'sent' ? [sent.shows.power, sent.readBack.kind] : sent?.kind, ['off', 'unasked']);
});

test('finding 5c: a heard bulb of a room the turn does not drive is not asked', () => {
  // Break: the ask step takes every heard bulb, and asks one the old scripts drive.
  const house = new House({ given: listed(roomA, roomB), portOn: [roomA, roomB] });
  house.heard = { [bulbA3]: instant('11:59:00'), [bulbB1]: instant('11:59:00') };
  house.turn(instant('12:00:00'), { kind: 'started' });
  house.heard = { [bulbA3]: instant('12:00:01'), [bulbB1]: instant('12:00:01') };
  house.portSwitched(roomB, 'off');
  const settled = house.turn(instant('12:00:06'), { kind: 'wake' });
  assert.deepEqual(asks(settled).map(ask => ask.bulb), [bulbA3], 'the driven room\'s bulb only');
});

/**
 * A heard bulb that goes off on its own `delays[n]` after its n-th on-send, the delays taken in turn, for up to 20
 * minutes, its n-th ask unanswered where `silent(n)`: whether it was parked, how many times it was lit, and its last
 * belief.
 */
function flapping(delays: readonly Seconds[], silent: (ask: number) => boolean = () => false):
  { parked: boolean; ons: number; at: Instant; belief: string } {
  const house = new House();
  house.heard = { [bulbA3]: instant('11:59:00') };
  let at = instant('12:00:00'), turn = house.turn(at, { kind: 'started' });
  let ons = 0, asks = 0, offAt: Instant | undefined;
  while (at < instant('12:20:00') && !parked(house.state?.beliefs, bulbA3)) {
    if (publishedTo(turn, bulbA3).length > 0) {
      // Zigbee2MQTT echoes the send; the bulb goes off on its own a while after each on.
      house.heard = { [bulbA3]: toInstant(at + 0.1) };
      const shown = house.bulbs.shows(bulbA3);
      if (shown.reach === 'reachable' && shown.light.power === 'on') {
        offAt = toInstant(at + (delays[ons % delays.length] ?? 8));
        ons++;
      }
    }
    // Zigbee2MQTT answers the /get with what the bulb shows then, unless this ask is one the bulb never answers.
    if (asksTo(turn, bulbA3).length > 0) {
      if (!silent(asks)) house.heard = { [bulbA3]: toInstant(at + 0.3) };
      asks++;
    }
    const next = nextAt(at, turn);
    if (offAt !== undefined && offAt <= next) {
      house.bulbs.set(bulbA3, { reach: 'reachable', light: { power: 'off' } });
      writeBack(house.bulbs, house.states);
      house.heard = { [bulbA3]: offAt };
      offAt = undefined;
    }
    at = next;
    turn = house.turn(at, { kind: 'wake' });
  }
  return { parked: parked(house.state?.beliefs, bulbA3), ons, at,
    belief: JSON.stringify({ belief: beliefOf(house, bulbA3), resends: house.state?.beliefs.resends[bulbA3] }) };
}

test('round 2 finding 1: a heard bulb that goes off 8 s and 30 s after its on-sends in turn is parked', () => {
  // Break: an off inside the asked window fails the send, which drops its put-backs; the next off, past the read,
  // is a put-back, which drops its failures; so neither the failure count nor the flap limit is ever reached.
  const run = flapping([8 as Seconds, 30 as Seconds]);
  assert.ok(run.parked, `lit ${run.ons} times by ${clock(run.at)}, never parked; belief: ${run.belief}`);
});

test('round 2 finding 1: a heard bulb that goes off within its asked window four times, then later, is parked', () => {
  // Break: the four offs in the asked window are failed sends, and the fifth, past the read, a put-back that clears
  // them; a round lasts so long that the flap window never holds its limit of put-backs, so it is never parked.
  const run = flapping([8 as Seconds, 8 as Seconds, 8 as Seconds, 8 as Seconds, 45 as Seconds]);
  assert.ok(run.parked, `lit ${run.ons} times by ${clock(run.at)}, never parked; belief: ${run.belief}`);
});

/** A house whose catalog may be reloaded without some bulbs' topics (`dropped`), read on every turn after. */
class ReloadedHouse extends House {
  catalog: Catalog | undefined;

  /** The catalog is reloaded without `bulbs`' topics; the next turn reads the config again, as the host has it. */
  dropTopics(...bulbs: BulbId[]): void {
    const topics = Object.fromEntries(Object.entries(CATALOG.topics as Record<string, string>).filter(([bulb]) => !bulbs.includes(bulb as BulbId)));
    this.catalog = parseCatalog({ ...CATALOG, topics });
    if (this.state !== undefined) this.state = (catalogChanged({ kind: 'running', state: this.state }) as Extract<Kept, { kind: 'running' }>).state;
  }

  override turn(at: Instant, input: HaInput, kept?: Kept): Turn & Settled {
    const read = houseView(this.states, `2026-09-21T${clock(at)}Z`);
    const view = { ...read, catalog: this.catalog ?? read.catalog, heard: this.heard };
    const starting: Kept = { kind: 'starting', beliefs: NO_BELIEFS, share: { kind: 'house' }, firmware: SYNTHETIC_FIRMWARE };
    const turn = handleInput(kept ?? (this.state === undefined ? starting : { kind: 'running', state: this.state }), view, input, this.given);
    this.bulbs.apply(turn.outputs.flatMap((output: Output) => output.kind === 'publish' ? [output.publish] : []), this.lost);
    writeBack(this.bulbs, this.states);
    const settled = afterOutputs(turn, turn.outputs.map(() => false));
    this.state = settled.state;
    return { ...turn, ...settled };
  }
}

test('a heard bulb that keeps going off, every other ask of it unanswered, is parked by the flap limit', () => {
  // Variant of round 2 finding 1: an unanswered ask fails the send, and a failed send that forgot the put-backs before
  // it would reset the flap count each time, so a bulb on a weak link that keeps going off would never be parked.
  const run = flapping([30 as Seconds], ask => ask % 2 === 1);
  assert.ok(run.parked, `lit ${run.ons} times by ${clock(run.at)}, never parked; belief: ${run.belief}`);
});

test('round 2 finding 2: a heard bulb whose topic a catalog reload dropped after its echo does not wake the port every second', () => {
  // Break: the ask step skips a bulb with no topic, but the next ask's wake still counts it, so its settled, unasked
  // send asks for a wake a second on, every turn, without end.
  const house = new ReloadedHouse();
  house.heard = { [bulbA3]: instant('11:59:00') };
  const start = house.turn(instant('12:00:00'), { kind: 'started' });
  assert.equal(publishedTo(start, bulbA3).length, 1, 'control: the start sends bulb-a3 its light');
  house.heard = { [bulbA3]: instant('12:00:01') };
  house.dropTopics(bulbA3);
  let at = instant('12:00:02'), last: (Turn & Settled) | undefined, asked = 0;
  for (let step = 0; step < 40; step++) {
    last = house.turn(at, { kind: 'wake' });
    asked += asksTo(last, bulbA3).length;
    at = nextAt(at, last);
  }
  assert.ok(last !== undefined);
  assert.equal(asked, 0, 'control: a bulb with no topic is never asked');
  const after = last.wakeAt === undefined ? undefined : last.wakeAt - last.now;
  assert.ok(after === undefined || after > ASK_GAP, `the 40th turn, at ${clock(last.now)}, asks to be woken ${String(after)} s on`);
});

/**
 * A house whose Home Assistant states are Zigbee2MQTT's cache, not the bulbs: a publish moves the cache, and the bulbs
 * it reaches unless `lost` says they never took it (another command crossing ours, the echo still saying ours); an ask
 * reads the bulb into the cache. Each publish is heard on its bulbs' topics 0.1 s on, each ask's answer 0.3 s on. The
 * catalog may hold Zigbee groups (`multicast`), which both the bulbs and the cache take.
 */
class CachedHouse extends House {
  readonly catalog: Catalog;
  readonly groups: BulbGroups;
  readonly topics: Readonly<Record<BulbId, MqttTopic>>;
  override readonly bulbs: FakeBulbs;
  readonly cache: FakeBulbs;

  constructor({ lost = () => false, multicast = [] }: { lost?: (publish: Publish) => boolean; multicast?: JsonValue[] } = {}) {
    super({ lost });
    this.catalog = parseCatalog({ ...CATALOG, multicast });
    this.groups = bulbGroups(this.catalog);
    this.topics = bulbTopics(this.catalog);
    this.bulbs = new FakeBulbs(this.topics, this.groups);
    this.cache = new FakeBulbs(this.topics, this.groups);
    writeBack(this.cache, this.states);
  }

  /** The bulbs a publish reaches: the one on its topic, or a group's members. */
  reached(publish: Publish): readonly BulbId[] {
    const group = this.groups.find(candidate => candidate.topic === publish.topic);
    return group !== undefined ? group.members : entriesOf(this.topics).flatMap(([bulb, topic]) => topic === publish.topic ? [bulb] : []);
  }

  override turn(at: Instant, input: HaInput, kept?: Kept): Turn & Settled {
    const view = { ...houseView(this.states, `2026-09-21T${clock(at)}Z`), catalog: this.catalog, heard: this.heard };
    const starting: Kept = { kind: 'starting', beliefs: NO_BELIEFS, share: { kind: 'house' }, firmware: SYNTHETIC_FIRMWARE };
    const turn = handleInput(kept ?? (this.state === undefined ? starting : { kind: 'running', state: this.state }), view, input, this.given);
    const sent = turn.outputs.flatMap((output: Output) => output.kind === 'publish' ? [output.publish] : []);
    this.cache.apply(sent);
    this.bulbs.apply(sent, this.lost);
    const heard: Record<BulbId, Instant> = { ...this.heard };
    for (const publish of sent) for (const bulb of this.reached(publish)) heard[bulb] = toInstant(at + 0.1);
    for (const ask of asks(turn)) {
      this.cache.set(ask.bulb, this.bulbs.shows(ask.bulb));
      heard[ask.bulb] = toInstant(at + 0.3);
    }
    this.heard = heard;
    writeBack(this.cache, this.states);
    const settled = afterOutputs(turn, turn.outputs.map(() => false));
    this.state = settled.state;
    return { ...turn, ...settled };
  }

  /** Wake turns from `from` until `until`, each at the time the last asked for; the turns, in order. */
  run(from: Instant, until: Instant): (Turn & Settled)[] {
    const turns: (Turn & Settled)[] = [];
    for (let at = from; at < until;) {
      const turn = this.turn(at, { kind: 'wake' });
      turns.push(turn);
      at = nextAt(at, turn);
    }
    return turns;
  }
}

const allHeard = (at: Instant): Record<BulbId, Instant> => ({ [bulbA1]: at, [bulbA2]: at, [bulbA3]: at, [bulbB1]: at });
const lampA1On: HaInput = lampOn('light.lamp_a1');
const roomBOff: HaInput = { kind: 'overlay event', event: { op: 'room power', room: roomB, power: 'off' } };
const roomOn: HaInput = { kind: 'overlay event', event: { op: 'room power', room: roomA, power: 'on' } };
const isOff = (publish: Publish): boolean => 'state' in publish.payload && publish.payload.state === 'OFF';

test('two lamps the port lit in one turn, each lamp_on in its own turn before the sends settle: both read back, the lamp_on turns send nothing', () => {
  // Break: the second lamp_on's turn looks at the first's report, already on, so the port's own light reads as an
  // outside one: the bulb's belief is forgotten and it is never asked, or it is sent its light again as a repeat.
  const house = new CachedHouse();
  house.heard = allHeard(instant('11:59:00'));
  const start = house.turn(instant('12:00:00'), { kind: 'started' });
  house.run(nextAt(instant('12:00:00'), start), instant('12:00:40'));
  house.turn(instant('12:00:40'), roomOff);
  house.run(instant('12:00:41'), instant('12:01:20'));
  const lighting = house.turn(instant('12:01:20'), roomOn);
  assert.ok([bulbA1, bulbA2, bulbA3].every(bulb => publishedTo(lighting, bulb).length > 0), 'control: the room\'s on lights both lamps');
  const ledger = house.state?.beliefs.resends;
  const first = house.turn(instant('12:01:20.500'), lampA1On);
  const second = house.turn(instant('12:01:21'), lampA2On);
  assert.deepEqual([...first.outputs, ...second.outputs].filter(output => output.kind === 'publish'), [], 'the lamp_on turns publish nothing');
  const later = house.run(instant('12:01:21.500'), instant('12:01:50'));
  assert.ok(later.some(turn => asksTo(turn, bulbA3).length > 0), `bulb-a3 is asked; belief: ${JSON.stringify(beliefOf(house, bulbA3))}`);
  assert.deepEqual(later.flatMap(turn => [bulbA1, bulbA2, bulbA3].flatMap(bulb => publishedTo(turn, bulb))), [], 'nor do they lead to a re-send');
  assert.deepEqual(house.state?.beliefs.resends, ledger, 'the lamp_on turns add no repeat to the ledger');
});

test('round 3 finding 1: a sibling queued behind the ask cap when its lamp\'s lamp_on fires is still read back', () => {
  // Break: the lamp_on that bulb-a1's answer fires forgets bulb-a2, sent and not yet asked; with no belief, its echo
  // (off) is all there is, so it is never asked and stays lit though its off never took.
  let crossing = false;
  const house = new CachedHouse({ lost: publish => crossing && isOff(publish) && (publish.topic === `zigbee2mqtt/${bulbA1}` || publish.topic === `zigbee2mqtt/${bulbA2}`) });
  house.heard = allHeard(instant('11:59:00'));
  // The journal's order puts bulb-a3 and bulb-b1 before the lamp's bulbs, so the lamp straddles the cap.
  const journal: Beliefs = { switches: {}, resends: {}, bulbs: { [bulbA3]: { kind: 'back on' }, [bulbB1]: { kind: 'back on' } } };
  const start = house.turn(instant('12:00:00'), { kind: 'started' }, { kind: 'starting', beliefs: journal, share: { kind: 'house' }, firmware: SYNTHETIC_FIRMWARE });
  house.run(nextAt(instant('12:00:00'), start), instant('12:00:40'));
  house.turn(instant('12:00:40'), roomBOff);
  crossing = true;
  const off = house.turn(instant('12:00:40'), roomOff);
  crossing = false;
  assert.ok(publishedTo(off, bulbA2).some(isOff), 'control: the room\'s off is sent to bulb-a2');
  const a2 = house.bulbs.shows(bulbA2);
  assert.equal(a2.reach === 'reachable' ? a2.light.power : a2.reach, 'on', 'control: bulb-a2 never took its off');
  const asked = house.turn(instant('12:00:45'), { kind: 'wake' });
  assert.deepEqual(asks(asked).map(ask => ask.bulb), [bulbA3, bulbB1, bulbA1], 'control: bulb-a2 is queued behind the cap');
  // bulb-a1 answers on, which lights light.lamp_a1: Home Assistant's lamp_on.
  assert.equal(house.states['light.lamp_a1']?.state, 'on', 'control: the answer lights the lamp');
  house.turn(instant('12:00:45.400'), lampA1On);
  const later = house.run(instant('12:00:46'), instant('12:01:46'));
  const shown = house.bulbs.shows(bulbA2);
  assert.equal(shown.reach === 'reachable' ? shown.light.power : shown.reach, 'off',
    `bulb-a2 asked ${later.reduce((sum, turn) => sum + asksTo(turn, bulbA2).length, 0)} times after lamp_on; belief: ${JSON.stringify(beliefOf(house, bulbA2))}`);
});

test('round 3 finding 2: a put-back to every member of a group goes to each bulb\'s own topic, not the group\'s', () => {
  // Break: a put-back is not in doubt, so when the group's members all answer otherwise in one turn their put-back
  // goes as one group publish, whose echo every member publishes, against "resent on its own topic".
  const group = 'zigbee2mqtt/group-a/set';
  let crossing = false;
  const house = new CachedHouse({ multicast: [{ topic: group, members: [bulbA1, bulbA2], verified: true }],
    lost: publish => crossing && isOff(publish) && publish.topic === group });
  house.heard = allHeard(instant('11:59:00'));
  const start = house.turn(instant('12:00:00'), { kind: 'started' });
  house.run(nextAt(instant('12:00:00'), start), instant('12:00:40'));
  crossing = true;
  const off = house.turn(instant('12:00:40'), roomOff);
  crossing = false;
  assert.ok(off.outputs.some(output => output.kind === 'publish' && output.publish.topic === group && isOff(output.publish)),
    'control: the room\'s off goes to the group');
  const turns = house.run(instant('12:00:45'), instant('12:01:10'));
  const putBack = turns.find(turn => turn.outputs.some(output => output.kind === 'publish'
    && (output.publish.topic === group || house.reached(output.publish).some(bulb => bulb === bulbA1 || bulb === bulbA2))));
  assert.ok(putBack !== undefined, 'control: the lamp is put back');
  const topics = putBack.outputs.flatMap(output => output.kind === 'publish' && isOff(output.publish) ? [output.publish.topic] : []);
  assert.deepEqual(topics.filter(topic => topic !== `zigbee2mqtt/${bulbA3}`).sort(), [`zigbee2mqtt/${bulbA1}`, `zigbee2mqtt/${bulbA2}`],
    `put back at ${clock(putBack.now)} on ${JSON.stringify(topics)}`);
});

test('round 3 finding 3: a heard bulb whose asks go unanswered four times in five, going off a minute after each on, is parked', () => {
  // Break: the answered fifth ask's send is put back when the bulb goes off, and the put-back drops the four failures
  // before it, so the failures never reach the park; the rounds are so long the flap limit is never reached either.
  const run = flapping([60 as Seconds], ask => ask % 5 !== 4);
  assert.ok(run.parked, `lit ${run.ons} times by ${clock(run.at)}, never parked; belief: ${run.belief}`);
});

/** How bulb-a3 is scripted to behave, Home Assistant's lamp_on following each change of its report. */
type Script = 'answers on to every off' | 'comes on a minute after each off' | 'goes off after each on, its asks unanswered';

/**
 * Bulb-a3, heard, behaving by `script` from 12:00 until `until`: each light it was sent (its payload without the fade),
 * by when. Each publish is echoed 0.1 s on; an ask is answered 0.3 s on where the script answers it; every change of the
 * bulb's report is followed at once by Home Assistant's lamp_on.
 */
function scripted(script: Script, until: Instant): { at: Instant; light: string }[] {
  const house = new House();
  house.heard = { [bulbA3]: instant('11:59:00') };
  let at = instant('12:00:00'), turn = house.turn(at, { kind: 'started' });
  if (script !== 'goes off after each on, its asks unanswered') {
    house.heard = { [bulbA3]: toInstant(at + 0.1) };
    at = instant('12:00:10');
    turn = house.turn(at, roomOff);
  }
  const sent: { at: Instant; light: string }[] = [];
  let change: { at: Instant; light: FakeLight } | undefined;
  while (at < until) {
    const lights = publishedTo(turn, bulbA3).flatMap(({ payload }) => {
      if ('effect' in payload) return [];
      const { transition: _fade, ...light } = payload;
      return [JSON.stringify(light)];
    });
    for (const light of lights) sent.push({ at, light });
    if (lights.length > 0) {
      house.heard = { [bulbA3]: toInstant(at + 0.1) };
      const shown = house.bulbs.shows(bulbA3), on = shown.reach === 'reachable' && shown.light.power === 'on';
      if (script === 'comes on a minute after each off' && !on) change = { at: toInstant(at + 60), light: WHITE };
      if (script === 'goes off after each on, its asks unanswered' && on) change = { at: toInstant(at + 3), light: { power: 'off' } };
    }
    if (asksTo(turn, bulbA3).length > 0) {
      if (script === 'answers on to every off') change = { at: toInstant(at + 0.3), light: WHITE };
      if (script === 'comes on a minute after each off') house.heard = { [bulbA3]: toInstant(at + 0.3) };
    }
    const next = nextAt(at, turn);
    if (change !== undefined && change.at <= next) {
      house.bulbs.set(bulbA3, { reach: 'reachable', light: change.light });
      writeBack(house.bulbs, house.states);
      house.heard = { [bulbA3]: change.at };
      at = change.at;
      change = undefined;
      turn = house.turn(at, lampA2On);
    } else {
      at = next;
      turn = house.turn(at, { kind: 'wake' });
    }
  }
  return sent;
}

const WHITE: FakeLight = lit(254, { kind: 'kelvin', kelvin: toKelvin(4000) });

/** The most sends of one light within any REAPPLY_WINDOW. */
function mostInAWindow(sent: readonly { at: Instant; light: string }[]): number {
  return Math.max(0, ...sent.map(({ at: from, light }) =>
    sent.filter(send => send.light === light && send.at >= from && send.at < from + REAPPLY_WINDOW).length));
}

for (const script of ['answers on to every off', 'comes on a minute after each off', 'goes off after each on, its asks unanswered'] as const) {
  test(`a bulb that ${script} is never sent one light more than 1 + REAPPLY_LIMIT times in REAPPLY_WINDOW`, () => {
    // Break: a path that empties or bypasses the bulb's resend ledger (a failure, a put-back, a power-on from off, a
    // lamp_on), so the bulb is sent the same light without end.
    const sent = scripted(script, instant('12:40:00'));
    assert.ok(mostInAWindow(sent) <= 1 + REAPPLY_LIMIT, `${mostInAWindow(sent)} sends of one light in a window: ${sent.map(send => clock(send.at)).join(' ')}`);
    assert.ok(sent.length > 1 + REAPPLY_LIMIT, `control: sent again once the park is over, ${sent.length} sends in all`);
  });
}

test('a parked bulb still showing otherwise is put back once REAPPLY_WINDOW has passed', () => {
  // Break: a park has no end but a power-up or a new light, so a bulb that answers on to its off stays on for good.
  const house = new House();
  house.heard = { [bulbA3]: instant('11:59:00') };
  house.turn(instant('12:00:00'), { kind: 'started' });
  house.heard = { [bulbA3]: instant('12:00:01') };
  house.turn(instant('12:00:10'), roomOff);
  house.heard = { [bulbA3]: instant('12:00:11') };
  let at = instant('12:00:16'), parkedAt: Instant | undefined;
  const offs: Instant[] = [];
  while (at < instant('12:30:00')) {
    const turn = house.turn(at, { kind: 'wake' });
    if (publishedTo(turn, bulbA3).some(isOff)) { offs.push(at); house.heard = { [bulbA3]: toInstant(at + 0.1) }; }
    if (asksTo(turn, bulbA3).length > 0) { house.litWhite(bulbA3); house.heard = { [bulbA3]: toInstant(at + 0.3) }; }
    if (parkedAt === undefined && parked(house.state?.beliefs, bulbA3)) parkedAt = at;
    at = nextAt(at, turn);
  }
  assert.ok(parkedAt !== undefined, 'control: the flap limit parks it');
  const until = parkedAt + REAPPLY_WINDOW;
  assert.deepEqual(offs.filter(off => off > parkedAt && off < until).map(clock), [], 'nothing while parked');
  assert.ok(offs.some(off => off >= until && off < until + 60), `put back once the park is over at ${clock(toInstant(until))}: ${offs.map(clock).join(' ')}`);
});

/** Home Assistant's `ls_apply` naming `lights`, read by the codec: these lamps' last send failed. */
function applied(...lights: string[]): HaInput {
  const input = haInput('ls_apply', { lights }, undefined);
  assert.ok(input !== undefined);
  return input;
}

test('ls_apply naming a lamp re-sends its bulbs on their own topics on the backoff, though they show their light, and parks them by the limit', () => {
  // Break: the named lamps are taken as found (their report shows their light, so nothing is sent), or re-sent at
  // once, or after a fixed wait instead of the backoff, or on the group, whose echo every member publishes, or without
  // end. Each round's re-send is read back well before the next apply (round 5's at about 48 s of the 60), since an
  // echoed send not yet read is one the port is still judging, which the apply leaves alone.
  const group = 'zigbee2mqtt/group-a/set';
  const house = new CachedHouse({ multicast: [{ topic: group, members: [bulbA1, bulbA2], verified: true }] });
  house.heard = allHeard(instant('11:59:00'));
  const start = house.turn(instant('12:00:00'), { kind: 'started' });
  assert.ok(start.outputs.some(output => output.kind === 'publish' && output.publish.topic === group), 'control: the start lights the lamp on its group');
  let at = instant('12:00:40');
  house.run(nextAt(instant('12:00:00'), start), at);
  const resent: Instant[] = [], due: Instant[] = [];
  for (let round = 0; round <= REAPPLY_LIMIT; round++) {
    const apply = house.turn(at, applied('light.lamp_a1'));
    assert.deepEqual(apply.outputs.filter(output => output.kind === 'publish'), [], `round ${round}: not at once, on the backoff`);
    // The round-th repeat waits RETRY_FIRST doubled once per repeat before it; the limit's last parks them.
    if (round < REAPPLY_LIMIT) due.push(toInstant(at + Math.min(RETRY_CAP, RETRY_FIRST * 2 ** round)));
    for (const turn of house.run(nextAt(at, apply), toInstant(at + 60))) {
      const lights = turn.outputs.flatMap(output => output.kind === 'publish' && !('effect' in output.publish.payload) ? [output.publish.topic] : []);
      if (lights.length === 0) continue;
      assert.deepEqual(lights.sort(), [`zigbee2mqtt/${bulbA1}`, `zigbee2mqtt/${bulbA2}`], `round ${round}: on each bulb's own topic`);
      resent.push(turn.now);
    }
    at = toInstant(at + 60);
  }
  assert.deepEqual(resent.map(clock), due.map(clock), 'each re-send on the backoff, by the repeats before it, until the park');
  assert.ok(parked(house.state?.beliefs, bulbA1) && parked(house.state?.beliefs, bulbA2), 'the limit parks them');
});

test('ls_apply leaves a bulb already retrying or back on as it is, and gives a bulb the share does not drive no belief', () => {
  // Break: the port's own failure, echoed back by Home Assistant's recovery, adds a second, immediate send; or a bulb
  // of a room the old scripts drive is taken over.
  const house = new House({ given: listed(roomA), portOn: [roomA] });
  house.heard = { [bulbA3]: instant('11:59:00') };
  house.turn(instant('12:00:00'), { kind: 'started' });
  const state = house.state!;
  const retrying = { kind: 'retrying', shows: undefined, retryAt: instant('12:01:00') } as const;
  const backOn = { kind: 'back on', heldUntil: instant('12:01:00') } as const;
  house.state = { ...state, beliefs: { ...state.beliefs, bulbs: { ...state.beliefs.bulbs, [bulbA3]: retrying, [bulbA1]: backOn } } };
  const turn = house.turn(instant('12:00:30'), applied('light.lamp_a1', 'light.lamp_a2', 'light.lamp_b1'));
  assert.deepEqual(turn.outputs.filter(output => output.kind === 'publish'), []);
  assert.deepEqual(beliefOf(house, bulbA3), retrying);
  assert.deepEqual(beliefOf(house, bulbA1), backOn);
  assert.equal(beliefOf(house, bulbA2)?.kind, 'retrying', 'control: the lamp\'s other bulb, sent, is re-sent');
  assert.equal(beliefOf(house, bulbB1), undefined);
});

test('a parked bulb given a new light gets it once, and no repeat of it before its park is over', () => {
  // Break: a new light empties the ledger, so a bulb that takes nothing is sent each new light on the backoff, the
  // limit starting over, or the park blocks the new light too.
  let losing = true;
  const house = new House({ lost: publish => losing && publish.topic === `zigbee2mqtt/${bulbA3}` });
  house.heard = { [bulbA3]: instant('11:59:00') };
  let at = instant('12:00:00'), turn = house.turn(at, { kind: 'started' }), parkedAt: Instant | undefined;
  const sent: { at: Instant; off: boolean }[] = [];
  while (at < instant('12:20:00')) {
    for (const publish of publishedTo(turn, bulbA3)) sent.push({ at, off: isOff(publish) });
    if (parkedAt === undefined && parked(house.state?.beliefs, bulbA3)) {
      parkedAt = at;
      at = toInstant(at + 30);
      turn = house.turn(at, roomOff);
      continue;
    }
    at = nextAt(at, turn);
    turn = house.turn(at, { kind: 'wake' });
  }
  losing = false;
  assert.ok(parkedAt !== undefined, 'control: the silent sends park it');
  const until = parkedAt + REAPPLY_WINDOW;
  assert.equal(sent.filter(send => !send.off).length, 1 + REAPPLY_LIMIT, 'control: its light and the repeats the limit allows');
  assert.deepEqual(sent.filter(send => send.off && send.at < until).map(send => clock(send.at)), [clock(toInstant(parkedAt + 30))], 'the off once');
  assert.ok(sent.some(send => send.off && send.at >= until), `the off again once the park is over at ${clock(toInstant(until))}`);
});

// Ledger close-out round 1 (token eae9f7c-0244)

/** A house whose publishes `failing` says failed are told to the loop as failed, as a failed Home Assistant call is; they reach no bulb. */
class FailingHouse extends House {
  failing: (publish: Publish) => boolean = () => false;

  override turn(at: Instant, input: HaInput, kept?: Kept): Turn & Settled {
    const view = { ...houseView(this.states, `2026-09-21T${clock(at)}Z`), heard: this.heard };
    const starting: Kept = { kind: 'starting', beliefs: NO_BELIEFS, share: { kind: 'house' }, firmware: SYNTHETIC_FIRMWARE };
    const turn = handleInput(kept ?? (this.state === undefined ? starting : { kind: 'running', state: this.state }), view, input, this.given);
    const failed = turn.outputs.map(output => output.kind === 'publish' && this.failing(output.publish));
    this.bulbs.apply(turn.outputs.flatMap((output, index) => output.kind === 'publish' && failed[index] !== true ? [output.publish] : []));
    writeBack(this.bulbs, this.states);
    const settled = afterOutputs(turn, failed);
    this.state = settled.state;
    return { ...turn, ...settled };
  }
}

const sinceNoon = (seconds: number): Instant => toInstant(instant('12:00:00') + seconds);

test('ledger r1 A1: a bulb retrying its sixth failed send is sent a new light at once, not after its 32 s backoff', () => {
  const house = new FailingHouse();
  house.failing = publish => publish.topic === `zigbee2mqtt/${bulbA3}`;
  const sentAt: number[] = [];
  for (const seconds of [0, 1, 3, 7, 15, 31]) {
    const turn = house.turn(sinceNoon(seconds), seconds === 0 ? { kind: 'started' } : { kind: 'wake' });
    if (publishedTo(turn, bulbA3).length > 0) sentAt.push(seconds);
  }
  assert.deepEqual(sentAt, [0, 1, 3, 7, 15, 31], 'control: each failed send is retried on the backoff');
  assert.ok(!parked(house.state?.beliefs, bulbA3), 'control: not parked');
  house.failing = () => false;
  let offAt: number | undefined;
  for (let seconds = 32; offAt === undefined && seconds <= 70; seconds++) {
    const turn = house.turn(sinceNoon(seconds), seconds === 32 ? roomOff : { kind: 'wake' });
    if (publishedTo(turn, bulbA3).some(isOff)) offAt = seconds;
  }
  assert.equal(offAt, 32, `the room's off reaches bulb-a3 at ${String(offAt)} s; belief: ${JSON.stringify(beliefOf(house, bulbA3))}`);
});

test('ledger r1 A2: ls_apply for a lamp whose lost send the port already retried adds one counted repeat on the bulb\'s own topic, and no more', () => {
  // The claim is believed, not weighed (round 2: weighing it dropped a fade step's failure for 298 s). Its price, when
  // it lands after the port's own retry of the same failure, is this one repeat, counted by the ledger.
  const house = new House();
  house.heard = { [bulbA3]: instant('11:59:00') };
  const start = house.turn(instant('12:00:00'), { kind: 'started' });
  assert.equal(publishedTo(start, bulbA3).length, 1, 'control: the start sends bulb-a3 its light, which it never answers');
  let at = nextAt(instant('12:00:00'), start), retriedAt: Instant | undefined;
  while (retriedAt === undefined && at < instant('12:01:00')) {
    const turn = house.turn(at, { kind: 'wake' });
    if (publishedTo(turn, bulbA3).length > 0) { retriedAt = at; house.heard = { [bulbA3]: toInstant(at + 0.1) }; }
    at = nextAt(at, turn);
  }
  assert.ok(retriedAt !== undefined, 'control: the silent send is retried, and the retry is echoed');
  const repeatsBefore = repeatsOf(house, bulbA3);
  const apply = house.turn(toInstant(retriedAt + 0.5), applied('light.lamp_a2'));
  const again: string[] = publishedTo(apply, bulbA3).length > 0 ? [clock(apply.now)] : [];
  for (let next = nextAt(apply.now, apply); next < retriedAt + 30;) {
    const turn = house.turn(next, { kind: 'wake' });
    if (publishedTo(turn, bulbA3).length > 0) { again.push(clock(next)); house.heard = { [bulbA3]: toInstant(next + 0.1) }; }
    if (asksTo(turn, bulbA3).length > 0) house.heard = { [bulbA3]: toInstant(next + 0.3) };
    next = nextAt(next, turn);
  }
  assert.equal(again.length, 1, `retried at ${clock(retriedAt)}; after ls_apply, re-sent on its own topic at ${again.join(', ')}`);
  assert.equal(repeatsOf(house, bulbA3), repeatsBefore + 1, 'the re-send is counted as one repeat');
});

/** The repeats a bulb's ledger holds, a park counting as REAPPLY_LIMIT. */
function repeatsOf(house: House, bulb: BulbId): number {
  const ledger = house.state?.beliefs.resends[bulb];
  if (ledger === undefined) return 0;
  return ledger.kind === 'parked' ? REAPPLY_LIMIT : ledger.at.length;
}

const groupB = toMqttTopic('zigbee2mqtt/group-b/set');

test('ledger r1 B1: a bulb back on with no ledger is sent on its own topic, not its group', () => {
  const config = syntheticHouse().config;
  const off: LampLight = { power: 'off', transition: { kind: 'manual' } };
  const topics: Record<BulbId, MqttTopic> = { [bulbB1]: toMqttTopic('zigbee2mqtt/bulb-b1/set'), [bulbA3]: toMqttTopic('zigbee2mqtt/bulb-a3/set') };
  const groups: BulbGroups = [{ topic: groupB, members: [bulbA3, bulbB1] }];
  const target: LightingState = { lamps: { [toLampId('light.lamp_b1')]: off, [toLampId('light.lamp_a2')]: off }, switches: {} };
  const shown = { reach: 'reachable', light: { power: 'on', level: toLevel(254), colour: undefined } } as const;
  const observed: Observed = { bulbs: { [bulbB1]: shown, [bulbA3]: shown }, switches: {}, bridge: 'connected' };
  const beliefs = backOn(NO_BELIEFS, [bulbB1]);
  const { sends } = nextPlan(target, config, observed, beliefs, toInstant(1_790_000_000));
  assert.equal(sends.length, 2, 'control: both bulbs are sent their off');
  assert.deepEqual(publishes(sends, topics, groups, ownTopic(beliefs, sends)).map(publish => publish.topic).sort(),
    [topics[bulbA3], topics[bulbB1]].sort());
});

test('ledger r1 B2: a deaf bulb sent 10 room off/on pairs a minute apart gets each change within MIN_GAP, and no more than REAPPLY_LIMIT repeats in REAPPLY_WINDOW', () => {
  // Break: the ledger counts a light new to the bulb as a repeat, so a person's alternating targets are held back; or
  // a path sends a repeat past the ledger, so a deaf bulb is sent its last light without end. A repeat sent just before
  // a change holds it for up to MIN_GAP, by design.
  // A deaf bulb: it takes nothing it is sent, and nothing is heard on its topic after the start.
  const house = new House({ lost: publish => publish.topic === `zigbee2mqtt/${bulbA3}` });
  house.heard = { [bulbA3]: instant('11:59:00') };
  let at = instant('12:00:00'), turn = house.turn(at, { kind: 'started' });
  const sent: { at: Instant; light: string; off: boolean }[] = [], changes: { at: Instant; off: boolean }[] = [];
  const record = (): void => {
    for (const publish of publishedTo(turn, bulbA3)) {
      if ('effect' in publish.payload) continue;
      const { transition: _fade, ...light } = publish.payload;
      sent.push({ at, light: JSON.stringify(light), off: isOff(publish) });
    }
  };
  record();
  for (let minute = 1; minute <= 20; minute++) {
    const change = toInstant(instant('12:00:00') + minute * 60);
    while (nextAt(at, turn) < change) {
      at = nextAt(at, turn);
      turn = house.turn(at, { kind: 'wake' });
      record();
    }
    at = change;
    changes.push({ at, off: minute % 2 === 1 });
    turn = house.turn(at, minute % 2 === 1 ? roomOff : roomOn);
    record();
  }
  const late = changes.filter(change => !sent.some(send => send.off === change.off && send.at >= change.at && send.at <= change.at + MIN_GAP));
  assert.deepEqual(late.map(change => clock(change.at)), [], `each room change goes out within MIN_GAP: ${sent.map(send => clock(send.at)).join(' ')}`);
  // A repeat is a send of the light the bulb was sent just before.
  const repeats = sent.filter((send, index) => index > 0 && sent[index - 1]?.light === send.light);
  const most = Math.max(0, ...repeats.map(({ at: from }) => repeats.filter(repeat => repeat.at >= from && repeat.at < from + REAPPLY_WINDOW).length));
  assert.ok(repeats.length > 0, 'control: the deaf bulb is sent repeats');
  assert.ok(most <= REAPPLY_LIMIT, `${most} repeats in a window: ${repeats.map(repeat => clock(repeat.at)).join(' ')}`);
});

/** The times bulb `bulb` is published to in wake turns from `from` until `until`. */
function sendsTo(house: House, bulb: BulbId, from: Instant, until: Instant): Instant[] {
  const sentAt: Instant[] = [];
  for (let at = from; at < until;) {
    const turn = house.turn(at, { kind: 'wake' });
    if (publishedTo(turn, bulb).length > 0) sentAt.push(at);
    at = nextAt(at, turn);
  }
  return sentAt;
}

test('ledger r1 A2: ls_apply for a lamp whose bulb, sent and not heard this run, cannot be judged retries it on the backoff', () => {
  // Break: a bulb with no heard time is taken for one whose send was echoed, so Home Assistant's claim is dropped
  // and the lost send is never retried (the port cannot judge a bulb it does not hear).
  const house = new House();
  const start = house.turn(instant('12:00:00'), { kind: 'started' });
  assert.equal(publishedTo(start, bulbA3).length, 1, 'control: the start sends bulb-a3 its light');
  house.turn(instant('12:00:30'), { kind: 'wake' });
  assert.equal(beliefOf(house, bulbA3)?.kind, 'sent', 'control: not heard, its send is not judged by the port');
  const apply = house.turn(instant('12:00:40'), applied('light.lamp_a2'));
  assert.deepEqual(publishedTo(apply, bulbA3), [], 'not at once');
  assert.deepEqual(sendsTo(house, bulbA3, nextAt(apply.now, apply), instant('12:01:00')).map(clock), [clock(toInstant(apply.now + RETRY_FIRST))]);
});

test('ledger r1 A2: ls_apply for a lamp whose heard bulb is silent since its send retries it from the claim, before its report wait', () => {
  // Break: a heard bulb is left alone whether or not it was heard since the send, so the lost send waits for its
  // report wait (unheard) instead of going on the claim.
  const house = new House();
  house.heard = { [bulbA3]: instant('11:59:00') };
  const start = house.turn(instant('12:00:00'), { kind: 'started' });
  const sent = beliefOf(house, bulbA3);
  assert.ok(publishedTo(start, bulbA3).length === 1 && sent?.kind === 'sent', 'control: the start sends bulb-a3 its light, which it never answers');
  const apply = house.turn(instant('12:00:02'), applied('light.lamp_a2'));
  assert.deepEqual(publishedTo(apply, bulbA3), [], 'not at once');
  const resent = sendsTo(house, bulbA3, nextAt(apply.now, apply), instant('12:00:30')), first = resent[0];
  assert.equal(first, toInstant(apply.now + RETRY_FIRST), `re-sent at ${resent.map(clock).join(' ')}, the report wait over at ${clock(toInstant(sent.settlesAt + REPORT_WAIT))}`);
  assert.ok(first < sent.settlesAt + REPORT_WAIT, 'control: before the report wait would fail it');
});

test('ledger r1 A2: ls_apply for a lamp whose bulb was sent the candle, echoed and not yet read, retries it', () => {
  // Break: an echoed, unread candle send is left to the port's judging, which cannot see the candle: no report shows
  // it, and the ask reads power only, so a candle start that was lost is never sent again.
  const house = new House();
  house.heard = { [bulbA1]: instant('18:29:00') };
  const start = house.turn(instant('18:30:00'), { kind: 'started' });
  const sent = beliefOf(house, bulbA1);
  assert.ok(publishedTo(start, bulbA1).length > 0 && sent?.kind === 'sent' && sent.shows.power === 'on' && sent.shows.firmwareEffect === 'candle',
    'control: the cosy candle is sent');
  house.heard = { [bulbA1]: instant('18:30:00.100') };
  const apply = house.turn(instant('18:30:00.500'), applied('light.lamp_a1'));
  assert.equal(beliefOf(house, bulbA1)?.kind, 'retrying', `echoed and unread, yet a candle: ${JSON.stringify(beliefOf(house, bulbA1))}`);
  assert.deepEqual(sendsTo(house, bulbA1, nextAt(apply.now, apply), instant('18:30:10')).map(clock), [clock(toInstant(apply.now + RETRY_FIRST))]);
});

test('ledger r1 A3: a bulb parked by failed sends that loses its power and gets it back is sent its light at once', () => {
  // Break: the loop does not refill the ledger of a bulb back from out of reach, so its park holds its light back until
  // the park's end, though its power coming back says nothing of what it was sent before.
  const house = new FailingHouse();
  house.failing = publish => publish.topic === `zigbee2mqtt/${bulbA3}`;
  const sentAt: number[] = [];
  for (const seconds of [0, 1, 3, 7, 15, 31, 63]) {
    const turn = house.turn(sinceNoon(seconds), seconds === 0 ? { kind: 'started' } : { kind: 'wake' });
    if (publishedTo(turn, bulbA3).length > 0) sentAt.push(seconds);
  }
  assert.deepEqual(sentAt, [0, 1, 3, 7, 15, 31, 63], 'control: each failed send is retried on the backoff');
  assert.ok(parked(house.state?.beliefs, bulbA3), 'control: the sixth repeat parks it');
  house.failing = () => false;
  house.bulbs.cut(bulbA3);
  writeBack(house.bulbs, house.states);
  const away = house.turn(sinceNoon(70), { kind: 'wake' });
  assert.deepEqual(publishedTo(away, bulbA3), [], 'control: out of reach, it is sent nothing');
  house.bulbs.restore(bulbA3);
  writeBack(house.bulbs, house.states);
  const back = house.turn(sinceNoon(80), { kind: 'wake' });
  assert.ok(publishedTo(back, bulbA3).length > 0, `sent its light at once, at 80 s; belief: ${JSON.stringify(beliefOf(house, bulbA3))}`);
});

// Ledger close-out round 2 (token eae9f7c-0244)

/** A set's colour dropped, as Zigbee2MQTT's colour converter throwing leaves it: the level and the fade still go. */
function withoutColour(publish: Publish): Publish {
  const payload = publish.payload;
  if (!('color_temp' in payload) && !('color' in payload)) return publish;
  return { ...publish, payload: { brightness: payload.brightness, transition: payload.transition } };
}

/**
 * A cached house whose publishes `colourLost` names lose their colour on the bulb, the rest of the set taken, as
 * Zigbee2MQTT's colour converter failing does (it logs "Publish 'set' 'color_temp' … failed"). Zigbee2MQTT publishes
 * the state of the converters that went (2.14 `publish.js`: a converter that throws adds nothing to the state), so the
 * bulb is heard 0.1 s on and its cache, Home Assistant's report, keeps the old colour. An ask reads the power and the
 * level only, as the port's /get asks them, the cache keeping its colour.
 */
class ColourLossHouse extends CachedHouse {
  colourLost: (publish: Publish) => boolean = () => false;

  override turn(at: Instant, input: HaInput, kept?: Kept): Turn & Settled {
    const view = { ...houseView(this.states, `2026-09-21T${clock(at)}Z`), catalog: this.catalog, heard: this.heard };
    const starting: Kept = { kind: 'starting', beliefs: NO_BELIEFS, share: { kind: 'house' }, firmware: SYNTHETIC_FIRMWARE };
    const turn = handleInput(kept ?? (this.state === undefined ? starting : { kind: 'running', state: this.state }), view, input, this.given);
    const heard: Record<BulbId, Instant> = { ...this.heard };
    for (const output of turn.outputs) {
      if (output.kind !== 'publish') continue;
      const lost = this.colourLost(output.publish);
      this.bulbs.apply([lost ? withoutColour(output.publish) : output.publish]);
      this.cache.apply([lost ? withoutColour(output.publish) : output.publish]);
      for (const bulb of this.reached(output.publish)) heard[bulb] = toInstant(at + 0.1);
    }
    for (const ask of asks(turn)) {
      const bulb = this.bulbs.shows(ask.bulb), cached = this.cache.shows(ask.bulb);
      const keptColour = cached.reach === 'reachable' && cached.light.power === 'on' ? cached.light.colour : undefined;
      this.cache.set(ask.bulb, bulb.reach === 'reachable' && bulb.light.power === 'on' ? { reach: 'reachable', light: { ...bulb.light, colour: keptColour } } : bulb);
      heard[ask.bulb] = toInstant(at + 0.3);
    }
    this.heard = heard;
    writeBack(this.cache, this.states);
    const settled = afterOutputs(turn, turn.outputs.map(() => false));
    this.state = settled.state;
    return { ...turn, ...settled };
  }
}

const colourOf = (shown: FakeBulb): string => JSON.stringify(shown.reach === 'reachable' && shown.light.power === 'on' ? shown.light.colour : shown);

/**
 * Bulb-a3 from 16:51:00 under room A's evening fade, its first step from 16:51:40 losing its colour though echoed, and
 * `ls_apply` naming its lamp 2 s after that step: the step's send, the claim's time, and each send to bulb-a3 after the
 * claim until 16:58:30.
 */
function fadeStepClaimed() {
  const house = new ColourLossHouse();
  house.heard = allHeard(instant('16:50:59'));
  let at = instant('16:51:00'), turn = house.turn(at, { kind: 'started' }), armed = true;
  house.colourLost = publish => armed && publish.topic === `zigbee2mqtt/${bulbA3}` && at >= instant('16:51:40');
  let step: { at: Instant; publish: Publish } | undefined;
  while (step === undefined && at < instant('16:53:00')) {
    at = nextAt(at, turn);
    turn = house.turn(at, { kind: 'wake' });
    const publish = at >= instant('16:51:40') ? publishedTo(turn, bulbA3)[0] : undefined;
    if (publish !== undefined) { step = { at, publish }; armed = false; }
  }
  assert.ok(step !== undefined, 'control: the step from 16:51:40 is sent to bulb-a3');
  const belief = beliefOf(house, bulbA3);
  const claimAt = toInstant(step.at + 2);
  const claim = house.turn(claimAt, applied('light.lamp_a2'));
  const sends = [...publishedTo(claim, bulbA3).length > 0 ? [claimAt] : [], ...sendsTo(house, bulbA3, nextAt(claimAt, claim), instant('16:58:30'))];
  return { house, step, belief, claimAt, sends };
}

test('ledger r2 R2-1: ls_apply naming a lamp whose scheduled-fade step lost its colour, though echoed, re-sends it on the backoff, not when the step settles', () => {
  const { house, step, belief, claimAt, sends } = fadeStepClaimed();
  assert.ok('transition' in step.publish.payload && step.publish.payload.transition >= 290, `control: a long step, ${JSON.stringify(step.publish.payload)}`);
  assert.ok(belief?.kind === 'sent' && belief.settlesAt - belief.sentAt >= 295, `control: it settles ${belief?.kind === 'sent' ? belief.settlesAt - belief.sentAt : '?'} s on`);
  assert.notEqual(colourOf(house.bulbs.shows(bulbA3)), JSON.stringify(belief.shows.power === 'on' ? belief.shows.colour : undefined), 'control: the step\'s colour never landed');
  const first = sends[0];
  assert.ok(first !== undefined && first - claimAt <= RETRY_FIRST + MIN_GAP,
    `claim at ${clock(claimAt)}, step settles at ${clock(belief.settlesAt)}; next sends to bulb-a3 at ${sends.map(at => `${clock(at)} (+${(at - claimAt).toFixed(1)} s)`).join(' ')}`);
});
