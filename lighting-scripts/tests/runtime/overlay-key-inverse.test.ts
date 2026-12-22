import assert from 'node:assert/strict';
import test from 'node:test';
import { parseOverlayKey } from '../../src/adapter/codecs/overlay-key.ts';
import { toRemoteSource } from '../../src/adapter/codecs/ids.ts';
import { overlayKeyText } from '../../src/adapter/codecs/overlay-key.ts';

/**
 * A remote's source is the one key payload built from outside text, so a
 * source spelling another channel key's prefix is refused where it is read.
 */

test('a remote source spelling a dashboard or native control key is refused at the edge', () => {
  for (const source of ['ui:light.ls_x', 'native:room:studio']) {
    assert.throws(() => toRemoteSource(source), /A remote source must not begin/, source);
  }
  assert.equal(toRemoteSource('remote_ieee'), 'remote_ieee');
});

test('every key the parser builds writes text that reads back as the same key', () => {
  for (const text of ['mode:sara', 'block:studio', 'channels:remote_ieee', 'channels:', 'channels:native:room:studio',
    'channels:ui:light.ls_x:studio', 'light:light.lamp', 'mode:other', '']) {
    const key = parseOverlayKey(text);
    assert.deepEqual(parseOverlayKey(overlayKeyText(key)), key, text);
  }
});
