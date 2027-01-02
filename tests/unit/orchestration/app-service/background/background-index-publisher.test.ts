import { createBackgroundLinks } from "../../../../../src/orchestration/app-service/projections/catalog/background-links.js"
import { readConversationLinks } from "../../../../../src/orchestration/app-service/projections/catalog/pull-requests.js"
import { chatEntriesFacts } from "../../../../../src/orchestration/session/conversation/conversation-facts.js"
import type { MessageEntry } from "../../../../../src/orchestration/session/conversation/conversation-entry-types.js"
import { extractTreeFactStorage } from "../../../../../src/orchestration/session/conversation/tree/conversation-tree-content-extraction.js"
import { commandCompletionText } from "../../../../../src/orchestration/session/control/background-work/background-work-notifications.js"
import { HashMap } from "effect"
import { describe, expect, spyOn, test } from "bun:test"
import { asAsyncEventReadSurface, asAsyncEventWriter, type AsyncEventStateReadSurface, type LocalSqliteEventStore, type StoredFact } from "../../../../../src/infra/substrate/store/event-store-types"
import type { ActiveBackgroundCommandDescriptor } from "../../../../../src/orchestration/session/control/background-work/background-work"
import type { SessionStore } from "../../../../../src/orchestration/session-store/types"
import { markCommandKept, writeCommandHandover } from "../../../../../src/orchestration/session/command-handover"
import { buildSessionMetadataAppend } from "../../../../../src/orchestration/session/metadata/catalog/session-metadata-store"
import { buildSessionChildLinkedFact, buildSessionChildUnlinkedFact } from "../../../../../src/orchestration/session/metadata/session-metadata-facts"
import type { RuntimeUiPatchInput } from "../../../../../src/protocol/runtime/runtime-ui-protocol-types"
import { countStateRequests, factsRead } from "../../../../helpers/state-requests"
import { adoptTestWorkflow, publishTestSubagent } from "../../session/_session-manager-fixtures"
import { backgroundIndexFixtures, byId } from "./_background-index-fixtures"
import { chatEntry } from "../app-service-doubles"

const { closedProject, chatWithWork, follow, ownedIndex } = backgroundIndexFixtures()

/** A command the chat starts after the fixture's work. */
const LINT = { toolUseId: "toolu_lint", processId: "bash-3", description: "bun run lint", startedAtMs: 500, state: "running" } as const

const payloads = (patches: readonly RuntimeUiPatchInput[], sessionId: string) =>
  patches.flatMap((patch) => "sessionId" in patch.cursor && patch.cursor.sessionId === sessionId ? [patch.payload] : [])

/** A batch the owner hears of that the store never wrote. */
function batch(...facts: Array<Pick<StoredFact, "type" | "sessionId" | "aggregateId" | "payload">>): StoredFact[] {
  return facts.map((fact, index) => ({ version: 1, ...fact, id: `delivered-${index}`, position: index, seq: index, timestamp: 0, actor: "flywheel" }))
}

type Message = MessageEntry["message"]

/** Stores one batch of messages as the conversation writer does, so a long tool result becomes a content reference. */
function appendMessages(store: LocalSqliteEventStore, sessionId: string, conversationId: string, ...messages: Message[]): StoredFact {
  const [inline] = chatEntriesFacts(conversationId, messages.map((message) => ({ kind: "message", id: crypto.randomUUID(), parentId: null, timestamp: new Date().toISOString(), message })))
  const { fact, contentRows } = extractTreeFactStorage(inline)
  return store.append({ ...fact, contentRows, aggregateId: `conversation:${conversationId}`, sessionId, timestamp: Date.now() })
}

const call = (id: string, command = "gh pr create --fill", name: "bash" | "code" = "bash"): Message =>
  ({ kind: "assistant", content: [{ type: "tool_use", id, name, input: name === "bash" ? { command } : { input: command } }] })
const result = (toolUseId: string, output: string, isError = false): Message =>
  ({ kind: "toolResult", toolUseId, isError, content: [{ type: "text", text: output }] })

describe("the background index owner", () => {
  test("a chat follows accepted publications and its own creations across assignments and restart, and no mention", async () => {
    const fixture = closedProject()
    fixture.sessions.set("chat", { kind: "chat", label: "Chat", branch: "feature", children: ["worker"], createdAtMs: 0 })
    fixture.sessions.set("worker", { kind: "subagent", label: "Publish", parent: { sessionId: "chat", toolUseId: "worker" }, createdAtMs: 1 })
    fixture.sessions.set("other", { kind: "chat", label: "Other", branch: "feature", createdAtMs: 0 })
    const append = (sessionId: string, message: Message) => appendMessages(fixture.store, sessionId, `conversation-${sessionId}`, message)
    const url = "https://github.com/acme/app/pull/"
    append("other", { kind: "user", content: url + "99" })
    append("chat", { kind: "user", origin: "system", content: url + "88" })
    append("chat", { kind: "user", content: `Review\n${url}1\n${url}2` })
    append("chat", { kind: "assistant", content: `Run gh pr create.\n${url}3` })
    async function publish(id: string, status: "completed" | "partial" | "failed" = "completed") {
      await fixture.subagentRun("worker", undefined, id)
      append("worker", { kind: "assistant", content: [{ type: "tool_use", id, name: "handoff", input: {
        summary: "Done", files_modified: ["a"], publications: [{ repository: ".", remote: "origin", branch: "feature", commit: "a".repeat(40), pull_request: url + id }],
      } }] })
      append("worker", result(id, url + "77", status === "failed"))
      await fixture.endRun("worker", status, id)
    }
    await publish("1")
    await publish("6", "failed")
    const counter = countStateRequests(asAsyncEventReadSurface(fixture.store))
    const client = ownedIndex(fixture, { reader: counter.reader })
    async function links(owned = client) {
      await owned.owner.snapshot("chat")
      await owned.settled()
      return (await owned.owner.snapshot("chat")).pullRequests
    }
    const row = (number: number) => ({ label: `acme/app#${number}`, url: url + number })
    expect(await links()).toEqual([row(1)])
    await client.owner.snapshot("other")
    await client.settled("other")
    expect((await client.owner.snapshot("other")).pullRequests).toEqual([])
    for (let i = 0; i < 16; i++) append("worker", { kind: "assistant", content: "No link" })
    await publish("7", "partial")
    expect(await links()).toEqual([row(7), row(1)])
    counter.take()
    for (const [message, expected] of [
      [{ kind: "assistant", content: [{ type: "text", text: `See ${url}8.` }] }, [row(7), row(1)]],
      [call("create"), [row(7), row(1)]],
      [result("create", url + "8"), [row(8), row(7), row(1)]],
      // The publication reported this one too, and the newest evidence orders it.
      [result("create", "https://github.com/ACME/App/pull/1"), [{ ...row(1), label: "ACME/App#1" }, row(8), row(7)]],
    ] as const satisfies readonly (readonly [Message, unknown])[]) {
      append("worker", message)
      expect(await links()).toEqual([...expected])
      const requests = counter.take()
      expect(requests).toHaveLength(1)
      expect(factsRead(requests)).toBe(1)
    }
    const restarted = ownedIndex(fixture, { reader: asAsyncEventReadSurface(fixture.reopen()) })
    expect(await links(restarted)).toEqual(await links())
    expect(client.patches.at(-1)?.payload.kind).toBe("background.links.updated")
  })

  const PR = "https://github.com/acme/app/pull/"
  const notice = (toolUseId: string, content: string, type = "background_command", description = "gh pr create") =>
    ({ kind: "user", origin: "system", content: commandCompletionText({ type, description, toolUseId }, { status: "completed", content }) }) satisfies Message
  const long = `${"checking the branch\n".repeat(200)}${PR}5\n`
  const evidence: readonly (readonly [name: string, messages: readonly Message[], opened: readonly number[]])[] = [
    ["one command", [call("a"), result("a", `Creating pull request for feature into main\n\n${PR}5\n`)], [5]],
    ["the alias, a repository and a continued line", [call("a", "gh pr \\\n  --repo acme/app new --fill"), result("a", `${PR}5\r\n`)], [5]],
    ["several in one command, in reading order", [call("a", "for b in x y z; do gh pr create --head $b; done"), result("a", `${PR}5\n${PR}6\n${PR}7`)], [5, 6, 7]],
    ["an address inside a JSON body", [call("a", "gh pr create --fill && gh pr view --json body"), result("a", `${PR}5\n{"body":"Follows ${PR}3\\n${PR}4"}`)], [5]],
    ["an address that the command itself holds", [call("a", `gh pr create --body-file - <<'E'\nFollows\n${PR}3\nE`), result("a", `Follows\n${PR}3\n${PR}5`)], [5]],
    ["a branch that already has a pull request", [call("a"), result("a", `a pull request for branch "x" into branch "main" already exists:\n${PR}3`, true)], []],
    ["a search for the words", [call("a", "rg 'gh pr create' docs"), result("a", `docs/a.md:gh pr create prints ${PR}3\ndocs/a.md:${PR}4`)], []],
    ["another command", [call("a", "gh pr view --json url -q .url"), result("a", `${PR}3`)], []],
    ["a later step that failed", [call("a", "gh pr create --fill && bun test"), result("a", `${PR}5\n1 fail`, true)], [5]],
    ["a background command", [
      call("a", `gh pr create --body "\n${PR}3\n"`), result("a", "Running in background as managed process bash-1."), { kind: "user", content: "And then?" },
      notice("other", `${PR}4`), notice("a", `Background command exited with code 0 after 2s: gh pr create --body "\n${PR}3\n"\nLog tail (full log: log):\n${PR}5`),
    ], [5]],
    ["output past the preview of its reference", [call("a"), result("a", long)], [5]],
    ["a script's value, line and raw output", [
      call("a", "const r = await tools.bash({ command: 'gh pr create' })\nreturn r", "code"), result("a", `==> text 1/2 <==\n${PR}6\n{\n  "output": "Creating\\n${PR}5\\n",\n  "exit_code": 0\n}`),
    ], [6, 5]],
    ["a script's argument list, in the background", [call("a", `run("gh", ["pr", "create"])`, "code"), result("a", "The script runs in the background."), notice("a", `"${PR}5\\n"`, "script", "Open it")], [5]],
    ["a script that holds the words and prints quoted addresses", [call("a", "await edit('a.test.ts', 'gh pr create')", "code"), result("a", `{"diff":"+ url: \\"${PR}3\\","}\n'${PR}4'`)], []],
    ["a script whose branch already has a pull request", [call("a", "gh pr create", "code"), result("a", `{"output":"already exists:\\n${PR}3\\n"}`)], []],
  ]
  test.each(evidence)("opened pull requests: %s", async (_name, messages, opened) => {
    const { store, reopen } = closedProject()
    for (const message of messages) appendMessages(store, "chat", "chat", message)
    const read = async (reader: AsyncEventStateReadSurface) => {
      let shown: readonly string[] | undefined
      const links = createBackgroundLinks(reader, () => true, ({ pullRequests }) => { shown = pullRequests?.map((row) => row.url) }, (error) => { throw error })
      links.add("chat", "chat")
      links.flush()
      await Bun.sleep(2)
      links.dispose()
      return shown
    }
    const expected = opened.map((number) => PR + number)
    expect(await read(asAsyncEventReadSurface(store))).toEqual(expected)
    expect(await read(asAsyncEventReadSurface(reopen()))).toEqual(expected)
  })

  test("a long output is read once, and a failed read of it fails only its own conversation until the next read", async () => {
    const { store } = closedProject()
    appendMessages(store, "a", "a", call("a"), result("a", long))
    appendMessages(store, "b", "b", call("b"), result("b", PR + "6"))
    const reader = asAsyncEventReadSurface(store)
    const counter = countStateRequests(reader)
    const read = async () => (await readConversationLinks(counter.reader, ["a", "b"])).map((outcome) => outcome.status === "fulfilled"
      ? [...HashMap.keys(outcome.value.opened), ...outcome.value.openedInStored.flat().map(({ row }) => row.url)] : outcome.reason)
    const error = new Error("offline")
    {
      using _slice = spyOn(reader, "readSlice").mockRejectedValue(error)
      expect(await read()).toEqual([error, [PR + "6"]])
    }
    counter.take()
    expect(await read()).toEqual([[PR + "5"], [PR + "6"]])
    expect(factsRead(counter.take())).toBe(1)
    appendMessages(store, "a", "a", { kind: "assistant", content: "Done" })
    expect(await read()).toEqual([[PR + "5"], [PR + "6"]])
    expect(factsRead(counter.take())).toBe(1)
  })

  test("a fork batch orders the newest outputs first and keeps links in reading order within each output", async () => {
    const fixture = closedProject()
    fixture.sessions.set("chat", { kind: "chat", label: "Chat", createdAtMs: 0 })
    const url = "https://github.com/ACME/App/pull/"
    const outputs = [[1, 2], [3], [6, 4, 5]]
    appendMessages(fixture.store, "chat", "conversation-chat", ...outputs.flatMap((numbers, index) => [call(String(index)), result(String(index), numbers.map((n) => url + n).join("\n"))]))
    const client = ownedIndex(fixture)
    await client.owner.snapshot("chat")
    await client.settled()
    const links = (await client.owner.snapshot("chat")).pullRequests
    expect(links?.map((row) => row.label)).toEqual([6, 4, 5, 3, 1, 2].map((n) => `ACME/App#${n}`))
    expect(links?.[0]?.url).toBe("https://github.com/acme/app/pull/6")
  })

  test.each([70, 257])("a chat with %d members reuses the oldest conversation cursor on append and on a new follow", async (count) => {
    const fixture = closedProject()
    const ids = Array.from({ length: count }, (_, i) => `member-${i}`)
    for (const id of ids) appendMessages(fixture.store, id, id, call("create"))
    const counter = countStateRequests(asAsyncEventReadSurface(fixture.store))
    const ready = Promise.withResolvers<void>()
    const updated = Promise.withResolvers<void>()
    const links = createBackgroundLinks(counter.reader, () => true, (value) => {
      if (value.pullRequests?.length) updated.resolve()
      else ready.resolve()
    }, (error) => { throw error })
    for (const id of ids) links.add(id, id)
    links.flush()
    await ready.promise
    counter.take()
    links.stored(appendMessages(fixture.store, "member-0", "member-0", result("create", "https://github.com/acme/app/pull/1")), false)
    await updated.promise
    expect(factsRead(counter.take())).toBe(1)
    await readConversationLinks(counter.reader, ids)
    expect(factsRead(counter.take())).toBe(0)
    links.remove("member-0")
    const pressure = Array.from({ length: 300 }, (_, i) => `other-${i}`)
    await readConversationLinks(counter.reader, pressure)
    counter.take()
    await readConversationLinks(counter.reader, ["member-0", "member-1"])
    expect(factsRead(counter.take())).toBe(2)
    links.dispose()
    await readConversationLinks(counter.reader, pressure.map((id) => `new-${id}`))
    counter.take()
    await readConversationLinks(counter.reader, ["member-1"])
    expect(factsRead(counter.take())).toBe(1)
  })

  test("a failed link read reports the member once across retries", async () => {
    const fixture = closedProject()
    const reader = asAsyncEventReadSurface(fixture.store)
    const error = new Error("offline")
    using pages = spyOn(reader, "readPage").mockRejectedValue(error)
    const failures: unknown[] = []
    const links = createBackgroundLinks(reader, () => true, () => {}, (...args) => { failures.push(args) })
    links.add("worker", "conversation-worker")
    links.flush()
    await Bun.sleep(1)
    expect(links.snapshot().pullRequestsFailed).toBe(true)
    await Bun.sleep(1)
    expect(pages).toHaveBeenCalledTimes(2)
    expect(failures).toEqual([[error, { conversationId: "conversation-worker" }]])
  })

  test.each([4, 32])("one created pull request never rejoins %d settled publications", async (count) => {
    const fixture = closedProject()
    const url = "https://github.com/acme/app/pull/"
    const append = (...messages: Message[]) => appendMessages(fixture.store, "worker", "worker", ...messages)
    let visits = 0
    const windows = Array.from({ length: count }, (_, index) => {
      const id = String(index + 1)
      const handoff = append({ kind: "assistant", content: [{ type: "tool_use", id, name: "handoff", input: {
        summary: "Done", files_modified: ["a"], publications: [{ repository: ".", remote: "origin", branch: "feature", commit: "a".repeat(40), pull_request: url + id }],
      } }] })
      const accepted = append(result(id, "accepted"))
      return { get start() { visits++; return handoff.position - 1 }, end: accepted.position + 1 }
    })
    const links = createBackgroundLinks(asAsyncEventReadSurface(fixture.store), () => true, () => {}, (error) => { throw error })
    links.add("worker", "worker", windows)
    links.flush()
    await Bun.sleep(1)
    expect(links.snapshot().pullRequests).toHaveLength(count)
    visits = 0
    links.stored(append(call("create"), result("create", url + "100")), false)
    await Bun.sleep(1)
    expect(links.snapshot().pullRequests).toHaveLength(count + 1)
    expect(visits).toBe(0)
  })

  test("workflow links recover on reread without blocking or replacing the workflow row", async () => {
    const fixture = closedProject()
    fixture.sessions.set("chat", { kind: "chat", label: "Chat", createdAtMs: 0 })
    const sessionId = await fixture.workflow(true)
    if (!sessionId) throw new Error("expected an agent")
    const conversationId = "agent-conversation"
    const url = "https://github.com/acme/app/pull/10"
    appendMessages(fixture.store, sessionId, conversationId, call("create"), result("create", url))
    const reader = asAsyncEventReadSurface(fixture.store)
    const read = reader.readPage.bind(reader)
    let fail = true
    using _pages = spyOn(reader, "readPage").mockImplementation((query, ...rest) => {
      if (fail && query.aggregateIds?.includes(`conversation:${conversationId}`)) return Promise.reject(new Error("offline"))
      return read(query, ...rest)
    })
    const client = ownedIndex(fixture, { reader })
    const initial = await client.owner.snapshot("chat")
    expect(initial.rows.map((row) => row.id)).toEqual(["workflow"])
    await client.settled()
    expect((await client.owner.snapshot("chat")).pullRequestsFailed).toBe(true)
    fail = false
    await client.settled()
    await client.settled()
    const recovered = await client.owner.snapshot("chat")
    expect(recovered.pullRequestsFailed).toBeUndefined()
    expect(recovered.pullRequests).toEqual([{ label: "acme/app#10", url }])
    expect(recovered.rows[0]).toBe(initial.rows[0])

    await publishTestSubagent(fixture.manager, fixture.dir, "nested", sessionId, conversationId)
    appendMessages(fixture.store, "nested", "nested-conversation", call("create"), result("create", url + "1"))
    await client.settled()
    const withNested = await client.owner.snapshot("chat")
    expect(withNested.pullRequests?.map((link) => link.label)).toEqual(["acme/app#101", "acme/app#10"])
    expect(withNested.rows).toEqual(initial.rows)
    const reopened = ownedIndex(fixture, { reader: asAsyncEventReadSurface(fixture.reopen()) })
    await reopened.owner.snapshot("chat")
    await reopened.settled()
    expect((await reopened.owner.snapshot("chat")).pullRequests).toEqual(withNested.pullRequests)
  })
  test("builds an index at its first read, answers later reads from memory, and builds it again only after a release", async () => {
    const fixture = await chatWithWork()
    const counter = countStateRequests(asAsyncEventReadSurface(fixture.store))
    const { owner, patches } = ownedIndex(fixture, { reader: counter.reader })

    const built = await owner.snapshot("chat")
    expect(byId(built.rows)).toEqual(byId(await fixture.index.rows("chat")))
    expect(counter.take().length).toBeGreaterThan(0)
    const settled = await owner.snapshot("chat")
    expect(settled.rows).toEqual(built.rows)
    expect(settled.pullRequests).toEqual([])
    expect(patches.map(({ payload }) => payload)).toEqual([{ kind: "background.links.updated", pullRequests: [] }])
    expect(await owner.snapshot("chat")).toEqual(settled)
    patches.length = 0
    expect(counter.take()).toEqual([])

    owner.release("chat")
    await fixture.command("chat", LINT)
    await Bun.sleep(5)
    expect(counter.take()).toEqual([])
    expect(patches).toEqual([])
    expect((await owner.snapshot("chat")).rows.map((row) => row.id)).toContain("toolu_lint")
  })

  test("a failed build answers the read with the failure, never an empty index, and the next read builds again", async () => {
    const fixture = await chatWithWork()
    const { owner } = ownedIndex(fixture)
    fixture.refusals.add("chat")

    await expect(owner.snapshot("chat")).rejects.toThrow("the store refused the read of chat")
    fixture.refusals.delete("chat")
    expect(byId((await owner.snapshot("chat")).rows)).toEqual(byId(await fixture.index.rows("chat")))
  })

  test("a failed update lets the index go and tells clients to read it again, which builds it again", async () => {
    const fixture = await chatWithWork()
    const { owner, patches } = ownedIndex(fixture)
    await owner.snapshot("chat")
    fixture.refusals.add("chat")

    fixture.store.append(buildSessionMetadataAppend("chat", buildSessionChildLinkedFact("late", new Date(700).toISOString())))
    await Bun.sleep(5)

    expect(patches).toEqual([{ cursor: { scope: "session", domain: "background", sessionId: "chat" }, payload: { kind: "runtime.invalidate", reason: "overflow" } }])
    fixture.refusals.delete("chat")
    const reads = fixture.sessionReads.length
    await owner.snapshot("chat")
    expect(fixture.sessionReads.slice(reads)).toContain("chat")
  })

  test("publishes each changed row whole, or its removal, on the cursor of the index's session", async () => {
    const fixture = await chatWithWork()
    const { owner, patches } = ownedIndex(fixture)
    await owner.snapshot("chat")

    await fixture.command("chat", LINT)
    await Bun.sleep(5)
    fixture.sessions.set("chat", { ...fixture.sessions.get("chat")!, children: ["reviewer"] })
    fixture.store.append(buildSessionMetadataAppend("chat", buildSessionChildUnlinkedFact("finished", new Date(800).toISOString())))
    await Bun.sleep(5)
    const lint = (await fixture.index.rows("chat")).find((row) => row.id === "toolu_lint")
    if (!lint) throw new Error("expected the lint command's row")
    expect(patches.map((patch) => patch.payload).filter((payload) => payload.kind !== "background.links.updated")).toEqual([
      { kind: "background.row.updated", row: lint },
      { kind: "background.row.removed", rowId: "finished" },
    ])
    expect(payloads(patches, "chat")).toHaveLength(patches.length)
  })

  test("a conversation append reads and publishes nothing, and a nested subagent's run changes its row in the chat's index but not in its own, where it is the root", async () => {
    const fixture = await chatWithWork()
    const counter = countStateRequests(asAsyncEventReadSurface(fixture.store))
    const owned = ownedIndex(fixture, { reader: counter.reader })
    await owned.owner.snapshot("chat")
    await owned.owner.snapshot("explorer")
    await owned.settled()
    owned.patches.length = 0
    counter.take()

    owned.deliver(batch({ type: "conversation.message.appended", sessionId: "chat", aggregateId: "session:chat", payload: {} }))
    await owned.settled()
    expect(counter.take()).toEqual([])
    expect(owned.patches).toEqual([])

    await fixture.endRun("explorer", "completed")
    await owned.settled()
    expect(payloads(owned.patches, "chat")).toEqual([{ kind: "background.row.updated", row: expect.objectContaining({ id: "explorer", status: "completed" }) }])
    expect(payloads(owned.patches, "explorer")).toEqual([])
  })

  test("decodes a root's result in its stored shape, and a fact it cannot read holds back no other change of its batch", async () => {
    const fixture = await chatWithWork()
    const { owner, patches, settled } = ownedIndex(fixture)
    await owner.snapshot("chat")

    fixture.store.appendBatch([
      // A large result is stored as version 4, whose display text is a content reference.
      { aggregateId: "session:chat", sessionId: "chat", timestamp: Date.now(), type: "tool.result.recorded", version: 4, actor: "flywheel", payload: { toolUseId: "toolu_workflow", outcome: "stopped", details: { displayContent: { sha256: "a".repeat(64), bytes: 4096, preview: "stopped" } } } },
      { aggregateId: "session:chat", sessionId: "chat", timestamp: Date.now(), type: "tool.result.recorded", version: 99, actor: "flywheel", payload: {} },
      { aggregateId: "session:chat", sessionId: "chat", timestamp: Date.now(), type: "tool.background_command.recorded", version: 1, actor: "flywheel", payload: LINT },
    ])
    await settled()

    const rows = patches.flatMap(({ payload }) => payload.kind === "background.row.updated" ? [payload.row] : [])
    expect(rows.find((row) => row.id === "workflow")?.status).toBe("stopped")
    expect(rows.map((row) => row.id)).toContain("toolu_lint")
  })

  test("a canceled workflow reads canceled until an explicit Resume passes its Cancel, and its own changes read nothing of its parent's results", async () => {
    const fixture = await chatWithWork()
    const counter = countStateRequests(asAsyncEventReadSurface(fixture.store))
    const { owner, patches, settled } = ownedIndex(fixture, { reader: counter.reader })
    await owner.snapshot("chat")
    const workflowRow = () => patches.flatMap(({ payload }) => payload.kind === "background.row.updated" && payload.row.id === "workflow" ? [payload.row] : []).at(-1)

    const cancel = fixture.store.append({ aggregateId: "session:chat", sessionId: "chat", timestamp: Date.now(), type: "tool.result.recorded", version: 3, actor: "flywheel", payload: { toolUseId: "toolu_workflow", outcome: "stopped", contentPreview: "stopped" } })
    await settled()
    expect(workflowRow()?.status).toBe("stopped")

    // The canceled run's own changes, such as its teardown, keep it canceled
    // and read no result history of its parent.
    counter.take()
    fixture.store.append({ aggregateId: "workflow:workflow", sessionId: "workflow", timestamp: Date.now(), type: "workflow.resumed", version: 1, actor: "flywheel", payload: {} })
    await settled()
    expect(workflowRow()?.status).toBe("stopped")
    expect(counter.take().filter((request) => request.aggregateId === "session:chat")).toEqual([])

    fixture.store.append({ aggregateId: "session:chat", sessionId: "chat", timestamp: Date.now(), type: "workflow.tool_result.resumed", version: 1, actor: "flywheel", payload: { toolUseId: "toolu_workflow", childSessionId: "workflow", resultEventId: cancel.id, by: "person" } })
    await settled()
    expect(workflowRow()?.status).not.toBe("stopped")
  })

  test("a change of the live commands is read once: the same commands again read nothing", async () => {
    const fixture = await chatWithWork()
    const counter = countStateRequests(asAsyncEventReadSurface(fixture.store))
    const client = await follow(fixture, counter.reader)
    const server = fixture.live.get("chat")!
    counter.take()

    fixture.live.set("chat", [...server, { id: "reviewer", description: "Reviewer", toolUseId: "toolu_reviewer", startedAtMs: 250, model: "model" }])
    client.liveChanged("chat")
    await client.settled()
    expect(counter.take().length).toBeGreaterThan(0)
    const rows = await client.rows()

    fixture.live.set("chat", [...server, { id: "reviewer", description: "Reviewer", toolUseId: "toolu_reviewer", startedAtMs: 250, model: "model" }])
    client.liveChanged("chat")
    await client.settled()
    expect(counter.take()).toEqual([])
    expect(await client.rows()).toEqual(rows)
    expect(rows).toEqual(byId(await fixture.index.rows("chat")))
  })

  test("a subagent's clock publishes its own row when it starts or stops, and other changes of its session read nothing", async () => {
    const fixture = await chatWithWork()
    const counter = countStateRequests(asAsyncEventReadSurface(fixture.store))
    const owned = ownedIndex(fixture, { reader: counter.reader })
    await owned.owner.snapshot("chat")
    const change = async (sessionId: string, clock?: { readonly accumulatedActiveMs: number; readonly streamingStartedAt: number | null }) => {
      if (clock !== undefined) fixture.clocks.set(sessionId, clock)
      owned.patches.length = 0
      counter.take()
      owned.liveChanged(sessionId)
      await owned.settled()
      return owned.patches.flatMap(({ payload }) => payload.kind === "background.row.updated" ? [[payload.row.id, payload.row.activeTime]] : [])
    }
    expect(await change("explorer", { accumulatedActiveMs: 2_000, streamingStartedAt: 9_000 })).toEqual([["explorer", { recordedMs: 2_000, openedAtMs: 9_000 }]])
    expect(await change("explorer")).toEqual([])
    expect(counter.take()).toEqual([])
    expect(await change("explorer", { accumulatedActiveMs: 3_000, streamingStartedAt: null })).toEqual([["explorer", { recordedMs: 3_000 }]])
    // The chat's own clock is no row of its index.
    expect(await change("chat", { accumulatedActiveMs: 1, streamingStartedAt: 1 })).toEqual([])
  })

  test("a command that starts while no index is held and ends after a hold is reported as ended", async () => {
    const fixture = await chatWithWork()
    const owned = ownedIndex(fixture)
    // The owner learns the dev server while no index is held.
    owned.liveChanged("chat")
    expect((await owned.owner.snapshot("chat")).rows.find((row) => row.id === "toolu_server")?.status).toBe("running")

    fixture.live.set("chat", [])
    owned.liveChanged("chat")
    await owned.settled()

    expect(owned.patches.map((patch) => patch.payload)).toContainEqual({ kind: "background.row.updated", row: expect.objectContaining({ id: "toolu_server", status: "ended" }) })
  })

  test("the keeper's word reads again the rows whose command it took up, so a command the keeper holds runs again", async () => {
    const fixture = await chatWithWork()
    const owned = ownedIndex(fixture)
    owned.liveChanged("chat")
    await owned.owner.snapshot("chat")
    fixture.live.set("chat", [])
    owned.liveChanged("chat")
    await owned.settled()
    owned.patches.length = 0

    const reader = asAsyncEventReadSurface(fixture.store)
    const writer = asAsyncEventWriter(fixture.store)
    const stored = await writeCommandHandover({ reader, writer, row: {
      sessionId: "chat", conversationId: "conversation-chat", processId: "bash-2", toolUseId: "toolu_server",
      description: "bun run dev", logPath: "log", recordPath: "record", channel: "channel", token: "token", pid: 1, startedAtMs: 300,
    } })
    expect(await markCommandKept(reader, writer, stored)).toBeDefined()
    await owned.settled()
    expect(owned.patches).toEqual([])

    owned.keptChanged("chat")
    await owned.settled()
    expect(owned.patches.map((patch) => patch.payload)).toEqual([{ kind: "background.row.updated", row: expect.objectContaining({ id: "toolu_server", status: "running" }) }])
  })

  test.each([2, 200])("store changes over %d sessions whose commands stay the same read one entry per change and none of its commands", async (members) => {
    const fixture = await chatWithWork()
    const sessionIds = Array.from({ length: members }, (_, index) => `session-${index}`)
    const live = new Map<string, readonly ActiveBackgroundCommandDescriptor[]>()
    let liveChanged: ((changed: ReadonlySet<string> | undefined) => void) | undefined
    const sessionStore = countStateRequests<Pick<SessionStore, "onChange" | "get" | "allIds">>({
      onChange: (listener) => { liveChanged = listener; return () => {} },
      get: (sessionId) => chatEntry({ activeBackgroundCommands: live.get(sessionId) ?? [] }),
      allIds: () => [...sessionIds],
    })
    const { owner, patches } = ownedIndex(fixture, { sessionStore: sessionStore.reader })
    const touch = async (changed: ReadonlySet<string> | undefined): Promise<void> => { liveChanged?.(changed); await Bun.sleep(1) }
    await owner.snapshot("chat")
    let commandReads = 0
    const countedCommands = (sessionId: string): ActiveBackgroundCommandDescriptor[] => new Proxy([{ id: `bash-${sessionId}`, toolUseId: `toolu_${sessionId}`, description: "bun test", startedAtMs: 0 }], {
      get(target, key, receiver) {
        commandReads += 1
        // oxlint-disable-next-line anti-slop/no-reflect-get -- boundary: a Proxy trap forwards an arbitrary property key to its target
        return Reflect.get(target, key, receiver)
      },
    })
    for (const sessionId of sessionIds) live.set(sessionId, countedCommands(sessionId))
    // The owner learns each session's commands once.
    await touch(undefined)
    sessionStore.take()
    patches.length = 0
    commandReads = 0

    const changes = 10
    for (let change = 0; change < changes; change += 1) await touch(new Set([sessionIds[change % members]!]))
    expect(sessionStore.take().map((request) => request.method)).toEqual(Array.from({ length: changes }, () => "get"))
    await touch(undefined)

    expect(commandReads).toBe(0)
    expect(patches).toEqual([])
  })

  test("a burst of a workflow's commits reads its row once, and an adoption moves the workflow's row from the root that launched it to the root that adopted it", async () => {
    const fixture = await chatWithWork()
    fixture.sessions.set("other-chat", { kind: "chat", createdAtMs: 0, label: "Other chat", children: [] })
    const counter = countStateRequests(asAsyncEventReadSurface(fixture.store))
    const owned = ownedIndex(fixture, { reader: counter.reader })
    await owned.owner.snapshot("chat")
    await owned.owner.snapshot("other-chat")
    const commit = fixture.store.read({ aggregateId: "workflow:workflow" }).at(-1)!
    const reads = async (delivered: readonly StoredFact[]): Promise<number> => {
      counter.take()
      owned.deliver(delivered)
      await owned.settled()
      return counter.take().length
    }

    // The first commit also builds the held fold of where workflows sit.
    await reads([commit])
    const once = await reads([commit])
    expect(once).toBeGreaterThan(0)
    expect(await reads([commit, commit, commit])).toBe(once)

    owned.patches.length = 0
    adoptTestWorkflow(fixture.store, { workflowSessionId: "workflow", previousParentId: "chat", parentSessionId: "other-chat", parentConversationId: "conversation-other-chat", toolUseId: "toolu_adopt" })
    await owned.settled()
    await owned.settled("other-chat")
    expect(payloads(owned.patches, "chat")).toEqual([{ kind: "background.row.removed", rowId: "workflow" }])
    expect(payloads(owned.patches, "other-chat")).toEqual([{ kind: "background.row.updated", row: expect.objectContaining({ id: "workflow" }) }])
  })

  test("a change that arrives while an index is built reaches it once the build ends, after the build's read", async () => {
    const fixture = await chatWithWork()
    const owned = ownedIndex(fixture)
    const gate = Promise.withResolvers<void>()
    fixture.gates.set("chat", gate.promise)
    const read = owned.owner.snapshot("chat")
    while (!fixture.sessionReads.includes("chat")) await Bun.sleep(1)

    fixture.sessions.set("late", { kind: "subagent", createdAtMs: 700, label: "Late", parent: { sessionId: "chat", toolUseId: "toolu_late" } })
    fixture.sessions.set("chat", { ...fixture.sessions.get("chat")!, children: ["reviewer", "finished", "late"] })
    await fixture.subagentRun("late")
    fixture.store.append(buildSessionMetadataAppend("chat", buildSessionChildLinkedFact("late", new Date(700).toISOString())))
    await Bun.sleep(5)
    fixture.gates.delete("chat")
    gate.resolve()

    expect((await read).rows.map((row) => row.id)).not.toContain("late")
    await owned.settled()
    expect(owned.patches.map((patch) => patch.payload)).toContainEqual({ kind: "background.row.updated", row: expect.objectContaining({ id: "late" }) })
  })
})
