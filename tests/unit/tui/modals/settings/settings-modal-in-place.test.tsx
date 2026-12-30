/** @jsxImportSource @opentui/solid */

import { afterEach, describe, expect, test } from "bun:test"
import { createSignal } from "solid-js"
import type { RuntimeAuthProfileDeletionPreview } from "../../../../../src/protocol/auth/auth-profile-selection-protocol-types.js"
import type { RuntimeAuthView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import { hold, type Held, type Reading } from "../../../../../src/protocol/runtime/reading.js"
import { ThemeProvider } from "../../../../../src/tui/context/theme.js"
import { SettingsModal } from "../../../../../src/tui/modals/settings/settings-modal.js"
import { currentHeld } from "../../../../helpers/current-held.js"
import { testRender } from "../../../../helpers/tui-render.js"
import { activate, COPILOT_CAP_ROW_ID, createModal, flush, installBundledFont } from "./_settings-modal-fixtures.js"

const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

const PROFILES = [{ id: "default", displayName: "Default" }, { id: "work", displayName: "Work" }]
const authOf = (id: string, availableProfiles = PROFILES): RuntimeAuthView => ({
  providers: [], warnings: [],
  profile: { id, displayName: id === "default" ? "Default" : "Work", source: "default", availableProfiles },
  subscriptionSpendConsent: { kind: "available", profileId: id, usageGeneration: 0, authorityIncarnation: "test-authority", authorityRevision: 0, accounts: [] },
})

/** The real controller and view of Settings. */
async function mountSettings(profiles = PROFILES) {
  const [auth, setAuth] = createSignal<Held<RuntimeAuthView>>(currentHeld(authOf("default", profiles)))
  let harness!: ReturnType<typeof createModal>
  function App() {
    harness = createModal({ auth })
    const { modal } = harness
    modal.openSettingsModal()
    return <SettingsModal auth={auth()} view={modal.settingsView()} busy={modal.settingsBusy()} cursor={modal.settingsModalCursor()} onClose={modal.closeSettingsModal}
      onEditBlur={modal.finishSettingsEdit} onActivate={modal.activateSettingsRow} onToggle={modal.toggleSettingsOption} onSelect={modal.selectSettingsOption} />
  }
  const result = await testRender(() => <ThemeProvider mode="dark"><App /></ThemeProvider>, { width: 100, height: 44 })
  cleanups.push(() => { result.renderer.destroy() })
  const settle = async () => { await flush(); await result.renderOnce(); await result.renderOnce() }
  const lines = () => result.captureCharFrame().split("\n")
  await settle()
  return {
    ...harness, settle, lines,
    key: async (name: string, mods: { readonly ctrl?: boolean } = {}) => { harness.modals.input({ name, ...(name.length === 1 ? { raw: name } : {}), ...mods }); await settle() },
    border: () => lines().find((line) => line.includes("╭")) ?? "",
    /** Every line but the border, which alone may change. */
    body: () => lines().filter((line) => !line.includes("╭─")),
    answerAuth: async (scope: string, reading: Reading<RuntimeAuthView>) => { setAuth((held) => hold(held, scope, reading)); await settle() },
  }
}

async function askDeletion(view: Awaited<ReturnType<typeof mountSettings>>, preview: () => Promise<RuntimeAuthProfileDeletionPreview>) {
  view.query.mockImplementation(preview)
  activate(view.modal, "auth-profiles")
  await view.key("down")
  await view.key("d")
}

describe("Settings updates in place", () => {
  test("a saved value stays in its row while it is written, and the border says so", async () => {
    const view = await mountSettings()
    const write = Promise.withResolvers<never>()
    view.configDispatch.mockImplementationOnce(() => write.promise)
    activate(view.modal, "proactive-compaction-threshold")
    await view.settle()
    await view.key("escape")
    const before = view.body()
    expect(before.join("\n")).toMatch(/Auto compact at +500k/)
    await view.key("enter")
    view.modals.paste("300000")
    await view.settle()
    const editor = view.body()
    await view.key("return")
    expect(view.body()).toEqual(editor)
    expect(view.border()).toContain("Saving...")
    await view.key("tab")
    expect(view.body()).toEqual(before)
    expect(view.border()).toContain("Saving...")
    write.reject(new Error("disk unavailable"))
    await view.settle()
    expect(view.body()).toEqual(before)
    expect(view.border()).not.toContain("Saving...")
  })

  test("a half-typed value stays in its editor while another chat's profile is read or cannot be read, and is saved only for its own profile", async () => {
    const view = await mountSettings()
    activate(view.modal, COPILOT_CAP_ROW_ID)
    view.modals.paste("6")
    await view.settle()
    const editor = view.body()
    expect(editor.join("\n")).toContain("Copilot monthly credit cap (Default)")
    await view.answerAuth("another chat", { kind: "reading" })
    expect(view.body()).toEqual(editor)
    await view.answerAuth("another chat", { kind: "failed", cause: new Error("offline") })
    expect(view.body()).toEqual(editor)
    expect(view.configDispatch).not.toHaveBeenCalled()
    await view.key("return")
    expect(view.configDispatch.mock.calls.map(([command]) => command)).toMatchObject([{ target: { kind: "profile", profileId: "default" } }])
  })

  test("the question before a profile is deleted keeps every line while the deletion runs and after it fails", async () => {
    const view = await mountSettings()
    await askDeletion(view, async () => ({ kind: "automatic", source: { id: "work", displayName: "Work" }, successor: { id: "default", displayName: "Default" } }))
    await view.key("left")
    const before = view.body()
    expect(before.join("\n")).toMatch(/Cancel +> Delete/)
    const deletion = Promise.withResolvers<never>()
    view.dispatch.mockImplementationOnce(() => deletion.promise)
    await view.key("enter")
    expect(view.body()).toEqual(before)
    expect(view.border()).toContain("Deleting...")
    for (const name of ["enter", "left", "escape"]) await view.key(name)
    expect(view.body()).toEqual(before)
    expect(view.dispatch).toHaveBeenCalledTimes(1)
    deletion.reject(new Error("cleanup failed"))
    await view.settle()
    const failed = view.body()
    expect(failed).toHaveLength(before.length)
    expect(failed.flatMap((line, index) => line === before[index] ? [] : [line.replace(/[│ ]+/g, " ").trim()])).toEqual(["cleanup failed"])
  })

  test("a second question while a deletion still runs behind a closed Settings keeps the list of profiles, which takes keys", async () => {
    const view = await mountSettings()
    const preview = async () => ({ kind: "automatic", source: { id: "work", displayName: "Work" }, successor: { id: "default", displayName: "Default" } }) as const
    await askDeletion(view, preview)
    view.dispatch.mockImplementationOnce(() => new Promise<never>(() => {}))
    await view.key("left"); await view.key("enter")
    // Another surface takes the place of Settings.
    view.modals.replace(() => null)
    view.modal.openSettingsModal()
    activate(view.modal, "auth-profiles")
    await view.key("down")
    const before = view.body()
    await view.key("d")
    expect(view.body()).toEqual(before)
    await view.key("up")
    expect(view.body()).not.toEqual(before)
  })

  test("Retry of the deletion preview returns to Cancel at once, moves nothing, and a second Enter deletes nothing", async () => {
    const view = await mountSettings()
    let answer = Promise.withResolvers<RuntimeAuthProfileDeletionPreview>()
    await askDeletion(view, () => answer.promise)
    expect(view.border()).toContain("Updating...")
    const reading = view.body()
    answer.reject(new Error("offline"))
    await view.settle()
    expect(view.border()).toContain("Could not read the deletion preview: offline · ctrl+r retry")
    const places = (body: readonly string[]) => ["Delete Work?", "Cancel", "←→ choose", "╰"].map((text) => body.findIndex((line) => line.includes(text)))
    expect(places(view.body())).toEqual(places(reading))
    await view.key("left")
    answer = Promise.withResolvers()
    await view.key("enter")
    expect(view.body()).toEqual(reading)
    await view.key("left")
    expect(view.body()).toEqual(reading)
    answer.resolve({ kind: "fresh-default", source: { id: "work", displayName: "Work" } })
    await view.settle()
    expect(places(view.body())).toEqual(places(reading))
    expect(view.body().join("\n")).toMatch(/> Cancel +Delete/)
    await view.key("enter")
    expect(view.modal.settingsView().kind).toBe("list")
    expect(view.dispatch).not.toHaveBeenCalled()
  })

  test("a failed deletion preview gives its whole reason, and a late list of successors moves no line", async () => {
    const candidates = [{ id: "default", displayName: "Default" }, { id: "personal", displayName: "Personal" }]
    const view = await mountSettings([...PROFILES, candidates[1]!])
    let answer = Promise.withResolvers<RuntimeAuthProfileDeletionPreview>()
    await askDeletion(view, () => answer.promise)
    const places = () => ["Delete Work?", "Cancel", "←→ choose", "╰"].map((text) => view.lines().findIndex((line) => line.includes(text)))
    const reading = places()
    answer.reject(new Error("auth profile does not exist: work"))
    await view.settle()
    expect(places()).toEqual(reading)
    expect(view.body().join("\n")).toContain("auth profile does not exist: work")
    answer = Promise.withResolvers()
    await view.key("left")
    await view.key("enter")
    answer.resolve({ kind: "choose", source: { id: "work", displayName: "Work" }, candidates })
    await view.settle()
    expect(view.body().join("\n")).toContain("Personal")
    expect(places()).toEqual(reading)
  })

  test("ctrl+r reads the deletion preview again while the auth behind the question has failed too", async () => {
    const view = await mountSettings()
    await view.answerAuth("wanted", { kind: "failed", cause: new Error("auth offline") })
    await askDeletion(view, async () => { throw new Error("preview offline") })
    expect(view.border()).toContain("preview offline · ctrl+r retry")
    const asked = view.query.mock.calls.length
    await view.key("r", { ctrl: true })
    expect(view.query).toHaveBeenCalledTimes(asked + 1)
  })

  test("a deletion that fails after its modal closed still says why", async () => {
    const view = await mountSettings()
    await askDeletion(view, async () => ({ kind: "fresh-default", source: { id: "work", displayName: "Work" } }))
    const deletion = Promise.withResolvers<never>()
    view.dispatch.mockImplementationOnce(() => deletion.promise)
    await view.key("left")
    await view.key("enter")
    view.modals.clear()
    deletion.reject(new Error("cleanup failed"))
    await view.settle()
    expect(view.showToast).toHaveBeenCalledTimes(1)
    expect(view.showToast).toHaveBeenCalledWith({ message: "cleanup failed", variant: "error" })
  })

  test("a font installs once however often its row is pressed", async () => {
    const view = await mountSettings()
    installBundledFont.mockClear()
    const installed = Promise.withResolvers<Awaited<ReturnType<typeof installBundledFont>>>()
    installBundledFont.mockImplementationOnce(() => installed.promise)
    activate(view.modal, "font")
    await view.settle()
    expect(view.border()).toContain("Installing...")
    await view.key("enter")
    expect(installBundledFont).toHaveBeenCalledTimes(1)
    installed.reject(new Error("refused"))
    await view.settle()
    expect(view.border()).not.toContain("Installing...")
  })
})
