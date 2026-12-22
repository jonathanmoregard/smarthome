import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** `scripts/json-edges.mjs` counts JSON types in src/domain, and in src/adapter outside its edges. */

const SCRIPT = fileURLToPath(new URL('../../scripts/json-edges.mjs', import.meta.url));
const ROOT = fileURLToPath(new URL('./fixtures/json-edges/', import.meta.url));

test('json-edges reads src/domain recursively: a JSON type under src/domain/types counts', () => {
  const result = spawnSync(process.execPath, [SCRIPT, '--root', ROOT], { encoding: 'utf8' });
  assert.equal(result.status, 1, result.stdout);
  // Two: the import names `JsonValue`, and so does the field.
  assert.match(result.stdout, /^domain\/types\/bag\.ts\s+2\s/m);
  assert.match(result.stderr, /JsonObject\/Value: 2 exceeds the ceiling of 0/);
});

test('json-edges counts the adapter outside its edges: codecs/, encode.ts and ha-client.ts are not counted', () => {
  const root = fileURLToPath(new URL('./fixtures/json-edges-adapter/', import.meta.url));
  const result = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /^adapter\/loop\.ts\s+2\s/m);
  assert.doesNotMatch(result.stdout, /codecs|encode|ha-client/);
  assert.match(result.stderr, /JsonObject\/Value: 2 exceeds the ceiling of 0/);
});
