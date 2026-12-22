import assert from 'node:assert/strict';
import test from 'node:test';
import { percentRangeOf, stepBoundsOf, stepOf } from '../../src/adapter/codecs/ids.ts';

/**
 * The lenient range readers return none for a value out of range and never
 * raise, so each read site picks its own fallback.
 */

const NOT_NUMBERS = [undefined, null, true, false, '5', [], {}, NaN, Infinity, -Infinity];

test('a step is a finite number in -20..20, anything else is none', () => {
  for (const value of [-20, -0.5, 0, 7, 20]) assert.equal(stepOf(value), value);
  for (const value of [...NOT_NUMBERS, -20.01, 21]) assert.equal(stepOf(value), undefined, String(value));
});

test('step bounds are two steps with min not above max', () => {
  assert.deepEqual(stepBoundsOf(-4, 4), { min: -4, max: 4 });
  assert.deepEqual(stepBoundsOf(3, 3), { min: 3, max: 3 });
  for (const [min, max] of [[4, -4], [-21, 4], [-4, 21], [-4, '4'], [undefined, 4], [true, 4]]) {
    assert.equal(stepBoundsOf(min, max), undefined, `${String(min)}..${String(max)}`);
  }
});

test('a percent range is two numbers in 0..100 with low not above high', () => {
  // Jinja's `is number` admits a boolean; this read does not.
  assert.deepEqual(percentRangeOf(10, 60), { low: 10, high: 60 });
  assert.deepEqual(percentRangeOf(0, 100), { low: 0, high: 100 });
  for (const [low, high] of [[60, 10], [-1, 10], [10, 101], [true, 80], [10, null], [NaN, 10]]) {
    assert.equal(percentRangeOf(low, high), undefined, `${String(low)}..${String(high)}`);
  }
});
