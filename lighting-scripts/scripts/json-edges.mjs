// Guard: JSON belongs at the edges, not in the domain. `JsonObject`/`JsonValue`
// is the input to parsing, never the result, and `interface X extends JsonObject`
// inherits the index signature, so arbitrary keys and invalid states stay legal.
//
// The edges are not counted: src/adapter/codecs, src/adapter/encode.ts,
// src/adapter/ha-client.ts and the host files outside src/adapter.
// Ceilings ratchet down only; never raise one to make a build pass.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// `--root <dir>` reads another project (a test fixture); the default is this one.
const rootFlag = process.argv.indexOf('--root');
const ROOT = rootFlag === -1 ? fileURLToPath(new URL('../', import.meta.url)) : process.argv[rootFlag + 1];
const SRC = join(ROOT, 'src');
/** Adapter files that hold JSON by design; `codecs/` is skipped because the adapter is read non-recursively. */
const ADAPTER_EDGES = new Set(['encode.ts', 'ha-client.ts']);

/**
 * `parseHelpers` catches a domain file that names no JSON type yet parses
 * untyped JSON by handing it to a strict or Jinja-coercing parse helper.
 * `jinjaTruthy` is a truth test, not a parse, so it is not counted.
 */
const CEILINGS = {
  jsonTypes: 0,
  validatedBags: 0,
  lenientAccessors: 0,
  rawJsonReturns: 0,
  parseHelpers: 0,
};

/** Comments may name these types without being counted. */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const PATTERNS = {
  jsonTypes: /\bJson(?:Object|Value)\b/g,
  validatedBags: /\binterface\s+\w+\s+extends\s+Json(?:Object|Value)\b/g,
  lenientAccessors: /(?<![A-Za-z0-9_$.])(?:object|values|list|num|jinjaMappingGet|String)\s*\(/g,
  rawJsonReturns: /\)\s*:\s*Json(?:Object|Value)\b/g,
  parseHelpers: /(?<![A-Za-z0-9_$.])(?:require(?:Object|Number|String|Array|Boolean|Finite|Range|Rgb)|jinja(?:Int|Float|String)|parseFinite|parsePythonNumeric|optional(?:Finite|Boolean)|anchor)\s*\(/g,
};

const count = (text, pattern) => (text.match(pattern) ?? []).length;

// Recursive: src/domain/types is domain too.
const listed = async (dir, recursive) => {
  try {
    return (await readdir(join(SRC, dir), { recursive })).filter(name => name.endsWith('.ts')).map(name => `${dir}/${name}`);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
};
const files = [
  ...await listed('domain', true),
  ...(await listed('adapter', false)).filter(name => !ADAPTER_EDGES.has(name.slice('adapter/'.length))),
].sort();
const totals = Object.fromEntries(Object.keys(PATTERNS).map(key => [key, 0]));
const rows = [];

for (const name of files) {
  const text = stripComments(await readFile(join(SRC, name), 'utf8'));
  const row = { name };
  for (const [key, pattern] of Object.entries(PATTERNS)) {
    row[key] = count(text, pattern);
    totals[key] += row[key];
  }
  rows.push(row);
}

const COLUMNS = [
  ['jsonTypes', 'JsonObject/Value'],
  ['validatedBags', 'extends Json'],
  ['lenientAccessors', 'lenient calls'],
  ['rawJsonReturns', 'raw JSON returns'],
  ['parseHelpers', 'parse helpers'],
];

rows.sort((a, b) => b.jsonTypes - a.jsonTypes);
const width = Math.max(...files.map(name => name.length), 8);
console.log('src/domain and src/adapter outside its edges — JSON at the edges\n');
console.log(`${'file'.padEnd(width)}  ${COLUMNS.map(([, label]) => label.padStart(16)).join('  ')}`);
for (const row of rows) {
  if (!COLUMNS.some(([key]) => row[key] > 0)) continue;
  console.log(`${row.name.padEnd(width)}  ${COLUMNS.map(([key]) => String(row[key]).padStart(16)).join('  ')}`);
}
console.log(`${'TOTAL'.padEnd(width)}  ${COLUMNS.map(([key]) => String(totals[key]).padStart(16)).join('  ')}`);
console.log(`${'ceiling'.padEnd(width)}  ${COLUMNS.map(([key]) => String(CEILINGS[key]).padStart(16)).join('  ')}`);

const over = COLUMNS.filter(([key]) => totals[key] > CEILINGS[key]);
const slack = COLUMNS.filter(([key]) => totals[key] < CEILINGS[key]);

if (over.length > 0) {
  console.error('\nFAIL: JSON moved back into the domain.');
  for (const [key, label] of over) {
    console.error(`  ${label}: ${totals[key]} exceeds the ceiling of ${CEILINGS[key]}`);
  }
  console.error('Parse at the edge and hand the domain a real type. Do not raise the ceiling.');
  process.exit(1);
}

// A fall fails too, until the ceiling is lowered: a ceiling is a house-wide
// total, so slack from a fall in one file would absorb a later rise in another.
if (slack.length > 0) {
  console.error('\nFAIL: a count fell below its ceiling. Progress made: lower these ceilings in scripts/json-edges.mjs to the new count:');
  for (const [key, label] of slack) {
    console.error(`  ${label}: ${CEILINGS[key]} -> ${totals[key]}`);
  }
  process.exit(1);
}
console.log('\nOK: every count sits exactly at its ceiling.');
