/**
 * The reconciler (spec 5.3): make the bulbs and switches show the lighting
 * state. The domain says what each lamp should show; this decides what to
 * send to get the bulbs there, and the encoder turns a send into publishes.
 * The reconciler is also the effect manager: it starts the candle, stops it,
 * and starts it again after a level or colour change.
 *
 * A bulb is sent its target when the target differs from what it is believed
 * to show (what it was last sent), or, once that send has settled, from what
 * it is observed to show, within the tolerances. Zigbee2MQTT's state after a
 * set is the echo of the command the bulb acknowledged, not a reading of the
 * bulb, so a send that did not take confirms itself (2026-12-20, the living
 * room's window lamp: echoed off over another command's fade, lit white). Once
 * a send to a bulb heard this run was echoed and has settled, the bulb is asked
 * its state (its `/get`, {@link asksDue}), so Zigbee2MQTT reads it and its
 * report is a reading: one that shows otherwise is put back, as any report is,
 * and no answer at all fails the send ({@link answersRead}). The candle is not reported,
 * so it is known from the belief only, and a bulb believed to run it is
 * checked against its report for its power only. With no belief (a restart,
 * a forgotten or a failed send) the report is all there is: a bulb that shows
 * its target is sent nothing, and the candle, which no report shows, is
 * started alone; a candle-firmware bulb under a normal lit target is sent the
 * stop and its light, since a leftover candle's flicker hides in its report.
 * Only a bulb that cannot be reached (switched off at the wall) and every
 * bulb while Zigbee2MQTT reports itself disconnected are sent nothing. A switch is sent
 * its target when it reports otherwise; the send stays open until Home
 * Assistant reports the target, and is sent again on the bulbs' backoff, the
 * fifth send it does not show parking it.
 *
 * Retries, parking and the flap limit (the design spec, section 5.3) are one
 * ledger per bulb, beside its belief ({@link Resends}): the light it was last
 * sent, and the times within ten minutes it was sent a light it was just sent
 * (a repeat), whatever the reason (a failed or silent send, a put-back, a
 * power-on, a named re-send). Every send is recorded there ({@link resent}),
 * and the sixth repeat in ten minutes parks the bulb's light for ten minutes:
 * no repeat is sent until then ({@link nextPlan}). So between refills a bulb
 * is sent no more than {@link REAPPLY_LIMIT} repeats, of any light, in
 * {@link REAPPLY_WINDOW}. A new light, a person's alternating targets
 * included, always goes once, parked or not. A failed send is sent again after
 * 1 s, doubling with each repeat up to 60 s; a parked one at the park's end;
 * a new light does not wait for either. The ledger is emptied only when the
 * bulb's own power comes back (it comes back on from out of reach, or
 * announces itself on Zigbee2MQTT's bridge, its own power-up, which a report
 * from on to on hides when its wall power came back before Home Assistant saw
 * it gone), when Home Assistant is back, and when its room is handed to the
 * port ({@link forgotten}); a restart keeps it, through the journal. A park is
 * logged once. A bulb that comes back on (from off or out of reach, and
 * nothing we sent explains it, or by its announce) is sent its light with the
 * short fade, then the candle's start; from off, that is a repeat like any
 * other, so a bulb that keeps coming on is parked.
 */
import type { Config } from '../domain/config.ts';
import { bulbAppearance } from '../domain/effect.ts';
import type { BulbAppearance, BulbInfo } from '../domain/effect.ts';
import type { BulbId, SwitchId } from '../domain/types/ids.ts';
import { entriesOf } from '../domain/types/ids.ts';
import type { Colour, LampLight, Level, Power, RGB } from '../domain/types/light.ts';
import { sameColour } from '../domain/types/light.ts';
import type { Instant, Seconds } from '../domain/types/time.ts';
import { instantOrThrow, secondsOrThrow } from '../domain/types/range.ts';
import type { LightingState } from '../domain/lighting-state.ts';

/** What a bulb reports: off, or on at a level and maybe a colour. The candle is not reported. */
export type ObservedLight = { power: 'off' } | { power: 'on'; level: Level; colour: Colour | undefined };
/**
 * Does a settled bulb's report show the appearance? A bulb running the candle is checked for its power only: the
 * candle is known from the belief, and its flicker moves the reported level and colour.
 */
function reportsSettled(reported: ObservedLight, appearance: BulbAppearance): boolean {
  return runsCandle(appearance) ? reported.power === 'on' : reportsShowing(reported, appearance);
}

/** Does the report show the appearance's light, within the tolerances? A lamp with no colour leaves the bulb's colour out of it. */
function reportsShowing(reported: ObservedLight, appearance: BulbAppearance): boolean {
  if (appearance.power === 'off' || reported.power === 'off') return appearance.power === reported.power;
  if (Math.abs(reported.level - appearance.level) > LEVEL_TOLERANCE) return false;
  return appearance.colour === undefined || closeColour(reported.colour, appearance.colour);
}

/** The same report exactly: a bulb that answered reports anew, and Home Assistant moves a state only when it changes. */
function sameReport(a: ObservedLight, b: ObservedLight): boolean {
  if (a.power === 'off' || b.power === 'off') return a.power === b.power;
  return a.level === b.level && sameColour(a.colour, b.colour);
}

function closeColour(reported: Colour | undefined, wanted: Colour): boolean {
  if (reported === undefined) return false;
  if (wanted.kind === 'kelvin') return reported.kind === 'kelvin' && Math.abs(reported.kelvin - wanted.kelvin) <= KELVIN_TOLERANCE;
  if (reported.kind === 'kelvin') return false;
  const [x1, y1] = chromaticity(reported.rgb), [x2, y2] = chromaticity(wanted.rgb);
  return Math.hypot(x1 - x2, y1 - y2) <= XY_TOLERANCE;
}

/**
 * sRGB to CIE 1931 xy (IEC 61966-2-1): undo the transfer curve, to XYZ with
 * the D65 matrix, then x = X/(X+Y+Z), y = Y/(X+Y+Z). Black has no
 * chromaticity and takes the D65 white point.
 */
function chromaticity(rgb: RGB): readonly [number, number] {
  const linear = (channel: number) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const r = linear(rgb.red), g = linear(rgb.green), b = linear(rgb.blue);
  const x = 0.4124564 * r + 0.3575761 * g + 0.1804375 * b;
  const y = 0.2126729 * r + 0.7151522 * g + 0.0721750 * b;
  const z = 0.0193339 * r + 0.1191920 * g + 0.9503041 * b;
  const total = x + y + z;
  return total === 0 ? [0.3127, 0.3290] : [x / total, y / total];
}

/** A bulb in reach, with what it reports, or out of reach (switched off at the wall, or unknown). */
export type ObservedBulb = { reach: 'unreachable' } | { reach: 'reachable'; light: ObservedLight };

/** What the bulbs and switches report. Read from Home Assistant's states by `decodeObserved` (`./codecs/observed.ts`). */
export type Observed = {
  bulbs: Record<BulbId, ObservedBulb>;
  switches: Record<SwitchId, Power | 'unreachable'>;
  bridge: BridgeState;
};

/**
 * Zigbee2MQTT's connection as Home Assistant reports it: `unknown` when Home Assistant has no such sensor, in which
 * case the bulbs are still sent (Zigbee2MQTT drops a publish while it is down).
 */
export type BridgeState = 'connected' | 'disconnected' | 'unknown';

/**
 * One thing to send: a bulb's light (`stopFirst`: it is leaving the candle,
 * or may run one from before), the candle's start alone on a bulb that
 * already shows the candle's light, or a switch's power. A bulb's send
 * carries the bulb's report as it was decided (`reported`).
 */
export type Send =
  | { kind: 'bulb'; bulb: BulbId; appearance: BulbAppearance; over: Seconds; stopFirst: boolean; reported: ObservedLight }
  | { kind: 'start'; bulb: BulbId; appearance: LitAppearance; reported: ObservedLight }
  | { kind: 'switch'; switch: SwitchId; power: Power };

/** A send's transition: a start alone has none. */
function overOf(send: Extract<Send, { kind: 'bulb' | 'start' }>): Seconds {
  return send.kind === 'bulb' ? send.over : SWITCHED;
}

/** A reported level this many steps from the target is the target: HA's 0..255 against the Zigbee 1..254 round trip. */
export const LEVEL_TOLERANCE = 2;
/** A reported colour temperature this many kelvin from the target is the target: kelvin is sent as whole mireds. */
export const KELVIN_TOLERANCE = 50;
/** A reported RGB colour within this CIE 1931 xy distance of the target is the target. */
export const XY_TOLERANCE = 0.01;
/**
 * How long after a send's transition a report still may not show it. Measured live 2026-11-24 on the bedroom's bulbs
 * (one Zigbee2MQTT group): a report most often 1.1 s after the send, at worst 3.4 s, and a step's report can land
 * after the next step's send.
 */
export const SETTLE_MARGIN: Seconds = secondsOrThrow(5);
/**
 * How long past settling a bulb whose report has not moved since the send is waited for: a bulb that lost the send
 * and stays as it was is then sent its light again, which counts toward the flap limit.
 */
export const REPORT_WAIT: Seconds = secondsOrThrow(10);
/**
 * The least time between two sends to a bulb: one within it is held, and made once it is over with the target as it is
 * then, so a remote's burst of presses makes one send at once and one at the end. A bulb is sent as one of its
 * Zigbee2MQTT group, and a group send is a network-wide broadcast, of which the coordinator takes only a few in a
 * window and refuses the rest (owner, 2026-11-24: the bulbs stay addressed as groups).
 */
export const MIN_GAP: Seconds = secondsOrThrow(1);
/** The fade of a change made at once, and of a bulb coming back on. */
export const MANUAL_FADE: Seconds = secondsOrThrow(0.2);
/** The fade of an off by a room's power switch: none, as today's `homeassistant.turn_off`. */
export const SWITCHED: Seconds = secondsOrThrow(0);
/** The fade of a light the candle's start follows. */
export const EFFECT_START_FADE: Seconds = secondsOrThrow(0.4);
/** The wait after a first failed send; it doubles with each failure after it. */
export const RETRY_FIRST: Seconds = secondsOrThrow(1);
/** The longest wait between two sends of a failing bulb. */
export const RETRY_CAP: Seconds = secondsOrThrow(60);
/** The failures in a row that park a switch's send, or a write to Home Assistant. */
export const MAX_ATTEMPTS = 5;
/** The repeats of a bulb's light within {@link REAPPLY_WINDOW} that park it, for {@link REAPPLY_WINDOW}. */
export const REAPPLY_LIMIT = 6;
export const REAPPLY_WINDOW: Seconds = secondsOrThrow(600);
/**
 * How long after its announce a bulb is sent its light: Zigbee2MQTT reads a bulb's state 2 s after its last announce
 * (2.13 `availability.js`, `retrieveState`) and republishes its cached report meanwhile, which after our send would
 * read as its answer; the bulb is also still rejoining (2026-12-19, the kitchen: sends within that window failed).
 */
export const ANNOUNCE_HOLD: Seconds = secondsOrThrow(3);

export type LitAppearance = Extract<BulbAppearance, { power: 'on' }>;

function sameLight(a: LitAppearance, b: LitAppearance): boolean {
  return a.level === b.level && sameColour(a.colour, b.colour);
}

/** How a send went: every publish went out; its light (or off) failed; or its light went out and the candle's start failed. */
export type Outcome = 'sent' | 'failed' | 'start failed';

/**
 * What the reconciler holds about one bulb.
 * 1. `sent`: it was sent `shows` at `sentAt`, and its report should show it from `settlesAt`. `reportedWhenSent` is
 *    its report as the send went out: while its report is still that, the bulb has not answered, and is waited for
 *    until {@link REPORT_WAIT} past settling. `readBack` is whether the bulb was asked its state once the send
 *    settled, and whether it answered.
 * 2. `retrying`: its last send failed, and it is sent again from `retryAt`, by its ledger ({@link retryAtBy}).
 *    `shows` is the light it is known to show when only the candle's start failed; otherwise what it shows is not
 *    known.
 * 3. `back on`: it came back on, and is owed its light with the short fade; one that announced itself is sent from
 *    `heldUntil`, once Zigbee2MQTT's republish of its cached report is past ({@link ANNOUNCE_HOLD}).
 * A `sent` bulb heard this run that publishes nothing on its own topic by {@link REPORT_WAIT} past settling failed
 * ({@link unheard}): Zigbee2MQTT publishes a bulb's state after each set it delivered, the same state included, and
 * nothing after one it could not.
 * No belief at all is a bulb never sent anything, or whose belief was forgotten. How often a bulb was sent one light
 * is not held here but in its ledger beside the beliefs ({@link Resends}), which no change of belief touches.
 */
export type Belief =
  | { kind: 'sent'; shows: BulbAppearance; sentAt: Instant; settlesAt: Instant; reportedWhenSent: ObservedLight; readBack: ReadBack;
    /** The candle's start alone: Zigbee2MQTT publishes no state for an effect, so its silence says nothing. */
    quiet?: true }
  | { kind: 'retrying'; shows: LitAppearance | undefined; retryAt: Instant }
  | { kind: 'back on'; heldUntil?: Instant };

/**
 * Whether a bulb was asked its state and is owed its answer: what it reports meanwhile is that answer, read by
 * {@link answersRead} and the put-back alone. A power-up ({@link unexplained}) passes it over: its answer is no
 * power-up, and taking it for one would send the bulb its light with the short fade over the put-back.
 */
export function awaitingAnswer(belief: Belief | undefined): boolean {
  return belief?.kind === 'sent' && belief.readBack.kind === 'asked';
}

/**
 * A settled send's read-back: `unasked`, the bulb not yet asked its state; `asked` at `at`, whatever it reports from
 * then on being its answer; `read`, it answered within {@link REPORT_WAIT} of the ask.
 */
export type ReadBack = { kind: 'unasked' } | { kind: 'asked'; at: Instant } | { kind: 'read' };

/** A switch's sends so far that it did not show: fewer than {@link MAX_ATTEMPTS}, the last of which parks it. */
export type Attempts = 1 | 2 | 3 | 4;

/**
 * One bulb's ledger of resends: the light it was last sent, and how often it was sent that light again lately.
 * 1. `counting`: the times within {@link REAPPLY_WINDOW} it was sent `light` again, fewer than {@link REAPPLY_LIMIT}.
 *    The first send of a light is no repeat.
 * 2. `parked`: it was sent `light` again {@link REAPPLY_LIMIT} times within the window, and is sent no repeat of it
 *    before `until`. A new light still goes, once.
 * Only {@link resent}, on each send, writes it; only {@link resendsForgotten} and {@link forgotten} empty it; a park
 * past its `until` reads as `counting` with no times ({@link resendsAt}).
 */
export type Resends =
  | { kind: 'counting'; light: BulbAppearance; at: readonly Instant[] }
  | { kind: 'parked'; light: BulbAppearance; until: Instant };

/**
 * The ledger once `light` was sent at `now`, whatever came of it. A different light takes the place of the last, the
 * repeats kept, a park too: it is no repeat, and a new light is no reason to send the old one more. The same light is
 * a repeat, the {@link REAPPLY_LIMIT}-th within {@link REAPPLY_WINDOW} parking the bulb for the window. So between
 * refills ({@link resendsForgotten}, {@link forgotten}) a bulb is sent no more than {@link REAPPLY_LIMIT} repeats, of
 * any light, in any {@link REAPPLY_WINDOW}; a new light, a person's alternating targets included, always goes once.
 */
export function resent(before: Resends | undefined, light: BulbAppearance, now: Instant): Resends {
  const ledger = resendsAt(before, now);
  if (ledger === undefined) return { kind: 'counting', light, at: [] };
  if (!sameAppearance(ledger.light, light)) return { ...ledger, light };
  // The gate (nextPlan) sends no repeat while parked; nothing extends a park.
  if (ledger.kind === 'parked') return ledger;
  const at = [...ledger.at, now];
  return at.length >= REAPPLY_LIMIT ? { kind: 'parked', light, until: instantOrThrow(now + REAPPLY_WINDOW) } : { kind: 'counting', light, at };
}

/** The ledger as it reads at `now`: a park past its `until` is over, and repeats older than the window are dropped. */
export function resendsAt(resends: Resends | undefined, now: Instant): Resends | undefined {
  if (resends === undefined) return undefined;
  if (resends.kind === 'parked') return now < resends.until ? resends : { kind: 'counting', light: resends.light, at: [] };
  return { ...resends, at: resends.at.filter(at => now - at < REAPPLY_WINDOW) };
}

/**
 * When a bulb whose send failed at `now` is sent again, by its ledger (the send already recorded): {@link RETRY_FIRST}
 * after a first send, doubling with each repeat within the window, up to {@link RETRY_CAP}; a parked bulb at the
 * park's end.
 */
function retryAtBy(resends: Resends | undefined, now: Instant): Instant {
  const ledger = resendsAt(resends, now);
  if (ledger === undefined) return retryAt(now, 1);
  return ledger.kind === 'parked' ? ledger.until : retryAt(now, ledger.at.length + 1);
}

/** Each bulb's belief and its resend ledger, and each switch sent its power that has not yet been seen to show it. */
export type Beliefs = { bulbs: Record<BulbId, Belief>; resends: Record<BulbId, Resends>; switches: Record<SwitchId, SwitchSent> };

/** The beliefs with every parked switch's forgotten, so the next pass sends each its target. A bulb's park ends by its time. */
export function unparked(beliefs: Beliefs): Beliefs {
  return switchesForgotten(beliefs, entriesOf(beliefs.switches).flatMap(([plug, sent]) => sent.kind === 'parked' ? [plug] : []));
}

export const NO_BELIEFS: Beliefs = { bulbs: {}, resends: {}, switches: {} };

/** The beliefs with what was sent to `switches` forgotten: each is taken as it shows. */
export function switchesForgotten(beliefs: Beliefs, switches: readonly SwitchId[]): Beliefs {
  const forget = new Set(switches);
  return { ...beliefs, switches: Object.fromEntries(entriesOf(beliefs.switches).filter(([plug]) => !forget.has(plug))) };
}

/**
 * The beliefs at `now` with the ledgers of `bulbs` emptied, their lights kept: the bulb's own power came back (its
 * announce, or back on from out of reach), or Home Assistant is back, so what it was sent before says nothing of what
 * it takes now. A failed send that waited for the park's end ({@link retryAtBy}) is due now. Nothing else refills a
 * ledger but time.
 */
export function resendsForgotten(beliefs: Beliefs, bulbs: readonly BulbId[], now: Instant): Beliefs {
  const resends: Record<BulbId, Resends> = { ...beliefs.resends }, retries: Record<BulbId, Belief> = { ...beliefs.bulbs };
  for (const bulb of bulbs) {
    const ledger = resends[bulb], belief = retries[bulb];
    if (ledger === undefined) continue;
    resends[bulb] = { kind: 'counting', light: ledger.light, at: [] };
    if (ledger.kind === 'parked' && belief?.kind === 'retrying' && belief.retryAt > now) retries[bulb] = { ...belief, retryAt: now };
  }
  return { ...beliefs, bulbs: retries, resends };
}

/**
 * The beliefs once Home Assistant said the last send to `bulbs` failed (`ls_apply` naming their lamps: its recovery
 * of a failed publish, the candle test's restore, a room handed back): each is sent its light again on the backoff
 * ({@link retryAtBy}), whatever it reports, unless it is a send the port is still judging itself. The echo tells
 * which send the claim is about: Zigbee2MQTT publishes a bulb's state after a set it delivered, and logs a failure
 * only for one it could not deliver. So a `sent` bulb is left as it is only when all four hold:
 * 1. it is askable this turn (`askable`, the one set the turn's asks and its wake read too);
 * 2. its send is not yet read;
 * 3. it was heard since the send (the comparison {@link asksDue} makes, without its shortcut for the candle's start);
 * 4. the send does not show the candle. The port cannot judge a candle start itself: no report shows the candle,
 *    {@link unheard} skips a start sent alone, and the ask reads power only, so Home Assistant's claim is the only sign
 *    a candle start was lost.
 * Every other `sent` bulb, and one with no belief at all, is retried; one with no ledger either has nothing to repeat,
 * and goes at once ({@link nextPlan}). One already retrying or back on is left as it is, so the port's own failure,
 * echoed back, adds no second send. The price: a late claim landing between a retry and its echo adds one counted
 * repeat.
 */
export function lastSendFailed(beliefs: Beliefs, bulbs: readonly BulbId[], askable: Readonly<Record<BulbId, Instant>>, now: Instant): Beliefs {
  const failed: Record<BulbId, Belief> = { ...beliefs.bulbs };
  for (const bulb of bulbs) {
    const belief = failed[bulb], heard = askable[bulb];
    const judged = belief?.kind === 'sent' && heard !== undefined && belief.readBack.kind !== 'read' && heard >= belief.sentAt
      && !runsCandle(belief.shows);
    if (belief === undefined || (belief.kind === 'sent' && !judged)) failed[bulb] = failedSend(beliefs.resends[bulb], now);
  }
  return { ...beliefs, bulbs: failed };
}

/**
 * The beliefs without those of `bulbs`, their ledgers included, so the next pass sends them what they do not show,
 * the candle's start included: a room handed to the port, which the old scripts drove meanwhile.
 */
export function forgotten(beliefs: Beliefs, bulbs: readonly BulbId[]): Beliefs {
  const forget = new Set(bulbs);
  return { ...beliefs, bulbs: Object.fromEntries(entriesOf(beliefs.bulbs).filter(([bulb]) => !forget.has(bulb))),
    resends: Object.fromEntries(entriesOf(beliefs.resends).filter(([bulb]) => !forget.has(bulb))) };
}

/**
 * The beliefs with each silent send failed: a `sent` bulb whose topic was heard this run (`heard`, the last message on
 * each bulb's own Zigbee2MQTT topic, by our clock), heard nothing on it since the send, and is {@link REPORT_WAIT} past
 * settling. Zigbee2MQTT publishes a bulb's state after every set it delivered, and nothing after one it could not, so
 * the report, which may be the cache it republished on the bulb's announce, says nothing of the send. It is retried by
 * its ledger ({@link retryAtBy}), as a failed publish is. A bulb never heard this run may not be listened to, and keeps
 * the report wait; the candle's start alone publishes no state.
 */
export function unheard(beliefs: Beliefs, heard: Readonly<Record<BulbId, Instant>>, now: Instant): Beliefs {
  const bulbs: Record<BulbId, Belief> = { ...beliefs.bulbs };
  for (const [bulb, belief] of entriesOf(beliefs.bulbs)) {
    const last = heard[bulb];
    if (belief.kind !== 'sent' || belief.quiet === true || last === undefined || last >= belief.sentAt) continue;
    if (now < belief.settlesAt + REPORT_WAIT) continue;
    bulbs[bulb] = failedSend(beliefs.resends[bulb], now);
  }
  return { ...beliefs, bulbs };
}

/**
 * The bulbs to ask their state now: each whose send settled unasked and was answered on its own topic, and not sent
 * anew this turn (`sending`); the longest settled first, at most {@link ASKS_PER_TURN}. `askable` is when each bulb the
 * turn drives was last heard this run: a bulb not heard may not be listened to, and its answer would be lost. A send is
 * asked only once heard since it (its echo), or at once for the candle's start alone, which has none: the echo is what
 * {@link unheard} waits for, so an ask's answer never stands in for it.
 */
export function asksDue(beliefs: Beliefs, askable: Readonly<Record<BulbId, Instant>>, sending: ReadonlySet<BulbId>, now: Instant): BulbId[] {
  return settledUnasked(beliefs, askable, now).filter(bulb => !sending.has(bulb)).slice(0, ASKS_PER_TURN);
}

/** The askable bulbs whose send settled unasked by `now` and was echoed, the longest settled first. */
function settledUnasked(beliefs: Beliefs, askable: Readonly<Record<BulbId, Instant>>, now: Instant): BulbId[] {
  return unasked(beliefs, askable).filter(send => send.settlesAt <= now && send.echoed)
    .sort((a, b) => a.settlesAt - b.settlesAt).map(({ bulb }) => bulb);
}

/** The askable bulbs whose send is not yet asked: when it settles, and whether it was echoed (see {@link asksDue}). */
function unasked(beliefs: Beliefs, askable: Readonly<Record<BulbId, Instant>>): { bulb: BulbId; settlesAt: Instant; echoed: boolean }[] {
  return entriesOf(beliefs.bulbs).flatMap(([bulb, belief]) => {
    const last = askable[bulb];
    if (belief.kind !== 'sent' || belief.readBack.kind !== 'unasked' || last === undefined) return [];
    return [{ bulb, settlesAt: belief.settlesAt, echoed: belief.quiet === true || last >= belief.sentAt }];
  });
}

/** The most bulbs asked their state in one turn: a room settling at once asks over a few turns, not in a burst. */
export const ASKS_PER_TURN = 3;
/** The wait before the next turn's asks, when a turn had more due than it asked. */
export const ASK_GAP: Seconds = secondsOrThrow(1);

/** The beliefs with `bulbs` asked their state at `now`: what each reports from then on is its answer. */
export function askedAt(beliefs: Beliefs, bulbs: readonly BulbId[], now: Instant): Beliefs {
  const asked: Record<BulbId, Belief> = { ...beliefs.bulbs };
  for (const bulb of bulbs) {
    const belief = asked[bulb];
    if (belief?.kind === 'sent') asked[bulb] = { ...belief, readBack: { kind: 'asked', at: now } };
  }
  return { ...beliefs, bulbs: asked };
}

/**
 * When the next ask is due: {@link ASK_GAP} from now when a settled, echoed send is still unasked (the turn asked its
 * most), else when the first unasked send to an askable bulb settles. A settled send not echoed waits for no ask:
 * {@link unheard} fails it at its report wait, which {@link nextAnswerDue} wakes for, or a later turn asks it.
 */
export function nextAskDue(beliefs: Beliefs, askable: Readonly<Record<BulbId, Instant>>, now: Instant): Instant | undefined {
  const due = unasked(beliefs, askable).flatMap(send => send.settlesAt > now ? [send.settlesAt]
    : send.echoed ? [instantOrThrow(now + ASK_GAP)] : []);
  return due.length === 0 ? undefined : instantOrThrow(Math.min(...due));
}

/**
 * The beliefs with each announce's hold that `before` held and `now` has not reached kept: a report or lamp change
 * within the hold makes the bulb back on or forgets it, which would send it before Zigbee2MQTT's republish is past.
 */
export function holdsKept(before: Beliefs, after: Beliefs, now: Instant): Beliefs {
  let kept = after;
  for (const [bulb, belief] of entriesOf(before.bulbs)) {
    if (belief.kind !== 'back on' || belief.heldUntil === undefined || now >= belief.heldUntil) continue;
    const next = after.bulbs[bulb];
    // A later hold, a new announce's, stands.
    if (next?.kind === 'back on' && next.heldUntil !== undefined && next.heldUntil >= belief.heldUntil) continue;
    if (next === undefined || next.kind === 'back on') kept = backOn(kept, [bulb], belief.heldUntil);
  }
  return kept;
}

/**
 * The beliefs with `bulbs` back on: each is owed its light with the short fade, from `heldUntil` when given (an
 * announce, {@link ANNOUNCE_HOLD}). It leaves the ledgers alone: a power-up that refills one does so beside it
 * ({@link resendsForgotten}), and one from off does not, so a bulb that keeps coming on is still parked.
 */
export function backOn(beliefs: Beliefs, bulbs: readonly BulbId[], heldUntil?: Instant): Beliefs {
  const back: Record<BulbId, Belief> = { ...beliefs.bulbs };
  for (const bulb of bulbs) back[bulb] = heldUntil === undefined ? { kind: 'back on' } : { kind: 'back on', heldUntil };
  return { ...beliefs, bulbs: back };
}

/**
 * When the first send to a bulb heard this run (`listened`) is owed its answer: {@link REPORT_WAIT} past settling, the
 * turn that finds it silent ({@link unheard}), or past its ask ({@link answersRead}). The candle's start alone is owed
 * no answer to the send, only to its ask.
 */
export function nextAnswerDue(beliefs: Beliefs, listened: ReadonlySet<BulbId>, now: Instant): Instant | undefined {
  const due = entriesOf(beliefs.bulbs).flatMap(([bulb, belief]) => {
    if (belief.kind !== 'sent' || !listened.has(bulb)) return [];
    const send = belief.quiet !== true && belief.settlesAt + REPORT_WAIT > now ? [belief.settlesAt + REPORT_WAIT] : [];
    const ask = belief.readBack.kind === 'asked' && belief.readBack.at + REPORT_WAIT > now ? [belief.readBack.at + REPORT_WAIT] : [];
    return [...send, ...ask];
  });
  return due.length === 0 ? undefined : instantOrThrow(Math.min(...due));
}

/** The bulbs `after` parks that `before` did not (a new park: one past its end and parked again counts): each is logged once. */
export function newlyParked(before: Beliefs, after: Beliefs): BulbId[] {
  return entriesOf(after.resends).flatMap(([bulb, ledger]) => {
    const was = before.resends[bulb];
    return ledger.kind === 'parked' && !(was?.kind === 'parked' && was.until === ledger.until) ? [bulb] : [];
  });
}

/** The switches parked in `after` that were not in `before`, each logged once as a bulb is. */
export function newlyParkedSwitches(before: Beliefs, after: Beliefs): SwitchId[] {
  return entriesOf(after.switches).flatMap(([plug, sent]) => sent.kind === 'parked' && before.switches[plug]?.kind !== 'parked' ? [plug] : []);
}

/** The first retry due after `now`, if any bulb is being retried or any switch's send is still open. */
export function nextRetry(beliefs: Beliefs, now: Instant): Instant | undefined {
  const due = [
    ...entriesOf(beliefs.bulbs).flatMap(([, belief]) => belief.kind === 'retrying' && belief.retryAt > now ? [belief.retryAt] : []),
    ...entriesOf(beliefs.switches).flatMap(([, sent]) => sent.kind === 'open' && sent.retryAt > now ? [sent.retryAt] : []),
  ];
  return due.length === 0 ? undefined : instantOrThrow(Math.min(...due));
}

/**
 * The beliefs with each ask's wait over by now ({@link REPORT_WAIT} past the ask): a bulb heard since its ask answered,
 * and is read; one that answered nothing failed its send, as a silent send does: retried on its own topic by its
 * ledger. What the answer shows is no verdict of the read-back's: the ask made Zigbee2MQTT read the bulb, so its report
 * is a reading, judged like any report: one that shows otherwise than the bulb was sent is put back ({@link nextPlan}),
 * and the ledger parks a bulb that keeps showing otherwise. Until the wait is over, what the bulb reports is its
 * answer, not its light changing ({@link awaitingAnswer}). A bulb asked but not heard this run (a restart, or Home
 * Assistant back, resets what is heard) may not be listened to: its answer would be lost, so it is unasked, and asked
 * again once heard.
 */
export function answersRead(beliefs: Beliefs, heard: Readonly<Record<BulbId, Instant>>, now: Instant): Beliefs {
  const bulbs: Record<BulbId, Belief> = { ...beliefs.bulbs };
  for (const [bulb, belief] of entriesOf(beliefs.bulbs)) {
    if (belief.kind !== 'sent' || belief.readBack.kind !== 'asked') continue;
    const last = heard[bulb];
    if (last === undefined) {
      bulbs[bulb] = { ...belief, readBack: { kind: 'unasked' } };
      continue;
    }
    if (now < belief.readBack.at + REPORT_WAIT) continue;
    bulbs[bulb] = last >= belief.readBack.at ? { ...belief, readBack: { kind: 'read' } } : failedSend(beliefs.resends[bulb], now);
  }
  return { ...beliefs, bulbs };
}

/** A send failed: retried by the bulb's ledger ({@link retryAtBy}); a parked bulb at the park's end. */
function failedSend(resends: Resends | undefined, now: Instant): Belief {
  return { kind: 'retrying', shows: undefined, retryAt: retryAtBy(resends, now) };
}

/**
 * A switch we sent `power`, first at `sentAt`, not yet seen to show it: `open`, sent `attempts` times and sent again
 * from `retryAt`; or `parked`, after {@link MAX_ATTEMPTS} sends it did not show, sent nothing more until its target
 * moves or Home Assistant is back. Only Home Assistant's report of the target ends it ({@link switchesSeen}).
 */
export type SwitchSent =
  | { kind: 'open'; power: Power; sentAt: Instant; attempts: Attempts; retryAt: Instant }
  | { kind: 'parked'; power: Power; sentAt: Instant };

/**
 * Is a switch showing `power` its own button pressed? When it could be reached at the last look (one back from out of
 * reach is a return, sent its target as usual: Amendment 8.1), shows another power than that look, and no send of
 * ours is open. A switch differing from our open send has not switched yet, and is sent it again.
 *
 * A switch's change is a live input: the host runs a turn on each of its events that shows another power than the
 * last look (`wantsTurn`, loop.ts), in the order Home Assistant sends them, so the last look is the one just before
 * the change. A switch is sent only a power it does not show, and power has two values, so a change under an open
 * send is to the power we sent: ours landing, which {@link switchesSeen} closes. No clock is compared: Home
 * Assistant's `last_changed` runs on its clock, not ours (closeout r3 B8). Accepted edge cases:
 * 1. Looks run together (Home Assistant out of reach, a turn that threw): our send, its landing and a press back all
 *    between two looks read as the switch not yet switched, and the press is sent back once.
 * 2. A press to the power of our open send, before ours lands, reads as ours landing: no hold is made.
 * 3. A press to the power of a superseded send, within its window ({@link landedLate}), is that send landing late, and
 *    is undone once, as today.
 */
function switchPressed(was: Power | 'unreachable' | undefined, power: Power, sent: SwitchSent | undefined): boolean {
  if (was === undefined || was === 'unreachable') return false;
  return sent === undefined && was !== power;
}

/** A switch's open send after one more send of `power`: its first send's time kept, parked past the last attempt. */
function switchAfter(before: SwitchSent | undefined, power: Power, now: Instant): SwitchSent {
  const open = before?.kind === 'open' && before.power === power ? before : undefined;
  const sentAt = open === undefined ? now : open.sentAt, attempts = NEXT_ATTEMPT[open === undefined ? 0 : open.attempts];
  return attempts === undefined ? { kind: 'parked', power, sentAt } : { kind: 'open', power, sentAt, attempts, retryAt: retryAt(now, attempts) };
}

/**
 * What an observation that nothing we sent explains means: a plug's own button, or a bulb back on, `from` out of reach
 * (its wall power back, which refills its ledger) or from off (which does not).
 */
export type Unexplained = { kind: 'switch pressed'; switch: SwitchId; power: Power } | { kind: 'bulb back on'; bulb: BulbId; from: 'out of reach' | 'off' };

/**
 * A switch send superseded: its target moved off its power before Home Assistant reported it. It may still land, so
 * until `until` the switch showing its power is that send landing late, not the plug's own button (close-out r4 A1).
 */
export type Superseded = { power: Power; until: Instant };

/**
 * Whether a switch seen at `now` to have changed to `power` is the superseded send `sent` landing late: its power,
 * within its window by our clock (Home Assistant's `last_changed` runs on its own).
 */
export function landedLate(sent: Superseded | undefined, power: Power, now: Instant): boolean {
  return sent !== undefined && sent.power === power && now <= sent.until;
}

/**
 * What to send now to make the house show `target`, and when the first send held for {@link MIN_GAP} is due, if any. A
 * held send is not made, so nothing is believed of it; the loop looks again when it is due.
 */
export type Plan = { sends: Send[]; heldUntil: Instant | undefined };

/**
 * The bulbs to send on their own topic, not their group's. A bulb's own send is acknowledged and retried by the Zigbee
 * network, and a group broadcast is neither; and Zigbee2MQTT publishes every member's state after a group send, so its
 * echo hides a member's miss until the read-back catches it. A bulb may ride its group only when the port believes it
 * took its last send and this light is new to it (believed `sent`, showing other than this send), or when the port
 * holds no belief of it. Every other send goes on the bulb's own topic: a put-back (`sent`, the same light), a retry
 * (`retrying`) and a bulb `back on`. The belief alone decides: a `sent` bulb's `shows` and its ledger's light are
 * written by the same send ({@link afterSend}), so the ledger adds nothing here. The ledger decides whether a repeat
 * may go; the belief decides how a send is addressed.
 */
export function ownTopic(beliefs: Beliefs, sends: readonly Send[]): Set<BulbId> {
  return new Set(sends.flatMap(send => {
    if (send.kind === 'switch') return [];
    const belief = beliefs.bulbs[send.bulb];
    const rides = belief === undefined || (belief.kind === 'sent' && !sameAppearance(belief.shows, send.appearance));
    return rides ? [] : [send.bulb];
  }));
}

/** Exactly what was sent: the belief is a send, so it is compared as one. */
function sameAppearance(a: BulbAppearance, b: BulbAppearance): boolean {
  if (a.power === 'off' || b.power === 'off') return a.power === b.power;
  return sameLight(a, b) && a.firmwareEffect === b.firmwareEffect;
}

/**
 * How long after its target moved a superseded switch send is still on its way: the longest the reconciler waits
 * between two sends to a switch that does not show its power ({@link RETRY_CAP}).
 */
const LATE_LANDING: Seconds = RETRY_CAP;

/**
 * The beliefs without the switch sends that are over: one `observed` shows landed (the switch shows what we sent),
 * and one whose power the target has moved off (it may never have landed: {@link supersededAfter} keeps it on its way
 * for a while, and past that a change to its power is not ours).
 */
export function switchesSeen(beliefs: Beliefs, observed: Observed, target: Readonly<Record<SwitchId, Power>>): Beliefs {
  return { ...beliefs, switches: Object.fromEntries(entriesOf(beliefs.switches).filter(([plug, sent]) =>
    !landed(plug, sent, observed) && target[plug] === sent.power)) };
}

/**
 * Whether `observed` shows a switch's send landed: the switch shows what we sent. A switch is sent only a power it does
 * not show, so showing it is the send's landing (or, before it, a press to that power: see {@link switchPressed}).
 */
function landed(plug: SwitchId, sent: Pick<SwitchSent, 'power'>, observed: Observed): boolean {
  return observed.switches[plug] === sent.power;
}

/**
 * The superseded switch sends after a look at `observed` at `now`: those still on their way (not shown, their window
 * open), and each open send of `beliefs` that `target` moved off and `observed` does not show landed, from `now`.
 */
export function supersededAfter(kept: Readonly<Record<SwitchId, Superseded>>, beliefs: Beliefs, observed: Observed,
  target: Readonly<Record<SwitchId, Power>>, now: Instant): Record<SwitchId, Superseded> {
  const going = entriesOf(kept).filter(([plug, sent]) => now <= sent.until && observed.switches[plug] !== sent.power);
  const moved = entriesOf(beliefs.switches).flatMap(([plug, sent]): [SwitchId, Superseded][] =>
    sent.kind === 'open' && target[plug] !== sent.power && !landed(plug, sent, observed)
      ? [[plug, { power: sent.power, until: instantOrThrow(now + LATE_LANDING) }]] : []);
  return Object.fromEntries([...going, ...moved]);
}

/** What to send now to make the house show `target`. When to look again is the loop's: {@link nextRetry} after the sends. */
export function nextSends(target: LightingState, config: Config, observed: Observed, beliefs: Beliefs, now: Instant): Send[] {
  return nextPlan(target, config, observed, beliefs, now).sends;
}

export function nextPlan(target: LightingState, config: Config, observed: Observed, beliefs: Beliefs, now: Instant): Plan {
  const sends: Send[] = [], held: Instant[] = [];
  if (observed.bridge !== 'disconnected') {
    for (const [lamp, light] of entriesOf(target.lamps)) {
      const info = config.lamps[lamp];
      if (info === undefined) continue;
      for (const bulb of info.bulbs) {
        const belief = beliefs.bulbs[bulb.bulb], ledger = resendsAt(beliefs.resends[bulb.bulb], now);
        const send = bulbSend(light, bulb, observed.bulbs[bulb.bulb], belief, ledger?.light, now);
        if (send === undefined) continue;
        // A parked bulb is sent no repeat of its light until the park is over; a skipped send holds nothing.
        if (ledger?.kind === 'parked' && sameAppearance(ledger.light, send.appearance)) continue;
        const due = belief?.kind === 'sent' ? instantOrThrow(belief.sentAt + MIN_GAP) : belief?.kind === 'back on' ? belief.heldUntil : undefined;
        if (due !== undefined && now < due) held.push(due);
        else sends.push(send);
      }
    }
  }
  for (const [plug, power] of entriesOf(target.switches)) {
    const reported = observed.switches[plug], open = beliefs.switches[plug];
    if (reported === undefined || reported === 'unreachable' || reported === power) continue;
    // An open send of this power waits for its retry, as a failing bulb does; a parked one waits for its target to move.
    if (open !== undefined && open.power === power && (open.kind === 'parked' || now < open.retryAt)) continue;
    sends.push({ kind: 'switch', switch: plug, power });
  }
  return { sends, heldUntil: held.length === 0 ? undefined : instantOrThrow(Math.min(...held)) };
}

/**
 * The send one bulb needs, if any, by what is held about it. `last` is the light its ledger says it was last sent, if
 * it has a ledger. A failed send's retry waits out its backoff, or the park, only to repeat that light, as a park holds
 * back only a repeat: a light new to the bulb goes at once. A retrying bulb with no ledger (Home Assistant's claim for
 * a bulb the port holds nothing of, a journal from before the ledgers) has nothing to repeat, so it goes at once.
 */
function bulbSend(light: LampLight, bulb: BulbInfo, observed: ObservedBulb | undefined, belief: Belief | undefined,
  last: BulbAppearance | undefined, now: Instant): Extract<Send, { kind: 'bulb' | 'start' }> | undefined {
  if (observed === undefined || observed.reach === 'unreachable') return undefined;
  const appearance = bulbAppearance(light, bulb);
  const reported = observed.light;
  const full = (stopFirst: boolean, over: Seconds = fadeOf(light, appearance)): Extract<Send, { kind: 'bulb' | 'start' }> =>
    ({ kind: 'bulb', bulb: bulb.bulb, appearance, over, stopFirst, reported });
  const start = appearance.power === 'on' ? { kind: 'start' as const, bulb: bulb.bulb, appearance, reported } : undefined;
  if (belief === undefined) return unknownSend(appearance, bulb, observed.light, full, start);
  switch (belief.kind) {
    case 'back on': return full(false, runsCandle(appearance) ? EFFECT_START_FADE : MANUAL_FADE);
    case 'retrying':
      if (now < belief.retryAt && last !== undefined && sameAppearance(last, appearance)) return undefined;
      return start !== undefined && belief.shows !== undefined && startsOnly(belief.shows, appearance) ? start
        : full(bulb.firmware === 'candle' && !runsCandle(appearance));
    case 'sent': {
      const settled = now >= belief.settlesAt;
      // A report that has not moved since the send is no answer yet: the bulb is waited for, up to the report wait.
      const answered = !sameReport(reported, belief.reportedWhenSent) || now >= belief.settlesAt + REPORT_WAIT;
      if (sameAppearance(belief.shows, appearance) && !(settled && answered && !reportsSettled(reported, appearance))) return undefined;
      if (start !== undefined && startsOnly(belief.shows, appearance) && (!settled || reportsShowing(observed.light, appearance))) return start;
      return full(runsCandle(belief.shows) && !runsCandle(appearance));
    }
  }
}

/**
 * The send's fade: an off by a room's power switch none, a light the candle's
 * start follows the effect start's fade, a step of a scheduled fade its step,
 * anything else (any other off included) the manual fade.
 */
function fadeOf(light: LampLight, appearance: BulbAppearance): Seconds {
  if (light.power === 'off') return light.transition.kind === 'switch' ? SWITCHED : MANUAL_FADE;
  if (runsCandle(appearance)) return EFFECT_START_FADE;
  return light.transition.kind === 'scheduled fade' ? light.transition.over : MANUAL_FADE;
}

function runsCandle(appearance: BulbAppearance): boolean {
  return appearance.power === 'on' && appearance.firmwareEffect === 'candle';
}

/**
 * The send a bulb nothing is held about needs: nothing when it shows its target; the candle's start alone when it
 * shows the candle's light; the stop and its light for a candle-firmware bulb under a normal lit target, whose report
 * cannot tell a leftover candle; its light otherwise, with the stop first when it may run a candle.
 */
function unknownSend(appearance: BulbAppearance, bulb: BulbInfo, reported: ObservedLight, full: (stopFirst: boolean) => Extract<Send, { kind: 'bulb' | 'start' }>,
  start: Extract<Send, { kind: 'bulb' | 'start' }> | undefined): Extract<Send, { kind: 'bulb' | 'start' }> | undefined {
  if (start !== undefined && runsCandle(appearance)) return reportsShowing(reported, appearance) ? start : full(false);
  // The one exception to "a restart sends nothing a bulb already shows": a candle-firmware bulb under a normal lit
  // target is sent the stop and its light even when its report shows that light, since a candle left running from
  // before cannot be told from its report (its flicker hides in the level and colour).
  if (bulb.firmware === 'candle' && appearance.power === 'on') return full(true);
  return reportsShowing(reported, appearance) ? undefined : full(bulb.firmware === 'candle');
}

/** The bulb shows the candle's light without the candle: the start alone gets it there. */
function startsOnly(shows: BulbAppearance, appearance: BulbAppearance): boolean {
  return runsCandle(appearance) && shows.power === 'on' && appearance.power === 'on' && shows.firmwareEffect === 'none'
    && sameLight(shows, appearance);
}

/** A switch's attempts after one more send it did not show, by those before it; past the table, it is parked. */
const NEXT_ATTEMPT: readonly (Attempts | undefined)[] = [1, 2, 3, 4, undefined];

/**
 * The beliefs after a send. Every bulb send, whatever its outcome, is recorded in the bulb's ledger ({@link resent}).
 * Sent: what was sent is believed. Failed: what it shows is no longer known (every member of a failed group publish),
 * and it is retried by its ledger ({@link retryAtBy}); when only the candle's start failed, its light is still known. A
 * switch's send, taken or failed, is open until it is seen, one attempt more; the fifth parks it.
 */
export function afterSend(beliefs: Beliefs, send: Send, outcome: Outcome, now: Instant): Beliefs {
  switch (send.kind) {
    case 'bulb': case 'start': {
      const resends = resent(beliefs.resends[send.bulb], send.appearance, now);
      return { ...beliefs, bulbs: { ...beliefs.bulbs, [send.bulb]: bulbAfter(send, outcome, resends, now) },
        resends: { ...beliefs.resends, [send.bulb]: resends } };
    }
    case 'switch':
      return { ...beliefs, switches: { ...beliefs.switches, [send.switch]: switchAfter(beliefs.switches[send.switch], send.power, now) } };
  }
}

/** A bulb's belief after a send, `resends` its ledger with the send recorded. */
function bulbAfter(send: Extract<Send, { kind: 'bulb' | 'start' }>, outcome: Outcome, resends: Resends, now: Instant): Belief {
  if (outcome === 'sent') {
    return { kind: 'sent', shows: send.appearance, sentAt: now, settlesAt: settlesAt(now, overOf(send)), reportedWhenSent: send.reported,
      readBack: { kind: 'unasked' }, ...send.kind === 'start' ? { quiet: true as const } : {} };
  }
  const known = outcome === 'start failed' || send.kind === 'start';
  return { kind: 'retrying', shows: known && send.appearance.power === 'on' ? { ...send.appearance, firmwareEffect: 'none' } : undefined,
    retryAt: retryAtBy(resends, now) };
}

function settlesAt(now: Instant, over: Seconds): Instant {
  return instantOrThrow(now + over + SETTLE_MARGIN);
}

/** When what failed `failures` times in a row (a bulb's send, a write) is tried again: {@link RETRY_FIRST} after the first, doubling up to {@link RETRY_CAP}. */
export function retryAt(now: Instant, failures: number): Instant {
  return instantOrThrow(now + Math.min(RETRY_CAP, RETRY_FIRST * 2 ** (failures - 1)));
}

/**
 * What changed between two observations that nothing we sent explains. A switch that changed to a power no send of
 * ours still waiting to be seen asked for is the plug's own button (see {@link switchPressed}). A bulb that came on from out of reach, or from
 * off where no send of ours lit it, came back on; but not one asked its state, from off: its report is its answer
 * ({@link awaitingAnswer}).
 */
export function unexplained(before: Observed, after: Observed, beliefs: Beliefs): Unexplained[] {
  const found: Unexplained[] = [];
  for (const [plug, power] of entriesOf(after.switches)) {
    if (power !== 'unreachable' && switchPressed(before.switches[plug], power, beliefs.switches[plug])) {
      found.push({ kind: 'switch pressed', switch: plug, power });
    }
  }
  const ours = new Set(litByUs(before, after, beliefs));
  for (const [bulb, now] of entriesOf(after.bulbs)) {
    const was = before.bulbs[bulb];
    if (was === undefined || now.reach === 'unreachable' || now.light.power === 'off' || ours.has(bulb)) continue;
    if (was.reach === 'unreachable') found.push({ kind: 'bulb back on', bulb, from: 'out of reach' });
    else if (was.light.power === 'off' && !awaitingAnswer(beliefs.bulbs[bulb])) found.push({ kind: 'bulb back on', bulb, from: 'off' });
  }
  return found;
}

/**
 * The bulbs whose power-on between two observations a send of ours explains: off and in reach before, on now, and
 * believed sent a light. Its report is our own send's, so it is no power-up.
 */
export function litByUs(before: Observed, after: Observed, beliefs: Beliefs): BulbId[] {
  return entriesOf(after.bulbs).flatMap(([bulb, now]) => {
    const was = before.bulbs[bulb], belief = beliefs.bulbs[bulb];
    const lit = was !== undefined && was.reach === 'reachable' && was.light.power === 'off' && now.reach === 'reachable'
      && now.light.power === 'on';
    return lit && belief?.kind === 'sent' && belief.shows.power === 'on' ? [bulb] : [];
  });
}
