import assert from 'node:assert/strict';
import test from 'node:test';
import { loadJournal, saveJournal } from '../../src/adapter/codecs/journal.ts';
import type { HaInput } from '../../src/adapter/codecs/inputs.ts';
import { toInstant, toMqttTopic } from '../../src/adapter/codecs/ids.ts';
import type { Ask, Output, Publish } from '../../src/adapter/encode.ts';
import { askOf } from '../../src/adapter/encode.ts';
import type { EntityState } from '../../src/adapter/ha-client.ts';
import type { AdapterState, Kept, Settled, Turn } from '../../src/adapter/loop.ts';
import { afterOutputs, handleInput } from '../../src/adapter/loop.ts';
import type { RoomsGiven } from '../../src/adapter/live-rooms.ts';
import { NO_BELIEFS, REAPPLY_LIMIT, REPORT_WAIT } from '../../src/adapter/reconcile.ts';
import type { BulbId, RoomId } from '../../src/domain/types/ids.ts';
import type { Level } from '../../src/domain/types/light.ts';
import type { Instant, Seconds } from '../../src/domain/types/time.ts';
import type { FakeBulbs } from './fake-bulbs.ts';
import { SYNTHETIC_FIRMWARE } from './fixtures/synthetic-house.ts';
import { houseView, syntheticStates, world, writeBack } from './fixtures/house-view.ts';
import { parked } from './support/resends.ts';

/**
 * The read-back (2026-12-20, the living room's window lamp): Zigbee2MQTT's state after a set is the echo of the
 * command the bulb acknowledged, so the window lamp, sent off over another command's fade, was echoed off and stayed
 * lit white. A settled send to a bulb heard this run is read back: the bulb is asked its state, and its answer, not
 * the echo, says whether the send took.
 */

const HOUSE: RoomsGiven = { kind: 'house' };
const STARTING: Kept = { kind: 'starting', beliefs: NO_BELIEFS, share: { kind: 'house' }, firmware: SYNTHETIC_FIRMWARE };
const roomA = 'room-a' as RoomId, bulbA3 = 'bulb-a3' as BulbId;
const DAY = Date.parse('2026-09-21T00:00:00Z') / 1000;
const instant = (time: string): Instant => toInstant(Date.parse(`2026-09-21T${time}Z`) / 1000);
const clock = (at: Instant): string => new Date(at * 1000).toISOString().slice(11, 23);

/** A house whose turns are read with the heard times `heard` holds: a test moves them as the bulbs answer. */
class House {
  readonly states: Record<string, EntityState> = syntheticStates(change => { change['input_text.ls_house_day'] = { state: '', attributes: {} }; });
  readonly bulbs: FakeBulbs = world();
  state: AdapterState | undefined;
  heard: Record<BulbId, Instant> = {};
  constructor() { writeBack(this.bulbs, this.states); }

  turn(at: Instant, input: HaInput): Turn & Settled {
    const view = { ...houseView(this.states, `2026-09-21T${clock(at)}Z`), heard: this.heard };
    const turn = handleInput(this.state === undefined ? STARTING : { kind: 'running', state: this.state }, view, input, HOUSE);
    this.bulbs.apply(turn.outputs.flatMap((output: Output) => output.kind === 'publish' ? [output.publish] : []));
    writeBack(this.bulbs, this.states);
    const settled = afterOutputs(turn, turn.outputs.map(() => false));
    this.state = settled.state;
    return { ...turn, ...settled };
  }

  /** The bulb lights at full, cool white, as another command crossing ours mid-fade left the window lamp. */
  litWhite(bulb: BulbId): void {
    this.bulbs.apply([{ topic: toMqttTopic(`zigbee2mqtt/${bulb}`), payload: { brightness: 254 as Level, color_temp: 250, transition: 1 as Seconds } }]);
    writeBack(this.bulbs, this.states);
  }
}

const roomOff: HaInput = { kind: 'overlay event', event: { op: 'room power', room: roomA, power: 'off' } };
const asksTo = (turn: Turn, bulb: BulbId): Ask[] =>
  turn.outputs.flatMap(output => output.kind === 'ask' && output.ask.bulb === bulb ? [output.ask] : []);
const publishedTo = (turn: Turn, bulb: BulbId): Publish[] =>
  turn.outputs.flatMap(output => output.kind === 'publish' && output.publish.topic === `zigbee2mqtt/${bulb}` ? [output.publish] : []);
const beliefOf = (house: House, bulb: BulbId) => house.state?.beliefs.bulbs[bulb];

/** A house started at noon with bulb-a3 heard, then the room switched off at 12:00:10, its off to bulb-a3 echoed. */
function switchedOff(): House {
  const house = new House();
  house.heard = { [bulbA3]: instant('11:59:00') };
  house.turn(instant('12:00:00'), { kind: 'started' });
  house.heard = { [bulbA3]: instant('12:00:01') };
  const off = house.turn(instant('12:00:10'), roomOff);
  assert.equal(publishedTo(off, bulbA3).length, 1, 'the room\'s off is sent');
  house.heard = { [bulbA3]: instant('12:00:11') };
  return house;
}

test('a settled send to a bulb heard this run is asked its state once, on its /get', () => {
  // Break: no ask, so the echo is the only report; or the bulb is asked again every turn.
  const house = switchedOff();
  const settling = beliefOf(house, bulbA3);
  assert.ok(settling?.kind === 'sent' && settling.readBack.kind === 'unasked');
  const asked = house.turn(instant('12:00:16'), { kind: 'wake' });
  assert.deepEqual(asksTo(asked, bulbA3), [{ bulb: bulbA3, topic: 'zigbee2mqtt/bulb-a3/get', payload: { state: '' } }]);
  const asking = beliefOf(house, bulbA3);
  assert.deepEqual(asking?.kind === 'sent' ? asking.readBack : asking?.kind, { kind: 'asked', at: instant('12:00:16') });
  assert.deepEqual(asksTo(house.turn(instant('12:00:17'), { kind: 'wake' }), bulbA3), [], 'asked once');
});

test('the turn is woken when a heard bulb\'s send settles, to ask it', () => {
  // Break: the ask waits for the next unrelated turn, up to a minute, while the bulb may be lit wrong.
  const house = new House();
  house.heard = { [bulbA3]: instant('11:59:00') };
  house.turn(instant('12:00:00'), { kind: 'started' });
  house.heard = { [bulbA3]: instant('12:00:01') };
  const off = house.turn(instant('12:00:10'), roomOff);
  assert.ok(off.wakeAt !== undefined && off.wakeAt <= instant('12:00:15'), `woken at the settle, not ${String(off.wakeAt)}`);
});

test('a bulb that answers otherwise than it was sent is put back on its own topic, not taken for a power-up', () => {
  // The window lamp, 2026-12-20 20:52:59: sent off, echoed off, lit white. Break: the answer is not read, so the bulb
  // stays lit; or the put-back is not counted in its ledger, and escapes the flap limit.
  const house = switchedOff();
  house.turn(instant('12:00:16'), { kind: 'wake' });
  house.litWhite(bulbA3);
  house.heard = { [bulbA3]: instant('12:00:16.300') };
  const read = house.turn(instant('12:00:17'), { kind: 'wake' });
  assert.deepEqual(publishedTo(read, bulbA3).map(publish => 'state' in publish.payload ? publish.payload.state : undefined), ['OFF'],
    'put back off, on its own topic');
  assert.deepEqual(house.state?.beliefs.resends[bulbA3], { kind: 'counting', light: { power: 'off' }, at: [instant('12:00:17')] },
    'counted as a repeat');
  const shown = house.bulbs.shows(bulbA3);
  assert.equal(shown.reach === 'reachable' ? shown.light.power : shown.reach, 'off');
});

test('a bulb that answers what it was sent is read once its wait is over, and asked no more', () => {
  // Break: a right answer fails the send, or leaves the bulb asked, so its next report is taken for an answer; or the
  // send is read at its first report, which may still be the echo, so a reading that comes after it is no answer.
  const house = switchedOff();
  house.turn(instant('12:00:16'), { kind: 'wake' });
  house.heard = { [bulbA3]: instant('12:00:16.300') };
  house.turn(instant('12:00:17'), { kind: 'wake' });
  const waiting = beliefOf(house, bulbA3);
  assert.ok(waiting?.kind === 'sent' && waiting.readBack.kind === 'asked', 'its reports are its answer until the wait is over');
  const done = house.turn(toInstant(waiting.readBack.at + REPORT_WAIT), { kind: 'wake' });
  const read = beliefOf(house, bulbA3);
  assert.deepEqual(read?.kind === 'sent' ? read.readBack : read?.kind, { kind: 'read' });
  const later = house.turn(toInstant(waiting.readBack.at + REPORT_WAIT + 60), { kind: 'tick' });
  assert.deepEqual([asksTo(done, bulbA3), asksTo(later, bulbA3)], [[], []], 'asked no more');
});

test('a bulb that answers nothing to its ask fails the send, retried on the backoff', () => {
  // Break: an ask nobody answers leaves the send believed, as the echo alone did.
  const house = switchedOff();
  const asked = house.turn(instant('12:00:16'), { kind: 'wake' });
  assert.ok(asked.wakeAt !== undefined && asked.wakeAt <= instant('12:00:16') + REPORT_WAIT, `woken when the answer is due, not ${String(asked.wakeAt)}`);
  house.turn(instant('12:00:25'), { kind: 'wake' });
  assert.equal(beliefOf(house, bulbA3)?.kind, 'sent', 'still waited for');
  house.turn(instant('12:00:26'), { kind: 'wake' });
  const failed = beliefOf(house, bulbA3);
  assert.deepEqual(failed?.kind === 'retrying' ? failed.retryAt : failed?.kind, instant('12:00:27'), 'the first backoff');
});

test('a bulb that answers on to every off is parked by the flap limit, not sent off for ever', () => {
  // Break: each answer is taken for the bulb coming back on, which forgets its put-backs, so it is sent off for ever.
  const house = switchedOff();
  let at = instant('12:00:16'), offs = 1;
  const step = (): number => {
    const turn = house.turn(at, { kind: 'wake' });
    const asked = asksTo(turn, bulbA3).length;
    if (publishedTo(turn, bulbA3).length > 0) { offs++; house.heard = { [bulbA3]: toInstant(at + 0.1) }; }
    if (asked > 0) { house.litWhite(bulbA3); house.heard = { [bulbA3]: toInstant(at + 0.3) }; }
    at = toInstant(Math.max(at + 0.5, turn.wakeAt ?? at + 60));
    return asked;
  };
  for (let steps = 0; steps < 80 && !parked(house.state?.beliefs, bulbA3); steps++) step();
  assert.ok(parked(house.state?.beliefs, bulbA3));
  assert.equal(offs, 1 + REAPPLY_LIMIT, 'the room\'s off and a put-back for each the flap limit allows');
  const until = toInstant(at + 120);
  let asked = 0;
  while (at < until) asked += step();
  assert.deepEqual([offs, asked], [1 + REAPPLY_LIMIT, 1], 'once parked, the parking send is asked once, and nothing more is sent');
});

test('a bulb not heard this run is not asked: its answer would be lost', () => {
  // Break: every bulb is asked, those whose state topic is not subscribed to included, and each fails for silence.
  const house = new House();
  house.turn(instant('12:00:00'), { kind: 'started' });
  house.turn(instant('12:00:10'), roomOff);
  assert.deepEqual(asksTo(house.turn(instant('12:00:16'), { kind: 'wake' }), bulbA3), []);
});

test('an ask goes to the /get beside the bulb\'s command topic, for its power, and its level when lit without the candle', () => {
  // Break: the ask names a topic Zigbee2MQTT does not take, or asks the colour, which the gamut clamps and never matches.
  const topic = toMqttTopic('zigbee2mqtt/0x00000000000000e2/set'), bulb = 'light.window_lamp' as BulbId;
  const lit = { power: 'on', level: 128 as Level, colour: undefined, firmwareEffect: 'none' } as const;
  assert.deepEqual(askOf(bulb, topic, lit), { bulb, topic: 'zigbee2mqtt/0x00000000000000e2/get', payload: { state: '', brightness: '' } });
  assert.deepEqual(askOf(bulb, topic, { power: 'off' })?.payload, { state: '' });
  assert.deepEqual(askOf(bulb, topic, { ...lit, firmwareEffect: 'candle' })?.payload, { state: '' });
  assert.equal(askOf(bulb, toMqttTopic('zigbee2mqtt/desk one'), lit)?.topic, 'zigbee2mqtt/desk one/get');
  assert.equal(askOf(bulb, toMqttTopic('house/v1/desk/set'), lit), undefined);
});

test('a journal written before read-backs reads its sends unasked', () => {
  // Break: a restart onto the old journal drops every send it holds, so each bulb is sent what it already shows.
  const record = { beliefs: { switches: {}, resends: {}, bulbs: { [bulbA3]: { kind: 'sent' as const, shows: { power: 'off' as const },
    sentAt: toInstant(DAY), settlesAt: toInstant(DAY + 5), reportedWhenSent: { power: 'off' as const },
    readBack: { kind: 'unasked' as const } } } }, share: { kind: 'house' } as const, firmware: SYNTHETIC_FIRMWARE };
  const old = saveJournal(record).replace(',"readBack":{"kind":"unasked"}', '');
  assert.ok(!old.includes('readBack'));
  assert.deepEqual(loadJournal(old).beliefs, record.beliefs);
});
