/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import type { Renderable } from "@opentui/core"
import { fakeLanes } from "../../../../helpers/fake-lanes.js"
import { recordedDispatch, runtimeDispatch, runtimeQuery } from "../../../../helpers/runtime-dispatch.js"
import { moduleDomainReader } from "../../../../../src/protocol/client/modules/module-domain.js"
import { storageDomain, type RuntimeStorageView, type StorageReclaimResult } from "../../../../../src/protocol/modules/reclaim-storage.js"
import { RuntimeLaneLost } from "../../../../../src/protocol/client/runtime/connection-failures.js"
import type { StorageReclaimPreview } from "../../../../../src/protocol/store-reclaim.js"
import type { FrontendMutation } from "../../../../../src/protocol/runtime/app-service-types.js"
import flywheelTheme from "../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../src/tui/context/theme/resolve.js"
const [{ TextRenderable }, { testRender }, { createSignal }, { createComponent }, { ThemeProvider }, { createReclaimStorageSurface }, { createModalStack }] = await Promise.all([
  import("@opentui/core"), import("../../../../helpers/tui-render.js"), import("solid-js"), import("solid-js/web"), import("../../../../../src/tui/context/theme.js"),
  import("../../../../../src/tui/modules/reclaim-storage/surface.js"), import("../../../../../src/tui/components/modal-stack.js"),
])

const descendants = (node: Renderable): Renderable[] => [node, ...node.getChildren().flatMap(descendants)]
const GiB = 1024 * 1024 * 1024

async function openSurface(preview: StorageReclaimPreview, reclaim: StorageReclaimResult | "lost" = { ok: true }) {
  const lanes = fakeLanes()
  const commands: FrontendMutation[] = []
  const modal = createModalStack()
  let answer: () => StorageReclaimPreview | Promise<StorageReclaimPreview> = () => preview
  let previewReads = 0
  const [view, setView] = createSignal<RuntimeStorageView>({ usage: null, lastReclaim: { outcome: { kind: "reclaimed", beforeBytes: 4 * GiB, afterBytes: GiB, rowsDeleted: 10 }, at: 1 } })
  const read = moduleDomainReader((domain) => domain.domain === storageDomain.domain ? view() : undefined)
  function Surface() {
    createReclaimStorageSurface({
      modal, read, onLane: lanes.onLane,
      client: { query: runtimeQuery({ storageSnapshot: () => ({ snapshotPosition: 0, storage: view() }), "storage.reclaimPreview": async () => { previewReads++; return answer() } }), dispatch: recordedDispatch((command) => commands.push(command), runtimeDispatch({ "storage.reclaim": async () => {
        if (reclaim !== "lost") return reclaim
        lanes.end()
        throw new RuntimeLaneLost(new Error("SocketCloseError: 1006"))
      } })) },
    })()
    const entry = modal.stack[0]
    if (!entry) throw new Error("Reclaim storage did not open")
    return typeof entry.element === "function" ? entry.element() : entry.element
  }
  const rendered = await testRender(() => createComponent(ThemeProvider, { mode: "dark", get children() { return createComponent(Surface, {}) } }), { width: 90, height: 30 })
  const settle = async () => { for (let turn = 0; turn < 24; turn++) await Promise.resolve(); await rendered.renderOnce(); await rendered.renderOnce() }
  const press = async (name: string) => { modal.stack[0]?.onKey?.({ name }); await settle() }
  await settle()
  // Joined without frame borders, so a check reads wrapped sentences whole.
  const frame = () => rendered.captureCharFrame().split("\n").map((line) => line.replace(/[│╭╮╰╯─]/g, "").trim()).filter(Boolean).join(" ")
  return {
    rendered, commands, press, frame, settle,
    previewReads: () => previewReads,
    /** The service measures `next`, publishes `published`, and the next preview read answers `next`. */
    publish(next: StorageReclaimPreview, published: RuntimeStorageView) { answer = () => next; setView(published) },
    /** The live view moves, and `next` answers each preview read from now on. */
    publishLate(next: typeof answer, published: RuntimeStorageView) { answer = next; setView(published) },
    reconnect: lanes.open,
    texts: () => descendants(rendered.renderer.root).filter((node) => node instanceof TextRenderable && /Flywheel data|Can be freed|The project closes/.test(node.plainText)),
    height: () => rendered.captureCharFrame().split("\n").filter((line) => line.trim()).length,
  }
}

const preview = { storeBytes: 6 * GiB, reclaimableBytes: 3 * GiB, freeBytes: Math.round(16.8 * GiB), neededBytes: Math.round(3.1 * GiB) }
const NOTHING_COUNTED = "Nothing to free right now. A run can still find some."

test("starts reclaim once and refreshes the preview when the outcome arrives", async () => {
  const surface = await openSurface(preview)
  try {
    const frame = surface.frame()
    expect(frame).toContain("Reclaim storage")
    expect(frame).toContain("Flywheel data: 6.0 GiB")
    expect(frame).toContain("Can be freed: 3.0 GiB")
    expect(frame).toContain("Free disk space: 16.8 GiB")
    expect(frame).not.toContain("3.1 GiB")
    expect(frame).toContain("Last run: Reclaimed 3.0 GiB: 4.0 GiB to 1.0 GiB")
    expect(frame).toContain("Its sessions continue on their next message.")
    expect(frame).not.toContain(NOTHING_COUNTED)
    await surface.press("return")
    expect(surface.commands).toEqual([{ type: "storage.reclaim" }])
    expect(surface.frame()).toContain("Reclaiming storage. The project opens again when it is done.")
    await surface.press("return")
    expect(surface.commands).toHaveLength(1)
    const after = { ...preview, storeBytes: 3 * GiB, reclaimableBytes: 0 }
    const outcome = { kind: "reclaimed" as const, beforeBytes: 6 * GiB, afterBytes: 3 * GiB, rowsDeleted: 4 }
    surface.publish(after, { usage: { storeBytes: 3 * GiB, reclaimableBytes: 0 }, lastReclaim: { outcome, at: 2 } })
    await surface.settle()
    expect(surface.frame()).toContain("Flywheel data: 3.0 GiB")
    expect(surface.frame()).toContain("Can be freed: 0 B")
    expect(surface.frame()).toContain("Last run: Reclaimed 3.0 GiB: 6.0 GiB to 3.0 GiB")
    expect(surface.frame()).not.toContain("Reclaiming storage.")
    // The same sizes published again read nothing more.
    const reads = surface.previewReads()
    surface.publish(after, { usage: { storeBytes: 3 * GiB, reclaimableBytes: 0 }, lastReclaim: { outcome, at: 2 } })
    await surface.settle()
    expect(surface.previewReads()).toBe(reads)
  } finally { surface.rendered.renderer.destroy() }
})

test("a preview that counts nothing to give back says why the run is still offered, and runs it", async () => {
  // The count holds only what the service measured before a run, and a run always rebuilds the store.
  const surface = await openSurface({ ...preview, reclaimableBytes: 0 })
  try {
    expect(surface.frame()).toContain("Can be freed: 0 B")
    expect(surface.frame()).toContain(`${NOTHING_COUNTED} The project closes while this runs`)
    const spans = surface.rendered.captureSpans().lines.flatMap((line) => line.spans)
    expect(spans.find((span) => span.text.includes("Nothing to free"))?.fg.equals(resolveTheme(flywheelTheme, "dark").textMuted)).toBe(true)
    await surface.press("return")
    expect(surface.commands).toEqual([{ type: "storage.reclaim" }])
  } finally { surface.rendered.renderer.destroy() }
})

test("a run waits while the sizes on screen are read again", async () => {
  const surface = await openSurface(preview)
  try {
    const late = Promise.withResolvers<StorageReclaimPreview>()
    surface.publishLate(() => late.promise, { usage: { storeBytes: 7 * GiB, reclaimableBytes: 0 }, lastReclaim: null })
    await surface.settle()
    await surface.press("return")
    expect(surface.commands).toEqual([])
    late.resolve({ ...preview, storeBytes: 7 * GiB })
    await surface.settle()
    await surface.press("return")
    expect(surface.commands).toEqual([{ type: "storage.reclaim" }])
  } finally { surface.rendered.renderer.destroy() }
})

test("a refusal shows its reason and offers no confirm", async () => {
  const surface = await openSurface({ ...preview, freeBytes: GiB, refusal: "Free 3.1 GiB of disk space first." })
  try {
    expect(surface.frame()).toContain("Needed: 3.1 GiB")
    expect(surface.frame()).toContain("Free 3.1 GiB of disk space first.")
    expect(surface.frame()).toContain("Its sessions continue")
    await surface.press("return")
    expect(surface.commands).toEqual([])
  } finally { surface.rendered.renderer.destroy() }
})

test("a refused run shows the error, and a missing store offers no confirm", async () => {
  const refused = await openSurface(preview, { ok: false, error: "The store is busy." })
  try {
    await refused.press("return")
    expect(refused.frame()).toContain("The store is busy.")
    expect(refused.frame()).not.toContain("Reclaiming storage.")
  } finally { refused.rendered.renderer.destroy() }
  const missing = await openSurface(null)
  try {
    expect(missing.frame()).toContain("This project holds no Flywheel store, or no Flywheel service serves it.")
    await missing.press("return")
    expect(missing.commands).toEqual([])
  } finally { missing.rendered.renderer.destroy() }
})

test("keeps the sizes in place when a reread fails, and reclaims nothing until the sizes are current again", async () => {
  const surface = await openSurface(preview)
  const lastReclaim = { outcome: { kind: "reclaimed" as const, beforeBytes: 4 * GiB, afterBytes: GiB, rowsDeleted: 10 }, at: 1 }
  const sizes = (storeBytes: number): RuntimeStorageView => ({ usage: { storeBytes, reclaimableBytes: preview.reclaimableBytes }, lastReclaim })
  try {
    const [texts, height] = [surface.texts(), surface.height()]
    expect(texts).toHaveLength(3)
    const late = Promise.withResolvers<StorageReclaimPreview>()
    surface.publishLate(() => late.promise, sizes(7 * GiB))
    await surface.settle()
    const pending = surface.frame()
    late.reject(new Error("connection lost"))
    await surface.settle()
    expect(surface.frame()).toContain("Flywheel data: 6.0 GiB")
    expect(surface.frame()).toContain("Not updated: connection lost · r retry")
    expect([surface.texts(), surface.height()]).toEqual([texts, height])
    expect(pending).toContain("Updating...")
    await surface.press("return")
    expect(surface.commands, "a run waits after a failure").toEqual([])

    // The view moves back to the sizes on screen, which the failed read never confirmed.
    const reads = surface.previewReads()
    surface.publishLate(() => { throw new Error("still lost") }, sizes(6 * GiB))
    await surface.settle()
    expect(surface.previewReads()).toBe(reads + 1)
    surface.publishLate(() => ({ ...preview, storeBytes: 7 * GiB }), sizes(6 * GiB))
    await surface.press("r")
    expect(surface.frame()).toContain("Flywheel data: 7.0 GiB")
    expect(surface.frame()).not.toContain("Not updated")
    expect([surface.texts(), surface.height()]).toEqual([texts, height])
    await surface.press("return")
    expect(surface.commands).toEqual([{ type: "storage.reclaim" }])
  } finally { surface.rendered.renderer.destroy() }
})

test.each([
  { name: "ran", lastReclaim: { outcome: { kind: "failed" as const, message: "The disk filled up." }, at: 2 }, says: "Last run: The disk filled up." },
  { name: "has no newer record", lastReclaim: undefined, says: "The connection dropped before Flywheel answered. Whether the run started is unknown." },
  { name: "has no record", lastReclaim: null, says: "Whether the run started is unknown." },
])("a run whose answer was lost with its connection and that $name says so on the next one", async ({ lastReclaim, says }) => {
  const surface = await openSurface(preview, "lost")
  try {
    await surface.press("return")
    expect(surface.frame()).toContain("Flywheel checks the run when it is back.")
    expect(surface.frame()).not.toContain("SocketCloseError")
    if (lastReclaim !== undefined) surface.publish(preview, { usage: null, lastReclaim })
    surface.reconnect()
    await surface.settle()
    expect(surface.frame()).toContain(says)
    expect(surface.frame()).not.toContain("checks the run")
    expect(surface.commands, "the run is never sent twice").toEqual([{ type: "storage.reclaim" }])
  } finally { surface.rendered.renderer.destroy() }
})
