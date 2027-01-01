import { createEffect, createMemo, createSignal, onCleanup, Show, type Accessor } from "solid-js"

import { createTranscriptStore } from "../../../../../src/protocol/client/chat/transcript/transcript-store.js"
import { hold, IDLE, READING, shownOf, type Held, type Reading } from "../../../../../src/protocol/runtime/reading.js"
import { commandRowWords } from "../../../../../src/protocol/client/work/background-index.js"
import type { BackgroundWorkRow } from "../../../../../src/protocol/session/background-index-protocol-types.js"
import { actionKey } from "../../../client/action-key.js"
import { useClient } from "../../client-context.js"
import { GrowingText } from "../../controls/growing-text.js"
import { WorkMark } from "../../work/work-mark.js"
import { ReadingView } from "../sheet.js"
import type { BackgroundRowActions } from "./agent-row.js"

const TAIL_LINES = 12

function tailOf(text: string): string {
  if (!text) return "No output yet"
  return text.replace(/\r?\n$/, "").split(/\r?\n/).slice(-TAIL_LINES).join("\n")
}

/** The live output of a command while `wanted`, and the last text of it after that or once the command `ended`. The page streams the output of the
 *  selected chat alone, so the output of a command that `runner`, a subagent, runs comes from a transcript that the open
 *  row follows. */
function createCommandOutput(row: Accessor<BackgroundWorkRow>, runner: Accessor<string | undefined>, wanted: Accessor<boolean>, ended: Accessor<boolean>) {
  const client = useClient()
  const subagent = createMemo(() => wanted() ? runner() : undefined)
  const [streamed, setStreamed] = createSignal<Reading<string | undefined>>(READING)
  let reread = () => {}
  createEffect(() => {
    const sessionId = subagent()
    if (sessionId === undefined) return
    setStreamed(READING)
    // The row draws no block. The few that it holds let the changes of the newest ones apply without another read.
    const transcript = createTranscriptStore({ connection: client.connection, sessionId, pageBlocks: 32, maxResidentBlocks: 32, pageBytes: 256 * 1024 })
    onCleanup(transcript.dispose)
    reread = () => { setStreamed(READING); void transcript.refresh() }
    onCleanup(transcript.onChange(() => {
      const { status, unavailable, view } = transcript
      setStreamed(status === "ready" ? { kind: "ready", value: view.streamingToolText[row().id]?.content }
        : status === "recovery-failed" || status === "unavailable" ? { kind: "failed", cause: status === "unavailable" ? unavailable?.message : unavailable?.diagnostic }
          : READING)
    }))
  })
  const output = createMemo<Held<string>>((last) => {
    // No read answers after the end, so what the row last held is its output.
    if (ended()) return hold(last, row().id, { kind: "ready", value: shownOf(last) ?? "" })
    if (!wanted()) return last
    const { id } = row()
    const read: Reading<string | undefined> = subagent() === undefined ? { kind: "ready", value: client.state().streamingToolText[id]?.content } : streamed()
    // The runtime takes the text away just before the row ends.
    return hold(last, id, read.kind === "ready" ? { ...read, value: read.value ?? shownOf(last) ?? "" } : read)
  }, IDLE)
  return { output, reread: () => reread() }
}

/** One command of the list. A press finds its card, and a running one shows its output and stops. One that ends keeps its open output
 *  until the person hides it (PI-INTERACTION-096). */
export function CommandRow(props: { readonly row: BackgroundWorkRow; readonly waiting: boolean; readonly on: BackgroundRowActions }) {
  const client = useClient()
  const [expanded, setExpanded] = createSignal(false)
  const words = createMemo(() => commandRowWords(props.row))
  const running = () => props.row.status === "running"
  // The text of a row that stands in stays as it was.
  const { output, reread } = createCommandOutput(() => props.row, () => words().subagent, () => running() && expanded() && !props.waiting, () => !running())
  let rowButton: HTMLButtonElement | undefined
  /** An action that leaves the row, such as the Stop of a command that ends, hands its focus to the row. */
  const handsFocus = (action: HTMLButtonElement) => {
    onCleanup(() => { if (action.ownerDocument.activeElement === action) rowButton?.focus({ preventScroll: true }) })
  }
  return <div class="command-row">
    <div class="agent-row-head">
      <button ref={(button) => { rowButton = button }} type="button" class="agent-row-open" aria-disabled={props.waiting || undefined} onClick={() => props.on.show(props.row)}>
        <WorkMark mark={words().mark} />
        <span class="agent-row-text">
          <span class="agent-row-title">{props.row.title}</span>
          <span class="agent-row-detail">{words().detail}</span>
        </span>
      </button>
      <Show when={running() || expanded()}>
        <button ref={handsFocus} type="button" class="command-row-action" aria-expanded={expanded()} aria-label={`${expanded() ? "Hide" : "Show"} output for ${props.row.title}`}
          onClick={() => setExpanded(shown => !shown)}>{expanded() ? "Hide" : "Output"}</button>
      </Show>
      <Show when={props.row.stop}>
        <button ref={handsFocus} type="button" class="command-row-action" aria-label={`Stop ${props.row.title}`} aria-disabled={props.waiting || undefined}
          aria-busy={client.actions.working(actionKey("stop-tool", props.row.stop?.toolUseId)) || undefined} onClick={() => props.on.stop(props.row)}>Stop</button>
      </Show>
    </div>
    <Show when={expanded()}>
      <ReadingView of={output()} what="the output" remark="command-row-output" onRetry={reread}>{text => <GrowingText class="command-row-output" text={tailOf(text())} />}</ReadingView>
    </Show>
  </div>
}
