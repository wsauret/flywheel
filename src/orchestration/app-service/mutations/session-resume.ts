import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import type { FrontendMutation, MutationResult } from "../../../protocol/runtime/app-service-types.js"
import type { ModuleProtocolRoutes } from "../module-protocol-host.js"
import type { RuntimeSupervisor } from "../supervisor/runtime-supervisor-types.js"

const log = Log.create({ service: "session-resume" })

/** The owners that a person's Resume reaches, one for each kind of session. */
export interface SessionResumeDeps {
  readonly supervisor: Pick<RuntimeSupervisor, "sessionKind" | "resumeChat">
  readonly modules: Pick<ModuleProtocolRoutes, "resume">
}

/** A person's Resume of one session (`chat.resume`). The runtime, not the
 *  client, reads the kind of the session and routes the Resume: a chat to its
 *  actor, and a child conversation to the module that owns its kind
 *  (PI-INTERACTION-044). The supervisor also answers for a session that the
 *  runtime cannot find. */
export async function handleSessionResume(mutation: Extract<FrontendMutation, { type: "chat.resume" }>, deps: SessionResumeDeps): Promise<MutationResult> {
  try {
    return await resumeByKind(mutation.sessionId, deps)
  } catch (error) {
    log.error("a person's resume failed", { sessionId: mutation.sessionId, error: errorMessage(error) })
    return { ok: false, error: errorMessage(error) }
  }
}

async function resumeByKind(sessionId: string, deps: SessionResumeDeps): Promise<MutationResult> {
  const kind = await deps.supervisor.sessionKind(sessionId)
  const resumed = kind === undefined || kind === "chat"
    ? await deps.supervisor.resumeChat(sessionId)
    : await deps.modules.resume(kind, sessionId)
  if (!resumed.ok) return "reason" in resumed ? { ok: false, error: resumed.reason } : resumed
  return "nothingToResume" in resumed ? { ok: true, sessionId, nothingToResume: true } : { ok: true, sessionId }
}
