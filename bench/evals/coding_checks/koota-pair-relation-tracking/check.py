"""Supplementary check for koota-pair-relation-tracking. Run inside the pinned image after the patch is applied:
    python3 -I check.py [output.json]        (default output: /logs/verifier/probe.json)
It drives only the public API of packages/core and compares sets of entities or stored numbers.
`result` is pass, fail or error and depends only on the scored cases. `disputed` cases are reported and never scored:
instruction.md line 3 has more than one defensible reading there, the unpatched library has the same order dependence for
plain traits, or the reference itself does not satisfy it.
Each title starts with the instruction.md line that states the behavior."""
import json,subprocess,sys
from pathlib import Path
SUITE=r'''
import { expect, it } from 'vitest';
import { createAdded, createChanged, createQuery, createRemoved, createWorld, Or, relation, trait } from '../src';

const Added = createAdded();
const Removed = createRemoved();
const Changed = createChanged();
const ids = (result: any) => [...result].sort((a: number, b: number) => a - b);
function check(title: string, body: (world: any) => void) {
    it(title, () => {
        const world = createWorld();
        world.init();
        // Koota allows at most 16 live worlds.
        try {
            body(world);
        } finally {
            world.destroy();
        }
    });
}

// "Within an observation window, opposite pair events on the same target cancel." An event that an earlier run of the
// same query already covered is outside the window, so it cannot cancel anything.
check('L3 window: removal fires when the first pair was added in an earlier window', (w) => {
    const Near = relation();
    const [x, e] = [w.spawn(), w.spawn()];
    const run = () => ids(w.query(Removed(Near(x))));
    run();
    e.add(Near(x));
    expect(run()).toEqual([]);
    e.remove(Near(x));
    expect(run()).toEqual([e]);
    expect(run()).toEqual([]);
});
check('L3 window: non-last removal fires when a non-first pair was added in an earlier window', (w) => {
    const Near = relation();
    const [x, other] = [w.spawn(), w.spawn()];
    const e = w.spawn(Near(other));
    const run = () => ids(w.query(Removed(Near(x))));
    run();
    e.add(Near(x));
    expect(run()).toEqual([]);
    e.remove(Near(x));
    expect(run()).toEqual([e]);
});
check('L3 window: addition fires when the pair was removed in an earlier window', (w) => {
    const Near = relation();
    const [x, other] = [w.spawn(), w.spawn()];
    const e = w.spawn(Near(other), Near(x));
    const run = () => ids(w.query(Added(Near(x))));
    run();
    e.remove(Near(x));
    expect(run()).toEqual([]);
    e.add(Near(x));
    expect(run()).toEqual([e]);
});
check('L3 window: opposite events on a non-only pair cancel', (w) => {
    const Near = relation();
    const [x, y, other] = [w.spawn(), w.spawn(), w.spawn()];
    const e = w.spawn(Near(other), Near(y));
    const run = () => [ids(w.query(Added(Near(x)))), ids(w.query(Removed(Near(y))))];
    run();
    e.add(Near(x));
    e.remove(Near(x));
    e.remove(Near(y));
    e.add(Near(y));
    expect(run()).toEqual([[], []]);
});

// "Pair modifiers combined with regular trait parameters in the same query must satisfy all constraints together."
check('L3 regular trait: required for a live pair addition', (w) => {
    const Near = relation();
    const Visible = trait();
    const [x, other] = [w.spawn(), w.spawn()];
    const hidden = w.spawn(Near(other));
    const shown = w.spawn(Visible, Near(other));
    const run = () => ids(w.query(Added(Near(x)), Visible));
    run();
    hidden.add(Near(x));
    shown.add(Near(x));
    expect(run()).toEqual([shown]);
});
check('L3 regular trait: required for a live non-last pair removal', (w) => {
    const Near = relation();
    const Visible = trait();
    const [x, other] = [w.spawn(), w.spawn()];
    const hidden = w.spawn(Near(other), Near(x));
    const shown = w.spawn(Visible, Near(other), Near(x));
    const run = () => ids(w.query(Removed(Near(x)), Visible));
    run();
    hidden.remove(Near(x));
    shown.remove(Near(x));
    expect(run()).toEqual([shown]);
});
check('L3+L5 regular trait: required for a manual pair change', (w) => {
    const Near = relation({ store: { n: 0 } });
    const Visible = trait();
    const [x, y] = [w.spawn(), w.spawn()];
    const hidden = w.spawn(Near(x), Near(y));
    const shown = w.spawn(Visible, Near(x), Near(y));
    const run = () => [ids(w.query(Changed(Near(y)), Visible)), ids(w.query(Changed(Near(x)), Visible))];
    run();
    hidden.changed(Near(y));
    shown.changed(Near(y));
    expect(run()).toEqual([[shown], []]);
});

// Non-first additions are "detected at pair level", so they satisfy the pair constraint and not the relation-level one.
for (const reversed of [false, true]) {
    check(`L3 all constraints: pair and relation-level Added together, reversed=${reversed}`, (w) => {
        const Near = relation();
        const [x, other] = [w.spawn(), w.spawn()];
        const prior = w.spawn(Near(other));
        const run = () =>
            ids(reversed ? w.query(Added(Near), Added(Near(x))) : w.query(Added(Near(x)), Added(Near)));
        run();
        prior.add(Near(x));
        const fresh = w.spawn();
        fresh.add(Near(x));
        expect(run()).toEqual([fresh]);
    });
}

check('L3 wildcard: non-last removal and non-first addition are detected', (w) => {
    const Near = relation();
    const [x, y, z] = [w.spawn(), w.spawn(), w.spawn()];
    const loses = w.spawn(Near(x), Near(y));
    const gains = w.spawn(Near(x));
    const run = () => [ids(w.query(Removed(Near('*')))), ids(w.query(Added(Near('*'))))];
    run();
    loses.remove(Near(x));
    gains.add(Near(z));
    expect(run()).toEqual([[loses], [gains]]);
});
check('L3 exclusive: replacement removes only the old target and adds only the new one', (w) => {
    const Holds = relation({ exclusive: true });
    const [x, y] = [w.spawn(), w.spawn()];
    const e = w.spawn(Holds(x));
    const run = () => [Removed(Holds(x)), Added(Holds(y)), Removed(Holds(y)), Added(Holds(x))].map((m) => ids(w.query(m)));
    run();
    e.add(Holds(y));
    expect(run()).toEqual([[e], [e], [], []]);
});
check('L3 destruction: every active pair of two relations fires', (w) => {
    const Near = relation();
    const Holds = relation({ exclusive: true });
    const [x, y, z] = [w.spawn(), w.spawn(), w.spawn()];
    const e = w.spawn(Near(x), Near(y), Near(z), Holds(x));
    const run = () => [Near(x), Near(y), Near(z), Holds(x), Near('*')].map((pair) => ids(w.query(Removed(pair))));
    run();
    e.destroy();
    expect(run()).toEqual([[e], [e], [e], [e], [e]]);
});
check('L3 Or: either live pair event matches, an unrelated pair does not', (w) => {
    const Near = relation();
    const [x, y, z, other] = [w.spawn(), w.spawn(), w.spawn(), w.spawn()];
    const adds = w.spawn(Near(other));
    const removes = w.spawn(Near(other), Near(y));
    const unrelated = w.spawn(Near(other));
    const run = () => ids(w.query(Or(Added(Near(x)), Removed(Near(y)))));
    run();
    adds.add(Near(x));
    removes.remove(Near(y));
    unrelated.add(Near(z));
    expect(run()).toEqual([adds, removes].sort((a: number, b: number) => a - b));
});
check('L3 caching: reading one target leaves the event of another target', (w) => {
    const Near = relation();
    const [x, y, z] = [w.spawn(), w.spawn(), w.spawn()];
    const queries = [x, y, z].map((target) => createQuery(Added(Near(target))));
    const run = () => queries.map((query) => ids(w.query(query)));
    run();
    const e = w.spawn();
    e.add(Near(x), Near(z));
    expect(run()).toEqual([[e], [], [e]]);
});
check('L3 reset: factories keep detecting live pair events after each world reset', (w) => {
    const Near = relation({ store: { n: 0 } });
    for (let round = 1; round <= 3; round++) {
        const [x, y, other] = [w.spawn(), w.spawn(), w.spawn()];
        const e = w.spawn(Near(other), Near(y));
        const run = () => [Added(Near(x)), Removed(Near(y)), Changed(Near(other))].map((m) => ids(w.query(m)));
        run();
        e.add(Near(x));
        e.remove(Near(y));
        e.set(Near(other), { n: round });
        expect(run()).toEqual([[e], [e], [e]]);
        w.reset();
    }
});
check('L5 changed: a manual signal reaches its own pair and the wildcard only', (w) => {
    const Near = relation({ store: { n: 0 } });
    const [x, y] = [w.spawn(), w.spawn()];
    const e = w.spawn(Near(x), Near(y));
    const run = () => [Near(x), Near(y), Near('*')].map((pair) => ids(w.query(Changed(pair))));
    run();
    e.changed(Near(y));
    expect(run()).toEqual([[], [e], [e]]);
});
check('L5 iteration: readEach gives the data of the tracked target, whatever its position', (w) => {
    const Near = relation({ store: { n: 0 } });
    const [x, y, z] = [w.spawn(), w.spawn(), w.spawn()];
    // Create the queries before the events, so that this case depends on iteration only.
    for (const target of [x, y, z]) w.query(Added(Near(target)));
    const e = w.spawn(Near(x, { n: 3 }), Near(y, { n: 8 }), Near(z, { n: 13 }));
    const read = (query: any) => {
        const seen: number[] = [];
        query.readEach(([data]: any) => void seen.push(data.n));
        return seen;
    };
    expect([x, y, z].map((target) => read(w.query(Added(Near(target)))))).toEqual([[3], [8], [13]]);
    w.query(Changed(Near(z)));
    e.set(Near(z), { n: 21 });
    expect(read(w.query(Changed(Near(z))))).toEqual([21]);
});

check('disputed L3 cancel: Removed after add then remove in one window', (w) => {
    const Near = relation();
    const [x, e] = [w.spawn(), w.spawn()];
    w.query(Removed(Near(x)));
    e.add(Near(x));
    e.remove(Near(x));
    expect(ids(w.query(Removed(Near(x))))).toEqual([]);
});
check('disputed L3 cancel: Added after remove then add in one window', (w) => {
    const Near = relation();
    const x = w.spawn();
    const e = w.spawn(Near(x));
    w.query(Added(Near(x)));
    e.remove(Near(x));
    e.add(Near(x));
    expect(ids(w.query(Added(Near(x))))).toEqual([]);
});
check('disputed L3 exclusive: replacement seen through wildcard queries', (w) => {
    const Holds = relation({ exclusive: true });
    const [x, y] = [w.spawn(), w.spawn()];
    const e = w.spawn(Holds(x));
    const run = () => [ids(w.query(Removed(Holds('*')))), ids(w.query(Added(Holds('*'))))];
    run();
    e.add(Holds(y));
    expect(run()).toEqual([[e], [e]]);
});
check('disputed L3 order: required trait arrives after the pair addition', (w) => {
    const Near = relation();
    const Visible = trait();
    const [x, e] = [w.spawn(), w.spawn()];
    const run = () => ids(w.query(Added(Near(x)), Visible));
    run();
    e.add(Near(x));
    e.add(Visible);
    expect(run()).toEqual([e]);
});
check('disputed L3 order: one query needs both events of an exclusive replacement', (w) => {
    const Holds = relation({ exclusive: true });
    const [x, y] = [w.spawn(), w.spawn()];
    const e = w.spawn(Holds(x));
    const run = () => ids(w.query(Added(Holds(y)), Removed(Holds(x))));
    run();
    e.add(Holds(y));
    expect(run()).toEqual([e]);
});
check('disputed L3 caching: first runs of two targets after the events each see their own event', (w) => {
    const Near = relation();
    const [x, y] = [w.spawn(), w.spawn()];
    const e = w.spawn(Near(x), Near(y));
    expect([x, y].map((target) => ids(w.query(Added(Near(target)))))).toEqual([[e], [e]]);
});
check('disputed L5 iteration: updateEach reads one target and keeps the others', (w) => {
    const Near = relation({ store: { n: 0 } });
    const [x, y] = [w.spawn(), w.spawn()];
    const e = w.spawn(Near(x, { n: 3 }), Near(y, { n: 8 }));
    const seen: number[] = [];
    w.query(Added(Near(y))).updateEach(([data]: any) => void seen.push(data.n));
    expect([seen, e.get(Near(x)).n, e.get(Near(y)).n]).toEqual([[8], 3, 8]);
});
'''
SCORED,DISPUTED=SUITE.count("check('L")+2,SUITE.count("check('disputed")  # one template title runs twice
core=Path('/app/packages/core');suite=core/'tests/supplementary-pairs.test.ts';report=Path('/tmp/supplementary-pairs.json')
out=Path(sys.argv[1] if len(sys.argv)>1 else '/logs/verifier/probe.json')
suite.write_text(SUITE);report.unlink(missing_ok=True);log=''
try:
    # The long test timeout only stops a hang; no assertion depends on time.
    r=subprocess.run(['node_modules/.bin/vitest','run','tests/'+suite.name,'--testTimeout=60000','--reporter=json',f'--outputFile={report}'],cwd=core,capture_output=True,text=True,timeout=115)
    log=(r.stdout+r.stderr)[-1500:]
    cases={t['title']:'ok' if t['status']=='passed' else ((t['failureMessages'] or [t['status']])[0].splitlines() or ['failed'])[0][:200] for f in json.loads(report.read_bytes())['testResults'] for t in f['assertionResults']}
except (OSError,ValueError,subprocess.TimeoutExpired) as e:cases={};log+=repr(e)[:300]
finally:suite.unlink(missing_ok=True)
scored={k:v for k,v in cases.items() if not k.startswith('disputed')};disputed={k:v for k,v in cases.items() if k.startswith('disputed')}
complete=len(scored)==SCORED and len(disputed)==DISPUTED
result='error' if not complete else 'pass' if all(v=='ok' for v in scored.values()) else 'fail'
out.write_text(json.dumps({'result':result,'scored_passed':sum(v=='ok' for v in scored.values()),'scored_total':SCORED,'cases':scored,'disputed':disputed,**({} if complete else {'log':log})}))
print('SUPPLEMENTARY',result)
