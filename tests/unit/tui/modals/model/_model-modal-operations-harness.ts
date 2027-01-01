import { createRoot, createSignal } from "solid-js"
import type { ModelAssignmentRow, ModelSelectionSlot, ModelOptionRow, RuntimeModelAssignmentWriteScope } from "../../../../../src/protocol/auth/model-assignment-protocol-types.js";
import type { AttachedRuntimeClient, FrontendEvent, FrontendMutation } from "../../../../../src/protocol/runtime/app-service-types.js"
import { authStatusCursor, type RuntimeAuthStatusScope, type RuntimeAuthView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import { createOverlayLayers, type ModalContext, type OverlayLayers } from "../../../../../src/tui/components/modal-stack.js"
import { useModelModal } from "../../../../../src/tui/hooks/overlays/modals/model/use-model-modal.js"
import { createSettingsTree } from "../../../../../src/tui/hooks/overlays/modals/settings/settings-tree.js"
import { fakeRow } from "./_model-modal-fixtures"
import { SUBSCRIPTION_SPEND_DETECTION_FAILURE_MESSAGE } from "../../../../../src/protocol/auth/subscription-spend-consent-protocol-types.js"
import { createRuntimeUiPatchSequencer } from "../../../../../src/orchestration/app-service/projections/runtime-ui-patch-sequencer.js"
import { fakeLanes } from "../../../../helpers/fake-lanes.js"
import { recordedDispatch, runtimeDispatch, runtimeQuery } from "../../../../helpers/runtime-dispatch.js"

export const sessionRows: readonly ModelAssignmentRow[] = [fakeRow("chat", "Session Chat")]
export const defaultsRows: readonly ModelAssignmentRow[] = [fakeRow("chat", "Defaults Chat")]

export interface Harness {
  overlay: OverlayLayers
  modal: ModalContext
  modelModal: ReturnType<typeof useModelModal>
  /** The reads of the list, in order. */
  assignmentCalls: Array<PromiseWithResolvers<readonly ModelAssignmentRow[]>>
  optionCalls: Array<PromiseWithResolvers<readonly ModelOptionRow[]>>
  /** The slot of each model options query, in order. */
  optionSlots: ModelSelectionSlot[]
  saveCalls: Array<PromiseWithResolvers<{ label: string }>>
  toasts: string[]
  scopes: RuntimeModelAssignmentWriteScope[]
  slots: ModelSelectionSlot[][]
  commands: FrontendMutation[]
  publishCatalog: (scope: RuntimeAuthStatusScope, revision: number) => Promise<void>
}

export async function withHarness(run: (harness: Harness) => Promise<void>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    createRoot((dispose) => {
      const [foregroundSessionId] = createSignal<string | undefined>("session-1")
      const overlay = createOverlayLayers()
      const modal = overlay.dialog
      const settingsTree = createSettingsTree(modal)
      settingsTree.bindRoot({
        open: () => { modal.replace("settings") },
        isOpen: () => modal.stack[0]?.element === "settings",
      })
      const assignmentCalls: Harness["assignmentCalls"] = []
      const optionCalls: Harness["optionCalls"] = []
      const optionSlots: ModelSelectionSlot[] = []
      const saveCalls: Harness["saveCalls"] = []
      const toasts: string[] = []
      const scopes: RuntimeModelAssignmentWriteScope[] = []
      const slots: ModelSelectionSlot[][] = []
      const commands: FrontendMutation[] = []
      const listeners = new Set<(event: FrontendEvent) => void>()
      const sequencer = createRuntimeUiPatchSequencer()
      const catalogAuth = (revision: number): RuntimeAuthView => ({
        eligibilityRevision: revision,
        providers: [], warnings: [],
        profile: { id: "Work", displayName: "Work", source: "default", availableProfiles: [] },
        subscriptionSpendConsent: { kind: "unavailable", profileId: "Work", message: SUBSCRIPTION_SPEND_DETECTION_FAILURE_MESSAGE },
      })
      const publishCatalog = async (scope: RuntimeAuthStatusScope, revision: number) => {
        const patch = sequencer.publish({ cursor: authStatusCursor(scope), payload: { kind: "auth.changed", auth: catalogAuth(revision) } })
        for (const listener of listeners) listener({ type: "patch", patch })
        await flush()
      }
      const queryRuntime = runtimeQuery({
        authStatusSnapshot: (query) => Promise.resolve({ snapshotPosition: sequencer.snapshotPosition({ kind: "cursor", cursor: authStatusCursor(query.scope) }), auth: catalogAuth(1) }),
        modelAssignments: (query) => {
          scopes.push(query.scope)
          slots.push([...query.slots])
          // A picker reads its own seat beside its models. The tests script the list and the models.
          const [seat, ...others] = query.slots
          if (seat && others.length === 0) return Promise.resolve([fakeRow(seat.roleId, "Session Chat")])
          const call = Promise.withResolvers<readonly ModelAssignmentRow[]>()
          assignmentCalls.push(call)
          return call.promise
        },
        modelOptions: (query) => {
          scopes.push(query.scope)
          optionSlots.push(query.slot)
          const call = Promise.withResolvers<readonly ModelOptionRow[]>()
          optionCalls.push(call)
          return call.promise
        },
      })
      const dispatch = recordedDispatch((command) => { commands.push(command) }, runtimeDispatch({
        "auth.catalog.refresh": () => Promise.resolve({ ok: true }),
        "model.save_effort": (command) => {
          scopes.push(command.scope)
          const call = Promise.withResolvers<{ label: string }>()
          saveCalls.push(call)
          return call.promise
        },
        "model.reset_assignments": () => Promise.resolve({ rows: sessionRows }),
      }))
      const modelModal = useModelModal({
        modal: settingsTree.childModal,
        renderModal: () => "",
        showToast: (toast) => { toasts.push(toast.message) },
        appService: {
          subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
          onLane: fakeLanes().onLane,
          query: queryRuntime,
          dispatch,
        } satisfies Pick<AttachedRuntimeClient, "query" | "dispatch" | "subscribe" | "onLane">,
        foregroundSessionId,
        settingsRevision: () => "1",
      })
      void Promise.resolve(run({ overlay, modal, modelModal, assignmentCalls, optionCalls, optionSlots, saveCalls, toasts, scopes, slots, commands, publishCatalog }))
        .then(resolve, reject)
        .finally(dispose)
    })
  })
}

export async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

export function assignmentLabels(harness: Harness): string[] {
  return harness.modelModal.modelModalState().assignmentItems
    .flatMap((item) => (item.kind === "assignment" ? [item.row.label] : []))
}
