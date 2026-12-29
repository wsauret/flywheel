import { createMemo, type Accessor } from "solid-js"
import type { AttachedRuntimeClient } from "../../../protocol/runtime/app-service-types.js"
import { authStatusCursor, type RuntimeAuthStatusScope, type RuntimeAuthView } from "../../../protocol/auth/auth-status-protocol-types.js"
import { cursorKey } from "../../../protocol/runtime/runtime-ui-protocol-types.js"
import type { Held } from "../../../protocol/client/runtime/reading/reading.js"
import type { HeldViewOptions } from "../../../protocol/client/runtime/reading/held-view.js"
import { createLiveReading } from "./domains/create-reading.js"

type AuthClient = Pick<AttachedRuntimeClient, "query" | "subscribe" | "onLane">

export interface AuthStatusCache {
  /** The auth of the chat in front, or of the defaults with none. While the next chat's is read, the last one stays for
   *  display: draw it with `shownOf`, and take every decision and write from `currentOf`. */
  readonly view: Accessor<Held<RuntimeAuthView>>
  /** Reads the auth of the chat in front again now. */
  refresh(): Promise<void>
}

/** Client intake for the one auth view selected by the foreground session. */
export function createAuthStatusCache(deps: { appService: AuthClient; foregroundId: Accessor<string | undefined> }): AuthStatusCache {
  const sessionId = createMemo(deps.foregroundId)
  const { held, refresh } = createLiveReading(() => {
    const id = sessionId()
    return authSource(deps.appService, id === undefined ? { kind: "defaults" } : { kind: "session", sessionId: id })
  })
  return { view: held, refresh }
}

interface AuthSource {
  readonly key: string
  readonly options: Omit<HeldViewOptions<RuntimeAuthView>, "changed" | "onReading"> | undefined
}

/** The auth cursor of `scope` as a live reading follows it. `follow` is false for a closed surface, which keeps its view. */
export function authSource(client: AuthClient, scope: RuntimeAuthStatusScope, follow = true): AuthSource {
  const cursor = authStatusCursor(scope)
  return { key: cursorKey(cursor), options: follow ? {
    client, cursor, label: "auth status",
    read: async () => {
      const { auth, snapshotPosition } = await client.query({ type: "authStatusSnapshot", scope })
      return { view: auth, position: snapshotPosition }
    },
    adopt: (payload) => payload.kind === "auth.changed" ? payload.auth : undefined,
  } : undefined }
}
