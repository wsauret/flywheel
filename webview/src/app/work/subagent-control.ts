import { dispatchInterrupt, resumeMutation, resumeNotice } from "../../../../src/protocol/client/work/session-controls.js"
import { controlActionKey } from "../../client/action-key.js"
import type { ClientContextValue } from "../client-context.js"
import { CARD_ACTION_COPY, type CardAction } from "./card-action-header.js"

const TITLES = {
  interrupt: "Interrupt this subagent. Resume continues it.",
  resume: "Continue this subagent with no new message.",
} as const

/** Interrupt or Resume of the subagent `sessionId`, on its card and in the agents list. */
export function subagentControl(client: Pick<ClientContextValue, "actions" | "connection" | "report">, kind: "interrupt" | "resume", sessionId: string): CardAction {
  const busyKey = controlActionKey(kind, sessionId)
  const target = { id: sessionId, kind: "subagent" } as const
  return {
    kind, ...CARD_ACTION_COPY[kind], title: TITLES[kind], busyKey,
    run: () => {
      void client.actions.run(busyKey, async () => {
        if (kind === "interrupt") {
          const refusal = await dispatchInterrupt(client.connection, target)
          if (refusal) throw new Error(refusal.reason)
          return
        }
        const result = await client.connection.dispatch(resumeMutation(target))
        if (!result.ok) throw new Error(result.error)
        const notice = resumeNotice(result)
        if (notice) client.report("info", notice)
      })
    },
  }
}
