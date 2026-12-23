"""Supplementary check for koota-query-predicates. Runs in the pinned image after the patch is applied:
    python3 -I check.py        (cwd-independent, offline, no sockets)
Writes /logs/verifier/check.json: {"result": "pass"|"fail"|"error", "cases": {title: "ok"|message}}.
A patch whose sources do not load gets the single failed case `builds`. Quoted text is from instruction.md."""
import json,subprocess
from pathlib import Path
TEST=r"""
import { afterEach, expect, it } from 'vitest';
import * as koota from '../src';

const { createAdded, createChanged, createPredicate, createRemoved, createWorld, Not, relation, trait } = koota as any;

const Health = trait({ hp: 100 });
const Position = trait({ x: 0, y: 0 });
const opened: any[] = [];
const open = () => { const w = createWorld(); w.init(); opened.push(w); return w; };
afterEach(() => { while (opened.length) opened.pop().destroy(); });
const high = () => createPredicate([Health], ([h]: any) => h.hp > 50);
const ids = (r: any) => [...r].sort((a: number, b: number) => a - b);

// "Dependency changes during `updateEach` defer re-evaluation until iteration ends."
it('defer: results unchanged mid-updateEach', () => {
    const w = open(); const P = high();
    w.spawn(Health({ hp: 80 }), Position); w.spawn(Health({ hp: 70 }), Position);
    expect(w.query(P).length).toBe(2);
    const mid: number[] = [];
    w.query(Position, P).updateEach((_: any, e: any) => { e.set(Health, { hp: 10 }); mid.push(w.query(P).length); });
    expect(mid).toEqual([2, 2]);
    expect(w.query(P).length).toBe(0);
});
it('defer: false to true unchanged mid-updateEach', () => {
    const w = open(); const P = high();
    w.spawn(Health({ hp: 10 }), Position); w.spawn(Health({ hp: 10 }), Position);
    expect(w.query(P).length).toBe(0);
    const mid: number[] = [];
    w.query(Position).updateEach((_: any, e: any) => { e.set(Health, { hp: 90 }); mid.push(w.query(P).length); });
    expect(mid).toEqual([0, 0]);
    expect(w.query(P).length).toBe(2);
});
it('updateEach: Changed reports the deferred transition once', () => {
    const w = open(); const C = createChanged(); const P = high();
    const e = w.spawn(Health({ hp: 80 }), Position); w.query(C(P));
    w.query(Position).updateEach((_: any, x: any) => { x.set(Health, { hp: 10 }); });
    expect(ids(w.query(C(P)))).toEqual([e]);
    expect(w.query(C(P)).length).toBe(0);
});

// "`Changed(predicate)` matches any truthiness transition." An entity without the dependency does not satisfy the
// predicate, because "`Not(predicate)` matches entities missing any dependency or where predicate returns false".
it('Changed: set without a truthiness transition does not match', () => {
    const w = open(); const C = createChanged(); const P = high();
    const e = w.spawn(Health({ hp: 80 })); const f = w.spawn(Health({ hp: 10 })); w.query(C(P));
    e.set(Health, { hp: 90 }); f.set(Health, { hp: 20 });
    expect(w.query(C(P)).length).toBe(0);
});
it('Changed: true to false and false to true both match on a primed query', () => {
    const w = open(); const C = createChanged(); const P = high();
    const e = w.spawn(Health({ hp: 80 })); const f = w.spawn(Health({ hp: 10 })); w.query(C(P));
    e.set(Health, { hp: 10 }); f.set(Health, { hp: 90 });
    expect(ids(w.query(C(P)))).toEqual(ids([e, f]));
});
it('Changed: dependency removal of a true entity matches', () => {
    const w = open(); const C = createChanged(); const P = high();
    const e = w.spawn(Health({ hp: 80 })); w.query(C(P)); e.remove(Health);
    expect(ids(w.query(C(P)))).toEqual([e]);
});
it('Changed: dependency add that makes it true matches', () => {
    const w = open(); const C = createChanged(); const P = high();
    const e = w.spawn(Position); w.query(C(P)); e.add(Health({ hp: 80 }));
    expect(ids(w.query(C(P)))).toEqual([e]);
});

// "`Added(predicate)` matches entities satisfying the predicate not present in the previous result."
it('Added: false to true through set matches', () => {
    const w = open(); const A = createAdded(); const P = high();
    const e = w.spawn(Health({ hp: 10 }));
    expect(w.query(A(P)).length).toBe(0);
    e.set(Health, { hp: 80 });
    expect(ids(w.query(A(P)))).toEqual([e]);
    expect(w.query(A(P)).length).toBe(0);
});
it('Added: set that stays true does not match again', () => {
    const w = open(); const A = createAdded(); const P = high();
    const e = w.spawn(Health({ hp: 80 })); w.query(A(P)); e.set(Health, { hp: 90 });
    expect(w.query(A(P)).length).toBe(0);
});

// "`Removed(predicate)` matches transition to false."
it('Removed: true to false through set on a primed query', () => {
    const w = open(); const R = createRemoved(); const P = high();
    const e = w.spawn(Health({ hp: 80 }));
    expect(w.query(R(P)).length).toBe(0);
    e.set(Health, { hp: 10 });
    expect(ids(w.query(R(P)))).toEqual([e]);
    expect(w.query(R(P)).length).toBe(0);
});
it('Removed: false to true and false to false do not match', () => {
    const w = open(); const R = createRemoved(); const P = high();
    const e = w.spawn(Health({ hp: 10 })); const f = w.spawn(Health({ hp: 10 })); w.query(R(P));
    e.set(Health, { hp: 80 }); f.set(Health, { hp: 20 });
    expect(w.query(R(P)).length).toBe(0);
});

// "Predicates compose with relation pairs." "Each call returns distinct instance."
it('tracker: with a required trait', () => {
    const w = open(); const C = createChanged(); const P = high();
    const e = w.spawn(Health({ hp: 80 }), Position); const f = w.spawn(Health({ hp: 80 })); w.query(Position, C(P));
    e.set(Health, { hp: 10 }); f.set(Health, { hp: 10 });
    expect(ids(w.query(Position, C(P)))).toEqual([e]);
});
it('tracker: with a relation pair', () => {
    const w = open(); const C = createChanged(); const P = high(); const ChildOf = relation(); const parent = w.spawn();
    const e = w.spawn(Health({ hp: 80 }), ChildOf(parent)); const f = w.spawn(Health({ hp: 80 })); w.query(C(P), ChildOf(parent));
    e.set(Health, { hp: 10 }); f.set(Health, { hp: 10 });
    expect(ids(w.query(C(P), ChildOf(parent)))).toEqual([e]);
});
it('tracker: two trackers of one predicate are independent', () => {
    const w = open(); const C1 = createChanged(); const C2 = createChanged(); const P = high();
    const e = w.spawn(Health({ hp: 80 })); w.query(C1(P)); w.query(C2(P)); e.set(Health, { hp: 10 });
    expect(ids(w.query(C1(P)))).toEqual([e]);
    expect(ids(w.query(C2(P)))).toEqual([e]);
});
it('tracker: one tracker over two predicates keeps them apart', () => {
    const w = open(); const A = createAdded(); const P = high();
    const Q = createPredicate([Health], ([h]: any) => h.hp < 50);
    const e = w.spawn(Health({ hp: 80 })); const f = w.spawn(Health({ hp: 10 }));
    expect(ids(w.query(A(P)))).toEqual([e]);
    expect(ids(w.query(A(Q)))).toEqual([f]);
});

// "Predicates add no data to callback tuple."
it('tuple: predicates and modifiers of predicates add no data', () => {
    const w = open(); const P = high(); const A = createAdded(); const sizes: number[] = [];
    w.spawn(Health({ hp: 80 }), Position);
    w.query(P).readEach((s: any) => sizes.push(s.length));
    w.query(Position, P).updateEach((s: any) => sizes.push(s.length));
    w.query(Position, A(P)).readEach((s: any) => sizes.push(s.length));
    expect(sizes).toEqual([0, 1, 1]);
});

// "`set` or `add` on dependency re-evaluates the predicate." "`Not(predicate)` matches entities missing any dependency".
it('Not: follows set, add and remove of a dependency', () => {
    const w = open(); const P = high(); const e = w.spawn(Position); const has = () => [...w.query(Not(P))].includes(e);
    const out = [has()];
    e.add(Health({ hp: 80 })); out.push(has());
    e.set(Health, { hp: 10 }); out.push(has());
    e.set(Health, { hp: 80 }); out.push(has());
    e.remove(Health); out.push(has());
    expect(out).toEqual([true, false, true, false, true]);
});
"""
CASES=TEST.count("\nit('")
core=Path('/app/packages/core');spec=core/'tests/supplementary-check.test.ts';out=Path('/logs/verifier/vitest.json')
spec.write_text(TEST)
try:
    # The long test timeout only stops a hang; no assertion depends on time.
    r=subprocess.run(['node_modules/.bin/vitest','run','tests/'+spec.name,'--testTimeout=60000','--reporter=json',f'--outputFile={out}'],cwd=core,capture_output=True,text=True)
finally:spec.unlink()
try:suites=json.loads(out.read_bytes())['testResults']
except (OSError,ValueError,KeyError):suites=[]
cases={t['title']:'ok' if t['status']=='passed' else (t['failureMessages'] or ['?'])[0][:220] for f in suites for t in f['assertionResults']}
if not cases and suites and suites[0]['message']:v={'result':'fail','cases':{'builds':suites[0]['message'][:2000]}}
elif len(cases)!=CASES:v={'result':'error','cases':cases,'output':(r.stdout+r.stderr)[-800:]}
else:v={'result':'pass' if all(m=='ok' for m in cases.values()) else 'fail','cases':cases}
Path('/logs/verifier/check.json').write_text(json.dumps(v,indent=1))
