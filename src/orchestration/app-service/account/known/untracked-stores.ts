import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import type { OwnedCommandRunner } from "../../../../infra/owned-command.js"
import { createSessionFairAdmission } from "../../../../infra/process/session-fair-admission.js"
import { entryName } from "../../../../infra/projects/project-records.js"
import { withDeadline } from "../../../../infra/timing/with-deadline.js"
import type { ClosedChatsAnswer, ClosedChatsRequest } from "../../../../protocol/rpc/closed-chats-schemas.js"
import type { AccountProjectRegistry } from "../account-project-registry.js"
import type { ClosedProjectsClient } from "../../background/worker-background-client.js"
import { checkedStore } from "../../place/tracked-store.js"

/** The first list of an account asks Git about every project that has a store in its folder. */
const GIT_COMMANDS_AT_ONCE = 4
/** How long one read waits for the checks that it started. */
const CHECK_SLICE_MS = 50

/** Whether Git tracks the store of one project, once that is known. */
interface StoreCheck {
  readonly stop: AbortController
  readonly ended: Promise<void>
  answer?: { readonly tracked: boolean } | { readonly failure: string }
}

/** The reads of closed projects, without a store that a repository brought.
 *  Each read looks at the store file that the project has now, because a
 *  checkout can replace it at any time. The project's record keeps the answer
 *  of Git for a file, so only another file asks Git again. A project whose
 *  check takes long answers `reading`, and the others do not wait for it. */
export function untrackedStores(closed: ClosedProjectsClient, userDataRoot: string, registry: Pick<AccountProjectRegistry, "entry">, run: OwnedCommandRunner): ClosedProjectsClient {
  const checks = new Map<string, StoreCheck>()
  const admission = createSessionFairAdmission(GIT_COMMANDS_AT_ONCE)

  function startCheck({ id, projectRoot }: ClosedChatsRequest): StoreCheck {
    const stop = new AbortController()
    const runInTurn: OwnedCommandRunner = async (command, options) => {
      const release = await admission.acquire(projectRoot, stop.signal)
      try {
        return await run(command, { ...options, signal: stop.signal })
      } finally {
        release()
      }
    }
    const isTracked = async (): Promise<boolean> =>
      (await checkedStore(userDataRoot, { ...registry.entry(entryName(id)), root: projectRoot }, runInTurn)).checkedStore?.tracked === true
    const check: StoreCheck = {
      stop,
      ended: isTracked().then((tracked) => { check.answer = { tracked } }, (error: unknown) => { check.answer = { failure: errorMessage(error) } }),
    }
    checks.set(projectRoot, check)
    return check
  }

  return {
    async read(requests) {
      const asked = requests.map((request) => ({ request, check: checks.get(request.projectRoot) ?? startCheck(request) }))
      // Only the deadline rejects: a check that failed has ended with its failure as the answer.
      await withDeadline(Promise.all(asked.map(({ check }) => check.ended)), CHECK_SLICE_MS).catch(() => {})
      const admitted: ClosedChatsRequest[] = []
      const others: ClosedChatsAnswer[] = []
      for (const { request, check } of asked) {
        const { projectRoot } = request
        if (check.stop.signal.aborted) continue
        if (check.answer === undefined) {
          others.push({ projectRoot, chats: { kind: "reading" } })
          continue
        }
        checks.delete(projectRoot)
        if ("failure" in check.answer) others.push({ projectRoot, chats: { kind: "unreadable", reason: check.answer.failure } })
        else admitted.push(check.answer.tracked ? { ...request, storeTracked: true } : request)
      }
      return admitted.length === 0 ? others : [...await closed.read(admitted), ...others]
    },
    async release(projectRoot) {
      checks.get(projectRoot)?.stop.abort()
      checks.delete(projectRoot)
      await closed.release(projectRoot)
    },
  }
}