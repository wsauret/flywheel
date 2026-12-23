"""Supplementary check for koota-entity-snapshot-rollback. Runs in the pinned image after the patch is applied:
    python3 -I check.py        (cwd-independent, offline, no sockets)
Writes /logs/verifier/probe.json: {"result": "pass"|"fail"|"error", "cases": {title: "ok"|message}}.
Each case cites the instruction.md line that states the behavior. "ID" is entity.id(): README.md:752 of the base commit says
the entity number is not its ID, and the original tests also compare snapshot.id with entity.id()."""
import json,subprocess
from pathlib import Path
TEST=r"""
import { afterEach, expect, it } from 'vitest';
import * as koota from '../src';
const { createWorld, relation, trait } = koota;
const k = koota as any;

const Name = trait({ name: '' });
const Marked = trait();
const Kit = trait(() => ({ grid: { w: 0 }, slots: [{ n: 0 }] }) as any);
const Route = trait({ stops: () => [] as any });
const Holds = relation({ store: { count: 0, meta: () => ({}) as any } }) as any;
const Inside = relation({ exclusive: true });
const registry = () =>
    k.createTraitRegistry(['name', Name], ['marked', Marked], ['kit', Kit], ['route', Route], ['holds', Holds], ['inside', Inside]);

const opened: any[] = [];
const open = () => { const w = createWorld() as any; opened.push(w); return w; };
afterEach(() => { while (opened.length) opened.pop().destroy(); });
const named = (w: any, name: string) => w.spawn(Name({ name }));
const idsByName = (w: any) => Object.fromEntries(w.query(Name).map((e: any) => [e.get(Name).name, e.id()]));
const find = (w: any, name: string) => w.query(Name).find((e: any) => e.get(Name).name === name);
const ascending = (ids: number[]) => [...ids].sort((a, b) => a - b);

// Line 12: "recreates entities using the same IDs as in the checkpoint".
it('L12 same IDs when destroyed entities left gaps', () => {
    const w = open();
    const [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map((n) => named(w, n));
    e.add(Inside(c));
    b.destroy(); d.destroy();
    const want = { a: a.id(), c: c.id(), e: e.id() };
    const checkpoint = k.snapshotWorld(w, registry());
    c.destroy(); named(w, 'later'); named(w, 'latest');
    k.rollbackWorld(w, registry(), checkpoint);
    expect(idsByName(w)).toEqual(want);
    expect(find(w, 'e').targetFor(Inside).id()).toBe(want.c);
});

// Line 6 gives the checkpoint shape; line 12: same IDs, and existing state is fully replaced.
it('L12 same IDs for a sparse checkpoint in any order', () => {
    const w = open();
    named(w, 'old'); named(w, 'older');
    k.rollbackWorld(w, registry(), { entities: [
        { id: 40, traits: { name: { name: 'forty' } } },
        { id: 7, traits: { name: { name: 'seven' }, marked: true }, relations: { holds: [{ targetId: 40, data: { count: 5, meta: {} } }] } },
        { id: 23, traits: { name: { name: 'twentythree' } }, relations: { inside: [{ targetId: 7 }] } },
    ] });
    expect(idsByName(w)).toEqual({ seven: 7, twentythree: 23, forty: 40 });
    const seven = find(w, 'seven'); const forty = find(w, 'forty');
    expect(seven.has(Marked)).toBe(true);
    expect(seven.targetsFor(Holds).map((t: any) => t.id())).toEqual([40]);
    expect(seven.get(Holds(forty)).count).toBe(5);
    expect(find(w, 'twentythree').targetFor(Inside).id()).toBe(7);
});

// Line 12: a restored ID belongs to the restored entity, so a later spawn cannot take it over.
it('L12 restored IDs stay with the restored entities after new spawns', () => {
    const w = open();
    const [a, b, c] = ['a', 'b', 'c'].map((n) => named(w, n));
    a.destroy(); b.destroy();
    const id = c.id();
    k.rollbackWorld(w, registry(), k.snapshotWorld(w, registry()));
    for (let i = 0; i < 6; i++) named(w, 'new' + i);
    const ids = idsByName(w);
    expect(ids.c).toBe(id);
    expect(Object.keys(ids).length).toBe(7);
    expect(new Set(Object.values(ids)).size).toBe(7);
});

// Line 6: "id" and "targetId" are entity IDs. Line 12: the restored IDs are the ones in the checkpoint.
it('L6 id and targetId are entity IDs for a reused ID', () => {
    const w = open();
    named(w, 'gone').destroy();
    const reused = named(w, 'reused'); const other = named(w, 'other');
    other.add(Inside(reused));
    expect(reused.generation()).toBe(1);
    expect(k.snapshotEntity(w, reused, registry()).id).toBe(reused.id());
    expect(k.snapshotEntity(w, other, registry()).relations.inside[0].targetId).toBe(reused.id());
    const checkpoint = k.snapshotWorld(w, registry());
    k.rollbackWorld(w, registry(), checkpoint);
    expect(ascending(Object.values(idsByName(w)))).toEqual(ascending(checkpoint.entities.map((e: any) => e.id)));
});

// Line 6: "data traits as deep copies".
it('L6 trait data is a deep copy', () => {
    const w = open();
    const kit = { grid: { w: 4 }, slots: [{ n: 1 }, { n: 2 }] }; const stops = [{ at: { x: 1 } }];
    const e = w.spawn(Kit(kit), Route({ stops }));
    const s = k.snapshotEntity(w, e, registry());
    e.get(Kit).grid.w = 90; e.get(Kit).slots[1].n = 91; e.get(Route).stops[0].at.x = 92; e.get(Route).stops.push('extra');
    expect(s.traits.kit).toEqual({ grid: { w: 4 }, slots: [{ n: 1 }, { n: 2 }] });
    expect(s.traits.route).toEqual({ stops: [{ at: { x: 1 } }] });
});

// Line 6: "Relations with a store include data as a deep copy".
it('L6 relation data is a deep copy', () => {
    const w = open();
    const box = named(w, 'box'); const e = named(w, 'e');
    e.add(Holds(box, { count: 2, meta: { owner: { age: 3 }, log: [{ t: 1 }] } }));
    const s = k.snapshotEntity(w, e, registry());
    const live = e.get(Holds(box)).meta;
    live.owner.age = 90; live.log[0].t = 91;
    expect(s.relations.holds).toEqual([{ targetId: box.id(), data: { count: 2, meta: { owner: { age: 3 }, log: [{ t: 1 }] } } }]);
});

// Line 10: removes relations "not in the snapshot, then adds/updates ... to exactly match the snapshot".
it('L10 rollbackEntity matches targets and data of a relation the entity still has', () => {
    const w = open();
    const [box, bag, e] = ['box', 'bag', 'e'].map((n) => named(w, n));
    e.add(Holds(box, { count: 2, meta: {} }), Inside(box));
    const s = k.snapshotEntity(w, e, registry());
    e.set(Holds(box), { count: 50 }); e.add(Holds(bag, { count: 1, meta: {} }), Inside(bag));
    k.rollbackEntity(w, e, registry(), s);
    expect(e.targetsFor(Holds)).toEqual([box]);
    expect(e.get(Holds(box)).count).toBe(2);
    expect(e.targetFor(Inside)).toBe(box);
});
"""
CASES=TEST.count("\nit('")
base=Path('/app/packages/core');spec=base/'tests/supplementary-check.test.ts';out=Path('/tmp/supplementary-check.json')
out.unlink(missing_ok=True);spec.write_text(TEST)
try:
    r=subprocess.run(['pnpm','--filter','core','exec','vitest','run','tests/supplementary-check.test.ts','--testTimeout=60000','--reporter=json',f'--outputFile={out}'],cwd='/app',capture_output=True,text=True)
finally:spec.unlink()
try:cases={t['title']:'ok' if t['status']=='passed' else (t['failureMessages'] or ['?'])[0][:220] for f in json.loads(out.read_bytes())['testResults'] for t in f['assertionResults']}
except (OSError,ValueError,KeyError):cases={}
if len(cases)!=CASES:v={'result':'error','cases':cases,'output':(r.stdout+r.stderr)[-800:]}
else:v={'result':'pass' if all(m=='ok' for m in cases.values()) else 'fail','cases':cases}
Path('/logs/verifier/probe.json').write_text(json.dumps(v,indent=1))
