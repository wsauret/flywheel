import assert from "node:assert/strict"
import { test } from "node:test"
import { jest } from "bun:test"
import { fileURLToPath } from "node:url"
import { importBuiltModule } from "../../../test-support/import-built-module.js"
import { loadSolidFixture } from "../../../test-support/solid-transform.js"
import { mountComposerSubmission } from "../composer-submission-loader-fixture.js"

const build = await Bun.build({
  entrypoints: [fileURLToPath(new URL("option-picker-interaction-fixture.tsx", import.meta.url))],
  target: "bun", conditions: ["browser"], format: "esm",
  plugins: [{
    name: "option-picker-memory-host",
    setup(builder) {
      builder.onLoad({ filter: /[\\/]client-context\.ts$/ }, () => ({
        contents: "export function useClient() { return Reflect.get(globalThis, '__flywheelOptionPickerClient') }", loader: "js",
      }))
      builder.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }))
      builder.onLoad({ filter: /\.tsx$/ }, loadSolidFixture("memory-host"))
    },
  }],
})
if (!build.success) throw new Error(build.logs.map(String).join("\n"))
const output = build.outputs.find(candidate => candidate.kind === "entry-point")
if (!output) throw new Error("Option picker fixture build produced no JavaScript")
const { mountMentionPanel, mountOptionPickers }: typeof import("./option-picker-interaction-fixture.js") = await importBuiltModule(output)

async function withMentions(run: (mounted: ReturnType<typeof mountMentionPanel> & { search(query: string): Promise<void>; answer(...paths: string[]): Promise<void>; fail(): Promise<void> }) => Promise<void>) {
  const originalObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver")
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: class { observe() {} disconnect() {} } })
  jest.useFakeTimers()
  const mounted = mountMentionPanel()
  const settle = async () => { for (let turn = 0; turn < 8; turn += 1) await Promise.resolve() }
  try {
    await run({
      ...mounted,
      async search(query) { mounted.type(query); jest.runOnlyPendingTimers(); await settle() },
      async answer(...paths) { mounted.searches.at(-1)!.answer(paths.map(path => ({ path, directory: false }))); await settle() },
      async fail() { mounted.searches.at(-1)!.fail(new Error("deadline")); await settle() },
    })
  } finally {
    mounted.dispose()
    jest.useRealTimers()
    if (originalObserver) Object.defineProperty(globalThis, "ResizeObserver", originalObserver)
    else Reflect.deleteProperty(globalThis, "ResizeObserver")
  }
}

test("a refined file search keeps its rows and the chosen file, and picks nothing until its answer", () => withMentions(async mounted => {
  await mounted.search("a")
  await mounted.answer("a.ts", "ab.ts", "abc.ts")
  const before = mounted.rows()
  mounted.key("ArrowDown")
  assert.equal(mounted.highlighted(), "ab.ts")
  await mounted.search("ab")
  assert.deepEqual(mounted.rows(), before)
  assert.equal(mounted.highlighted(), "ab.ts")
  mounted.key("ArrowDown")
  assert.equal(mounted.key("Enter"), true, "the held key stays out of the message")
  assert.equal(mounted.key("Tab"), true)
  before[0]!.click()
  assert.deepEqual(mounted.picked, [], "a row of the earlier search answers no key and no press")
  await mounted.answer("ab.ts", "abc.ts")
  assert.deepEqual(mounted.rows(), before.slice(1), "a file in both answers keeps its row")
  assert.equal(mounted.highlighted(), "abc.ts", "a choice made during the search stays on its file")
  mounted.key("Enter")
  assert.deepEqual(mounted.picked, ["abc.ts"])
}))

test("a chosen file that the answer drops needs a second key, and an unmoved highlight takes the best match", () => withMentions(async mounted => {
  await mounted.search("a")
  await mounted.answer("a.ts", "ab.ts")
  await mounted.search("ab")
  mounted.key("ArrowDown")
  await mounted.answer("abc.ts", "abd.ts", "abe.ts")
  assert.equal(mounted.highlighted(), "abd.ts", "the neighbour at the place of the lost file takes the highlight")
  assert.equal(mounted.key("Enter"), true)
  assert.deepEqual(mounted.picked, [], "the person has not seen that the highlight moved")
  mounted.key("Enter")
  assert.deepEqual(mounted.picked, ["abd.ts"])
  await mounted.search("abe")
  await mounted.answer("abe.ts", "abd.ts")
  assert.equal(mounted.highlighted(), "abe.ts")
  mounted.key("Enter")
  assert.deepEqual(mounted.picked, ["abd.ts", "abe.ts"])
}))

for (const { name, answer, entered, place } of [
  { name: "drops the file under the pointer", answer: ["x.ts", "y.ts", "z.ts"], entered: false, place: 1 },
  { name: "drops it and the browser enters the row that took its place", answer: ["x.ts", "y.ts", "z.ts"], entered: true, place: 1 },
  { name: "drops it and another row is pressed", answer: ["x.ts", "y.ts", "z.ts"], entered: false, place: 2 },
  { name: "moves it and puts another file in its place", answer: ["ab.ts", "abc.ts"], entered: false, place: 1 },
]) test(`the first press after an answer ${name} only confirms`, () => withMentions(async mounted => {
  await mounted.search("a")
  await mounted.answer("a.ts", "ab.ts", "abc.ts")
  await mounted.search("ab")
  mounted.point(1)
  await mounted.answer(...answer)
  if (entered) mounted.point(place)
  mounted.rows()[place]!.click()
  assert.deepEqual(mounted.picked, [], "the press was aimed at a file that is no longer there")
  assert.equal(mounted.highlighted(), answer[place])
  mounted.rows()[place]!.click()
  assert.deepEqual(mounted.picked, [answer[place]])
}))

test("a key after a row moves under a still pointer only confirms, and the chosen file still answers one press", () => withMentions(async mounted => {
  await mounted.search("a")
  await mounted.answer("a.ts", "ab.ts", "abc.ts")
  await mounted.search("ab")
  mounted.point(1)
  await mounted.answer("ab.ts", "abc.ts")
  mounted.point(1)
  mounted.key("Enter")
  assert.deepEqual(mounted.picked, [])
  mounted.key("Enter")
  assert.deepEqual(mounted.picked, ["abc.ts"])
  await mounted.search("abc")
  mounted.point(0)
  await mounted.answer("abc.ts", "ab.ts")
  mounted.rows()[1]!.click()
  assert.deepEqual(mounted.picked, ["abc.ts", "ab.ts"], "the person pointed at this file")
}))

for (const [name, next, row] of [
  ["leaves", ["a.ts", "c.ts"], 1],
  ["moves", ["b.ts", "a.ts", "c.ts"], 1],
  ["is replaced", ["x.ts", "y.ts", "z.ts"], 1],
] as const) test(`a finger on a file that ${name} before it lifts inserts nothing, and the next tap picks at once`, () => withMentions(async mounted => {
  await mounted.search("t")
  await mounted.answer("a.ts", "b.ts", "c.ts")
  await mounted.search("ts")
  mounted.touch(row)
  await mounted.answer(...next)
  mounted.lift(row)
  assert.deepEqual(mounted.picked, [], "the finger went down on another file")
  mounted.touch(row)
  mounted.lift(row)
  assert.deepEqual(mounted.picked, [next[row]])
}))

test("a pending file search is marked beside the heading and moves no node", () => withMentions(async mounted => {
  await mounted.search("a")
  await mounted.answer("a.ts", "ab.ts")
  const status = mounted.status()
  const before = mounted.rows()
  assert.ok(status)
  assert.equal(status.textContent, "")
  mounted.type("ab")
  assert.equal(mounted.status(), status)
  assert.equal(status.textContent, "Updating…", "the mark shows from the key, before the search is sent")
  assert.deepEqual(mounted.rows(), before)
  await mounted.search("ab")
  await mounted.answer("a.ts", "ab.ts")
  assert.equal(mounted.status(), status)
  assert.equal(status.textContent, "")
  assert.deepEqual(mounted.rows(), before)
}))

test("a failed file search keeps its rows, picks none of them, and asks again", () => withMentions(async mounted => {
  await mounted.search("a")
  await mounted.answer("a.ts", "ab.ts")
  const before = mounted.rows()
  await mounted.search("ab")
  await mounted.fail()
  assert.deepEqual(mounted.rows(), before)
  assert.match(mounted.status()?.textContent ?? "", /Could not list files.*deadline/)
  before[0]!.click()
  const retry = mounted.retry()
  assert.ok(retry)
  retry.click()
  assert.equal(mounted.searches.length, 3)
  assert.equal(mounted.searches.at(-1)!.query, "ab")
  assert.equal(mounted.status()?.textContent, "Updating…")
  assert.equal(mounted.retry(), retry, "Retry keeps its focus while it runs")
  retry.click()
  assert.equal(mounted.searches.length, 3, "a second press joins the search that runs")
  await mounted.fail()
  assert.equal(mounted.key("Enter"), true, "Enter stays out of the message and asks again")
  assert.equal(mounted.searches.length, 4)
  assert.deepEqual(mounted.picked, [])
  await mounted.answer("ab.ts")
  assert.equal(mounted.retry(), undefined)
  assert.deepEqual(mounted.rows(), before.slice(1))
  mounted.key("Enter")
  assert.deepEqual(mounted.picked, ["ab.ts"])
}))

test("a failed first file search says why and the next key asks again", () => withMentions(async mounted => {
  await mounted.search("a")
  const panel = mounted.panel()
  await mounted.fail()
  assert.equal(mounted.panel(), panel)
  assert.match(mounted.status()?.textContent ?? "", /Could not list files.*deadline/)
  assert.equal(mounted.key("Enter"), false, "without rows the message can be sent")
  await mounted.search("ab")
  assert.equal(mounted.panel(), panel)
  assert.match(mounted.status()?.textContent ?? "", /Finding files/)
  await mounted.answer("ab.ts")
  assert.equal(mounted.panel(), panel)
  assert.deepEqual(mounted.paths(), ["ab.ts"])
}))

test("the file panel stays closed while a search without matches goes on, and opens when files match", () => withMentions(async mounted => {
  await mounted.search("z")
  assert.match(mounted.panel()?.textContent ?? "", /Finding files/)
  await mounted.answer()
  assert.equal(mounted.panel(), undefined)
  await mounted.search("zz")
  assert.equal(mounted.panel(), undefined, "a key must not flash the panel")
  assert.equal(mounted.key("Enter"), false)
  assert.equal(mounted.key("Escape"), false, "with no list to close, Escape reaches the composer")
  await mounted.answer()
  await mounted.search("z")
  await mounted.answer("z.ts")
  assert.deepEqual(mounted.paths(), ["z.ts"])
}))

test("Escape closes the file list and keeps the text and the turn, and the next Escape interrupts (PI-INTERACTION-030)", async () => {
  const mounted = mountComposerSubmission()
  const listed = () => mounted.elements().some(node => node.properties.class === "command-panel mention-panel")
  jest.useFakeTimers()
  try {
    mounted.openWorkflow(true)
    mounted.type("read @")
    assert.equal(listed(), true)
    mounted.key("Escape")
    assert.equal(listed(), false, "the list also closes while its first search runs")
    assert.deepEqual(mounted.interrupts, [])
    mounted.type("read @a")
    jest.runOnlyPendingTimers()
    await mounted.settle()
    assert.deepEqual(mounted.labels(), ["src/app.ts"], "a changed mention lists again")
    assert.equal(mounted.key("Escape"), true)
    assert.equal(listed(), false)
    assert.equal(mounted.text(), "read @a")
    assert.deepEqual(mounted.interrupts, [])
    mounted.key("Escape")
    await mounted.settle()
    assert.deepEqual(mounted.interrupts, ["member-json"])
  } finally {
    mounted.dispose()
    jest.useRealTimers()
  }
})

test("find, more and mention preserve focus on press and perform their action on click", async () => {
  const originalObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver")
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: class {
    observe() {}
    disconnect() {}
  } })
  jest.useFakeTimers()
  const mounted = mountOptionPickers()
  const flush = async () => {
    jest.runOnlyPendingTimers()
    for (let turn = 0; turn < 8; turn += 1) await Promise.resolve()
  }
  try {
    mounted.query()
    await flush()
    for (const surface of ["mention", "find", "more"] as const) {
      assert.equal(mounted.press(surface, "onPointerDown"), true)
      assert.equal(mounted.press(surface, "onMouseDown"), true)
      assert.deepEqual(mounted.opened, surface === "more" ? ["entry-1"] : [])
      assert.deepEqual(mounted.pages, [1])
      mounted.press(surface, "onClick")
      await flush()
    }
    assert.deepEqual(mounted.picked, [{ path: "src/app.ts", directory: false }])
    assert.deepEqual(mounted.opened, ["entry-1"])
    assert.deepEqual(mounted.pages, [1, 2])
  } finally {
    mounted.dispose()
    jest.useRealTimers()
    if (originalObserver) Object.defineProperty(globalThis, "ResizeObserver", originalObserver)
    else Reflect.deleteProperty(globalThis, "ResizeObserver")
  }
})
