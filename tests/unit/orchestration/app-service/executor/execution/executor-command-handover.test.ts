import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { resolveSavedWorkFile } from "../../../../../../src/infra/platform/files/paths.js"
import { readOutcomeRecord, writeOutcomeRecord } from "../../../../../../src/infra/supervision/launch/command-handover.js"
import { EventStoreWriterService } from "../../../../../../src/infra/substrate/store/event-store-effect.js"
import { asAsyncEventReadSurface } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { createCommandKeeper } from "../../../../../../src/orchestration/app-service/runtime/command-keeper.js"
import { adoptHandedOverCommands, composeExecutorCommandHandover, continueSavedScripts, endSavedScriptsOf, sweepSavedFiles } from "../../../../../../src/orchestration/app-service/executor/execution/executor-command-handover.js"
import { COMMAND_HANDOVER_IN_FLIGHT_KIND, type CommandHandoverRow } from "../../../../../../src/orchestration/session/command-handover.js"
import { SAVED_WORK_IN_FLIGHT_KIND, writeSavedWork, type SavedWorkRow } from "../../../../../../src/orchestration/session/control/saved-work.js"
import { QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND } from "../../../../../../src/orchestration/session/conversation/queued-background-notifications.js"
import { createSupervisorTestContext, disposeSupervisorTestContext, type SupervisorTestContext } from "../../../../../fixtures/runtime-supervisor-fixtures.js"
import { fakeContainer, handedOverRow, handoverAuthority, savedScriptRow } from "../../../agent-runtime/_command-handover-fixtures.js"
import { projectStateDir } from "../../../../../../src/infra/platform/files/project-state-directory.js"

describe("the adoption sweep of a later executor generation", () => {
  let ctx: SupervisorTestContext

  beforeEach(() => {
    ctx = createSupervisorTestContext()
  })

  afterEach(async () => {
    await disposeSupervisorTestContext(ctx)
  })

  const writer = () => ctx.runtime.runSync(EventStoreWriterService)

  async function storeRow(row: CommandHandoverRow): Promise<void> {
    await writer().putInFlight(row.sessionId, COMMAND_HANDOVER_IN_FLIGHT_KIND, row.processId, row)
  }

  /** A workflow session's step command, which no chat owns. */
  function stepRow(overrides: Partial<CommandHandoverRow>): CommandHandoverRow {
    return handedOverRow(ctx.baseDir, { sessionId: "workflow-1", conversationId: "agent-step-1" }, overrides)
  }

  /** Sweeps with a launcher that finds each row's supervisor as `running`
   *  says: still serving its channel, which answers the adoption, or ended
   *  with the record it kept. Answers the keeper the sweep gave the rest to. */
  async function sweep(attached: string[], running: (row: { readonly pid: number }) => boolean = () => false) {
    const supervisor: Parameters<typeof adoptHandedOverCommands>[0]["supervisor"] = {
      activateSession: async () => true,
      ensureChatRunner: async (sessionId) => ({ adoptHandedOver: async () => { attached.push(sessionId) } }),
    }
    const keeper = createCommandKeeper({ reader: asAsyncEventReadSurface(ctx.store), writer: writer(), manager: ctx.manager })
    const handover = composeExecutorCommandHandover({
      reader: asAsyncEventReadSurface(ctx.store), projectionReader: asAsyncEventReadSurface(ctx.store), writer: writer(), userDataRoot: ctx.baseDir, stateDir: projectStateDir(ctx.baseDir), keeper,
      launcher: {
        adoptOwned: async (command) => (running(command) ? { kind: "adopted", owned: fakeContainer([]).owned } : { kind: "ended", record: readOutcomeRecord(command.recordPath) }),
        spawnOwned: async () => { throw new Error("nothing is launched") },
      },
    })
    await adoptHandedOverCommands({ ...handover, manager: ctx.manager, supervisor, signal: new AbortController().signal })
    return keeper
  }

  const rows = (sessionId: string) => ctx.store.readInFlight(sessionId, COMMAND_HANDOVER_IN_FLIGHT_KIND).map((row) => row.key)
  const held = (sessionId: string) => ctx.store.readInFlight(sessionId, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)
    .map((row) => ({ key: row.key, conversationId: row.payload.conversationId, text: String(row.payload.text) }))

  test("attaches the host of a chat that owns a row, which adopts it", async () => {
    const conversationId = `conversation-${crypto.randomUUID()}`
    const chat = await ctx.manager.createChat({ conversationId })
    await storeRow(handedOverRow(ctx.baseDir, { sessionId: chat, conversationId }, {}))
    const attached: string[] = []

    await sweep(attached)

    expect(attached).toEqual([chat])
    // The chat's host adopts the row; the sweep settles nothing of it.
    expect(rows(chat)).toEqual(["bash-bg-previous"])
    expect(held(chat)).toEqual([])
  })

  test("settles a row whose supervisor has ended with one keyed completion, retires it, and removes its record", async () => {
    const row = stepRow({})
    await Bun.write(row.logPath, "compiled 12 modules\nfixture-command-finished\n")
    writeOutcomeRecord(row.recordPath, { version: 1, handedOverAtMs: Date.now() - 2_000, outcome: { code: 0, signal: null, deadlineExpired: false, endedAtMs: Date.now() - 1_000 } })
    await storeRow(row)

    await sweep([])

    expect(held("workflow-1")).toEqual([{ key: "command:bash-bg-previous", conversationId: "agent-step-1", text: expect.stringContaining("exited with code 0") }])
    expect(held("workflow-1")[0]?.text).toContain("fixture-command-finished")
    expect(rows("workflow-1")).toEqual([])
    expect(existsSync(row.recordPath)).toBe(false)
  })

  test("gives the keeper a row whose supervisor still serves its channel, which holds the running command, and whose row stands until a host takes it", async () => {
    await storeRow(stepRow({}))
    const attached: string[] = []

    const keeper = await sweep(attached, () => true)

    expect(attached).toEqual([])
    expect(keeper.sessions()).toEqual(["workflow-1"])
    expect(rows("workflow-1")).toEqual(["bash-bg-previous"])
    expect(held("workflow-1")).toEqual([])
    await keeper.close()
  })

  describe("the scripts that an earlier build saved", () => {
    const authority = () => handoverAuthority({ reader: ctx.store, writer: writer(), projectRoot: ctx.baseDir })
    const scripts = (sessionId: string) => ctx.store.readInFlight(sessionId, SAVED_WORK_IN_FLIGHT_KIND).map(({ key }) => key)
    const file = (sessionId: string, processId: string) => resolveSavedWorkFile(projectStateDir(ctx.baseDir), sessionId, processId)
    async function save(sessionId: string, conversationId: string, processId: string, overrides: Partial<SavedWorkRow> = {}): Promise<void> {
      await writeSavedWork(writer(), savedScriptRow({ sessionId, conversationId }, { processId, toolUseId: `toolu_${processId}`, ...overrides }))
      writeFile(sessionId, processId)
    }
    function writeFile(sessionId: string, processId: string): void {
      mkdirSync(dirname(file(sessionId, processId)), { recursive: true })
      writeFileSync(file(sessionId, processId), "state")
    }

    test("give each chat that owns one a loop, once, and no attempt holds the sweep", async () => {
      const chats = await Promise.all(["one", "two"].map(async (id) => await ctx.manager.createChat({ id, conversationId: `${id}-conversation` })))
      for (const chat of chats) await save(chat, `${chat}-conversation`, `script-${chat}`)
      await save("one", "one-conversation", "script-one-more")
      await save("workflow-1", "agent-step-1", "script-step")
      const attempts: string[] = []
      const attempted = Promise.withResolvers<void>()
      await continueSavedScripts({
        authority: authority(), manager: ctx.manager, signal: new AbortController().signal,
        supervisor: {
          activateSession: async () => true,
          // The request of a cold chat can wait for ever.
          ensureChatRunner: async (id) => ({ continueSavedWork: () => {
            attempts.push(id)
            if (attempts.length === 2) attempted.resolve()
            return new Promise(() => {})
          } }),
        },
      })
      await attempted.promise
      expect(attempts.toSorted()).toEqual(["one", "two"])
      expect([scripts("one"), scripts("workflow-1")]).toEqual([["script-one", "script-one-more"], ["script-step"]])
    })

    test("end with one report when their chat cannot start, and give it each command end that they hold", async () => {
      const chat = await ctx.manager.createChat({ id: "cold", conversationId: "cold-conversation" })
      const end = { content: "{}", script: "json" as const, completion: { key: "command:bash-bg-1", text: "Background command exited with code 0" } }
      await save(chat, "cold-conversation", "script-cold", { claimed: true, commands: [{ processId: "bash-bg-1", end }], account: "It called read." })
      const continuing = () => continueSavedScripts({
        authority: authority(), manager: ctx.manager, signal: new AbortController().signal,
        supervisor: { activateSession: async () => true, ensureChatRunner: async () => { throw new Error("the chat has no model") } },
      })
      await continuing()
      while (scripts(chat).length > 0) await Bun.sleep(1)
      const report = held(chat)
      expect(report.map(({ key }) => key).toSorted()).toEqual(["code-script:toolu_script-cold", "command:bash-bg-1"])
      expect(report.find(({ key }) => key === "code-script:toolu_script-cold")?.text).toContain("Script script-cold could not continue after the restart because its session could not start. Its remaining steps did not run. It called read.")
      expect(existsSync(file(chat, "script-cold"))).toBe(false)
      await continuing()
      expect(held(chat)).toHaveLength(2)
    })

    test("end when the subagent that runs them does not start again, and only then", async () => {
      await save("child", "child-conversation", "script-child")
      await save("other", "other-conversation", "script-other")
      await endSavedScriptsOf(authority(), { kind: "chat", sessionId: "child", conversationId: "child-conversation" })
      expect(scripts("child")).toEqual(["script-child"])
      await endSavedScriptsOf(authority(), { kind: "subagent", sessionId: "child", conversationId: "child-conversation" })
      expect([scripts("child"), scripts("other")]).toEqual([[], ["script-other"]])
      expect(held("child")).toEqual([{ key: "code-script:toolu_script-child", conversationId: "child-conversation", text: expect.stringContaining("because its agent did not start again.") }])
      expect([existsSync(file("child", "script-child")), existsSync(file("other", "script-other"))]).toEqual([false, true])
    })

    test("lose each file that no row names, also a cut write, and keep the file of a row that this release cannot read", async () => {
      await save("chat", "conversation", "named")
      await ctx.store.putInFlight("chat", SAVED_WORK_IN_FLIGHT_KIND, "newer", { version: 2 })
      for (const processId of ["newer", "orphan"]) writeFile("chat", processId)
      writeFile("gone", "orphan")
      writeFileSync(`${file("chat", "cut")}.tmp-1`, "half")
      await sweepSavedFiles(authority(), new AbortController().signal)
      const left = [...new Bun.Glob("**/*").scanSync({ cwd: dirname(dirname(file("chat", "named"))) })].map((path) => path.replaceAll("\\", "/"))
      expect(left.toSorted()).toEqual(["chat/named.snapshot", "chat/newer.snapshot"])
    })
  })

  test("settles a handed-over command with no outcome record and holds its completion for the next host", async () => {
    await storeRow(stepRow({ recordPath: join(ctx.baseDir, "absent.outcome.json") }))

    await sweep([])

    expect(rows("workflow-1")).toEqual([])
    expect(held("workflow-1")).toEqual([{ key: "command:bash-bg-previous", conversationId: "agent-step-1", text: expect.stringContaining("ended with the previous runtime") }])
  })
})
