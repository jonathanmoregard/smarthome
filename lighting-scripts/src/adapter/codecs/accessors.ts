/** Accessors for raw JSON read at the edge. `list` and `timestamp` raise on a malformed value. */
import type { JsonObject, JsonValue } from '../ha-client.ts';
import type { HouseView } from './house.ts';
import { isObject, jinjaList, ParseError, requireArray } from './parse.ts';

export const list = (value: JsonValue | undefined): JsonValue[] =>
  value === undefined ? [] : requireArray({ value }, 'value', 'schedule list');
export function timestamp(value: JsonValue | undefined): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const ts = typeof value === 'string' ? Date.parse(value) / 1000 : NaN;
  if (!Number.isFinite(ts)) {
    throw new ParseError(`schedule timestamp must be a finite epoch or date string, got ${JSON.stringify(value) ?? 'undefined'}`);
  }
  return ts;
}
/**
 * Jinja's `| list` (a list, a string's characters, a mapping's keys), or
 * undefined where the filter raises. Never raises: a person can edit the value.
 */
export function jinjaListOf(value: JsonValue | undefined): JsonValue[] | undefined {
  return Array.isArray(value) || typeof value === 'string' || isObject(value) ? jinjaList(value) : undefined;
}
const NO_SAVED_PROFILE: Readonly<JsonObject> = {};

/**
 * A saved `input_text` profile, read as the captured
 * `states(entity) | from_json(default={})`. Text that is not JSON (`unknown`,
 * `unavailable`) and JSON that is not a mapping, where the captured `.get`
 * raises, both read as no profile. Never raises.
 */
export function saved(ctx: HouseView, entity: string): JsonObject {
  let parsed: JsonValue;
  try { parsed = JSON.parse(ctx.get(entity)) as JsonValue; }
  catch { return { ...NO_SAVED_PROFILE }; }
  return isObject(parsed) ? parsed : { ...NO_SAVED_PROFILE };
}
