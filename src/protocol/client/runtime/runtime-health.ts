import type { RuntimeExecutorState, RuntimeHealth, RuntimeServiceState, RuntimeTransportHealth } from "../../runtime/app-service-types.js"
import type { OpenOnAnotherSystem } from "../../runtime/serve-handshake.js"

/** The one runtime condition a surface renders, from the connection's own
 *  health and the `service` and `executor` states the runtime last published,
 *  ranked by what the person can act on. A connection fault wins: a runtime
 *  that does not answer says nothing current. Sessions that could not be
 *  restored come next, because that fault asks the person to act. The
 *  service's crash loop outranks a project process that Flywheel starts
 *  again, because the account service serves that process. */
export function runtimeHealth(transport: RuntimeTransportHealth, service: RuntimeServiceState, executor: RuntimeExecutorState): RuntimeHealth {
  if (transport.kind === "faulted") return transport
  if (executor.kind === "recovery_failed") return executor
  if (service.kind !== "serving") return service
  if (executor.kind !== "serving") return executor
  return transport
}

/** Whether the fault stands until something outside this client changes: a
 *  Flywheel on another system ends, or the project's folder comes back. */
export function refusalStands(health: RuntimeHealth): boolean {
  return openedElsewhere(health) !== undefined || projectLeft(health)
}

/** Whether the project that this client has open is not in its folder any
 *  more, because the folder has another place, another project has its path, or
 *  the project ended. No later attach can change that, so the client asks again
 *  only when the person does. */
export function projectLeft(health: RuntimeHealth): boolean {
  const refusal = health.kind === "faulted" ? health.refusal?.kind : undefined
  return refusal === "project-moved" || refusal === "project-replaced" || refusal === "project-ended"
}

/** The refusal of a project that a Flywheel on another system may have open
 *  (PI-INTERACTION-259), and undefined for every other health. */
export function openedElsewhere(health: RuntimeHealth): OpenOnAnotherSystem | undefined {
  return health.kind === "faulted" && health.refusal?.kind === "open-on-another-system" ? health.refusal : undefined
}
