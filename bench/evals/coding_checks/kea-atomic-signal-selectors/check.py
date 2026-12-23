"""Supplementary check for kea-atomic-signal-selectors. Runs in the pinned image after the patch is applied:
    python3 -I check.py        (cwd-independent, offline, no sockets)
Writes /logs/verifier/check.json: {"result": "pass"|"fail"|"error", "cases": {title: "ok"|message}}.
A patch whose sources do not load gets the single failed case `builds`. Quoted text is from instruction.md."""
import json,subprocess
from pathlib import Path
TEST=r"""
import { kea, resetContext } from '../../src'

// "Tracking must handle fine-grained access in complex collections. When reading from a `Map` or `Set`, or using
// advanced `Array` methods (e.g., `.includes()`)". The engine only decides when a selector runs again, so for the same
// states its results must equal those of the disabled engine.
const drive = (atomicSelectors, states, selectors) => {
  resetContext({ createStore: true, atomicSelectors })
  const logic = kea({
    path: ['check', 'values'],
    actions: { put: (value) => ({ value }) },
    reducers: { data: [states[0], { put: (_, { value }) => value }] },
    selectors,
  })
  logic.mount()
  const read = () => Object.keys(selectors).map((key) => logic.values[key])
  return [read(), ...states.slice(1).map((state) => (logic.actions.put(state), read()))]
}
const same = (states, selectors) => expect(drive(true, states, selectors)).toEqual(drive(false, states, selectors))

test('array_search_sees_appended_element', () =>
  same([['a'], ['a', 'b'], ['b'], []], {
    includes: [(s) => [s.data], (d) => d.includes('b')],
    indexOf: [(s) => [s.data], (d) => d.indexOf('b')],
  }))
test('map_has_returns_membership', () =>
  same([new Map([['a', 0]]), new Map([['a', 0], ['b', 1]]), new Map([['b', 1]])], {
    hasA: [(s) => [s.data], (d) => d.has('a')],
    hasB: [(s) => [s.data], (d) => d.has('b')],
  }))

// "When `atomicSelectors` is true, expose `logic.selectorHealth()` as a function. When disabled, `logic.selectorHealth`
// must be `undefined`." "Defaults to `false`." This is the stated part of a disputed original test, which also reads the
// field of a logic built before resetContext.
test('health_follows_the_option', () => {
  for (const [options, type] of [[{ atomicSelectors: true }, 'function'], [{ atomicSelectors: false }, 'undefined'], [{}, 'undefined']]) {
    resetContext({ createStore: true, ...options })
    const logic = kea({ path: ['check', 'toggle'], reducers: { user: [{ name: 'J' }, {}] }, selectors: { userName: [(s) => [s.user], (u) => u.name] } })
    logic.mount()
    expect(typeof logic.selectorHealth).toBe(type)
  }
})

// "evaluations: Total number of times the selector's compute function has been invoked." This is the stated part of the
// other disputed test, which demands 1 after a remount. An engine that computes again after a remount must report 2.
test('health_survives_remount', () => {
  resetContext({ createStore: true, atomicSelectors: true })
  const logic = kea({ path: ['check', 'remount'], reducers: { user: [{ name: 'J' }, {}] }, selectors: { userName: [(s) => [s.user], (u) => u.name] } })
  for (const allowed of [[1], [1, 2]]) {
    logic.mount()
    expect(logic.values.userName).toBe('J')
    const health = logic.selectorHealth().selectors.userName
    expect(allowed).toContain(health.evaluations)
    expect(health.dependencies).toContain('user.name')
    logic.unmount()
  }
})
"""
CASES=TEST.count("\ntest('")
app=Path('/app');spec=app/'test/jest/supplementary-check.js';out=Path('/logs/verifier/jest.json')
spec.write_text(TEST)
try:
    # The long test timeout only stops a hang; no assertion depends on time.
    r=subprocess.run(['node_modules/.bin/jest','test/jest/'+spec.name,'--no-coverage','--testTimeout=60000','--json',f'--outputFile={out}'],cwd=app,capture_output=True,text=True)
finally:spec.unlink()
try:suites=json.loads(out.read_bytes())['testResults']
except (OSError,ValueError,KeyError):suites=[]
cases={t['title']:'ok' if t['status']=='passed' else (t['failureMessages'] or ['?'])[0][:220] for f in suites for t in f['assertionResults']}
if not cases and suites and suites[0]['message']:v={'result':'fail','cases':{'builds':suites[0]['message'][:2000]}}
elif len(cases)!=CASES:v={'result':'error','cases':cases,'output':(r.stdout+r.stderr)[-800:]}
else:v={'result':'pass' if all(m=='ok' for m in cases.values()) else 'fail','cases':cases}
Path('/logs/verifier/check.json').write_text(json.dumps(v,indent=1))
