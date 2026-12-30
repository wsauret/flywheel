/** @jsxImportSource @opentui/solid */

import { afterEach, describe, expect, test } from "bun:test"
import { ScrollBoxRenderable, type Renderable } from "@opentui/core"
import { createSignal } from "solid-js"
import type { RuntimeAuthProfileDeletionPreview } from "../../../../../src/protocol/auth/auth-profile-selection-protocol-types.js"
import type { AuthProviderStatus, RuntimeAuthView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import type { ProviderModelRow, ProviderModelView } from "../../../../../src/protocol/auth/provider-model-preference-protocol-types.js"
import type { SubscriptionSpendConsentView } from "../../../../../src/protocol/auth/subscription-spend-consent-protocol-types.js"
import { hold, type Held, type Reading } from "../../../../../src/protocol/runtime/reading.js"
import { SERVER_COPY } from "../../../../../src/protocol/client/auth/server-copy.js"
import { ThemeProvider } from "../../../../../src/tui/context/theme.js"
import flywheelTheme from "../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../src/tui/context/theme/resolve.js"
import type { AuthModalHook } from "../../../../../src/tui/hooks/overlays/modals/auth/auth-modal-types.js"
import type { createModalStack } from "../../../../../src/tui/components/modal-stack.js"
import type { AuthView, ServerDialog } from "../../../../../src/tui/modals/auth/auth-modal-options.js"
import { AuthModal } from "../../../../../src/tui/modals/auth/auth-modal.js"
import { currentHeld } from "../../../../helpers/current-held.js"
import { testRender } from "../../../../helpers/tui-render.js"
import { createModal as createModelModal, settle as settleTurns } from "./_auth-modal-model-harness.js"
import { providerModelView } from "./_auth-modal-model-fixtures.js"
import { createModal } from "./auth-modal-test-harness.js"

type Consent = Extract<SubscriptionSpendConsentView, { kind: "available" }>

const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

const PROFILE = { id: "default", displayName: "Default", source: "default", availableProfiles: [{ id: "default", displayName: "Default" }, { id: "work", displayName: "Work" }] } as const
const status = (providerId: string, displayName: string, statusRank: number, rest: Partial<AuthProviderStatus> = {}): AuthProviderStatus =>
  ({ providerId, kind: "singleton", source: "stored_key", expired: false, modelCapable: true, loginMethod: "api-key", statusRank, group: "model", displayName, accounts: [], ...rest })
const chatgpt = (...ids: readonly string[]) => status("chatgpt", "ChatGPT Subscription", 5, {
  kind: "subscription", source: ids.length ? "oauth" : "unconfigured", loginMethod: "browser-auth",
  accounts: ids.map((id) => ({ instanceId: id, accountCorrelationId: id, identity: `${id}@example.com`, displayLabel: `${id}@example.com`, expired: false, source: "oauth" as const })),
})
const NO_CONSENT: Consent = { kind: "available", profileId: "default", usageGeneration: 0, authorityIncarnation: "test-authority", authorityRevision: 0, accounts: [] }
const authOf = (providers: readonly AuthProviderStatus[], subscriptionSpendConsent: Consent = NO_CONSENT): RuntimeAuthView => ({ providers, warnings: [], authFilePath: "/scratch/auth.json", profile: PROFILE, subscriptionSpendConsent })
const KEYED = [status("anthropic_api", "Anthropic API Key", 10), status("openai_api", "OpenAI API Key", 20), status("openrouter", "OpenRouter API Key", 40, { freeRoutes: { enabled: false, eligibilityRevision: 7 } })]
const UNCONNECTED = ["Exa", "Google", "Groq", "Mistral", "Together", "Fireworks", "Cerebras", "DeepInfra", "Moonshot", "Perplexity"].map((name, index) => status(name.toLowerCase(), name, 60 + index, { source: "unconfigured" }))

const descendants = (node: Renderable): Renderable[] => [node, ...node.getChildren().flatMap(descendants)]

/** Draws the modal of the real controller that `create` makes. */
async function mount<Harness extends { readonly modal: AuthModalHook; readonly modals: ReturnType<typeof createModalStack> }>(create: () => Harness, height = 40, width = 80) {
  let harness!: Harness
  function App() {
    harness = create()
    const { modal } = harness
    return <AuthModal view={modal.authView()} auth={modal.auth()} busy={modal.authBusy()} working={modal.authWorking()} disconnect={modal.disconnectConfirmation()} serverDialog={modal.serverDialog()}
      rows={modal.authRows()} cursor={modal.authModalCursor()} navigationRevision={modal.authNavigationRevision()} inputPresentation={modal.authInputPresentation()} consent={modal.subscriptionSpendConsent.state}
      onClose={modal.closeAuthModal} onSelect={modal.selectProvider} onSelectModel={modal.selectProviderModel} onToggleConsent={modal.subscriptionSpendConsent.toggle} onToggleFreeRoutes={modal.toggleFreeRoutes}
      onRecheckModels={modal.recheckProviderModels} onToggleAutoEnable={modal.toggleAutoEnable} onOpenModels={modal.openAccountModels} onRetryModels={modal.retryProviderModels}
      onConfirmDisconnect={modal.confirmDisconnect} onCancelDisconnect={modal.cancelDisconnect} onConfirmServerRemove={modal.confirmServerRemove} onLeaveServerDialog={modal.leaveServerDialog}
      onAnswerLoginQuestion={modal.answerLoginQuestion} onAnswerLoginConfirmation={modal.answerLoginConfirmation} />
  }
  const result = await testRender(() => <ThemeProvider mode="dark"><App /></ThemeProvider>, { width, height })
  cleanups.push(() => { result.renderer.destroy() })
  const settle = async () => { await settleTurns(); await result.renderOnce(); await settleTurns(); await result.renderOnce() }
  const lines = () => result.captureCharFrame().split("\n")
  const at = (text: string) => lines().findIndex((line) => line.includes(text))
  await settle()
  return {
    ...harness, settle, lines, at,
    key: async (...names: readonly string[]) => { for (const name of names) { harness.modals.input({ name, ...(name.length === 1 ? { raw: name } : {}), sequence: name === "space" ? " " : name }); await settle() } },
    click: async (text: string) => { const y = at(text); await result.mockMouse.click(lines()[y]!.indexOf(text), y); await settle() },
    clickLine: async (y: number) => { await result.mockMouse.click(20, y); await settle() },
    border: () => lines().find((line) => line.includes("╭")) ?? "",
    /** Every line but the border, which alone may change, and without the scrollbar, whose size follows the list. */
    body: () => lines().filter((line) => !line.trim().startsWith("╭")).map((line) => line.replace(/[█▀▄]/g, " ")),
    /** Where the frame starts and ends, and where each of `marks` is. */
    places: (...marks: readonly string[]) => ["╭", "x  │", ...marks].map(at).concat(lines().findLastIndex((line) => line.includes("╰"))),
    highlighted: () => lines().find((line) => /│\s+> /.test(line))?.replace(/[│ ]+/g, " ").trim() ?? "",
    /** Whether every word of the line that holds `text` is drawn as one that waits. */
    muted: (text: string) => {
      const spans = result.captureSpans().lines[at(text)]!.spans.filter((span) => /[a-z]/i.test(span.text))
      return spans.every((span) => span.fg.equals(resolveTheme(flywheelTheme, "dark").textMuted))
    },
    scroll: () => descendants(result.renderer.root).find((node) => node instanceof ScrollBoxRenderable)!,
  }
}

async function mountAuth(initial: RuntimeAuthView, height?: number, width?: number) {
  const [auth, setAuth] = createSignal<Held<RuntimeAuthView>>(currentHeld(initial))
  const view = await mount(() => createModal("default", undefined, { auth }), height, width)
  view.modal.openAuthModal()
  await view.settle()
  return {
    ...view,
    publish: async (next: RuntimeAuthView) => { setAuth(currentHeld(next)); await view.settle() },
    answer: async (scope: string, reading: Reading<RuntimeAuthView>) => { setAuth((held) => hold(held, scope, reading)); await view.settle() },
  }
}

describe("the provider list updates in place", () => {
  test("a scrolled list keeps its lines when accounts arrive above them", async () => {
    const view = await mountAuth(authOf([chatgpt("a", "b"), ...KEYED, ...UNCONNECTED]), 20)
    for (let step = 0; step < 9; step++) await view.key("down")
    view.scroll().scrollTo(8)
    await view.settle()
    const before = view.body()
    expect(before.join("\n")).not.toContain("b@example.com")
    await view.publish(authOf([chatgpt("a", "b", "c", "d", "e"), ...KEYED, ...UNCONNECTED]))
    expect(view.body()).toEqual(before)
  })

  test("Back from a model list returns to the provider that it is about, also after a row above it left", async () => {
    const view = await mountAuth(authOf(KEYED))
    view.queries["provider_models.query"].mockImplementation(async ({ target }) => ({ ...providerModelView, target }))
    view.modal.focusProvider("openai_api")
    await view.settle()
    await view.key("enter", "enter")
    expect(view.modal.authView().kind).toBe("provider-models")
    await view.publish(authOf(KEYED.slice(1)))
    await view.key("left")
    expect(view.highlighted()).toContain("OpenAI API Key")
  })

  test("an action key after the highlighted provider left only confirms the row that took its place", async () => {
    const view = await mountAuth(authOf(KEYED))
    view.modal.focusProvider("openai_api")
    await view.publish(authOf([KEYED[0]!, KEYED[2]!]))
    expect(view.highlighted()).toContain("OpenRouter")
    for (const key of ["d", "r", "enter"]) {
      await view.publish(authOf(KEYED))
      view.modal.focusProvider("openai_api")
      await view.publish(authOf([KEYED[0]!, KEYED[2]!]))
      await view.key(key)
      expect(view.modal.disconnectConfirmation()).toBeUndefined()
      expect(view.modal.authView().kind).toBe("list")
    }
    await view.key("d")
    expect(view.modal.disconnectConfirmation()?.option.id).toBe("openrouter")
  })

  test("an account that leaves the picker of Available models gives its highlight to a neighbour, which Enter only confirms", async () => {
    const view = await mountAuth(authOf([chatgpt("a", "b", "c")]))
    view.modal.openAvailableModels()
    await view.settle()
    await view.key("down")
    expect(view.highlighted()).toContain("b@example.com")
    await view.publish(authOf([chatgpt("a", "c")]))
    expect(view.highlighted()).toContain("c@example.com")
    await view.key("enter")
    expect(view.modal.authView().kind).toBe("model-accounts")
    await view.key("enter")
    expect(view.modal.authView()).toMatchObject({ kind: "provider-models", target: { accountCorrelationId: "c" } })
  })
})

describe("a control of Authentication stays while its action runs", () => {
  test("Add server keeps its field, its refusal and its height while the server is checked again", async () => {
    const view = await mountAuth(authOf(KEYED))
    let answer = Promise.withResolvers<{ ok: false; error: string }>()
    view.runtime["auth.server.add"].mockImplementation(() => answer.promise)
    view.modal.selectProvider(view.modal.authRows().length - 1)
    await view.settle()
    view.modals.paste("http://box:1")
    await view.settle()
    const ready = view.places("http://box:1")
    await view.key("return")
    expect(view.places("http://box:1")).toEqual(ready)
    expect(view.border()).toContain(SERVER_COPY.checking)
    answer.resolve({ ok: false, error: "Could not connect." })
    await view.settle()
    expect(view.places("http://box:1")).toEqual(ready)
    const refused = view.places("http://box:1", "Could not connect.")
    answer = Promise.withResolvers()
    await view.key("return", "return")
    expect(view.places("http://box:1", "Could not connect.")).toEqual(refused)
    expect(view.sent("auth.server.add")).toHaveLength(2)
  })

  test("the question before a profile is deleted keeps every line while the deletion runs", async () => {
    const view = await mountAuth(authOf(KEYED))
    view.queries.authProfileDeletionPreview.mockImplementation(async () => ({ kind: "automatic", source: { id: "default", displayName: "Default" }, successor: { id: "work", displayName: "Work" } }))
    const deletion = Promise.withResolvers<never>()
    view.runtime["auth.profile.delete"].mockImplementationOnce(() => deletion.promise)
    await view.key("up", "d", "right")
    const before = view.body()
    expect(before.join("\n")).toContain("> Delete")
    await view.key("enter")
    expect(view.body()).toEqual(before)
    expect(view.border()).toContain("Deleting...")
    view.modal.closeAuthModal()
    expect(view.modals.stack).toHaveLength(1)
    await view.key("enter", "left", "escape")
    expect(view.body()).toEqual(before)
    expect(view.sent("auth.profile.delete")).toHaveLength(1)
    deletion.reject(new Error("cleanup failed"))
    await view.settle()
    expect(view.body().filter((line, index) => line !== before[index]).map((line) => line.replace(/[│ ]+/g, " ").trim())).toEqual(["cleanup failed"])
  })

  const others = (count: number) => ["Work", "Personal", "Client"].slice(0, count).map((displayName) => ({ id: displayName.toLowerCase(), displayName }))
  const source = { id: "default", displayName: "Default" }
  const previews: readonly [answer: RuntimeAuthProfileDeletionPreview["kind"], preview: RuntimeAuthProfileDeletionPreview, others: number][] = [
    ["fresh-default", { kind: "fresh-default", source }, 0],
    ["automatic", { kind: "automatic", source, successor: others(1)[0]! }, 1],
    ["choose", { kind: "choose", source, candidates: others(3) }, 3],
  ]
  test.each(previews)("the question before a profile is deleted keeps its lines when a late %s preview fails and then answers", async (_kind, preview, count) => {
    const auth = authOf(KEYED)
    const view = await mountAuth({ ...auth, profile: { ...auth.profile, availableProfiles: [source, ...others(count)] } }, 40, 120)
    let answer = Promise.withResolvers<RuntimeAuthProfileDeletionPreview>()
    view.queries.authProfileDeletionPreview.mockImplementation(() => answer.promise)
    await view.key("up", "d")
    const places = () => view.places("Cancel", "←→ choose")
    const reading = places()
    answer.reject(new Error("cannot delete the environment-selected auth profile; unset FLYWHEEL_AUTH_PROFILE and try again"))
    await view.settle()
    expect(places()).toEqual(reading)
    expect(view.lines().join(" ").replace(/[│\s]+/g, " ")).toContain("cannot delete the environment-selected auth profile; unset FLYWHEEL_AUTH_PROFILE and try again")
    answer = Promise.withResolvers()
    await view.key("right", "enter")
    expect(places()).toEqual(reading)
    answer.resolve(preview)
    await view.settle()
    expect(places()).toEqual(reading)
    if (preview.kind === "choose") expect(view.at("Client")).toBeGreaterThan(0)
  })

  test("ctrl+r reads the deletion preview again while the auth behind the question has failed too", async () => {
    const view = await mountAuth(authOf(KEYED))
    await view.answer("wanted", { kind: "failed", cause: new Error("auth offline") })
    view.queries.authProfileDeletionPreview.mockImplementation(async () => { throw new Error("preview offline") })
    await view.key("up", "d")
    expect(view.border()).toContain("preview offline · ctrl+r retry")
    view.modals.input({ name: "r", ctrl: true })
    await view.settle()
    expect(view.queries.authProfileDeletionPreview).toHaveBeenCalledTimes(2)
  })

  const consent = (decision: "accepted" | "declined"): Consent => ({ ...NO_CONSENT, accounts: [{
    accountCorrelationId: "a", providerId: "chatgpt", providerDisplayName: "ChatGPT", label: "Personal", plan: "Plus", tier: "Pro", providerStatus: "ok",
    modes: [
      { mode: "prepaid", envelopeId: "prepaid", evidence: { kind: "prepaid", availability: "funded" }, decision },
      { mode: "automatic", envelopeId: "automatic", evidence: { kind: "automatic-billing", enablement: "enabled" }, decision: "declined" },
    ],
  }] })
  async function openPaidUse() {
    const view = await mountAuth(authOf([chatgpt("a")], consent("accepted")))
    view.modal.focusProvider("chatgpt")
    await view.key("enter", "down", "down")
    expect(view.highlighted()).toContain("[ ] Allow automatic billing")
    return view
  }

  test.each([["reconnect", ["r"]], ["add an account", ["a"]], ["disconnect", ["d", "y"]]] as const)("the paid-use rows stay and refuse a press while the request to %s runs", async (_name, keys) => {
    const view = await openPaidUse()
    const answer = Promise.withResolvers<never>()
    view.runtime["auth.login"].mockImplementation(() => answer.promise)
    view.runtime["auth.account.disconnect"].mockImplementation(() => answer.promise)
    const before = view.body()
    const controls = ["Use prepaid credits", "Allow automatic billing", "Available models enter"]
    expect(controls.map(view.muted)).toEqual([false, false, false])
    await view.key(...keys)
    expect(view.body()).toEqual(before)
    expect(view.border()).toMatch(/(Connecting|Disconnecting)\.\.\./)
    expect(controls.map(view.muted)).toEqual([true, true, true])
    await view.key("space", ...keys, "f", "n")
    await view.click("Allow automatic billing")
    expect(view.body()).toEqual(before)
    expect(view.dispatch.mock.calls.map(([request]) => request.type)).toEqual([keys[0] === "d" ? "auth.account.disconnect" : "auth.login"])
    if (keys[0] !== "d") return
    answer.reject(new Error("refused"))
    await view.settle()
    expect(view.body()).toEqual(before)
    expect(view.showToast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("disconnect failed: refused") }))
    await view.key("space")
    expect(view.sent("subscription_spend_consent.save")).toHaveLength(1)
  })

  test("moving over the paid-use rows, saving one and a refused save move no line", async () => {
    const view = await openPaidUse()
    const save = Promise.withResolvers<{ kind: "storage-failure" }>()
    view.runtime["subscription_spend_consent.save"].mockImplementation(() => save.promise)
    const marks = ["Paid use in Flywheel", "Use prepaid credits", "Allow automatic billing", "Available models enter"]
    const before = view.places(...marks)
    await view.key("up", "up")
    expect(view.places(...marks)).toEqual(before)
    await view.key("down", "down")
    const body = view.body()
    await view.key("space")
    expect(view.body()).toEqual(body)
    expect(view.border()).toContain("Saving...")
    save.resolve({ kind: "storage-failure" })
    await view.settle()
    expect(view.places(...marks)).toEqual(before)
    expect(view.at("Could not save subscription consent.")).toBe(view.at("Allow automatic billing") + 1)
  })
})

interface Page { readonly view: AuthView; readonly serverDialog?: ServerDialog }
const PROMPT = { kind: "login-prompt", providerId: "github_copilot", label: "Copilot", prompt: { message: "Enterprise domain" } } as const
const REPLACE = { kind: "login-confirmation", providerId: "chatgpt", label: "ChatGPT", message: "Replace the free account?", choice: "replace" } as const
const REMOVE = { kind: "remove", server: { id: "corp", section: "custom_providers" }, label: "Corp", removing: false } as const
const sentAnswers: readonly [name: string, before: Page, during: Page, words: string][] = [
  ["a login question", { view: PROMPT }, { view: { ...PROMPT, submitted: true } }, "Connecting..."],
  ["the question before a free plan is replaced", { view: REPLACE }, { view: { ...REPLACE, submitting: true } }, "Replacing the free-plan account…"],
  ["the question before a server is removed", { view: { kind: "list" }, serverDialog: REMOVE }, { view: { kind: "list" }, serverDialog: { ...REMOVE, removing: true } }, "Removing..."],
]
test.each(sentAnswers)("%s keeps every line while its answer is sent", async (_name, before, during, words) => {
  const [page, setPage] = createSignal(before)
  const pressed: string[] = []
  const press = () => { pressed.push("press") }
  const result = await testRender(() => <ThemeProvider mode="dark"><AuthModal view={page().view} serverDialog={page().serverDialog} rows={[]} cursor={0} inputPresentation={{ value: "typed", cursor: 5, selection: null, preferredVisualColumn: null }}
    onClose={() => {}} onSelect={() => {}} onAnswerLoginQuestion={() => {}} onAnswerLoginConfirmation={press} onConfirmServerRemove={press} onLeaveServerDialog={press} /></ThemeProvider>, { width: 80, height: 24 })
  cleanups.push(() => { result.renderer.destroy() })
  const lines = () => result.captureCharFrame().split("\n")
  // Only the highlight and the key hints, which name keys that wait, may change below the border.
  const places = () => lines().slice(1).map((line) => /choose|enter answer|esc /.test(line) && !line.includes("esc  ") ? "" : line.replace("> ", "").replace(/\s+/g, " ")).map((line) => line.replace(/^│ │$/, ""))
  await result.renderOnce()
  const idle = places()
  setPage(during)
  await result.renderOnce()
  expect(places()).toEqual(idle)
  expect(lines()[0]).toContain(words)
  for (const button of ["Replace ", "Remove ", "Cancel"]) {
    const y = lines().findLastIndex((line) => line.includes(button))
    if (y > 2) await result.mockMouse.click(lines()[y]!.indexOf(button), y)
  }
  expect(pressed).toEqual([])
})

describe("a late answer never opens a page", () => {
  test.each(["save", "saved"] as const)("a failed free-route %s changes nothing after the person left", async (phase) => {
    const view = await mountAuth(authOf([...KEYED, ...UNCONNECTED]))
    const failed = Promise.withResolvers<never>()
    const reread = Promise.withResolvers<never>()
    view.runtime["provider_free_routes.set"].mockImplementation(() => failed.promise)
    view.queries["provider_models.query"].mockImplementation(() => reread.promise)
    view.modal.focusProvider("openrouter")
    await view.key("enter", "f")
    if (phase === "saved") { failed.reject(new Error("refused")); await view.settle() }
    await view.key("left")
    view.modal.focusProvider("exa")
    await view.key("enter")
    view.modals.paste("abc")
    await view.settle()
    const typing = view.lines()
    expect(view.modal.authView().kind).toBe("api-key-input")
    failed.reject(new Error("refused"))
    reread.reject(new Error("offline"))
    await view.settle()
    expect(view.lines()).toEqual(typing)
    expect(view.showToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error", message: expect.stringContaining("Free-route preference could not be saved") }))
  })

  test("a failed free-route save keeps what was published meanwhile and every line", async () => {
    const view = await mountAuth(authOf(KEYED))
    const reread = Promise.withResolvers<never>()
    view.runtime["provider_free_routes.set"].mockImplementation(async () => { throw new Error("refused") })
    view.queries["provider_models.query"].mockImplementation(() => reread.promise)
    view.modal.focusProvider("openrouter")
    await view.key("enter")
    const before = view.body()
    await view.key("f")
    expect(view.body()).toEqual(before)
    expect(view.border()).toContain("Saving...")
    await view.publish(authOf([...KEYED.slice(0, 2), { ...KEYED[2]!, displayName: "OpenRouter NEWER" }]))
    reread.reject(new Error("offline"))
    await view.settle()
    expect(view.lines().join("\n")).toContain("OpenRouter NEWER")
    expect(view.lines().join("\n")).toContain("Free-route preference could not be saved")
    expect(view.at("Include and prefer free routes")).toBe(before.findIndex((line) => line.includes("Include and prefer free routes")) + 1)
    expect(view.lines().findLastIndex((line) => line.includes("╰"))).toBe(before.findLastIndex((line) => line.includes("╰")) + 1)
  })

  test.each(["saved", "refused"] as const)("a free-route change that is %s while another chat's auth is read settles its page", async (outcome) => {
    const view = await mountAuth(authOf(KEYED))
    const save = Promise.withResolvers<ProviderModelView>()
    view.runtime["provider_free_routes.set"].mockImplementation(() => save.promise)
    view.queries["provider_models.query"].mockImplementation(async () => { throw new Error("offline") })
    view.modal.focusProvider("openrouter")
    await view.key("enter", "f")
    await view.answer("another chat", { kind: "reading" })
    if (outcome === "saved") save.resolve({ ...providerModelView, eligibilityRevision: 8, freeRoutes: { enabled: true } })
    else save.reject(new Error("refused"))
    await view.settle()
    expect(view.at(outcome === "saved" ? "[x] Include and prefer" : "[ ] Include and prefer")).toBeGreaterThan(0)
    expect(view.border()).not.toContain("Saving...")
    await view.key("f")
    expect(view.sent("provider_free_routes.set")).toHaveLength(1)
    await view.answer("another chat", { kind: "ready", value: authOf(KEYED) })
    await view.key("f")
    expect(view.sent("provider_free_routes.set")).toMatchObject([{}, { queriedEligibilityRevision: outcome === "saved" ? 8 : 7, enabled: outcome !== "saved" }])
  })

  test("a page that stays for another chat's profile takes that profile's free routes, and a late save of the first profile leaves them alone", async () => {
    const view = await mountAuth(authOf(KEYED))
    const save = Promise.withResolvers<ProviderModelView>()
    view.runtime["provider_free_routes.set"].mockImplementation(() => save.promise)
    view.modal.focusProvider("openrouter")
    await view.key("enter", "f")
    const work = authOf([...KEYED.slice(0, 2), { ...KEYED[2]!, freeRoutes: { enabled: true, eligibilityRevision: 3 } }])
    await view.answer("another chat", { kind: "ready", value: { ...work, profile: { ...work.profile, id: "work", displayName: "Work" }, subscriptionSpendConsent: { ...NO_CONSENT, profileId: "work" } } })
    expect(view.at("[x] Include and prefer")).toBeGreaterThan(0)
    save.resolve({ ...providerModelView, eligibilityRevision: 8, freeRoutes: { enabled: false } })
    await view.settle()
    expect(view.at("[x] Include and prefer")).toBeGreaterThan(0)
    await view.key("f")
    expect(view.sent("provider_free_routes.set").at(-1)).toMatchObject({ queriedProfileId: "work", queriedEligibilityRevision: 3, enabled: false })
  })

  test("a refused free-route change is reported under its control, apart from the key hints", async () => {
    const view = await mountAuth(authOf(KEYED))
    view.runtime["provider_free_routes.set"].mockImplementation(async () => { throw new Error("refused") })
    view.queries["provider_models.query"].mockImplementation(async () => { throw new Error("offline") })
    view.modal.focusProvider("openrouter")
    await view.key("enter")
    const before = view.body()
    await view.key("f")
    expect(view.at("could not be saved")).toBe(view.at("Include and prefer") + 1)
    expect(view.body().filter((line, index) => line !== before[index]).map((line) => line.replace(/[│ ]+/g, " ").trim())).toEqual(["Free-route preference could not be saved"])
    expect(view.lines()[view.at("← back") - 1]).toMatch(/^│ +│$/)
  })

  test.each([["profile deletion", ["up", "d"]], ["Disconnect", ["d"]], ["Add server", ["down", "down", "enter"]]] as const)("an account page that is read late does not open behind the %s question", async (_name, keys) => {
    const consented: Consent = { ...NO_CONSENT, accounts: [{ accountCorrelationId: "a", providerId: "chatgpt", providerDisplayName: "ChatGPT", label: "a", plan: "Plus", tier: "Pro", providerStatus: "ok", modes: [] }] }
    const view = await mountAuth(authOf([chatgpt("a")], consented))
    const late = Promise.withResolvers<never>()
    view.queries.authStatusSnapshot.mockImplementation(() => late.promise)
    await view.key("enter", ...keys)
    const question = view.body()
    expect(question.join("\n")).toMatch(/Delete Default\?|Disconnect .+\?|Address|address/)
    late.reject(new Error("offline"))
    await view.settle()
    expect(view.body()).toEqual(question)
    await view.key("escape")
    expect(view.modal.authView().kind).toBe("list")
  })

  test("an account page that is read late opens only while the person waits for it, and the last choice wins", async () => {
    const consented: Consent = { ...NO_CONSENT, accounts: ["a", "b"].map((id) => ({ accountCorrelationId: id, providerId: "chatgpt", providerDisplayName: "ChatGPT", label: id, plan: "Plus", tier: "Pro", providerStatus: "ok" as const, modes: [] })) }
    const view = await mountAuth(authOf([chatgpt("a", "b"), ...KEYED], consented))
    const answers = [Promise.withResolvers<never>(), Promise.withResolvers<never>()]
    let asked = 0
    view.queries.authStatusSnapshot.mockImplementation(() => answers[asked++]!.promise)
    await view.key("enter", "down", "enter")
    expect(asked).toBe(2)
    answers[0]!.reject(new Error("offline"))
    await view.settle()
    expect(view.modal.authView().kind).toBe("list")
    view.modal.focusProvider("openai_api")
    await view.key("r")
    expect(view.modal.authView().kind).toBe("api-key-input")
    answers[1]!.reject(new Error("offline"))
    await view.settle()
    expect(view.modal.authView().kind).toBe("api-key-input")
  })
})

describe("the model list of an account updates in place", () => {
  const rows = (count: number): ProviderModelRow[] => Array.from({ length: count }, (_, index) => ({ modelId: `model-${String(index).padStart(2, "0")}`, checked: false, optInAvailable: true, configured: true }))
  async function openModels(count = 5) {
    const initial: ProviderModelView = { ...providerModelView, rows: rows(count) }
    const answers = { value: initial }
    const view = await mount(() => {
      const harness = createModelModal(() => authOf([status("anthropic_api", "Anthropic API Key", 10)]))
      harness.query.mockImplementation(async (request) => ({ ...answers.value, target: request.target }))
      return harness
    })
    const release = Promise.withResolvers<void>()
    view.query.mockImplementationOnce(async (request) => { await release.promise; return { ...answers.value, target: request.target } })
    view.modal.openAuthModal()
    view.modal.openAvailableModels()
    await view.settle()
    const frame = () => [view.at("╭"), view.at("Search models"), view.at("← back"), view.lines().findLastIndex((line) => line.includes("╰"))]
    const loading = frame()
    release.resolve()
    await view.settle()
    let revision = 7
    const publish = async () => { view.setProviderModelQueryRevision(++revision); await view.publishCatalog(); await view.settle() }
    return { ...view, answers, loading, frame, publish }
  }

  test("the frame has one height while models load, and pending checks, a refused save and a stale save move no model", async () => {
    const view = await openModels()
    expect(view.frame()).toEqual(view.loading)
    const place = () => [...view.frame(), view.at("model-00"), view.at("model-02")]
    const before = place()
    view.answers.value = { ...view.answers.value, audit: { remaining: 2, refused: 0 } }
    await view.publish()
    expect(view.lines().join("\n")).toContain("2 access checks pending")
    expect(place()).toEqual(before)
    await view.clickLine(before.at(-1)!)
    expect(view.dispatch.mock.calls.at(-1)?.[0]).toMatchObject({ type: "provider_model.set", modelId: "model-02" })
    view.failNextProviderModelMutation("disk unavailable")
    await view.key("space")
    expect(view.lines().join("\n")).toContain("disk unavailable")
    expect(place()).toEqual(before)
    view.setProviderModelQueryRows(rows(5))
    await view.key("space")
    expect(view.lines().join("\n")).not.toContain("disk unavailable")
    view.failNextProviderModelMutation("stale provider-model preference mutation")
    await view.key("space")
    await view.settle()
    expect(place()).toEqual(before)
  })

  test("a reread that fails keeps the models and says so in the border, and a model that left only confirms its neighbour", async () => {
    const view = await openModels()
    await view.key("down")
    const body = view.body()
    view.query.mockImplementationOnce(async () => { throw new Error("offline") })
    await view.publish()
    expect(view.body()).toEqual(body)
    expect(view.border()).toContain("Not updated: offline · ctrl+r retry")
    view.answers.value = { ...view.answers.value, rows: rows(5).filter(({ modelId }) => modelId !== "model-01") }
    view.modals.input({ name: "r", ctrl: true })
    await view.settle()
    expect(view.border()).not.toContain("offline")
    expect(view.highlighted()).toContain("model-02")
    await view.key("space")
    expect(view.dispatch).not.toHaveBeenCalled()
    await view.key("space")
    expect(view.dispatch.mock.calls.map(([request]) => request)).toMatchObject([{ type: "provider_model.set", modelId: "model-02" }])
  })

  test("a new connection reads the models again behind the ones on screen, and a closed list reads nothing", async () => {
    const view = await openModels()
    const body = view.body()
    const reread = Promise.withResolvers<void>()
    view.query.mockImplementationOnce(async (request) => { await reread.promise; return { ...view.answers.value, target: request.target } })
    view.lanes.open()
    await view.settle()
    expect(view.query).toHaveBeenCalledTimes(2)
    expect(view.body()).toEqual(body)
    expect(view.border()).toContain("Updating...")
    reread.resolve()
    await view.settle()
    expect(view.border()).not.toContain("Updating...")
    view.modals.clear()
    view.lanes.open()
    await view.settle()
    expect(view.query).toHaveBeenCalledTimes(2)
  })

  test("a first read that fails says why with Retry in place of the models", async () => {
    const view = await mount(() => createModelModal(() => authOf([status("anthropic_api", "Anthropic API Key", 10)])))
    view.query.mockImplementationOnce(async () => { throw new Error("offline") })
    view.modal.openAuthModal()
    view.modal.openAvailableModels()
    await view.settle()
    expect(view.lines().join("\n")).toContain("Could not read the models: offline")
    await view.click("Retry")
    expect(view.lines().join("\n")).toContain("claude-opus-4-1")
  })
})

test("another chat's auth is only drawn until its own arrives: no key or press acts on it, and the list does not move", async () => {
  const view = await mountAuth(authOf(KEYED))
  view.modal.focusProvider("openai_api")
  await view.settle()
  const before = view.body()
  await view.answer("another chat", { kind: "reading" })
  expect(view.body()).toEqual(before)
  await view.key("d", "r", "enter")
  await view.click("OpenRouter API Key")
  expect(view.body()).toEqual(before)
  expect(view.dispatch).not.toHaveBeenCalled()
  expect(view.modal.disconnectConfirmation()).toBeUndefined()
})
