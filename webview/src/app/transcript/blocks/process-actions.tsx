import { createMemo, Show } from "solid-js"

import { PROCESSOR_WAIT_NOTE, toolActivity, toolProcess, waitsForProcessor, type ProcessStatus } from "../../../../../src/protocol/client/chat/transcript/transcript-model.js"
import type { FrontendToolEntry } from "../../../../../src/protocol/runtime/app-service-types.js"
import { actionKey } from "../../../client/action-key.js"

/** Stop or Detach of a running command. Controls sit beside the disclosure button, never inside it, and cover
   the command tail so that they do not add a second line. */
export function ProcessActions(props: {
  entry: FrontendToolEntry
  sessionId: string
  processStatus?: ProcessStatus | undefined
  working: (key: string) => boolean
  onTerminateBackground: (sessionId: string, toolUseId: string) => void
  onDetachBash: (toolUseId: string) => void
}) {
  const activity = createMemo(() => toolActivity(props.entry, toolProcess(props.processStatus, props.entry.id)), undefined, { equals: (a, b) => a.active === b.active && a.control === b.control })
  const waitingForProcessor = createMemo(() => waitsForProcessor(activity(), props.processStatus?.processorHeldToolCallIds.includes(props.entry.id) ?? false))
  return <Show when={activity().control !== undefined || waitingForProcessor()}>
    <div class="tool-actions">
      {/* A held command still runs, so the note sits beside its
          control and the row keeps its live marker. */}
      <Show when={waitingForProcessor()}>
        <span class="processor-wait">{PROCESSOR_WAIT_NOTE}</span>
      </Show>
      <Show when={activity().control === "stop"}>
        <button
          class="tool-action"
          title="Stop this background task. The turn keeps going."
          aria-busy={props.working(actionKey("stop-tool", props.entry.id)) || undefined}
          onClick={() => props.onTerminateBackground(props.sessionId, props.entry.id)}
        >
          Stop
        </button>
      </Show>
      {/* Detach applies to a foreground command holding the turn open. Once
          it is already in the background there is nothing left to release. */}
      <Show when={activity().control === "detach"}>
        <button
          class="tool-action"
          title="Let the turn continue while this keeps running"
          aria-busy={props.working(actionKey("detach", props.entry.id)) || undefined}
          onClick={() => props.onDetachBash(props.entry.id)}
        >
          Detach
        </button>
      </Show>
    </div>
  </Show>
}
