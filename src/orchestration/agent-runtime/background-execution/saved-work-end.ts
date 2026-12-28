/**
 * Ends work that a planned replacement saved and that does not continue (ARCH-TOOLS-090): the report that states what the
 * work did, the children and the commands that go back to its conversation, and its private file.
 */

import { readdir, rm } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { resolveSavedWorkFile, SAVED_WORK_DIR } from "../../../infra/platform/files/paths.js"
import { errnoCode } from "../../../infra/platform/files/system-error.js"
import type { ProjectStateDir } from "../../../infra/platform/files/project-state-directory.js"
import type { AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js"
import { createRuntimeEvent } from "../../../infra/substrate/runtime-facts/runtime-event-factory.js"
import { mapRuntimeEventToSessionRuntimeFacts } from "../../../infra/substrate/runtime-facts/runtime-fact-mapper.js"
import { commandHandoversOfAsync } from "../../session/command-handover.js"
import { backgroundScriptMeta } from "../../session/control/background-work/background-scripts.js"
import { commandCompletionText } from "../../session/control/background-work/background-work-notifications.js"
import type { BackgroundWorkResult } from "../../session/control/background-work/background-work-types.js"
import { liveSessionControl } from "../../session/control/live-session-control.js"
import { reconcileChildSessionCompletions, type ChildSessionReconciliationOptions } from "../../session/control/children/child-session-reconciliation.js"
import { holdNoticedEnd } from "./noticed-end.js"
import { holdQueuedBackgroundNotification } from "../../session/conversation/queued-background-notifications.js"
import { claimSavedWork, readSavedWork, SAVED_WORK_IN_FLIGHT_KIND, savedWorkOf, savedWorkRetirement, type SavedWorkRow } from "../../session/control/saved-work.js"
import { createSessionFactWriter, recordNestedToolFact } from "../../session/persistence/session-fact-writer.js"
import { createToolExecutionProjection } from "../../session/runtime-facts/tool-execution-projection.js"
import type { CommandHandoverAuthority } from "./command-handover.js"

const log = Log.create({ service: "saved-work" })

/** Why work that a crash cut after its claim does not run. */
export const CRASHED = "Flywheel ended unexpectedly while the script continued"
export const cannotContinue = (reason: string): string => `could not continue after the restart because ${reason}.`

type Stores = Pick<CommandHandoverAuthority, "reader" | "projectionReader" | "writer">
type Named = { readonly summary?: string; readonly description: string }

/** The one report of work that did not run on. `reason` completes "Script <id> ...". */
export function endedReport({ processId, account }: SavedWorkRow, reason: string, { running, children }: { readonly running: readonly string[]; readonly children: readonly string[] }): BackgroundWorkResult {
  const content = [
    `Script ${processId} ${reason} Its remaining steps did not run. ${account}`,
    ...(running.length === 0 ? [] : [`Commands still running, each of which reports when it ends: ${running.join(", ")}.`]),
    ...(children.length === 0 ? [] : [`Subagents that the script started, each of which reports by itself: ${children.map((id) => `session ${id}`).join(", ")}.`]),
    "Check the effects of these calls before you run the script again.",
  ].join("\n\n")
  return { status: "failed", content, executionOutputTail: content }
}

/** The commands of the work that go on: the `live` ones of this host, and the ones that no host adopted yet. */
export async function commandsStillRunning(reader: AsyncEventStateReadSurface, { sessionId, conversationId, commands }: SavedWorkRow, live: ReadonlyMap<string, { readonly meta: Named }> = new Map()): Promise<readonly string[]> {
  const open = commands.filter(({ end }) => end === undefined)
  if (open.length === 0) return []
  const named = new Map<string, Named>((await commandHandoversOfAsync(reader, sessionId, conversationId)).map(({ row }) => [row.processId, row]))
  for (const [processId, { meta }] of live) named.set(processId, meta)
  return open.flatMap(({ processId }) => {
    const command = named.get(processId)
    return command ? [`${processId} (${command.summary ?? command.description.slice(0, 80)})`] : []
  })
}

/** Records that nobody waits for the children of the work any more, so each one reports to the conversation, also one that
 *  ended meanwhile. Gives the children whose result the work did not take. */
export async function releaseChildren({ reader, projectionReader, writer }: Stores, { sessionId, children, toolUseId, modelRequestId }: SavedWorkRow, options: ChildSessionReconciliationOptions = {}): Promise<readonly string[]> {
  if (children.length === 0) return []
  const { tools } = await createToolExecutionProjection(projectionReader, sessionId).replay()
  const left = children.filter((child) => tools[child.toolUseId]?.resultOutcome !== "ok")
  const facts = createSessionFactWriter({ sessionId, writer })
  try {
    for (const { toolUseId: nested } of left) {
      if (tools[nested]?.resultOutcome !== undefined) continue
      for (const fact of mapRuntimeEventToSessionRuntimeFacts(createRuntimeEvent("tool.result.recorded", {
        tool_use_id: nested, content: [{ type: "text", text: "The script ended before it took the result." }], outcome: "interrupted", is_error: true, interrupted: true,
        parent_tool_use_id: toolUseId, ...(modelRequestId ? { model_request_id: modelRequestId } : {}),
      }))) await recordNestedToolFact(facts, sessionId, fact, [])
    }
  } finally {
    facts.dispose()
  }
  await reconcileChildSessionCompletions({ parentSessionId: sessionId, reader, projectionReader, writer, ...options })
  return left.map((child) => child.sessionId)
}

/** Removes the private file of saved work. It can hold any value of the work, so a file that stays is reported. */
export async function removeSavedFile(stateDir: ProjectStateDir, { sessionId, processId }: Pick<SavedWorkRow, "sessionId" | "processId">): Promise<void> {
  await rm(resolveSavedWorkFile(stateDir, sessionId, processId), { force: true }).catch((error: unknown) => {
    log.warn("the file of saved work could not be removed", { sessionId, processId, error: errorMessage(error) })
  })
}

/** Ends the saved work of a session that no host continues. Each piece gets its one report, held for its conversation, and
 *  each command end that it holds goes there too. A repeat after a crash holds the same notices again. */
export async function endSavedWorkAtRest({ reader, projectionReader, writer, stateDir }: Stores & Pick<CommandHandoverAuthority, "stateDir">, sessionId: string, reason: string): Promise<void> {
  // A host that lives after all continues or ends its own saved work. A chat stays registered also when no runner attached.
  const live = liveSessionControl(reader, sessionId)
  if (live?.backgroundTasks ?? live?.child ?? live?.member) return
  const store = { reader: projectionReader, writer }
  for (const key of await savedWorkOf(projectionReader, sessionId)) {
    // A row that is claimed already belongs to a host that crashed.
    if (!key.claimed && await claimSavedWork(store, key) === undefined) continue
    const row = await readSavedWork(projectionReader, key)
    if (row === undefined) continue
    const running = await commandsStillRunning(projectionReader, row)
    const children = await releaseChildren({ reader, projectionReader, writer }, row)
    for (const { end } of row.commands) {
      if (end?.completion) await holdQueuedBackgroundNotification(writer, sessionId, row.conversationId, end.completion.text, end.completion.key)
    }
    await removeSavedFile(stateDir, row)
    const { processId, toolUseId, parentToolUseId, modelRequestId, description, startedAtMs } = row
    const meta = backgroundScriptMeta(row)
    await holdNoticedEnd(writer, row, { key: meta.notificationKey, text: commandCompletionText(meta, endedReport(row, cannotContinue(reason), { running, children })) }, {
      record: {
        toolUseId, processId, description, startedAtMs, state: "settled", status: "failed", settledAtMs: Date.now(),
        ...(parentToolUseId ? { parentToolUseId } : {}), ...(modelRequestId ? { modelRequestId } : {}),
      },
      retires: [savedWorkRetirement(processId)],
    })
    log.info("saved work ended without continuing", { sessionId, processId, toolUseId, reason, commands: row.commands.length, running: running.length, children: children.length })
  }
}

/** Removes the private files that no saved work of the project names, such as the file of a save that a crash cut. A row of
 *  any version keeps its file. */
export async function removeUnnamedFiles(reader: Pick<AsyncEventStateReadSurface, "readInFlight">, stateDir: ProjectStateDir, signal: AbortSignal): Promise<void> {
  const root = join(stateDir, SAVED_WORK_DIR)
  // The files are listed before the rows are read, so a file that a save writes meanwhile is not in the list.
  const files = await readdir(root, { recursive: true, withFileTypes: true }).catch((error: unknown) => {
    if (errnoCode(error) === "ENOENT") return []
    throw error
  })
  let removed = 0
  for (const [directory, entries] of Map.groupBy(files.filter((entry) => entry.isFile()), ({ parentPath }) => parentPath)) {
    const sessionId = basename(directory)
    if (dirname(directory) !== root) continue
    const named = new Set((await reader.readInFlight(sessionId, SAVED_WORK_IN_FLIGHT_KIND)).map(({ key }) => basename(resolveSavedWorkFile(stateDir, sessionId, key))))
    for (const { name } of entries) {
      if (named.has(name)) continue
      signal.throwIfAborted()
      await rm(join(directory, name), { force: true })
      removed += 1
    }
  }
  if (removed > 0) log.info("removed the files that no saved work names", { files: removed })
}
