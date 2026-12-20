import assert from 'node:assert/strict';
import test from 'node:test';
import type { Catalog } from '../../src/adapter/codecs/catalog.ts';
import { parseCatalog } from '../../src/adapter/codecs/catalog.ts';
import type { HaInput } from '../../src/adapter/codecs/inputs.ts';
import { toBulbId, toEntityId, toInstant, toKelvin, toLevel, toMqttTopic, toRoomId } from '../../src/adapter/codecs/ids.ts';
import { portSwitch } from '../../src/adapter/codecs/rooms.ts';
import type { Ask, Output, Publish } from '../../src/adapter/encode.ts';
import type { EntityState } from '../../src/adapter/ha-client.ts';
import type { AdapterState, Kept, Settled, Turn } from '../../src/adapter/loop.ts';
import { afterOutputs, catalogChanged, handleInput } from '../../src/adapter/loop.ts';
import type { RoomsGiven } from '../../src/adapter/live-rooms.ts';
import type { Beliefs } from '../../src/adapter/reconcile.ts';
import { ASK_GAP, ASKS_PER_TURN, NO_BELIEFS, REAPPLY_LIMIT } from '../../src/adapter/reconcile.ts';
import type { BulbId, RoomId } from '../../src/domain/types/ids.ts';
import type { Level } from '../../src/domain/types/light.ts';
import type { Instant, Seconds } from '../../src/domain/types/time.ts';
import type { FakeBulbs } from './fake-bulbs.ts';
import { lit } from './fake-bulbs.ts';
import { SYNTHETIC_FIRMWARE } from './fixtures/synthetic-house.ts';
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
/** Home Assistant's `lamp_on`: a lamp went from off to on, so its bulbs are named changed. */
const lampA2On: HaInput = { kind: 'state changed', entities: [toEntityId('light.lamp_a2')] };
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
  for (let step = 0; step < 80 && beliefOf(house, bulbA3)?.kind !== 'parked'; step++) {
    const turn = house.turn(at, input);
    input = { kind: 'wake' };
    if (publishedTo(turn, bulbA3).length > 0) { offs++; house.heard = { [bulbA3]: toInstant(at + 0.1) }; }
    if (asksTo(turn, bulbA3).length > 0) { house.litWhite(bulbA3); house.heard = { [bulbA3]: toInstant(at + 0.3) }; input = lampA2On; }
    at = toInstant(Math.max(at + 0.5, turn.wakeAt ?? at + 60));
  }
  assert.equal(beliefOf(house, bulbA3)?.kind, 'parked', `sent off ${offs} times, never parked`);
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
  const beliefs: Beliefs = { switches: {}, bulbs: { [bulbA3]: { kind: 'sent', shows, sentAt: instant('11:58:50'), settlesAt: instant('11:58:55.200'),
    reapplies: [], reportedWhenSent: { power: 'on', level: toLevel(254), colour: undefined }, readBack: { kind: 'asked', at: instant('11:59:00') } } } };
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
  while (at < instant('12:20:00') && beliefOf(house, bulbA3)?.kind !== 'parked') {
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
  return { parked: beliefOf(house, bulbA3)?.kind === 'parked', ons, at, belief: JSON.stringify(beliefOf(house, bulbA3)) };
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
