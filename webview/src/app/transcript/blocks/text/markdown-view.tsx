import { createMemo, createRenderEffect, untrack, useContext } from "solid-js"

import { copyFrom } from "../../../../client/input/copy.js"
import type { FileLink } from "../../../files/linked-file.js"
import { withoutUnfinishedReference } from "../../../../../../src/protocol/client/reply-links.js"
import { ClientContext } from "../../../client-context.js"
import { createMarkdownStream } from "./markdown.js"
import { patchMarkdownChildren } from "../../../controls/markdown-dom.js"

/** Rendered markdown that may still be arriving.
 *
 *  The element's children are the document's top-level blocks, exactly as one
 *  `innerHTML` render would produce them, so the stylesheet's child selectors
 *  hold. Only the nodes after the settled prefix are patched when the source
 *  grows, so a token appended to a long reply costs its last block, not the
 *  whole document. Existing paragraphs, code blocks, and text update in place. */
export function Markdown(props: {
  class: string
  source: string
  /** The session that the text belongs to, and the row that gives its relative
   *  file links their directory. A text of no row opens no file, because the
   *  session can move to another directory after the text was written. */
  within: Omit<FileLink, "path" | "line"> | undefined
  /** More text can still arrive at the end, so an address or a path that is
   *  only partly there waits until it is whole (PI-INTERACTION-062). */
  live?: boolean
}) {
  const client = useContext(ClientContext)
  // The host and the place of a text never change while it is mounted.
  const stream = createMarkdownStream(untrack(() => client?.actions.canOpenFiles ? "address" : client && props.within ? "open" : "label"))
  const source = createMemo(() => props.live ? withoutUnfinishedReference(props.source) : props.source)
  // The live tail can become settled without changing its DOM identity.
  let settledNodes = 0
  const openFile = (target: Element): boolean => {
    const { file: path, line } = target.closest<HTMLElement>("[data-file]")?.dataset ?? {}
    if (path !== undefined && props.within !== undefined) client?.openFileLink({ ...props.within, path, ...(line === undefined ? {} : { line: Number(line) }) })
    return path !== undefined
  }
  // One listener for every code block's copy button and every file link,
  // present or future: they arrive as inserted HTML and would lose a handler
  // set on them.
  const onClick = (event: MouseEvent): void => {
    if (!(event.target instanceof Element) || openFile(event.target)) return
    const button = event.target.closest<HTMLElement>(".code-copy")
    const code = button?.closest("pre")?.querySelector("code")
    if (button && code) void copyFrom(button, code.textContent ?? "")
  }
  return (
    <div
      class={props.class}
      onClick={onClick}
      // A link without an address gets no click from Enter.
      onKeyDown={(event) => { if (event.key === "Enter" && event.target instanceof Element && openFile(event.target)) event.preventDefault() }}
      ref={(element) => {
        const settled = element.ownerDocument.createElement("template")
        const tail = element.ownerDocument.createElement("template")
        createRenderEffect(() => {
          const step = stream.advance(source())
          if (step.reset) settledNodes = 0
          settled.innerHTML = step.settledHtml
          tail.innerHTML = step.tailHtml
          const settledCount = settled.content.childNodes.length
          patchMarkdownChildren(element, [...settled.content.childNodes, ...tail.content.childNodes], settledNodes)
          settledNodes += settledCount
        })
      }}
    />
  )
}
