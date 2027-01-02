import { expect, it } from "bun:test"
import { join } from "node:path"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { readEndedAgents } from "../../../../../src/orchestration/modules/catch-up/evidence.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { countStateRequests } from "../../../../helpers/state-requests.js"
import { workflowAdoption } from "../../session/_session-manager-fixtures.js"
import { publishWorkerAttempt } from "../../workflow-host/_workflow-host-fixtures.js"

const temporary = temporaryDirectories()

it("names the session's own ended workflow with the same reads, however many ended in other sessions", async () => {
  const read = async (foreign: number) => {
    const projectRoot = temporary("flywheel-catch-up-workflows-")
    const store = createSqliteEventStore(join(projectRoot, "flywheel.sqlite"))
    try {
      const base = asAsyncEventReadSurface(store)
      await publishWorkerAttempt({ projectRoot, reader: base, writer: asAsyncEventWriter(store), workflowId: "mine", attemptId: "a", conversationId: "conv-a" })
      const [registration] = (await base.readSlice({ aggregateId: "workflow:mine", types: ["workflow.run.registered"] })).facts
      if (!registration || registration instanceof Error) throw new Error("the published workflow has no registration")
      const { type, version, actor, payload } = registration
      const ids = Array.from({ length: foreign }, (_, index) => `theirs-${index}`)
      for (const id of ids) store.append({ type, version, actor, payload, aggregateId: `workflow:${id}`, sessionId: id, timestamp: 1 })
      store.append({ ...workflowAdoption({ parentSessionId: "chat", conversationId: "conv-chat", toolUseId: "adopt" }, "2027-01-01T00:00:00.000Z"), aggregateId: "workflow:mine", sessionId: "mine", timestamp: 2 })
      const after = store.currentPosition()
      for (const id of ["mine", ...ids]) store.append({ type: "workflow.completed", version: 1, actor: "flywheel", payload: {}, aggregateId: `workflow:${id}`, sessionId: id, timestamp: 3 })
      const counter = countStateRequests(base)
      const agents = await readEndedAgents(counter.reader, "chat", store.currentPosition(), after)
      expect(agents.map(({ source, status }) => ({ source, status }))).toEqual([{ source: { kind: "workflow", workflowId: "mine" }, status: "completed" }])
      return counter.take().length
    } finally {
      store.close()
    }
  }
  expect(await read(30)).toBe(await read(3))
})
