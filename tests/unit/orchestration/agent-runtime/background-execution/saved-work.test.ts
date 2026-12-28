import { expect, test } from "bun:test"

import type { OwnedProcessExit } from "../../../../../src/infra/supervision/launch/owned-subprocess"
import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store"
import { createSavedWorkOwner } from "../../../../../src/orchestration/agent-runtime/background-execution/saved-work"
import { startManagedCommand } from "../../../../../src/orchestration/agent-runtime/tools/bash/execution/managed-command"
import { createBackgroundWorkRegistry } from "../../../../../src/orchestration/session/control/background-work/background-work"
import { temporaryDirectories } from "../../../../helpers/directories"
import { countStateRequests } from "../../../../helpers/state-requests"
import { handoverAuthority } from "../_command-handover-fixtures"
import { makeMockOwnedProcess } from "../tools/bash/_bash-fixtures"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"

const temporary = temporaryDirectories()

/** What five command ends ask beside `scripts` running scripts: how often a script is asked whether it waits for a command,
 *  and the reads of the store. */
async function askedBy(scripts: number, handsOver: boolean) {
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(temporary("saved-work-cost-"))))
  try {
    const counted = countStateRequests(asAsyncEventReadSurface(store))
    const notices: string[] = []
    const tasks = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: (text) => { notices.push(text) } })
    const authority = handoverAuthority({ reader: store, writer: asAsyncEventWriter(store), handsOver })
    createSavedWorkOwner(tasks, { authority: { ...authority, reader: counted.reader, projectionReader: counted.reader }, sessionId: "chat", conversationId: "conversation", holder: "conversation", deliver: async () => {} })
    let asked = 0
    const awaits = (): boolean => { asked += 1; return false }
    for (let index = 0; index < scripts; index += 1) {
      tasks.track({
        done: new Promise(() => {}), meta: { id: `code-bg-${index}`, type: "code_script", description: "script", toolUseId: `script-${index}`, leftItsCall: true },
        crossing: { module: "code-mode", awaits, save: async () => false },
      })
    }
    for (let index = 0; index < 5; index += 1) {
      const exit = Promise.withResolvers<OwnedProcessExit>()
      const command = startManagedCommand({
        source: { owned: makeMockOwnedProcess({ exited: exit.promise }) }, processId: `bash-bg-${index}`, description: "command", logPath: "/scratch/never-written.log", startedAtMs: 1,
        identity: { toolUseId: `script-0#${index}`, parentToolUseId: "script-0" }, registry: tasks,
        tailStopSignal: AbortSignal.abort(), executionOutputThrottleMs: 0, postExitDrainGraceMs: 0,
      })
      await command.track()
      exit.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" })
      await command.done
    }
    while (notices.length < 5) await Bun.sleep(1)
    return { asked, reads: counted.take().length }
  } finally {
    store.close()
  }
}

test("the end of a command asks only the script that started it, and only while a planned replacement stops the scripts", async () => {
  for (const scripts of [3, 30]) {
    expect(await askedBy(scripts, false)).toEqual({ asked: 0, reads: 0 })
    expect(await askedBy(scripts, true)).toEqual({ asked: 5, reads: 0 })
  }
})
