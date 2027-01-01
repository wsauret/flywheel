import { shownOf } from "../../../../../src/protocol/runtime/reading.js"
import type { HeldReading } from "../../../../../src/tui/hooks/state/domains/create-reading.js"
import { currentHeld } from "../../../../helpers/current-held.js"
import { describe, expect, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import type { ModelAssignmentRow, ModelOptionRow } from "../../../../../src/protocol/auth/model-assignment-protocol-types.js";
import type { AttachedRuntimeClient, FrontendEvent, FrontendMutation } from "../../../../../src/protocol/runtime/app-service-types.js"
import { createModalStack, type ModalContext } from "../../../../../src/tui/components/modal-stack.js"
import { descriptionLine, modalHelpRows, modalTitle, contextLine } from "../../../../../src/tui/modals/model/model-modal-chrome.js"
import type { ModelModalState } from "../../../../../src/tui/modals/model/model-modal-types.js"
import { authStatusCursor, type RuntimeAuthStatusScope, type RuntimeAuthView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import { SUBSCRIPTION_SPEND_DETECTION_FAILURE_MESSAGE } from "../../../../../src/protocol/auth/subscription-spend-consent-protocol-types.js"
import { useModelModal } from "../../../../../src/tui/hooks/overlays/modals/model/use-model-modal.js"
import { fakeRow } from "./_model-modal-fixtures"
import { fakeLanes } from "../../../../helpers/fake-lanes.js"
import { runtimeDispatch, runtimeQuery } from "../../../../helpers/runtime-dispatch.js"

import { roleSlot } from "../../../../../src/orchestration/config/models/role-selection.js";
const rows: readonly ModelAssignmentRow[] = [
  fakeRow("chat", "Main agent"),
  fakeRow("workflow-agent", "Workflow"),
  fakeRow("explorer", "Explorer"),
]

interface ModalHarness {
  modals: ModalContext
  modelModal: ReturnType<typeof useModelModal>
  loads: string[]
  resets: string[]
  saves: Array<Extract<FrontendMutation, { type: "model.save_effort" }>>
  toasts: string[]
  refreshes: string[]
  changeDefault: () => void
}

interface ModalOptions {
  openAvailableModels?: (defaults?: HeldReading<RuntimeAuthView>) => void
  separateProfiles?: boolean
  workflowAgent?: boolean
  workflowPhases?: readonly string[]
  workflowSection?: string
  /** The foreground chat's title. */
  title?: string
  failSessionSave?: boolean
  modelCurrent?: boolean
  modelOptions?: readonly ModelOptionRow[]
  failedCatalog?: boolean
  keepSavedRows?: boolean
  refreshGate?: Promise<void>
  modelOptionsAfterRefresh?: readonly ModelOptionRow[]
}

async function withModal(foreground: string | undefined, run: (harness: ModalHarness) => Promise<void> | void, opts: ModalOptions = {}): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    createRoot((dispose) => {
      const [foregroundSessionId] = createSignal(foreground)
      const modals = createModalStack()
      const loads: string[] = []
      const resets: string[] = []
      const saves: Array<Extract<FrontendMutation, { type: "model.save_effort" }>> = []
      const toasts: string[] = []
      const refreshes: string[] = []
      let refreshed = false
      const listeners = new Set<(event: FrontendEvent) => void>()
      const scopes: RuntimeAuthStatusScope[] = []
      const auth: RuntimeAuthView = {
        profile: { id: "Work", displayName: "Work", source: "default", availableProfiles: opts.separateProfiles ? ["Home", "Work"].map(id => ({ id, displayName: id })) : [] },
        eligibilityRevision: 1,
        providers: [], warnings: [],
        subscriptionSpendConsent: { kind: "unavailable", profileId: "Work", message: SUBSCRIPTION_SPEND_DETECTION_FAILURE_MESSAGE },
      }
      const query = runtimeQuery({
        authStatusSnapshot: async (request) => {
          scopes.push(request.scope)
          if (opts.separateProfiles && request.scope.kind === "defaults") return { snapshotPosition: 0, auth: {
            ...auth, profile: { ...auth.profile, id: "Home", displayName: "Home", source: "project" },
          } }
          return { snapshotPosition: 0, auth }
        },
        "workflow.modelRecords": () => ({ records: rows.map(({ slot, label }, index) => ({
          phaseId: opts.workflowPhases?.[index] ?? label, definitionId: label, roleId: slot.roleId,
          ...(opts.workflowSection ? { section: opts.workflowSection } : {}),
        })) }),
        modelAssignments: async (request) => {
          if (request.scope.kind === "workflow") return rows.map(row => ({ ...row, modelSource: "default" as const }))
          loads.push(request.scope.kind)
          if (opts.failedCatalog && !refreshed && !opts.keepSavedRows) throw new Error("No assignable models were returned by provider listing.")
          return rows
        },
        modelOptions: async () => (refreshed && opts.modelOptionsAfterRefresh) || opts.modelOptions || [{ slot: roleSlot("chat"), model: "gpt-x", label: "gpt-x", selectable: true, current: opts.modelCurrent ?? true, efforts: ["low", "high"], effort: "high", providers: [] }],
      })
      const dispatch = runtimeDispatch({
        "auth.catalog.refresh": async (command) => {
          refreshes.push(command.scope.kind)
          if (opts.failedCatalog && opts.refreshGate) void opts.refreshGate.then(() => {
            refreshed = true
            for (const scope of scopes) {
              for (const listener of listeners) listener({ type: "patch", patch: { cursor: authStatusCursor(scope), position: 1, prevPosition: 0, payload: { kind: "auth.changed", auth: { ...auth, eligibilityRevision: 2 } } } })
            }
          })
          return { ok: true }
        },
        "model.save_effort": async (command) => {
          saves.push(command)
          if (command.scope.kind === "defaults-and-session") {
            if (opts.failSessionSave) return { label: "Main agent", warning: "Default saved, but this tab was not updated: session write refused", mirrored: false }
            return { label: "Main agent", mirrored: !(command.model !== null && command.effort == null) }
          }
          return { label: "Main agent" }
        },
        "model.reset_assignments": async (command) => {
          resets.push(command.scope.kind)
          return command.scope.kind === "defaults-and-session" ? { rows, mirrored: true } : { rows }
        },
      })
      const modelModal = useModelModal({
        modal: modals,
        renderModal: () => "",
        showToast: (toast) => { toasts.push(toast.message) },
        appService: { query, dispatch, subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }, onLane: fakeLanes().onLane } satisfies Pick<AttachedRuntimeClient, "query" | "dispatch" | "subscribe" | "onLane">,
        foregroundSessionId,
        settingsRevision: () => "1",
        workflowAgent: () => opts.workflowAgent === true,
        openAvailableModels: opts.openAvailableModels,
        foregroundTitle: () => opts.title,
      })
      const changeDefault = () => {
        const next = { ...auth, profile: { ...auth.profile, id: "Home", displayName: "Home" } }
        for (const listener of listeners) listener({ type: "patch", patch: {
          cursor: authStatusCursor({ kind: "defaults" }), position: 1, prevPosition: 0, payload: { kind: "auth.changed", auth: next },
        } })
      }
      void Promise.resolve(run({ modals, modelModal, loads, resets, saves, toasts, refreshes, changeDefault }))
        .then(resolve, reject)
        .finally(dispose)
    })
  })
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

function state(overrides: Partial<ModelModalState> = {}): ModelModalState {
  return {
    view: { kind: "assignments" },
    scope: "session",
    contentScope: overrides.scope ?? "session",
    scopeToggleAvailable: true,
    assignmentItems: [{ kind: "assignment", row: fakeRow("chat", "Main agent"), depth: 0 }],
    modelOptions: [],
    highestInputPrice: 0,
    query: "",
    pendingEfforts: new Map(),
    cursor: 0, navigationRevision: 0,
    reading: currentHeld<unknown>(null),
    confirmReset: false,
    ...overrides,
  }
}

describe("model modal scopes", () => {
  test("a failed provider catalog retries and restores other providers' default assignments in place", async () => {
    const gate = Promise.withResolvers<void>()
    await withModal("session-1", async ({ modals, modelModal, loads, refreshes }) => {
      modelModal.openModelsModal()
      await settle()
      expect(modelModal.modelModalState().reading.kind).toBe("failed")
      modals.input({ name: "g" })
      expect(refreshes).toEqual(["session", "defaults"])
      gate.resolve()
      for (let i = 0; i < 10 && modelModal.modelModalState().assignmentItems.length === 0; i++) await Bun.sleep(0)
      expect(loads.length).toBeGreaterThan(1)
      expect(modelModal.modelModalState().scope).toBe("defaults")
      expect(modelModal.modelModalState().assignmentItems.length).toBeGreaterThan(0)
    }, { failedCatalog: true, refreshGate: gate.promise })
  })

  test("refreshes an open picker after a failed account recovers without losing its selection", async () => {
    const gate = Promise.withResolvers<void>()
    const after = [
      { slot: roleSlot("chat"), model: "gpt-x", label: "gpt-x", selectable: true, current: true, efforts: ["low", "high"], effort: "high", providers: [] },
      { slot: roleSlot("chat"), model: "claude-new", label: "claude-new", selectable: true, current: false, efforts: ["low"], effort: "low", providers: [] },
    ] satisfies readonly ModelOptionRow[]
    await withModal("session-1", async ({ modals, modelModal, refreshes, saves }) => {
      modelModal.openModelsModal()
      await settle()
      expect(modelModal.modelModalState().assignmentItems.length).toBeGreaterThan(0)
      modals.input({ name: "return" })
      await settle()
      expect(modelModal.modelModalState().view.kind).toBe("models")
      expect(modelModal.modelModalState().modelOptions).toHaveLength(1)
      gate.resolve()
      for (let i = 0; i < 10 && modelModal.modelModalState().modelOptions.length === 1; i++) await Bun.sleep(0)
      expect(refreshes).toEqual(["session"])
      expect(modelModal.modelModalState().modelOptions).toHaveLength(2)
      expect(modelModal.modelModalState().modelOptions[modelModal.modelModalState().cursor]?.model).toBe("gpt-x")
      modals.input({ name: "return" })
      await settle()
      expect(saves.map((save) => save.model)).toEqual(["gpt-x"])
    }, { failedCatalog: true, keepSavedRows: true, refreshGate: gate.promise, modelOptionsAfterRefresh: after })
  })

  test("saving an available model does not require a catalog publication", async () => {
    await withModal("session-1", async ({ modals, modelModal, saves, refreshes }) => {
      modelModal.openModelsModal()
      await settle()
      modals.input({ name: "g" })
      await settle()
      modals.input({ name: "return" })
      await settle()
      expect(modelModal.modelModalState().modelOptions[0]?.model).toBe("gpt-x")
      modals.input({ name: "return" })
      await settle()
      expect(refreshes).toEqual(["session", "defaults"])
      expect(saves.map((save) => save.model)).toEqual(["gpt-x"])
    }, { failedCatalog: true, keepSavedRows: true })
  })

  test("New chats opens its own available models and omits Both for differing profiles", async () => {
    const opened: (string | undefined)[] = []
    await withModal("session-1", async ({ modals, modelModal, saves }) => {
      modelModal.openModelsModal()
      await settle()
      modals.input({ name: "g" })
      await settle()
      const view = modelModal.modelModalState()
      expect(view.assignmentItems[0]?.kind).toBe("available")
      expect(view.assignmentItems[view.cursor]?.kind).toBe("assignment")
      expect(contextLine(view)).not.toContain("Home")
      expect(contextLine({ ...view, view: { kind: "models" } })).toContain("Applies to new sessions in the Home profile")
      expect(view.scopeChoices?.map(choice => choice.label)).toEqual(["This session", "New sessions"])
      modals.input({ name: "up" })
      expect(descriptionLine(modelModal.modelModalState())).toBe("Choose models for an account.")
      modals.input({ name: "return" })
      modelModal.selectModelItem(0)
      expect(opened).toEqual(["Home", "Home"])
      expect(saves).toEqual([])
    }, { separateProfiles: true, openAvailableModels: defaults => { opened.push(defaults && shownOf(defaults.held())?.profile.id) } })
  })

  test("a workflow agent cannot select Both even on the default profile", async () => {
    await withModal("session-1", async ({ modelModal }) => {
      modelModal.openModelsModal()
      await settle()
      expect(modelModal.modelModalState().scopeChoices?.map(choice => choice.label)).toEqual(["This session", "New sessions"])
    }, { workflowAgent: true })
  })

  test("g cycles through all targets, and keeps an open picker open", async () => {
    await withModal("session-1", async ({ modals, loads, modelModal }) => {
      modelModal.openModelsModal()
      await settle()
      expect(modelModal.modelModalState()).toMatchObject({ scope: "session", scopeToggleAvailable: true })
      modelModal.selectModelItem(1)

      modals.input({ name: "g" })
      await settle()

      expect(modelModal.modelModalState().scope).toBe("defaults")
      expect(modelModal.modelModalState().view).toEqual({ kind: "assignments" })
      expect(modelModal.modelModalState().cursor).toBe(0)
      expect(loads.at(-1)).toBe("defaults")

      modelModal.selectModelItem(0)
      modals.input({ name: "return" })
      await settle()
      expect(modelModal.modelModalState().view).toEqual({ kind: "models", displayLabel: "Main agent" })

      modals.input({ name: "g", ctrl: true })
      await settle()

      expect(modelModal.modelModalState().scope).toBe("defaults-and-session")
      expect(modelModal.modelModalState().view).toEqual({ kind: "models", displayLabel: "Main agent" })
      expect(loads.at(-1)).toBe("session")
      modals.input({ name: "g", ctrl: true })
      await settle()

      expect(modelModal.modelModalState().scope).toBe("session")
      expect(modelModal.modelModalState().view).toEqual({ kind: "models", displayLabel: "Main agent" })
      expect(loads.at(-1)).toBe("session")
    })
  })

  test("g is a no-op when no tab scope exists", async () => {
    await withModal(undefined, async ({ modals, loads, modelModal }) => {
      modelModal.openModelsModal()
      await settle()
      expect(modelModal.modelModalState()).toMatchObject({ scope: "defaults", scopeToggleAvailable: false })
      const loadCount = loads.length

      modals.input({ name: "g" })
      await settle()

      expect(modelModal.modelModalState().scope).toBe("defaults")
      expect(modelModal.modelModalState().scopeToggleAvailable).toBe(false)
      expect(loads).toHaveLength(loadCount)
    })
  })

  test("a workflow without overrides has one row per simple phase and no reset shortcut", async () => {
    await withModal("session-1", async ({ modals, modelModal, resets }) => {
      modelModal.openWorkflowModels({ workflowId: "run", definitionId: "Explorer", observeCatalog: () => ({ dispose() {} }) })
      await settle()
      const modalState = modelModal.modelModalState()
      expect(modalState.assignmentItems.map(item => item.kind === "assignment" ? item.row.label : item.kind)).toEqual(["Main agent", "Workflow", "Explorer"])
      expect(modalState.cursor).toBe(2)
      expect(modalHelpRows(modalState, 80).join(" ")).not.toContain("ctrl+r")
      modals.input({ name: "r", ctrl: true })
      expect(modelModal.modelModalState().confirmReset).toBe(false)
      modals.input({ name: "r", ctrl: true })
      expect(resets).toEqual([])
    })
  })

  test("separates a simple phase from the preceding group and keeps distinct phase and record ids", async () => {
    await withModal("session-1", async ({ modelModal }) => {
      modelModal.openWorkflowModels({ workflowId: "run", definitionId: "Explorer", observeCatalog: () => ({ dispose() {} }) })
      await settle()
      expect(modelModal.modelModalState().assignmentItems.map(item => item.kind === "assignment" ? item.row.label : item.kind === "heading" ? item.title : item.kind))
        .toEqual(["review", "Main agent", "Workflow", "spacer", "verify · Explorer"])
    }, { workflowPhases: ["review", "review", "verify"] })
  })

  test.each(["review", "inspect"])("the %s section names its phases once without adding a model choice", async section => {
    await withModal("session-1", async ({ modelModal, modals }) => {
      modelModal.openWorkflowModels({ workflowId: "run", definitionId: "Explorer", observeCatalog: () => ({ dispose() {} }) })
      await settle()
      const current = modelModal.modelModalState
      const nested = section === "inspect"
      expect(current().assignmentItems.map(item => [item.kind === "assignment" ? item.row.label : item.kind === "heading" ? item.title : item.kind, item.depth]))
        .toEqual(nested
          ? [["inspect", 0], ["review", 1], ["Main agent", 2], ["Workflow", 2], ["spacer", 0], ["verify · Explorer", 1]]
          : [["review", 0], ["Main agent", 1], ["Workflow", 1], ["spacer", 0], ["verify · Explorer", 1]])
      expect(current().cursor).toBe(nested ? 5 : 4)
      modals.input({ name: "up" })
      expect(current().cursor).toBe(nested ? 3 : 2)
      modelModal.selectModelItem(0)
      expect(current().cursor).toBe(nested ? 3 : 2)
    }, { workflowPhases: ["review", "review", "verify"], workflowSection: section })
  })

  test("a later parallel phase retains its heading when it shares the section name", async () => {
    await withModal("session-1", async ({ modelModal }) => {
      modelModal.openWorkflowModels({ workflowId: "run", definitionId: "Explorer", observeCatalog: () => ({ dispose() {} }) })
      await settle()
      expect(modelModal.modelModalState().assignmentItems.map(item => item.kind === "assignment" ? item.row.label : item.kind === "heading" ? item.title : item.kind))
        .toEqual(["review", "scan · Main agent", "spacer", "review", "Workflow", "Explorer"])
    }, { workflowPhases: ["scan", "review", "review"], workflowSection: "review" })
  })

  test("Ctrl+R reset routes through the active session controller", async () => {
    await withModal("session-1", async ({ modals, modelModal, resets }) => {
      modelModal.openModelsModal()
      await settle()

      modals.input({ name: "r", ctrl: true })
      expect(modelModal.modelModalState().confirmReset).toBe(true)
      expect(resets).toEqual([])

      modals.input({ name: "r", ctrl: true })
      await settle()

      expect(resets).toEqual(["session"])
    })
  })

  test.each(["defaults", "defaults-and-session"])("reset uses only the selected %s target", async (target) => {
    await withModal("session-1", async ({ modals, modelModal, resets }) => {
      modelModal.openModelsModal()
      await settle()
      modals.input({ name: "g" })
      if (target === "defaults-and-session") modals.input({ name: "g" })
      await settle()

      modals.input({ name: "r", ctrl: true })
      expect(modalHelpRows(modelModal.modelModalState(), 66).join(" ")).toContain(target === "defaults" ? "New sessions" : "Both")
      modals.input({ name: "r", ctrl: true })
      await settle()
      await settle()

      expect(resets).toEqual([target])
    })
  })

  test("a new default owner cancels Both and pending effort while a profile picker hides the controls", async () => {
    await withModal("session-1", async ({ modals, modelModal, saves, changeDefault }) => {
      modelModal.openModelsModal()
      await settle()
      const view = modelModal.modelModalState
      const both = view().scopeChoices?.find(choice => choice.label === "Both")
      if (!both) throw new Error("Both must be offered before the default profile changes")
      both.select()
      await settle()
      modelModal.selectModelItem(view().assignmentItems.findIndex(item => item.kind === "assignment" && item.row.slot.roleId === "workflow-agent"))
      modals.input({ name: "return" })
      await settle()
      modals.input({ name: "left" })
      expect(view().scope).toBe("defaults-and-session")
      expect(view().scopeToggleAvailable).toBe(false)
      expect(view().pendingEfforts.size).toBe(1)
      changeDefault()
      await settle()
      expect(view().scope).toBe("session")
      expect(view().view.kind).toBe("models")
      expect(view().pendingEfforts.size).toBe(0)
      both.select()
      expect(view().scope).toBe("session")
      modals.input({ name: "backspace" })
      expect(view().scopeChoices?.map(choice => choice.label)).toEqual(["This session", "New sessions"])
      both.select()
      modals.input({ name: "return" })
      await settle()
      modals.input({ name: "return" })
      await settle()
      expect(saves.map(({ scope, effort }) => [scope.kind, effort])).toEqual([["session", "high"]])
    })
  })

  test("Both does not turn a profile-owned role into a compound edit", async () => {
    await withModal("session-1", async ({ modals, modelModal, saves }) => {
      modelModal.openModelsModal()
      await settle()
      modals.input({ name: "g" })
      modals.input({ name: "g" })
      await settle()
      const index = modelModal.modelModalState().assignmentItems.findIndex((item) => item.kind === "assignment" && item.row.slot.roleId === "workflow-agent")
      modelModal.selectModelItem(index)
      modals.input({ name: "return" })
      await settle()
      expect(modalTitle(modelModal.modelModalState())).toContain("Profile")
      modals.input({ name: "return" })
      await settle()
      expect(saves.map((save) => save.scope)).toEqual([{ kind: "session", sessionId: "session-1" }])
    })
  })

  test("Effort deep-links to the chat model picker in the active scope, under the chat's title", async () => {
    await withModal("session-1", async ({ modals, modelModal, saves }) => {
      modelModal.openActiveModelPicker()
      await settle()

      expect(modelModal.modelModalState().scope).toBe("session")
      expect(modelModal.modelModalState().view).toEqual({ kind: "models", displayLabel: "Fix the login bug", direct: true })
      expect(modalTitle(modelModal.modelModalState())).toBe("Effort: Fix the login bug")

      modals.input({ name: "return" })
      await settle()
      await settle()
      expect(saves.map((s) => s.scope)).toEqual([{ kind: "session", sessionId: "session-1" }])
      expect(modals.stack).toHaveLength(0)
    }, { title: "Fix the login bug" })

    await withModal(undefined, async ({ modelModal }) => {
      modelModal.openActiveModelPicker()
      await settle()

      expect(modelModal.modelModalState().scope).toBe("defaults")
      expect(modelModal.modelModalState().view).toEqual({ kind: "models", direct: true })
    })
  })

  test("Effort resolves the chat seat's inherit row to its model", async () => {
    const chatSlot = roleSlot("chat")
    await withModal("session-1", async ({ modals, modelModal, saves }) => {
      modelModal.openActiveModelPicker()
      await settle()

      expect(modelModal.modelModalState().view).toEqual({ kind: "models", direct: true })

      modals.input({ name: "return" })
      await settle()
      await settle()
      expect(saves).toEqual([{
        type: "model.save_effort",
        scope: { kind: "session", sessionId: "session-1" },
        slot: chatSlot,
        model: "sol-5.6",
        effort: "high",
        expected: { kind: "absent" },
      }])
      expect(modals.stack).toHaveLength(0)
    }, {
      modelOptions: [
        { slot: chatSlot, model: null, label: "Inherit Default", selectable: true, current: true, inherit: true, inheritModel: "sol-5.6", efforts: ["medium", "high"], effort: "medium", providers: [] },
        { slot: chatSlot, model: "sol-5.6", label: "sol-5.6", selectable: true, efforts: ["medium", "high"], effort: "high", providers: [] },
      ],
    })
  })

  test("closing the modals mid-flight abandons Effort", async () => {
    await withModal("session-1", async ({ modals, modelModal }) => {
      modelModal.openActiveModelPicker()
      modals.clear()
      await settle()

      expect(modals.stack).toHaveLength(0)
    })
  })

  test("Effort opens without a current option and restores manual save navigation on back", async () => {
    await withModal("session-1", async ({ modals, modelModal, saves, toasts }) => {
      modelModal.openActiveModelPicker()
      await settle()
      expect(modelModal.modelModalState().view).toEqual({ kind: "models", direct: true })

      modals.input({ name: "backspace" })
      await settle()
      modals.input({ name: "return" })
      await settle()
      modals.input({ name: "return" })
      await settle()

      expect(saves.map((save) => save.scope)).toEqual([{ kind: "session", sessionId: "session-1" }])
      expect(toasts.at(-1)).toBe("Updated Main agent for this session")
      expect(modals.stack).toHaveLength(1)
      expect(modelModal.modelModalState().view).toEqual({ kind: "assignments" })
    }, { modelCurrent: false })
  })

  test.each(["defaults", "defaults-and-session"])("concrete model save uses only the selected %s target", async (target) => {
    await withModal("session-1", async ({ modals, modelModal, saves, toasts }) => {
      modelModal.openModelsModal()
      await settle()
      modals.input({ name: "g" })
      if (target === "defaults-and-session") modals.input({ name: "g" })
      await settle()
      modals.input({ name: "return" })
      await settle()
      modals.input({ name: "return" })
      await settle()
      await settle()

      expect(saves.map((s) => s.scope)).toEqual([target === "defaults" ? { kind: "defaults" } : { kind: "defaults-and-session", sessionId: "session-1" }])
      expect(toasts.at(-1)).toBe(target === "defaults" ? "Updated Main agent for new sessions" : "Updated Main agent for this session and new sessions")
    })
  })

  test("mirror failure keeps the defaults save and degrades to a warning toast", async () => {
    await withModal("session-1", async ({ modals, modelModal, saves, toasts, loads }) => {
      modelModal.openModelsModal()
      await settle()
      modals.input({ name: "g" })
      modals.input({ name: "g" })
      await settle()
      modals.input({ name: "return" })
      await settle()
      modals.input({ name: "return" })
      await settle()
      modals.input({ name: "return" })
      await settle()
      await settle()

      expect(saves.map((s) => s.scope.kind)).toEqual(["defaults-and-session"])
      expect(toasts.at(-1)).toBe("Default saved, but this tab was not updated: session write refused")
      expect(loads.at(-1)).toBe("session")
    }, { failSessionSave: true })
  })

  test("modal chrome derives titles, context, and help from scope", () => {
    const sessionModelState = state({
      view: { kind: "models", displayLabel: "Main agent" },
      modelOptions: [{ slot: roleSlot("chat"), model: "gpt-5.5", label: "gpt-5.5", selectable: true, efforts: ["medium"], effort: "medium", providers: [] }],
    })
    const defaultsModelState = state({
      scope: "defaults",
      view: { kind: "models", displayLabel: "Main agent" },
      modelOptions: [{ slot: roleSlot("chat"), model: "gpt-5.5", label: "gpt-5.5", selectable: true, efforts: ["medium"], effort: "medium", providers: [] }],
    })

    expect(modalTitle(sessionModelState)).toBe("Models › This session › Main agent")
    expect(modalTitle(defaultsModelState)).toBe("Models › New sessions › Main agent")
    expect(contextLine(state())).toBe("This session only.")
    expect(contextLine(state({ scope: "defaults", scopeToggleAvailable: false }))).toBe("New sessions only.")
    expect(contextLine(state({ scope: "defaults-and-session" }))).toBe("This session and new sessions.")
    expect(modalHelpRows(state(), 66)).toEqual(["enter edit · ctrl+r reset · g scope · esc close"])
    expect(modalHelpRows(state({ scopeToggleAvailable: false }), 66).join(" ")).not.toContain("g scope")
    const collapsedReviewer = state({
      assignmentItems: [{ kind: "assignment", row: fakeRow("reviewer", "Reviewer"), depth: 0, disclosure: { id: "reviewer", interaction: "primary-and-disclosure", expanded: false } }],
    });
    const expandedReviewer = state({
      assignmentItems: [{ kind: "assignment", row: fakeRow("reviewer", "Reviewer"), depth: 0, disclosure: { id: "reviewer", interaction: "primary-and-disclosure", expanded: true } }],
    });
    expect(modalHelpRows(collapsedReviewer, 66).join(" ")).toContain("space expand");
    expect(modalHelpRows(expandedReviewer, 66).join(" ")).toContain("space collapse");
  })

  test("only an adjusted concrete Anthropic row warns about the prompt cache", () => {
    const option = (model: string) => ({ slot: roleSlot("chat"), model, label: model, selectable: true, efforts: ["low", "high"] as const, effort: "low" as const, providers: [] })
    const anthropic = state({ view: { kind: "models" }, modelOptions: [option("claude-opus-4-7")], pendingEfforts: new Map([["claude-opus-4-7", "high"]]) })
    const openai = state({ view: { kind: "models" }, modelOptions: [option("gpt-5.5")], pendingEfforts: new Map([["gpt-5.5", "high"]]) })
    const unchanged = state({ view: { kind: "models" }, modelOptions: [option("claude-opus-4-7")] })
    expect(descriptionLine(anthropic)).toBe("An effort change invalidates the Anthropic prompt cache.")
    expect(descriptionLine(openai)).toBe("")
    expect(descriptionLine(unchanged)).toBe("")
  })
})
