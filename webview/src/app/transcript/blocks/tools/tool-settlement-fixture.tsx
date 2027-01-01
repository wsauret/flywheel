import { batch, createRoot, createSignal } from "solid-js"

import type { FrontendToolEntry, FrontendToolStreamingText } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { createBlockDisclosure } from "../block-disclosure.js"
import { Block } from "../blocks.js"
import { presentedBlock } from "../../../../client/session/residents/presented-block-fixture.js"
import { createElement, insert, nodes, textContent } from "../../../../test-support/render-ownership-host-fixture.js"
import type { ResidentBody } from "../../../../../../src/protocol/client/chat/transcript/transcript-view.js"
import type { MutationEvidenceReader } from "../../../../../../src/protocol/client/chat/transcript/mutation-evidence.js"

type HostNode = ReturnType<typeof createElement>

function withoutRowMeta(node: HostNode): HostNode {
  return { ...node, children: node.children.filter(child => child.properties.class !== "row-meta").map(withoutRowMeta) }
}

/** Mounts one tool row in the in-memory host with an entry the test repaves,
 *  the way a background command's row changes when it settles. */
export function mountToolRow(entry: FrontendToolEntry, evidenceReader?: MutationEvidenceReader, onHydrate?: (id: string) => void) {
  const root = createElement("root")
  const disclosure = createBlockDisclosure()
  const [block, setBlock] = createSignal(entry)
  const [hydratedBody, setBody] = createSignal<ResidentBody>()
  const [streaming, setStreaming] = createSignal<FrontendToolStreamingText>()
  const openedPaths: string[] = []
  let hydrationRequests = 0
  const dispose = createRoot((disposeRoot) => {
    insert(root, () => (
      <Block
        block={presentedBlock(block())}
        sessionId="session-1"
        disclosure={disclosure}
        body={hydratedBody()}
        streaming={streaming()}
        mutationEvidence={evidenceReader}
        canOpenFiles={true}
        onOpenFile={path => { openedPaths.push(path) }}
        onHydrate={id => { hydrationRequests += 1; onHydrate?.(id) }}
        onTerminateBackground={() => {}}
        onDetachBash={() => {}}
        working={() => false}
        onSelectSession={() => {}}
        roleAssignments={{ get: () => undefined, subscribe: (_sessionId, listener) => { listener(undefined); return () => {} } }}
        nestedAgents={{ get: () => undefined, subscribe: () => () => {} }}
        statuses={{ get: () => undefined, subscribe: () => () => {} }}
        writeSyntaxTheme="vesper"
      />
    ))
    return disposeRoot
  })
  return {
    open: () => disclosure.setOpen("session-1", `tool:${entry.id}`, true),
    close: () => disclosure.setOpen("session-1", `tool:${entry.id}`, false),
    setBody,
    imageBoxes: () => nodes(root).filter(node => node.tag === "button" && node.properties.class === "image-box"),
    images: () => nodes(root).filter(node => node.tag === "img"),
    settle: (next: FrontendToolEntry) => setBlock(next),
    /** One publication of the transcript, as the page takes it from the store. */
    publish: (next: FrontendToolEntry, body: ResidentBody | undefined, live: FrontendToolStreamingText | undefined) => batch(() => { setBlock(next); setBody(() => body); setStreaming(() => live) }),
    heading: () => nodes(root).find(node => node.tag === "button" && "aria-expanded" in node.properties && String(node.properties.class).includes("disclosure")),
    /** The row's own text, without its time corner, which these tests do not assert. */
    text: () => textContent(withoutRowMeta(root)),
    openedPaths,
    hydrationRequests: () => hydrationRequests,
    output: () => nodes(root).find(node => node.tag === "pre" && node.properties.class === "code"),
    clickBody: (body: HostNode, selected = false) => {
      const click = body.properties.onClick
      if (typeof click === "function") click({ target: body, currentTarget: { ownerDocument: { getSelection: () => ({ isCollapsed: !selected }) } } })
    },
    click: (label: string) => {
      const button = nodes(root).find(node => node.tag === "button" && textContent(node) === label)
      if (!button || typeof button.properties.onClick !== "function") throw new Error(`Button not found: ${label}`)
      button.properties.onClick()
    },
    /** The row's nodes of one class, for a check that a node stays the same node. */
    withClass: (name: string) => nodes(root).filter(node => String(node.properties.class).split(" ").includes(name)),
    files: () => nodes(root).filter((node) => node.tag === "section" && String(node.properties.class).includes("diff-file")).map((node) => ({
      body: nodes(node).find(child => child.properties.class === "diff"),
      classList: node.properties.classList,
      style: node.properties.style,
      html: nodes(node).map((child) => child.properties.innerHTML ?? "").join(""),
    })),
    dispose,
  }
}
