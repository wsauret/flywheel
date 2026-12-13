import { createMemo, createSignal, onCleanup } from "solid-js"
import type { AttachedRuntimeClient } from "../../../../../protocol/runtime/app-service-types.js"
import { authStatusCursor, type RuntimeAuthStatusScope, type RuntimeAuthView } from "../../../../../protocol/auth/auth-status-protocol-types.js"
import { createHeldView } from "../../../../../protocol/client/runtime/held-view.js"
import { chatScopeChoices, modelScopeRestriction } from "../../../../../protocol/client/format.js"
import type { ModelModalStore } from "../../../../modals/model/model-modal-types.js"

type CatalogClient = Pick<AttachedRuntimeClient, "query" | "dispatch" | "subscribe" | "onLane">

/** Compare both live owners while the scope selector is open. Only the selected catalog refreshes the role list. */
export function createModelCatalog(client: CatalogClient, state: ModelModalStore, workflowAgent: () => boolean) {
  const [session, setSession] = createSignal<RuntimeAuthView>()
  const [defaults, setDefaults] = createSignal<RuntimeAuthView>()
  const auth = () => state.scope === "defaults" ? defaults() : session()
  const restriction = createMemo(() => modelScopeRestriction(workflowAgent(), session()?.profile.id, defaults()?.profile.id))
  const choices = createMemo(() => chatScopeChoices(state.sessionId).filter(({ scope }) => scope.kind !== "defaults-and-session" || !restriction()))
  const [revision, setRevision] = createSignal(0)
  const advance = () => setRevision(value => value + 1)
  let current: ReturnType<typeof observeModelCatalog> | undefined
  let fallback: ReturnType<typeof observeModelCatalog> | undefined
  function dispose() {
    current?.dispose()
    fallback?.dispose()
    current = undefined
    fallback = undefined
  }
  onCleanup(dispose)
  function open(sameScope: boolean, observeWorkflow?: (publish: (view: RuntimeAuthView) => void) => ReturnType<typeof observeModelCatalog>) {
    dispose()
    if (!sameScope || state.scope !== "session") setSession(undefined)
    if (!sameScope || state.scope !== "defaults") setDefaults(undefined)
    if (observeWorkflow) {
      current = observeWorkflow(view => { setSession(view); advance() })
      return
    }
    if (state.sessionId) {
      current = observeModelCatalog(client, { kind: "session", sessionId: state.sessionId }, () => {
        if (state.scope !== "defaults") advance()
      }, setSession)
    }
    if (!state.nested) {
      fallback = observeModelCatalog(client, { kind: "defaults" }, () => {
        if (state.scope === "defaults") advance()
      }, setDefaults)
    }
  }
  function refresh() {
    if (state.workflow) return
    const scope = state.scope === "defaults" || !state.sessionId
      ? { kind: "defaults" as const } : { kind: "session" as const, sessionId: state.sessionId }
    void client.dispatch({ type: "auth.catalog.refresh", scope }).catch(() => {})
  }
  const ready = () => (state.scope === "defaults" ? fallback : current)?.ready
  return { open, refresh, dispose, ready, auth, defaults, choices, revision, restriction }
}

/** Seeds scoped auth before saved-row reads and observes later publications. No provider discovery is awaited. Dispose on close or scope change. */
export function observeModelCatalog(
  client: Pick<AttachedRuntimeClient, "query" | "subscribe" | "onLane">,
  scope: RuntimeAuthStatusScope,
  published: (auth: RuntimeAuthView) => void,
  received?: (auth: RuntimeAuthView) => void,
) {
  let revision: string | undefined
  const held = createHeldView<RuntimeAuthView>({
    client,
    cursor: authStatusCursor(scope),
    read: async () => {
      const snapshot = await client.query({ type: "authStatusSnapshot", scope })
      return { view: snapshot.auth, position: snapshot.snapshotPosition }
    },
    adopt: (payload) => (payload.kind === "auth.changed" ? payload.auth : undefined),
    changed: (auth) => {
      received?.(auth)
      const next = `${auth.profile.id}:${auth.autoEnableNewModels?.eligibilityRevision}`
      if (next === revision) return
      revision = next
      published(auth)
    },
    label: "model catalog auth",
  })
  return { ready: held.ready, dispose: held.dispose }
}
