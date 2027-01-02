import { expect, test } from "bun:test"
import { moduleProtocolRows } from "../../../../../src/orchestration/module-contract/module-catalog.js"
import { reviewDomain } from "../../../../../src/protocol/modules/review/index.js"
import { statusCursor } from "../../../../../src/protocol/session/status-protocol-types.js"
import { publishedCommands } from "../../../../helpers/command-catalog.js"
import { handed, IDLE, NOTIFICATIONS, terminals, waitUntil } from "../../shell/terminal/_terminal-shell-fixtures.js"

const terminal = terminals()

test("/review reads only while enabled and open, follows shared drafts and refreshes at turn end", async () => {
  const reads: string[] = []
  const t = await terminal(({ alpha: { queries, mutations } }) => {
    const modules = ["review"] as const
    queries.moduleSnapshot = () => ({ snapshotPosition: 0, capabilities: { ...NOTIFICATIONS, capabilities: modules, moduleIds: modules, modules: moduleProtocolRows(modules) } })
    queries.commandCatalog = () => ({ revision: 1, builtInCommands: publishedCommands(), offCommands: [], snapshotPosition: 0 })
    queries.statusSnapshot = () => ({ views: [], snapshotPosition: 0 })
    queries.reviewSnapshot = () => ({ snapshotPosition: 0, view: null })
    queries.reviewFiles = ({ sessionId }) => {
      reads.push(sessionId)
      return { ok: true, value: {
        snapshot: "shown", checkpoint: null, scope: "all", warnings: [],
        repositories: [{ id: "repo", label: "app", cut: false, folders: [], others: [], files: [
          { path: "example.ts", id: "f", version: "v", status: "added", binary: false, additions: 1, deletions: 0 },
        ] }],
      } }
    }
    mutations["review.send"] = () => ({ ok: true, value: { revision: 2, checkpoint: null, comments: [] } })
    queries.reviewPatch = () => ({ ok: true, value: { text: "@@ -0,0 +1 @@\n+const initial = true\n", cut: false } })
  }, { ...handed, places: handed.places.map(place => ({ ...place, drafts: {} })) })
  const turn = async () => {
    for (const activity of ["generating", "idle"] as const) {
      t.alpha.publish({ cursor: statusCursor("same"), payload: { kind: "status.updated", status: { ...IDLE, activity } } })
      await t.settle()
    }
  }
  t.resize(160, 40)
  expect(reads).toEqual([])
  await t.mockInput.pasteBracketedText("/review")
  await waitUntil(t, "> /review")
  t.mockInput.pressEnter()
  await waitUntil(t, "const initial = true")
  expect(reads).toEqual(["same"])
  t.alpha.publish({ cursor: { scope: "session", sessionId: "same", domain: reviewDomain.domain }, payload: { kind: "review.changed", view: {
    revision: 1, checkpoint: null, comments: ["first", "second"].map(id => ({ id, revision: 1, resolved: false, sent: false, body: "From another client", repositoryId: "repo",
      anchor: { path: "example.ts", side: "new" as const, line: 1, endLine: 1, quote: ["const initial = true"] } })),
  } } })
  await waitUntil(t, "From another client")
  for (const width of [160, 80]) {
    t.resize(width, 40)
    await t.settle()
    const lines = t.screen().split("\n")
    expect(lines.find(line => line.includes("2 drafts"))).toMatch(/Finish(?: review)? F {3,}\S/)
    expect(lines.find(line => line.includes("s send 2"))).toMatch(/\S {3,}s send 2.*q close/)
  }
  t.resize(160, 40)
  await t.settle()
  t.mockInput.pressKey("s")
  await t.settle()
  t.mockInput.pressEnter()
  await waitUntil(t, "Sent to this session")
  for (const width of [160, 80]) {
    t.resize(width, 40)
    await t.settle()
    expect(t.screen()).toMatch(/Sent to this session {3,}r Refresh/)
  }
  await turn()
  expect(reads).toEqual(["same", "same"])
  t.alpha.publish({ cursor: { scope: "workspace", domain: "modules" }, payload: { kind: "modules.changed", capabilities: NOTIFICATIONS } })
  await t.settle()
  expect(t.screen()).not.toContain("Finish review")
  await turn()
  expect(reads).toHaveLength(2)
})
