import { createSignal, type Signal } from "solid-js"
import type { RuntimeConnection } from "../../../../../src/protocol/client/runtime/connection.js"
import { RESTART_CONFIRMATION, restartNoSuccessorReason, restartReadinessUnknownReason } from "../../../../../src/protocol/client/runtime/copy/service-restart-copy.js"
import { actionKey } from "../../../client/action-key.js"
import { describeFailure } from "../../../client/format/failure-message.js"
import type { ClientContextValue } from "../../client-context.js"

/** How long a client waits, once the old service left, for a successor to
 *  answer. A manager restarts the service within seconds and a source run
 *  takes its snapshot first, so a longer silence means nothing will answer. */
const SUCCESSOR_DEADLINE_MS = 120_000
const restartKey = actionKey("service-restart")

// The modal has its own context but shares the client's action ledger.
type RestartNotice = { readonly kind: "restarting"; readonly message: string } | { readonly kind: "failed"; readonly reason: string }
const notices = new WeakMap<ClientContextValue["actions"], Signal<RestartNotice | undefined>>()

function restartNotice(client: ClientContextValue) {
  let notice = notices.get(client.actions)
  if (!notice) {
    notice = createSignal<RestartNotice>()
    notices.set(client.actions, notice)
  }
  return notice
}

/** The current client action, including the check and confirmation before dispatch. */
export function serviceRestartStatus(client: ClientContextValue) {
  return { working: client.actions.working(restartKey), notice: restartNotice(client)[0]() }
}

async function readyService(connection: Pick<RuntimeConnection, "query">) {
  const readiness = await connection.query({ type: "restartReadiness" }).catch((cause: unknown) => {
    throw new Error(restartReadinessUnknownReason(describeFailure(cause)))
  })
  if (readiness.kind === "unavailable") throw new Error(readiness.reason)
  return readiness.serviceStart
}

/** Both Restart controls join one check, confirmation and successor wait.
 * Closing a sheet cancels its question, not a confirmed restart. Only failure returns false. */
export async function requestServiceRestart(client: ClientContextValue, question = client.signal): Promise<boolean> {
  if (question.aborted || client.signal.aborted) return true
  const [, setNotice] = restartNotice(client)
  return client.actions.run(restartKey, async () => {
    setNotice(undefined)
    const service = await readyService(client.connection)
    if (question.aborted || !await client.confirm(RESTART_CONFIRMATION, question)) return
    await restartService(client.connection, SUCCESSOR_DEADLINE_MS, (current) => {
      if (service !== current) throw new Error("Flywheel already restarted. Try again if another restart is needed.")
      const message = "Restarting. This client reconnects on its own."
      setNotice({ kind: "restarting", message })
      client.report("info", message, restartKey)
    }, client.signal)
    setNotice(undefined)
    client.report("info", "Flywheel restarted.", restartKey)
  }, (cause) => {
    if (client.signal.aborted) return
    const reason = describeFailure(cause)
    setNotice({ kind: "failed", reason })
    client.report("warning", `Could not restart: ${reason}`, restartKey)
  })
}

/** Asks the account service to restart (PI-INTERACTION-048) and settles once
 *  this connection is attached to the service's successor, which a start
 *  identity that differs from the old service's proves. A reattach to the
 *  same service, such as after a phone's network drop while running work
 *  still holds the restart, keeps waiting. A refusal rejects with the
 *  runtime's reason, and the service stops nothing; so does a request that
 *  never reached it. Once the old service left, a successor that does not
 *  answer within the deadline rejects with that reason. A successor whose
 *  web client differs replaces this page before the wait ends. The caller
 *  can reject a changed service before dispatch and end the wait on exit. */
export async function restartService(
  connection: Pick<RuntimeConnection, "dispatch" | "query" | "onStateChange">,
  successorDeadlineMs = SUCCESSOR_DEADLINE_MS,
  beforeDispatch?: (service: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const before = await readyService(connection)
  signal?.throwIfAborted()
  beforeDispatch?.(before)
  const done = Promise.withResolvers<void>()
  const abort = () => done.reject(signal?.reason)
  signal?.addEventListener("abort", abort, { once: true })
  let left = false
  let generation = 0
  let deadline: ReturnType<typeof setTimeout> | undefined
  const clearDeadline = () => {
    clearTimeout(deadline)
    deadline = undefined
  }
  // The listener is in place before the request, so a drop that comes right
  // after the answer is seen.
  const stop = connection.onStateChange((state) => {
    if (state !== "connected") {
      generation++
      left = true
      deadline ??= setTimeout(() => done.reject(new Error(restartNoSuccessorReason(Math.round(successorDeadlineMs / 1000)))), successorDeadlineMs)
      return
    }
    if (!left) return
    left = false
    const attach = generation
    connection.query({ type: "restartReadiness" }).then((now) => {
      if (generation !== attach) return
      if (now.serviceStart !== before) done.resolve()
      else clearDeadline()
    }, () => {
      // The next attach asks again, and the deadline still runs.
      if (generation === attach) left = true
    })
  })
  try {
    const accepted = connection.dispatch({ type: "service.restart" }).then((result) => {
      if (!result.ok) throw new Error(result.error)
    })
    await Promise.all([accepted, done.promise])
  } finally {
    signal?.removeEventListener("abort", abort)
    stop()
    clearDeadline()
  }
}
