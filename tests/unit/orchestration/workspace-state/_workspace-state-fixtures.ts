import { expect } from "bun:test"
import { Database } from "bun:sqlite"
import * as fs from "node:fs"
import * as path from "node:path"
import type { ProjectDirectories } from "../../../../src/infra/platform/files/directory-authorities.js"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store.js"
import { prepareWorkspaceState } from "../../../../src/orchestration/workspace-state/workspace-state.js"
import { ServeStartupFailure } from "../../../../src/protocol/runtime/serve-handshake.js"

/** One prepared workspace holding the facts `seed` writes, with its generation
 *  released: every case below prepares it again, and a lease left open reads as
 *  a live owner of the generation that start inspects. */
export function seededWorkspace(directories: ProjectDirectories, seed: (dbFile: string) => void): string {
  const prepared = prepareWorkspaceState(directories)
  try {
    seed(prepared.dbFile)
  } finally {
    prepared.generation.release()
  }
  return prepared.dbFile
}

/** A memory write as version 3 recorded it, without its changes. */
export function seedEarlierMemoryWrite(dbFile: string): void {
  const store = createSqliteEventStore(dbFile)
  try {
    store.append({
      aggregateId: "session:earlier",
      type: "memory.written",
      version: 3,
      timestamp: 1,
      actor: "agent",
      sessionId: "earlier",
      payload: {
        target: "project",
        action: "add",
        origin: { kind: "agent", sessionId: "earlier" },
        identity: { kind: "recorded", mutationId: "mutation-1" },
        contentHash: "hash",
      },
    })
  } finally {
    store.close()
  }
}

export function expectMemoryWriteUpgradedOnce(dbFile: string): void {
  const db = new Database(dbFile, { readonly: true })
  try {
    const payloads = (type: string) => db.query<{ version: number; payload: string }, [string]>("select version, payload from event where type = ?").all(type)
      .map(({ version, payload }) => ({ version, payload: JSON.parse(payload) }))
    expect(payloads("memory.written")).toMatchObject([{ version: 4, payload: { changes: { kind: "unrecorded" } } }])
    expect(payloads("workspace.facts.migrated").filter(({ payload }) => payload.migrationId === "memory-written-v4")).toMatchObject([{ payload: { repaired: 1 } }])
  } finally {
    db.close()
  }
}

export function flywheelDir(baseDir: string): string {
  return path.join(baseDir, ".flywheel")
}

/** Everything the project holds that is not the generation gate, sorted. */
export function stateEntries(baseDir: string): string[] {
  return fs.readdirSync(flywheelDir(baseDir)).filter((name) => !name.startsWith("project-generation.lock")).sort()
}

/** The failure of a start that refuses the workspace, or undefined when it opens. */
export function refusalOf(directories: ProjectDirectories): ServeStartupFailure | undefined {
  try {
    prepareWorkspaceState(directories).generation.release()
    return undefined
  } catch (error) {
    if (error instanceof ServeStartupFailure) return error
    throw error
  }
}
