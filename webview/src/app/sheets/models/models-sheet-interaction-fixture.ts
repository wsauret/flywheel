import { createComponent, createRoot, createSignal } from "solid-js"
import type { EffortOptionRow, ModelOptionRow, ModelSelectionSlot } from "../../../../../src/protocol/auth/model-assignment-protocol-types.js"

import { fakeClient, fakePanelSettings, fakeSessionSummary, fakeViewState } from "../../client-context-fixture.js"
import { fakeRuntimeConnection } from "../../../test-support/runtime-connection-fixture.js"
import type { InlineSettingAction } from "../../../client/settings-actions.js"
import { createElement, insert, nodes, textContent } from "../../../test-support/render-ownership-host-fixture.js"
import { ModelsSheet } from "./models-sheet.js"
import { ModelSheet } from "./model-sheet.js"
import { SheetOrigin } from "../sheet.js"

const tick = async (): Promise<void> => {
  for (let turn = 0; turn < 8; turn += 1) await Promise.resolve()
}

/** Mounts the real Models sheet against a replaceable app frame. */
export function mountModelsSheet(kind: "models" | "model" = "models", held: { auth?: boolean; save?: boolean; roleId?: string; savedModel?: string; sessionKind?: "chat" | "subagent" | "workflow-agent"; efforts?: boolean; differentProfiles?: boolean; fromSettings?: boolean } = {}) {
  return createRoot((disposeRoot) => {
    const root = createElement("root")
    const roleId = held.roleId ?? "chat"
    const auth = (revision: number, work = false) => {
      const profile = work ? { id: "default-profile", displayName: "Work" } : { id: "session-profile", displayName: "Personal" }
      return {
        providers: [], warnings: [],
        profile: { ...profile, source: "default" as const, availableProfiles: [] },
        autoEnableNewModels: { enabled: true, eligibilityRevision: revision },
        subscriptionSpendConsent: { kind: "unavailable" as const, profileId: profile.id, message: "Flywheel could not read this profile's paid-use settings. Paid use is off until it can." as const },
      }
    }
    const [state, setState] = createSignal(fakeViewState({
      sessionId: "session-a",
      ...(held.auth ? {} : { authStatus: { snapshotPosition: 1, auth: auth(1) } }),
      defaultAuthStatus: { snapshotPosition: 1, auth: auth(1, held.differentProfiles) },
      settings: fakePanelSettings({
        seatSlot: { kind: "role", roleId },
        ...(held.efforts ? { seatEfforts: [{ effort: "low", label: "Low", current: true, selectable: true }, { effort: "max", label: "Max", current: false, selectable: true }] } : {}),
      }),
      sessions: [fakeSessionSummary({ id: "session-a", kind: held.sessionKind ?? "chat", title: "Session A" })],
    }))
    const queries: { readonly type: string; readonly scope?: unknown }[] = []
    const pendingOptions: Array<{
      resolve: (value: readonly ModelOptionRow[]) => void
      reject: (cause: unknown) => void
    }> = []
    const pendingEfforts: Array<(value: readonly EffortOptionRow[]) => void> = []
    const confirmations: Array<(confirmed: boolean) => void> = []
    const mutations: { readonly type: string; readonly scope?: unknown; readonly slot?: ModelSelectionSlot; readonly expected?: unknown }[] = []
    const saves: Array<() => void> = []
    const reports: string[] = []
    const settingWrites: InlineSettingAction[] = []
    let closed = 0
    const opened: unknown[] = []
    const prompts: string[] = []
    const connection = fakeRuntimeConnection({
      onQuery: (request) => { queries.push(request) },
      queries: {
        authStatusSnapshot: () => ({ snapshotPosition: 2, auth: auth(2, true) }),
        modelRoles: () => ({ roles: [{ id: roleId, label: roleId === "chat" ? "Chat" : roleId, description: "Role description", group: "core", order: 0 }] }),
        modelAssignments: () => [{
          slot: { kind: "role", roleId },
          label: roleId === "chat" ? "Chat" : roleId,
          model: "gpt-5",
          effort: "medium",
          modelSource: "explicit",
          matchesInheritedPair: false,
          configured: { kind: "value", value: { model: "gpt-5", effort: "medium" } },
          ...(held.savedModel === undefined ? {} : { savedModel: held.savedModel }),
        }],
        modelOptions: () => new Promise((resolve, reject) => { pendingOptions.push({ resolve, reject }) }),
        effortOptions: () => new Promise((resolve) => { pendingEfforts.push(resolve) }),
      },
      onDispatch: (request) => {
        mutations.push(request)
        return request.type === "model.save_effort" && held.save ? new Promise<void>((resolve) => { saves.push(resolve) }) : undefined
      },
      mutations: {
        "model.save_effort": () => ({ label: "saved" }),
        "model.reset_assignments": () => ({ rows: [] }),
        "auth.catalog.refresh": () => ({ ok: true }),
      },
    })
    const base = fakeClient({ connection })
    const client = fakeClient({
      state,
      connection,
      actions: { ...base.actions, applySetting: async (action) => { settingWrites.push(action); return { kind: "applied" } } },
      closeSheet() { closed += 1 },
      openSheet(sheet, focus) { opened.push({ sheet, focus }) },
      report(_severity, message) { reports.push(message) },
      confirm(request) { prompts.push(request.title); return new Promise((resolve) => { confirmations.push(resolve) }) },
    })
    Reflect.set(globalThis, "__flywheelModelsSheetTestClient", client)
    insert(root, createComponent(SheetOrigin.Provider, {
      value: held.fromSettings ? { label: "Settings", back: () => opened.push("settings") } : undefined,
      get children() { return createComponent(kind === "models" ? ModelsSheet : ModelSheet, {}) },
    }))

    return {
      dispose(): void {
        disposeRoot()
        Reflect.deleteProperty(globalThis, "__flywheelModelsSheetTestClient")
      },
      ready: tick,
      releaseSave: () => saves.shift()?.(),
      closed: () => closed,
      reports: () => reports,
      opened, prompts, queries,
      settingWrites,
      text: () => textContent(root),
      queryCount: () => queries.length,
      row: (label: string) => nodes(root).find((node) => node.tag === "button" && textContent(node).includes(label)),
      body: () => nodes(root).find((node) => typeof node.properties.class === "string" && node.properties.class.split(" ").includes("sheet-body")),
      async publishAuth(revision: number, scope: "session" | "defaults" = "session", position = revision, work = false): Promise<void> {
        setState((current) => {
          const snapshot = { snapshotPosition: position, auth: auth(revision, work) }
          return scope === "defaults" ? { ...current, defaultAuthStatus: snapshot } : { ...current, authStatus: snapshot }
        })
        await tick()
      },
      refreshes: () => mutations.filter((mutation) => mutation.type === "auth.catalog.refresh"),
      click(label: string): void {
        const button = nodes(root).find((node) => node.tag === "button" && textContent(node).includes(label))
        if (!button) throw new Error(`Missing button: ${label}`)
        const handler = button.properties.onClick
        if (typeof handler !== "function") throw new Error(`Button has no click handler: ${label}`)
        handler()
      },
      resolveOptions(label: string, selectable = true, providers: ModelOptionRow["providers"] = []): void {
        const request = pendingOptions.shift()
        if (!request) throw new Error("No pending model options query")
        request.resolve([{ slot: { kind: "role", roleId: "chat" }, label, model: label, tier: "mid", selectable, current: true, efforts: ["medium", "high"], effort: "medium", providers, reason: selectable ? undefined : "Account cannot use this model." }])
      },
      /** The row's one-line detail, its element nodes for identity checks, and the providers in it that carry the serving emphasis. */
      detail(label: string) {
        const row = nodes(root).find((node) => node.tag === "button" && textContent(node).includes(label))
        const hasClass = (node: ReturnType<typeof nodes>[number], name: string) => typeof node.properties.class === "string" && node.properties.class.split(" ").includes(name)
        const detail = row === undefined ? undefined : nodes(row).find((node) => hasClass(node, "model-option-detail"))
        if (!detail) throw new Error(`Missing model detail: ${label}`)
        return {
          text: textContent(detail),
          elements: nodes(detail).filter((node) => node.tag === "span"),
          serving: nodes(detail).filter((node) => hasClass(node, "model-option-serving")).map(textContent),
        }
      },
      rejectOptions(): void { pendingOptions.shift()?.reject(new Error("offline")) },
      resolveEfforts(count: number, inherit = false): void {
        const resolve = pendingEfforts.shift()
        if (!resolve) throw new Error("No pending effort options query")
        const rows = Array.from({ length: count }, (_, index): EffortOptionRow => ({
          slot: { kind: "role", roleId },
          label: index === 0 ? "Medium" : "High",
          effort: index === 0 ? "medium" : "high",
          selectable: true,
          current: index === 0,
        }))
        if (inherit) rows.unshift({ slot: { kind: "role", roleId }, label: "Inherit effort", effort: null, inherit: true, selectable: true })
        resolve(rows)
      },
      mutations: () => mutations.filter((mutation) => mutation.type !== "auth.catalog.refresh"),
      settleConfirmation(confirmed: boolean): void {
        const settle = confirmations.shift()
        if (!settle) throw new Error("No pending confirmation")
        settle(confirmed)
      },
      async publishEquivalentFrame(): Promise<void> {
        setState((current) => ({ ...current }))
        await tick()
      },
      async selectSession(sessionId: string | undefined): Promise<void> {
        setState((current) => ({ ...current, sessionId }))
        await tick()
      },
    }
  })
}
