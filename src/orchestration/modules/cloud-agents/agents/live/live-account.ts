/** What the runtimes of the projects found reaches the account service here: a refused identity, and an outdated image. */

import type { CloudMachinesAccountService } from "../../control/account-service.js"
import type { LiveProject } from "./live-store.js"
import type { LiveView } from "./live-view.js"

export interface LiveAccount {
  /** The account service, which also states an identity that a runtime found refused (PI-CLOUD-017). It owns the view. */
  readonly account: CloudMachinesAccountService
  /** Asks once for each finding of a runtime that the image does not fit its project (PI-CLOUD-003). */
  followOutdated(refresh: (projectRoot: string, reasons: NonNullable<LiveProject["outdated"]>["reasons"]) => void): void
}

export function createLiveAccount(account: CloudMachinesAccountService, view: LiveView): LiveAccount {
  const refusalOf = (projectRoot: string): string | undefined => {
    const project = account.project(projectRoot)
    return account.identityRefusal(projectRoot) ?? (project && view.refusal(project))
  }
  const refusals = (): string => JSON.stringify([...account.projects().keys()].map(refusalOf))
  return {
    account: {
      ...account,
      identityRefusal: refusalOf,
      subscribe(listener) {
        let known = refusals()
        const stops = [account.subscribe(listener), view.subscribe(() => {
          const found = refusals()
          if (found === known) return
          known = found
          listener()
        })]
        return () => { for (const stop of stops) stop() }
      },
      async dispose() {
        view[Symbol.dispose]()
        await account.dispose()
      },
    },
    followOutdated(refresh) {
      const asked = new Map<string, number>()
      const follow = (): void => {
        for (const [projectRoot, { reasons, at }] of view.outdated()) {
          if (at <= Math.max(asked.get(projectRoot) ?? 0, account.image(projectRoot)?.active?.builtAt ?? 0)) continue
          asked.set(projectRoot, at)
          refresh(projectRoot, reasons)
        }
      }
      view.subscribe(follow)
      follow()
    },
  }
}
