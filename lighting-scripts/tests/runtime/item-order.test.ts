import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixSource, ownership, scan } from '../../scripts/item-order.mjs';

/**
 * `scripts/item-order.mjs` is the TypeScript twin of `item_order_lint.rs`, a Rust lint outside this repository:
 * types first, each with its own code; a callee below a caller; a single-use
 * helper inside its caller's block; public entry points first; tables after
 * their types. These cases mirror the Rust test's where they apply.
 */

const SCRIPT = fileURLToPath(new URL('../../scripts/item-order.mjs', import.meta.url));

interface Scope { name: string; found: string[]; manual: string[] }

function found(source: string, name = 'f.ts'): string[] {
  const scopes: Scope[] = scan(name, source);
  return scopes.flatMap(scope => [...scope.found, ...scope.manual]);
}

function fixed(source: string, name = 'f.ts'): string {
  const result: { text: string; problems: string[] } = fixSource(name, source);
  assert.deepEqual(result.problems, []);
  return result.text;
}

test('rule 1 puts a type and its code before free functions', () => {
  assert.deepEqual(found('export function f() {}\ninterface S {}\nexport function sName(s: S): string { return ""; }\n'), [
    'rule 1: interface S comes after function f',
    'rule 1: function sName belongs with type S but comes after function f',
  ]);
  assert.deepEqual(found('interface S {}\ninterface T {}\nfunction sName(s: S): string { return ""; }\n'), [
    'rule 1: function sName is separated from the rest of type S',
  ]);
  assert.deepEqual(found('function sName(s: S): string { return ""; }\ninterface S {}\n'), [
    'rule 1: function sName comes before the definition of S',
  ]);
});

test('rule 1 keeps a type\'s helpers with the type', () => {
  assert.deepEqual(found('class S { m() { return help(); } }\nexport function f() {}\nfunction help() { return 1; }\n'), [
    'rule 1: function help belongs with type S but comes after function f',
  ]);
  assert.deepEqual(found('class S { m() { return help(); } }\nfunction help() { return 1; }\nexport function f() {}\n'), []);
  // An owned function's helper sits in the group too, below the owned functions.
  assert.deepEqual(found([
    'interface S { n: number }',
    'export function parseS(v: unknown): S { return { n: count(v) }; }',
    'export function sText(s: S): string { return String(s.n); }',
    'function count(v: unknown): number { return Number(v); }',
    'export function free(): void {}',
    '',
  ].join('\n')), []);
});

test('an owned function sits with its type even when free functions below call it', () => {
  assert.deepEqual(found([
    'interface S { n: number }',
    'export function parseS(v: unknown): S { return { n: Number(v) }; }',
    'export function run(): number { return parseS(1).n; }',
    '',
  ].join('\n')), []);
});

test('a function is owned by the one file-local type its signature names', () => {
  assert.deepEqual(ownership('f.ts', [
    'import type { Json } from "./json.ts";',
    'interface A { a: number }',
    'interface B { b: number }',
    'export function parseA(v: Json): A { return { a: 1 }; }',
    'function aText(a: A): string { const b: B = { b: 1 }; return String(a.a + b.b); }',
    'export function both(a: A): B { return { b: a.a }; }',
    'export function neither(v: Json): string { return String(v); }',
    '',
  ].join('\n')), { parseA: 'A', aText: 'A', both: undefined, neither: undefined });
});

test('rule 2 puts a callee below a caller', () => {
  assert.deepEqual(found('function helper() {}\nexport function mainOne() { helper(); }\n'), [
    'rule 2: function helper comes before every caller (function mainOne)',
  ]);
  // A diamond: one caller above is enough.
  assert.deepEqual(found('export function a() { c(); }\nfunction c() {}\nexport function b() { c(); }\n'), []);
  // Mutual recursion is not an ordering constraint.
  assert.deepEqual(found('export function a() { b(); }\nfunction b() { a(); }\n'), []);
});

test('a call cycle reached from outside has no entry point of its own', () => {
  assert.deepEqual(found('export function a() { b(); }\nfunction b() { c(); }\nfunction c() { b(); }\nexport function d() {}\n'), []);
  assert.deepEqual(found('function c() { b(); }\nexport function a() { b(); }\nfunction b() { c(); }\n'), [
    'rule 2: function c comes before every caller (function b)',
  ]);
});

test('a function only a fixed item calls is placed after the other roots, below its caller', () => {
  assert.equal(fixed([
    'function helper() { return 1; }',
    'export function api() { return 2; }',
    'export const run = () => helper();',
    'function tail() {}',
    '',
  ].join('\n')), [
    'export function api() { return 2; }',
    'function tail() {}',
    'export const run = () => helper();',
    'function helper() { return 1; }',
    '',
  ].join('\n'));
});

test('rule 3 lays a tree out depth first', () => {
  assert.deepEqual(found('export function a() { x(); }\nexport function b() {}\nfunction x() {}\n'), [
    'rule 3: function x is called only by function a, but function b sits between them',
  ]);
  assert.deepEqual(found('export function a() { x(); }\nfunction x() { y(); }\nfunction y() {}\nexport function b() {}\n'), []);
});

test('rule 4 puts public entry points first', () => {
  assert.deepEqual(found('function unused() {}\nexport function api() {}\n'), [
    'rule 4: public function api comes after function unused, which nothing here calls',
  ]);
  assert.deepEqual(found('function unused() {}\nfunction api() {}\nexport { api };\n'), [
    'rule 4: public function api comes after function unused, which nothing here calls',
  ]);
  assert.deepEqual(found('function unused() {}\nexport default function api() {}\n'), [
    'rule 4: public function api comes after function unused, which nothing here calls',
  ]);
  assert.deepEqual(found('export function api() {}\nfunction unused() {}\n'), []);
});

test('rule 5 puts a type before a fixed item that names it', () => {
  assert.deepEqual(found('const C: S = { n: 1 };\ninterface S { n: number }\n'), [
    'rule 5: const C names type S before its definition',
  ]);
  assert.deepEqual(found('interface S { n: number }\nconst C: S = { n: 1 };\n'), []);
  assert.deepEqual(found('import type * as other from "./other.ts";\nconst C: other.S = { n: 1 };\ninterface S { n: number }\n'), []);
});

test('a type derived from a value is pinned below that value', () => {
  assert.deepEqual(found([
    'const BLOCKS = ["day", "night"] as const;',
    'type Block = (typeof BLOCKS)[number];',
    'const DEFAULT: Block = "night";',
    'export function blockText(block: Block): string { return block; }',
    '',
  ].join('\n')), []);
  assert.deepEqual(found('type Block = (typeof BLOCKS)[number];\nconst BLOCKS = ["day"] as const;\n'), [
    'rule 5: type Block reads const BLOCKS before its definition',
  ]);
});

test('the fix leaves a fixed item for a person to place', () => {
  const [scope]: Scope[] = scan('f.ts', 'const C: S = { n: 1 };\ninterface S { n: number }\n');
  assert.deepEqual(scope?.found, []);
  assert.deepEqual(scope?.manual, ['rule 5: const C names type S before its definition']);
});

test('the rules hold inside a class body', () => {
  assert.deepEqual(found('class S {\n  private helper() {}\n  run() { this.helper(); }\n}\n'), [
    'rule 2: method helper comes before every caller (method run)',
  ]);
  assert.deepEqual(found('class S {\n  private static helper() {}\n  run() { S.helper(); }\n}\n'), [
    'rule 2: method helper comes before every caller (method run)',
  ]);
  assert.deepEqual(found('class S {\n  private helper(n: number) { return n; }\n  run(xs: number[]) { return xs.map(this.helper); }\n}\n'), [
    'rule 2: method helper comes before every caller (method run)',
  ]);
  // The constructor is a public entry point.
  assert.deepEqual(found('class S {\n  private unused() {}\n  constructor() {}\n}\n'), [
    'rule 4: public constructor comes after method unused, which nothing here calls',
  ]);
});

test('a variable named like a function is not a call', () => {
  assert.deepEqual(found('export function request() {}\nexport function a(request: number): number { const x = request; return x; }\n'), []);
});

test('a field initialised by a function, and a function passed as a callback, are calls', () => {
  assert.deepEqual(found('function port(): number { return 1; }\nexport function a() { return { port: port() }; }\n'), [
    'rule 2: function port comes before every caller (function a)',
  ]);
  assert.deepEqual(found('function port(): number { return 1; }\nexport function a() { return { port }; }\n'), [
    'rule 2: function port comes before every caller (function a)',
  ]);
  assert.deepEqual(found('function double(n: number) { return 2 * n; }\nexport function a(xs: number[]) { return xs.map(double); }\n'), [
    'rule 2: function double comes before every caller (function a)',
  ]);
});

test('a fixed arrow function is a caller', () => {
  assert.deepEqual(found('function helper() { return 1; }\nexport const run = () => helper();\n'), [
    'rule 2: function helper comes before every caller (const run)',
  ]);
  assert.deepEqual(found('export const run = () => helper();\nfunction helper() { return 1; }\n'), []);
});

test('the fix moves items with their comments', () => {
  const source = 'import { b } from "./b.ts";\n\n// Helper.\nfunction helper() {}\n\nconst C = 1;\n\n/** Entry. */\nexport function run() {\n  helper();\n}\n';
  assert.equal(fixed(source),
    'import { b } from "./b.ts";\n\n/** Entry. */\nexport function run() {\n  helper();\n}\n\nconst C = 1;\n\n// Helper.\nfunction helper() {}\n');
});

test('a file\'s top comment stays at the top', () => {
  assert.equal(fixed('/** The file. */\n\nfunction helper() {}\nexport function run() { helper(); }\n'),
    '/** The file. */\n\nexport function run() { helper(); }\nfunction helper() {}\n');
});

test('the fix lays out types, their code, then free functions depth first', () => {
  // The same canonical order as the Rust fixer's.
  const source = [
    'export function run(): void { bind(); log(); }',
    'function log(): void {}',
    'function bind(): void {}',
    'export interface Session { id: string }',
    'export function sessionText(s: Session): string { return quote(s.id); }',
    'function quote(text: string): string { return text; }',
    'export function parseSession(v: unknown): Session { return { id: String(v) }; }',
    '',
  ].join('\n');
  assert.equal(fixed(source), [
    'export interface Session { id: string }',
    'export function sessionText(s: Session): string { return quote(s.id); }',
    'export function parseSession(v: unknown): Session { return { id: String(v) }; }',
    'function quote(text: string): string { return text; }',
    'export function run(): void { bind(); log(); }',
    'function bind(): void {}',
    'function log(): void {}',
    '',
  ].join('\n'));
});

test('overloads and a get/set pair move as one unit', () => {
  assert.equal(fixed([
    'function helper(n: number): number;',
    'function helper(n: string): string;',
    'function helper(n: number | string) { return n; }',
    'export function run() { helper(1); }',
    '',
  ].join('\n')), [
    'export function run() { helper(1); }',
    'function helper(n: number): number;',
    'function helper(n: string): string;',
    'function helper(n: number | string) { return n; }',
    '',
  ].join('\n'));
  assert.equal(fixed([
    'class S {',
    '  private n = 0;',
    '  private get value() { return this.n; }',
    '  private set value(v: number) { this.n = v; }',
    '  run() { this.value = this.value + 1; }',
    '}',
    '',
  ].join('\n')), [
    'class S {',
    '  private n = 0;',
    '  run() { this.value = this.value + 1; }',
    '  private get value() { return this.n; }',
    '  private set value(v: number) { this.n = v; }',
    '}',
    '',
  ].join('\n'));
});

test('a scope that already passes is left alone', () => {
  const source = 'export function a() { c(); }\nfunction c() {}\nexport function b() { c(); }\n';
  assert.equal(fixed(source), source);
});

test('two items on one line are reported, never rewritten', () => {
  const source = 'function helper() {} export function run() { helper(); }\n';
  const result: { text: string; problems: string[] } = fixSource('f.ts', source);
  assert.equal(result.text, source);
  assert.deepEqual(result.problems, ['f.ts: two items share line 1']);
});

test('the fix never moves a class below a statement that uses it at load time', () => {
  const source = 'interface B { n: number }\nclass A {}\nconst a = new A();\nfunction bText(b: B): string { return String(b.n); }\n';
  const result: { text: string; problems: string[] } = fixSource('f.ts', source);
  assert.equal(result.text, source);
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0] ?? '', /f\.ts: .*load order/);
});

/** A temporary directory with each of `files` written at its relative path. */
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'item-order-'));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
}

function cli(root: string, ...args: string[]): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, [SCRIPT, '--root', root, ...args], { encoding: 'utf8' });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

test('the lint fails on a tree out of order, names the site, and skips fixture directories', () => {
  const root = tree({
    'src/a.ts': 'function helper() {}\nexport function run() { helper(); }\n',
    'src/fixtures/b.ts': 'function helper() {}\nexport function run() { helper(); }\n',
    'scripts/c.mjs': 'function helper() {}\nfunction run() { helper(); }\nrun();\n',
  });
  try {
    const { status, output } = cli(root);
    assert.equal(status, 1);
    assert.match(output, /src\/a\.ts: rule 2: function helper comes before every caller \(function run\)/);
    assert.match(output, /scripts\/c\.mjs: rule 2: function helper comes before every caller \(function run\)/);
    assert.doesNotMatch(output, /fixtures/);
  } finally {
    rmSync(root, { recursive: true });
  }
});

const BEFORE = 'function helper() {}\n\n/** Entry. */\nexport function run() { helper(); }\n\nclass S {\n  private h() {}\n  m() { this.h(); }\n}\n';

test('the fixer is idempotent and its output passes the lint', () => {
  const root = tree({
    'src/a.ts': BEFORE,
  });
  try {
    assert.equal(cli(root, '--fix').status, 0);
    const once = readFileSync(join(root, 'src/a.ts'), 'utf8');
    assert.notEqual(once, BEFORE);
    assert.equal(cli(root, '--fix').status, 0);
    assert.equal(readFileSync(join(root, 'src/a.ts'), 'utf8'), once);
    assert.equal(cli(root).status, 0);
  } finally {
    rmSync(root, { recursive: true });
  }
});
