import { createRenderEffect, on, untrack } from "solid-js"
import { writeText } from "./markdown-dom.js"

/** Plain output in one text node that grows in place, so a selection in it holds. */
export function GrowingText(props: { readonly class: string; readonly text: string }) {
  return <pre class={props.class} ref={element => {
    createRenderEffect(on(() => props.text, text => {
      const [node] = element.childNodes
      if (node === undefined) element.append(text)
      // SAFETY: this component gives the element only its one text node.
      // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: the DOM types a child without its node type
      else writeText(node as CharacterData, text)
    }, { defer: true }))
  }}>{untrack(() => props.text)}</pre>
}
