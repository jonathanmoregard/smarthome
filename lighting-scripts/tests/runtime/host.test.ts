import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Host } from '../../src/host.ts';
import type { HostIo, Journal } from '../../src/host.ts';
import { parseCatalog } from '../../src/adapter/codecs/catalog.ts';
import type { HouseMirror } from '../../src/adapter/codecs/house.ts';
import type { HaInput } from '../../src/adapter/codecs/inputs.ts';
import { loadJournal } from '../../src/adapter/codecs/journal.ts';
import { toInstant, toMqttTopic, toRoomId, toSwitchId } from '../../src/adapter/codecs/ids.ts';
import { parseLiveRooms } from '../../src/adapter/live-rooms.ts';
import { startHeartbeat } from '../../src/main.ts';
import type { Publish } from '../../src/adapter/encode.ts';
import { Unreachable } from '../../src/adapter/ha-client.ts';
import type { EntityState, HaClient, JsonObject, ServiceCall } from '../../src/adapter/ha-client.ts';
import type { BulbId } from '../../src/domain/types/ids.ts';
import type { Instant } from '../../src/domain/types/time.ts';
import type { FakeBulbs } from './fake-bulbs.ts';
import { CATALOG, syntheticStates, world, writeBack } from './fixtures/house-view.ts';
import { bridged } from './support/inputs.ts';
import { parked } from './support/resends.ts';
import { servicesTook } from './support/fake-ha-services.ts';

const loadBeliefs = (text: string | undefined) => loadJournal(text).beliefs;

/**
 * The host on the synthetic house, with a fake Home Assistant whose bulbs the publishes move, an in-memory journal,
 * a clock the test sets and timers the test fires. Monday 2026-09-21, UTC.
 */

const catalog = parseCatalog(CATALOG);
const at = (time: string): Instant => toInstant(Date.parse(`2026-09-21T${time}Z`) / 1000);
const bulbA1 = 'bulb-a1' as BulbId;

/** Home Assistant as the host sees it: each call recorded, its helper writes applied, its publishes reaching the bulbs. */
class FakeHa implements HaClient {
  readonly calls: ServiceCall[] = [];
  readonly bulbs: FakeBulbs = world();
  states: Record<string, EntityState> = syntheticStates();
  /** Calls that fail, and the moment each call is made, to hold it there. */
  failing: (call: ServiceCall) => boolean = () => false;
  /** Out of reach: every call rejects as the client does when the connection is down. */
  unreachable = false;
  during: (call: ServiceCall) => Promise<void> = async () => {};

  constructor() {
    writeBack(this.bulbs, this.states);
  }

  /** Each call is answered with the context id `context-<n>`, n counting the calls from 1. */
  async call(call: ServiceCall): Promise<string | undefined> {
    this.calls.push(call);
    const context = `context-${this.calls.length}`;
    await this.during(call);
    if (this.unreachable) throw new Unreachable('Home Assistant is disconnected');
    if (this.failing(call)) throw new Error('Home Assistant did not take it');
    this.states = servicesTook(this.states, call, toInstant(Date.now() / 1000));
    if (call.service === 'mqtt.publish' && typeof call.data.topic === 'string' && typeof call.data.payload === 'string'
      && call.data.topic.startsWith('zigbee2mqtt/')) {
      this.bulbs.apply([{ topic: toMqttTopic(call.data.topic), payload: JSON.parse(call.data.payload) as Publish['payload'] }]);
      writeBack(this.bulbs, this.states);
    }
    return context;
  }

  /** A probe is answered, unless Home Assistant is out of reach. */
  async probe(): Promise<void> {
    if (this.unreachable) throw new Unreachable('Home Assistant is disconnected');
  }

  mirror(): HouseMirror {
    return { state: structuredClone(this.states), areas: { 'light.lamp_a1': 'room-a', 'light.lamp_a2': 'room-a', 'light.lamp_b1': 'room-b',
      'switch.plug_a': 'room-a', 'remote-a': 'room-a' }, labels: { on_off: ['switch.plug_a'], private_room: ['room-b'] },
    devices: { 'device-plug-a': ['switch.plug_a'] }, timezone: 'UTC' };
  }

  publishesTo(bulb: BulbId): ServiceCall[] {
    return this.calls.filter(call => call.service === 'mqtt.publish' && call.data.topic === `zigbee2mqtt/${bulb}`);
  }
}

/** A journal in memory, with every text it was saved, in order. */
class MemoryJournal implements Journal {
  readonly saved: string[] = [];
  private text: string | undefined = undefined;
  async load(): Promise<string | undefined> { return this.text; }
  async save(text: string): Promise<void> { this.text = text; this.saved.push(text); }
}

/** Timers the test fires: each set timer, and whether it was cancelled. */
class FakeTimers {
  readonly set: { delayMs: number; wake: () => void; cancelled: boolean; fired: boolean }[] = [];
  start(delayMs: number, wake: () => void): () => void {
    const timer = { delayMs, wake: () => { timer.fired = true; wake(); }, cancelled: false, fired: false };
    this.set.push(timer);
    return () => { timer.cancelled = true; };
  }
  /** The timers still to fire: neither cancelled nor spent. */
  live() { return this.set.filter(timer => !timer.cancelled && !timer.fired); }
}

/** Zigbee2MQTT's state message of a bulb on the OTA file `version`, as Home Assistant's `mqtt/subscribe` forwards it. */
const reportedOn = (version: number): string => JSON.stringify({ state: 'ON', update: { installed_version: version, state: 'idle' } });
/** Our candle build, and an Innr stock build. */
const CANDLE_BUILD = 0x1940CA4F, STOCK_BUILD = 423900805;

/** The host over `ha`; unless `heard` is false, `bulb-a1` has reported our candle build before the start, as it does live. */
function open(ha: FakeHa, journal: MemoryJournal, now: { time: Instant }, timers = new FakeTimers(), { heard = true } = {}) {
  const logged: string[] = [];
  const io: HostIo = { ha, journal, clock: () => now.time,
    log: { info: m => logged.push(m), warn: m => logged.push(`warn: ${m}`), error: m => logged.push(m) },
    timer: (delayMs, wake) => timers.start(delayMs, wake), rooms: { kind: 'house' } };
  const host = Host.open(io, ha.mirror(), catalog).then(opened => {
    if (heard) opened.bulbReported(bulbA1, reportedOn(CANDLE_BUILD));
    return opened;
  });
  return { host, logged, timers };
}

/** The effects sent to `bulb`, in order (`channel_change` starts the candle, `stop_effect` ends it). */
function effectsTo(ha: FakeHa, bulb: BulbId): string[] {
  return ha.publishesTo(bulb).flatMap(call => {
    const payload = JSON.parse(String(call.data.payload)) as JsonObject;
    return typeof payload.effect === 'string' ? [payload.effect] : [];
  });
}

test('inputs run one at a time', async () => {
  // Break: a second input's turn starts while the first is still sending, so both read the house before either wrote.
  const ha = new FakeHa(), now = { time: at('12:00:00') };
  let inside = 0, overlapped = false;
  ha.during = async () => { inside++; if (inside > 1) overlapped = true; await new Promise(resolve => setImmediate(resolve)); inside--; };
  const { host, timers } = open(ha, new MemoryJournal(), now);
  const opened = await host;
  opened.accept({ kind: 'started' });
  opened.accept(bridged('ls_remote_command', { command: 'toggle', area: 'room-a', source: 'remote-a' }));
  opened.accept({ kind: 'tick' });
  await opened.idle();
  // The toggle came within the least gap of the start's sends (MIN_GAP): it is held, and made on the wake at its end.
  now.time = at('12:00:01');
  for (const timer of timers.live()) timer.wake();
  await opened.idle();
  assert.equal(overlapped, false);
  assert.ok(ha.calls.length > 0);
  assert.equal(ha.states['bulb-a3']?.state, 'off');
  await opened.close();
});

test("a send's failure reaches afterSend", async () => {
  // Break: the host takes every call as made, so a bulb whose publish failed is believed to show its light.
  const ha = new FakeHa(), now = { time: at('12:00:00') }, journal = new MemoryJournal();
  ha.failing = call => call.data.topic === 'zigbee2mqtt/bulb-a3';
  const host = await open(ha, journal, now).host;
  host.accept({ kind: 'started' });
  await host.idle();
  const beliefs = loadBeliefs(journal.saved.at(-1));
  assert.equal(beliefs.bulbs['bulb-a3' as BulbId]?.kind, 'retrying');
  assert.equal(beliefs.bulbs['bulb-a2' as BulbId]?.kind, 'sent');
  await host.close();
});

test('the journal is saved after each bulb send', async () => {
  // Break: the journal is saved once at the end of the turn, so a crash part-way through loses what was sent.
  const ha = new FakeHa(), now = { time: at('12:00:00') }, journal = new MemoryJournal();
  const host = await open(ha, journal, now).host;
  host.accept({ kind: 'started' });
  await host.idle();
  const publishes = ha.calls.filter(call => call.service === 'mqtt.publish' && String(call.data.topic).startsWith('zigbee2mqtt/'));
  assert.ok(publishes.length > 1);
  assert.equal(journal.saved.length, publishes.length);
  const believed = journal.saved.map(text => Object.keys(loadBeliefs(text).bulbs).length);
  assert.deepEqual(believed, [...believed].sort((a, b) => a - b));
  assert.equal(believed.at(-1), 4);
  await host.close();
});

test("one timer is set for the turn's wake time and replaced by the next turn", async () => {
  // Break: each turn adds a timer, so the house is woken once per earlier turn; or a fired timer wakes nothing.
  const ha = new FakeHa(), now = { time: at('12:00:00') };
  const { host: opening, timers } = open(ha, new MemoryJournal(), now);
  const host = await opening;
  host.accept({ kind: 'started' });
  await host.idle();
  assert.equal(timers.live().length, 1);
  const first = timers.live()[0]!;
  now.time = at('12:01:00');
  host.accept({ kind: 'tick' });
  await host.idle();
  assert.equal(timers.live().length, 1);
  assert.equal(first.cancelled, true);
  const before = ha.calls.length;
  now.time = at('17:00:00');
  timers.live()[0]!.wake();
  await host.idle();
  assert.ok(ha.calls.length > before, 'the wake ran a turn');
  await host.close();
});

test('a restart loads the journal and sends nothing the bulbs already show', async () => {
  // Break: the journal is not read, so the candle-firmware bulb, whose report cannot show a candle, is sent its stop
  // and its light again at every restart.
  const ha = new FakeHa(), now = { time: at('12:00:00') }, journal = new MemoryJournal();
  const first = await open(ha, journal, now).host;
  first.accept({ kind: 'started' });
  await first.idle();
  await first.close();
  assert.ok(ha.publishesTo(bulbA1).length > 0);

  ha.calls.length = 0;
  now.time = at('12:00:30');
  // Not heard again since the restart: the journal keeps the firmware heard before it.
  const restarted = await open(ha, journal, now, undefined, { heard: false }).host;
  restarted.accept({ kind: 'started' });
  await restarted.idle();
  assert.deepEqual(['bulb-a1', 'bulb-a2', 'bulb-a3', 'bulb-b1'].flatMap(bulb => ha.publishesTo(bulb as BulbId)), []);
  await restarted.close();

  const forgetful = await open(ha, new MemoryJournal(), now).host;
  forgetful.accept({ kind: 'started' });
  await forgetful.idle();
  assert.ok(ha.publishesTo(bulbA1).length > 0, 'with no journal the candle-firmware bulb is sent again');
  await forgetful.close();
});

test('a turn that throws still leaves a wake set', async () => {
  // Review 5. Break: the timer is armed after the turn's sends only, so a turn that throws (here a state Home
  // Assistant sent with no attributes) leaves the fired timer spent, and retries and fade steps wait for the next tick.
  const ha = new FakeHa(), now = { time: at('12:00:00') };
  const { host: opening, timers, logged } = open(ha, new MemoryJournal(), now);
  const host = await opening;
  host.accept({ kind: 'started' });
  await host.idle();
  host.stateChanged('bulb-a1', { state: 'on', attributes: null as never });
  now.time = at('12:00:30');
  timers.live()[0]!.wake();
  await host.idle();
  assert.ok(logged.some(line => /lighting: /.test(line)), 'the failed turn is logged');
  assert.equal(timers.live().length, 1, 'a wake is set again');
  await host.close();
});

/* A plug's state change is a live input (owner Q6): a changed power runs a turn at once, read against the last look. */

const PLUG_A = 'switch.plug_a';
/** The plug's power as Home Assistant reports it, with an attribute that may move on its own. */
const plugState = (power: 'on' | 'off', linkQuality = 100): EntityState =>
  ({ entity_id: PLUG_A, state: power, attributes: { linkquality: linkQuality } });
/** The power of each hold on the plug the turns wrote to the overrides sensor, in order. */
const plugHolds = (ha: FakeHa) => ha.calls.flatMap(call => {
  const attributes = call.service === 'variable.update_sensor' ? call.data.attributes as JsonObject | undefined : undefined;
  const hold = (attributes?.switch_overlays as JsonObject | undefined)?.[PLUG_A];
  return hold !== null && typeof hold === 'object' && !Array.isArray(hold) ? [hold.power] : [];
});
const plugSwitched = (ha: FakeHa) => ha.calls.filter(call => /^homeassistant\.turn_/.test(call.service) && call.target?.entity_id === PLUG_A);

test("a house read does not undo a newer state: a plug back off is not read as on again", async () => {
  // Review 4. Break: the read, started before the plug went back off, is put back whole over the newer event, so the
  // next turn sees the plug on against the off its last look saw, takes it for its own button, and holds it on.
  const ha = new FakeHa(), now = { time: at('12:00:00') };
  const host = await open(ha, new MemoryJournal(), now).host;
  host.accept({ kind: 'started' });
  await host.idle();
  const plug = (state: string, time: string): EntityState =>
    ({ entity_id: PLUG_A, state, attributes: {}, last_changed: `2026-09-21T${time}Z`, last_updated: `2026-09-21T${time}Z` });
  const stale = ha.mirror();
  stale.state[PLUG_A] = plug('on', '12:00:05');
  // Each change is the plug's own button, a turn of its own (owner Q6): held on, then off.
  host.stateChanged(PLUG_A, plug('on', '12:00:05'));
  host.stateChanged(PLUG_A, plug('off', '12:00:20'));
  await host.idle();
  const pressed = plugHolds(ha).length;
  host.houseRead(stale, at('12:00:10'));
  now.time = at('12:01:00');
  host.accept({ kind: 'tick' });
  await host.idle();
  assert.equal(host.house().state[PLUG_A]?.state, 'off');
  assert.deepEqual(plugHolds(ha).slice(pressed).filter(power => power === 'on'), [], 'the read brings back no hold on');
  assert.equal(plugHolds(ha).at(-1), 'off', 'the last press, off, is the hold');
  await host.close();
});

/** A host started at `time`, Home Assistant's plug at `power`. */
async function plugHost(time: string, power: 'on' | 'off') {
  const ha = new FakeHa(), now = { time: at(time) }, journal = new MemoryJournal();
  ha.states[PLUG_A] = plugState(power);
  const { host: opening, timers } = open(ha, journal, now);
  const host = await opening;
  host.accept({ kind: 'started' });
  await host.idle();
  /** Home Assistant reports the plug at `power`: its state and the event. */
  const reports = async (state: EntityState) => {
    ha.states[PLUG_A] = state;
    host.stateChanged(PLUG_A, state);
    await host.idle();
  };
  return { ha, host, journal, timers, reports };
}

test("a plug's own button runs a turn at once: the press is held and not sent back", async () => {
  // Owner Q6. Break: a plug's event only updates the mirror, so the press waits for the next tick, which may be a
  // minute away; or it is read as a difference to undo and the plug is sent back off.
  const { ha, host, timers, reports } = await plugHost('12:00:00', 'off');
  assert.deepEqual(plugSwitched(ha), [], 'control: the day block wants the plug off, and it shows off');
  const turns = timers.set.length;
  await reports(plugState('on'));
  assert.equal(timers.set.length, turns + 1, 'the event ran a turn');
  assert.equal(plugHolds(ha).at(-1), 'on', 'the press is held');
  assert.deepEqual(plugSwitched(ha), [], 'and the plug is not sent back off');
  await host.close();
});

test("a plug event with the power the last look saw runs no turn", async () => {
  // Owner Q6. Break: every plug event runs a turn, its attribute reports (link quality, power draw) included.
  const { ha, host, timers, reports } = await plugHost('12:00:00', 'off');
  const turns = timers.set.length, calls = ha.calls.length;
  await reports(plugState('off', 42));
  assert.equal(timers.set.length, turns, 'no turn');
  assert.equal(ha.calls.length, calls, 'nothing sent');
  await host.close();
});

test("our own switching's landing closes the send and sends nothing", async () => {
  // Owner Q6. Break: our landing, seen against the last look (off), is taken for the plug's own button and held; or
  // the send stays open after the plug shows it.
  const { ha, host, journal, timers, reports } = await plugHost('22:10:40', 'off');
  assert.deepEqual(plugSwitched(ha).map(call => call.service), ['homeassistant.turn_on'], "control: the cosy fade's range wants the plug on");
  assert.equal(loadBeliefs(journal.saved.at(-1)).switches[toSwitchId(PLUG_A)]?.kind, 'open', 'control: our send is open');
  const turns = timers.set.length, calls = ha.calls.length;
  await reports(plugState('on'));
  assert.equal(timers.set.length, turns + 1, 'the landing ran a turn');
  assert.deepEqual(ha.calls.slice(calls), [], 'with no outputs: no hold, nothing sent');
  assert.deepEqual(loadBeliefs(journal.saved.at(-1)).switches, {}, 'the send is closed');
  await host.close();
});

test("a plug sent on, seen on, then seen off: the off is its own button", async () => {
  // Owner Q6; replaces the press read from Home Assistant's `last_changed` between our send and the next look. Break:
  // the off is read against our send (still open, or the look before it), taken for the plug not yet switched, and
  // the on is sent again.
  const { ha, host, reports } = await plugHost('22:10:40', 'off');
  await reports(plugState('on'));
  assert.deepEqual(plugHolds(ha), [], 'control: our landing is no press');
  await reports(plugState('off'));
  assert.equal(plugHolds(ha).at(-1), 'off', 'the off is held');
  assert.deepEqual(plugSwitched(ha).map(call => call.service), ['homeassistant.turn_on'], 'and the on is not sent again');
  await host.close();
});

test("our own call's echo is dropped, though it arrives before the call is answered; a person's reaches the lighting", async () => {
  // Layer check 1 (was the client's). Break: a mode change our own call made comes back through the bridge and is
  // taken for a person's, or every bridge run of that automation is dropped, a person's with it.
  const ha = new FakeHa(), now = { time: at('12:00:00') };
  const host = await open(ha, new MemoryJournal(), now).host;
  host.accept({ kind: 'started' });
  await host.idle();
  const modeSwitch = (on: boolean, context: string) => ({
    trigger: { id: on ? 'on' : 'off', to_state: { state: on ? 'on' : 'off', context: { id: context, user_id: 'a-person' } } },
  });
  const sensorWrites = () => ha.calls.filter(call => call.service === 'variable.update_sensor' && JSON.stringify(call).includes('ls_overrides'));
  let sent = false;
  ha.during = async () => {
    if (sent) return;
    sent = true;
    host.script('automation.lighting_schedule_sara_mode_switch', modeSwitch(true, `context-${ha.calls.length}`));
  };
  const before = sensorWrites().length;
  now.time = at('12:00:10');
  host.accept(bridged('ls_override_block', { scope: 'room-a', block: 'night' }));
  await host.idle();
  ha.during = async () => {};
  assert.equal(sensorWrites().length, before + 1, "the hold's write only: the echo turned no mode on");
  host.script('automation.lighting_schedule_sara_mode_switch', modeSwitch(true, 'a-person-context'));
  await host.idle();
  assert.equal(sensorWrites().length, before + 2, "the person's change reached the lighting");
  await host.close();
});

const kinds = (journal: MemoryJournal) => Object.values(loadBeliefs(journal.saved.at(-1)).bulbs).map(belief => belief.kind);

test('a disconnect mid-fade counts no failure and pauses; the reconnect sends the fade where it is now', async () => {
  // Review 1. Break: while Home Assistant is down every publish counts as a bulb's failure, so the fading bulbs are
  // retried and parked, stay at their last step, and the reconnect sends them nothing; or the wakes run on regardless.
  const ha = new FakeHa(), now = { time: at('16:50:00') }, journal = new MemoryJournal();
  const { host: opening, timers, logged } = open(ha, journal, now);
  const host = await opening;
  host.accept({ kind: 'started' });
  await host.idle();
  const level = () => ha.states['bulb-a3']?.attributes['brightness'];
  const fading = level();
  ha.unreachable = true;
  now.time = at('16:50:30');
  timers.live()[0]!.wake();
  await host.idle();
  const made = ha.calls.length;
  for (const time of ['16:51:00', '16:52:00', '16:53:00']) {
    now.time = at(time);
    host.accept({ kind: 'tick' });
    await host.idle();
  }
  assert.equal(ha.calls.length, made, 'nothing more is sent while Home Assistant is out of reach');
  assert.deepEqual(timers.live(), [], 'no wake runs while it is out of reach');
  assert.ok(logged.some(line => line.startsWith('warn: ') && /out of reach/.test(line)));
  const saved = loadBeliefs(journal.saved.at(-1));
  assert.ok(!kinds(journal).includes('retrying') && !Object.keys(saved.resends).some(bulb => parked(saved, bulb as BulbId)), 'no bulb counts a failure');
  ha.unreachable = false;
  now.time = at('17:10:00');
  host.reconnected(ha.mirror(), at('17:10:00'));
  await host.idle();
  assert.notEqual(level(), fading, 'the fade went on to where it is now');
  assert.ok(logged.some(line => line.startsWith('warn: ') && /back/.test(line)));
  assert.equal(timers.live().length, 1);
  await host.close();
});

test('a reconnect forgets every bulb\'s resends, unparking it, and sends it its light', async () => {
  // Review 2. Break: a bulb parked while Home Assistant or its bulbs misbehaved stays parked through the reconnect,
  // for the rest of its park.
  const ha = new FakeHa(), now = { time: at('12:00:00') }, journal = new MemoryJournal();
  const { host: opening, timers } = open(ha, journal, now);
  const host = await opening;
  ha.failing = call => call.data.topic === 'zigbee2mqtt/bulb-a3';
  host.accept({ kind: 'started' });
  await host.idle();
  for (let tries = 0; tries < 6 && !parked(loadBeliefs(journal.saved.at(-1)), 'bulb-a3' as BulbId); tries++) {
    now.time = toInstant(now.time + 61);
    timers.live()[0]!.wake();
    await host.idle();
  }
  assert.ok(parked(loadBeliefs(journal.saved.at(-1)), 'bulb-a3' as BulbId));
  ha.failing = () => false;
  const before = ha.publishesTo('bulb-a3' as BulbId).length;
  host.reconnected(ha.mirror(), now.time);
  await host.idle();
  assert.ok(ha.publishesTo('bulb-a3' as BulbId).length > before, 'the bulb is sent its light again');
  assert.equal(loadBeliefs(journal.saved.at(-1)).bulbs['bulb-a3' as BulbId]?.kind, 'sent');
  await host.close();
});

test("a bridge event announcing a bulb is a turn that sends it its light; the bridge's other events are none", async () => {
  // Closeout r2 A3. Break: the announce never reaches a turn, or it is read against a catalog other than the host's,
  // or any bridge event (a join, a garbled payload) runs one.
  const ha = new FakeHa(), now = { time: at('12:00:00') };
  const { host: opening, timers } = open(ha, new MemoryJournal(), now);
  const host = await opening;
  host.accept({ kind: 'started' });
  await host.idle();
  const before = ha.calls.length, sentBefore = ha.publishesTo('bulb-a3' as BulbId).length;
  host.bridgeEvent(JSON.stringify({ type: 'device_joined', data: { friendly_name: 'bulb-a3' } }));
  host.bridgeEvent('not json');
  await host.idle();
  assert.equal(ha.calls.length, before, 'no turn');
  // The bulb shows its light already: only the announce explains a send to it.
  host.bridgeEvent(JSON.stringify({ type: 'device_announce', data: { friendly_name: 'bulb-a3', ieee_address: '0x0000000000000003' } }));
  await host.idle();
  assert.equal(ha.publishesTo('bulb-a3' as BulbId).length, sentBefore, 'held past Zigbee2MQTT\'s republish of its cache (ANNOUNCE_HOLD)');
  now.time = at('12:00:03');
  for (const timer of timers.live()) timer.wake();
  await host.idle();
  assert.deepEqual(ha.publishesTo('bulb-a3' as BulbId).slice(sentBefore).map(call => call.data.payload),
    ['{"brightness":220,"color_temp":250,"transition":0.2}']);
  await host.close();
});


test('a save made as Home Assistant goes out of reach survives the reconnect and lands', async () => {
  // Re-review 1. Break: the reconnect reads the profiles again from what Home Assistant still holds, the Model takes
  // the old profile over the save, and the save is never written.
  const ha = new FakeHa(), now = { time: at('12:00:00') };
  // Home Assistant has the store, an input_text helper: a save to one it lacks is held (close-out r4 ruling B6).
  ha.states['input_text.ls_house_day'] = { state: '', attributes: {} };
  const host = await open(ha, new MemoryJournal(), now).host;
  host.accept({ kind: 'started' });
  await host.idle();
  const store = 'input_text.ls_house_day', before = ha.states[store]?.state;
  ha.unreachable = true;
  now.time = at('12:01:00');
  host.accept(bridged('ls_store', { store, brightness: 100, kelvin: 2500 }));
  await host.idle();
  assert.equal(ha.states[store]?.state, before);
  ha.unreachable = false;
  now.time = at('12:05:00');
  host.reconnected(ha.mirror(), now.time);
  await host.idle();
  assert.deepEqual(JSON.parse(ha.states[store]?.state ?? '{}'), { b: 100, m: 'ct', k: 2500, effect_channels: [] });
  const shown = ha.bulbs.shows('bulb-b1' as BulbId);
  assert.deepEqual(shown.reach === 'reachable' ? shown.light : shown, { power: 'on', level: 100, colour: { kind: 'kelvin', kelvin: 2500 },
    effect: 'none' }, "the lamps show the save, which the reconnect's read did not undo");
  await host.close();
});

test('a button pressed while Home Assistant is coming back is applied after the reconnect', async () => {
  // Re-review 3. Break: the press arrives after the connection is up but before the reconnect has run, finds the
  // host paused, and is dropped without a word.
  const ha = new FakeHa(), now = { time: at('12:00:00') };
  const host = await open(ha, new MemoryJournal(), now).host;
  host.accept({ kind: 'started' });
  await host.idle();
  assert.equal(ha.states['bulb-a3']?.state, 'on');
  host.disconnected();
  now.time = at('12:01:00');
  host.accept(bridged('ls_remote_command', { command: 'toggle', area: 'room-a', source: 'remote-a' }));
  await host.idle();
  assert.equal(ha.states['bulb-a3']?.state, 'on', 'nothing is sent while paused');
  host.reconnected(ha.mirror(), now.time);
  await host.idle();
  assert.equal(ha.states['bulb-a3']?.state, 'off', 'the press was applied, after the reconnect');
  await host.close();
});

test("our write is stamped when Home Assistant answered it, so a read started during the call does not undo it", async () => {
  // Re-review 5. Break: the write is stamped with the turn's start, before the read started, so the read's older copy
  // is taken over it.
  const ha = new FakeHa(), now = { time: at('12:00:00') };
  const host = await open(ha, new MemoryJournal(), now).host;
  host.accept({ kind: 'started' });
  await host.idle();
  const stale = ha.mirror();
  stale.state['sensor.ls_overrides'] = { ...stale.state['sensor.ls_overrides']!, last_updated: '2026-09-21T12:00:00Z' };
  ha.during = async call => { if (call.service === 'variable.update_sensor') now.time = at('12:00:20'); };
  now.time = at('12:00:10');
  host.accept(bridged('ls_override_block', { scope: 'room-a', block: 'night' }));
  await host.idle();
  const written = host.house().state['sensor.ls_overrides'];
  assert.notDeepEqual(written?.attributes, stale.state['sensor.ls_overrides']?.attributes, 'the hold was written');
  host.houseRead(stale, at('12:00:15'));
  await host.idle();
  assert.deepEqual(host.house().state['sensor.ls_overrides']?.attributes, written?.attributes);
  await host.close();
});

test('a held input that throws is logged, and the press held after it is still applied', async () => {
  // Final review 1. Break: the held inputs run as one step, so the first that throws ends it, and the press held after
  // it is lost without a word.
  const ha = new FakeHa(), now = { time: at('12:00:00') }, logged: string[] = [];
  let broken = false;
  ha.during = async call => { if (call.data.topic === 'zigbee2mqtt/bulb-b1') broken = true; };
  const host = await Host.open({ ha, journal: new MemoryJournal(), clock: () => now.time,
    log: { info: () => {}, warn: () => {}, error: message => logged.push(message) }, timer: () => () => {}, rooms: { kind: 'house' },
    took: () => { if (broken) { broken = false; throw new Error('the hold broke'); } } }, ha.mirror(), catalog);
  host.accept({ kind: 'started' });
  await host.idle();
  const roomB = structuredClone(ha.states['bulb-b1']);
  assert.equal(ha.states['bulb-a3']?.state, 'on');
  host.disconnected();
  now.time = at('12:01:00');
  host.accept(bridged('ls_override_block', { scope: 'room-b', block: 'night' }));
  host.accept(bridged('ls_remote_command', { command: 'toggle', area: 'room-a', source: 'remote-a' }));
  await host.idle();
  host.reconnected(ha.mirror(), now.time);
  await host.idle();
  assert.notDeepEqual(ha.states['bulb-b1'], roomB, "the hold ran, sent room b its night, and threw");
  assert.ok(logged.some(line => /the hold broke/.test(line)), 'the throw is logged');
  assert.equal(ha.states['bulb-a3']?.state, 'off', 'the press held after it was applied');
  await host.close();
});

/*
 * Close-out round 1 reproducers. Each is marked `todo` with its finding's id while the defect stands, so the suite
 * stays green; the fixer drops the mark once the fix makes it pass.
 */

const PLUG = 'switch.plug_a';
const plugCalls = (ha: FakeHa, service: string) => ha.calls.filter(call => call.service === service && call.target?.entity_id === PLUG);

/** A Home Assistant that takes every call but whose plug never switches: no state of the plug moves, no event comes. */
function deafPlug(): FakeHa {
  const ha = new FakeHa();
  ha.states[PLUG] = { state: 'on', attributes: {} };
  const take = ha.call.bind(ha);
  ha.call = async call => {
    const plug = structuredClone(ha.states[PLUG]);
    const context = await take(call);
    ha.states[PLUG] = plug!;
    return context;
  };
  return ha;
}

test('closeout r1 A1/B1: a switch call Home Assistant took but the plug missed is sent again', async () => {
  // Break: the host puts the switch's sent power into the mirror the moment Home Assistant answers, so the plug reads
  // as on target and is never sent again. The day block at 12:00 lights room-a at 220 (86%), outside plug_a's 20..60.
  const ha = deafPlug(), now = { time: at('12:00:00') };
  const host = await open(ha, new MemoryJournal(), now).host;
  host.accept({ kind: 'started' });
  await host.idle();
  assert.equal(plugCalls(ha, 'homeassistant.turn_off').length, 1, 'the plug is sent off once');
  for (const time of ['12:01:00', '12:02:00', '12:03:00']) {
    now.time = at(time);
    host.accept({ kind: 'tick' });
    await host.idle();
  }
  assert.equal(ha.states[PLUG]?.state, 'on', 'Home Assistant still shows the plug on');
  assert.ok(plugCalls(ha, 'homeassistant.turn_off').length > 1,
    `the plug still on is sent off again; mirror shows ${host.house().state[PLUG]?.state}, calls ${plugCalls(ha, 'homeassistant.turn_off').length}`);
  await host.close();
});

test('closeout r1 A1/B1: a full read of a plug that missed our call is no press, and the plug is sent its target', async () => {
  // Break: the mirror took the missed off as landed, so the read's real on reads as the plug's own button, and the
  // plug is held on against its range rule.
  const ha = deafPlug(), now = { time: at('12:00:00') };
  const host = await open(ha, new MemoryJournal(), now).host;
  host.accept({ kind: 'started' });
  await host.idle();
  now.time = at('12:01:00');
  host.accept({ kind: 'tick' });
  await host.idle();
  const before = plugCalls(ha, 'homeassistant.turn_off').length;
  now.time = at('12:02:00');
  host.houseRead(ha.mirror(), at('12:02:00'));
  host.accept({ kind: 'tick' });
  await host.idle();
  assert.equal(host.house().state[PLUG]?.state, 'on', 'the read shows the plug on');
  const held = ha.calls.flatMap(call => {
    const attributes = call.service === 'variable.update_sensor' ? call.data.attributes as JsonObject | undefined : undefined;
    const overlays = attributes?.switch_overlays as JsonObject | undefined;
    return overlays?.[PLUG] === undefined ? [] : [overlays[PLUG]];
  });
  assert.ok(plugCalls(ha, 'homeassistant.turn_off').length > before,
    `the plug is sent off again; the plug's stored hold: ${JSON.stringify(held.at(-1))}`);
  await host.close();
});

test('closeout r1 A3: a host whose every turn throws stops its heartbeat, so the watchdog hands the room back', async () => {
  // Break: the heartbeat pauses only while Home Assistant is out of reach, so a port that drives nothing beats on.
  // The catalog lists one device under two remotes: it parses, and decodeRemotes throws on every turn.
  const broken = parseCatalog({ ...CATALOG, remotes: { 'room-a': { device_id: 'remote-a', source: 'remote-a' },
    unplaced: { device_id: 'remote-a', source: 'remote-b' } } });
  const ha = new FakeHa(), now = { time: at('12:00:00') }, logged: string[] = [];
  const host = await Host.open({ ha, journal: new MemoryJournal(), clock: () => now.time,
    log: { info: () => {}, warn: () => {}, error: message => logged.push(message) }, timer: () => () => {}, rooms: { kind: 'house' } },
  ha.mirror(), broken);
  for (const input of [{ kind: 'started' }, { kind: 'tick' }, { kind: 'wake' }] as const) host.accept(input);
  await host.idle();
  assert.equal(logged.filter(line => /more than one remote/.test(line)).length, 3, 'every turn threw');
  const beats: ServiceCall[] = [];
  const stop = startHeartbeat(() => parseLiveRooms('room-a'), async call => { beats.push(call); }, () => {}, 5, () => host.paused());
  try {
    await new Promise(resolve => setTimeout(resolve, 25));
  } finally {
    stop();
  }
  assert.deepEqual(beats, [], `no beat from a host that drives nothing; host.paused() is ${host.paused()}`);
  await host.close();
});

test('three turns in a row whose every call Home Assistant refuses stop the heartbeat, until a call is taken', async () => {
  // Closeout r2 B2's residual case. Break: only thrown turns count, so a Home Assistant that refuses every call of the
  // turns (not out of reach) but takes the beat keeps the rooms on a port that does nothing; or a turn with nothing
  // to make resumes it; or the stop is not said, or is said at every refused turn after the third.
  const ha = new FakeHa(), now = { time: at('12:00:00') }, logged: string[] = [];
  const host = await Host.open({ ha, journal: new MemoryJournal(), clock: () => now.time,
    log: { info: () => {}, warn: () => {}, error: message => logged.push(message) }, timer: () => () => {}, rooms: { kind: 'house' } },
  ha.mirror(), catalog);
  ha.failing = () => true;
  const turn = async (time: string, input: HaInput) => {
    now.time = at(time);
    const made = ha.calls.length;
    host.accept(input);
    await host.idle();
    return ha.calls.length - made;
  };
  assert.ok(await turn('12:00:00', { kind: 'started' }) > 0);
  assert.ok(await turn('12:00:30', { kind: 'tick' }) > 0);
  assert.equal(host.paused(), false, 'two refused turns are not yet unhealthy');
  assert.ok(await turn('12:01:30', { kind: 'tick' }) > 0);
  assert.equal(host.paused(), true);
  assert.equal(logged.filter(line => /refused/.test(line) && /heartbeat stops/.test(line)).length, 1, 'the stop is said once');
  assert.ok(await turn('12:03:30', { kind: 'tick' }) > 0);
  assert.equal(logged.filter(line => /refused/.test(line) && /heartbeat stops/.test(line)).length, 1, 'and only once');
  ha.failing = () => false;
  assert.ok(await turn('12:06:00', { kind: 'tick' }) > 0);
  assert.equal(host.paused(), false, 'the first turn with a call taken resumes the heartbeat');
  await host.close();
});

test('a host that stopped its heartbeat after turns that threw resumes it at the first turn that succeeds, saying once that it stopped', async () => {
  // Break: the heartbeat stays stopped once stopped, so a fixed catalog never takes the rooms back; or a turn's throw
  // alone stops it; or the stop is not logged, or is logged at every failed turn after the third.
  const broken = parseCatalog({ ...CATALOG, remotes: { 'room-a': { device_id: 'remote-a', source: 'remote-a' },
    unplaced: { device_id: 'remote-a', source: 'remote-b' } } });
  const ha = new FakeHa(), now = { time: at('12:00:00') }, logged: string[] = [];
  const host = await Host.open({ ha, journal: new MemoryJournal(), clock: () => now.time,
    log: { info: () => {}, warn: () => {}, error: message => logged.push(message) }, timer: () => () => {}, rooms: { kind: 'house' } },
  ha.mirror(), broken);
  const stopped = () => logged.filter(line => /turns in a row failed/.test(line)).length;
  host.accept({ kind: 'started' }); host.accept({ kind: 'tick' });
  await host.idle();
  assert.equal(host.paused(), false, 'two turns that threw are not yet unhealthy');
  for (const input of [{ kind: 'wake' }, { kind: 'tick' }] as const) host.accept(input);
  await host.idle();
  assert.equal(host.paused(), true);
  assert.equal(stopped(), 1, 'the stop is logged once');
  host.catalogChanged(catalog);
  host.accept({ kind: 'wake' });
  await host.idle();
  assert.equal(host.paused(), false, 'the first turn that succeeds resumes the heartbeat');
  await host.close();
});

test('closeout r1 A4: a catalog reload with a new bulb sends that bulb its light at the wake', async () => {
  // Break: the wake main.ts sends after a reload keeps the Model's Config, decoded from the old catalog, so the new
  // bulb is not in any lamp until a helper changes or the process restarts.
  const ha = new FakeHa(), now = { time: at('12:00:00') };
  ha.states['bulb-a4'] = { state: 'off', attributes: {} };
  const host = await open(ha, new MemoryJournal(), now).host;
  host.accept({ kind: 'started' });
  await host.idle();
  const grown = parseCatalog({ ...CATALOG, members: { ...CATALOG.members as JsonObject, 'light.lamp_a2': ['bulb-a3', 'bulb-a4'] },
    topics: { ...CATALOG.topics as JsonObject, 'bulb-a4': 'zigbee2mqtt/bulb-a4' } });
  const toA4 = () => ha.publishesTo('bulb-a4' as BulbId).length;
  host.catalogChanged(grown);
  now.time = at('12:00:10');
  host.accept({ kind: 'wake' });
  await host.idle();
  const atWake = toA4();
  now.time = at('12:00:20');
  host.accept({ kind: 'helper changed' });
  await host.idle();
  assert.ok(toA4() > atWake, 'control: a helper change, which reads the config again, sends the new bulb');
  assert.ok(atWake > 0, 'the wake after the reload sends the new bulb its light');
  await host.close();
});

test('closeout r1 B4: a turn that hands a room back saves the journal, so a restart takes the room as found', async () => {
  // Break: the journal is saved only after a bulb publish, so the turn that hands room-a back (no publish) is never
  // saved; the next start reads room-a as driven all along and trusts beliefs the old scripts made stale.
  const ha = new FakeHa(), now = { time: at('12:00:00') }, journal = new MemoryJournal();
  const portSwitch = 'input_boolean.ls_room-a_on_port';
  const live = (power: 'on' | 'off', time: string): EntityState =>
    ({ entity_id: portSwitch, state: power, attributes: {}, last_changed: `2026-09-21T${time}Z`, last_updated: `2026-09-21T${time}Z` });
  ha.states[portSwitch] = live('on', '11:00:00');
  const openListed = () => Host.open({ ha, journal, clock: () => now.time, log: { info: () => {}, warn: () => {}, error: () => {} },
    timer: () => () => {}, rooms: { kind: 'listed', rooms: new Set([toRoomId('room-a')]) } }, ha.mirror(), catalog).then(opened => {
    opened.bulbReported(bulbA1, reportedOn(CANDLE_BUILD));
    return opened;
  });
  const first = await openListed();
  first.accept({ kind: 'started' });
  await first.idle();
  assert.ok(ha.publishesTo(bulbA1).length > 0, 'room-a is driven');
  assert.deepEqual(loadJournal(journal.saved.at(-1)).share, { kind: 'rooms', rooms: new Set(['room-a']) });
  ha.states[portSwitch] = live('off', '12:00:10');
  first.stateChanged(portSwitch, ha.states[portSwitch]);
  now.time = at('12:00:20');
  first.accept({ kind: 'tick' });
  await first.idle();
  await first.close();
  const handedBack = loadJournal(journal.saved.at(-1)).share;

  ha.states[portSwitch] = live('on', '12:00:30');
  ha.calls.length = 0;
  now.time = at('12:00:40');
  const second = await openListed();
  second.accept({ kind: 'started' });
  await second.idle();
  assert.ok(ha.publishesTo(bulbA1).length > 0,
    `room-a handed back and over again is taken as found; the journal's share after the hand-back: ${JSON.stringify([...(handedBack.kind === 'rooms' ? handedBack.rooms : ['house'])])}`);
  await second.close();
});

test("what the port's writes leave in Home Assistant is read from the typed write, never from a call's service name", () => {
  // Closeout r1 B5. Break: the mirror, the outbox's laying or its settling flattens a write to a service call again
  // and re-reads its meaning from the service's name. Only the wire (ha-client.ts, encode.ts) and the house's own
  // events (inputs.ts) name services; a fake Home Assistant's handling lives in tests/runtime/support.
  for (const file of ['adapter/codecs/house.ts', 'adapter/codecs/writes.ts', 'adapter/outbox.ts', 'adapter/loop.ts', 'host.ts']) {
    const source = readFileSync(new URL(`../../src/${file}`, import.meta.url), 'utf8');
    assert.deepEqual(source.split('\n').filter(line => /\.service\s*(===|!==|\))|\.test\([^)]*\.service/.test(line)), [], file);
  }
});

test("a bulb's candle build heard after the start re-derives the lighting: its lamp's candle starts", async () => {
  // Break: the firmware is read once at the start, or a bulb's report runs no turn, so a candle bulb heard late stays stock.
  const ha = new FakeHa(), now = { time: at('18:00:00') }, timers = new FakeTimers();
  const host = await open(ha, new MemoryJournal(), now, timers, { heard: false }).host;
  host.accept({ kind: 'started' });
  await host.idle();
  assert.ok(ha.publishesTo(bulbA1).length > 0, 'the cosy light was sent');
  assert.deepEqual(effectsTo(ha, bulbA1), [], 'not heard from: stock, so no candle');
  now.time = at('18:00:05');
  host.bulbReported(bulbA1, reportedOn(CANDLE_BUILD));
  await host.idle();
  assert.deepEqual(effectsTo(ha, bulbA1), ['channel_change']);
  await host.close();
});

test('a bulb heard on a stock build while its candle runs is sent the stop: no candle is left running', async () => {
  // Break: a stock report is not taken, or the reconciler sends the stock bulb only its light, so the candle the
  // firmware ran before stays on.
  const ha = new FakeHa(), now = { time: at('18:00:00') }, journal = new MemoryJournal();
  const host = await open(ha, journal, now).host;
  host.accept({ kind: 'started' });
  await host.idle();
  assert.deepEqual(effectsTo(ha, bulbA1), ['channel_change']);
  now.time = at('18:00:05');
  host.bulbReported(bulbA1, reportedOn(STOCK_BUILD));
  await host.idle();
  assert.deepEqual(effectsTo(ha, bulbA1), ['channel_change', 'stop_effect']);
  assert.equal(loadJournal(journal.saved.at(-1)).firmware['bulb-a1' as BulbId], 'stock');
  await host.close();
});

test('a message that names no version, as from a bulb out of reach, keeps the firmware last heard', async () => {
  // Break: a message with no version, or -1, reads as stock, so a candle bulb that drops off and back loses its candle.
  const ha = new FakeHa(), now = { time: at('18:00:00') }, journal = new MemoryJournal();
  const host = await open(ha, journal, now).host;
  host.accept({ kind: 'started' });
  await host.idle();
  assert.deepEqual(effectsTo(ha, bulbA1), ['channel_change']);
  const calls = ha.calls.length;
  now.time = at('18:00:05');
  host.bulbReported(bulbA1, JSON.stringify({ state: null, linkquality: null }));
  host.bulbReported(bulbA1, JSON.stringify({ state: 'ON', update: { installed_version: -1, state: null } }));
  host.bulbReported(bulbA1, 'not json');
  await host.idle();
  assert.equal(ha.calls.length, calls, 'nothing changed, so no turn');
  now.time = at('18:01:00');
  host.accept({ kind: 'tick' });
  await host.idle();
  assert.deepEqual(effectsTo(ha, bulbA1), ['channel_change'], 'no stop: still the candle');
  assert.equal(loadJournal(journal.saved.at(-1)).firmware['bulb-a1' as BulbId], 'candle');
  await host.close();
});

test('review C1: a bulb nothing is held about, firmware not heard, running a leftover candle under a normal light, is stopped once it reports the candle', async () => {
  // Claim: with an empty journal and the firmware not heard, the bulb is taken for stock, so a candle left running
  // under a normal lit target is sent no stop; and none once it reports the candle build either. Refuted for the
  // second half: until the report it is stock and shows its target, so nothing is sent (the window the firmware ask
  // closes); the report makes it a candle bulb nothing is held about, and reconcile.ts's unknownSend sends it the stop.
  // Break: a report of the candle build does not make the reconciler send the stop to a bulb it holds nothing about.
  const ha = new FakeHa(), now = { time: at('12:00:00') };
  const probe = await open(ha, new MemoryJournal(), now, undefined, { heard: false }).host;
  probe.accept({ kind: 'started' });
  await probe.idle();
  await probe.close();
  const shown = ha.bulbs.shows(bulbA1);
  if (shown.reach !== 'reachable' || shown.light.power !== 'on') throw new Error('control: bulb-a1 is lit at noon');
  assert.equal(shown.light.effect, 'none', 'control: the noon target is a normal light');
  // The leftover candle: the same light, with the candle running on the bulb, which its report cannot show.
  ha.bulbs.set(bulbA1, { reach: 'reachable', light: { ...shown.light, effect: 'candle' } });
  writeBack(ha.bulbs, ha.states);
  ha.calls.length = 0;

  now.time = at('12:00:30');
  const host = await open(ha, new MemoryJournal(), now, undefined, { heard: false }).host;
  host.accept({ kind: 'started' });
  await host.idle();
  const beforeReport = effectsTo(ha, bulbA1);
  now.time = at('12:00:35');
  host.bulbReported(bulbA1, reportedOn(CANDLE_BUILD));
  await host.idle();
  assert.deepEqual({ beforeReport, afterReport: effectsTo(ha, bulbA1), running: ha.bulbs.shows(bulbA1) },
    { beforeReport: [], afterReport: ['stop_effect'], running: { reach: 'reachable', light: { ...shown.light, effect: 'none' } } });
  await host.close();
});

test('review C2: the first start after the deploy, on a journal with no firmware, leaves a running candle alone', async () => {
  // Reproduced, then fixed: a journal written before firmware was kept holds beliefs but no firmware, so the first
  // start took the candle bulb for stock and sent the stop, restarting the candle only once the bulb answered its ask.
  // Now a journal with no firmware field reads each bulb its beliefs show running the candle as a candle bulb.
  // Break: the stop goes out at the first start (the candle blinks off for each bulb until it reports).
  const ha = new FakeHa(), now = { time: at('18:00:00') }, before = new MemoryJournal();
  const old = await open(ha, before, now).host;
  old.accept({ kind: 'started' });
  await old.idle();
  await old.close();
  assert.deepEqual(effectsTo(ha, bulbA1), ['channel_change'], 'control: the candle runs before the deploy');
  // The journal as the build before the deploy wrote it: the same beliefs, no firmware.
  const saved = JSON.parse(before.saved.at(-1)!) as JsonObject;
  delete saved.firmware;
  const deployed = new MemoryJournal();
  await deployed.save(JSON.stringify(saved));
  ha.calls.length = 0;

  now.time = at('18:00:30');
  const host = await open(ha, deployed, now, undefined, { heard: false }).host;
  host.accept({ kind: 'started' });
  await host.idle();
  const beforeReport = effectsTo(ha, bulbA1);
  now.time = at('18:00:35');
  host.bulbReported(bulbA1, reportedOn(CANDLE_BUILD));
  await host.idle();
  assert.deepEqual({ beforeReport, afterReport: effectsTo(ha, bulbA1) }, { beforeReport: [], afterReport: [] });
  const shown = ha.bulbs.shows(bulbA1);
  assert.equal(shown.reach === 'reachable' && shown.light.power === 'on' ? shown.light.effect : undefined, 'candle');
  await host.close();
});

test('a bulb heard before Home Assistant went away is not taken as listened to after it is back', async () => {
  // Close-out r2. Break: Home Assistant's MQTT subscriptions do not outlive it, the bulb is never heard again, and every
  // send to it reads as silent: sent again and again, then parked, while it takes each one.
  // `answering`: bulb-a1 answers each send on its own topic, as Zigbee2MQTT does once it delivered one.
  const run = async (answering: boolean): Promise<number> => {
    const ha = new FakeHa(), now = { time: at('12:00:00') };
    const { host: opening, timers } = open(ha, new MemoryJournal(), now);
    let answered = 0;
    const answer = () => {
      const sent = ha.publishesTo(bulbA1).length;
      if (answering && sent > answered) host.bulbReported(bulbA1, reportedOn(CANDLE_BUILD));
      answered = sent;
    };
    const host = await opening;
    host.accept({ kind: 'started' });
    await host.idle();
    host.disconnected();
    now.time = at('12:00:10');
    host.reconnected(ha.mirror(), now.time);
    await host.idle();
    now.time = at('12:00:12');
    host.accept(bridged('ls_remote_command', { command: 'toggle', area: 'room-a', source: 'remote-a' }));
    await host.idle();
    answer();
    for (const time of ['12:00:13', '12:00:30', '12:00:31', '12:01:00', '12:01:02', '12:01:30']) {
      now.time = at(time);
      for (const timer of timers.live()) timer.wake();
      await host.idle();
      answer();
    }
    await host.close();
    return ha.publishesTo(bulbA1).length;
  };
  assert.equal(await run(false), await run(true), 'sent as a bulb that answers is: no resend for a silence nobody could hear');
});
