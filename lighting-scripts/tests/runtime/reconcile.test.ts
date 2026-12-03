import assert from 'node:assert/strict';
import test from 'node:test';
import type { BulbGroups } from '../../src/adapter/codecs/bulb-groups.ts';
import { carries, outcomeOf, publishes } from '../../src/adapter/encode.ts';
import type { Publish } from '../../src/adapter/encode.ts';
import type { MqttTopic } from '../../src/adapter/codecs/ids.ts';
import type { Observed } from '../../src/adapter/reconcile.ts';
import {
  afterSend, backOn, EFFECT_START_FADE, forgotten, MANUAL_FADE, MIN_GAP, NO_BELIEFS, nextPlan, newlyParked, newlyParkedSwitches, nextRetry, nextSends, REAPPLY_LIMIT, REAPPLY_WINDOW,
  reportedChanged, RETRY_FIRST, SETTLE_MARGIN, switchesSeen, unexplained, unparked,
} from '../../src/adapter/reconcile.ts';
import type { Beliefs, Send } from '../../src/adapter/reconcile.ts';
import type { Config } from '../../src/domain/config.ts';
import { candle, normal } from '../../src/domain/effect.ts';
import type { BulbId } from '../../src/domain/types/ids.ts';
import type { Colour, LampLight, OnLight } from '../../src/domain/types/light.ts';
import type { Instant } from '../../src/domain/types/time.ts';
import {
  toBulbId, toColourChannel, toInstant, toKelvin, toLampId, toLevel, toMqttTopic, toSeconds, toSwitchId,
} from '../../src/adapter/codecs/ids.ts';
import { FakeBulbs, lit } from './fake-bulbs.ts';
import { syntheticHouse } from './fixtures/synthetic-house.ts';
import type { LightingState } from '../../src/domain/lighting-state.ts';

/**
 * The reconciler's core rule, on the synthetic house's bulbs (`light.lamp_a1`:
 * `bulb-a1` runs the candle firmware, `bulb-a2` does not; `light.lamp_a2`:
 * `bulb-a3`; `light.lamp_b1`: `bulb-b1`) and fake bulbs that behave as the
 * candle firmware does. Each pass observes the bulbs, sends what differs, and
 * records what was sent.
 */

const config: Config = syntheticHouse().config;
const lampA1 = toLampId('light.lamp_a1'), lampA2 = toLampId('light.lamp_a2'), lampB1 = toLampId('light.lamp_b1');
const bulbA1 = toBulbId('bulb-a1'), bulbA2 = toBulbId('bulb-a2'), bulbA3 = toBulbId('bulb-a3'), bulbB1 = toBulbId('bulb-b1');
const plugA = toSwitchId('switch.plug_a');
const topics: Record<BulbId, MqttTopic> = Object.fromEntries([bulbA1, bulbA2, bulbA3, bulbB1].map(bulb =>
  [bulb, toMqttTopic(`zigbee2mqtt/${bulb}/set`)]));
const NO_GROUPS: BulbGroups = [];

const kelvin = (value: number): Colour => ({ kind: 'kelvin', kelvin: toKelvin(value) });
const WARM: Colour = { kind: 'rgb', rgb: { red: toColourChannel(255), green: toColourChannel(126), blue: toColourChannel(0) } };
const MANUAL = { kind: 'manual' } as const;
const on = (level: number, colour: Colour | undefined, effect: OnLight['effect'] = normal, transition: OnLight['transition'] = MANUAL): LampLight =>
  ({ power: 'on', level: toLevel(level), colour, effect, transition });
const OFF: LampLight = { power: 'off', transition: MANUAL };

/** The evening: `light.lamp_a1` runs the candle in the warm end, `light.lamp_a2` is lit plainly, `light.lamp_b1` is off. */
const EVENING: LightingState = {
  lamps: { [lampA1]: on(100, WARM, candle), [lampA2]: on(150, kelvin(3000)), [lampB1]: OFF },
  switches: { [plugA]: 'on' },
};

const at = (seconds: number): Instant => toInstant(1_790_000_000 + seconds);

/**
 * One pass: observe, send what differs, apply the publishes the bulbs did not lose, record each send with how its
 * publishes went (`lost` ones went out and never arrived; `failing` ones failed, and the sender is told).
 */
function pass(bulbs: FakeBulbs, target: LightingState, beliefs: Beliefs, now: Instant,
  { lost = () => false, failing = () => false, groups = NO_GROUPS }: {
    lost?: (publish: Publish) => boolean; failing?: (publish: Publish) => boolean; groups?: BulbGroups;
  } = {}): { beliefs: Beliefs; sends: Send[]; sent: Publish[] } {
  const sends = nextSends(target, config, bulbs.observed(), beliefs, now);
  const sent = publishes(sends, topics, groups);
  const failed = bulbs.apply(sent, lost, failing);
  let after = beliefs;
  for (const send of sends) {
    after = afterSend(after, send, send.kind === 'switch' ? 'sent'
      : outcomeOf(send, failed.filter(publish => carries(send, publish, topics, groups))), now);
  }
  return { beliefs: after, sends, sent };
}

/** The bulb or switch a send goes to. */
const to = (send: Send) => send.kind === 'switch' ? send.switch : send.bulb;
/** What each publish to `bulb` carried: the stop, the light, or the candle's start. */
const kinds = (sent: readonly Publish[], bulb: BulbId) => sentTo(sent, bulb).map(payload => 'effect' in payload ? payload.effect : 'light');

/** A steady house: one pass from cold, every switch reporting its target. */
function steady(target: LightingState = EVENING): { bulbs: FakeBulbs; beliefs: Beliefs } {
  const bulbs = new FakeBulbs(topics);
  bulbs.switches.set(plugA, 'on');
  return { bulbs, beliefs: pass(bulbs, target, NO_BELIEFS, at(0)).beliefs };
}

function sentTo(sent: readonly Publish[], bulb: BulbId) {
  return sent.filter(publish => publish.topic === topics[bulb]).map(publish => publish.payload);
}

test('a cold start sends each bulb its light, then the candle\'s start', () => {
  // Break: the start is sent before the light (the light would end it), a stock bulb is started, or a bulb is skipped.
  const bulbs = new FakeBulbs(topics);
  const { sent } = pass(bulbs, EVENING, NO_BELIEFS, at(0));
  assert.deepEqual(bulbs.shows(bulbA1), { reach: 'reachable', light: lit(100, WARM, 'candle') });
  assert.deepEqual(bulbs.shows(bulbA2), { reach: 'reachable', light: lit(100, WARM) });
  assert.deepEqual(bulbs.shows(bulbA3), { reach: 'reachable', light: lit(150, kelvin(3003)) });
  assert.deepEqual(bulbs.shows(bulbB1), { reach: 'reachable', light: { power: 'off' } });
  assert.deepEqual(sentTo(sent, bulbA1).map(payload => 'effect' in payload ? payload.effect : 'light'), ['light', 'channel_change']);
});

test('a steady state sends nothing across ten passes', () => {
  // Break: a belief is not recorded, or an observation inside the tolerances counts as a difference.
  let { bulbs, beliefs } = steady();
  for (let n = 1; n <= 10; n++) {
    const next = pass(bulbs, EVENING, beliefs, at(n * 60));
    assert.deepEqual(next.sends, [], `pass ${n}`);
    beliefs = next.beliefs;
  }
});

test('a level change under a candle sends the light, then the start again', () => {
  // Break: the level is sent alone (the firmware ends the candle on it), or the start is not sent again.
  const { bulbs, beliefs } = steady();
  const brighter: LightingState = { ...EVENING, lamps: { ...EVENING.lamps, [lampA1]: on(120, WARM, candle) } };
  const { sends, sent } = pass(bulbs, brighter, beliefs, at(60));
  assert.deepEqual(sends.map(send => to(send)), [bulbA1, bulbA2]);
  assert.deepEqual(sentTo(sent, bulbA1).map(payload => 'effect' in payload ? payload.effect : 'light'), ['light', 'channel_change']);
  assert.deepEqual(bulbs.shows(bulbA1), { reach: 'reachable', light: lit(120, WARM, 'candle') });
});

test('re-selecting the running candle keeps it running', () => {
  // Break: an unchanged candle is started again (the owner: "keep running").
  const { bulbs, beliefs } = steady();
  assert.deepEqual(pass(bulbs, EVENING, beliefs, at(60)).sends, []);
  assert.equal(bulbs.received.filter(({ publish }) => 'effect' in publish.payload).length, 1);
});

test('leaving the candle sends the stop first', () => {
  // Break: the stop is left out, or sent after the light.
  const { bulbs, beliefs } = steady();
  const plain: LightingState = { ...EVENING, lamps: { ...EVENING.lamps, [lampA1]: on(100, WARM) } };
  const { sends, sent } = pass(bulbs, plain, beliefs, at(60));
  assert.deepEqual(sends.map(send => send.kind === 'bulb' ? [send.bulb, send.stopFirst] : []), [[bulbA1, true]]);
  assert.deepEqual(sentTo(sent, bulbA1).map(payload => 'effect' in payload ? payload.effect : 'light'), ['stop_effect', 'light']);
  assert.deepEqual(bulbs.shows(bulbA1), { reach: 'reachable', light: lit(100, WARM) });
});

test('a candle bulb with no belief is sent the stop before normal light; a stock bulb is not', () => {
  // Break: the stop needs a belief, so a candle left running from before a restart, or under a forgotten belief, runs on.
  const plain: LightingState = { ...EVENING, lamps: { ...EVENING.lamps, [lampA1]: on(100, WARM) } };
  const bulbs = new FakeBulbs(topics);
  bulbs.set(bulbA1, { reach: 'reachable', light: lit(100, WARM, 'candle') });
  const { sends, sent } = pass(bulbs, plain, NO_BELIEFS, at(0));
  assert.deepEqual(sentTo(sent, bulbA1).map(payload => 'effect' in payload ? payload.effect : 'light'), ['stop_effect', 'light']);
  assert.deepEqual(sentTo(sent, bulbA2).map(payload => 'effect' in payload ? payload.effect : 'light'), ['light']);
  assert.deepEqual(sends.flatMap(send => send.kind === 'bulb' && send.stopFirst ? [send.bulb] : []), [bulbA1]);
  const { beliefs } = steady();
  const forgottenPass = pass(bulbs, plain, forgotten(beliefs, [bulbA1]), at(60));
  assert.deepEqual(sentTo(forgottenPass.sent, bulbA1).map(payload => 'effect' in payload ? payload.effect : 'light'), ['stop_effect', 'light']);
});

test('a colour change under a candle sends the light, then the start again', () => {
  // Break: the colour is sent alone (the firmware ends the candle on it), or the start is not sent again.
  const { bulbs, beliefs } = steady();
  const deeper: LightingState = { ...EVENING, lamps: { ...EVENING.lamps, [lampA1]: on(100, kelvin(2200), candle) } };
  const { sent } = pass(bulbs, deeper, beliefs, at(60));
  assert.deepEqual(sentTo(sent, bulbA1).map(payload => 'effect' in payload ? payload.effect : 'light'), ['light', 'channel_change']);
  assert.deepEqual(bulbs.shows(bulbA1), { reach: 'reachable', light: lit(100, kelvin(2198), 'candle') });
});

test('a running candle whose reported level and colour flicker is left running', () => {
  // Break: a settled candle bulb is checked against its report, so the firmware's flicker restarts the candle every pass.
  let { bulbs, beliefs } = steady();
  for (const [n, level, green] of [[1, 80, 110], [2, 112, 140], [3, 60, 90]] as const) {
    bulbs.set(bulbA1, { reach: 'reachable', light: lit(level, { kind: 'rgb', rgb: { red: toColourChannel(255),
      green: toColourChannel(green), blue: toColourChannel(0) } }, 'candle') });
    const next = pass(bulbs, EVENING, beliefs, at(n * 60));
    assert.deepEqual(next.sends, [], `pass ${n}`);
    beliefs = next.beliefs;
  }
  assert.equal(bulbs.received.filter(({ publish }) => 'effect' in publish.payload).length, 1);
});

test('a bulb that reports something else after settling is sent its target again', () => {
  // Break: the observation is never compared, so a bulb changed behind our back stays wrong.
  const { bulbs, beliefs } = steady();
  bulbs.set(bulbA3, { reach: 'reachable', light: lit(40, kelvin(3003)) });
  const { sends } = pass(bulbs, EVENING, beliefs, at(60));
  assert.deepEqual(sends.map(send => to(send)), [bulbA3]);
  assert.deepEqual(bulbs.shows(bulbA3), { reach: 'reachable', light: lit(150, kelvin(3003)) });
});

test('a report inside the settle window is not a difference', () => {
  // Break: a bulb still moving to what it was sent is sent it again.
  const bulbs = new FakeBulbs(topics);
  bulbs.switches.set(plugA, 'on');
  const { beliefs } = pass(bulbs, EVENING, NO_BELIEFS, at(0));
  bulbs.set(bulbA3, { reach: 'reachable', light: lit(200, kelvin(3003)) });
  assert.deepEqual(pass(bulbs, EVENING, beliefs, at(1)).sends, []);
  assert.deepEqual(pass(bulbs, EVENING, beliefs, at(MANUAL_FADE + SETTLE_MARGIN - 0.1)).sends, [], 'still inside the measured margin');
  assert.deepEqual(pass(bulbs, EVENING, beliefs, at(MANUAL_FADE + SETTLE_MARGIN + 0.1)).sends.map(send => to(send)), [bulbA3]);
});

test('a report within the tolerances is not a difference', () => {
  // Break: the level, kelvin or xy tolerance is not applied, so mired rounding re-sends a bulb forever.
  const { bulbs, beliefs } = steady();
  bulbs.set(bulbA3, { reach: 'reachable', light: lit(152, kelvin(3040)) });
  bulbs.set(bulbA2, { reach: 'reachable', light: lit(98, { kind: 'rgb', rgb: { red: toColourChannel(255), green: toColourChannel(128), blue: toColourChannel(2) } }) });
  assert.deepEqual(pass(bulbs, EVENING, beliefs, at(60)).sends, []);
  bulbs.set(bulbA3, { reach: 'reachable', light: lit(150, kelvin(3100)) });
  assert.deepEqual(pass(bulbs, EVENING, beliefs, at(120)).sends.map(send => to(send)), [bulbA3]);
});

test('an unreachable bulb is sent nothing', () => {
  // Break: a bulb switched off at the wall is sent its light, which it cannot receive.
  const bulbs = new FakeBulbs(topics);
  bulbs.set(bulbA3, { reach: 'unreachable' });
  const { sends } = pass(bulbs, EVENING, NO_BELIEFS, at(0));
  assert.equal(sends.some(send => send.kind === 'bulb' && send.bulb === bulbA3), false);
  assert.equal(sends.some(send => send.kind === 'bulb' && send.bulb === bulbA1), true);
});

test('a reachable bulb that reports off under a lit target is sent its light', () => {
  // Break: a reachable bulb reporting off is skipped. The owner (2026-11-23): only unreachable bulbs and a disconnected
  // bridge are left alone; a person's off is a hold in the lighting state, so anything else leaving a bulb off is undone.
  const cold = new FakeBulbs(topics);
  cold.set(bulbA3, { reach: 'reachable', light: { power: 'off' } });
  assert.equal(pass(cold, EVENING, NO_BELIEFS, at(0)).sends.some(send => send.kind === 'bulb' && send.bulb === bulbA3), true);
  assert.deepEqual(cold.shows(bulbA3), { reach: 'reachable', light: lit(150, kelvin(3003)) });
  const { bulbs, beliefs } = steady();
  bulbs.set(bulbA3, { reach: 'reachable', light: { power: 'off' } });
  assert.deepEqual(pass(bulbs, EVENING, beliefs, at(60)).sends.map(send => to(send)), [bulbA3]);
  assert.deepEqual(bulbs.shows(bulbA3), { reach: 'reachable', light: lit(150, kelvin(3003)) });
});

test('a candle bulb switched off from outside is sent its light, then the start again', () => {
  // Break: power is not compared for a bulb believed to run the candle, so a candle switched off stays off.
  const { bulbs, beliefs } = steady();
  bulbs.set(bulbA1, { reach: 'reachable', light: { power: 'off' } });
  const { sends, sent } = pass(bulbs, EVENING, beliefs, at(60));
  assert.deepEqual(sends.map(send => send.kind === 'bulb' ? [send.bulb, send.stopFirst] : []), [[bulbA1, false]]);
  assert.deepEqual(sentTo(sent, bulbA1).map(payload => 'effect' in payload ? payload.effect : 'light'), ['light', 'channel_change']);
  assert.deepEqual(bulbs.shows(bulbA1), { reach: 'reachable', light: lit(100, WARM, 'candle') });
});

test('a lamp with a bulb out of reach does not restart the candle on its live bulb', () => {
  // Break: a lamp counts as unsent while one bulb cannot be reached, so every pass restarts the candle on the others.
  const bulbs = new FakeBulbs(topics);
  bulbs.set(bulbA2, { reach: 'unreachable' });
  let { beliefs } = pass(bulbs, EVENING, NO_BELIEFS, at(0));
  for (let n = 1; n <= 3; n++) {
    const next = pass(bulbs, EVENING, beliefs, at(n * 60));
    assert.deepEqual(next.sends.filter(send => send.kind === 'bulb'), [], `pass ${n}`);
    beliefs = next.beliefs;
  }
  assert.deepEqual(bulbs.shows(bulbA1), { reach: 'reachable', light: lit(100, WARM, 'candle') });
});

test('a bulb whose belief is forgotten is sent what it does not show, the candle\'s start included', () => {
  // Break: a lamp switched back on (today's `lamp_on`, which names it) keeps its old belief, so its candle is never restarted.
  // With no belief, the light it reports is not sent again (M4: a restart re-sends nothing a bulb already shows).
  const { bulbs, beliefs } = steady();
  bulbs.set(bulbA1, { reach: 'reachable', light: lit(100, WARM) });
  assert.deepEqual(pass(bulbs, EVENING, beliefs, at(60)).sends, []);
  const { sent } = pass(bulbs, EVENING, forgotten(beliefs, [bulbA1]), at(60));
  assert.deepEqual(kinds(sent, bulbA1), ['channel_change']);
  assert.deepEqual(bulbs.shows(bulbA1), { reach: 'reachable', light: lit(100, WARM, 'candle') });
});

test('a bulb reported changed is forgotten, but not one our own put-back lit', () => {
  // Amendment 8.2. Break: a bulb Home Assistant reports switched on keeps its old belief (its candle never restarts), or
  // the report of our own put-back forgets the put-backs, so a bulb that keeps going off is never parked.
  const { bulbs, beliefs } = steady();
  bulbs.set(bulbA3, { reach: 'reachable', light: { power: 'off' } });
  const dark = bulbs.observed();
  const putBack = pass(bulbs, EVENING, beliefs, at(60)).beliefs;
  const after = reportedChanged(putBack, dark, bulbs.observed(), [bulbA1, bulbA3]);
  assert.equal(after.bulbs[bulbA1], undefined);
  assert.deepEqual(after.bulbs[bulbA3], putBack.bulbs[bulbA3]);
  assert.deepEqual(after.bulbs[bulbA2], putBack.bulbs[bulbA2]);
});

test('a disconnected bridge sends the bulbs nothing', () => {
  // Break: publishes go out while Zigbee2MQTT is away, and are lost.
  const bulbs = new FakeBulbs(topics);
  const sends = nextSends(EVENING, config, bulbs.observed('disconnected'), NO_BELIEFS, at(0));
  assert.equal(sends.some(send => send.kind === 'bulb'), false);
});

test('a failed send is sent again once its first backoff has passed, and is not taken as shown', () => {
  // Break: a failed send is recorded as shown (the bulb is never sent its light again), or retried at once, every pass.
  const bulbs = new FakeBulbs(topics);
  const failing = (publish: Publish) => publish.topic === topics[bulbA3];
  const first = pass(bulbs, EVENING, NO_BELIEFS, at(0), { failing });
  assert.ok(first.sends.some(send => to(send) === bulbA3));
  assert.deepEqual(pass(bulbs, EVENING, first.beliefs, at(0.5)).sends.filter(send => to(send) === bulbA3), []);
  assert.deepEqual(pass(bulbs, EVENING, first.beliefs, at(1)).sends.map(to), [bulbA3]);
  assert.deepEqual(bulbs.shows(bulbA3), { reach: 'reachable', light: lit(150, kelvin(3003)) });
});

test('a lamp with no colour is sent its level alone, and its bulbs\' colour is no difference', () => {
  // Break: a colour is invented for the lamp, or the colour the bulb keeps counts as a difference.
  const { bulbs, beliefs } = steady();
  const colourless: LightingState = { ...EVENING, lamps: { ...EVENING.lamps, [lampA2]: on(80, undefined) } };
  const first = pass(bulbs, colourless, beliefs, at(60));
  assert.deepEqual(sentTo(first.sent, bulbA3), [{ brightness: 80, transition: MANUAL_FADE }]);
  assert.deepEqual(bulbs.shows(bulbA3), { reach: 'reachable', light: lit(80, kelvin(3003)) });
  assert.deepEqual(pass(bulbs, colourless, first.beliefs, at(120)).sends, []);
});

test('a switch is sent its target when it reports otherwise, and an unreachable one nothing', () => {
  // Break: a switch is never compared with its report, or one that cannot be reached is sent a command.
  const bulbs = new FakeBulbs(topics);
  bulbs.switches.set(plugA, 'off');
  assert.deepEqual(nextSends(EVENING, config, bulbs.observed(), NO_BELIEFS, at(0)).filter(send => send.kind === 'switch'),
    [{ kind: 'switch', switch: plugA, power: 'on' }]);
  bulbs.switches.set(plugA, 'on');
  assert.deepEqual(nextSends(EVENING, config, bulbs.observed(), NO_BELIEFS, at(0)).filter(send => send.kind === 'switch'), []);
  bulbs.switches.set(plugA, 'unreachable');
  assert.deepEqual(nextSends(EVENING, config, bulbs.observed(), NO_BELIEFS, at(0)).filter(send => send.kind === 'switch'), []);
});

test('a scheduled fade goes out over its step, a manual change over the manual fade, the candle over the effect start\'s fade', () => {
  // Break: a fade step is sent at once, or a candle lamp's light does not get the effect start's fade.
  const bulbs = new FakeBulbs(topics);
  const fading: LightingState = {
    lamps: { [lampA1]: on(100, WARM, candle), [lampA2]: on(150, kelvin(3000), normal, { kind: 'scheduled fade', over: toSeconds(60) }), [lampB1]: on(90, WARM) },
    switches: {},
  };
  const over = Object.fromEntries(nextSends(fading, config, bulbs.observed(), NO_BELIEFS, at(0)).flatMap(send =>
    send.kind === 'bulb' ? [[send.bulb, send.over]] : []));
  assert.deepEqual(over, { [bulbA1]: EFFECT_START_FADE, [bulbA2]: MANUAL_FADE, [bulbA3]: 60, [bulbB1]: MANUAL_FADE });
});

test('an off by a room\'s power switch goes out with no fade; any other off over the manual fade', () => {
  // Break: the room's switch fades where today's homeassistant.turn_off is at once, or every off loses its fade.
  const { bulbs, beliefs } = steady();
  const target: LightingState = { ...EVENING, lamps: { ...EVENING.lamps, [lampA1]: { power: 'off', transition: { kind: 'switch' } }, [lampA2]: OFF } };
  const { sends } = pass(bulbs, target, beliefs, at(10));
  const over = Object.fromEntries(sends.flatMap(send => send.kind === 'bulb' ? [[send.bulb, send.over]] : []));
  assert.deepEqual(over, { [bulbA1]: 0, [bulbA2]: 0, [bulbA3]: MANUAL_FADE });
});

test('the next wake is a retry only: a settling send asks for none, the minute tick looks again', () => {
  // Review fix 4. Break: the wake asked for covers a send settling (a wake the loop does not use: it would move
  // the house's clock under the harness's checkpoints), or forgets the retry a failed send is owed.
  const bulbs = new FakeBulbs(topics);
  const settling = pass(bulbs, EVENING, NO_BELIEFS, at(0)).beliefs;
  assert.equal(nextRetry(settling, at(0)), undefined);
  assert.deepEqual(nextSends(EVENING, config, bulbs.observed(), settling, at(1)), []);
  const failing = (publish: Publish) => publish.topic === topics[bulbA3];
  const failed = pass(new FakeBulbs(topics), EVENING, NO_BELIEFS, at(0), { failing }).beliefs;
  assert.equal(nextRetry(failed, at(0.5)), at(0) + RETRY_FIRST);
});

test('the fades are 0.2 s for a manual change and 0.4 s into an effect start', () => {
  assert.equal(MANUAL_FADE, 0.2);
  assert.equal(EFFECT_START_FADE, 0.4);
});

// --- M4: retries, parking, the flap limit, power-on, restart -------------------------------------------------------

const toStart = (publish: Publish) => 'effect' in publish.payload && publish.payload.effect === 'channel_change';

test('a lost start is sent again alone', () => {
  // Break: the start's failure fails the whole send (the light goes out again), or it is taken as running.
  const bulbs = new FakeBulbs(topics);
  bulbs.switches.set(plugA, 'on');
  const first = pass(bulbs, EVENING, NO_BELIEFS, at(0), { failing: publish => publish.topic === topics[bulbA1] && toStart(publish) });
  assert.deepEqual(bulbs.shows(bulbA1), { reach: 'reachable', light: lit(100, WARM) });
  assert.deepEqual(pass(bulbs, EVENING, first.beliefs, at(0.5)).sends, [], 'not before its backoff');
  const retry = pass(bulbs, EVENING, first.beliefs, at(1));
  assert.deepEqual(retry.sent, [{ topic: topics[bulbA1], payload: { effect: 'channel_change' } }]);
  assert.deepEqual(bulbs.shows(bulbA1), { reach: 'reachable', light: lit(100, WARM, 'candle') });
  assert.deepEqual(pass(bulbs, EVENING, retry.beliefs, at(60)).sends, []);
});

test('a single bulb power-cycled under a lit lamp gets its light and effect back with the short fade', () => {
  // Review Focus 2. Break: the bulb keeps the light it had when it lost power (its belief says it shows the light,
  // the candle included, which it lost), or comes back over the scheduled fade's step instead of the short fade.
  let { bulbs, beliefs } = steady();
  const step = { kind: 'scheduled fade', over: toSeconds(60) } as const;
  const fading = (level: number): LightingState => ({ ...EVENING, lamps: { ...EVENING.lamps, [lampA1]: on(level, WARM, candle, step),
    [lampA2]: on(level, kelvin(3000), normal, step) } });
  beliefs = pass(bulbs, fading(100), beliefs, at(30)).beliefs;
  bulbs.cut(bulbA1);
  bulbs.cut(bulbA3);
  const dark = bulbs.observed();
  beliefs = pass(bulbs, fading(110), beliefs, at(60)).beliefs;
  bulbs.restore(bulbA1);
  bulbs.restore(bulbA3);
  const back = bulbs.observed();
  const found = unexplained(dark, back, beliefs);
  assert.deepEqual(found, [{ kind: 'bulb back on', bulb: bulbA1 }, { kind: 'bulb back on', bulb: bulbA3 }]);
  const { sends, sent } = pass(bulbs, fading(120), backOn(beliefs, [bulbA1, bulbA3]), at(90));
  const over = Object.fromEntries(sends.flatMap(send => send.kind === 'bulb' ? [[send.bulb, send.over]] : []));
  // bulb-a2, which stayed powered, is 30 s into the step it was sent at 60 s, and is left to run it.
  assert.deepEqual(over, { [bulbA1]: EFFECT_START_FADE, [bulbA3]: MANUAL_FADE });
  assert.deepEqual(kinds(sent, bulbA1), ['light', 'channel_change']);
  assert.deepEqual(bulbs.shows(bulbA1), { reach: 'reachable', light: lit(120, WARM, 'candle') });
  assert.deepEqual(bulbs.shows(bulbA3), { reach: 'reachable', light: lit(120, kelvin(3003)) });
});

test('a bulb we switched on is not back on; one switched on from outside is', () => {
  // Break: our own switch-on reads as a power-on (sent again with the short fade), or an outside one is missed.
  const offA3: LightingState = { ...EVENING, lamps: { ...EVENING.lamps, [lampA2]: OFF } };
  const { bulbs, beliefs } = steady(offA3);
  const before = bulbs.observed();
  const lighting = pass(bulbs, EVENING, beliefs, at(60));
  assert.deepEqual(unexplained(before, bulbs.observed(), lighting.beliefs), []);
  const outside = bulbs.observed();
  bulbs.set(bulbA3, { reach: 'reachable', light: { power: 'off' } });
  const offAgain = bulbs.observed();
  assert.deepEqual(unexplained(outside, offAgain, lighting.beliefs), []);
  const offBelief = pass(bulbs, offA3, lighting.beliefs, at(120)).beliefs;
  bulbs.set(bulbA3, { reach: 'reachable', light: { power: 'on', level: toLevel(254), colour: undefined, effect: 'none' } });
  assert.deepEqual(unexplained(offAgain, bulbs.observed(), offBelief), [{ kind: 'bulb back on', bulb: bulbA3 }]);
});

test('a dead bulb gets five sends, then silence', () => {
  // Break: a failing bulb is sent every pass, never given up on, or given up on before its fifth send.
  const bulbs = new FakeBulbs(topics);
  const failing = (publish: Publish) => publish.topic === topics[bulbA3];
  let beliefs = NO_BELIEFS;
  const sentAt: number[] = [];
  for (const time of [0, 0.5, 1, 2, 3, 5, 7, 10, 15, 20, 31, 60, 600, 3600]) {
    const next = pass(bulbs, EVENING, beliefs, at(time), { failing });
    if (next.sends.some(send => to(send) === bulbA3)) sentAt.push(time);
    beliefs = next.beliefs;
  }
  assert.deepEqual(sentAt, [0, 1, 3, 7, 15]);
});

test('a parked bulb is logged once', () => {
  // Break: the bulb is reported every pass it stays parked, or never.
  const bulbs = new FakeBulbs(topics);
  const failing = (publish: Publish) => publish.topic === topics[bulbA3];
  let beliefs = NO_BELIEFS;
  const parked: BulbId[] = [];
  for (let second = 0; second <= 120; second++) {
    const next = pass(bulbs, EVENING, beliefs, at(second), { failing });
    parked.push(...newlyParked(beliefs, next.beliefs));
    beliefs = next.beliefs;
  }
  assert.deepEqual(parked, [bulbA3]);
});

/** A3 failing until parked, at 15 s. */
function parkedA3(bulbs: FakeBulbs): Beliefs {
  const failing = (publish: Publish) => publish.topic === topics[bulbA3];
  let beliefs = NO_BELIEFS;
  for (const time of [0, 1, 3, 7, 15]) beliefs = pass(bulbs, EVENING, beliefs, at(time), { failing }).beliefs;
  assert.deepEqual(newlyParked(NO_BELIEFS, beliefs), [bulbA3]);
  return beliefs;
}

test('a parked bulb is released when it comes back on', () => {
  // Break: a parked bulb stays parked after its power-on, so a bulb given up on while off at the wall is never lit again.
  const bulbs = new FakeBulbs(topics);
  const parked = parkedA3(bulbs);
  bulbs.cut(bulbA3);
  const dark = bulbs.observed();
  bulbs.restore(bulbA3);
  const found = unexplained(dark, bulbs.observed(), parked);
  assert.deepEqual(found, [{ kind: 'bulb back on', bulb: bulbA3 }]);
  const { sends } = pass(bulbs, EVENING, backOn(parked, [bulbA3]), at(60));
  assert.deepEqual(sends.map(to), [bulbA3]);
  assert.deepEqual(bulbs.shows(bulbA3), { reach: 'reachable', light: lit(150, kelvin(3003)) });
});

test('a parked bulb is released when its light changes', () => {
  // Reconciler spec 3.8. Break: a bulb given up on misses every later block until it is power-cycled.
  const bulbs = new FakeBulbs(topics);
  const parked = parkedA3(bulbs);
  assert.deepEqual(pass(bulbs, EVENING, parked, at(60)).sends.filter(send => to(send) === bulbA3), []);
  const dimmer: LightingState = { ...EVENING, lamps: { ...EVENING.lamps, [lampA2]: on(90, kelvin(3000)) } };
  assert.deepEqual(pass(bulbs, dimmer, parked, at(120)).sends.map(to), [bulbA3]);
  assert.deepEqual(bulbs.shows(bulbA3), { reach: 'reachable', light: lit(90, kelvin(3003)) });
});

test('flapping is capped at six in ten minutes', () => {
  // Break: a bulb something keeps changing is put back forever, or the cap counts put-backs older than the window.
  const putBack = (every: number, times: number): number => {
    let { bulbs, beliefs } = steady();
    let count = 0;
    for (let n = 1; n <= times; n++) {
      bulbs.set(bulbA3, { reach: 'reachable', light: lit(40, kelvin(3003)) });
      const next = pass(bulbs, EVENING, beliefs, at(n * every));
      if (next.sends.some(send => to(send) === bulbA3)) count++;
      beliefs = next.beliefs;
    }
    return count;
  };
  assert.equal(putBack(60, 12), REAPPLY_LIMIT);
  assert.equal(putBack(REAPPLY_WINDOW / (REAPPLY_LIMIT - 1), 12), 12, 'spread out, every put-back goes');
});

/** The evening with `light.lamp_a2` (bulb-a3) at `level` and `warmth` kelvin: one remote step. */
const a2At = (level: number, warmth: number): LightingState => ({ ...EVENING, lamps: { ...EVENING.lamps, [lampA2]: on(level, kelvin(warmth)) } });
const sendsTo = (sends: readonly Send[], bulb: BulbId): Send[] => sends.filter(send => to(send) === bulb);

test('live trial 2026-11-24: a settled bulb whose report has not moved since the send is not put back', () => {
  // The bedroom bulbs reported a remote step up to 3.4 s after its send. The reconciler took the send as settled at
  // 2.2 s, read the step before's report as a bulb refusing its light, sent the same light again, and six such
  // put-backs parked both bulbs while they worked. Break: a report from before the send is read as the bulb's answer.
  let { bulbs, beliefs } = steady(a2At(242, 4405));
  const before = bulbs.shows(bulbA3);
  beliefs = pass(bulbs, a2At(254, 4651), beliefs, at(10)).beliefs;
  bulbs.set(bulbA3, before);
  for (const late of [2.28, 6, 12]) {
    const next = pass(bulbs, a2At(254, 4651), beliefs, at(10 + late));
    assert.deepEqual(sendsTo(next.sends, bulbA3), [], `${late} s after the send, the report is still the one from before it`);
    beliefs = next.beliefs;
  }
  assert.equal(beliefs.bulbs[bulbA3]?.kind, 'sent');
});

test('live trial 2026-11-24: an earlier step\'s report landing just after the send is not put back before the bulbs can answer', () => {
  // The report of the step before can land after the next step's send, so it differs from the report at that send.
  // Break: a send settles before a bulb's slowest report (3.4 s measured), and that late report reads as a refusal.
  let { bulbs, beliefs } = steady(a2At(230, 4166));
  const older = bulbs.shows(bulbA3);
  beliefs = pass(bulbs, a2At(242, 4405), beliefs, at(10)).beliefs;
  const previous = bulbs.shows(bulbA3);
  bulbs.set(bulbA3, older);
  beliefs = pass(bulbs, a2At(254, 4651), beliefs, at(11.2)).beliefs;
  bulbs.set(bulbA3, previous);
  assert.deepEqual(sendsTo(pass(bulbs, a2At(254, 4651), beliefs, at(11.2 + 3.4)).sends, bulbA3), []);
});

test('a bulb that never answers is sent its light again once the report wait is over, and still parks', () => {
  // Break: waiting for a report that never comes leaves a bulb that lost its send unlit for good, or never parks it.
  let { bulbs, beliefs } = steady(a2At(242, 4405));
  const lostToA3 = (publish: Publish) => publish.topic === topics[bulbA3];
  let sent = 0;
  for (let n = 1; n <= 12; n++) {
    const next = pass(bulbs, a2At(254, 4651), beliefs, at(n * 20), { lost: lostToA3 });
    if (sendsTo(next.sends, bulbA3).length > 0) sent++;
    beliefs = next.beliefs;
  }
  assert.equal(sent, 1 + REAPPLY_LIMIT, 'the send, then a put-back at each look past the wait until the limit');
  assert.equal(beliefs.bulbs[bulbA3]?.kind, 'parked');
});

test('a group failure invalidates every member', () => {
  // Break: a failed group publish leaves its members' beliefs as they were, so a member that may run a leftover candle
  // is not stopped, or only one member is sent again.
  const group = { topic: toMqttTopic('zigbee2mqtt/group-a1/set'), members: [bulbA1, bulbA2] };
  const groups: BulbGroups = [group];
  const plain = (level: number): LightingState => ({ ...EVENING, lamps: { ...EVENING.lamps, [lampA1]: on(level, WARM) } });
  const bulbs = new FakeBulbs(topics, groups);
  bulbs.switches.set(plugA, 'on');
  let { beliefs } = pass(bulbs, plain(100), NO_BELIEFS, at(0), { groups });
  const failed = pass(bulbs, plain(120), beliefs, at(60), { groups, failing: publish => publish.topic === group.topic });
  assert.ok(failed.sent.some(publish => publish.topic === group.topic), 'the two went as one group publish');
  beliefs = failed.beliefs;
  const again = pass(bulbs, plain(120), beliefs, at(61), { groups });
  assert.deepEqual(again.sends.flatMap(send => send.kind === 'bulb' ? [[send.bulb, send.stopFirst]] : []), [[bulbA1, true], [bulbA2, false]]);
  assert.deepEqual(bulbs.shows(bulbA2), { reach: 'reachable', light: lit(120, WARM) });
});

test('a restart re-sends nothing a bulb already shows', () => {
  // Review Focus 1. Break: with no beliefs every bulb is sent its light again (a flash mid-fade), or the candle, which
  // is not reported, is never started, or started every pass.
  const bulbs = new FakeBulbs(topics);
  bulbs.switches.set(plugA, 'on');
  bulbs.set(bulbA1, { reach: 'reachable', light: lit(100, WARM, 'candle') });
  bulbs.set(bulbA2, { reach: 'reachable', light: lit(100, WARM) });
  bulbs.set(bulbA3, { reach: 'reachable', light: lit(150, kelvin(3003)) });
  bulbs.set(bulbB1, { reach: 'reachable', light: { power: 'off' } });
  const restart = pass(bulbs, EVENING, NO_BELIEFS, at(0));
  assert.deepEqual(restart.sent, [{ topic: topics[bulbA1], payload: { effect: 'channel_change' } }]);
  assert.deepEqual(pass(bulbs, EVENING, restart.beliefs, at(60)).sends, []);
  assert.deepEqual(bulbs.shows(bulbA1), { reach: 'reachable', light: lit(100, WARM, 'candle') });
  // The one exception: a candle-firmware bulb under a normal lit target is sent the stop and its light though it reports
  // that light, since a candle left running from before cannot be told from its report.
  const plain: LightingState = { ...EVENING, lamps: { ...EVENING.lamps, [lampA1]: on(100, WARM) } };
  bulbs.set(bulbA1, { reach: 'reachable', light: lit(100, WARM) });
  assert.deepEqual(kinds(pass(bulbs, plain, NO_BELIEFS, at(120)).sent, bulbA1), ['stop_effect', 'light']);
});

// --- Review fixes 1 and 2: a switch read against the last look and our send -------------------------------------
// A press between our send and the next look is caught by the switch's change being a turn of its own (host.test.ts,
// "a plug sent on, seen on, then seen off"), not by Home Assistant's `last_changed`, which runs on its own clock.

/** The plug at `power`. */
function plugShows(bulbs: FakeBulbs, power: 'on' | 'off'): Observed {
  bulbs.switches.set(plugA, power);
  return bulbs.observed();
}

test('a send that landed is ours, and a later press is a press', () => {
  // Break: our own landing is taken for a press, or the record of it outlives the landing and hides the next press.
  const bulbs = new FakeBulbs(topics);
  const before = plugShows(bulbs, 'off');
  const { beliefs } = pass(bulbs, EVENING, NO_BELIEFS, at(0));
  const landed = plugShows(bulbs, 'on');
  assert.deepEqual(unexplained(before, landed, beliefs), []);
  const kept = switchesSeen(beliefs, landed, EVENING.switches);
  assert.deepEqual(kept.switches, {}, 'landed: the record is dropped');
  const pressed = plugShows(bulbs, 'off');
  assert.deepEqual(unexplained(landed, pressed, kept), [{ kind: 'switch pressed', switch: plugA, power: 'off' }]);
});

test('a send that never landed is dropped when the target moves off it, and a later press to that power is a press', () => {
  // Review fix 2. Break: the record of the lost on stays, so a person's press to on is read as ours and sent back off.
  const bulbs = new FakeBulbs(topics);
  const before = plugShows(bulbs, 'off');
  const { beliefs } = pass(bulbs, EVENING, NO_BELIEFS, at(0), { lost: () => true });
  assert.deepEqual(beliefs.switches[plugA]?.power, 'on');
  const offTarget: LightingState = { ...EVENING, switches: { [plugA]: 'off' } };
  const dropped = switchesSeen(beliefs, before, offTarget.switches);
  assert.deepEqual(dropped.switches, {});
  const pressed = plugShows(bulbs, 'on');
  assert.deepEqual(unexplained(before, pressed, dropped), [{ kind: 'switch pressed', switch: plugA, power: 'on' }]);
  const held: LightingState = { ...EVENING, switches: { [plugA]: 'on' } };
  assert.deepEqual(nextSends(held, config, pressed, dropped, at(600)).filter(send => send.kind === 'switch'), [],
    'held on by the press: not sent back');
});

test('a plug that drops out and comes back while our send is open is a return, not a press, and gets its target', () => {
  // Amendment 8.1. Break: a plug back from unavailable is read as changed since the last look and held as a press,
  // so the reconciler never sends it its target.
  const bulbs = new FakeBulbs(topics);
  plugShows(bulbs, 'off');
  const { beliefs } = pass(bulbs, EVENING, NO_BELIEFS, at(0), { lost: () => true });
  bulbs.switches.set(plugA, 'unreachable');
  const away = bulbs.observed();
  const back = plugShows(bulbs, 'off');
  assert.deepEqual(unexplained(away, back, beliefs), [], 'a return');
  assert.deepEqual(nextSends(EVENING, config, back, beliefs, at(30)).filter(send => send.kind === 'switch'),
    [{ kind: 'switch', switch: plugA, power: 'on' }], 'it is sent its target');
  assert.deepEqual(unexplained(back, plugShows(bulbs, 'on'), NO_BELIEFS), [{ kind: 'switch pressed', switch: plugA, power: 'on' }],
    'control: reachable before and after, with no send of ours, a change is a press');
});

test('a switch is read against the last look and our send', () => {
  // Break: a switch not yet showing our open send is taken for a press, or our landing is, or a landing leaves the
  // send open.
  const bulbs = new FakeBulbs(topics);
  const before = plugShows(bulbs, 'off');
  const { beliefs } = pass(bulbs, EVENING, NO_BELIEFS, at(0));
  assert.deepEqual(unexplained(before, plugShows(bulbs, 'off'), beliefs), [], 'off == off: not seen as a press');
  const landed = plugShows(bulbs, 'on');
  assert.deepEqual(unexplained(before, landed, beliefs), [], 'ours');
  assert.deepEqual(switchesSeen(beliefs, landed, EVENING.switches).switches, {}, 'seen: dropped');
  assert.deepEqual(switchesSeen(beliefs, before, EVENING.switches).switches, beliefs.switches, 'not seen: kept');
});

test('a switch that changed with no send of ours is a press; one we switched is not', () => {
  // Break: a plug's own button is taken for a difference to undo, or our own switching for a press.
  const bulbs = new FakeBulbs(topics);
  bulbs.switches.set(plugA, 'off');
  const before: Observed = bulbs.observed();
  const { beliefs } = pass(bulbs, EVENING, NO_BELIEFS, at(0));
  bulbs.switches.set(plugA, 'on');
  assert.deepEqual(unexplained(before, bulbs.observed(), beliefs), [], 'we switched it on');
  const shown = bulbs.observed();
  // The look that shows our send ends it, as the loop's switchesSeen does: no send of ours is open after it.
  const seen = switchesSeen(beliefs, shown, EVENING.switches);
  bulbs.switches.set(plugA, 'off');
  assert.deepEqual(unexplained(shown, bulbs.observed(), seen), [{ kind: 'switch pressed', switch: plugA, power: 'off' }]);
});

test('a switch send stays open until the switch shows it: sent again on the backoff, parked after the last attempt', () => {
  // Closeout r1 A1/B1. Break: a send Home Assistant took is taken as landed, so a plug that missed it is never sent
  // again; or it is sent at every pass with no backoff; or a plug that never switches is sent forever.
  const bulbs = new FakeBulbs(topics);
  plugShows(bulbs, 'off');
  let beliefs = NO_BELIEFS;
  const sentAt: number[] = [];
  for (const time of [0, 0.5, 1, 2, 3, 6, 7, 15, 60, 600]) {
    beliefs = switchesSeen(beliefs, bulbs.observed(), EVENING.switches);
    const next = pass(bulbs, EVENING, beliefs, at(time));
    if (next.sends.some(send => send.kind === 'switch')) sentAt.push(time);
    beliefs = next.beliefs;
  }
  assert.deepEqual(sentAt, [0, 1, 3, 7, 15], 'the bulbs\' backoff, five sends in all');
  assert.equal(beliefs.switches[plugA]?.kind, 'parked');
  assert.deepEqual(newlyParkedSwitches(NO_BELIEFS, beliefs), [plugA]);
  assert.deepEqual(unparked(beliefs).switches, {}, 'Home Assistant back: sent again');
  const off: LightingState = { ...EVENING, switches: { [plugA]: 'off' } };
  assert.deepEqual(switchesSeen(beliefs, bulbs.observed(), off.switches).switches, {}, 'its target moved: sent anew when it moves back');
  plugShows(bulbs, 'on');
  assert.deepEqual(switchesSeen(beliefs, bulbs.observed(), EVENING.switches).switches, {}, 'it shows the target at last: over');
});

test('a look that shows a switch differing from our open send is no press: the switch has not switched yet', () => {
  // Closeout r1 A1/B1, the read. Break: a switch not yet showing our send, against a last look that showed otherwise,
  // is taken for its own button and held there.
  const bulbs = new FakeBulbs(topics);
  const before = plugShows(bulbs, 'on');
  const open: Beliefs = { ...NO_BELIEFS, switches: { [plugA]: { kind: 'open', power: 'on', sentAt: at(0), attempts: 1, retryAt: at(1) } } };
  assert.deepEqual(unexplained(before, plugShows(bulbs, 'off'), open), []);
  assert.deepEqual(unexplained(before, plugShows(bulbs, 'off'), NO_BELIEFS), [{ kind: 'switch pressed', switch: plugA, power: 'off' }],
    'control: with no send of ours it is a press');
});

/* Close-out round 1 reproducers: `todo` with the finding's id while the defect stands; the fixer drops the mark. */

test('closeout r1 A2: a level set behind our back under a running candle is put back, the candle with it', { todo: 'owner decision: candle unobservable' }, () => {
  // Break: a bulb believed to run the candle is checked for its power only, so a level the firmware took from
  // someone else (which ends the candle) is never seen, and ten passes send nothing.
  let { bulbs, beliefs } = steady();
  bulbs.set(bulbA1, { reach: 'reachable', light: lit(60, WARM, 'none') });
  const sent: Send[] = [];
  for (let n = 1; n <= 10; n++) {
    const next = pass(bulbs, EVENING, beliefs, at(n * 60));
    sent.push(...next.sends);
    beliefs = next.beliefs;
  }
  assert.deepEqual(bulbs.shows(bulbA1), { reach: 'reachable', light: lit(100, WARM, 'candle') },
    `sends to bulb-a1 over ten passes: ${sent.filter(send => to(send) === bulbA1).length}`);
});

test('closeout r1 A2: a wall power cycle no look saw as out of reach gets the candle back', { todo: 'owner decision: candle unobservable' }, () => {
  // Break: the bulb comes back from the cycle showing the candle's light without the candle; its report is on, as
  // the belief expects, so ten passes send nothing.
  let { bulbs, beliefs } = steady();
  bulbs.cut(bulbA1);
  bulbs.restore(bulbA1);
  const sent: Send[] = [];
  for (let n = 1; n <= 10; n++) {
    const next = pass(bulbs, EVENING, beliefs, at(n * 60));
    sent.push(...next.sends);
    beliefs = next.beliefs;
  }
  assert.deepEqual(bulbs.shows(bulbA1), { reach: 'reachable', light: lit(100, WARM, 'candle') },
    `sends to bulb-a1 over ten passes: ${sent.filter(send => to(send) === bulbA1).length}`);
});

/* Close-out round 2 reproducers: `todo` with the finding's id while the defect stands; the fixer drops the mark. */

test('closeout r2 A3: a bulb parked by put-backs whose wall power returns before Home Assistant saw it unavailable gets its light back on its announce', () => {
  // Break: the power-on light comes in as an on-to-on report, which `unexplained` does not read as back on, and a
  // parked bulb whose target equals `lastSent` is sent nothing, so it keeps the power-on light. The bulb's own
  // Zigbee announce is the loop's `bulb announced` input, which takes it as back on (src/adapter/loop.ts).
  let { bulbs, beliefs } = steady();
  for (let n = 1; n <= REAPPLY_LIMIT; n++) {
    bulbs.set(bulbA3, { reach: 'reachable', light: lit(40, kelvin(3003)) });
    beliefs = pass(bulbs, EVENING, beliefs, at(n * 60)).beliefs;
  }
  assert.equal(beliefs.bulbs[bulbA3]?.kind, 'parked', 'control: six put-backs park it');
  const before = bulbs.observed();
  bulbs.set(bulbA3, { reach: 'reachable', light: lit(254, undefined) });
  // A flapping bulb stays parked on its reports: an on-to-on report alone is no power-up, and nothing is sent.
  assert.deepEqual(unexplained(before, bulbs.observed(), beliefs), [], 'control: the on-to-on report is not back on');
  const reported = pass(bulbs, EVENING, beliefs, at(REAPPLY_LIMIT * 60 + 30));
  assert.deepEqual(reported.sends.map(to).filter(bulb => bulb === bulbA3), [], 'control: the report alone sends nothing');
  assert.equal(reported.beliefs.bulbs[bulbA3]?.kind, 'parked', 'control: the report alone leaves it parked');
  const { sends } = pass(bulbs, EVENING, backOn(reported.beliefs, [bulbA3]), at(REAPPLY_LIMIT * 60 + 60));
  assert.deepEqual(sends.filter(send => to(send) === bulbA3).map(send => send.kind === 'bulb' ? send.over : undefined), [MANUAL_FADE]);
  assert.deepEqual(bulbs.shows(bulbA3), { reach: 'reachable', light: lit(150, kelvin(3003)) });
});

test("closeout r3 B8: a plug that changed just before our send, stamped by Home Assistant's clock 3 s ahead, is no press", () => {
  // Break: switchPressed compares Home Assistant's `last_changed` with our clock's `sentAt`. The plug went off at our
  // clock's -1 s; Home Assistant, 3 s ahead, stamps it +2 s. Our turn at 0 sees it off and sends on; the next look
  // shows it the same, not yet switched, and the stamp reads as a change after our send. The stamp is no longer read:
  // a switch's change is a turn of its own, read against the look before it.
  const bulbs = new FakeBulbs(topics);
  const before = plugShows(bulbs, 'off');
  const { beliefs, sends } = pass(bulbs, EVENING, NO_BELIEFS, at(0));
  assert.deepEqual(sends.filter(send => send.kind === 'switch'), [{ kind: 'switch', switch: plugA, power: 'on' }], 'control: our on is sent');
  const unswitched = plugShows(bulbs, 'off');
  assert.deepEqual(unswitched.switches[plugA], before.switches[plugA], 'control: the next look shows the plug as the last one did');
  assert.deepEqual(unexplained(before, unswitched, beliefs), []);
});

/*
 * Pacing (2026-11-24): a bulb is sent nothing within MIN_GAP of its last send. A remote's burst of presses otherwise
 * puts a group broadcast on the network per press, past the coordinator's broadcast budget, and Zigbee2MQTT drops the
 * ones it refuses. A held send is made once the gap is over, with the target as it is then.
 */

const brighter = (level: number): LightingState => ({ ...EVENING, lamps: { ...EVENING.lamps, [lampA2]: on(level, kelvin(3000)) } });

test('a change within the gap is held, and sent once with the newest target when the gap is over', () => {
  // Break: the held change is sent at once, or dropped, or sent with the target it had when it was held.
  let { bulbs, beliefs } = steady();
  beliefs = pass(bulbs, brighter(160), beliefs, at(60)).beliefs;
  const held = nextPlan(brighter(170), config, bulbs.observed(), beliefs, at(60.3));
  assert.deepEqual(held.sends.filter(send => to(send) === bulbA3), []);
  assert.equal(held.heldUntil, at(60 + MIN_GAP));
  const later = nextPlan(brighter(180), config, bulbs.observed(), beliefs, at(60.6));
  assert.deepEqual(later.sends.filter(send => to(send) === bulbA3), []);
  assert.equal(later.heldUntil, at(60 + MIN_GAP));
  const { sends } = pass(bulbs, brighter(180), beliefs, at(60 + MIN_GAP));
  assert.deepEqual(sends.map(to), [bulbA3]);
  assert.deepEqual(bulbs.shows(bulbA3), { reach: 'reachable', light: lit(180, kelvin(3003)) });
});

test('presses at 0, 0.3 and 0.6 s make one send at once and one when the gap is over', () => {
  // Break: each press is its own send (three broadcasts), or the last press is lost.
  let { bulbs, beliefs } = steady();
  const before = bulbs.received.length;
  for (const [offset, level] of [[0, 160], [0.3, 170], [0.6, 180]] as const) beliefs = pass(bulbs, brighter(level), beliefs, at(60 + offset)).beliefs;
  beliefs = pass(bulbs, brighter(180), beliefs, at(60 + MIN_GAP)).beliefs;
  assert.equal(bulbs.received.slice(before).filter(({ bulbs: reached }) => reached.includes(bulbA3)).length, 2);
  assert.deepEqual(bulbs.shows(bulbA3), { reach: 'reachable', light: lit(180, kelvin(3003)) });
  assert.deepEqual(pass(bulbs, brighter(180), beliefs, at(61.5)).sends, [], 'nothing more once it shows the newest');
});

test('a held change under a candle is sent as its light, then the start, never the start alone', () => {
  // Break: the held send is made from the belief of the light alone, and the start goes out without the new level.
  let { bulbs, beliefs } = steady();
  const candleAt = (level: number): LightingState => ({ ...EVENING, lamps: { ...EVENING.lamps, [lampA1]: on(level, WARM, candle) } });
  beliefs = pass(bulbs, candleAt(120), beliefs, at(60)).beliefs;
  assert.deepEqual(pass(bulbs, candleAt(140), beliefs, at(60.4)).sends.filter(send => to(send) === bulbA1), []);
  const { sent } = pass(bulbs, candleAt(140), beliefs, at(60 + MIN_GAP));
  assert.deepEqual(kinds(sent, bulbA1), ['light', 'channel_change']);
  assert.deepEqual(bulbs.shows(bulbA1), { reach: 'reachable', light: lit(140, WARM, 'candle') });
});

test('a first send, and one after the gap, is not held', () => {
  // Break: every send waits the gap, so a single press lags by it.
  let { bulbs, beliefs } = steady();
  const first = nextPlan(brighter(160), config, bulbs.observed(), beliefs, at(60));
  assert.deepEqual(first.sends.map(to), [bulbA3]);
  assert.equal(first.heldUntil, undefined);
  beliefs = pass(bulbs, brighter(160), beliefs, at(60)).beliefs;
  const after = nextPlan(brighter(170), config, bulbs.observed(), beliefs, at(60 + MIN_GAP));
  assert.deepEqual(after.sends.map(to), [bulbA3]);
  assert.equal(after.heldUntil, undefined);
});

const STEP = { kind: 'scheduled fade', over: toSeconds(60) } as const;
const fadingTo = (level: number): LightingState => ({ ...EVENING, lamps: { ...EVENING.lamps, [lampA2]: on(level, kelvin(3000), normal, STEP) } });

test('live 2026-12-02: a running fade step is not sent again as the fade moves on; the next minute\'s tick sends the next step', () => {
  // Break: every look inside a step (a bulb's own report, a retry, a held send's wake) sends the fade's newest value
  // again, about one group broadcast a second per fading lamp, until the coordinator refuses broadcasts (BUSY) and
  // a remote's press waits behind them.
  let { bulbs, beliefs } = steady();
  beliefs = pass(bulbs, fadingTo(149), beliefs, at(60)).beliefs;
  for (const [offset, level] of [[1, 149], [2, 148], [10, 147], [30, 145], [50, 142]] as const) {
    assert.deepEqual(pass(bulbs, fadingTo(level), beliefs, at(60 + offset)).sends.filter(send => to(send) === bulbA3), [],
      `nothing at ${offset} s into the step`);
  }
  const { sends } = pass(bulbs, fadingTo(140), beliefs, at(119.9));
  assert.deepEqual(sends.map(to), [bulbA3], 'the next tick, a little early, sends the next step');
});

test('a change that is not a fade step goes out at once inside a running step', () => {
  // Break: a remote press or a manual change waits for the fade step to end.
  let { bulbs, beliefs } = steady();
  beliefs = pass(bulbs, fadingTo(149), beliefs, at(60)).beliefs;
  const { sends } = pass(bulbs, brighter(60), beliefs, at(62));
  assert.deepEqual(sends.map(to), [bulbA3]);
  assert.deepEqual(bulbs.shows(bulbA3), { reach: 'reachable', light: lit(60, kelvin(3003)) });
});

test('a fade step under a manual send, and a candle start under a fade step, are not held', () => {
  // Break: the hold reads the target's step alone, so a fade starting under a manual light, or the candle's
  // start or stop inside a step, waits for a step that never ran.
  let { bulbs, beliefs } = steady();
  beliefs = pass(bulbs, brighter(160), beliefs, at(60)).beliefs;
  assert.deepEqual(pass(bulbs, fadingTo(150), beliefs, at(62)).sends.map(to), [bulbA3]);
  const candleStep = (effect: OnLight['effect']): LightingState => ({ ...EVENING, lamps: { ...EVENING.lamps, [lampA1]: on(100, WARM, effect, STEP) } });
  ({ bulbs, beliefs } = steady());
  beliefs = pass(bulbs, candleStep(normal), beliefs, at(60)).beliefs;
  assert.deepEqual(pass(bulbs, candleStep(candle), beliefs, at(62)).sends.filter(send => to(send) === bulbA1).length, 1);
});

test('a held change leaves the beliefs as they were', () => {
  // Break: a held send is believed sent (it never went out), so its newest target is taken as shown and never sent.
  let { bulbs, beliefs } = steady();
  beliefs = pass(bulbs, brighter(160), beliefs, at(60)).beliefs;
  const held = pass(bulbs, brighter(170), beliefs, at(60.3));
  assert.deepEqual(held.sent, []);
  assert.deepEqual(held.beliefs, beliefs);
});
