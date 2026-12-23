"""Supplementary check for koota-deferred-mutation-buffer. Runs in the pinned image after the patch is applied:
    python3 -I check.py        (cwd-independent, offline, no sockets)
Writes /logs/verifier/check.json: {"result": "pass"|"fail"|"error", "cases": {title: "ok"|message}}.
A patch whose sources do not load gets the single failed case `builds`. Quoted text is from instruction.md.
`disputed` cases are reported and never scored."""
import json,subprocess
from pathlib import Path
TEST=r"""
import { afterEach, expect, it, vi } from 'vitest';
import { $internal, createWorld, relation, trait } from '../src';

const Position = trait({ x: 0, y: 0 });
const Velocity = trait({ vx: 0, vy: 0 });
const Health = trait({ value: 100 });
const Link = relation();
const Data = relation({ store: { order: 0, tag: 'none' } });
const Only = relation({ exclusive: true });
const Orphan = relation({ autoDestroy: 'orphan' });
const Holds = relation({ autoDestroy: 'target' });

const opened: any[] = [];
const open = () => {
    const w = createWorld() as any;
    opened.push(w);
    return w;
};
afterEach(() => {
    while (opened.length) opened.pop().destroy();
});

// "Execution triggers are ... non-deferred mutation on an entity with pending commands."
it('trigger: direct add commits the pending commands', () => {
    const w = open(); const e = w.spawn(Position); const seen = vi.fn(); w.onAdd(Velocity, seen);
    w.deferred.add(e, Velocity);
    expect(seen).not.toHaveBeenCalled();
    e.add(Health);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(w.query(Velocity).length).toBe(1);
});
it('trigger: direct remove commits the pending commands', () => {
    const w = open(); const e = w.spawn(Position, Health); const seen = vi.fn(); w.onAdd(Velocity, seen);
    w.deferred.add(e, Velocity);
    e.remove(Health);
    expect(seen).toHaveBeenCalledTimes(1);
});
it('trigger: direct set commits the pending commands and wins', () => {
    const w = open(); const e = w.spawn(Position); const seen = vi.fn(); w.onAdd(Velocity, seen);
    w.deferred.add(e, Velocity({ vx: 5, vy: 5 }));
    e.set(Velocity, { vx: 9, vy: 9 });
    expect(seen).toHaveBeenCalledTimes(1);
    w.deferred.flush();
    expect(e.get(Velocity)).toEqual({ vx: 9, vy: 9 });
});
it('trigger: direct destroy with pending commands leaves nothing behind', () => {
    const w = open(); const e = w.spawn(Position);
    w.deferred.add(e, Velocity);
    e.destroy();
    expect(() => w.deferred.flush()).not.toThrow();
    expect(w.has(e)).toBe(false);
    expect(w.query(Velocity).length).toBe(0);
});
it('trigger: updateEach exit flushes for every changeDetection mode', () => {
    for (const changeDetection of ['auto', 'always', 'never']) {
        const w = open(); w.spawn(Position);
        w.query(Position).updateEach((_: any, e: any) => w.deferred.add(e, Velocity), { changeDetection });
        expect(w.query(Velocity).length).toBe(1);
    }
});

// "Entity has and get return the same results they would after flush."
const same = (w: any, read: () => unknown) => {
    const before = read();
    w.deferred.flush();
    expect(before).toEqual(read());
    return before;
};
it('read: get after a partial add over an existing trait', () => {
    const w = open(); const e = w.spawn(Velocity({ vx: 1, vy: 2 }));
    w.deferred.add(e, Velocity({ vx: 7 }));
    same(w, () => e.get(Velocity));
});
it('read: get after a bare add over an existing trait', () => {
    const w = open(); const e = w.spawn(Velocity({ vx: 1, vy: 2 }));
    w.deferred.add(e, Velocity);
    same(w, () => e.get(Velocity));
});
it('read: get of a pending pair with data and with defaults', () => {
    const w = open(); const [a, b, e] = [w.spawn(), w.spawn(), w.spawn()];
    w.deferred.add(e, Data(a, { order: 4 }), Data(b));
    expect(same(w, () => [e.get(Data(a)), e.get(Data(b))])).toEqual([{ order: 4, tag: 'none' }, { order: 0, tag: 'none' }]);
});
it('read: wildcard has for a pending pair', () => {
    const w = open(); const a = w.spawn(); const e = w.spawn();
    w.deferred.add(e, Link(a));
    expect(same(w, () => e.has(Link('*')))).toBe(true);
});
it('read: wildcard has after wildcard remove', () => {
    const w = open(); const a = w.spawn(); const e = w.spawn(Link(a));
    w.deferred.remove(e, Link('*'));
    expect(same(w, () => e.has(Link('*')))).toBe(false);
});
it('read: pending add to an exclusive relation hides the old pair', () => {
    const w = open(); const [a, b] = [w.spawn(), w.spawn()]; const e = w.spawn(Only(a));
    w.deferred.add(e, Only(b));
    expect(same(w, () => [e.has(Only(a)), e.has(Only(b))])).toEqual([false, true]);
});
// Never scored: the sentence covers this literally, but no known solution does it, the reference included.
it('disputed read: cascade of a pending destroy, source and target', () => {
    const w = open(); const p = w.spawn(Position); const c = w.spawn(Position, Orphan(p));
    const item = w.spawn(Position); const box = w.spawn(Position, Holds(item));
    w.deferred.destroy(p); w.deferred.destroy(box);
    const before = [c.has(Position), item.has(Position), c.get(Position), item.get(Position)];
    w.deferred.flush();
    expect(w.has(c) || w.has(item)).toBe(false);
    expect(before).toEqual([false, false, undefined, undefined]);
});
it('read: spawned entity with a pending add and remove', () => {
    const w = open(); const e = w.deferred.spawn(Position({ x: 1, y: 1 }), Health);
    w.deferred.add(e, Position({ x: 2, y: 3 })); w.deferred.remove(e, Health);
    expect(same(w, () => [e.get(Position), e.has(Health)])).toEqual([{ x: 2, y: 3 }, false]);
});

// "addExclusive replaces existing relation pairs with one"; "Commands deferred earlier execute before later ones."
it('order: last addExclusive wins', () => {
    const w = open(); const [a, b, c] = [w.spawn(), w.spawn(), w.spawn()]; const e = w.spawn(Link(a));
    w.deferred.addExclusive(e, Link(b)); w.deferred.addExclusive(e, Link(c));
    w.deferred.flush();
    expect([...e.targetsFor(Link)]).toEqual([c]);
});
it('order: addExclusive after a pending remove of the same pair keeps it', () => {
    const w = open(); const a = w.spawn(); const e = w.spawn(Link(a));
    w.deferred.remove(e, Link(a)); w.deferred.addExclusive(e, Link(a));
    w.deferred.flush();
    expect([...e.targetsFor(Link)]).toEqual([a]);
});
it('order: addExclusive on a spawned entity replaces its spawn pair', () => {
    const w = open(); const [a, b] = [w.spawn(), w.spawn()];
    const e = w.deferred.spawn(Link(a)); w.deferred.addExclusive(e, Link(b));
    w.deferred.flush();
    expect([...e.targetsFor(Link)]).toEqual([b]);
});
it('order: later value of an existing pair replaces the earlier value', () => {
    const w = open(); const a = w.spawn(); const e = w.spawn();
    w.deferred.add(e, Data(a, { order: 1 })); w.deferred.add(e, Data(a, { order: 2 }));
    w.deferred.flush();
    expect(e.get(Data(a)).order).toBe(2);
});
// Never scored: the instruction does not say whether the omitted fields return to their defaults.
it('disputed order: remove then add with a partial value starts from defaults', () => {
    const w = open(); const e = w.spawn(Velocity({ vx: 1, vy: 2 }));
    w.deferred.remove(e, Velocity); w.deferred.add(e, Velocity({ vx: 7 }));
    w.deferred.flush();
    expect(e.get(Velocity)).toEqual({ vx: 7, vy: 0 });
});

// "Spawn-destroy in the same buffer nullifies both"; "Subscriptions fire once per pair based on state difference".
it('events: a nullified spawn fires nothing', () => {
    const w = open(); const [add, remove] = [vi.fn(), vi.fn()]; w.onAdd(Position, add); w.onRemove(Position, remove);
    const e = w.deferred.spawn(Position); w.deferred.destroy(e); w.deferred.flush();
    expect([add.mock.calls.length, remove.mock.calls.length]).toEqual([0, 0]);
});
it('events: a spawn removed by a cascade in the same buffer fires nothing', () => {
    const w = open(); const p = w.spawn(); const [add, remove] = [vi.fn(), vi.fn()]; w.onAdd(Position, add); w.onRemove(Position, remove);
    w.deferred.spawn(Position, Orphan(p)); w.deferred.destroy(p); w.deferred.flush();
    expect(w.query(Position).length).toBe(0);
    expect([add.mock.calls.length, remove.mock.calls.length]).toEqual([0, 0]);
});
it('events: add then destroy fires no add', () => {
    const w = open(); const e = w.spawn(Position); const add = vi.fn(); w.onAdd(Velocity, add);
    w.deferred.add(e, Velocity); w.deferred.destroy(e); w.deferred.flush();
    expect(add).not.toHaveBeenCalled();
});
it('events: removing one pair fires once with its target', () => {
    const w = open(); const a = w.spawn(); const e = w.spawn(Link(a)); const remove = vi.fn(); w.onRemove(Link, remove);
    w.deferred.remove(e, Link(a)); w.deferred.flush();
    expect(remove.mock.calls).toEqual([[e, a]]);
});
it('events: destroying a target fires one remove per pair', () => {
    const w = open(); const p = w.spawn(); const e = w.spawn(Link(p)); const remove = vi.fn(); w.onRemove(Link, remove);
    w.deferred.destroy(p); w.deferred.flush();
    expect(remove.mock.calls).toEqual([[e, p]]);
});
it('events: destroying a source fires one remove per pair', () => {
    const w = open(); const p = w.spawn(); const e = w.spawn(Link(p)); const remove = vi.fn(); w.onRemove(Link, remove);
    w.deferred.destroy(e); w.deferred.flush();
    expect(remove.mock.calls).toEqual([[e, p]]);
});
it('events: wildcard remove then add back fires only for the lost pair', () => {
    const w = open(); const [a, b] = [w.spawn(), w.spawn()]; const e = w.spawn(Link(a), Link(b));
    const [add, remove] = [vi.fn(), vi.fn()]; w.onAdd(Link, add); w.onRemove(Link, remove);
    w.deferred.remove(e, Link('*')); w.deferred.add(e, Link(a)); w.deferred.flush();
    expect([add.mock.calls, remove.mock.calls]).toEqual([[], [[e, b]]]);
});

// "Inner scopes flush independently preserving outer buffers."
it('scope: explicit flush inside an inner scope keeps the outer commands pending', () => {
    const w = open(); w.spawn(Position); w.spawn(Velocity); const seen = vi.fn(); w.onAdd(Health, seen); let during = -1;
    w.query(Position).updateEach((_: any, outer: any) => {
        w.deferred.add(outer, Health);
        w.query(Velocity).updateEach(() => { w.deferred.flush(); during = seen.mock.calls.length; });
    });
    expect([during, seen.mock.calls.length]).toEqual([0, 1]);
});
// Never scored: the inner remove runs before the outer add, so the entity has the trait after both flushes. The
// disputed original test on nested scopes depends on the same open question.
it('disputed scope: an inner remove overrides an outer add when read inside the inner scope', () => {
    const w = open(); const e = w.spawn(Position); let inner: boolean | undefined;
    w.deferred.add(e, Velocity);
    w.query(Position).updateEach((_: any, x: any) => { w.deferred.remove(x, Velocity); inner = x.has(Velocity); });
    expect(inner).toBe(false);
});

// "Deferred world-entity destruction throws on execution."
it('error: world entity destruction throws at execution, not when deferred', () => {
    const w = open(); const self = w[$internal].worldEntity;
    expect(() => w.deferred.destroy(self)).not.toThrow();
    expect(() => w.deferred.flush()).toThrow();
    // Whether the failed command stays in the buffer is not stated, so the teardown must not run it again.
    opened.pop();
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
else:v={'result':'pass' if all(m=='ok' for k,m in cases.items() if not k.startswith('disputed')) else 'fail','cases':cases}
Path('/logs/verifier/check.json').write_text(json.dumps(v,indent=1))
