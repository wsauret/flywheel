import { createMemo, createSignal, untrack } from "solid-js"
import { actionKey } from "../../client/action-key.js"
import { pageDomainReader } from "../../client/domains/module-domain-views.js"
import { summaryOf } from "../../client/session/view-state.js"
import { catchUpPlace, createCatchUpStages } from "../../../../src/protocol/modules/catch-up/client.js"
import { catchUpDomain, type CatchUpView } from "../../../../src/protocol/modules/catch-up/index.js"
import { webModuleEnabled, type WebModule } from "../../web-module.js"
import type { TranscriptInsert, WebModuleClient, WebModuleClientHost } from "../../web-module-client.js"
import { CatchUpBox } from "./box.js"

function createClient(host: WebModuleClientHost): WebModuleClient {
  const read = pageDomainReader(host.state)
  const stages = createCatchUpStages()
  const [detailsAsked, askDetails] = createSignal<void>(undefined, { equals: false })
  const [dismissed, setDismissed] = createSignal<ReadonlySet<string>>(new Set())
  const view = createMemo(() => {
    const state = host.state()
    if (!webModuleEnabled("catch-up", state.settings?.moduleIds) || summaryOf(state, state.sessionId)?.kind !== "chat") return undefined
    const held = read(catchUpDomain)
    return held === undefined || dismissed().has(held.id) ? undefined : held
  })

  const dismiss = (sessionId: string, id: string): void => {
    setDismissed((current) => new Set(current).add(id))
    void host.actions.run(actionKey("catch-up.dismiss", sessionId, id), async () => {
      const result = await host.connection.dispatch({ type: "catch-up.dismiss", sessionId, id })
      if (!result.ok) throw new Error(result.error)
    }).then((done) => {
      if (!done) setDismissed((current) => new Set([...current].filter((held) => held !== id)))
    })
  }

  // One insert for each catch-up, so its box keeps its nodes from the writing to the text.
  const id = createMemo(() => view()?.id)
  const insert = createMemo<TranscriptInsert | undefined>(() => {
    if (id() === undefined) return undefined
    const first = untrack(view)
    const { sessionId } = untrack(host.state)
    if (first === undefined || sessionId === undefined) return undefined
    const shown = createMemo<CatchUpView>((last) => {
      const now = view()
      return now?.id === first.id ? now : last
    }, first)
    const stage = createMemo(() => { detailsAsked(); return stages.stage(shown()) })
    return {
      id: first.id, sessionId,
      place: (blocks, atTail) => catchUpPlace(shown(), blocks, atTail),
      render: () => <CatchUpBox sessionId={sessionId} view={shown()} stage={stage()}
        onDetails={() => { stages.open(first.id); askDetails() }} onDismiss={() => dismiss(sessionId, first.id)} />,
    }
  })

  return {
    transcriptInsert: insert,
    provide: (children) => children(), header: () => undefined, surface: () => undefined, input: () => undefined,
    coversConversation: () => false, openUri: () => false, move: () => false, back: () => false,
  }
}

export const catchUpWeb = { id: "catch-up", createClient } as const satisfies WebModule
