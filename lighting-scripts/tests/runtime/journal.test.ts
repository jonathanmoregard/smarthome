import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadJournal, saveJournal } from '../../src/adapter/codecs/journal.ts';
import { NO_BELIEFS } from '../../src/adapter/reconcile.ts';
import type { Beliefs } from '../../src/adapter/reconcile.ts';
import { toBulbId, toColourChannel, toInstant, toKelvin, toLevel, toRoomId, toSwitchId } from '../../src/adapter/codecs/ids.ts';
import { NO_FIRMWARE } from '../../src/adapter/codecs/firmware.ts';

/**
 * The journal is what the reconciler holds about each bulb and switch, kept
 * across a restart of the process. Every kind of belief and of resend ledger
 * goes in.
 */
const saveBeliefs = (beliefs: Beliefs) => saveJournal({ beliefs, share: { kind: 'house' }, firmware: NO_FIRMWARE });
const loadBeliefs = (text: string | undefined) => loadJournal(text).beliefs;
const at = (seconds: number) => toInstant(1_800_000_000 + seconds);
const red = toColourChannel(255), half = toColourChannel(127.5), none = toColourChannel(0);

const EVERY_KIND: Beliefs = {
  bulbs: {
    [toBulbId('light.a1')]: { kind: 'sent', shows: { power: 'on', level: toLevel(120), colour: { kind: 'kelvin', kelvin: toKelvin(2200) },
      firmwareEffect: 'candle' }, sentAt: at(0), settlesAt: at(2.4),
      reportedWhenSent: { power: 'on', level: toLevel(118), colour: { kind: 'kelvin', kelvin: toKelvin(2207) } }, readBack: { kind: 'unasked' } },
    [toBulbId('light.a2')]: { kind: 'sent', shows: { power: 'on', level: toLevel(1), colour: { kind: 'rgb', rgb: { red, green: half, blue: none } },
      firmwareEffect: 'none' }, sentAt: at(1), settlesAt: at(3.2),
      reportedWhenSent: { power: 'on', level: toLevel(3), colour: { kind: 'rgb', rgb: { red, green: none, blue: none } } },
      readBack: { kind: 'asked', at: at(3.5) } },
    [toBulbId('light.a3')]: { kind: 'sent', shows: { power: 'on', level: toLevel(254), colour: undefined, firmwareEffect: 'none' },
      sentAt: at(1), settlesAt: at(3), reportedWhenSent: { power: 'on', level: toLevel(200), colour: undefined },
      readBack: { kind: 'read' } },
    [toBulbId('light.b1')]: { kind: 'sent', shows: { power: 'off' }, sentAt: at(2), settlesAt: at(4.2),
      reportedWhenSent: { power: 'off' }, readBack: { kind: 'unasked' } },
    [toBulbId('light.b2')]: { kind: 'retrying', shows: undefined, retryAt: at(8) },
    [toBulbId('light.b3')]: { kind: 'retrying', shows: { power: 'on', level: toLevel(80), colour: undefined, firmwareEffect: 'candle' },
      retryAt: at(5) },
    [toBulbId('light.c2')]: { kind: 'back on' },
  },
  resends: {
    [toBulbId('light.a1')]: { kind: 'counting', light: { power: 'on', level: toLevel(120), colour: { kind: 'kelvin', kelvin: toKelvin(2200) },
      firmwareEffect: 'candle' }, at: [at(-300), at(-60)] },
    [toBulbId('light.b1')]: { kind: 'counting', light: { power: 'off' }, at: [] },
    [toBulbId('light.c1')]: { kind: 'parked', light: { power: 'on', level: toLevel(254), colour: undefined, firmwareEffect: 'none' }, until: at(540) },
  },
  switches: {
    [toSwitchId('switch.plug')]: { kind: 'open', power: 'on', sentAt: at(7), attempts: 2, retryAt: at(9) },
    [toSwitchId('switch.lamp')]: { kind: 'parked', power: 'off', sentAt: at(3) },
  },
};

test('round trip: every kind of belief and ledger comes back as it went in', () => {
  // Break: a belief kind, a field, a colour kind, the candle, a ledger (its repeats or its park) or a switch send is
  // lost or changed on the way.
  assert.deepEqual(loadBeliefs(saveBeliefs(EVERY_KIND)), EVERY_KIND);
  assert.deepEqual(loadBeliefs(saveBeliefs(NO_BELIEFS)), NO_BELIEFS);
});

test('an unreadable journal is no beliefs', () => {
  // Break: a missing, empty, garbled or foreign file raises, or is read as something held.
  for (const text of [undefined, '', 'not json', 'null', '[]', '"text"', '{}', '{"version":2,"bulbs":{},"switches":{}}',
    '{"version":1,"bulbs":[],"switches":{}}']) {
    assert.deepEqual(loadBeliefs(text), NO_BELIEFS, String(text));
  }
});

test('the share the beliefs were sent under comes back; a journal without one drove no room', () => {
  // Review finding 8. Break: the share is lost, so a restart cannot tell a room handed over while the process was down;
  // or a journal saved before the share was kept reads as the whole house, and its beliefs are trusted everywhere.
  const rooms = { kind: 'rooms' as const, rooms: new Set([toRoomId('den'), toRoomId('studio')]) };
  assert.deepEqual(loadJournal(saveJournal({ beliefs: EVERY_KIND, share: rooms, firmware: NO_FIRMWARE })),
    { beliefs: EVERY_KIND, share: rooms, firmware: NO_FIRMWARE });
  assert.deepEqual(loadJournal(saveJournal({ beliefs: NO_BELIEFS, share: { kind: 'house' }, firmware: NO_FIRMWARE })).share, { kind: 'house' });
  const none = { kind: 'rooms', rooms: new Set() };
  for (const share of [undefined, 'house', { kind: 'rooms' }, { kind: 'rooms', rooms: [''] }, { kind: 'garden' }]) {
    const text = JSON.stringify({ ...(JSON.parse(saveBeliefs(EVERY_KIND)) as object), share });
    assert.deepEqual(loadJournal(text), { beliefs: EVERY_KIND, share: none, firmware: NO_FIRMWARE }, JSON.stringify(share));
  }
  assert.deepEqual(loadJournal(undefined).share, none);
});

test('an unreadable entry is no belief for that bulb or switch; the rest are kept', () => {
  // Break: one bad entry throws the whole journal away (every bulb re-sent), or is read as a belief.
  const text = JSON.parse(saveBeliefs(EVERY_KIND)) as { bulbs: Record<string, unknown>; resends: Record<string, unknown>; switches: Record<string, unknown> };
  text.bulbs['light.a1'] = { kind: 'sent', shows: { power: 'on', level: 999 } };
  text.bulbs['light.b2'] = { kind: 'retrying', shows: undefined, retryAt: 'soon' };
  text.bulbs['light.c1'] = 'parked';
  text.resends['light.a1'] = { kind: 'counting', light: { power: 'off' } };
  text.resends['light.b1'] = { kind: 'parked', light: { power: 'off' } };
  text.switches['switch.plug'] = { kind: 'open', power: 'dim', sentAt: 1, attempts: 1, retryAt: 2 };
  text.switches['switch.lamp'] = { power: 'off', sentAt: 1 };
  const loaded = loadBeliefs(JSON.stringify(text));
  assert.deepEqual(Object.keys(loaded.bulbs).sort(), ['light.a2', 'light.a3', 'light.b1', 'light.b3', 'light.c2']);
  assert.deepEqual(loaded.resends, { [toBulbId('light.c1')]: EVERY_KIND.resends[toBulbId('light.c1')] });
  assert.deepEqual(loaded.switches, {});
  assert.deepEqual(loaded.bulbs[toBulbId('light.b3')], EVERY_KIND.bulbs[toBulbId('light.b3')]);
});

test('a send journalled before the report at the send was kept is no belief', () => {
  // Break: an old entry is read with a made-up report, which the next turn would take as the bulb's answer or not.
  const text = JSON.parse(saveBeliefs(EVERY_KIND)) as { bulbs: Record<string, Record<string, unknown>> };
  delete text.bulbs['light.a3']?.reportedWhenSent;
  const loaded = loadBeliefs(JSON.stringify(text));
  assert.equal(loaded.bulbs[toBulbId('light.a3')], undefined);
  assert.deepEqual(loaded.bulbs[toBulbId('light.a2')], EVERY_KIND.bulbs[toBulbId('light.a2')]);
});

test("each bulb's firmware heard comes back; one that does not read is not known; a journal saved before it was kept reads its running candles' bulbs as candle", () => {
  // Break: the firmware is not kept, so every restart takes each candle bulb for stock and ends its candle until the
  // bulb reports again; or a garbled entry is read as stock or the candle.
  const firmware = { [toBulbId('light.a1')]: 'candle', [toBulbId('light.b1')]: 'stock' } as const;
  assert.deepEqual(loadJournal(saveJournal({ beliefs: EVERY_KIND, share: { kind: 'house' }, firmware })).firmware, firmware);
  const text = JSON.parse(saveJournal({ beliefs: EVERY_KIND, share: { kind: 'house' }, firmware })) as Record<string, unknown>;
  assert.deepEqual(loadJournal(JSON.stringify({ ...text, firmware: { 'light.a1': 'candle', 'light.b1': 'Candle', 'light.c1': 1, 'light.d1': null } })).firmware,
    { [toBulbId('light.a1')]: 'candle' });
  for (const kept of ['candle', ['light.a1'], null]) {
    assert.deepEqual(loadJournal(JSON.stringify({ ...text, firmware: kept })).firmware, NO_FIRMWARE, JSON.stringify(kept));
  }
  // No firmware field (a journal from before it was kept): each bulb a belief shows running the candle, sent or retrying,
  // is a candle bulb; one off, normal or back on is not known.
  const { firmware: _dropped, ...before } = text;
  assert.deepEqual(loadJournal(JSON.stringify(before)).firmware, { [toBulbId('light.a1')]: 'candle', [toBulbId('light.b3')]: 'candle' });
  assert.deepEqual(loadJournal(undefined).firmware, NO_FIRMWARE);
});

test('a journal written before the ledgers were kept reads with no resends, its parked beliefs dropped', () => {
  // Break: the old journal is thrown away whole (every bulb re-sent at the start), its old counts are read as a ledger,
  // or its parked beliefs come back as something held.
  const shows = { power: 'on', level: 200, colour: { kind: 'kelvin', kelvin: 3000 }, firmwareEffect: 'none' };
  const old = JSON.stringify({ version: 1, share: { kind: 'house' }, switches: {}, bulbs: {
    'light.a1': { kind: 'sent', shows, sentAt: at(0), settlesAt: at(5.2), reapplies: [at(-30)], failures: 2, reportedWhenSent: { power: 'off' },
      readBack: { kind: 'read' } },
    'light.a2': { kind: 'retrying', shows: undefined, attempts: 3, retryAt: at(8), reapplies: [at(1)] },
    'light.a3': { kind: 'parked', lastSent: shows },
  } });
  const loaded = loadBeliefs(old);
  assert.deepEqual(loaded.resends, {});
  assert.deepEqual(loaded.bulbs, {
    [toBulbId('light.a1')]: { kind: 'sent', shows: { power: 'on', level: toLevel(200), colour: { kind: 'kelvin', kelvin: toKelvin(3000) }, firmwareEffect: 'none' },
      sentAt: at(0), settlesAt: at(5.2), reportedWhenSent: { power: 'off' }, readBack: { kind: 'read' } },
    [toBulbId('light.a2')]: { kind: 'retrying', shows: undefined, retryAt: at(8) },
  });
});
