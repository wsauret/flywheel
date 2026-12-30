/** @jsxImportSource @opentui/solid */

import { expect, test } from "bun:test"
import { createSignal, type JSX } from "solid-js"
import { hold, IDLE, type Held } from "../../../../src/protocol/runtime/reading.js"
import type { RuntimeAuthView } from "../../../../src/protocol/auth/auth-status-protocol-types.js"
import { flattenWithCategories } from "../../../../src/tui/components/modal/select/modal-select-helpers.js"
import { ThemeProvider } from "../../../../src/tui/context/theme.js"
import { AuthModal } from "../../../../src/tui/modals/auth/auth-modal.js"
import { ProfileModal } from "../../../../src/tui/modals/auth/profile-modal.js"
import { SettingsModal } from "../../../../src/tui/modals/settings/settings-modal.js"
import { currentHeld } from "../../../helpers/current-held.js"
import { testRender } from "../../../helpers/tui-render.js"
import { createModal } from "./settings/_settings-modal-fixtures.js"

const AUTH: RuntimeAuthView = {
  providers: [], warnings: [],
  profile: { id: "work", displayName: "Work", source: "default", availableProfiles: [{ id: "work", displayName: "Work" }, { id: "home", displayName: "Home" }] },
  subscriptionSpendConsent: { kind: "available", profileId: "work", usageGeneration: 0, authorityIncarnation: "test-authority", authorityRevision: 0, accounts: [] },
}
const FAILED = { kind: "failed", cause: new Error("offline") } as const
const presentation = { value: "", cursor: 0, selection: null, preferredVisualColumn: null } as const

const surfaces: readonly [name: string, says: string, marks: readonly string[], Surface: (props: { readonly auth: Held<RuntimeAuthView> }) => JSX.Element][] = [
  ["Settings", "Could not read the active profile: offline · ctrl+r retry", ["search all settings", "Accounts & models"], (props) => {
    const { modal } = createModal({ auth: () => props.auth })
    modal.openSettingsModal()
    return <SettingsModal auth={props.auth} view={modal.settingsView()} cursor={modal.settingsModalCursor()} onClose={() => {}} onActivate={() => {}} onToggle={() => {}} onSelect={() => {}} />
  }],
  ["Authentication", "Could not read authentication: offline · ctrl+r retry", ["OpenAI"], (props) =>
    <AuthModal auth={props.auth} view={{ kind: "list" }} rows={[{ kind: "heading", label: "OpenAI" }]} cursor={0} inputPresentation={presentation} onSelect={() => {}} onClose={() => {}} onAnswerLoginQuestion={() => {}} />],
  // Its frame is too narrow for more than the reason.
  ["the profile picker", "offline · ctrl+r retry", ["Work", "Home"], (props) =>
    <ProfileModal auth={props.auth} result={flattenWithCategories(["Work", "Home"].map((id) => ({ id, title: id, value: id })), false)} cursor={0} current="Work" onClose={() => {}} onRowClick={() => {}} />],
]

test.each(surfaces)("%s says in its border why another chat's profile could not be read, and moves nothing", async (_name, says, marks, Surface) => {
  const [auth, setAuth] = createSignal<Held<RuntimeAuthView>>(currentHeld(AUTH))
  const result = await testRender(() => <ThemeProvider mode="dark"><Surface auth={auth()} /></ThemeProvider>, { width: 100, height: 44 })
  try {
    await result.renderOnce()
    const lines = () => result.captureCharFrame().split("\n")
    const places = () => ["╭", "╰", ...marks].map((mark) => lines().findIndex((line) => line.includes(mark)))
    const before = places()
    expect(before).not.toContain(-1)
    setAuth((held) => hold<RuntimeAuthView>(held, "another chat", FAILED))
    await result.renderOnce()
    await result.renderOnce()
    expect(auth().kind).toBe("failed")
    expect(places()).toEqual(before)
    expect(lines()[before[0]!]).toContain(says)
    setAuth(() => hold<RuntimeAuthView>(IDLE, "another chat", { kind: "reading" }))
    await result.renderOnce()
    expect(places()).toEqual(before)
    expect(lines()[before[0]!]).toContain("Updating...")
  } finally { result.renderer.destroy() }
})
