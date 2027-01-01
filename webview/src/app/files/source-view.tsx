import { createMemo, For, onMount, Show } from "solid-js"

/** The lines that one part of a file holds. The browser lays out only the
 *  parts near the view, so a long file opens as fast as a short one. */
const PART_LINES = 400

/** The text of a file, or undefined when its bytes are not text. */
export function textOf(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    return undefined
  }
}

/** The lines of a text file with their numbers. `line` opens in the middle of
 *  the view and stays marked. A line past the end is the last one. */
export function SourceView(props: { readonly text: string; readonly line: number | undefined }) {
  const lines = createMemo(() => props.text.replace(/\r?\n$/, "").split(/\r?\n/))
  const line = () => props.line === undefined ? undefined : Math.min(Math.max(props.line, 1), lines().length)
  const starts = createMemo(() => Array.from({ length: Math.ceil(lines().length / PART_LINES) }, (_, part) => part * PART_LINES))
  let marked: HTMLDivElement | undefined
  onMount(() => { marked?.scrollIntoView({ block: "center", inline: "start", behavior: "instant" }) })
  return <div class="source-view" role="region" tabindex="0" aria-label={line() === undefined ? "File text" : `File text, line ${line()} marked`}
    style={{ "--source-digits": String(lines().length).length }}>
    <For each={starts()}>{(start) => {
      const part = () => lines().slice(start, start + PART_LINES)
      const markedRow = () => {
        const shown = line()
        return shown !== undefined && shown > start && shown <= start + PART_LINES ? { row: shown - start - 1 } : undefined
      }
      return <div class="source-part" style={{ "--source-lines": part().length }}>
        <Show when={markedRow()}>{(at) => <div ref={(element) => { marked = element }} class="source-marked-line" style={{ "--source-row": at().row }} />}</Show>
        <pre class="source-numbers" aria-hidden="true">{part().map((_, index) => start + index + 1).join("\n")}</pre>
        <pre class="source-text">{part().join("\n")}</pre>
      </div>
    }}</For>
  </div>
}
