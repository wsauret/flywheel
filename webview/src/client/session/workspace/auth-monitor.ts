import type { RuntimeConnection } from "../../../../../src/protocol/client/runtime/connection.js"
import { createHeldView, type HeldViewSource } from "../../../../../src/protocol/client/runtime/reading/held-view.js"
import type { Reading } from "../../../../../src/protocol/client/runtime/reading/reading.js"
import { providerSetup, type ProviderSetup } from "../../../../../src/protocol/client/providers/provider-setup.js"
import { summarizeProviders, type ProviderSummary } from "../../../../../src/protocol/client/providers/provider-summary.js"
import { authStatusCursor, type RuntimeAuthStatusScope, type RuntimeAuthStatusSnapshotResult, type RuntimeAuthView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"

/** The runtime's auth snapshot, held live on its scoped `auth` cursor:
 *  accounts, the profile, paid-use consent, the settlement of the last login,
 *  and the position a consent write must echo. The sheets that manage
 *  providers read the snapshot; the panel reads the provider summary cut from
 *  it. The held view reads it on each lane and replaces it on each patch. */
export interface AuthMonitor {
  readonly status: RuntimeAuthStatusSnapshotResult | undefined
  /** The snapshot with what it is worth, which says why there is none. */
  readonly reading: Reading<RuntimeAuthStatusSnapshotResult>
  readonly providers: readonly ProviderSummary[]
  /** Whether any model provider is usable, by the one shared rule. Unknown
   *  is not the same as none: a setup screen shown because the first read has
   *  not answered yet would flash at every user on every open. */
  readonly providerSetup: ProviderSetup
  /** Settles once the first read has answered or failed. */
  readonly ready: Promise<void>
  /** Reads the snapshot again now, as after a write this client made. */
  refresh(): Promise<void>
  dispose(): void
}

/** The published view with the last login notice, unless it brings its own. The runtime states a notice in one
 *  publication only, and the next one can follow before the client paints, so a view without a notice must not take the
 *  last one away. Each notice names its login, so a later login never reads an old one as its own. */
function withLastNotice(auth: RuntimeAuthView, last: RuntimeAuthView | undefined): RuntimeAuthView {
  if (last === undefined || (auth.progress ?? auth.confirmation ?? auth.inputRefusal ?? auth.settlement) !== undefined) return auth
  const { progress, confirmation, inputRefusal, settlement } = last
  return {
    ...auth,
    ...(progress === undefined ? {} : { progress }),
    ...(confirmation === undefined ? {} : { confirmation }),
    ...(inputRefusal === undefined ? {} : { inputRefusal }),
    ...(settlement === undefined ? {} : { settlement }),
  }
}

export function createAuthMonitor(deps: {
  readonly connection: Pick<RuntimeConnection, "query" | "subscribe" | "onLane">
  readonly scope: RuntimeAuthStatusScope
  /** Hears each snapshot, and each change of a reading that brings none. */
  readonly changed: (source: HeldViewSource | "unanswered") => void
}): AuthMonitor {
  let providers: readonly ProviderSummary[] = []
  const held = createHeldView<RuntimeAuthStatusSnapshotResult>({
    client: deps.connection,
    cursor: authStatusCursor(deps.scope),
    read: async () => {
      const view = await deps.connection.query({ type: "authStatusSnapshot", scope: deps.scope })
      return { view, position: view.snapshotPosition }
    },
    adopt: (payload, position, current) => (payload.kind === "auth.changed" ? { auth: withLastNotice(payload.auth, current?.auth), snapshotPosition: position } : undefined),
    changed(view, source) {
      providers = summarizeProviders(view.auth)
      deps.changed(source)
    },
    onReading: (reading) => { if (reading.kind !== "ready" || reading.newer !== undefined) deps.changed("unanswered") },
    label: "provider status",
  })

  return {
    get status() { return held.view },
    get reading() { return held.reading },
    get providers() { return providers },
    get providerSetup() { return providerSetup(held.view?.auth) },
    ready: held.ready,
    refresh: held.refresh,
    dispose: held.dispose,
  }
}
