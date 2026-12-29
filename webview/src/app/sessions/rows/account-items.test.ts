import assert from "node:assert/strict"
import { test } from "node:test"
import { createRoot, createSignal } from "solid-js"
import { feedChat, feedProject } from "../../../../../tests/helpers/feed-projects.js"
import { countStateRequests } from "../../../../../tests/helpers/state-requests.js"
import { accountItems, createAccountGroups } from "./account-items.js"

for (const size of [30, 300]) {
  test(`tool updates skip unrelated projects and selection skips hidden history (${size} chats)`, () => {
    createRoot(dispose => {
      try {
        const [pin, setPin] = createSignal(false)
        const reads = countStateRequests({
          pinned: (projectId: string, id: string) => pin() && projectId === "local" && id === "same",
          active: (index: number) => index < 3,
        })
        const local = feedProject("local", Array.from({ length: size }, (_, index) => ({
          ...feedChat(index === size - 1 ? "same" : String(index), { lastActiveAt: size - index }),
          get active() { return reads.reader.active(index) },
        })), { label: "app" })
        const other = feedChat("same")
        const remote = (step: string) => feedProject("remote", [other, feedChat("busy", { working: true, step })], { label: "app" })
        const [projects, setProjects] = createSignal([local, remote("Start")])
        const groups = createAccountGroups({ projects, pinned: reads.reader.pinned }, () => "local")
        const browser = { groups, local: "local", previewSize: () => 2, scope: () => undefined, filter: () => "" }
        const first = accountItems(browser, undefined)
        const visible = first.find(item => item.key === "chat:local/0")
        const sibling = first.find(item => item.key === "chat:remote/same")?.row
        assert.ok(sibling)
        assert.ok(visible)
        assert.equal(visible.project.label, "local · app")
        reads.take()
        for (const step of ["Read", "Write"]) {
          setProjects([local, remote(step)])
          const next = accountItems(browser, undefined)
          assert.equal(next[0]?.row?.session.step, step)
          assert.equal(reads.take().filter(request => request.aggregateId === "local").length, 0)
          assert.equal(next.find(item => item.key === visible.key), visible)
          assert.equal(next.find(item => item.key === "chat:remote/same")?.row, sibling)
        }
        const selected = accountItems(browser, "same")
        assert.deepEqual(selected.map(item => item.key), ["chat:remote/busy", "project:remote", "chat:remote/same", "project:local", "chat:local/0", "chat:local/1", "chat:local/2", "chat:local/same"])
        assert.deepEqual(selected.flatMap(item => item.kind === "project" ? [[item.key, item.more]] : []), [["project:remote", false], ["project:local", true]])
        assert.ok(reads.take().length <= 6)
        assert.equal(selected.find(item => item.key === visible.key), visible)
        setPin(true)
        assert.deepEqual(groups()?.recent.filter(entry => entry.pinned).map(entry => entry.key), ["local/same"])
        assert.equal(groups()?.recent[0]?.key, "local/same")
        setPin(false)
        assert.equal(groups()?.recent[3]?.key, "local/3")
        setProjects([local])
        assert.equal(groups()?.projects[0]?.project.label, "app")
      } finally { dispose() }
    })
  })
}
