import { createMemo, Show } from "solid-js"

import { PROCESSOR_WAIT_NOTE, toolActivity, toolProcess, waitsForProcessor, type ProcessStatus } from "../../../../../src/protocol/client/chat/transcript/transcript-model.js"
import type { FrontendToolEntry } from "../../../../../src/protocol/runtime/app-service-types.js"
import { actionKey } from "../../../client/action-key.js"

/** Stop or Detach of a running command. Controls sit beside the disclosure button, never inside it, and cover
   the command tail so that they do not add a second line. */
export function ProcessActions(props: {
  /** The call whose process the controls act on. Absent while the row has none. */
  call: FrontendToolEntry | undefined
  /** Keeps the place of a Detach that the row does not offer now, so the text
   *  beside it keeps its width when Detach comes and goes (PI-INTERACTION-139). */
  reserved?: boolean
  sessionId: string
  processStatus?: ProcessStatus | undefined
  working: (key: string) => boolean
  onTerminateBackground: (sessionId: string, toolUseId: string) => void
  onDetachBash: (toolUseId: string) => void
}) {
  const offered = createMemo(() => {
    const call = props.call
    if (call === undefined) return undefined
    const { active, control } = toolActivity(call, toolProcess(props.processStatus, call.id))
    const waits = waitsForProcessor({ active }, props.processStatus?.processorHeldToolCallIds.includes(call.id) ?? false)
    return control !== undefined || waits ? { id: call.id, control, waits } : undefined
  }, undefined, { equals: (a, b) => a?.id === b?.id && a?.control === b?.control && a?.waits === b?.waits })
  return <Show when={offered()} fallback={<Show when={props.reserved}>
    <div class="tool-actions"><button class="tool-action reserved" disabled aria-hidden="true">Detach</button></div>
  </Show>}>{offer =>
    <div class="tool-actions">
      {/* A held command still runs, so the note sits beside its
          control and the row keeps its live marker. */}
      <Show when={offer().waits}>
        <span class="processor-wait">{PROCESSOR_WAIT_NOTE}</span>
      </Show>
      <Show when={offer().control === "stop"}>
        <button
          class="tool-action"
          title="Stop this background task. The turn keeps going."
          aria-busy={props.working(actionKey("stop-tool", offer().id)) || undefined}
          onClick={() => props.onTerminateBackground(props.sessionId, offer().id)}
        >
          Stop
        </button>
      </Show>
      {/* Detach applies to a foreground command holding the turn open. Once
          it is already in the background there is nothing left to release. */}
      <Show when={offer().control === "detach"}>
        <button
          class="tool-action"
          title="Let the turn continue while this keeps running"
          aria-busy={props.working(actionKey("detach", offer().id)) || undefined}
          onClick={() => props.onDetachBash(offer().id)}
        >
          Detach
        </button>
      </Show>
    </div>
  }</Show>
}
