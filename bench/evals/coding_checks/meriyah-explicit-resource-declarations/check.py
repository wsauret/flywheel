"""Supplementary check for meriyah-explicit-resource-declarations. Runs in the pinned image after the patch is applied:
    python3 -I check.py        (cwd-independent, offline, no sockets)
Writes /logs/verifier/check.json: {"result": "pass"|"fail"|"error", "cases": {title: "ok"|message}}.
A patch whose sources do not load gets the single failed case `builds`. Quoted text is from instruction.md.
Cases whose title starts with "disputed" record behavior that the instruction leaves open. They never decide the result."""
import json,subprocess
from pathlib import Path
TEST=r"""
import { it } from 'vitest';
import { parse } from '../../src/meriyah';

type Source = 'script' | 'module';
const read = (sourceType: Source, code: string, next = true): any => {
  try {
    return parse(code, { sourceType, next });
  } catch (error: any) {
    return String(error.message);
  }
};
// Every declaration in source order, as `kind names`.
const kinds = (node: any): string[] => {
  if (typeof node === 'string') return [node];
  if (!node || typeof node !== 'object') return [];
  const own = node.type === 'VariableDeclaration' ? [`${node.kind} ${node.declarations.map((d: any) => d.id.name)}`] : [];
  return [...own, ...Object.values(node).flatMap((v) => (v && typeof v === 'object' ? kinds(v) : []))];
};
// A failure names each wrong input and what the parser made of it.
const none = (wrong: string[]) => { if (wrong.length) throw new Error(wrong.join(' ## ')); };
const outcome = (r: any) => (typeof r === 'string' ? r.split('\n')[0] : `parsed [${kinds(r).join('; ')}]`);
const declares = (rows: [Source, string, string][]) =>
  none(rows.filter(([s, code, want]) => kinds(read(s, code)).join('; ') !== want).map(([s, code]) => `${s} ${JSON.stringify(code)}: ${outcome(read(s, code))}`));
const rejects = (message: RegExp, rows: [Source, string][], next = true) =>
  none(rows.map(([s, code]) => [s, code, read(s, code, next)]).filter(([, , r]) => typeof r !== 'string' || !message.test(r)).map(([s, code, r]) => `${s} ${JSON.stringify(code)}: ${outcome(r)}`));
// `using` is an ordinary identifier: the tree equals the tree of the same code with another name.
const identifier = (rows: [Source, string][]) =>
  none(rows.filter(([s, code]) => {
    const [tree, other] = [read(s, code), read(s, code.replaceAll('using', 'other'))];
    return typeof tree === 'string' || JSON.stringify(tree).replaceAll('"using"', '"other"') !== JSON.stringify(other);
  }).map(([s, code]) => `${s} ${JSON.stringify(code)}: ${outcome(read(s, code))}`));

// "Script global scope". Only the global scope of a script is closed to `using`; its nested scopes are not.
it('using: nested scopes of a script', () =>
  declares([
    ['script', '{ using x = r(); }', 'using x'],
    ['script', 'if (a) { using x = r(); }', 'using x'],
    ['script', 'try { } finally { { using x = r(), y = x; } }', 'using x,y'],
    ['script', '(() => { using x = r(); });', 'using x'],
    ['script', '({ m() { using x = r(); } });', 'using x'],
    ['script', 'class C { static { using x = r(); } }', 'using x'],
  ]));

// "requires no LineTerminator between `using` and the binding identifier". A comment on the line is not a line break.
it('using: any binding identifier on the same line', () =>
  declares([
    ['module', 'using /* c */ x = r();', 'using x'],
    ['module', 'using x\n= r()\nfoo();', 'using x'],
    ['module', 'using of = r();', 'using of'],
    ['module', 'using async = r();', 'using async'],
    ['module', 'await using /* c */ of = r();', 'await using of'],
  ]));

// "`await using` is valid in async contexts or module top-level."
it('await using: async contexts of a script', () =>
  declares([
    ['script', 'async function f() { await using x = r(); }', 'await using x'],
    ['script', 'async function f() { if (a) { await using x = r(); } }', 'await using x'],
    ['script', '(async () => { await using x = r(); });', 'await using x'],
    ['script', '({ async m() { await using x = r(); } });', 'await using x'],
    ['script', 'function g() { return async function* () { await using x = r(); }; }', 'await using x'],
  ]));
it('await using: blocks at module top level and async code in a static block', () =>
  declares([
    ['module', '{ await using x = r(); }', 'await using x'],
    ['module', 'try { await using x = r(); } catch { }', 'await using x'],
    ['module', 'class C { static { (async () => { await using x = r(); }); } }', 'await using x'],
  ]));

// "Await using outside async/module: "only allowed inside async"". An enclosing async function does not reach into a
// nested sync function.
it('await using: rejected in sync code', () =>
  rejects(/only allowed inside async/, [
    ['script', '{ await using x = r(); }'],
    ['script', 'async function f() { function g() { await using x = r(); } }'],
    ['script', 'async function f() { () => { await using x = r(); }; }'],
    ['module', 'async function f() { ({ m() { await using x = r(); } }); }'],
  ]));
// "`await using` requires an async or module-level context". The original tests also accept the general await message here.
it('await using: rejected in for-of heads of sync code', () =>
  rejects(/only allowed inside async|Await is only valid in async/, [
    ['script', 'for (await using x of y) { }'],
    ['script', 'function f() { for (await using x of y) { } }'],
    ['module', 'async function f() { () => { for (await using x of y) { } }; }'],
  ]));
// A class static block is neither an async context nor module top level. The parser already has its own message for it.
it('await using: rejected in a class static block', () =>
  rejects(/only allowed inside async|cannot use "await" in static blocks/, [
    ['script', 'class C { static { await using x = r(); } }'],
    ['module', 'class C { static { await using x = r(); } }'],
    ['module', 'async function f() { class C { static { await using x = r(); } } }'],
  ]));

// "For-of and for-await-of accept both `using` and `await using` in their heads; `using` may appear in any scope".
it('for-of heads: scripts and nested statements', () =>
  declares([
    ['script', '{ for (using x of y) { } }', 'using x'],
    ['script', 'if (a) for (using x of y) ;', 'using x'],
    ['script', 'l: for (using /* c */ x of y) continue l;', 'using x'],
    ['script', 'async function f() { for (await using x of y) { } }', 'await using x'],
    ['script', 'async function f() { for await (using x of y) { } }', 'using x'],
    ['script', 'async function f() { for await (await using x of y) { } }', 'await using x'],
    ['module', 'for await (using x of y) { }', 'using x'],
  ]));

// "Missing initializer", "For-in loop" and "Destructuring pattern".
it('errors: missing initializer', () =>
  rejects(/must have an initializer/, [
    ['module', 'using x;'],
    ['module', 'await using x;'],
    ['module', 'await using x = r(), y;'],
    ['script', 'function f() { using x\n}'],
  ]));
it('errors: for-in', () =>
  rejects(/not allowed in for-in/, [
    ['script', 'for (using x in y) { }'],
    ['script', 'function f() { for (using x in y) { } }'],
    ['module', 'for (await using x in y) { }'],
  ]));
it('errors: destructuring in a later declarator and in a for-of head', () =>
  rejects(/cannot have destructuring/, [
    ['module', 'using x = r(), { y } = x;'],
    ['module', 'using x = r(), [y] = x;'],
    ['module', 'await using x = r(), [y] = x;'],
    ['module', 'for (using { x } of y) { }'],
    ['module', 'for (await using { x } of y) { }'],
  ]));

// "if a line break appears, `using` is treated as an identifier"
it('line break: using is an identifier in a statement', () =>
  identifier([
    ['script', 'using\nx = 1;'],
    ['script', '{ using\nx }'],
    ['module', 'using // c\nx = 1;'],
    ['module', 'using /*\n*/ x = 1;'],
  ]));
it('line break: using is an identifier after await', () =>
  identifier([
    ['module', 'await using\nx = 1;'],
    ['script', 'async function f() { await using\nx }'],
    ['module', 'await using\n.x;'],
    ['module', 'await using\n(x);'],
  ]));
it('line break: using is an identifier in a loop head', () =>
  identifier([
    ['script', 'for (using\nof xs) { }'],
    ['module', 'for (using\nin xs) { }'],
    ['module', 'for (using\n.x of xs) { }'],
  ]));
// "Script global scope" is an error of declarations. The original tests read the same statements as identifiers in modules.
it('identifier: using without a binding at script top level', () =>
  identifier([
    ['script', 'using;'],
    ['script', 'using = 5;'],
    ['script', 'using(x);'],
    ['script', 'using.x;'],
  ]));

// "Add `using` and `await using` declarations when `next: true`."
it('next: declarations stay syntax errors without the option', () =>
  rejects(/./, [
    ['module', 'using x = r();'],
    ['script', '{ using x = r(); }'],
    ['module', 'await using x = r();'],
    ['script', 'for (using x of y) { }'],
    ['module', 'for (await using x of y) { }'],
  ], false));

// Behavior that the instruction does not state.
it('disputed: a loop over a variable named using still parses', () => identifier([['script', 'for (using of xs) { }']]));
it('disputed: await of a regular expression literal still parses', () =>
  identifier([['module', 'await /a/;'], ['module', "await /'/.test(x);"], ['module', 'await /\\d+/.exec(x);']]));
// V8, Babel and TypeScript accept this head. Acorn rejects it.
it('disputed: a binding named of after await using in a for-of head', () =>
  declares([['module', 'for (await using of of xs) { }', 'await using of']]));
it('disputed: the message for an array pattern after await using', () =>
  rejects(/cannot have destructuring/, [['module', 'await using [x] = y;'], ['module', 'await using [] = y;']]));
"""
CASES=TEST.count("\nit('")
app=Path('/app');spec=app/'test/parser/supplementary-check.ts';out=Path('/logs/verifier/vitest.json')
spec.write_text(TEST)
try:
    # The long test timeout only stops a hang; no assertion depends on time.
    r=subprocess.run(['node_modules/.bin/vitest','run','test/parser/'+spec.name,'--coverage.enabled=false','--testTimeout=60000','--reporter=json',f'--outputFile={out}'],cwd=app,capture_output=True,text=True)
finally:spec.unlink()
try:suites=json.loads(out.read_bytes())['testResults']
except (OSError,ValueError,KeyError):suites=[]
cases={t['title']:'ok' if t['status']=='passed' else (t['failureMessages'] or ['?'])[0][:600] for f in suites for t in f['assertionResults']}
if not cases and suites and suites[0]['message']:v={'result':'fail','cases':{'builds':suites[0]['message'][:2000]}}
elif len(cases)!=CASES:v={'result':'error','cases':cases,'output':(r.stdout+r.stderr)[-800:]}
else:v={'result':'pass' if all(m=='ok' for t,m in cases.items() if not t.startswith('disputed')) else 'fail','cases':cases}
Path('/logs/verifier/check.json').write_text(json.dumps(v,indent=1))
