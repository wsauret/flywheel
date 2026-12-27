/** What a cloud machine tells of an agent's edits, as the session's store holds it (ARCH-TOOLS-101). */

import { Log } from "../../../../infra/diagnostics/log.js"
import { parseProjectionFact } from "../../../../infra/substrate/projection/event-projection.js"
import { parseStoredSessionRuntimeFact } from "../../../../infra/substrate/runtime-facts/runtime-fact-parser.js"
import { CorruptEventRowError, type AsyncEventStateReadSurface, type StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import type { ToolCallIdentity } from "../../../session/control/background-work/background-work-types.js"
import { parseFileChangeFact, type FileChangeFact } from "../../../session/file-mutations/file-mutation-facts.js"
import type { SessionFactWriter } from "../../../session/persistence/session-fact-writer.js"
import type { WireEvent } from "../messages/values.js"
import type { EvidencePaths } from "./evidence-paths.js"

const log = Log.create({ service: "cloud-machine-records" })

type FactsEvent = Extract<WireEvent, { kind: "facts" }>

export interface MachineRecordsInput {
  readonly sessionId: string
  readonly writer: Pick<SessionFactWriter, "stageSessionContentNodes" | "recordBatch">
  readonly reader: Pick<AsyncEventStateReadSurface, "readSlice">
  readonly evidence: EvidencePaths
  /** Whether the session records a change of a file, by its path on this computer. */
  readonly records: (path: string) => boolean
}

export interface MachineRecords {
  /** Commits one step of an edit. `again`: an earlier runtime can have committed it already. A step whose commit rejected can
   *  be committed again, and is then recorded once. */
  commit(event: FactsEvent, again: boolean): Promise<void>
  /** Whether the session holds the result of a call that ended. A result that only says that the call was cut does not
   *  count. */
  holdsResult(toolUseId: string): Promise<boolean>
  /** The shell call that the session recorded under an identity, if it recorded one. */
  shellCall(toolUseId: string): Promise<ToolCallIdentity | undefined>
}

const readable = (row: StoredFact | CorruptEventRowError): StoredFact => {
  // oxlint-disable-next-line eslint/no-throw-literal -- boundary: preserve the narrowed durable-row Error and its identity
  if (row instanceof CorruptEventRowError) throw row
  return row
}

/** The facts of one step that belong to a change of a file that the session records. The parts of a change arrive in one
 *  step, so a fact that names any other change is refused with it. */
function admitted(facts: readonly FileChangeFact[], records: MachineRecordsInput["records"]): readonly FileChangeFact[] {
  const changes = new Map(facts.flatMap((fact) => fact.type === "file.changed" && fact.payload.origin.kind === "tool_call" && records(fact.payload.path) ? [[fact.payload.mutationId, fact.payload.path]] : []))
  return facts.filter(({ payload }) => changes.has(payload.mutationId)
    && (!("path" in payload) || payload.path === changes.get(payload.mutationId))
    && (!("origin" in payload) || payload.origin.kind === "tool_call")
    && (!("ownerKind" in payload) || payload.ownerKind === "tool_call"))
}

export function createMachineRecords({ sessionId, writer, reader, evidence, records }: MachineRecordsInput): MachineRecords {
  const aggregateId = `session:${sessionId}`
  let committed: Promise<ReadonlySet<string>> | undefined
  /** Set after a write that failed, because the store can hold a batch whose answer was lost. */
  let unsure = false
  const recordedOf = async (toolUseId: string, type: "tool.input.completed" | "tool.result.recorded") =>
    (await reader.readSlice({ aggregateId, types: [type], toolUseIds: [toolUseId] })).facts.map((row) => parseProjectionFact(readable(row), parseStoredSessionRuntimeFact))
  /** The edits that the session recorded before this runtime took the machine over, or before a write that failed. */
  const committedEdits = (): Promise<ReadonlySet<string>> => {
    committed ??= reader.readSlice({ aggregateId, types: ["file.changed"] }).then(({ facts }) => new Set(facts.map((row) => parseProjectionFact(readable(row), parseFileChangeFact).payload.mutationId)))
    committed.catch(() => { committed = undefined })
    return committed
  }

  const store = async (facts: readonly FileChangeFact[]): Promise<void> => {
    const stored = await writer.recordBatch(facts).catch((error: unknown) => {
      unsure = true
      committed = undefined
      throw error
    })
    if (!stored) throw new Error("The session ended before it recorded an edit of its cloud machine.")
    unsure = false
  }

  return {
    async commit({ nodes, facts }, again) {
      // The result of the call can name this content, so it is staged also when no fact of the event is recorded.
      if (nodes.length > 0) await writer.stageSessionContentNodes(evidence.nodes(nodes))
      const known = (again || unsure) && facts.length > 0 ? await committedEdits() : new Set<string>()
      const named = facts.map((fact): FileChangeFact => parseFileChangeFact(evidence.value(fact))).filter(({ payload }) => !known.has(payload.mutationId))
      const kept = admitted(named, records)
      if (kept.length > 0) await store(kept)
      if (kept.length < named.length) log.info("facts of a cloud machine that belong to no change in the agent's folders are not recorded", { sessionId, facts: named.length - kept.length })
    },
    async holdsResult(toolUseId) {
      return (await recordedOf(toolUseId, "tool.result.recorded")).some((fact) => fact.type === "tool.result.recorded" && fact.payload.outcome !== "interrupted")
    },
    async shellCall(toolUseId) {
      const [call] = (await recordedOf(toolUseId, "tool.input.completed")).flatMap((fact) => fact.type === "tool.input.completed" && fact.payload.toolName === "bash" && fact.payload.input.needs_this_computer !== true ? [fact.payload] : [])
      return call && { modelRequestId: call.modelRequestId, ...(call.parentToolUseId === undefined ? {} : { parentToolUseId: call.parentToolUseId }) }
    },
  }
}
