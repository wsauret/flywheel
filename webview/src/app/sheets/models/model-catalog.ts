import { currentOf, shownOf } from "../../../../../src/protocol/runtime/reading.js"
import { createEffect, createMemo, on, onCleanup, type Accessor } from "solid-js"
import type { RuntimeAuthStatusScope } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import { describeFailure } from "../../../client/format/failure-message.js"
import { useClient } from "../../client-context.js"

/** The resident owns the scoped auth cursor. Discover once per selected target,
 *  not on the eligibility publications that discovery itself produces. */
export function createModelCatalog(scope: Accessor<RuntimeAuthStatusScope>) {
  const client = useClient()
  const auth = createMemo(() => {
    const { authStatus, defaultAuthStatus } = client.state()
    if (scope().kind === "session") return currentOf(authStatus)?.value.auth
    return defaultAuthStatus.kind === "ready" ? defaultAuthStatus.value.auth : undefined
  })
  const profile = () => auth()?.profile
  // The roles and their saved models also depend on the configuration and on the enabled modules.
  const revision = createMemo(() => `${auth()?.eligibilityRevision}/${shownOf(client.state().panelSettings)?.revision}`)
  const profileId = createMemo(() => profile()?.id)
  const sessionId = createMemo(() => {
    const current = scope()
    return current.kind === "session" ? current.sessionId : undefined
  })
  createEffect(on([profileId, sessionId], ([id]) => {
    if (id === undefined) return
    let active = true
    void client.connection.dispatch({ type: "auth.catalog.refresh", scope: scope() }).catch((cause: unknown) => {
      if (active) client.report("warning", `Flywheel could not refresh models: ${describeFailure(cause)}`)
    })
    onCleanup(() => { active = false })
  }))
  return { profile, revision }
}
