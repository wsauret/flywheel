import assert from "node:assert/strict"
import { test } from "node:test"

import { configView } from "../../../../tests/helpers/runtime-views.js"
import { buildMemoryHostFixture } from "../../test-support/budget-render-test-loader.js"
import { promptSessionRename } from "../sessions/session-actions.js"
import type { PromptRequest } from "../client-context.js"
import { fakeClient, fakeClientActions, fakeSessionSummary, fakeViewState } from "../client-context-fixture.js"

const fixture: typeof import("./toolbar-fixture.js") = await buildMemoryHostFixture(new URL("toolbar-fixture.tsx", import.meta.url))
const { mountUpdates }: typeof import("./toolbar-update-fixture.js") = await buildMemoryHostFixture(new URL("toolbar-update-fixture.tsx", import.meta.url))
const update = { revision: 1, autoInstall: { persisted: true, effective: true, forcedOff: false }, status: { kind: "idle" } } as const

test("the welcome notice follows the published release and stays until the service removes it", async () => {
  const writes: unknown[] = []
  const mounted = mountUpdates({
    queries: { configSnapshot: () => ({ snapshotPosition: 1, config: configView({ acknowledgedReleaseVersion: "1.2.0" }) }) },
    onDispatch: mutation => { writes.push(mutation) },
    mutations: { "config.mutate": () => writes.length === 1 ? { kind: "stale", message: "The configuration changed before this update. Try again." } : { kind: "committed", revision: 2 } },
  })
  try {
    const notice = { version: "1.3.0", message: "Updated to v1.3.0.", url: "https://github.com/owner/project/releases" }
    mounted.publish({ ...update, releaseNotice: notice })
    assert.ok(mounted.text().includes(notice.message))
    const dismiss = mounted.button("Dismiss release notice")
    assert.ok(dismiss)
    dismiss.focus()
    mounted.publish({ ...update, revision: 2, releaseNotice: { ...notice, message: `${notice.message} Got 2 fixes.` } })
    assert.match(mounted.text(), /Got 2 fixes/)
    assert.equal(mounted.button("Dismiss release notice"), dismiss)
    assert.equal(dismiss.ownerDocument.activeElement, dismiss)
    mounted.click("Release notes")
    assert.deepEqual(mounted.opened, [notice.url])
    await mounted.click("Dismiss release notice")
    assert.deepEqual(writes, [{ type: "config.mutate", setting: { id: "acknowledgedReleaseVersion", expected: { kind: "value", value: "1.2.0" }, desired: "1.3.0" } }])
    assert.deepEqual(mounted.warnings, ["Update notice dismissal failed: The configuration changed before this update. Try again."])
    await mounted.click("Dismiss release notice")
    assert.equal(writes.length, 2)
    assert.equal(mounted.button("Dismiss release notice"), dismiss)
    const pending = mounted.click("Dismiss release notice")
    mounted.publish({ ...update, revision: 3 })
    await pending
    assert.equal(writes.length, 2, "a dismissal waiting for config must not write after the notice disappears")
    assert.equal(mounted.button("Dismiss release notice"), undefined)
  } finally { mounted.dispose() }
})

test("the toolbar opens Status separately from dismissing just this update candidate", () => {
  const mounted = mountUpdates()
  try {
    const available = { kind: "available", version: "1.4.0", blocking: "platform" } as const
    mounted.publish({ ...update, status: available })
    const button = mounted.button("1.4.0 available")
    assert.ok(button)
    mounted.publish({ ...update, revision: 2, status: { ...available } })
    assert.equal(mounted.button("1.4.0 available"), button)
    mounted.click("1.4.0 available")
    mounted.click("Dismiss update")
    assert.deepEqual(mounted.opened, ["status"])
    mounted.publish({ ...update, revision: 3, status: { ...available } })
    assert.equal(mounted.button("1.4.0 available"), undefined)
    mounted.publish({ ...update, revision: 4, status: { ...available, blocking: "nothing" } })
    mounted.click("Dismiss update")
    mounted.publish({ ...update, revision: 5, status: { kind: "installed", version: "1.4.0" } })
    mounted.click("Dismiss update")
    mounted.publish({ ...update, revision: 6, status: { kind: "installed", version: "1.5.0" } })
    assert.ok(mounted.button("1.5.0 installed, restart to use it"))
  } finally { mounted.dispose() }
})

// The chip is for a release a person can take or restart into. A release that
// could not start on this machine asks nothing of the person, so only the
// Status rows name it.
test("toolbar shows the update chip for a release to take and none for a release that could not start here", async () => {
  const mounted = fixture.mountToolbarBudget()
  try {
    mounted.setUpdate({ kind: "installing", version: "1.4.0" })
    const chip = mounted.updateChip()
    mounted.setUpdate({ kind: "installed", version: "1.4.0" })
    assert.equal(mounted.updateChipText(), "1.4.0 installed, restart to use it")
    assert.equal(mounted.updateChip(), chip, "a new status keeps the chip")
    assert.match(String(chip?.properties.title), /^1\.4\.0 installed, restart to use it\./, "a chip cut short still has its words")
    mounted.setUpdate({ kind: "refused", version: "1.4.0" })
    assert.equal(mounted.updateChipText(), undefined)
  } finally {
    mounted.dispose()
  }
})

// Close, Delete, and Rename start from the command panel, which closes, so
// on the phone's chat screen no session row is there to show that they work.
// The chat's own title shows it instead.
for (const layout of ["wide", "phone"] as const) {
  test(`the ${layout} toolbar title reads working while Close, Delete, or Rename of the open chat runs`, async () => {
      const mounted = fixture.mountToolbarActing(layout)
    try {
      for (const act of [() => mounted.actions.closeSession("session-a"), () => mounted.actions.removeSession("session-a"), () => mounted.actions.renameSession("session-a", { title: "Renamed" })]) {
        assert.equal(mounted.titleBusy(), false)
        act()
        assert.equal(mounted.titleBusy(), true)
        await mounted.release()
      }
      assert.equal(mounted.titleBusy(), false)
      mounted.actions.removeSession("session-b")
      assert.equal(mounted.titleBusy(), false)
    } finally {
      mounted.dispose()
    }
  })
}

test("the shared rename prompt initializes both fields and sends only each changed field", async () => {
  const edits: unknown[] = []
  let editTab: "type" | "paste" | undefined = "type"
  let missingTab = false
  const idle = fakeViewState()
  const context = fakeClient({
    state: () => ({ ...idle, sessions: [fakeSessionSummary({ id: "chat", kind: "chat", title: missingTab ? "Original title details" : "Long description", ...(missingTab ? {} : { shortTitle: "Tab" }) })] }),
    actions: fakeClientActions({ renameSession: async (id, patch) => { edits.push({ id, patch }) } }),
    prompt: async (request) => {
      const answer = await edit(request)
      await request.submit?.(answer)
      return answer
    },
  })
  async function edit(request: PromptRequest): Promise<string> {
    assert.equal(request.label, "Title")
    assert.equal(request.validate?.("  "), "A title cannot be empty.")
    assert.equal(request.secondaryField?.label, "Terminal tab title (up to 14 characters)")
    assert.equal(request.initialValue, missingTab ? "Original title details" : "Long description")
    assert.equal(request.secondaryField?.initialValue, missingTab ? "Original title" : "Tab")
    if (editTab) {
      request.secondaryField?.onChange("")
      assert.equal(request.secondaryField?.validate?.(), "A tab title cannot be empty.")
      assert.equal(request.validate?.("Long description"), undefined)
      const draft = "Faster Checkout Page"
      let input = ""
      for (const chunk of editTab === "type" ? [...draft] : [draft]) {
        input += chunk
        input = request.secondaryField?.onChange(input) ?? input
      }
      assert.equal(input, draft)
      assert.equal(request.secondaryField?.validate?.(), undefined)
      return "Long description"
    }
    return "A description longer than the generated forty-six character limit"
  }
  await promptSessionRename(context, "chat")
  editTab = "paste"
  await promptSessionRename(context, "chat")
  editTab = undefined
  await promptSessionRename(context, "chat")
  missingTab = true
  await promptSessionRename(context, "chat")
  assert.deepEqual(edits, [
    { id: "chat", patch: { shortTitle: "Faster" } },
    { id: "chat", patch: { shortTitle: "Faster" } },
    { id: "chat", patch: { title: "A description longer than the generated forty-six character limit" } },
    { id: "chat", patch: { title: "A description longer than the generated forty-six character limit" } },
  ])
})
