import { createEffect, createMemo, createSignal, on, Show } from "solid-js"
import { useFindTarget } from "../../reading/find-target.js"
import { renderCode } from "./markdown.js"

/** Bound the work before syntax highlighting, even for a single long line. */
function toolTextPreview(text: string): string {
  const head = text.slice(0, 16_384).replace(/[\uD800-\uDBFF]$/u, "")
  const preview = head.split("\n", 20).join("\n")
  return text.length === preview.length + 1 && text.endsWith("\n") ? text : preview
}

/** Each side of a call owns its reveal. Only recorded results are search targets. */
export function ToolText(props: {
  kind: "Input" | "Output"
  labeled: boolean
  message?: boolean
  content: string
  filetype: string | undefined
  blockId?: string
}) {
  const [full, setFull] = createSignal(false)
  const selection = useFindTarget()
  if (selection) createEffect(on(selection[0], hit => {
    if (hit && hit.blockId === props.blockId) setFull(true)
  }))
  const preview = createMemo(() => props.message ? props.content : toolTextPreview(props.content))
  const source = createMemo(() => full() ? props.content : preview())
  const language = createMemo(() => props.filetype)
  const html = createMemo(() => renderCode(source(), language()))
  return <>
    <Show when={props.labeled}><div class="tool-detail">{props.kind}</div></Show>
    <pre class={props.message ? "code message-text" : "code"} innerHTML={html()} />
    <Show when={preview().length < props.content.length}>
      <div class="omitted">
        <button class="hydrate" aria-expanded={full()} onClick={() => setFull(value => !value)}>
          {full() ? "Show less" : `Show all ${props.kind.toLowerCase()}`}
        </button>
      </div>
    </Show>
  </>
}
