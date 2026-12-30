import { createComponent, createRoot, createSignal } from "solid-js"
import type { FrontendMutation } from "../../../../src/protocol/runtime/app-service-types.js"
import { RuntimeLaneLost } from "../../../../src/protocol/client/runtime/connection-failures.js"
import { fakeLanes } from "../../../../tests/helpers/fake-lanes.js"
import type { RuntimeStorageView, StorageReclaimResult } from "../../../../src/protocol/modules/reclaim-storage.js"
import type { StorageReclaimPreview } from "../../../../src/protocol/store-reclaim.js"
import { ClientContext } from "../../app/client-context.js"
import { fakeClient, fakeViewState } from "../../app/client-context-fixture.js"
import { fakeRuntimeConnection } from "../../test-support/runtime-connection-fixture.js"
import { createElement, insert, nodes, textContent } from "../../test-support/render-ownership-host-fixture.js"
import { ReclaimStorageSheet } from "./sheet.js"

/** Runs the real Reclaim storage sheet over a scripted preview and reclaim
 *  answer, with the module's view published through `publish`. */
export function mountReclaimStorage(options: {
  readonly preview: StorageReclaimPreview
  readonly view?: RuntimeStorageView
  /** What the reclaim answers. `lost` ends the connection before the answer. */
  readonly result?: StorageReclaimResult | "lost"
}) {
  return createRoot(dispose => {
    const root = createElement("root")
    const mutations: FrontendMutation[] = []
    let answered = options.preview
    let snapshotReads = 0
    let previewReads = 0
    let held: PromiseWithResolvers<StorageReclaimPreview> | undefined
    const lifetime = new AbortController()
    const [view, setView] = createSignal<RuntimeStorageView | null>(options.view ?? null)
    const idle = fakeViewState()
    const lanes = fakeLanes()
    const client = fakeClient({
      signal: lifetime.signal,
      state: () => ({ ...idle, modules: { ...idle.modules, reclaim_storage: view() } }),
      connection: fakeRuntimeConnection({
        onDispatch: (mutation) => { mutations.push(mutation) },
        queries: { storageSnapshot: () => { snapshotReads++; return { snapshotPosition: 0, storage: view() ?? { usage: null, lastReclaim: null } } }, "storage.reclaimPreview": () => { previewReads++; const late = held; held = undefined; return late?.promise ?? answered } },
        mutations: { "storage.reclaim": () => {
          if (options.result !== "lost") return options.result ?? { ok: true }
          lanes.end()
          throw new RuntimeLaneLost(new Error("SocketCloseError: 1006"))
        } },
      }, lanes.client),
    })
    insert(root, createComponent(ClientContext.Provider, {
      value: client,
      get children() { return createComponent(ReclaimStorageSheet, {}) },
    }))
    const button = (label: string) => nodes(root).find(item => item.tag === "button" && textContent(item) === label)
    const row = (label: string) => nodes(root).find(item => String(item.properties.class).includes("sheet-row") && textContent(item).startsWith(label))
    const paragraph = (start: string) => nodes(root).find(item => item.tag === "p" && textContent(item).startsWith(start))
    return {
      mutations, button, row, paragraph,
      text: () => textContent(root),
      alert: () => { const node = nodes(root).find(item => item.properties.role === "alert"); return node && textContent(node) },
      publish: setView,
      reconnect: lanes.open,
      snapshotReads: () => snapshotReads,
      previewReads: () => previewReads,
      /** The service measures `next`, which the next preview read answers. */
      measure(next: StorageReclaimPreview) { answered = next },
      /** The next preview read answers when the test says. */
      holdPreview() {
        held = Promise.withResolvers<StorageReclaimPreview>()
        return held
      },
      click(label: string) {
        const run = button(label)?.properties.onClick
        if (typeof run !== "function") throw new TypeError(`Missing click: ${label}`)
        run()
      },
      async settle() { for (let n = 0; n < 24; n++) await Promise.resolve() },
      dispose() { lifetime.abort(); dispose() },
    }
  })
}
