import { batch, createMemo, createSignal, onCleanup } from "solid-js"
import { createAccountFeedReader, type FeedProjectChats } from "../../../../../src/protocol/client/session/account-feed-reader.js"
import { hold, IDLE, type Held, type Reading } from "../../../../../src/protocol/runtime/reading.js"
import type { AccountHostCapability, AccountTarget } from "../../../host.js"
import { createAccountPins } from "./account-pins.js"
import { createProjectOpening } from "./project-opening.js"

export type AccountSessions = ReturnType<typeof createAccountSessions>

/** The phone lends its machine reader across project changes. Other hosts
 *  keep one reader for the mount. Loss of admission clears the rows. */
export function createAccountSessions(host: AccountHostCapability, target?: AccountTarget) {
  const reader = host.reader ?? createAccountFeedReader({ connect: host.connect })
  const [projects, setProjects] = createSignal(reader.projects())
  const [ready, setReady] = createSignal(reader.ready())
  const [answered, setAnswered] = createSignal<Reading<readonly FeedProjectChats[]> | undefined>(reader.reading())
  const [search, setSearch] = createSignal(target?.kind === "search" ? target.query : undefined)
  const unsubscribe = reader.subscribe(() => batch(() => {
    setProjects(reader.projects())
    setReady(reader.ready())
    setAnswered(reader.reading())
  }))
  if (!host.reader) onCleanup(reader.close)
  onCleanup(unsubscribe)
  if (host.onRevoked) onCleanup(host.onRevoked(() => {
    unsubscribe()
    if (!host.reader) reader.close()
    batch(() => { setReady(false); setProjects([]); setAnswered(undefined) })
  }))
  const needsYou = createMemo(() => projects().reduce((count, project) => count + project.needing.count, 0))
  /** The read of the whole list. Idle once the machine refused this page, because nothing reads any more. */
  const reading = createMemo<Held<readonly FeedProjectChats[]>>(held => {
    const answer = answered()
    return answer === undefined ? IDLE : hold(held, host.machineId, answer)
  }, IDLE)
  return {
    host, projects, ready, reading, retry: reader.retry, needsYou, ...createAccountPins(host.machineId), ...createProjectOpening(),
    search, setSearch,
  }
}
