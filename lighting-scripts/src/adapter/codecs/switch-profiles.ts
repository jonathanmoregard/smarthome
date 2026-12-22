/**
 * A plug's own on/off for one block, read from the store a lamp's profile lives
 * in (`input_text.ls_lamp_<object>_<block>`) as `savedProfile` reads it for a
 * plug: `own` by Jinja truthiness and `on` by Home Assistant's `| bool`. Garbage
 * recovers and never raises. Writing sets only `own` and `on`, where they
 * changed, over the stored fields, as `ls_store` does.
 */
import { haBooleanOr } from './parse.ts';
import { jinjaTruthy } from './parse.ts';
import { storeOf } from './lamp-profiles.ts';
import { isDeepStrictEqual } from 'node:util';
import type { SwitchProfile } from '../../domain/profiles.ts';

/** A plug's saved power the store leaves out or the bool filter rejects: off, as `savedProfile` defaults it. */
const UNSAID_POWER = false;

/** A store that is not a mapping: the plug follows its room's block setting, and its own power is the unsaid one. */
export const FOLLOWS_ROOM_SWITCH: SwitchProfile = { follows: 'room', power: UNSAID_POWER ? 'on' : 'off' };

export function encodeSwitchProfile(profile: SwitchProfile, foundText: string): string {
  const before = decodeSwitchProfile(foundText);
  if (isDeepStrictEqual(before, profile)) return foundText;
  const found = storeOf(foundText);
  const own = before.follows === profile.follows ? {} : { own: profile.follows === 'own' };
  const on = before.power === profile.power ? {} : { on: profile.power === 'on' };
  return JSON.stringify({ ...(found === undefined ? {} : found), ...on, ...own });
}

export function decodeSwitchProfile(storeText: string): SwitchProfile {
  const store = storeOf(storeText);
  if (store === undefined) return FOLLOWS_ROOM_SWITCH;
  const on = store['on'] === undefined ? UNSAID_POWER : haBooleanOr(store['on'], UNSAID_POWER);
  return { follows: jinjaTruthy(store['own']) ? 'own' : 'room', power: on ? 'on' : 'off' };
}
