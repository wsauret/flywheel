/** @jsxImportSource @opentui/solid */
import { describe, expect, it, spyOn } from "bun:test"
import type { Renderable } from "@opentui/core"
import type { RuntimeAuthView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import { hold, IDLE, READING } from "../../../../../src/protocol/runtime/reading.js"
import { RuntimeLaneLost } from "../../../../../src/protocol/client/runtime/connection-failures.js"
import { runtimeDispatch, runtimeQuery } from "../../../../helpers/runtime-dispatch.js"
import * as fixtures from "../../usage-fixtures.js"
const [{ testRender }, { createComponent }, { batch, createRoot, createSignal, For }, { ThemeProvider }, { createUsageSurface }, { createModalStack }] = await Promise.all([import("../../../../helpers/tui-render.js"), import("solid-js/web"), import("solid-js"), import("../../../../../src/tui/context/theme.js"), import("../../../../../src/tui/modules/subscription-usage/surface.js"), import("../../../../../src/tui/components/modal-stack.js")])

describe("Usage holds its content until the newer content arrives", () => {
  type AuthHeld = ReturnType<typeof hold<RuntimeAuthView>>
  type Kind = "usage.accounts" | "usage.spend" | "usage.history" | "usage.metadata"
  const tall = (source: (typeof fixtures.usageAccounts.sources)[number]) => source.kind === "subscription" && source.observation.state === "supported"
    ? { ...source, observation: { ...source.observation, metrics: Array.from({ length: 8 }, (_, index) => fixtures.usageMetric(`window_${index}`, `Window ${index}`, 0.1, index)) } } : source
  const accountsOf = (profileId: string) => ({ ...fixtures.usageAccounts, profileId, sources: fixtures.usageAccounts.sources.map(tall) })

  /** The surface on a real modal stack. A kind named by `late` answers only when the test says so. */
  async function mount(initialView: "accounts" | "spend" | "history" = "accounts", height = 24) {
    const modal = createModalStack()
    const [session, setSession] = createSignal<string | undefined>("one")
    const [auth, setAuth] = createSignal<AuthHeld>(hold<RuntimeAuthView>(IDLE, "one", { kind: "ready", value: fixtures.usageAuth("profile") }))
    const late = new Set<Kind>()
    const waiting: { kind: Kind; range: string | undefined; resolve: () => void; reject: (cause: Error) => void }[] = []
    const sent: string[] = []
    const lanes: ((lane: number) => void)[] = []
    const profileId = () => { const held = auth(); return held.kind === "ready" ? held.value.profile.id : "profile" }
    const month = { ...fixtures.usageSpend, profileId: "profile" }
    const revision = { current: 4 }
    /** What the runtime states while its ledger does not open, and which accounts no check confirmed. */
    const outage = { ledger: false, checking: false }
    const ledger = () => ({ ...(outage.ledger ? { authorityIncarnation: "unavailable", revision: 0 } : { revision: revision.current }), ...(outage.checking ? { checking: true as const } : {}) })
    const recorded = <Value,>(value: Value): Value => { if (outage.ledger) throw new Error("Usage ledger unavailable: file is not a database"); return value }
    const accounts = () => {
      const answer = accountsOf(profileId())
      const sources = answer.sources.map((source) => outage.checking && source.kind === "subscription" && "metrics" in source.observation ? { ...source, observation: { ...source.observation, checking: true as const } } : source)
      return { ...answer, ...ledger(), sources, ...(outage.ledger ? { ledgerHeldFrom: fixtures.usageNow } : {}) }
    }
    const answer = <Value,>(kind: Kind, range: string | undefined, value: () => Value): Promise<Value> => {
      if (!late.has(kind)) return Promise.resolve(value())
      const { promise, resolve, reject } = Promise.withResolvers<Value>()
      waiting.push({ kind, range, resolve: () => resolve(value()), reject })
      return promise
    }
    const host = {
      showToast: () => {}, modal, foregroundId: session, auth, onLane: (listener: (lane: number) => void) => { lanes.push(listener); return () => {} },
      client: {
        query: runtimeQuery({
          "usage.accounts": () => answer("usage.accounts", undefined, accounts),
          "usage.spend": ({ range = "Month" }) => answer("usage.spend", range, () => recorded({ ...month, profileId: profileId(), range, estimatedBilledUsd: range === "All" ? 777 : 5.85 })),
          "usage.history": ({ range }) => answer("usage.history", range, () => recorded({ ...fixtures.usageHistory, profileId: profileId(), range })),
          "usage.metadata": () => answer("usage.metadata", undefined, () => ({ ...fixtures.usageOpenResult.usage, profileId: profileId(), ...ledger(), kind: "usage.metadata" as const })),
        }),
        dispatch: runtimeDispatch({
          "usage.open": async () => { sent.push("open"); return fixtures.usageOpenResult },
          "usage.refresh": async () => { sent.push("refresh"); return fixtures.usageRefreshResult },
          "usage.apply_reset": async () => { sent.push("reset"); return { kind: "reset" } },
        }),
      },
    }
    using interval = spyOn(globalThis, "setInterval")
    const dispose = createRoot((release) => { createUsageSurface(host, initialView)(); return release })
    const [check] = interval.mock.calls.flatMap(([fire, ms]) => ms === 2_000 && typeof fire === "function" ? [fire] : [])
    const result = await testRender(() => createComponent(ThemeProvider, { mode: "dark", get children() {
      return createComponent(For, { get each() { return modal.stack.slice(-1) }, children: (entry: (typeof modal.stack)[number]) => typeof entry.element === "function" ? entry.element() : entry.element })
    } }), { width: 120, height })
    const settle = async () => { for (let turn = 0; turn < 3; turn++) { await new Promise<void>((resolve) => { setImmediate(resolve) }); await result.renderOnce() } }
    await settle()
    const lines = () => result.captureCharFrame().split("\n")
    const arriveAuth = async (id: string, value: RuntimeAuthView) => { setAuth((held) => hold(held, id, { kind: "ready", value })); await settle() }
    /** The rows below the tabs and above the footer. */
    const body = () => { const from = lines().findIndex((line) => line.includes("Accounts")); return lines().slice(from + 1, from + 1 + 11).join("\n") }
    const nodes = (node: Renderable = result.renderer.root): Renderable[] => [node, ...node.getChildren().flatMap((child) => nodes(child))]
    return {
      result, modal, late, waiting, sent, revision, outage, settle, body, nodes,
      frame: () => result.captureCharFrame(),
      line: (text: string) => lines().findIndex((line) => line.includes(text)),
      height: () => lines().filter((line) => line.includes("│")).length,
      press: async (...names: string[]) => { for (const name of names) modal.input({ name }); await settle() },
      check: async () => { check?.(); await settle() },
      reconnect: async () => { for (const lane of lanes) lane(2); await settle() },
      /** Another chat comes to the front, and its auth is still being read. */
      leave: async (id: string) => { batch(() => { setSession(id); setAuth((held) => hold(held, id, READING)) }); await settle() },
      arrive: (id: string, profile: string) => arriveAuth(id, fixtures.usageAuth(profile)), arriveAuth,
      [Symbol.dispose]() { modal.clear(); dispose(); result.renderer.destroy() },
    }
  }

  it("keeps the previous tab's content through the first visit to a tab, and the tab moves at once", async () => {
    using usage = await mount()
    const [before, height] = [usage.body(), usage.height()]
    const footer = usage.line("esc close")
    expect(usage.frame()).toContain("↑↓ account · pgup/pgdn scroll · tab view · r refresh · esc close")
    usage.late.add("usage.spend")
    await usage.press("s")
    // The footer keeps its line and names only the keys that work.
    expect(usage.line("esc close")).toBe(footer)
    expect(usage.frame()).toMatch(/│ +tab view · r refresh · esc close +│/)
    expect(usage.frame()).toContain("Accounts  [Spend]  History")
    expect(usage.body()).toBe(before)
    expect(usage.frame()).toContain("Refreshing...")
    // The rows of the left tab take no key.
    await usage.press("down", "return", "right")
    expect(usage.body()).toBe(before)
    expect(usage.frame()).not.toContain("Keep reset")
    expect(usage.waiting.map(({ range }) => range)).toEqual(["Month"])
    // A second choice drops the first answer.
    usage.late.add("usage.history")
    await usage.press("h")
    usage.waiting[0]?.resolve(); await usage.settle()
    expect(usage.body()).toBe(before)
    usage.waiting[1]?.resolve(); await usage.settle()
    expect(usage.body()).toContain("Use over time")
    expect(usage.height()).toBe(height)
    expect(usage.line("esc close")).toBe(footer)
    expect(usage.frame()).toContain("←→ range")
  })

  it("names no key for the accounts of another chat's Spend rows until this chat's rows arrive", async () => {
    using usage = await mount("spend")
    expect(usage.frame()).toContain("enter open account")
    usage.late.add("usage.spend")
    await usage.leave("two")
    await usage.arrive("two", "other")
    expect(usage.frame()).toContain("↑↓ select · ←→ range · tab view")
    await usage.press("return")
    expect(usage.frame()).toContain("Accounts  [Spend]  History")
    for (const { resolve } of usage.waiting) resolve()
    await usage.settle()
    expect(usage.frame()).toContain("enter open account")
  })

  it("says why the first visit to a tab failed, and Retry reads it again", async () => {
    using usage = await mount()
    usage.late.add("usage.spend")
    await usage.press("s")
    usage.waiting[0]?.reject(new Error("ledger is locked")); await usage.settle()
    expect(usage.body()).toContain("ledger is locked")
    expect(usage.body()).not.toContain("Window 0")
    usage.late.clear()
    await usage.press("r")
    expect(usage.body()).toContain("$5.85")
  })

  it("returns to a tab at the row and the scroll that the person left", async () => {
    using usage = await mount("accounts", 18)
    await usage.press("pagedown")
    const accounts = usage.body()
    expect(accounts).not.toContain("Window 0")
    await usage.press("s")
    await usage.press("down", "down", "down", "down", "down", "down", "down")
    const spend = usage.body()
    expect(spend).toMatch(/> +legacy /)
    usage.late.add("usage.accounts"); usage.late.add("usage.spend")
    await usage.press("a")
    expect(usage.body()).toBe(accounts)
    await usage.press("h", "s")
    expect(usage.body()).toBe(spend)
  })

  it.each(["another profile", "another chat"])("keeps every node while %s is read, and nothing acts on the old accounts", async (change) => {
    using usage = await mount("accounts", 18)
    await usage.press("pagedown")
    const [before, nodes] = [usage.body(), usage.nodes()]
    usage.late.add("usage.accounts"); usage.sent.length = 0
    if (change === "another chat") await usage.leave("two")
    await usage.arrive(change === "another chat" ? "two" : "one", "other")
    expect(usage.body()).toBe(before)
    expect(usage.nodes().filter((node) => nodes.includes(node))).toHaveLength(nodes.length)
    expect(usage.sent).toEqual(["open"])
    await usage.press("return", "return")
    expect(usage.frame()).not.toContain("Keep reset")
    expect(usage.sent).toEqual(["open"])
    for (const { resolve } of usage.waiting) resolve()
    await usage.settle()
    expect(usage.body()).toBe(before)
    expect(usage.nodes().filter((node) => nodes.includes(node))).toHaveLength(nodes.length)
    await usage.press("return")
    expect(usage.frame()).toContain("Keep reset")
  })

  it("keeps the paid-use words of the accounts on screen until the other profile's accounts arrive", async () => {
    using usage = await mount()
    const allowed: RuntimeAuthView = { ...fixtures.usageAuth("profile"), subscriptionSpendConsent: { kind: "available", profileId: "profile", usageGeneration: 0, authorityIncarnation: "test", authorityRevision: 0, accounts: [{ providerId: "chatgpt", accountCorrelationId: "chatgpt:work", label: "ChatGPT Work", providerDisplayName: "ChatGPT", providerStatus: "ok", modes: [{ mode: "prepaid", envelopeId: "prepaid", evidence: { kind: "prepaid", availability: "funded" }, decision: "accepted" }] }] } }
    await usage.arriveAuth("one", allowed)
    expect(usage.body()).toContain("Paid use allowed")
    const before = usage.body()
    usage.late.add("usage.accounts")
    await usage.arrive("one", "other")
    expect(usage.body()).toBe(before)
    for (const { resolve } of usage.waiting) resolve()
    await usage.settle()
    expect(usage.body()).not.toContain("Paid use allowed")
  })

  it.each(["ledger", "checking"] as const)("marks accounts that the runtime holds (%s), keeps their rows, and offers no reset until they are confirmed", async (reason) => {
    using usage = await mount()
    const [before, button] = [usage.body(), usage.line("Apply reset")]
    usage.outage[reason] = true
    await usage.check()
    expect(usage.body()).toBe(before)
    expect(usage.line("Apply reset")).toBe(button)
    expect(usage.frame()).toMatch(/As of .* · update delayed/)
    await usage.press("return")
    expect(usage.frame()).not.toContain("Keep reset")
    // The end of an outage or of a check that recorded nothing leaves the revision as it was.
    usage.outage[reason] = false
    await usage.check()
    expect(usage.frame()).not.toContain("update delayed")
    await usage.press("return")
    expect(usage.frame()).toContain("Keep reset")
  })

  it.each(["spend", "history"] as const)("says why %s cannot be read on its first open, and reads it when the ledger is back", async (view) => {
    using usage = await mount()
    usage.outage.ledger = true
    await usage.press(view === "spend" ? "s" : "h")
    expect(usage.body()).toContain("Usage ledger unavailable: file is not a database")
    usage.late.add(`usage.${view}`)
    await usage.check()
    expect(usage.waiting).toHaveLength(0)
    usage.outage.ledger = false
    await usage.check()
    expect(usage.waiting).toHaveLength(1)
    usage.waiting[0]?.resolve(); await usage.settle()
    expect(usage.body()).toContain(view === "spend" ? "$5.85" : "Use over time")
    expect(usage.frame()).not.toContain("Could not read usage")
    expect(usage.frame()).not.toContain("delayed")
  })

  it("dismisses the review of another profile's reset and removes its accounts when the new ones cannot be read", async () => {
    using usage = await mount()
    await usage.press("return")
    expect(usage.frame()).toContain("Keep reset")
    usage.late.add("usage.accounts")
    await usage.arrive("one", "other")
    expect(usage.frame()).not.toContain("Keep reset")
    expect(usage.body()).toContain("Window 0")
    for (const { reject } of usage.waiting) reject(new Error("ledger is locked"))
    await usage.settle()
    expect(usage.body()).toContain("ledger is locked")
    expect(usage.body()).not.toContain("Window 0")
  })

  it.each([["spend", "Month", "All"], ["history", "24h", "7d"]] as const)("keeps the %s numbers under their own range when another range fails, and the next connection reads it after a lost one", async (view, shown, chosen) => {
    using usage = await mount(view)
    const before = usage.body()
    usage.late.add(`usage.${view}`)
    await usage.press("right")
    expect(usage.frame()).toContain(`[${chosen}]`)
    usage.waiting.at(-1)?.reject(new Error("ledger is locked")); await usage.settle()
    expect(usage.body()).toBe(before)
    expect(usage.frame()).toContain("refresh failed")
    // A moving ledger does not read it again: the range would jump and the reason would leave and return.
    const reads = usage.waiting.length
    await usage.check()
    usage.revision.current += 1
    await usage.check()
    usage.revision.current -= 1
    expect(usage.waiting).toHaveLength(reads)
    expect(usage.frame()).toContain("refresh failed")
    // The same choice again reads it again.
    await usage.press("right")
    expect(usage.frame()).toContain(`[${chosen}]`)
    usage.waiting.at(-1)?.reject(new RuntimeLaneLost(new Error("lane closed"))); await usage.settle()
    expect(usage.body()).toBe(before)
    expect(usage.frame()).toContain("update delayed")
    usage.late.clear()
    await usage.check()
    expect(usage.frame()).toContain("update delayed")
    await usage.reconnect()
    expect(usage.frame()).toContain(`[${chosen}]`)
    expect(usage.frame()).not.toContain("update delayed")
  })
})
