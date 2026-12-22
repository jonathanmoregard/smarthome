/**
 * Boundary parsers that mirror Home Assistant's Jinja semantics exactly. Each
 * names the Jinja expression it reproduces; `docs/jinja-coercion-table.md` and
 * `tests/runtime/parse.test.ts` hold the measured behaviour.
 *
 * JavaScript's implicit coercion is not Jinja's, and Jinja is usually stricter:
 * `"80" + 120` is a TypeError in Jinja and `"80120"` in JavaScript, and
 * `missing + 1` raises in Jinja but is `NaN` in JavaScript. Parse at the
 * boundary with these functions instead of asserting a type.
 */
import type { JsonObject, JsonValue } from '../ha-client.ts';

/** Raised where Jinja would raise `UndefinedError` or `TypeError` rather than coerce. */
export class ParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ParseError';
  }
}

/**
 * The lenient mapping read: a non-mapping becomes `{}`. Not a parser: it loses
 * absent versus present-but-wrong, so prefer {@link requireObject}. It is for
 * the captured sites that spell `.get(key, {})`.
 */
export function object(value: unknown): JsonObject { return isObject(value) ? value : {}; }

/** Python `float(str)` grammar: no hex, no thousands separators, inf/nan allowed. */
const PYTHON_FLOAT = new RegExp(String.raw`^[+-]?(?:(?:\d(?:_?\d)*)?\.?(?:\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?`
  + String.raw`|(?:\d(?:_?\d)*)\.(?:\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?|inf(?:inity)?|nan)$`, 'i');
/** Python `int(str, 10)` grammar: digits only, so `"1e3"` and `"0x10"` fail here. */
const PYTHON_INT = /^[+-]?\d(?:_?\d)*$/;

/** Is this value a JSON mapping? Arrays and `null` are not, as in Jinja. */
export function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * `{{ value | int(fallback) }}`
 *
 * Jinja tries `int(value)` and then `int(float(value))`, falling back when both
 * raise. So:
 * - never returns `NaN` or `±Infinity` — `"inf" | int` is the fallback
 * - `"1e3" | int` is `1000` (via the float path), so `parseInt` is wrong here
 * - `"0x10" | int` is the fallback, while JavaScript's `Number("0x10")` is `16`
 * - `none`, arrays and objects take the fallback; `true` is `1`, `false` is `0`
 * - floats truncate toward zero, so `5.7 | int` is `5`
 */
export function jinjaInt(value: JsonValue | undefined, fallback = 0): number {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : fallback;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (PYTHON_INT.test(trimmed)) return Number(trimmed.replace(/_/g, ''));
  const parsed = pythonFloat(trimmed);
  return parsed !== undefined && Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
}

function pythonFloat(text: string): number | undefined {
  const trimmed = text.trim();
  if (!PYTHON_FLOAT.test(trimmed)) return undefined;
  const bare = trimmed.replace(/_/g, '');
  if (/inf(inity)?$/i.test(bare)) return bare.startsWith('-') ? -Infinity : Infinity;
  if (/nan$/i.test(bare)) return NaN;
  return Number(bare);
}

/**
 * `{{ value | float(fallback) }}`
 *
 * Python's `float(value)`, falling back only on `TypeError`/`ValueError`.
 * Unlike {@link jinjaInt} it can return `±Infinity` or `NaN`, because
 * `float("inf")` and `float("nan")` succeed in Python.
 */
export function jinjaFloat(value: JsonValue | undefined, fallback = 0): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value !== 'string') return fallback;
  const parsed = pythonFloat(value);
  return parsed === undefined ? fallback : parsed;
}

/**
 * `{{ value | string }}`: Python's `str()`, so `none` is `"None"` and booleans
 * `"True"`/`"False"`. For scalars only: Python's float repr keeps the decimal
 * point (`str(5.0)` is `"5.0"`) and its containers use single quotes, and
 * neither is reproduced.
 */
export function jinjaString(value: JsonValue | undefined): string {
  if (value === null || value === undefined) return 'None';
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return JSON.stringify(value) ?? 'None';
}

/**
 * Jinja's `value or fallback` over a read that may be absent: an absent or
 * Jinja-falsy value (see {@link jinjaTruthy}) takes the fallback, a truthy one
 * is returned as it is for the caller's own typed read.
 */
export function jinjaOr(value: JsonValue | undefined, fallback: JsonValue): JsonValue {
  return value !== undefined && jinjaTruthy(value) ? value : fallback;
}

/**
 * `{{ true if value else false }}`: Python truthiness. Unlike JavaScript, `[]`
 * and `{}` are falsy and `NaN` is truthy, so `if (someArray)` does not
 * reproduce a Jinja `{% if %}`.
 */
export function jinjaTruthy(value: JsonValue | undefined): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isNaN(value) ? true : value !== 0;
  if (typeof value === 'string') return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return Object.keys(value).length > 0;
}

/**
 * `{{ value | list }}` -- Python's `list(value)`: a list is itself, a string
 * its characters, a mapping its keys. Anything else is not iterable and raises
 * (with `context`), as the filter does; `none` included, which is why the
 * captured sites spell `(value or default) | list` (see {@link jinjaOr}).
 */
export function jinjaList(value: JsonValue | undefined, context = 'value'): JsonValue[] {
  if (Array.isArray(value)) return [...value];
  if (typeof value === 'string') return [...value];
  if (isObject(value)) return Object.keys(value);
  throw new ParseError(`${context} is not iterable, got ${describe(value)}`);
}

/** One error vocabulary for every boundary parser, this module's and the catalog's. */
export function describe(value: JsonValue | undefined): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (Array.isArray(value)) return `array(${value.length})`;
  if (typeof value === 'object') return 'object';
  return `${typeof value} ${JSON.stringify(value)}`;
}

/**
 * {@link parseFinite}, but a boolean is `1`/`0`, as Python's `float(True)` is.
 * Kept apart from `parseFinite`, which rejects a boolean.
 */
export function parsePythonNumeric(value: JsonValue | undefined): number | undefined {
  if (typeof value === 'boolean') return value ? 1 : 0;
  return parseFinite(value);
}

/**
 * The non-throwing half of {@link requireFinite}. Numeric strings follow
 * Python's float grammar, not JavaScript's: `Number('0x10')` is `16` while
 * `float('0x10')` raises, and `'inf'`/`'nan'` parse in Python but are not finite.
 */
export function parseFinite(value: JsonValue | undefined): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const parsed = pythonFloat(value.trim());
  return parsed !== undefined && Number.isFinite(parsed) ? parsed : undefined;
}

/** Absent or `null`, Home Assistant's "no value", is `undefined`; a present value must parse. */
export function optionalFinite(value: JsonValue | undefined, context = 'value'): number | undefined {
  return value === undefined || value === null ? undefined : requireFinite(value, context);
}

/**
 * A finite number, accepting the numeric strings Home Assistant sends for
 * values from a template or an `input_text`. No fallback, unlike
 * {@link jinjaFloat}: anything else raises, so a malformed snapshot is an error
 * instead of a wrong brightness. Non-finite raises too, though `float("inf")`
 * succeeds in Python: no lighting quantity is infinite.
 *
 * Use the `jinja*` coercions where the original template applied a filter or
 * `| default(...)`, and the `require*` helpers where it did not.
 */
export function requireFinite(value: JsonValue | undefined, context = 'value'): number {
  const parsed = parseFinite(value);
  if (parsed === undefined) throw new ParseError(`${context} must be a finite number, got ${describe(value)}`);
  return parsed;
}

export function optionalBoolean(value: JsonValue | undefined, context = 'value'): boolean | undefined {
  return value === undefined || value === null ? undefined : requireBoolean(value, context);
}

/** A real boolean. No string allow-list, no truthiness — see {@link jinjaTruthy}. */
export function requireBoolean(value: JsonValue | undefined, context = 'value'): boolean {
  if (typeof value !== 'boolean') throw new ParseError(`${context} must be true or false, got ${describe(value)}`);
  return value;
}

export function requireString(container: JsonObject, key: string, context = 'value'): string {
  const value = container[key];
  if (typeof value !== 'string') {
    throw new ParseError(`${context}.${key} must be a string, got ${describe(value)}`);
  }
  return value;
}

export function requireObject(container: JsonObject, key: string, context = 'value'): JsonObject {
  const value = container[key];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ParseError(`${context}.${key} must be an object, got ${describe(value)}`);
  }
  return value;
}

export function requireArray(container: JsonObject, key: string, context = 'value'): JsonValue[] {
  const value = container[key];
  if (!Array.isArray(value)) {
    throw new ParseError(`${context}.${key} must be an array, got ${describe(value)}`);
  }
  return value;
}

export function requireRange(container: JsonObject, key: string, low: number, high: number, context = 'value'): number {
  const value = requireNumber(container, key, context);
  if (value < low || value > high) {
    throw new ParseError(`${context}.${key} must be within [${low}, ${high}], got ${value}`);
  }
  return value;
}

export function requireNumber(container: JsonObject, key: string, context = 'value'): number {
  const value = container[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ParseError(`${context}.${key} must be a finite number, got ${describe(value)}`);
  }
  return value;
}

/** A parse deferred to its first call, so a raise comes where the inline read sat. A value is kept; a raise is not. */
export function lazy<T>(parse: () => T): () => T {
  let parsed = false;
  let value: T;
  return () => {
    if (!parsed) {
      value = parse();
      parsed = true;
    }
    return value;
  };
}

/** Home Assistant's custom `| bool` filter: what it rejects raises, as the filter does. */
export function haBoolean(value: JsonValue | undefined, context: string): boolean {
  const parsed = haBooleanOf(value);
  if (parsed === undefined) throw new ParseError(`${context} is not accepted by Home Assistant's bool filter`);
  return parsed;
}

/**
 * Home Assistant's custom `| bool` filter as a lenient read: what the filter
 * accepts is its boolean, and what it rejects (where the filter raises) is
 * none. Never raises.
 */
export function haBooleanOf(value: JsonValue | undefined): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isNaN(value) ? true : value !== 0;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on', 'enable'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off', 'disable'].includes(normalized)) return false;
  }
  return undefined;
}

/** {@link haBooleanOf} for a saved value: what the filter rejects is `fallback` instead of a raise. */
export function haBooleanOr(value: JsonValue | undefined, fallback: boolean): boolean {
  const parsed = haBooleanOf(value);
  return parsed === undefined ? fallback : parsed;
}
