import assert from "node:assert/strict"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { importBuiltModule } from "../../test-support/import-built-module.js"
import { loadSolidFixture } from "../../test-support/solid-transform.js"

const build = await Bun.build({
  entrypoints: [fileURLToPath(new URL("sheet-fixture.ts", import.meta.url))],
  target: "bun", conditions: ["browser"], format: "esm",
  plugins: [{ name: "storage-memory-host", setup(builder) {
    builder.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }))
    builder.onLoad({ filter: /focus-trap\.ts$/ }, () => ({ contents: "export function trapFocus() {}", loader: "js" }))
    builder.onLoad({ filter: /\.tsx$/ }, loadSolidFixture("memory-host"))
  } }],
})
if (!build.success) throw new Error(build.logs.map(String).join("\n"))
const output = build.outputs.find(item => item.kind === "entry-point")
if (!output) throw new Error("Missing storage fixture build")
const { mountReclaimStorage }: typeof import("./sheet-fixture.js") = await importBuiltModule(output)

const GiB = 1024 ** 3
const preview = { storeBytes: 5 * GiB, reclaimableBytes: 2 * GiB, freeBytes: 16 * GiB, neededBytes: 3 * GiB }
const refused = { kind: "refused" as const, reason: "busy" as const, message: "A reclaim already runs." }
const NOTHING_COUNTED = "Nothing to free right now. A run can still find some."

test("a confirmed reclaim runs once and updates the last run and preview in place", async () => {
  const mounted = mountReclaimStorage({ preview, view: { usage: null, lastReclaim: { outcome: refused, at: 1 } } })
  try {
    await mounted.settle()
    assert.match(mounted.text(), /Flywheel data5\.0 GiB/)
    assert.match(mounted.text(), /Can be freed2\.0 GiB/)
    assert.match(mounted.text(), /Free disk space16\.0 GiB/)
    assert.doesNotMatch(mounted.text(), /needs/)
    assert.match(mounted.text(), /Last runA reclaim already runs\.refused: busy/)
    assert.match(mounted.text(), /The project closes while this runs/)
    const last = mounted.row("Last run")
    const confirm = mounted.button("Reclaim storage")
    assert.ok(last && confirm)
    assert.equal(confirm.properties.class, "primary")
    const store = mounted.row("Flywheel data")
    const notice = mounted.paragraph("The project closes")
    assert.ok(store && notice)
    mounted.click("Reclaim storage")
    mounted.click("Reclaim storage")
    await mounted.settle()
    assert.deepEqual(mounted.mutations, [{ type: "storage.reclaim" }])
    assert.equal(mounted.button("Reclaim storage"), confirm)
    assert.equal(confirm.properties["aria-disabled"], true)
    assert.notEqual(confirm.properties.disabled, true, "a native disabled takes the focus from the pressed button")
    assert.match(mounted.text(), /Reclaiming storage\. The project opens again when it is done\./)

    mounted.measure({ ...preview, storeBytes: 3 * GiB, reclaimableBytes: 0 })
    const after = { usage: { storeBytes: 3 * GiB, reclaimableBytes: 0 }, lastReclaim: { outcome: { kind: "reclaimed" as const, beforeBytes: 5 * GiB, afterBytes: 3 * GiB, rowsDeleted: 4 }, at: 2 } }
    mounted.publish(after)
    await mounted.settle()
    assert.equal(mounted.row("Last run"), last)
    assert.match(mounted.text(), /Last runReclaimed 2\.0 GiB: 5\.0 GiB to 3\.0 GiBreclaimed 2\.0 GiB/)
    assert.match(mounted.text(), /Flywheel data3\.0 GiB/)
    assert.match(mounted.text(), /Can be freed0 B/)
    assert.doesNotMatch(mounted.text(), /Reclaiming storage\./)
    assert.equal(mounted.row("Flywheel data"), store)
    // With nothing counted, the same paragraph says why the run is still offered.
    assert.equal(mounted.paragraph(`${NOTHING_COUNTED} The project closes while this runs`), notice)
    assert.equal(notice.properties.class, undefined)
    assert.equal(mounted.button("Reclaim storage"), confirm)
    assert.equal(confirm?.properties["aria-disabled"], undefined)
    assert.equal(confirm.properties.class, "secondary")
    const reads = mounted.previewReads()
    mounted.publish({ ...after })
    await mounted.settle()
    assert.equal(mounted.previewReads(), reads)
  } finally { mounted.dispose() }
})

test("a refusal shows its reason and no confirmation", async () => {
  const mounted = mountReclaimStorage({ preview: { ...preview, freeBytes: 0, refusal: "Free 3.0 GiB of disk space first." } })
  try {
    await mounted.settle()
    assert.match(mounted.text(), /Free 3\.0 GiB of disk space first\./)
    assert.equal(mounted.paragraph("Free 3.0 GiB")?.properties.class, "reclaim-storage-warning")
    assert.match(mounted.text(), /The project closes/)
    assert.match(mounted.text(), /needs 3\.0 GiB/)
    assert.equal(mounted.button("Reclaim storage"), undefined)
  } finally { mounted.dispose() }
})

test("a project with no store says so and offers no confirmation", async () => {
  const mounted = mountReclaimStorage({ preview: null })
  try {
    await mounted.settle()
    assert.match(mounted.text(), /This project holds no Flywheel store, or no Flywheel service serves it\./)
    assert.equal(mounted.button("Reclaim storage"), undefined)
  } finally { mounted.dispose() }
})

test("a refused run shows its error and leaves the confirmation available", async () => {
  const mounted = mountReclaimStorage({ preview, result: { ok: false, error: "Sessions of this project are still running." } })
  try {
    await mounted.settle()
    mounted.click("Reclaim storage")
    await mounted.settle()
    assert.match(mounted.text(), /Sessions of this project are still running\./)
    assert.equal(mounted.paragraph("Sessions of this project")?.properties.role, "alert")
    assert.equal(mounted.button("Reclaim storage")?.properties["aria-disabled"], undefined)
  } finally { mounted.dispose() }
})

test("a reread keeps the sizes, holds the run until it answers, and says why it failed", async () => {
  const mounted = mountReclaimStorage({ preview, view: { usage: { storeBytes: 5 * GiB, reclaimableBytes: 2 * GiB }, lastReclaim: null } })
  try {
    await mounted.settle()
    const store = mounted.row("Flywheel data")
    const confirm = mounted.button("Reclaim storage")
    assert.ok(store && confirm)
    const late = mounted.holdPreview()
    mounted.publish({ usage: { storeBytes: 6 * GiB, reclaimableBytes: 3 * GiB }, lastReclaim: null })
    await mounted.settle()
    assert.equal(mounted.row("Flywheel data"), store)
    mounted.click("Reclaim storage")
    await mounted.settle()
    assert.deepEqual(mounted.mutations, [], "a run never starts on sizes that are out of date")
    late.reject(new Error("deadline exceeded"))
    await mounted.settle()
    assert.equal(mounted.row("Flywheel data"), store)
    assert.equal(mounted.button("Reclaim storage"), confirm)
    assert.match(mounted.text(), /Not updated: deadline exceeded/)
    mounted.click("Reclaim storage")
    await mounted.settle()
    assert.deepEqual(mounted.mutations, [])
    mounted.measure({ ...preview, storeBytes: 6 * GiB })
    mounted.click("Retry")
    await mounted.settle()
    assert.equal(mounted.row("Flywheel data"), store)
    assert.match(mounted.text(), /Flywheel data6\.0 GiB/)
    assert.doesNotMatch(mounted.text(), /Not updated/)
    mounted.click("Reclaim storage")
    await mounted.settle()
    assert.equal(mounted.mutations.length, 1)
  } finally { mounted.dispose() }
})

const earlier = { usage: null, lastReclaim: { outcome: refused, at: 1 } }
test("an outcome published before the reply ends the run", async () => {
  const mounted = mountReclaimStorage({ preview, view: earlier })
  try {
    await mounted.settle()
    mounted.click("Reclaim storage")
    mounted.publish({ usage: null, lastReclaim: { outcome: refused, at: 2 } })
    await mounted.settle()
    assert.equal(mounted.mutations.length, 1)
    assert.doesNotMatch(mounted.text(), /Reclaiming storage/)
    assert.equal(mounted.button("Reclaim storage")?.properties["aria-disabled"], undefined)
    assert.equal(mounted.snapshotReads(), 0)
  } finally { mounted.dispose() }
})

const lostRuns = [
  { name: "ran and freed space", view: { usage: null, lastReclaim: { outcome: { kind: "reclaimed" as const, beforeBytes: 5 * GiB, afterBytes: 3 * GiB, rowsDeleted: 4 }, at: 2 } }, says: /Last runReclaimed 2\.0 GiB/, alert: undefined },
  { name: "ran and failed", view: { usage: null, lastReclaim: { outcome: { kind: "failed" as const, message: "The disk filled up." }, at: 2 } }, says: /Last runThe disk filled up\./, alert: undefined },
  { name: "has no newer record", view: earlier, says: /Last runA reclaim already runs/, alert: "The connection dropped before Flywheel answered. Whether the run started is unknown." },
  { name: "has no record", view: { usage: null, lastReclaim: null }, says: /Flywheel data/, alert: "The connection dropped before Flywheel answered. Whether the run started is unknown." },
]
for (const lost of lostRuns) test(`a run whose answer was lost with its connection and that ${lost.name} says so on the next one`, async () => {
  const mounted = mountReclaimStorage({ preview, view: earlier, result: "lost" })
  try {
    await mounted.settle()
    mounted.click("Reclaim storage")
    await mounted.settle()
    assert.equal(mounted.alert(), undefined, "a lost answer is no failure")
    assert.match(mounted.text(), /The connection dropped\. Flywheel checks the run when it is back\./)
    assert.equal(mounted.snapshotReads(), 0)
    mounted.publish(lost.view)
    mounted.reconnect()
    await mounted.settle()
    assert.equal(mounted.snapshotReads(), 1)
    assert.equal(mounted.alert(), lost.alert)
    assert.match(mounted.text(), lost.says)
    assert.doesNotMatch(mounted.text(), /again in a moment|checks the run/)
    if (lost.alert) {
      mounted.publish({ usage: null, lastReclaim: { outcome: refused, at: 2 } })
      await mounted.settle()
      assert.equal(mounted.alert(), undefined, "a later outcome resolves the uncertainty")
    }
    assert.equal(mounted.mutations.length, 1, "the run is never sent twice")
    assert.equal(mounted.button("Reclaim storage")?.properties["aria-disabled"], undefined)
  } finally { mounted.dispose() }
})
