/** @jsxImportSource @opentui/solid */

import { createMemo, createSignal, Show } from "solid-js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { catchUpPlace, createCatchUpStages } from "../../../protocol/modules/catch-up/client.js"
import { catchUpDomain, type CatchUpSource, type CatchUpView } from "../../../protocol/modules/catch-up/index.js"
import type { TuiTranscriptInset, TuiTranscriptInsetHost } from "../../tui-module.js"
import { CatchUpBox } from "./box.js"

function placeOf(view: CatchUpView | undefined): ReturnType<TuiTranscriptInset["place"]> {
  return view && ((blocks, atTail) => catchUpPlace(view, blocks, atTail))
}

/** The catch-up of the session in front (PI-INTERACTION-335). What the person opened and dismissed lives here for the
 *  shell's lifetime, because the box unmounts when it scrolls away and when another tab comes to the front. */
export function createCatchUpInset(host: TuiTranscriptInsetHost): TuiTranscriptInset {
  const stages = createCatchUpStages()
  const [opened, setOpened] = createSignal(0)
  const [dismissed, setDismissed] = createSignal<ReadonlySet<string>>(new Set())
  const view = createMemo(() => {
    const current = host.read(catchUpDomain)
    return current && !dismissed().has(current.id) ? current : undefined
  })
  const place = createMemo(() => placeOf(view()))
  const stage = createMemo(() => {
    opened()
    const current = view()
    return current && stages.stage(current)
  })

  function dismiss(): boolean {
    const current = view()
    const sessionId = host.sessionId()
    if (current === undefined || sessionId === undefined) return false
    const { id } = current
    const restore = (reason: string): void => {
      setDismissed((ids) => new Set([...ids].filter((other) => other !== id)))
      host.showToast({ message: reason, variant: "error" })
    }
    setDismissed((ids) => new Set([...ids, id]))
    void host.client.dispatch({ type: "catch-up.dismiss", sessionId, id })
      .then((result) => { if (!result.ok) restore(result.error) })
      .catch((cause: unknown) => { restore(errorMessage(cause)) })
    return true
  }

  function openSource(source: CatchUpSource): void {
    if (source.kind === "message") host.openEntry(source.entryId)
    else void host.openTarget(source).catch((cause: unknown) => { host.showToast({ message: errorMessage(cause), variant: "error" }) })
  }

  return {
    place,
    View: () => (
      <Show when={view()}>
        {(current) => (
          <CatchUpBox
            view={current()}
            stage={stage() ?? "writing"}
            onMore={() => { stages.open(current().id); setOpened((count) => count + 1) }}
            onDismiss={dismiss}
            onSource={openSource}
          />
        )}
      </Show>
    ),
    dismiss,
  }
}
