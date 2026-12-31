import { ManagedRuntime } from "effect"

import { Log } from "../../../../infra/diagnostics/log.js"
import { EventReaderService, EventStoreLive, EventStoreWriterLaneService, EventStoreWriterService } from "../../../../infra/substrate/store/event-store-effect.js"
import type { ProjectDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import { CorruptEventRowError, type AsyncEventStateReadSurface, type AsyncEventWriter, type EventStoreAppend } from "../../../../infra/substrate/store/event-store-types.js"
import { unseenEnd } from "../../../../infra/substrate/runtime-facts/runtime-fact-types.js"
import { COMMAND_HANDOVER_IN_FLIGHT_KIND } from "../../../session/command-handover.js"
import { SAVED_WORK_IN_FLIGHT_KIND } from "../../../session/control/saved-work.js"
import { readCapacityWaits } from "../../../session/control/capacity-wait-cell.js"
import { interruptOwedWork, listOwedWork } from "../../../session/control/owed-work.js"
import { salvageToolResultDisplayFact } from "../../../session/conversation/transcript/tool-result-display-meta.js"
import { readSessionMetadata } from "../../../session/metadata/catalog/session-metadata-store.js"
import { prepareSessionFactAppend } from "../../../session/persistence/session-fact-writer.js"
import { relocateFactFolders } from "../../../workspace-state/fact-folders.js"
import { prepareWorkspaceState } from "../../../workspace-state/workspace-state.js"
import { projectStateComposition } from "./project-state-recovery.js"

const log = Log.create({ service: "cloned-project-state" })

/** Makes the state of a project that another computer copied here ready for
 *  its first open. `directories.projectRoot` is the private folder that holds
 *  the copy, and nothing has served it. Everything that the other computer was
 *  running or would continue ends as a person's interrupt ends it, so nothing
 *  here continues until a person asks. Every recorded folder where work runs
 *  moves through `moved`. The other computer's running commands are
 *  not here, so what hands them over goes, and their records state an end that
 *  no one here saw. File changes and usage that were
 *  not settled stay for the first open, which knows the final folder.
 *  Answers how much work it interrupted. A second call finds nothing to do. */
export async function settleClonedProjectState(directories: ProjectDirectories, moved: (folder: string) => string | undefined): Promise<number> {
  const prepared = prepareWorkspaceState(directories, undefined, { isCopy: true })
  try {
    const { interrupted, unread } = await interruptCopiedWork(directories, prepared.dbFile)
    // The folders move last. The machine's folders are no valid ones on
    // Windows, so a session that names one cannot be read there.
    const relocated = relocateFactFolders(prepared.dbFile, moved)
    log.info("a copied project's state is ready", { relocated, interrupted, unread })
    return interrupted
  } finally {
    prepared.generation.release()
  }
}

/** Ends all work in the copied store as a person's interrupt. Answers how much
 *  it interrupted, and how many entries it could not read. */
async function interruptCopiedWork(directories: ProjectDirectories, dbFile: string): Promise<{ readonly interrupted: number; readonly unread: number }> {
  const composition = projectStateComposition({ directories, dbFile, executionCwd: directories.projectRoot, keepsOperations: true })
  const runtime = ManagedRuntime.make(EventStoreLive(dbFile, composition.readSurface))
  try {
    const reader = await runtime.runPromise(EventReaderService)
    const writer = await runtime.runPromise(EventStoreWriterService)
    const lane = await runtime.runPromise(EventStoreWriterLaneService)
    const { gate, manager, open } = composition.compose(reader, writer)
    await dropHandovers(reader, writer)
    await endCommandRecords(reader, writer)
    // The repair names each cut as the runtime's own, as if the next start
    // continued it. The interrupt then records over that cut.
    gate.owe((await open(true)).owed)
    lane.admitWritesThrough(gate.admission)
    await gate.settle(gate.owed())
    const waiting = (await readCapacityWaits(reader)).map(({ sessionId }) => sessionId)
    // A run whose agents all wait is owed nothing itself, so only its agents name it.
    const waitingRuns = (await Promise.all(waiting.map((id) => readSessionMetadata(reader, id)))).flatMap((session) => session?.kind === "workflow-agent" ? [session.workflowMembership.workflowId] : [])
    const owed = (await listOwedWork(reader, gate.settle)).owed.map((work) => work.kind === "workflow" ? work.workflowId : work.sessionId)
    let interrupted = 0
    // A run ends before its agents, because an agent's own interrupt leaves its run uncut.
    for (const id of new Set([...waitingRuns, ...waiting, ...owed])) {
      if (await interruptOwedWork({ reader, writer, manager, settle: gate.settle, id, by: "person" })) interrupted += 1
    }
    const left = await listOwedWork(reader, gate.settle)
    if (left.owed.length > 0 || (await readCapacityWaits(reader)).length > 0) throw new Error("Some work of the copied sessions would continue on its own.")
    return { interrupted, unread: left.unread.length }
  } finally {
    await runtime.dispose()
  }
}

/** Drops what a planned replacement handed to the next build of the original project: its running commands and its saved
 *  scripts, whose files stay there. */
async function dropHandovers(reader: AsyncEventStateReadSurface, writer: AsyncEventWriter): Promise<void> {
  for (const kind of [COMMAND_HANDOVER_IN_FLIGHT_KIND, SAVED_WORK_IN_FLIGHT_KIND]) {
    for (const sessionId of await reader.sessionsWithInFlight(kind)) {
      for (const { key } of await reader.readInFlight(sessionId, kind)) await writer.dropInFlight(sessionId, kind, key)
    }
  }
}

/** Ends the record of each command and script that ran in the original project when it was copied. A record that still
 *  runs with no owner is one that a crash left, so the agent here would hear of a crash that did not happen. A record
 *  that cannot be read tells no agent anything. */
async function endCommandRecords(reader: AsyncEventStateReadSurface, writer: AsyncEventWriter): Promise<void> {
  const running = new Map<string, EventStoreAppend>()
  const upper = await reader.capturePosition()
  for (let after: number | null = 0; after !== null;) {
    const page: Awaited<ReturnType<typeof reader.readPage>> = await reader.readPage({ types: ["tool.background_command.recorded"] }, upper, after, true, "deferred")
    for (const event of page.facts) {
      const fact = event instanceof CorruptEventRowError ? undefined : salvageToolResultDisplayFact(event)
      if (event instanceof CorruptEventRowError || fact?.type !== "tool.background_command.recorded") continue
      const key = `${event.sessionId}\0${fact.payload.toolUseId}`
      if (fact.payload.state === "running") running.set(key, prepareSessionFactAppend(event.sessionId, { ...fact, payload: unseenEnd(fact.payload) }))
      else running.delete(key)
    }
    after = page.continuationPosition
  }
  if (running.size > 0) await writer.appendBatch([...running.values()])
}
