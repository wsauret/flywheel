import { createMemo, createSignal, onCleanup } from "solid-js"
import { createAccountFeedReader } from "../../../../../src/protocol/client/session/account-feed-reader.js"
import type { AccountHostCapability, AccountTarget } from "../../../host.js"
import { createAccountPins } from "./account-pins.js"

export type AccountSessions = ReturnType<typeof createAccountSessions>

/** The phone lends its machine reader across project changes. Other hosts
 *  keep one reader for the mount. Loss of admission clears the rows. */
export function createAccountSessions(host: AccountHostCapability, target?: AccountTarget) {
  const reader = host.reader ?? createAccountFeedReader({ connect: host.connect })
  const [projects, setProjects] = createSignal(reader.projects())
  const [opening, setOpening] = createSignal<string>()
  const [search, setSearch] = createSignal(target?.kind === "search" ? target.query : undefined)
  const unsubscribe = reader.subscribe(() => setProjects(reader.projects()))
  if (!host.reader) onCleanup(reader.close)
  onCleanup(unsubscribe)
  if (host.onRevoked) onCleanup(host.onRevoked(() => {
    unsubscribe()
    if (!host.reader) reader.close()
    setProjects([])
  }))
  const needsYou = createMemo(() => projects().reduce((count, project) => count + project.needing.count, 0))
  return {
    host, projects, needsYou, ...createAccountPins(host.machineId),
    opening, setOpening, search, setSearch,
  }
}
