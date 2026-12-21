import assert from 'node:assert/strict';
import test from 'node:test';
import { loadJournal, saveJournal } from '../../src/adapter/codecs/journal.ts';
import type { HaInput } from '../../src/adapter/codecs/inputs.ts';
import { toInstant } from '../../src/adapter/codecs/ids.ts';
import type { Output, Publish } from '../../src/adapter/encode.ts';
import type { EntityState } from '../../src/adapter/ha-client.ts';
import type { AdapterState, Kept, Settled, Turn } from '../../src/adapter/loop.ts';
import { afterOutputs, handleInput } from '../../src/adapter/loop.ts';
import type { RoomsGiven } from '../../src/adapter/live-rooms.ts';
import type { Beliefs } from '../../src/adapter/reconcile.ts';
import { ANNOUNCE_HOLD, NO_BELIEFS, REPORT_WAIT } from '../../src/adapter/reconcile.ts';
import type { BulbId } from '../../src/domain/types/ids.ts';
import type { Instant } from '../../src/domain/types/time.ts';
import type { FakeBulbs } from './fake-bulbs.ts';
import { SYNTHETIC_FIRMWARE } from './fixtures/synthetic-house.ts';
import { houseView, syntheticStates, world, writeBack } from './fixtures/house-view.ts';
import { parked } from './support/resends.ts';

/**
 * The silent-send rule through the loop (close-out r1, 2026-12-19): the heard times reach the turn, a silent send is
 * sent again on its own topic, a bulb parked for silence is said once, the turn is woken when a send's answer is due,
 * an announce's hold survives a report within it, and the journal keeps what the rule holds.
 */

const HOUSE: RoomsGiven = { kind: 'house' };
const STARTING: Kept = { kind: 'starting', beliefs: NO_BELIEFS, share: { kind: 'house' }, firmware: SYNTHETIC_FIRMWARE };
const bulbA3 = 'bulb-a3' as BulbId;
const instant = (time: string): Instant => toInstant(Date.parse(`2026-09-21T${time}Z`) / 1000);

/** A house whose turns are read with the heard times `heard` holds, and whose publishes `lost` says were lost are never received. */
class Heard {
  readonly states: Record<string, EntityState> = syntheticStates(change => { change['input_text.ls_house_day'] = { state: '', attributes: {} }; });
  readonly bulbs: FakeBulbs = world();
  state: AdapterState | undefined;
  heard: Record<BulbId, Instant> = {};
  readonly lost: (publish: Publish) => boolean;
  constructor(lost: (publish: Publish) => boolean = () => false) { this.lost = lost; writeBack(this.bulbs, this.states); }

  turn(time: string, input: HaInput, kept?: Kept): Turn & Settled {
    const view = { ...houseView(this.states, `2026-09-21T${time}Z`), heard: this.heard };
    const turn = handleInput(kept ?? (this.state === undefined ? STARTING : { kind: 'running', state: this.state }), view, input, HOUSE);
    this.bulbs.apply(turn.outputs.flatMap((output: Output) => output.kind === 'publish' ? [output.publish] : []), this.lost);
    writeBack(this.bulbs, this.states);
    const settled = afterOutputs(turn, turn.outputs.map(() => false));
    this.state = settled.state;
    return { ...turn, ...settled };
  }
}

const publishedTo = (turn: Turn, bulb: BulbId): Publish[] =>
  turn.outputs.flatMap(output => output.kind === 'publish' && output.publish.topic === `zigbee2mqtt/${bulb}` ? [output.publish] : []);
const lostToA3 = (publish: Publish) => publish.topic === `zigbee2mqtt/${bulbA3}`;

test('the heard times reach the turn: a silent send is sent again on its own topic', () => {
  // r1 A3/B1. Break: the host's heard times never reach unheard(), and a lost send is believed.
  const house = new Heard(lostToA3);
  house.heard = { [bulbA3]: instant('11:59:00') };
  house.turn('12:00:00', { kind: 'started' });
  assert.equal(house.state?.beliefs.bulbs[bulbA3]?.kind, 'sent');
  assert.deepEqual(publishedTo(house.turn('12:00:30', { kind: 'tick' }), bulbA3), [], 'found silent: it waits its backoff');
  const again = house.turn('12:00:31', { kind: 'wake' });
  assert.equal(publishedTo(again, bulbA3).length, 1, 'sent again, on its own topic');
});

test('a bulb parked for its silence is said once', () => {
  // r1 A2. Break: the park is not said, or said on every turn it lasts.
  const house = new Heard(lostToA3);
  house.heard = { [bulbA3]: instant('11:59:00') };
  let turn = house.turn('12:00:00', { kind: 'started' }), at = instant('12:00:00');
  const notes: string[] = [...turn.notes];
  // Each turn at the wake the last asked for, at most a minute on, for less than the park's ten minutes.
  while (at < instant('12:10:00')) {
    at = toInstant(Math.max(at + 0.5, Math.min(turn.wakeAt ?? at + 60, at + 60)));
    turn = house.turn(new Date(at * 1000).toISOString().slice(11, 23), { kind: 'wake' });
    notes.push(...turn.notes);
  }
  assert.ok(parked(house.state?.beliefs, bulbA3));
  assert.equal(notes.filter(note => note.includes(`${bulbA3} is parked`)).length, 1);
});

test('the turn is woken when a heard bulb\'s answer is due', () => {
  // r1 B2. Break: the silence is found only at the next unrelated turn, up to a minute later.
  const house = new Heard();
  house.heard = { [bulbA3]: instant('11:59:00') };
  const started = house.turn('12:00:00', { kind: 'started' });
  const due = instant('12:00:00') + 0.2 + 5 + REPORT_WAIT;
  assert.ok(started.wakeAt !== undefined && started.wakeAt <= due + 1, `woken by ${due}, not ${String(started.wakeAt)}`);
});

test('an announce\'s hold survives a report within it', () => {
  // r1 A1/B3. Break: the bulb's report from out of reach to on, within the hold, makes it back on without the hold.
  const house = new Heard();
  house.turn('12:00:00', { kind: 'started' });
  house.bulbs.cut(bulbA3);
  writeBack(house.bulbs, house.states);
  house.turn('12:00:30', { kind: 'tick' });
  house.bulbs.restore(bulbA3);
  const announced = house.turn('12:01:00', { kind: 'bulb announced', bulb: bulbA3 });
  assert.deepEqual(publishedTo(announced, bulbA3), []);
  writeBack(house.bulbs, house.states);
  const report = house.turn('12:01:01', { kind: 'wake' });
  assert.deepEqual(publishedTo(report, bulbA3), [], 'still held');
  assert.equal(publishedTo(house.turn(`12:01:0${ANNOUNCE_HOLD}`, { kind: 'wake' }), bulbA3).length, 1, 'sent once the hold is over');
});

test('the journal keeps the silent failures and the announce hold', () => {
  // r1 A4/B4. Break: a restart drops them: the count of repeats starts again, and a held bulb is sent at once.
  const beliefs: Beliefs = { switches: {}, bulbs: {
    [bulbA3]: { kind: 'sent', shows: { power: 'off' }, sentAt: instant('12:00:00'), settlesAt: instant('12:00:05'),
      reportedWhenSent: { power: 'off' }, readBack: { kind: 'unasked' } },
    ['bulb-a2' as BulbId]: { kind: 'back on', heldUntil: instant('12:00:03') },
    ['bulb-a1' as BulbId]: { kind: 'sent', shows: { power: 'off' }, sentAt: instant('12:00:00'), settlesAt: instant('12:00:05'),
      reportedWhenSent: { power: 'off' }, readBack: { kind: 'unasked' }, quiet: true },
  }, resends: {
    [bulbA3]: { kind: 'counting', light: { power: 'off' }, at: [instant('11:59:20'), instant('11:59:40'), instant('12:00:00')] },
  } };
  const record = { beliefs, share: { kind: 'house' } as const, firmware: SYNTHETIC_FIRMWARE };
  assert.deepEqual(loadJournal(saveJournal(record)).beliefs, beliefs);
});

test('a silent failure is sent again on the backoff, as a failed publish is', () => {
  // r1 B5. Break: the doc says the backoff; every silent failure is retried at once.
  const house = new Heard(lostToA3);
  house.heard = { [bulbA3]: instant('11:59:00') };
  house.turn('12:00:00', { kind: 'started' });
  house.turn('12:00:30', { kind: 'tick' });
  const first = house.state?.beliefs.bulbs[bulbA3];
  assert.deepEqual(first?.kind === 'retrying' ? first.retryAt : first, instant('12:00:31'), 'the first waits 1 s');
  house.turn('12:00:31', { kind: 'wake' });
  house.turn('12:01:00', { kind: 'tick' });
  const second = house.state?.beliefs.bulbs[bulbA3];
  assert.deepEqual(second?.kind === 'retrying' ? second.retryAt : second, instant('12:01:02'), 'the second, a repeat, 2 s');
});

test('a second announce within the hold starts it again', () => {
  // Close-out r2. Break: the first announce's hold is kept over the second's, so the bulb is sent while Zigbee2MQTT may
  // still republish its cache from the second.
  const house = new Heard();
  house.turn('12:00:00', { kind: 'started' });
  house.turn('12:01:00', { kind: 'bulb announced', bulb: bulbA3 });
  house.turn('12:01:02', { kind: 'bulb announced', bulb: bulbA3 });
  assert.deepEqual(publishedTo(house.turn('12:01:03', { kind: 'wake' }), bulbA3), [], 'the second announce\'s hold');
  assert.equal(publishedTo(house.turn('12:01:05', { kind: 'wake' }), bulbA3).length, 1);
});
