import { DebugLog } from "../../../../infra/diagnostics/debug-log.js"
import type { NotificationEpisodeInput } from "../../../../infra/substrate/events/notification-episode.js"
import type { RuntimeConfigOwner, RuntimeConfigSnapshot } from "../../../config/runtime-config-owner.js"
import { projectSettingDefinition } from "../../../config/schema/setting-definitions.js"
import type { SessionManager } from "../../../session/manager.js"

const DAY_MS = 86_400_000

/** The notice of the conversion that turned the account-wide value off. */
const PER_PROJECT_NOTICE = {
  sourceId: "session.auto-delete.per-project",
  title: "Auto-delete is now set per project",
  message: "Automatic deletion of unused chats is now a setting of each project, and it is off in every project. Turn it on in Settings in each project where you want it.",
  severity: "warning",
  action: { kind: "open-settings" },
} as const

interface SessionAutoDeletePorts {
  readonly config: Pick<RuntimeConfigOwner, "snapshot" | "subscribe" | "retireAccountAutoDelete">
  /** Canonical root of the project: the key its own setting is read under. */
  readonly projectRoot: string
  /** The project's diagnostic id, which every record of this owner names. */
  readonly projectId: string
  readonly sessions: Pick<SessionManager, "listMetadata">
  /** Uses ordinary recursive session deletion, conditional on state admission. */
  readonly deleteSession: (sessionId: string, inactiveBefore: number) => Promise<boolean>
  /** The composition's notify seam, which states conditions to the person. */
  readonly notify: (episode: NotificationEpisodeInput) => void
  readonly now?: () => number
}

/** This project's own setting; no other project's value applies here (ARCH-RUNTIME-086). */
function thresholdDays(snapshot: RuntimeConfigSnapshot, projectRoot: string): number {
  return snapshot.config.projects[projectRoot]?.auto_delete_session_days ?? projectSettingDefinition("autoDeleteSessionDays").defaultValue
}

/** Resolves with the number of chats deleted in one pass. Catalog failure
 * rejects; a deletion failure is recorded and leaves other candidates eligible.
 * Catalog rows only select candidates; admission rechecks the complete tree
 * against concurrent activation and launches. */
async function sweepUnusedSessions(ports: SessionAutoDeletePorts): Promise<number> {
  const { projectId, projectRoot } = ports
  const days = thresholdDays(ports.config.snapshot(), projectRoot)
  if (days === 0) return 0
  const now = (ports.now ?? Date.now)()
  const cutoff = now - days * DAY_MS
  const catalog = await ports.sessions.listMetadata()
  let deleted = 0
  for (const session of catalog.sessions) {
    if (thresholdDays(ports.config.snapshot(), projectRoot) !== days) break
    if (session.kind !== "chat" || session.lifecycleState !== "inactive" || !(Date.parse(session.lastUpdated) <= cutoff)) continue
    let removed: boolean
    try {
      removed = await ports.deleteSession(session.id, cutoff)
    } catch {
      DebugLog.record({ type: "session.auto_delete.failed", sessionId: session.id, notable: true, payload: { projectId, stage: "delete", thresholdDays: days } })
      continue
    }
    if (!removed) continue
    deleted++
    DebugLog.record({ type: "session.auto_delete.deleted", sessionId: session.id, payload: { projectId, inactiveDays: Math.floor((now - Date.parse(session.lastUpdated)) / DAY_MS), thresholdDays: days } })
  }
  DebugLog.record({ type: "session.auto_delete.swept", payload: { projectId, deleted, thresholdDays: days } })
  return deleted
}

/** Account-owned project lifetime. Admission follows foreground readiness;
 * disposal cancels future passes and joins any deletion already admitted. On
 * admission it also converts the retired account-wide value, and states the
 * conversion once when that value had turned deletion on. */
export function createSessionAutoDelete(ports: SessionAutoDeletePorts) {
  const { projectId, projectRoot } = ports
  let started = false
  let disposed = false
  let requested = false
  let active: Promise<void> | undefined
  let retirement: Promise<void> | undefined
  const deleteSession = (id: string, cutoff: number) => disposed ? Promise.resolve(false) : ports.deleteSession(id, cutoff)
  let timer: ReturnType<typeof setInterval> | undefined
  let deferred: ReturnType<typeof setTimeout> | undefined
  const run = (): void => {
    if (disposed || !started) return
    requested = true
    if (active) return
    active = (async () => {
      while (requested) {
        if (disposed) break
        requested = false
        try {
          await sweepUnusedSessions({
            ...ports,
            deleteSession,
          })
        } catch {
          DebugLog.record({ type: "session.auto_delete.failed", notable: true, payload: { projectId, stage: "catalog", thresholdDays: thresholdDays(ports.config.snapshot(), projectRoot) } })
        }
      }
    })().finally(() => { active = undefined; if (requested) run() })
  }
  // The section holds every project's settings, so a change elsewhere is
  // not a change of this project's value and starts no pass.
  let observedDays = thresholdDays(ports.config.snapshot(), projectRoot)
  const unsubscribe = ports.config.subscribe("projects", (snapshot) => {
    const days = thresholdDays(snapshot, projectRoot)
    if (days === observedDays) return
    observedDays = days
    run()
  })
  const retireAccountValue = async (): Promise<void> => {
    try {
      const days = await ports.config.retireAccountAutoDelete()
      if (days === undefined) return
      DebugLog.record({ type: "session.auto_delete.retired", payload: { projectId, thresholdDays: days } })
      // A committed conversion states itself even while this project closes:
      // no later open finds the value again to state it.
      if (days > 0) ports.notify({ type: "raise", occurrence: PER_PROJECT_NOTICE })
    } catch {
      DebugLog.record({ type: "session.auto_delete.failed", notable: true, payload: { projectId, stage: "retire" } })
    }
  }
  return {
    start(): void {
      if (started || disposed) return
      started = true
      retirement = retireAccountValue()
      deferred = setTimeout(run, 0)
      deferred.unref()
      timer = setInterval(run, DAY_MS)
      timer.unref()
    },
    async dispose(): Promise<void> {
      disposed = true
      clearTimeout(deferred)
      clearInterval(timer)
      await unsubscribe()
      await retirement
      await active
    },
  }
}
