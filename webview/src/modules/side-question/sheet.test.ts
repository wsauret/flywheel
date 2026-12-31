import assert from "node:assert/strict"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { importBuiltModule } from "../../test-support/import-built-module.js"
import { loadSolidFixture } from "../../test-support/solid-transform.js"
import type { SideQuestionView } from "../../../../src/protocol/modules/side-question.js"

const build = await Bun.build({
  entrypoints: [fileURLToPath(new URL("sheet-fixture.ts", import.meta.url))], target: "bun", conditions: ["browser"], format: "esm",
  plugins: [{ name: "side-question-memory", setup(builder) {
    builder.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }))
    builder.onLoad({ filter: /focus-trap\.ts$/ }, () => ({ contents: "export function trapFocus() {}", loader: "js" }))
    builder.onLoad({ filter: /client-context\.ts$/ }, () => ({ contents: "export function useClient() { return Reflect.get(globalThis, '__sideQuestionClient') }", loader: "js" }))
    builder.onLoad({ filter: /markdown-view\.tsx$/ }, () => ({ contents: "export function Markdown(props) { return () => props.source }", loader: "js" }))
    builder.onLoad({ filter: /\.tsx$/ }, loadSolidFixture("memory-host"))
  } }],
})
if (!build.success) throw new Error(build.logs.map(String).join("\n"))
const output = build.outputs.find((item) => item.kind === "entry-point")
if (!output) throw new Error("Missing fixture build")
const { mountSideQuestion }: typeof import("./sheet-fixture.js") = await importBuiltModule(output)
const running: SideQuestionView = { revision: 2, exchanges: [{ id: "old", question: "Earlier", answer: "Prior answer" }], current: { id: "live", question: "Now?", answer: "Partial", state: "running" } }

test("side question: streaming preserves an earlier selection and scroll; actions address selected IDs and shown revision", async () => {
  const mounted = mountSideQuestion(running)
  try {
    await mounted.ready()
    assert.match(mounted.text(), /Now\?/)
    for (const label of ["Copy", "Clear", "Stop", "Ask"]) assert.equal(mounted.inFooter("button", label), true)
    assert.doesNotMatch(mounted.text(), /Keep/)
    const input = mounted.input()
    mounted.publish({ ...running, current: { ...running.current!, answer: "Partial grows" } })
    await mounted.ready()
    assert.match(mounted.text(), /Partial grows/)
    mounted.click("Previous")
    mounted.scroll(42)
    mounted.publish({ ...running, revision: 3, current: { ...running.current!, answer: "Partial grows" } })
    await mounted.ready()
    assert.match(mounted.text(), /Prior answer/)
    assert.equal(mounted.input(), input)
    assert.equal(mounted.inFooter("button", "Keep as new session"), true)
    assert.equal(mounted.inFooter("p", "A newer question is running."), true)
    assert.doesNotMatch(mounted.text(), /Stop|Answering/)
    assert.equal(mounted.offset(), 42)
    mounted.click("Copy")
    await mounted.ready()
    assert.deepEqual(mounted.copied, ["Prior answer"])
    mounted.click("Keep as new session")
    await mounted.ready()
    assert.deepEqual(mounted.opened, ["kept"])
    assert.equal(mounted.closed(), 1)
    assert.deepEqual(mounted.mutations[0], { type: "side-question.keep", sessionId: "parent", exchangeId: "old" })
  } finally { mounted.dispose() }
  const clear = mountSideQuestion({ ...running, current: null }, undefined, { clipboard: false })
  try {
    assert.doesNotMatch(clear.text(), /Copy|Previous|Next|Stop/)
    assert.match(clear.text(), /Keep as new session/)
    clear.click("Clear")
    await clear.ready()
    assert.deepEqual(clear.mutations, [{ type: "side-question.clear", sessionId: "parent", revision: 2 }])
  } finally { clear.dispose() }
})

test("side question: an empty sheet with unknown selection submits a trimmed ask and shows waiting, done, error and stopped states", async () => {
  const mounted = mountSideQuestion(null, undefined, { selection: "unknown" })
  try {
    await mounted.ready()
    assert.match(mounted.text(), /context without tools.*temporary/)
    assert.doesNotMatch(mounted.text(), /Previous|Next|Copy|Keep|Clear|Stop|history/)
    const input = mounted.input()
    assert.match(mounted.text(), /Ask a side question/)
    assert.equal(mounted.closed(), 0)
    assert.deepEqual(mounted.mutations, [])
    mounted.ask("   ")
    await mounted.ready()
    assert.deepEqual(mounted.mutations, [])
    assert.equal(mounted.undoCleared(), 0)
    mounted.ask("  Now?  ")
    await mounted.ready()
    assert.equal(mounted.undoCleared(), 1, "a sent question leaves nothing to undo (PI-INTERACTION-310)")
    const ask = { type: "side-question.ask", sessionId: "parent", question: "Now?" }
    assert.deepEqual(mounted.mutations, [ask])
    mounted.publish({ ...running, exchanges: [], current: { ...running.current!, answer: "" } })
    await mounted.ready()
    assert.match(mounted.text(), /Waiting for answer/)
    assert.equal(mounted.input(), input)
    assert.doesNotMatch(mounted.text(), /Previous|Next|Copy|Keep|1 of 1/)
    assert.equal(mounted.inFooter("button", "Stop"), true)
    mounted.publish({ ...running, current: { ...running.current!, state: "done" } })
    await mounted.ready()
    assert.match(mounted.text(), /Answered/)
    assert.doesNotMatch(mounted.text(), /Keep|Stop\b/)
    mounted.publish({ ...running, current: { ...running.current!, state: "error", error: "Provider refused" } })
    await mounted.ready()
    assert.match(mounted.text(), /Provider refused/)
    assert.doesNotMatch(mounted.text(), /Keep|Stop\b/)
    assert.deepEqual(mounted.mutations, [ask])
    mounted.publish({ ...running, current: { ...running.current!, state: "stopped" } })
    await mounted.ready()
    assert.match(mounted.text(), /Stopped/)
    mounted.click("Copy")
    await mounted.ready()
    assert.deepEqual(mounted.copied, ["Partial"])
    assert.doesNotMatch(mounted.text(), /Keep|Stop\b/)
    assert.deepEqual(mounted.mutations, [ask])
    mounted.click("Close")
    await mounted.ready()
    assert.deepEqual(mounted.mutations, [ask])
  } finally { mounted.dispose() }
})

test("side question: explicit close and scope changes stop only the held request; retirement does not stop", async () => {
  for (const action of ["Stop", "Escape", "dispose", "leave", "disable"] as const) {
    const mounted = mountSideQuestion(running)
    await mounted.ready()
    if (action === "Escape") mounted.click("Previous")
    if (action === "Escape") mounted.escape()
    else if (action === "dispose") mounted.dispose()
    else if (action === "leave") mounted.leave()
    else if (action === "disable") mounted.disable()
    else mounted.click(action)
    await mounted.ready()
    assert.deepEqual(mounted.mutations, action === "dispose" || action === "disable" ? [] : [{ type: "side-question.stop", sessionId: "parent", requestId: "live" }])
    if (action === "Escape") { assert.equal(mounted.closed(), 1); assert.equal(mounted.focused(), 1) }
    if (action !== "dispose") mounted.dispose()
  }
})

test("side question: a pending ask accepted after close stops only its returned request", async () => {
  const result = Promise.withResolvers<import("../../../../src/protocol/modules/side-question.js").SideQuestionResult>()
  const mounted = mountSideQuestion(null, result.promise)
  try {
    mounted.ask("Explain")
    assert.notEqual(mounted.inputDisabled(), true)
    assert.equal(mounted.inputFocusRequested(), true)
    mounted.click("Close")
    result.resolve({ ok: true, requestId: "late" })
    await mounted.ready()
    assert.deepEqual(mounted.mutations, [
      { type: "side-question.ask", sessionId: "parent", question: "Explain" },
      { type: "side-question.stop", sessionId: "parent", requestId: "late" },
    ])
  } finally { mounted.dispose() }
})

test("side question: module retirement does not cancel an ask admitted after its surface disappears", async () => {
  for (const action of ["disable", "dispose"] as const) {
    const result = Promise.withResolvers<import("../../../../src/protocol/modules/side-question.js").SideQuestionResult>()
    const mounted = mountSideQuestion(null, result.promise)
    try {
      mounted.ask("Explain")
      if (action === "disable") mounted.disable()
      else mounted.dispose()
      result.resolve({ ok: true, requestId: "late" })
      await mounted.ready()
      assert.deepEqual(mounted.mutations, [{ type: "side-question.ask", sessionId: "parent", question: "Explain" }])
    } finally { if (action !== "dispose") mounted.dispose() }
  }
})

test("side question: a refused submission keeps the draft for retry with Enter, not Shift Enter", async () => {
  const mounted = mountSideQuestion(null, Promise.resolve({ ok: false, error: "Busy" }))
  try {
    mounted.ask("Explain")
    await mounted.ready()
    assert.match(mounted.text(), /Busy/)
    assert.equal(mounted.draft(), "Explain")
    mounted.key("Enter", true)
    assert.equal(mounted.mutations.length, 1)
    mounted.key("Enter")
    await mounted.ready()
    assert.deepEqual(mounted.mutations[1], { type: "side-question.ask", sessionId: "parent", question: "Explain" })
    assert.equal(mounted.mutations.length, 2)
  } finally { mounted.dispose() }
})

test("side question: the answer that a person reads stays when another client asks", async () => {
  const finished: SideQuestionView = { revision: 2, exchanges: [{ id: "old", question: "Earlier", answer: "Prior answer" }], current: null }
  const mounted = mountSideQuestion(finished)
  try {
    await mounted.ready()
    mounted.scroll(42)
    const other = { id: "other", question: "Theirs?", answer: "", state: "running" } as const
    const failed = { ...other, state: "error", error: "Provider refused" } as const
    for (const [view, status] of [
      [{ ...finished, revision: 3, current: other }, "A newer question is running."],
      [{ ...finished, revision: 4, current: failed }, ""],
      [{ revision: 5, current: null, exchanges: [...finished.exchanges, { id: "other", question: "Theirs?", answer: "Their answer" }] }, ""],
    ] as const) {
      mounted.publish(view)
      await mounted.ready()
      assert.equal(mounted.inFooter("p", status), true)
      assert.doesNotMatch(mounted.text(), /Stop/)
      assert.match(mounted.text(), /Prior answer/)
      assert.doesNotMatch(mounted.text(), /Theirs\?|Their answer/)
      assert.match(mounted.text(), /1 of 2/)
      assert.equal(mounted.offset(), 42)
    }
    mounted.publish({ ...finished, revision: 6, current: other })
    await mounted.ready()
    mounted.click("Next")
    assert.match(mounted.text(), /Theirs\?/)
    assert.equal(mounted.inFooter("p", "Waiting for answer…"), true)
    assert.deepEqual(mounted.mutations, [])
    mounted.click("Stop")
    await mounted.ready()
    assert.deepEqual(mounted.mutations, [{ type: "side-question.stop", sessionId: "parent", requestId: "other" }])
  } finally { mounted.dispose() }
})

test("side question: Escape and leaving do not stop another client's question that the sheet never showed", async () => {
  for (const action of ["escape", "leave"] as const) {
    const mounted = mountSideQuestion({ ...running, current: null })
    try {
      await mounted.ready()
      mounted.publish(running)
      await mounted.ready()
      assert.equal(mounted.inFooter("p", "A newer question is running."), true)
      mounted[action]()
      await mounted.ready()
      assert.equal(mounted.closed(), 1)
      assert.deepEqual(mounted.mutations, [])
    } finally { mounted.dispose() }
  }
})

test("side question: Escape and leaving stop the person's own question that runs behind an earlier answer", async () => {
  for (const action of ["escape", "leave"] as const) {
    const finished: SideQuestionView = { revision: 2, exchanges: [{ id: "first", question: "First", answer: "First answer" }, ...running.exchanges], current: null }
    const mounted = mountSideQuestion(finished, Promise.resolve({ ok: true, requestId: "live" }))
    try {
      mounted.ask("Now?")
      await mounted.ready()
      mounted.click("Previous")
      mounted.publish({ ...finished, current: running.current })
      await mounted.ready()
      assert.match(mounted.text(), /First answer/)
      mounted[action]()
      await mounted.ready()
      assert.deepEqual(mounted.mutations, [
        { type: "side-question.ask", sessionId: "parent", question: "Now?" },
        { type: "side-question.stop", sessionId: "parent", requestId: "live" },
      ])
    } finally { mounted.dispose() }
  }
})

test("side question: no action takes the place of another when an answer starts or lands", async () => {
  const waiting: SideQuestionView = { revision: 1, exchanges: [], current: { id: "live", question: "Now?", answer: "", state: "running" } }
  const mounted = mountSideQuestion(waiting)
  try {
    await mounted.ready()
    const actions = () => mounted.actions()
    const [clear] = actions()
    assert.equal(clear, "Clear")
    assert.ok(!actions().includes("Stop"), "Stop stands beside the words of the running answer")
    const stop = mounted.stopPlace()
    mounted.publish({ ...waiting, current: { ...waiting.current!, answer: "Partial" } })
    await mounted.ready()
    assert.deepEqual(actions(), ["Clear", "Copy"])
    assert.equal(mounted.stopPlace(), stop)
    mounted.publish({ revision: 2, current: null, exchanges: [{ id: "live", question: "Now?", answer: "Partial" }] })
    await mounted.ready()
    assert.deepEqual(actions(), ["Clear", "Copy", "Keep as new session"])
    assert.ok(stop?.isConnected, "the line that held Stop keeps its height")
  } finally { mounted.dispose() }
})
