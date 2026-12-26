/** The records of one session's edits on this machine. The machine has no store. Each step of an edit goes to the
 *  project's computer as an event, in order, and the edit goes on: the computer commits the step before it gives the
 *  result of the call (ARCH-TOOLS-101). */

import { randomUUID } from "node:crypto"
import { NO_CONTENT } from "../../../../infra/substrate/runtime-facts/tool-content.js"
import type { StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import { parseFileChangeFact, type FileChangeFact } from "../../../session/file-mutations/file-mutation-facts.js"
import type { ToolContext } from "../../../agent-runtime/tools/types.js"
import type { WireEvent } from "../messages/values.js"

/** How many changes the reader remembers, from which a warning names the writer of a file. */
const KEPT_CHANGES = 1_000

type Writer = NonNullable<ToolContext["sessionEventWriter"]>
type Reader = NonNullable<ToolContext["projectionReader"]>

const atHome = (): Promise<never> => Promise.reject(new Error("The session's records are on the project's computer."))

export interface SessionRecords {
  /** The writer and the reader of one call. */
  ofCall(toolUseId: string | undefined): { readonly writer: Writer; readonly reader: Reader }
}

export function createSessionRecords(sessionId: string, post: (event: WireEvent) => void): SessionRecords {
  /** This session's changes on this machine. A position here orders them and means nothing elsewhere. */
  let changes: StoredFact[] = []
  let position = 0

  const store = (fact: FileChangeFact): StoredFact => {
    position += 1
    const stored: StoredFact = { aggregateId: `session:${sessionId}`, sessionId, type: fact.type, version: fact.version, actor: fact.actor, timestamp: Date.now(), payload: fact.payload, id: randomUUID(), position, seq: position }
    if (fact.type === "file.changed") changes = [...changes.slice(1 - KEPT_CHANGES), stored]
    return stored
  }

  return {
    ofCall(toolUseId) {
      const call = toolUseId === undefined ? {} : { toolUseId }
      /** The content that this call staged, which it reads again to describe its own change. */
      const staged = new Map<string, unknown>()
      let batch: FileChangeFact[] | undefined
      const send = (facts: readonly FileChangeFact[]): void => { if (facts.length > 0) post({ kind: "facts", sessionId, ...call, nodes: [], facts }) }
      const writer: Writer = {
        async stageSessionContentNodes(nodes) {
          for (const { sha256, node } of nodes) staged.set(sha256, node)
          post({ kind: "facts", sessionId, ...call, nodes, facts: [] })
        },
        async record(candidate) {
          const fact = parseFileChangeFact(candidate)
          if (batch) {
            batch.push(fact)
            return null
          }
          send([fact])
          return store(fact)
        },
        async transaction(run) {
          batch = []
          try {
            run()
            send(batch)
            for (const fact of batch) store(fact)
          } finally {
            batch = undefined
          }
        },
        // The recovery of a half-written edit needs the file, which only this machine has. So no hold crosses, and a
        // machine that is lost takes the edit along.
        swapInFlight: async () => true,
        recordBatch: atHome, recordGuarded: atHome, putInFlight: atHome, dropInFlight: atHome,
        openInterruptWindow: () => {},
        dispose: () => {},
      }
      const reader: Reader = {
        capturePosition: async () => position,
        readSlice: async ({ types, afterPosition = 0 }) => ({
          facts: changes.filter((fact) => fact.position > afterPosition && (types === undefined || types.includes(fact.type))),
          toolContent: NO_CONTENT,
        }),
        readSessionContentNode: async (_session, sha256) => staged.get(sha256) ?? null,
        latestPosition: async () => position,
        contentFor: async () => NO_CONTENT,
        readPage: atHome, readLatestPayloadByAggregateAndType: atHome, readLatestByAggregateAndTypes: atHome, readInFlight: atHome,
        sessionsWithInFlight: atHome, inFlightProfileKeys: atHome, countByAggregate: atHome, aggregateSeq: atHome,
      }
      return { writer, reader }
    },
  }
}
