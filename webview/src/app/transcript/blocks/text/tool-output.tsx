import { createMemo, createSignal, Show } from "solid-js"
import { renderCode } from "./markdown.js"

/** Bound the work before syntax highlighting, even for a single long line. */
function toolOutputPreview(text: string): string {
  const head = text.slice(0, 16_384).replace(/[\uD800-\uDBFF]$/u, "")
  const preview = head.split("\n", 20).join("\n")
  return text.length === preview.length + 1 && text.endsWith("\n") ? text : preview
}

/** Reveal the retained result in place, independently of other calls in the group. */
export function ToolOutput(props: { content: string; filetype: string | undefined }) {
  const [full, setFull] = createSignal(false)
  const preview = createMemo(() => toolOutputPreview(props.content))
  const source = createMemo(() => full() ? props.content : preview())
  const language = createMemo(() => props.filetype)
  const html = createMemo(() => renderCode(source(), language()))
  return <>
    <pre class="code" innerHTML={html()} />
    <Show when={preview().length < props.content.length}>
      <div class="omitted">
        <button class="hydrate" aria-expanded={full()} onClick={() => setFull(value => !value)}>
          {full() ? "Show less" : "Show all output"}
        </button>
      </div>
    </Show>
  </>
}
