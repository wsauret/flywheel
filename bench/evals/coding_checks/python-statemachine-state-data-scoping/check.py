"""Supplementary check for python-statemachine-state-data-scoping. Usage: python3 -I check.py [app-root] [result.json]

Exit 0: every case passes. Exit 1: a case fails. Exit 2: the check itself could not run.
Each case cites the instruction.md line (L<n>) that states the behavior, and most run on the sync and the async engine.
Where the instruction leaves a choice open, every permitted result passes: entry and exit may or may not appear in
get_data_changes(), changes may be cleared at the end of a macrostep or at the start of the next one, a change made
between two macrosteps may count for either, and the dicts that callbacks and get_state_data() give may be live or copies.
"""
import asyncio
import json
import pickle
import sys
from inspect import isawaitable
from pathlib import Path

ROOT = Path(sys.argv[1] if len(sys.argv) > 1 else "/app")
OUT = Path(sys.argv[2] if len(sys.argv) > 2 else "/logs/verifier/check.json")
sys.path.insert(0, str(ROOT))

import statemachine
from statemachine import HistoryState, State, StateChart
from statemachine.exceptions import InvalidDefinition

CASES = {}


def case(name):
    return lambda function: CASES.setdefault(name, function)


def both_engines(name):
    """Register a coroutine that gets start(cls) and runs once on each engine."""
    def register(function):
        def run():
            for is_async in (False, True):
                try:
                    asyncio.run(function(starter(is_async)))
                except Exception as error:
                    raise AssertionError(f"[{'async' if is_async else 'sync'}] {type(error).__name__}: {error}") from error
        return case(name)(run)
    return register


class AsyncListener:
    async def on_enter_state(self, **kwargs):
        """An async callback selects the async engine."""


def starter(is_async):
    async def start(cls):
        if not is_async:
            return cls()
        chart = cls(listeners=[AsyncListener()])
        await settle(chart.activate_initial_state())
        return chart
    return start


async def settle(result):
    return await result if isawaitable(result) else result


async def send(chart, *events):
    for event in events:
        await settle(chart.send(event))


def same(actual, wanted, label):
    assert actual == wanted, f"{label}: got {actual!r}, want {wanted!r}"


def data(chart, state_id):
    return chart.get_state_data(chart.states_map[state_id])


def assign(chart, state_id, key, value):
    chart.set_state_data(chart.states_map[state_id], key, value)


def refuses(label, function):
    try:
        function()
    except InvalidDefinition:
        return
    raise AssertionError(f"{label}: no InvalidDefinition")


def assigned(chart, *new_values):
    """The changes that made one of these assignments. Records of entry and exit are permitted and ignored."""
    return [(c.state_id, c.key, c.old_value, c.new_value) for c in chart.get_data_changes() if c.new_value in new_values]


@both_engines("L3 mutable defaults are fresh on each entry and for each instance")
async def fresh_defaults(start):
    class SM(StateChart):
        a = State(initial=True, data={"items": [1], "tags": statemachine.DataVar(default=["x"])})
        b = State()
        go = a.to(b)
        back = b.to(a)

        def on_exit_a(self, state_data):
            state_data["items"].append(2)
            state_data["tags"].append("y")

    wanted = {"items": [1], "tags": ["x"]}
    first = await start(SM)
    data(first, "a")["items"].append(3)
    same(data(await start(SM), "a"), wanted, "another instance")
    await send(first, "go", "back")
    same(data(first, "a"), wanted, "after re-entry")


@both_engines("L5 factories run again on each entry")
async def factories(start):
    calls = []

    def produce():
        calls.append(None)
        return len(calls)

    class SM(StateChart):
        a = State(initial=True)
        b = State(data={"plain": produce, "var": statemachine.DataVar(factory=produce, type=int)})
        go = a.to(b)
        back = b.to(a)

    chart = await start(SM)
    await send(chart, "go")
    first = dict(data(chart, "b"))
    await send(chart, "back", "go")
    second = dict(data(chart, "b"))
    same(len({*first.values(), *second.values()}), 4, f"distinct factory values over two entries, {first} and {second}")


def history_chart(kind):
    class SM(StateChart):
        class outer(State.Compound, data={"o": 0}):
            class inner(State.Compound, data={"i": 0}):
                leaf = State(initial=True, data={"v": statemachine.DataVar(default=0, type=int)})
                other = State()
                step = leaf.to(other)
                unstep = other.to(leaf)

            h = HistoryState(type=kind)

        away = State()
        leave = outer.to(away)
        recall = away.to(outer.h)
        enter = away.to(outer)

    return SM


async def recalled(start, kind, *events):
    chart = await start(history_chart(kind))
    assign(chart, "inner", "i", 5)
    assign(chart, "leaf", "v", 7)
    await send(chart, "leave", *events)
    return chart


@both_engines("L9 deep history restores every descendant, shallow only the direct child")
async def history_depth(start):
    chart = await recalled(start, "deep", "recall")
    same((data(chart, "inner"), data(chart, "leaf")), ({"i": 5}, {"v": 7}), "deep")
    chart = await recalled(start, "shallow", "recall")
    same((data(chart, "inner"), data(chart, "leaf")), ({"i": 5}, {"v": 0}), "shallow")


@both_engines("L3 an ordinary entry resets to the defaults although history has a snapshot")
async def ordinary_entry(start):
    for kind in ("deep", "shallow"):
        chart = await recalled(start, kind, "enter")
        same((data(chart, "inner"), data(chart, "leaf")), ({"i": 0}, {"v": 0}), f"{kind}, entry without the history state")
    chart = await recalled(start, "deep", "recall", "step", "unstep")
    same(data(chart, "leaf"), {"v": 0}, "re-entry after a recall")


@both_engines("L11 a rejected value changes nothing, also after re-entry and history recall")
async def types(start):
    fresh = await start(history_chart("deep"))
    again = await start(history_chart("deep"))
    await send(again, "step", "unstep")
    for label, chart, value in (("fresh", fresh, 0), ("re-entered", again, 0),
                                ("recalled", await recalled(start, "deep", "recall"), 7)):
        refuses(f"{label}, wrong type", lambda: assign(chart, "leaf", "v", "text"))
        refuses(f"{label}, undeclared key", lambda: assign(chart, "leaf", "i", 1))
        same(data(chart, "leaf"), {"v": value}, label)
        assign(chart, "leaf", "v", 9)
        same(data(chart, "leaf"), {"v": 9}, label)


@both_engines("L11 changes accumulate over the microsteps of one macrostep")
async def accumulate(start):
    seen = []

    class SM(StateChart):
        a = State(initial=True, data={"n": 0})
        b = State(data={"n": 0})
        c = State(data={"n": 0})
        d = State(final=True, data={"n": 0})
        go = a.to(b)
        b.to(c)
        internal = c.to(d)

        def on_exit_a(self):
            self.set_state_data(self.a, "n", 11)

        def on_enter_b(self):
            self.set_state_data(self.b, "n", 12)

        def on_enter_c(self):
            self.set_state_data(self.c, "n", 13)
            self.raise_("internal")

        def on_enter_d(self):
            self.set_state_data(self.d, "n", 14)
            seen.extend(assigned(self, 11, 12, 13, 14))

    await send(await start(SM), "go")
    same(seen, [("a", "n", 0, 11), ("b", "n", 0, 12), ("c", "n", 0, 13), ("d", "n", 0, 14)], "changes in the last microstep")


@both_engines("L11 changes do not cross a macrostep boundary")
async def boundary(start):
    seen = []

    class SM(StateChart):
        a = State(initial=True, data={"n": 0})
        b = State(data={"n": 0})
        c = State(final=True, data={"n": 0})
        go = a.to(b)
        more = b.to(c)

        def on_enter_b(self):
            self.set_state_data(self.b, "n", 12)
            seen.append(assigned(self, 12))
            self.send("more")  # the external queue: a second macrostep in the same processing loop

        def on_enter_c(self):
            self.set_state_data(self.c, "n", 13)
            seen.append(assigned(self, 12, 13))

    chart = await start(SM)
    assign(chart, "a", "n", 11)
    same(assigned(chart, 11), [("a", "n", 0, 11)], "a change between macrosteps")
    await send(chart, "go")
    same(seen, [[("b", "n", 0, 12)], [("c", "n", 0, 13)]], "changes per macrostep")


@both_engines("L7 every callback gets state_data next to source, target and event_data")
async def injection(start):
    seen = {}

    class SM(StateChart):
        class outer(State.Compound, data={"shared": 1}):
            a = State(initial=True)
            b = State(final=True)
            go = a.to(b, cond="allowed", validators="valid", before="prior", on="during", after="later")

        def _note(self, name, state_data, source, target, event_data):
            seen[name] = (state_data.get("shared"), source.id, target.id, event_data is not None)

        def valid(self, state_data, source, target, event_data):
            self._note("validators", state_data, source, target, event_data)

        def allowed(self, state_data, source, target, event_data):
            self._note("cond", state_data, source, target, event_data)
            return state_data.get("shared") == 2

        def prior(self, state_data, source, target, event_data):
            self._note("before", state_data, source, target, event_data)

        def on_exit_a(self, state_data, source, target, event_data):
            self._note("exit", state_data, source, target, event_data)

        def during(self, state_data, source, target, event_data):
            self._note("on", state_data, source, target, event_data)

        def on_enter_b(self, state_data, source, target, event_data):
            self._note("enter", state_data, source, target, event_data)

        def later(self, state_data, source, target, event_data):
            self._note("after", state_data, source, target, event_data)

    chart = await start(SM)
    assign(chart, "outer", "shared", 2)
    await send(chart, "go")
    same(seen, dict.fromkeys(("validators", "cond", "before", "exit", "on", "enter", "after"), (2, "a", "b", True)), "callbacks")


@both_engines("L7 regions are isolated and a child shadows its parent")
async def scopes(start):
    seen = {}

    class SM(StateChart):
        class par(State.Parallel, data={"top": "P", "name": "par"}):
            class one(State.Compound, data={"name": "one", "only_one": 1}):
                a = State(initial=True, data={"name": "a"})
                a2 = State(final=True)
                go = a.to(a2)

            class two(State.Compound, data={"only_two": 2}):
                b = State(initial=True)
                b2 = State(final=True)
                go = b.to(b2)

        def on_enter_a(self, state_data):
            seen["enter a"] = dict(state_data)

        def on_exit_a(self, state_data):
            seen["exit a"] = dict(state_data)

        def on_enter_a2(self, state_data):
            seen["enter a2"] = dict(state_data)

        def on_exit_b(self, state_data):
            seen["exit b"] = dict(state_data)

    chart = await start(SM)
    assign(chart, "a", "name", "changed")
    assign(chart, "one", "only_one", 10)
    same((data(chart, "one"), data(chart, "par")), ({"name": "one", "only_one": 10}, {"top": "P", "name": "par"}), "owners")
    await send(chart, "go")
    same(seen, {"enter a": {"top": "P", "name": "a", "only_one": 1}, "exit a": {"top": "P", "name": "changed", "only_one": 10},
                "enter a2": {"top": "P", "name": "one", "only_one": 10}, "exit b": {"top": "P", "name": "par", "only_two": 2}}, "scopes")


@both_engines("L9 L11 data lives through on_exit, then leaves state_data_values, which is a snapshot")
async def snapshot(start):
    seen = []

    class SM(StateChart):
        a = State(initial=True, data={"n": 0})
        b = State(final=True, data={"m": 1})
        go = a.to(b)

        def on_exit_a(self, state_data):
            seen.append(dict(state_data))

    chart = await start(SM)
    before = chart.state_data_values
    assign(chart, "a", "n", 3)
    same((before, chart.state_data_values), ({"a": {"n": 0}}, {"a": {"n": 3}}), "snapshots")
    await send(chart, "go")
    same((seen, chart.state_data_values), ([{"n": 3}], {"b": {"m": 1}}), "after exit")


@case("L13 invalid declarations on nested and compound states")
def declarations():
    def compound(value):
        class SM(StateChart):
            class outer(State.Compound, data=value):
                a = State(initial=True)

    def nested(value):
        class SM(StateChart):
            class outer(State.Compound):
                a = State(initial=True, data=value)

    def parallel(value):
        class SM(StateChart):
            class outer(State.Parallel, data=value):
                class r(State.Compound):
                    a = State(initial=True)

    for build in (compound, nested, parallel):
        build({"ok": 1})
        for value in ([("k", 1)], "text", {1: "x"}, {"ok": 1, None: 2}):
            refuses(f"{build.__name__} data={value!r}", lambda: build(value))
        refuses(f"{build.__name__} default and factory", lambda: build({"x": statemachine.DataVar(default=1, factory=int)}))


@case("L15 nested data survives pickle and stays usable")
def pickled():
    global Pickled  # pickle finds a class only by its module-level name

    class Pickled(StateChart):
        class outer(State.Compound, data={"o": 0}):
            a = State(initial=True, data={"n": statemachine.DataVar(default=0, type=int), "items": list})
            b = State()
            go = a.to(b)
            back = b.to(a)

    Pickled.__qualname__ = "Pickled"
    chart = Pickled()
    assign(chart, "outer", "o", 4)
    assign(chart, "a", "n", 7)
    assign(chart, "a", "items", [1])
    copy = pickle.loads(pickle.dumps(chart))
    same(copy.state_data_values, {"outer": {"o": 4}, "a": {"n": 7, "items": [1]}}, "restored")
    assign(copy, "a", "n", 8)
    same(data(chart, "a")["n"], 7, "original")
    refuses("restored, wrong type", lambda: assign(copy, "a", "n", "text"))
    copy.send("go")
    copy.send("back")
    same(copy.state_data_values, {"outer": {"o": 4}, "a": {"n": 0, "items": []}}, "restored, after re-entry")


@case("L15 SCXML data elements become Python literals with the state lifecycle")
def scxml():
    from statemachine.io.scxml.processor import SCXMLProcessor
    processor = SCXMLProcessor()
    processor.parse_scxml("supplementary", """
    <scxml xmlns="http://www.w3.org/2005/07/scxml" initial="p">
      <parallel id="p">
        <datamodel><data id="scope" expr="'par'"/></datamodel>
        <state id="r" initial="s">
          <datamodel><data id="table" expr="{'a': [1, 2]}"/></datamodel>
          <state id="s">
            <datamodel><data id="ratio" expr="-1.5"/><data id="none" expr="None"/><data id="no" expr="False"/>
              <data id="digits" expr="'5'"/><data id="items" expr="[]"/></datamodel>
            <transition event="go" target="t"/>
          </state>
          <state id="t"><transition event="back" target="s"/></state>
        </state>
      </parallel>
    </scxml>""")
    chart = processor.start()
    wanted = {"ratio": -1.5, "none": None, "no": False, "digits": "5", "items": []}
    same(chart.state_data_values, {"p": {"scope": "par"}, "r": {"table": {"a": [1, 2]}}, "s": wanted}, "initial")
    same(data(chart, "s")["no"] is False, True, "False stays a bool")
    data(chart, "s")["items"].append(1)
    assign(chart, "s", "digits", "6")
    chart.send("go")
    same(data(chart, "s"), None, "after exit")
    chart.send("back")
    same(data(chart, "s"), wanted, "after re-entry")


def drawn():
    class SM(StateChart):
        class par(State.Parallel, data={"parallel_var": 1}):
            class region(State.Compound, data={"compound_var": 2}):
                leaf = State(initial=True, data={"atomic_var": 3})

    return SM


@case("L15 the DOT diagram names the variables of atomic, compound and parallel states")
def dot():
    from statemachine.contrib.diagram import DotGraphMachine
    text = DotGraphMachine(drawn())().to_string()
    same([name for name in ("atomic_var", "compound_var", "parallel_var") if name not in text], [], "missing in DOT")


@case("L15 the Mermaid diagram names the variables of atomic, compound and parallel states")
def mermaid():
    from statemachine.contrib.diagram import MermaidGraphMachine
    text = MermaidGraphMachine(drawn())()
    same([name for name in ("atomic_var", "compound_var", "parallel_var") if name not in text], [], "missing in Mermaid")


def main():
    assert Path(statemachine.__file__).is_relative_to(ROOT), statemachine.__file__
    problems = {}
    for name, function in CASES.items():
        try:
            function()
        except Exception as error:  # a crash in the code under test is a failed case
            problems[name] = f"{type(error).__name__}: {error}"[:600]
    OUT.write_text(json.dumps({"result": "fail" if problems else "pass", "cases": {name: name not in problems for name in CASES},
                               "problems": problems}, indent=1))
    print("SUPPLEMENTARY", "fail" if problems else "pass", json.dumps(problems, indent=1))
    return 1 if problems else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:
        print("SUPPLEMENTARY error", repr(error))
        sys.exit(2)
