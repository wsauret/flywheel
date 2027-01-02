import { describe, expect, spyOn, test } from "bun:test"
import { MAX_STATE_PAGE_ROWS, asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types"
import { createBackgroundWorkRegistry } from "../../../../../src/orchestration/session/control/background-work/background-work"
import type { BackgroundWorkResult } from "../../../../../src/orchestration/session/control/background-work/background-work-types"
import { createSessionFactWriter } from "../../../../../src/orchestration/session/persistence/session-fact-writer"
import type { BackgroundWorkRow } from "../../../../../src/protocol/session/background-index-protocol-types"
import { workflowRunOwner, workflowRunReader, workflowRunWriter } from "../../../../../src/orchestration/module-contract/module-catalog.js"
import { publishTestWorkflow } from "../../session/_session-manager-fixtures"
import { validateWorkflowBootstrap } from "../../../../../src/workflows/vm/recovery/bootstrap-validation"
import { buildSubagentCompleted, buildSubagentPaused, buildSubagentResumed } from "../../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers"
import { buildSessionMetadataAppend } from "../../../../../src/orchestration/session/metadata/catalog/session-metadata-store"
import { buildSessionChildLinkedFact, buildSessionChildUnlinkedFact } from "../../../../../src/orchestration/session/metadata/session-metadata-facts"
import { countStateRequests } from "../../../../helpers/state-requests"
import { boundedProjectStateSlice, PROJECT_STATE_MAX_BYTES } from "../../../../../src/orchestration/app-service/project-state/project-state-protocol"
import { backgroundIndexFixtures, byId } from "./_background-index-fixtures"
import { loadQueueFromEvents, loadQueueSnapshotFromReader } from "../../../../../src/workflows/vm/recovery/workflow-view"
import { createConversationTreeWriter } from "../../../../../src/orchestration/session/conversation/tree/conversation-tree-writer"
import { tryOpenConversationTree } from "../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle"
import { CONTINUATION_MESSAGES, turnEndEntryId, type TurnInterruption } from "../../../../../src/orchestration/session/conversation/turn-end-record"
import { workflowMembershipReader } from "../../../../../src/orchestration/session/metadata/workflow-membership"
import { putHostedWorkflow } from "../../../../../src/orchestration/session/control/hosted-workflow-cell"
import { interruptOwedWork } from "../../../../../src/orchestration/session/control/owed-work"
import { commitWorkflowEvent, publishWorkerAttempt } from "../../workflow-host/_workflow-host-fixtures"
import { flattenWorkflowView } from "../../../../../src/workflows/vm/view/view-flatten"
import { queueFactsForState } from "../../../../../src/workflows/view/view-diff"
import { attemptOf, stage } from "../../../workflows/vm/_map-fixtures"
import { drive, items, mapBindings, mapControl, mapOutcome, phaseBindings, phaseControl } from "../../../workflows/vm/_tree-fixtures"

const { chatWithWork, closedProject, follow } = backgroundIndexFixtures()
const inStartOrder = (rows: readonly BackgroundWorkRow[]) => rows.toSorted((a, b) => a.startedAtMs - b.startedAtMs)

describe("the background index of a chat", () => {
  test("lists one row per workflow, batching launch reads and excluding agents and their commands", async () => {
    const fixture = closedProject()
    fixture.sessions.set("chat", { kind: "chat", createdAtMs: 0, label: "Chat", children: [] })
    const memberId = await fixture.workflow(true)
    if (!memberId) throw new Error("expected a published member")
    const bootstrap = validateWorkflowBootstrap(fixture.store.read({ aggregateId: "workflow:workflow" }))
    expect(bootstrap.executable ? true : bootstrap.reasons).toBe(true)
    await fixture.command(memberId, { toolUseId: "member-command", processId: "process", description: "agent server", startedAtMs: 300, state: "running" })
    fixture.live.set(memberId, [{ id: "process", toolUseId: "member-command", description: "agent server", startedAtMs: 300 }])
    await publishTestWorkflow(fixture.manager, { id: "second", description: "Review", launchedFrom: { parentSessionId: "chat", conversationId: "conversation", toolUseId: "toolu_second" } })
    const counter = countStateRequests(asAsyncEventReadSurface(fixture.store))
    const rows = await fixture.indexOn(counter.reader).rows("chat")
    expect(rows.map((row) => row.id).sort()).toEqual(["second", "workflow"])
    expect(rows.find((row) => row.id === "workflow")).toMatchObject({
      id: "workflow", kind: "workflow", status: "running", target: { kind: "workflow", workflowId: "workflow" },
      progress: { done: 0, total: 1, failed: 0, running: 1, active: ["Fixture step"] },
      stop: { sessionId: "chat", toolUseId: "toolu_workflow" },
    })
    expect(await fixture.manager.read("workflow")).toBeNull()
    expect(fixture.sessionReads).toEqual(["chat"])
    expect(counter.take().filter((request) => request.query?.toolUseIds !== undefined).map((request) => [...request.query?.toolUseIds ?? []].sort())).toEqual([["toolu_second", "toolu_workflow"]])
  })
  test("a workflow's row says how many of its done agents failed, and counts a failure outside a list apart", async () => {
    const failed = (control: ReturnType<typeof mapControl>) => control.attempts.some(({ state }) => state._tag === "failed")
    const listed = flattenWorkflowView(drive(mapControl(), mapOutcome(items("a", "b", "c"), new Set([attemptOf(stage(2, 1))])), failed), mapBindings)
    const outside = flattenWorkflowView(drive(phaseControl(true), () => ({ fail: "no result" }), failed), phaseBindings(true))
    for (const [view, progress] of [[listed, { done: 5, total: 8, failed: 1, doneFailed: 1, running: 0, active: [] }], [outside, { done: 0, total: 3, failed: 1, running: 0, active: [] }]] as const) {
      const fixture = closedProject()
      fixture.sessions.set("chat", { kind: "chat", createdAtMs: 0, label: "Chat", children: [] })
      await fixture.workflow()
      const facts = queueFactsForState(loadQueueFromEvents(fixture.store.read({ aggregateId: "workflow:workflow" })), view)
      fixture.store.appendBatch(facts.map((fact) => ({ ...fact, aggregateId: "workflow:workflow", sessionId: "workflow", timestamp: Date.now() })))
      expect((await fixture.index.rows("chat")).find((row) => row.id === "workflow")?.progress).toEqual(progress)
    }
  })
  test("lists the chat's commands and every child in start order, each child under the child that started it, landing on the card of its top-level row", async () => {
    const fixture = await chatWithWork()

    const rows = inStartOrder(await fixture.index.rows("chat"))

    expect(rows.map((row) => [row.id, row.kind, row.status, row.parentRowId, row.cardToolUseId])).toEqual([
      ["toolu_test", "command", "failed", undefined, "toolu_test"],
      ["workflow", "workflow", "running", undefined, "toolu_workflow"],
      ["reviewer", "subagent", "running", undefined, "toolu_reviewer"],
      ["explorer", "subagent", "running", "reviewer", "toolu_reviewer"],
      ["toolu_server", "command", "running", undefined, "toolu_server"],
      ["finished", "subagent", "completed", undefined, "toolu_finished"],
    ])
    expect(rows[0]).toMatchObject({ exitCode: 2, durationMs: 300 })
    expect(rows.find(row => row.id === "workflow")?.target).toEqual({ kind: "workflow", workflowId: "workflow" })
    expect(rows.find(row => row.id === "reviewer")?.target).toEqual({ kind: "session", sessionId: "reviewer" })
    expect(rows.every(row => !("sessionId" in row))).toBe(true)
    // A finished child states how long its runs took; a running one does not.
    expect(rows.find((row) => row.id === "finished")).toMatchObject({ durationMs: 10 })
    expect(rows.filter((row) => row.status === "running").map((row) => row.durationMs)).toEqual([undefined, undefined, undefined, undefined])
    expect(rows.map((row) => row.persona)).toEqual([undefined, undefined, "Worker", "Worker", undefined, "Worker"])
    // Stop ends the call that launched the row: the chat's for a top-level
    // row, the parent child's for a nested one.
    expect(rows.map((row) => row.stop)).toEqual([
      undefined,
      { sessionId: "chat", toolUseId: "toolu_workflow" },
      { sessionId: "chat", toolUseId: "toolu_reviewer" },
      { sessionId: "reviewer", toolUseId: "toolu_explorer" },
      { sessionId: "chat", toolUseId: "toolu_server" },
      undefined,
    ])
  })

  test("after restart, restores outcomes, watch labels and legacy commands, and marks ownerless commands ended", async () => {
    const fixture = await chatWithWork()
    await fixture.command("chat", { toolUseId: "toolu_watch", processId: "bash-3", description: "tail -f app.log", summary: "Watch the app log for errors", startedAtMs: 500, state: "settled", status: "completed", exitCode: 0, settledAtMs: 900, watch: true })
    // The previous shape: the store holds the record as JSON with no `watch` key.
    fixture.store.append({ aggregateId: "session:chat", sessionId: "chat", timestamp: Date.now(), type: "tool.background_command.recorded", version: 1, actor: "flywheel", payload: JSON.parse('{"toolUseId":"toolu_old","processId":"bash-4","description":"bun run build","startedAtMs":600,"state":"settled","status":"completed","exitCode":0,"settledAtMs":700}') })

    // A script that a crash ended: its record states no end that anyone saw.
    await fixture.command("chat", { toolUseId: "toolu_lost", processId: "code-bg-1", description: "const rows = 1", startedAtMs: 700, state: "settled", status: "failed", settledAtMs: 700 })

    await fixture.command("chat", { toolUseId: "toolu_script", processId: "code-bg-2", description: "running", startedAtMs: 800, state: "running" })
    const rows = await fixture.restarted().rows("chat")

    expect(rows.find((row) => row.id === "toolu_script")).toBeUndefined()
    expect(rows.find((row) => row.id === "toolu_lost")).toBeUndefined()
    expect(rows.find((row) => row.id === "toolu_watch")).toMatchObject({ kind: "command", title: "Watch the app log for errors", status: "completed", watch: true })
    expect(rows.find((row) => row.id === "toolu_old")).toMatchObject({ kind: "command", title: "bun run build", status: "completed" })
    expect(rows.filter((row) => "watch" in row).map((row) => row.id)).toEqual(["toolu_watch"])
    expect(rows.find((row) => row.id === "toolu_test")).toMatchObject({ status: "failed", exitCode: 2, durationMs: 300 })
    // The newest run states the persona and the model, which nothing live names after a restart.
    expect(rows.find((row) => row.id === "finished")).toMatchObject({ status: "completed", durationMs: 10, persona: "Worker", model: "model", effort: "low" })
    expect(rows.find((row) => row.id === "toolu_server")).toMatchObject({ status: "ended" })
    expect(rows.find((row) => row.id === "toolu_server")?.stop).toBeUndefined()
  })

  test("a subagent that was interrupted and resumed states the active time of its session, as its card does, whichever of the two records comes last", async () => {
    const fixture = await chatWithWork()
    const client = await follow(fixture)
    const reviewer = async () => (await client.rows()).find((row) => row.id === "reviewer")
    const facts = createSessionFactWriter({ sessionId: "reviewer", writer: asAsyncEventWriter(fixture.store) })
    // It works for five minutes, rests, and works for three more. The end of its run records only the last stretch.
    fixture.worked("reviewer", 316_000)
    await facts.record(buildSubagentPaused({ childRunId: "reviewer-run", pausedBy: "person" }))
    expect(await reviewer()).toMatchObject({ status: "interrupted" })
    expect(await reviewer()).not.toHaveProperty("durationMs")
    await facts.record(buildSubagentResumed({ childRunId: "reviewer-run", authorizationId: "resume", continuation: 1 }))
    await facts.record(buildSubagentCompleted({ childRunId: "reviewer-run", status: "failed", isError: true, content: "broke", durationMs: 189_000 }))
    facts.dispose()
    expect(await reviewer()).toMatchObject({ status: "failed", durationMs: 316_000 })
    fixture.worked("reviewer", 505_000)
    expect(await reviewer()).toMatchObject({ status: "failed", durationMs: 505_000 })
    // A record of a newer build hides neither the row's state nor the time that is known.
    fixture.worked("reviewer", 900_000, 2)
    expect(byId(await fixture.restarted().rows("chat")).find((row) => row.id === "reviewer")).toMatchObject({ status: "failed", durationMs: 505_000 })
  })

  test("the time of a resumed subagent leaves out the wait before the resume, and its end continues that time in either order of the two records", async () => {
    const fixture = await chatWithWork()
    const reviewer = async () => byId(await fixture.index.rows("chat")).find((row) => row.id === "reviewer")!
    // It started long ago, worked for 127 seconds, waited, and works again since five seconds.
    fixture.worked("reviewer", 127_000)
    expect(await reviewer()).toMatchObject({ status: "running", startedAtMs: 250, activeTime: { recordedMs: 127_000 } })
    const openedAt = Date.now() - 5_000
    fixture.clocks.set("reviewer", { accumulatedActiveMs: 127_000, streamingStartedAt: openedAt })
    expect((await reviewer()).activeTime).toEqual({ recordedMs: 127_000, openedAtMs: openedAt })

    await fixture.endRun("reviewer", "completed")
    const ended = await reviewer()
    expect(ended).not.toHaveProperty("activeTime")
    // The session records its time only after the run's end.
    expect(ended.durationMs).toBeGreaterThanOrEqual(132_000)
    expect(ended.durationMs).toBeLessThan(142_000)
    fixture.clocks.delete("reviewer")
    fixture.worked("reviewer", 132_400)
    expect(await reviewer()).toMatchObject({ status: "completed", durationMs: 132_400 })
  })

  test("a completed subagent states the first line of its result, and no other state or a new run states one", async () => {
    const fixture = await chatWithWork()
    const client = await follow(fixture)
    const reviewer = async () => (await client.rows()).find((row) => row.id === "reviewer")!
    const facts = createSessionFactWriter({ sessionId: "reviewer", writer: asAsyncEventWriter(fixture.store) })
    const end = async (status: "completed" | "partial" | "failed", content: string, childRunId = "reviewer-run") => {
      await facts.record(buildSubagentCompleted({ childRunId, status, isError: status === "failed", content, durationMs: 10 }))
      return await reviewer()
    }
    const again = async (childRunId: string) => {
      await fixture.subagentRun("reviewer", undefined, childRunId)
      return await reviewer()
    }
    expect(await reviewer()).not.toHaveProperty("result")
    // An interrupt and a resume come before the first end.
    await facts.record(buildSubagentPaused({ childRunId: "reviewer-run", pausedBy: "person" }))
    expect(await reviewer()).not.toHaveProperty("result")
    await facts.record(buildSubagentResumed({ childRunId: "reviewer-run", authorizationId: "resume", continuation: 1 }))
    const handoff = JSON.stringify({ summary: "## Result\n\nFixed **both** defects in `list.ts`. Changes are uncommitted.\n\n- more", files_modified: [] }, null, 2)
    const line = "Fixed both defects in list.ts. Changes are uncommitted."
    expect(await end("completed", handoff)).toMatchObject({ status: "completed", result: line })
    const resumed = await again("run-2")
    expect(resumed.status).toBe("running")
    expect(resumed).not.toHaveProperty("result")
    const failed = await end("failed", "It broke", "run-2")
    expect(failed.status).toBe("failed")
    expect(failed).not.toHaveProperty("result")
    await again("run-3")
    expect(await end("partial", handoff, "run-3")).not.toHaveProperty("result")
    for (const [index, [content, result]] of ([
      ["Plain text.\nSecond line", "Plain text."],
      ["", undefined],
      [JSON.stringify({ verdict: "pass" }, null, 2), undefined],
      // The notice of messages that the agent never read follows its handoff, and a note on its contract leads it.
      [`${handoff}\n\nMessages came back unread.`, line],
      [`This handoff did not pass its contract.\n\n${handoff}`, line],
      [JSON.stringify({ summary: "word ".repeat(9_000) }, null, 2), expect.stringMatching(/^word .{294}…$/)],
    ] as const).entries()) {
      await again(`run-next-${index}`)
      const row = await end("completed", content, `run-next-${index}`)
      expect([row.status, row.result]).toEqual(["completed", result])
    }
    facts.dispose()
  })

  test("reads a child that waits on its parent as waiting on the parent, an interrupted child with a wait as interrupted, and a partial run as partial", async () => {
    const fixture = await chatWithWork()
    fixture.sessions.set("chat", { ...fixture.sessions.get("chat")!, children: ["reviewer", "finished", "paused", "budget"] })
    fixture.sessions.set("paused", { kind: "subagent", createdAtMs: 500, label: "Paused", lifecycleState: "inactive", parent: { sessionId: "chat", toolUseId: "toolu_paused" } })
    fixture.sessions.set("budget", { kind: "subagent", createdAtMs: 600, label: "Budget", lifecycleState: "inactive", parent: { sessionId: "chat", toolUseId: "toolu_budget" } })
    await fixture.subagentRun("paused")
    await fixture.subagentRun("budget", "partial")
    await fixture.wait("reviewer", { sessionId: "chat", name: "Chat" })
    await fixture.wait("paused", { sessionId: "chat", name: "Chat" })

    const rows = await fixture.index.rows("chat")

    expect(rows.find((row) => row.id === "reviewer")?.status).toBe("waiting_on_parent")
    // A wait on another session than the parent is no wait on the parent.
    expect(rows.find((row) => row.id === "explorer")?.status).toBe("running")
    expect(rows.find((row) => row.id === "paused")?.status).toBe("interrupted")
    expect(rows.find((row) => row.id === "budget")?.status).toBe("partial")
    // A child that can resume admits Cancel, and a final one does not (PI-INTERACTION-095).
    expect(rows.find((row) => row.id === "budget")?.stop).toEqual({ sessionId: "chat", toolUseId: "toolu_budget" })
    expect(rows.find((row) => row.id === "paused")?.stop).toEqual({ sessionId: "chat", toolUseId: "toolu_paused" })
    expect(rows.find((row) => row.id === "finished")?.stop).toBeUndefined()
  })

  test.each([
    ["a shape that a newer build recorded", { type: "child_run.created", version: 99, payload: {} }],
    ["a damaged row", { type: "subagent.completed", version: 6, payload: {}, payloadJson: "{{broken" }],
  ])("reads a subagent whose run history holds %s as a child with no run, and still lists every other row", async (_, unreadable) => {
    const fixture = await chatWithWork()
    fixture.store.append({ aggregateId: "session:finished", sessionId: "finished", timestamp: Date.now(), actor: "flywheel", ...unreadable })

    const rows = inStartOrder(await fixture.index.rows("chat"))

    expect(rows.map((row) => [row.id, row.status])).toEqual([
      ["toolu_test", "failed"], ["workflow", "running"], ["reviewer", "running"], ["explorer", "running"], ["toolu_server", "running"], ["finished", "interrupted"],
    ])
  })

  test("its top-level running rows are the live background work of the status after each change, and a reply wait is in neither", async () => {
    const fixture = closedProject()
    fixture.sessions.set("chat", { kind: "chat", createdAtMs: 0, label: "Chat", children: [] })
    const writes: Promise<void>[] = []
    const registry = createBackgroundWorkRegistry({
      kind: "chat",
      enqueueNotification: () => {},
      onCommandRecorded: (record) => { writes.push(fixture.command("chat", record)) },
    })
    fixture.live.set("chat", [])
    const activeTopLevel = async (): Promise<string[]> => {
      await Promise.all(writes)
      fixture.live.set("chat", registry.activeBackgroundCommands())
      const rows = await fixture.index.rows("chat")
      return inStartOrder(rows).flatMap((row) => row.parentRowId === undefined && row.status === "running" && row.stop !== undefined ? [row.stop.toolUseId] : [])
    }
    const statusIds = () => registry.activeBackgroundCommands().map((command) => command.toolUseId)
    const server = Promise.withResolvers<BackgroundWorkResult>()
    const subagent = Promise.withResolvers<BackgroundWorkResult>()

    registry.track({ done: server.promise, meta: { id: "bash-1", type: "background_command", description: "bun run dev", toolUseId: "toolu_server" }, kill: { run: () => { server.resolve({ status: "failed", content: "stopped", exit: { code: 143 } }) } }, startedAtMs: 100 })
    expect(await activeTopLevel()).toEqual(statusIds())

    fixture.sessions.set("chat", { kind: "chat", createdAtMs: 0, label: "Chat", children: ["worker"] })
    fixture.sessions.set("worker", { kind: "subagent", createdAtMs: 200, label: "Worker", parent: { sessionId: "chat", toolUseId: "toolu_worker" } })
    await fixture.subagentRun("worker")
    registry.track({ done: subagent.promise, meta: { id: "worker", type: "subagent", description: "Worker", toolUseId: "toolu_worker", model: "model" }, kill: { run: () => {} } })
    registry.track({ done: new Promise<BackgroundWorkResult>(() => {}), meta: { id: "wait-1", type: "reply_wait", description: "Waiting on Reviewer", toolUseId: "toolu_wait" }, kill: { run: () => {} }, wait: true })
    expect(await activeTopLevel()).toEqual(statusIds())
    expect(statusIds()).toEqual(["toolu_server", "toolu_worker"])

    registry.terminate("toolu_server")
    await Bun.sleep(5)
    expect(await activeTopLevel()).toEqual(statusIds())
    expect(statusIds()).toEqual(["toolu_worker"])
    expect((await fixture.index.rows("chat")).find((row) => row.id === "toolu_server")).toMatchObject({ status: "stopped", exitCode: 143 })
  })

  test("the state requests of a build, which names each model and active time, do not grow with the finished subagents of the chat and their commands", async () => {
    const build = async (count: number) => {
      const fixture = closedProject()
      const children = Array.from({ length: count }, (_, index) => `child-${index}`)
      fixture.sessions.set("chat", { kind: "chat", createdAtMs: 0, label: "Chat", children })
      for (const [index, childId] of children.entries()) {
        fixture.sessions.set(childId, { kind: "subagent", createdAtMs: index, label: childId, lifecycleState: "inactive", parent: { sessionId: "chat", toolUseId: `toolu_${childId}` } })
        await fixture.subagentRun(childId, "completed")
        fixture.worked(childId, 60_000)
        await fixture.command(childId, { toolUseId: `toolu_command_${index}`, processId: `bash-${index}`, description: "bun test", startedAtMs: index, state: "settled", status: "completed", exitCode: 0, settledAtMs: index + 1 })
      }
      const counter = countStateRequests(asAsyncEventReadSurface(fixture.store))
      const rows = await fixture.indexOn(counter.reader).rows("chat")
      return { requests: counter.take().map(({ method }) => method).sort(), rows: rows.map(({ kind, status, model, durationMs }) => [kind, status, model, durationMs].filter(Boolean).join(" ")) }
    }
    const few = await build(2)
    const many = await build(30)

    expect(many.rows.filter((row) => row === "subagent completed model 60000")).toHaveLength(30)
    expect(many.rows.filter((row) => row === "command completed 1")).toHaveLength(30)
    expect(many.requests).toEqual(few.requests)
  })

  test("reads the kinds of more children than one state page holds in slices the state Worker serves", async () => {
    const fixture = closedProject()
    const children = Array.from({ length: MAX_STATE_PAGE_ROWS + 1 }, (_, index) => `child-${index}`)
    const [first, ...rest] = children
    await fixture.manager.createChat({ id: first, conversationId: "conversation-child", name: "Child" })
    const [created] = fixture.store.read({ aggregateId: `session:${first}`, types: ["session.created"] })
    if (!created) throw new Error("expected the creation fact of the first child")
    const { type, version, actor, payload, timestamp } = created
    fixture.store.appendBatch(rest.map((id) => ({ aggregateId: `session:${id}`, sessionId: id, type, version, actor, payload, timestamp })))
    fixture.sessions.set("chat", { kind: "chat", createdAtMs: 0, label: "Chat", children })
    const counter = countStateRequests(asAsyncEventReadSurface(fixture.store))

    expect(await fixture.indexOn(counter.reader).rows("chat")).toEqual([])

    const slices = counter.take().flatMap((request) => request.method === "readSlice" && request.query ? [request.query] : [])
    expect(slices.filter((query) => !boundedProjectStateSlice(query, MAX_STATE_PAGE_ROWS, PROJECT_STATE_MAX_BYTES))).toEqual([])
    // Every child's creation fact was read, so none is read in full.
    expect(fixture.sessionReads).toEqual(["chat"])
  })
})

describe("the background index a client follows", () => {
  test("after each kind of change, the snapshot with every patch equals a fresh build", async () => {
    const fixture = await chatWithWork()
    const client = await follow(fixture)
    const fresh = async () => byId(await fixture.index.rows("chat"))
    const metadata = (sessionId: string, fact: Parameters<typeof buildSessionMetadataAppend>[1]) => { fixture.store.append(buildSessionMetadataAppend(sessionId, fact)) }
    expect(await client.rows()).toEqual(await fresh())

    // A new command of the chat, and a finished command of a nested child.
    fixture.live.set("chat", [...fixture.live.get("chat")!, { id: "bash-3", description: "bun run lint", toolUseId: "toolu_lint", startedAtMs: 500 }])
    await fixture.command("chat", { toolUseId: "toolu_lint", processId: "bash-3", description: "bun run lint", startedAtMs: 500, state: "running" })
    client.liveChanged("chat")
    await fixture.command("reviewer", { toolUseId: "toolu_build", processId: "bash-4", description: "bun run build", startedAtMs: 510, state: "settled", status: "completed", exitCode: 0, settledAtMs: 600 })
    expect(await client.rows()).toEqual(await fresh())
    expect((await client.rows()).find((row) => row.id === "toolu_build")).toMatchObject({ parentRowId: "reviewer", cardToolUseId: "toolu_reviewer" })

    // No host holds the dev server any more, and the explorer waits on its parent.
    fixture.live.set("chat", fixture.live.get("chat")!.filter((command) => command.toolUseId !== "toolu_server"))
    client.liveChanged("chat")
    await client.wait("explorer", { sessionId: "reviewer", name: "Reviewer" })
    expect(await client.rows()).toEqual(await fresh())
    expect((await client.rows()).filter((row) => row.id === "toolu_server" || row.id === "explorer").map((row) => row.status)).toEqual(["waiting_on_parent", "ended"])

    // A script waits for the linter that crossed a restart with it, so the script alone is work. Then it cannot go on.
    const lint = { toolUseId: "toolu_lint", processId: "bash-3", description: "bun run lint", startedAtMs: 500, state: "running" as const }
    await fixture.command("chat", { ...lint, awaited: true })
    expect(await client.rows()).toEqual(await fresh())
    expect((await client.rows()).map((row) => row.id)).not.toContain("toolu_lint")
    await fixture.command("chat", lint)
    expect(await client.rows()).toEqual(await fresh())
    expect((await client.rows()).find((row) => row.id === "toolu_lint")?.status).toBe("running")

    // The explorer starts a child that finishes, and the chat unlinks a finished child.
    fixture.sessions.set("late", { kind: "subagent", createdAtMs: 700, label: "Late", parent: { sessionId: "explorer", toolUseId: "toolu_late" } })
    fixture.sessions.set("explorer", { ...fixture.sessions.get("explorer")!, children: ["late"] })
    metadata("explorer", buildSessionChildLinkedFact("late", new Date(700).toISOString()))
    await fixture.subagentRun("late", "completed")
    fixture.sessions.set("chat", { ...fixture.sessions.get("chat")!, children: ["reviewer"] })
    metadata("chat", buildSessionChildUnlinkedFact("finished", new Date(800).toISOString()))
    expect(await client.rows()).toEqual(await fresh())
    expect((await client.rows()).map((row) => row.id)).toContain("late")
    expect((await client.rows()).map((row) => row.id)).not.toContain("finished")

    // The chat starts a child that links a child of its own while the
    // index still reads the first child to admit it.
    fixture.sessions.set("admitted", { kind: "subagent", createdAtMs: 900, label: "Admitted", parent: { sessionId: "chat", toolUseId: "toolu_admitted" } })
    fixture.sessions.set("chat", { ...fixture.sessions.get("chat")!, children: ["reviewer", "admitted"] })
    const gate = Promise.withResolvers<void>()
    fixture.gates.set("admitted", gate.promise)
    metadata("chat", buildSessionChildLinkedFact("admitted", new Date(900).toISOString()))
    while (!fixture.sessionReads.includes("admitted")) await Bun.sleep(1)
    fixture.sessions.set("grand", { kind: "subagent", createdAtMs: 910, label: "Grand", parent: { sessionId: "admitted", toolUseId: "toolu_grand" } })
    fixture.sessions.set("admitted", { ...fixture.sessions.get("admitted")!, children: ["grand"] })
    metadata("admitted", buildSessionChildLinkedFact("grand", new Date(910).toISOString()))
    await Bun.sleep(5)
    gate.resolve()
    expect(await client.rows()).toEqual(await fresh())
    expect((await client.rows()).find((row) => row.id === "grand")).toMatchObject({ parentRowId: "admitted" })

    // A person stops the workflow's launching call.
    const writer = createSessionFactWriter({ sessionId: "chat", writer: asAsyncEventWriter(fixture.store) })
    await writer.record({ type: "tool.result.recorded", version: 3, actor: "flywheel", payload: { toolUseId: "toolu_workflow", outcome: "stopped", contentPreview: "stopped" } })
    writer.dispose()
    expect(await client.rows()).toEqual(await fresh())
    expect((await client.rows()).find((row) => row.id === "workflow")?.status).toBe("stopped")
  })

  test("a workflow's own change reads its row and never the history of the chat that launched it", async () => {
    const fixture = closedProject()
    fixture.sessions.set("chat", { kind: "chat", createdAtMs: 0, label: "Chat", children: [] })
    await fixture.workflow()
    const counter = countStateRequests(asAsyncEventReadSurface(fixture.store))
    const client = await follow(fixture, counter.reader)
    counter.take()

    await workflowRunWriter(asAsyncEventReadSurface(fixture.store), fixture.manager.commitWorkflow).update("workflow", (current) => ({ ...current, shortLabel: "Renamed" }))

    expect((await client.rows()).find((row) => row.id === "workflow")?.title).toBe("Renamed")
    expect(counter.take().filter((request) => request.aggregateId === "session:chat")).toEqual([])
  })

  test("a workflow reads as interrupted from an Interrupt of the whole run until its Resume, and works again while its cut holds only the agents that have not started", async () => {
    const fixture = closedProject()
    fixture.sessions.set("chat", { kind: "chat", createdAtMs: 0, label: "Chat", children: [] })
    await fixture.workflow(true)
    const client = await follow(fixture)
    // The control stays executing in every step: only the run's cut changes.
    const statusAfter = async (cut: Parameters<ReturnType<typeof workflowRunOwner>["cut"]>[1]) => {
      fixture.store.append(workflowRunOwner().cut("workflow", cut))
      const rows = await client.rows()
      expect(rows).toEqual(byId(await fixture.index.rows("chat")))
      return rows.find((row) => row.id === "workflow")?.status
    }

    for (const by of ["person", "agent", "runtime"] as const) {
      expect(await statusAfter({ by, timestamp: 1 })).toBe("interrupted")
      expect(await statusAfter(null)).toBe("running")
    }
    await statusAfter({ by: "person", timestamp: 2 })
    expect(await statusAfter({ by: "person", timestamp: 2, scope: "unstarted" })).toBe("running")
    expect(await statusAfter({ by: "person", timestamp: 3 })).toBe("interrupted")
  })

  /** A chat whose workflow runs `agents` agents of one phase at once, and a
   *  client that follows the chat's index. `ready` leaves the last agent of
   *  the phase ready with no attempt running. */
  async function runningAgents(agents: number, options: { readonly ready?: boolean } = {}) {
    const fixture = closedProject()
    const reader = asAsyncEventReadSurface(fixture.store)
    const writer = asAsyncEventWriter(fixture.store)
    const names = Array.from({ length: agents }, (_, index) => ({ attemptId: `a${index}`, conversationId: `conv-${index}` }))
    const [first, ...siblings] = names
    if (!first) throw new Error("expected an agent")
    const { manager, workflow } = await publishWorkerAttempt({ projectRoot: fixture.dir, reader, writer, workflowId: "wf", ...first, siblings, ...(options.ready ? { startsLast: false } : {}) })
    const parentId = (await workflowRunReader(reader).read("wf"))?.launchedFrom.parentSessionId
    if (parentId === undefined) throw new Error("expected the launching chat")
    const agent = async (index: number) => {
      const member = await workflowMembershipReader(reader).attempt("wf", `a${index}`)
      const tree = member && await tryOpenConversationTree({ conversationId: `conv-${index}`, sessionId: member.sessionId, store: reader, writer })
      if (!tree) throw new Error(`expected agent ${index}`)
      return tree
    }
    const append = async <T>(index: number, write: (tree: Awaited<ReturnType<typeof agent>>) => Promise<T>) => {
      const tree = await agent(index)
      try { await write(tree) } finally { tree.dispose() }
    }
    let calls = 0
    const step = (index: number) => append(index, (tree) => {
      const id = `call-${calls++}`
      return tree.appendMessages([
        { kind: "assistant", content: [{ type: "tool_use", id, name: "read", input: {} }] },
        { kind: "toolResult", toolUseId: id, content: [{ type: "text", text: "Read." }] },
      ])
    })
    for (let index = 0; index < agents - (options.ready ? 1 : 0); index += 1) await step(index)
    const counter = countStateRequests(reader)
    const client = await follow(fixture, counter.reader, parentId)
    const row = async () => {
      const rows = await client.rows()
      expect(rows).toEqual(byId(await fixture.index.rows(parentId)))
      const [shown] = rows
      if (!shown) throw new Error("expected the workflow's row")
      return { status: shown.status, running: shown.progress?.running }
    }
    return {
      fixture, reader, writer, counter, client, row, manager, workflow,
      /** Ends the agent's turn as an interrupt or an exit of the runtime does. */
      cut: (index: number, by: TurnInterruption) => append(index, (tree) => createConversationTreeWriter({ tree }).commitTurnEnd(by)),
      crash: (index: number) => append(index, (tree) => tree.appendMessage({ kind: "user", origin: "system", content: "The process exited." }, turnEndEntryId({ reason: "crash", recovery: true }, "exit"))),
      resume: (index: number) => append(index, (tree) => tree.appendMessage({ kind: "user", origin: "system", content: CONTINUATION_MESSAGES.resumed })),
      /** One request of the agent: its tool call with the result. */
      step,
    }
  }

  test("a workflow whose agents a person interrupts one by one keeps working until the last one, and works again once one resumes", async () => {
    const run = await runningAgents(2)
    expect(await run.row()).toEqual({ status: "running", running: 2 })
    await run.cut(0, "person")
    expect(await run.row()).toEqual({ status: "running", running: 1 })
    await run.cut(1, "person")
    expect(await run.row()).toEqual({ status: "interrupted", running: 0 })
    await run.resume(1)
    expect(await run.row()).toEqual({ status: "running", running: 1 })
    // Its reply ends the interrupt too, and a new interrupt starts another.
    await run.step(1)
    expect(await run.row()).toEqual({ status: "running", running: 1 })
    await run.cut(1, "agent")
    expect(await run.row()).toEqual({ status: "interrupted", running: 0 })
  })

  test("a workflow row names only the agents that no interrupt holds", async () => {
    const run = await runningAgents(2)
    const queue = await loadQueueSnapshotFromReader(run.reader, "wf")
    if (!queue) throw new Error("expected the plan")
    const named = new Map(queue.tree.nodes.filter((node) => node.kind === "agent").map(({ id }, index) => [id, `Agent ${index}`]))
    run.fixture.store.append({ aggregateId: "workflow:wf", sessionId: "wf", timestamp: 11, type: "queue.tree.changed", version: 4, actor: "flywheel", payload: { tree: { ...queue.tree, nodes: queue.tree.nodes.map((node) => ({ ...node, label: named.get(node.id) ?? node.label })) } } })
    const active = async () => { await run.row(); return (await run.client.rows())[0]?.progress?.active }
    expect(await active()).toEqual(["Agent 0", "Agent 1"])
    await run.cut(0, "person")
    expect(await active()).toEqual(["Agent 1"])
  })

  test("a workflow is not interrupted while the runtime continues it by itself: an agent that an exit cut, or one that is ready to start", async () => {
    const exit = await runningAgents(2)
    await exit.cut(0, "person")
    await exit.cut(1, "exit")
    expect(await exit.row()).toEqual({ status: "running", running: 1 })
    const crashed = await runningAgents(2)
    await crashed.cut(0, "person")
    await crashed.crash(1)
    expect(await crashed.row()).toEqual({ status: "running", running: 1 })

    const ready = await runningAgents(2, { ready: true })
    await ready.cut(0, "person")
    expect(await ready.row()).toEqual({ status: "running", running: 0 })
    // A hold on the agents that have not started leaves nothing to start.
    ready.fixture.store.append(workflowRunOwner().cut("wf", { by: "person", timestamp: 1, scope: "unstarted" }))
    expect(await ready.row()).toEqual({ status: "interrupted", running: 0 })
  })

  test("a workflow that the runtime's stop paused reads as running while the runtime owes its continuation, and as interrupted once an interrupt ends that", async () => {
    const run = await runningAgents(2)
    await run.cut(0, "exit")
    await run.cut(1, "exit")
    await putHostedWorkflow(run.writer, "wf")
    await commitWorkflowEvent({ manager: run.manager, projectionReader: run.reader }, "wf", run.workflow, { type: "ABORT", reason: "exit" })
    expect((await run.row()).status).toBe("running")
    expect(await interruptOwedWork({ reader: run.reader, writer: run.writer, manager: { updateLifecycleState: async () => {} }, id: "wf", by: "person" })).toBe(true)
    expect((await run.row()).status).toBe("interrupted")
  })

  test("the reads of one agent's change grow with neither the number of agents nor their history", async () => {
    const perChange = async (agents: number, turns: number) => {
      const run = await runningAgents(agents)
      for (let index = 0; index < agents; index += 1) for (let turn = 0; turn < turns; turn += 1) await run.step(index)
      await run.client.settled()
      const reads = async (change: () => Promise<void>) => {
        run.counter.take()
        await change()
        await run.client.settled()
        return run.counter.take().map(({ method, facts }) => `${method} ${facts}`).sort()
      }
      const step = await reads(() => run.step(0))
      const interrupt = await reads(() => run.cut(0, "person"))
      const resume = await reads(() => run.resume(0))
      const commit = await reads(async () => { run.fixture.store.append(workflowRunOwner().cut("wf", null)) })
      for (let index = 1; index < agents; index += 1) await run.cut(index, "person")
      await run.client.settled()
      // The first look for a next agent folds the plan's control, which its owner then holds.
      await run.cut(0, "person")
      await run.client.settled()
      await run.resume(0)
      const last = await reads(() => run.cut(0, "person"))
      return { step, interrupt, resume, commit, last }
    }
    const few = await perChange(2, 1)
    for (const reads of Object.values(few)) expect(reads.length).toBeGreaterThan(0)
    expect(await perChange(12, 6)).toEqual(few)
  })
  test.each([2, 12])("the reads of one change do not grow with %i children, their commands and the workflows", async (members) => {
    const reads = async (count: number) => {
      const fixture = closedProject()
      const children = Array.from({ length: count }, (_, index) => `child-${index}`)
      fixture.sessions.set("chat", { kind: "chat", createdAtMs: 0, label: "Chat", children })
      await fixture.manager.createChat({ id: "chat", conversationId: "conversation", name: "Chat" })
      for (const [index, childId] of children.entries()) {
        fixture.sessions.set(childId, { kind: "subagent", createdAtMs: index, label: childId, parent: { sessionId: "chat", toolUseId: `toolu_${childId}` } })
        await fixture.subagentRun(childId)
        await fixture.command("chat", { toolUseId: `toolu_command_${index}`, processId: `bash-${index}`, description: "bun test", startedAtMs: index, state: "settled", status: "completed", exitCode: 0, settledAtMs: index + 1 })
        await publishTestWorkflow(fixture.manager, { id: `workflow-${index}`, description: "Review", launchedFrom: { parentSessionId: "chat", conversationId: "conversation", toolUseId: `toolu_workflow_${index}` } })
      }
      const counter = countStateRequests(asAsyncEventReadSurface(fixture.store))
      const client = await follow(fixture, counter.reader)
      counter.take()
      // Each row an update reads again is compared with the row held.
      const comparisons = spyOn(Bun, "deepEquals")
      try {
        await fixture.command("chat", { toolUseId: "toolu_next", processId: "bash-next", description: "bun run dev", startedAtMs: 100, state: "running" })
        await client.settled()
        const command = { reads: counter.take().length, rows: comparisons.mock.calls.length }
        comparisons.mockClear()
        await client.wait("child-0", { sessionId: "chat", name: "Chat" })
        await client.settled()
        const child = { reads: counter.take().length, rows: comparisons.mock.calls.length }
        comparisons.mockClear()
        fixture.store.append(workflowRunOwner().cut("workflow-0", { by: "person", timestamp: 1 }))
        await client.settled()
        return { command, child, workflow: { reads: counter.take().length, rows: comparisons.mock.calls.length } }
      } finally {
        comparisons.mockRestore()
      }
    }
    const few = await reads(1)
    const many = await reads(members)
    expect(few.command.reads).toBeGreaterThan(0)
    expect(few.child.reads).toBeGreaterThan(0)
    expect(few.workflow.reads).toBeGreaterThan(0)
    expect(many).toEqual(few)
  })
})
