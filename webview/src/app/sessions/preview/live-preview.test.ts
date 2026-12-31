import assert from "node:assert/strict"
import { test } from "node:test"
import { feedChat, feedProject } from "../../../../../tests/helpers/feed-projects.js"
import { tailWindow } from "../../../../../tests/helpers/runtime-views.js"
import { readyCatalogRow } from "../../../../../tests/helpers/session-catalog.js"
import { buildMemoryHostFixture } from "../../../test-support/budget-render-test-loader.js"
import { fakeRuntimeConnection } from "../../../test-support/runtime-connection-fixture.js"

const { mountPreview }: typeof import("./session-preview-fixture.js") = await buildMemoryHostFixture(new URL("session-preview-fixture.tsx", import.meta.url))

test("a live preview of another project reads over a connection of its own, which ends with the sheet", async () => {
  const opens: PromiseWithResolvers<ReturnType<typeof fakeRuntimeConnection>>[] = []
  const reads: string[] = []
  let closes = 0
  const mounted = mountPreview(readyCatalogRow("away", "away"), false, "rail", true, undefined, async (project) => {
    reads.push(project)
    const open = Promise.withResolvers<ReturnType<typeof fakeRuntimeConnection>>()
    opens.push(open)
    return open.promise
  })
  const connection = () => fakeRuntimeConnection({ queries: { outputWindow: ({ sessionId }) => {
    reads.push(sessionId)
    return tailWindow([{ kind: "text", id: "last", content: "Output elsewhere", timestamp: 1 }])
  } } }, { close: async () => { closes++ } })
  const click = (label: string) => {
    const button = mounted.elements().find(node => node.properties["aria-label"] === label)
    const action = button?.properties.onClick
    assert.ok(typeof action === "function", label)
    action({ stopPropagation() {}, currentTarget: button })
  }
  const press = (words: string) => mounted.elements().find(node => node.tag === "button" && node.textContent === words)!.click()
  try {
    mounted.setProjects([feedProject("local", [feedChat("front")]), feedProject("remote", [feedChat("far", { title: "Far" })])])
    click("Preview Far")
    press("Live preview")
    press("Live preview")
    assert.match(mounted.sheet()!.textContent, /Opening remote…/)
    opens[0]!.reject(new Error("The project is held"))
    await Bun.sleep(1)
    assert.match(mounted.sheet()!.textContent, /Could not read this session: The project is held/)
    press("Retry")
    opens[1]!.resolve(connection())
    await Bun.sleep(1)
    assert.match(mounted.sheet()!.textContent, /Output elsewhere/)
    assert.deepEqual(reads, ["remote", "remote", "far"])
    assert.deepEqual([mounted.opened, mounted.selected, mounted.reads, mounted.writes], [[], [], [], []], "the page behind the sheet keeps its project and session")
    click("Close")
    assert.equal(closes, 1)
    click("Preview Far")
    press("Live preview")
    click("Close")
    opens[2]!.resolve(connection())
    await Bun.sleep(1)
    assert.equal(closes, 2, "a sheet that closed first ends the connection that comes")
  } finally { mounted.dispose() }
})
