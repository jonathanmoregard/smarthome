import assert from 'node:assert/strict';
import test from 'node:test';
import type { BulbGroups } from '../../src/adapter/codecs/bulb-groups.ts';
import { publishes } from '../../src/adapter/encode.ts';
import type { MqttTopic } from '../../src/adapter/codecs/ids.ts';
import type { Beliefs, Observed, Send } from '../../src/adapter/reconcile.ts';
import {
  afterSend, ANNOUNCE_HOLD, backOn, MANUAL_FADE, NO_BELIEFS, nextPlan, REAPPLY_LIMIT, REPORT_WAIT, resending, RETRY_FIRST, SETTLE_MARGIN, unheard,
} from '../../src/adapter/reconcile.ts';
import type { Config } from '../../src/domain/config.ts';
import type { BulbId } from '../../src/domain/types/ids.ts';
import type { LampLight } from '../../src/domain/types/light.ts';
import type { Instant } from '../../src/domain/types/time.ts';
import { toBulbId, toInstant, toLampId, toMqttTopic } from '../../src/adapter/codecs/ids.ts';
import type { LightingState } from '../../src/domain/lighting-state.ts';
import { syntheticHouse } from './fixtures/synthetic-house.ts';
import { parked } from './support/resends.ts';

/**
 * A send Zigbee2MQTT could not deliver publishes nothing on the bulb's own topic, while its cached report, republished
 * on the bulb's announce, may already show the target (2026-12-19 21:28, the kitchen: a wall switch flicked after the
 * remote's off left bulbs lit while every report said off). Silence on the bulb's own topic since the send is a failed
 * send, retried on the backoff and parked by the limit on its repeats; a bulb sent again the light it was last sent is
 * sent on its own topic, whose answer is its own; a bulb that announced itself is sent only once Zigbee2MQTT's cached
 * republish is past.
 */

const config: Config = syntheticHouse().config;
const lampB1 = toLampId('light.lamp_b1'), lampA2 = toLampId('light.lamp_a2');
const bulbB1 = toBulbId('bulb-b1'), bulbA3 = toBulbId('bulb-a3');
const at = (seconds: number): Instant => toInstant(1_790_000_000 + seconds);
const OFF: LampLight = { power: 'off', transition: { kind: 'manual' } };
const TARGET: LightingState = { lamps: { [lampB1]: OFF }, switches: {} };
/** bulb-b1 reports off: the stale cache, before and after a send that never arrived. */
const STALE_OFF: Observed = { bulbs: { [bulbB1]: { reach: 'reachable', light: { power: 'off' } } }, switches: {}, bridge: 'connected' };
/** When a send made at `sent` has settled and been waited for: the report wait is over. */
const waited = (sent: number): Instant => at(sent + MANUAL_FADE + SETTLE_MARGIN + REPORT_WAIT + 1);

/** bulb-b1 back on, and sent its off at `now`, the send going out. */
function sentOff(beliefs: Beliefs, now: Instant): { beliefs: Beliefs; sends: Send[] } {
  const { sends } = nextPlan(TARGET, config, STALE_OFF, beliefs, now);
  let after = beliefs;
  for (const send of sends) after = afterSend(after, send, 'sent', now);
  return { beliefs: after, sends };
}

test('a send the bulb never answered on its own topic is a failed send, retried on the backoff', () => {
  // Break: silence past the report wait counts as an answer, the stale off shows the target, and the bulb stays lit.
  const { beliefs, sends } = sentOff(backOn(NO_BELIEFS, [bulbB1]), at(0));
  assert.equal(sends.length, 1, 'the back-on bulb is sent its off');
  const heard = { [bulbB1]: at(-30) };
  assert.equal(unheard(beliefs, heard, at(5)).bulbs[bulbB1]?.kind, 'sent', 'within the wait: still waited for');
  const failed = unheard(beliefs, heard, waited(0));
  const due = toInstant(waited(0) + RETRY_FIRST);
  assert.deepEqual(failed.bulbs[bulbB1], { kind: 'retrying', shows: undefined, retryAt: due });
  assert.equal(nextPlan(TARGET, config, STALE_OFF, failed, waited(0)).sends.length, 0, 'not before its retry');
  assert.equal(nextPlan(TARGET, config, STALE_OFF, failed, due).sends.length, 1, 'sent again although its report shows off');
});

test('a send the bulb answered on its own topic is believed', () => {
  // Break: a successful send whose answer repeats the report is taken for silence and sent again and again.
  const { beliefs } = sentOff(backOn(NO_BELIEFS, [bulbB1]), at(0));
  const answered = unheard(beliefs, { [bulbB1]: at(1) }, waited(0));
  assert.equal(answered.bulbs[bulbB1]?.kind, 'sent');
  assert.equal(nextPlan(TARGET, config, STALE_OFF, answered, waited(0)).sends.length, 0);
});

test('a bulb never heard this run keeps the report wait: its topic may not be listened to', () => {
  // Break: every send to a bulb whose topic is not subscribed fails, and the bulb is parked.
  const { beliefs } = sentOff(backOn(NO_BELIEFS, [bulbB1]), at(0));
  assert.equal(unheard(beliefs, {}, waited(0)).bulbs[bulbB1]?.kind, 'sent');
});

test('a bulb silent on every send is parked by the limit on its repeats, not sent forever', () => {
  // Break: each silent send starts the count again, so a bulb out of reach is sent on the backoff for ever.
  let beliefs = backOn(NO_BELIEFS, [bulbB1]), now = at(0), sent = 0;
  const heard = { [bulbB1]: at(-30) };
  while (!parked(beliefs, bulbB1) && sent <= 1 + REAPPLY_LIMIT) {
    const next = sentOff(beliefs, now);
    sent += next.sends.length;
    beliefs = unheard(next.beliefs, heard, toInstant(now + MANUAL_FADE + SETTLE_MARGIN + REPORT_WAIT + 1));
    const belief = beliefs.bulbs[bulbB1];
    if (belief?.kind !== 'retrying') break;
    now = belief.retryAt;
  }
  assert.ok(parked(beliefs, bulbB1), `sent ${sent} times, never parked`);
  assert.equal(sent, 1 + REAPPLY_LIMIT, 'its off and the repeats the limit allows');
});

test('the candle start alone is not waited on: Zigbee2MQTT publishes no state for an effect', () => {
  const started: Beliefs = afterSend(NO_BELIEFS, { kind: 'start', bulb: bulbB1, appearance: {
    power: 'on', level: 100 as never, colour: undefined, firmwareEffect: 'candle' }, reported: { power: 'off' } } as Send, 'sent', at(0));
  assert.equal(unheard(started, { [bulbB1]: at(-30) }, waited(0)).bulbs[bulbB1]?.kind, 'sent');
});

test('a bulb that announced itself is sent only once the hold is over', () => {
  // Break: the send races Zigbee2MQTT's republish of the cached report, which then reads as the send's answer.
  const announced = backOn(NO_BELIEFS, [bulbB1], at(ANNOUNCE_HOLD));
  const early = nextPlan(TARGET, config, STALE_OFF, announced, at(1));
  assert.deepEqual(early.sends, []);
  assert.equal(early.heldUntil, at(ANNOUNCE_HOLD));
  assert.equal(nextPlan(TARGET, config, STALE_OFF, announced, at(ANNOUNCE_HOLD)).sends.length, 1);
});

test('a bulb sent again the light it was last sent goes on its own topic, not its group', () => {
  // Break: a group send makes Zigbee2MQTT publish every member's state, so a member that missed it reads as answered.
  const groupTopic = toMqttTopic('zigbee2mqtt/group-b/set');
  const topics: Record<BulbId, MqttTopic> = { [bulbB1]: toMqttTopic('zigbee2mqtt/bulb-b1/set'), [bulbA3]: toMqttTopic('zigbee2mqtt/bulb-a3/set') };
  const groups: BulbGroups = [{ topic: groupTopic, members: [bulbA3, bulbB1] }];
  const target: LightingState = { lamps: { [lampB1]: OFF, [lampA2]: OFF }, switches: {} };
  const observed: Observed = { bulbs: { [bulbB1]: { reach: 'reachable', light: { power: 'on', level: 254 as never, colour: undefined } },
    [bulbA3]: { reach: 'reachable', light: { power: 'on', level: 254 as never, colour: undefined } } }, switches: {}, bridge: 'connected' };
  // bulb-b1 was sent its off before, and is back on: its off again is a repeat. bulb-a3's off is new to it.
  const earlier: Send = { kind: 'bulb', bulb: bulbB1, appearance: { power: 'off' }, over: MANUAL_FADE, stopFirst: false, reported: { power: 'off' } };
  const beliefs = backOn(afterSend(NO_BELIEFS, earlier, 'sent', at(-60)), [bulbB1]);
  const { sends } = nextPlan(target, config, observed, beliefs, at(0));
  assert.deepEqual(resending(beliefs, sends), new Set([bulbB1]));
  assert.deepEqual(publishes(sends, topics, groups, resending(beliefs, sends)).map(publish => publish.topic).sort(),
    [topics[bulbA3], topics[bulbB1]].sort());
  assert.deepEqual(publishes(sends, topics, groups, resending(NO_BELIEFS, sends)).map(publish => publish.topic), [groupTopic],
    'control: both new, one group send');
});
