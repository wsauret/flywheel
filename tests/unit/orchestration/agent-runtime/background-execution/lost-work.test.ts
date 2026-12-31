import { expect, test } from "bun:test"

import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"
import { watchNoticeRow } from "../../../../../src/infra/substrate/events/watch-notices"
import { newPersonShellId } from "../../../../../src/infra/substrate/person-shell"
import { createRuntimeEvent } from "../../../../../src/infra/substrate/runtime-facts/runtime-event-factory"
import { mapRuntimeEventToSessionRuntimeFacts } from "../../../../../src/infra/substrate/runtime-facts/runtime-fact-mapper"
import type { BackgroundCommandRecord } from "../../../../../src/infra/substrate/runtime-facts/runtime-fact-types"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store"
import { createBackgroundExecutionOwner } from "../../../../../src/orchestration/agent-runtime/background-execution/background-execution-owner"
import { COMMAND_HANDOVER_IN_FLIGHT_KIND } from "../../../../../src/orchestration/session/command-handover"
import { createBackgroundWorkRegistry } from "../../../../../src/orchestration/session/control/background-work/background-work"
import type { BackgroundWorkResult } from "../../../../../src/orchestration/session/control/background-work/background-work-types"
import { QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND } from "../../../../../src/orchestration/session/conversation/queued-background-notifications"
import { createSessionFactWriter } from "../../../../../src/orchestration/session/persistence/session-fact-writer"
import { temporaryDirectories } from "../../../../helpers/directories"

const temporary = temporaryDirectories()
const SESSION = "chat"

test("tells the agent once of each script and command that a crash ended, and of no other work, also without a command handover", async () => {
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(temporary("lost-work-"))))
  const notifications: Array<{ readonly text: string; readonly key: string | undefined }> = []
  const records: BackgroundCommandRecord[] = []
  const tasks = createBackgroundWorkRegistry({
    kind: "chat",
    enqueueNotification: (text, key) => { notifications.push({ text, key }) },
    onCommandRecorded: (record) => { records.push(record) },
  })
  const owner = createBackgroundExecutionOwner(tasks, undefined, { records: { reader: asAsyncEventReadSurface(store), sessionId: SESSION } })
  try {
    const facts = createSessionFactWriter({ sessionId: SESSION, writer: asAsyncEventWriter(store) })
    const record = (data: BackgroundCommandRecord) => facts.recordBatch(mapRuntimeEventToSessionRuntimeFacts(createRuntimeEvent("tool.background_command.recorded", data)))
    const script = { toolUseId: "toolu_lost", processId: "code-bg-lost", description: "const rows = 1", startedAtMs: 1 }
    await record({ ...script, state: "running" })
    await record({ ...script, toolUseId: "toolu_ended", processId: "code-bg-ended", state: "settled", status: "completed", settledAtMs: 2 })
    const command = { ...script, description: "make all", state: "running", owner: "host" } as const
    await record({ ...command, toolUseId: "toolu_command", processId: "bash-bg-lost" })
    await record({ ...command, toolUseId: "toolu_watch", processId: "bash-bg-watch", watch: true })
    // A command of a cloud machine, or of a build before the owner was recorded: it can still run.
    await record({ ...script, toolUseId: "toolu_cloud", processId: "bash-bg-cloud", state: "running" })
    await record({ ...command, toolUseId: newPersonShellId(), processId: "bash-bg-person" })
    await record({ ...command, toolUseId: "toolu_awaited", processId: "bash-bg-awaited", awaited: true })
    await record({ ...command, toolUseId: "toolu_moved", processId: "bash-bg-moved" })
    store.putInFlight(SESSION, COMMAND_HANDOVER_IN_FLIGHT_KIND, "bash-bg-moved", {})
    await record({ ...command, toolUseId: "toolu_held", processId: "bash-bg-held" })
    store.putInFlight(SESSION, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND, "command:bash-bg-held", {})
    // A script that this host runs already is not lost.
    const done = Promise.withResolvers<BackgroundWorkResult>()
    tasks.track({ done: done.promise, meta: { id: "code-bg-live", type: "code_script", description: "live", toolUseId: "toolu_live", leftItsCall: true }, kill: { run: () => { done.resolve({ status: "failed", content: "closed" }) } } })
    await record({ ...script, toolUseId: "toolu_live", processId: "code-bg-live", state: "running" })
    records.splice(0)

    await owner.reportLostScripts()
    await owner.reportLostScripts()
    expect(notifications.map(({ key }) => key)).toEqual(["code-script:toolu_lost", "command:bash-bg-lost", "watch:bash-bg-watch:end"])
    expect(notifications[0]?.text).toContain("<status>failed</status>\n<result>\nThe script ended without a result, because Flywheel stopped unexpectedly while it ran.")
    // No one saw the end, so its record states no time that nothing ran.
    const lost = { state: "settled", status: "failed", settledAtMs: script.startedAtMs }
    expect(records).toMatchObject([
      { toolUseId: "toolu_lost", processId: "code-bg-lost", ...lost },
      { toolUseId: "toolu_command", processId: "bash-bg-lost", ...lost },
      { toolUseId: "toolu_watch", processId: "bash-bg-watch", ...lost },
    ])
    expect(notifications[1]?.text).toContain("<status>failed</status>\n<result>\nThe command ended without a recorded exit status, because Flywheel stopped unexpectedly while it ran.")
    expect(watchNoticeRow([notifications[2]?.key ?? ""], notifications[2]?.text ?? "")?.text).toStartWith("The command ended without a recorded exit status")
  } finally {
    await owner.close()
    store.close()
  }
})
