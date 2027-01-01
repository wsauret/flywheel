import { createEffect, createSignal, onCleanup, onMount, type Accessor, type JSX } from "solid-js"

import type { ConversationInput } from "../../web-module-client.js"
import { Composer, type ComposerHandle } from "./composer.js"
import { AgentFacts } from "../work/agent-facts.js"
import { Transcript } from "../transcript/transcript.js"
import { useClient } from "../client-context.js"

/** The resident ordinary session body. The caller supplies its header and
 *  admitted input address without replacing transcript or composer ownership.
 *  Visibility keeps both mounted while a workflow surface covers them. */
export function ConversationBody(props: {
  readonly header?: JSX.Element
  /** Takes the line that says what an opened subagent is. */
  readonly factsLine?: (line: HTMLElement) => void
  readonly transcriptHidden?: boolean
  readonly composerHidden?: boolean
  readonly phoneSelection?: boolean
  readonly register: (handle: ComposerHandle) => void
  readonly input?: Accessor<ConversationInput | undefined>
}) {
  const client = useClient()
  // Only the chat a phone shows reads its history ahead; a hidden page or a
  // covered transcript stops it.
  const [pageShown, setPageShown] = createSignal(typeof document === "undefined" || document.visibilityState !== "hidden")
  onMount(() => {
    if (typeof document === "undefined") return
    const shown = () => setPageShown(document.visibilityState !== "hidden")
    shown()
    document.addEventListener("visibilitychange", shown)
    onCleanup(() => document.removeEventListener("visibilitychange", shown))
  })
  const paging = () => {
    if (!client.stack) return "manual"
    return props.phoneSelection && !props.transcriptHidden && pageShown() ? "ahead" : "paused"
  }
  createEffect(() => client.actions.readAhead(paging() === "ahead"))
  onCleanup(() => client.actions.readAhead(false))
  return (
    <>
      {props.header}
      <AgentFacts hidden={props.transcriptHidden} ref={props.factsLine} />
      <div class="transcript-slot" classList={{ "hidden-for-workflow": props.transcriptHidden }}>
        <Transcript phoneSelection={props.phoneSelection} paging={paging()} hidden={!pageShown() || props.transcriptHidden || props.composerHidden} />
      </div>
      <div class="composer-slot" classList={{ "hidden-for-workflow": props.composerHidden }}>
        <Composer register={props.register} input={props.input} />
      </div>
    </>
  )
}
