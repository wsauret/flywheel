import { createRoot } from "solid-js"

import type { LinkedFileQuery, LinkedFileResult } from "../../../../src/protocol/transcript/linked-file-protocol-types.js"
import type { RuntimeConnection } from "../../../../src/protocol/client/runtime/connection.js"
import { createElement, insert, nodes, textContent } from "../../test-support/render-ownership-host-fixture.js"
import { fakeRuntimeConnection } from "../../test-support/runtime-connection-fixture.js"
import { fakeClient, fakeClientHost } from "../client-context-fixture.js"
import { ClientContext } from "../client-context.js"
import { keepRowFocus } from "../controls/row-focus.js"
import { FileViewer } from "./file-viewer.js"

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 12; turn += 1) await Promise.resolve()
}

/** Mounts the real file viewer over a connection that answers each piece with
 *  `answer`, on a touch device, in a client that keeps the focus of its rows. The memory host has no page, so the fixture
 *  keeps the policies that the viewer adds to it and holds each share open. */
export function mountFileViewer(path: string, answer: (query: LinkedFileQuery) => Promise<LinkedFileResult>, pageFrame?: string, line?: number) {
  const policies: { httpEquiv: string; content: string }[] = []
  const shares: PromiseWithResolvers<void>[] = []
  const share = () => { const next = Promise.withResolvers<void>(); shares.push(next); return next.promise }
  const shims = {
    window: { matchMedia: () => ({ matches: true }), navigator: { canShare: () => true, share } },
    ResizeObserver: class { observe() {} disconnect() {} },
    document: {
      head: { querySelectorAll: () => policies, append: (meta: typeof policies[number]) => { policies.push(meta) } },
      createElement: () => ({ httpEquiv: "", content: "" }),
    },
  }
  const originals = Object.keys(shims).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const [name, value] of Object.entries(shims)) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  return createRoot((disposeRoot) => {
    const root = createElement("root")
    const queries: LinkedFileQuery[] = []
    const connection: RuntimeConnection = fakeRuntimeConnection({ queries: { linkedFile: (query) => { queries.push(query); return answer(query) } } })
    const client = fakeClient({ connection, host: fakeClientHost({ capabilities: pageFrame === undefined ? {} : { pageFrame } }) })
    let closes = 0
    insert(root, <ClientContext.Provider value={client}>
      <div ref={keepRowFocus}>
        <FileViewer link={{ sessionId: "chat", blockId: "text:1", path, ...(line === undefined ? {} : { line }) }} onClose={() => { closes += 1; dispose() }} />
      </div>
    </ClientContext.Provider>)
    let disposed = false
    function dispose() {
      if (disposed) return
      disposed = true
      disposeRoot()
    }
    const button = (label: string) => nodes(root).find((node) => node.tag === "button" && textContent(node) === label)
    return {
      queries,
      policies,
      shares,
      settle,
      closes: () => closes,
      text: () => textContent(root),
      button,
      press(label: string) {
        const handler = button(label)?.properties.onClick
        if (typeof handler !== "function") throw new TypeError(`No ${label} button`)
        handler()
      },
      focused: () => root.ownerDocument.activeElement,
      elementOf: (name: string) => nodes(root).find((node) => node.properties.class === name),
      element: (tag: string) => nodes(root).find((node) => node.tag === tag),
      dispose() {
        dispose()
        for (const [name, descriptor] of originals) {
          if (descriptor) Object.defineProperty(globalThis, name, descriptor)
          else Reflect.deleteProperty(globalThis, name)
        }
      },
    }
  })
}
