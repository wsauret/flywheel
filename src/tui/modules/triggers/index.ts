import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { triggersDomain } from "../../../protocol/modules/triggers.js"
import type { TuiAgentsHost, TuiModule } from "../../tui-module.js"

async function inspect(host: TuiAgentsHost, id: string): Promise<void> {
  const openedFrom = host.modal.stack.at(-1)
  try {
    const { openWatch } = await import("./watch.js")
    if (openedFrom === host.modal.stack.at(-1)) openWatch(host, id)
  } catch (error) {
    host.showToast({ message: errorMessage(error), variant: "error" })
  }
}

export const triggersTui = {
  id: "triggers",
  agentRows(host) {
    const watches = host.read(triggersDomain)?.filter(row => row.ownerId === host.sessionId || row.targetId === host.sessionId)
    if (!watches?.length) return []
    return [
      { kind: "heading", id: "heading:triggers", label: "Watching", count: watches.length },
      ...watches.map(row => ({
        kind: "action" as const, id: `trigger:${row.id}`, label: row.title,
        detail: `${row.status} · ${host.sessionTitle(row.ownerId)} · ${row.rule}`,
        hint: "inspect watch", press: () => { void inspect(host, row.id) },
      })),
    ]
  },
} as const satisfies TuiModule
