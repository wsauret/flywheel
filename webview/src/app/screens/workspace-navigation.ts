import { batch, createSignal, type Accessor, type Component } from "solid-js"
import type { ClientSheetId } from "../../../../src/protocol/client/host/host-contract.js"
import type { ModuleId } from "../../../../src/protocol/runtime/module-ids.js"
import type { WebSheetFocus } from "../client-context.js"

interface ModuleWorkspace {
  readonly moduleId: ModuleId
  readonly workspace: Component<{ readonly place: WorkspacePlace }>
}

interface Destination {
  readonly id: ClientSheetId
  readonly focus: WebSheetFocus | undefined
}

/** Where the page shows its workspace destination. */
export interface WorkspacePlace {
  /** It stands beside the transcript. */
  readonly docked: boolean
  /** Another sheet covers it until it docks again, or a subagent stands in its place. */
  readonly covered: boolean
  readonly onClose: () => void
  /** Whether it takes the keyboard as it comes to the front beside the page. A sheet always does. Absent means yes. */
  readonly takesFocus?: () => boolean
  /** Returns to Settings, when it was opened from there. */
  readonly onBack: (() => void) | undefined
}

function keepsOrigin(origin: ClientSheetId | undefined, next: ClientSheetId) {
  return origin === "settings"
    || (origin === "providers" && next === "profiles")
    || (next === "provider-models" && (origin === "providers" || origin === "models" || origin === "model"))
    || (origin === "provider-models" && next === "providers")
}

/** Owns page-local workspace and modal destinations, independent of session selection. */
export function createWorkspaceNavigation(canDock: Accessor<boolean>) {
  const [path, setPath] = createSignal<readonly Destination[]>([])
  const [workspace, setWorkspace] = createSignal<"background" | "status" | ModuleWorkspace>()
  const docked = () => canDock() && workspace() !== undefined
  const nestedWorkspace = () => workspace() !== undefined && path().at(-1)?.id === workspace()
  const dockedFromSettings = () => docked() && nestedWorkspace()
  const clearModal = () => setPath([])
  const back = () => batch(() => {
    if (nestedWorkspace()) setWorkspace(undefined)
    setPath(current => current.slice(0, -1))
  })
  const closePanel = () => batch(() => {
    if (nestedWorkspace()) clearModal()
    setWorkspace(undefined)
  })
  return {
    dockedFromSettings,
    /** The open workspace destination. It is one surface, whether it docks or lies over the page as a sheet. */
    workspace,
    docked,
    /** The modal sheet in front. */
    sheet: () => dockedFromSettings() ? undefined : path().at(-1)?.id ?? (docked() ? undefined : workspace()),
    /** The other mounted sheets, each over the one before it and all under the workspace destination. */
    sheets: () => path().flatMap(({ id }) => id === "status" || id === "background" ? [] : [id]),
    focus: (id: ClientSheetId) => path().find(destination => destination.id === id)?.focus,
    back,
    /** The one place of the workspace destination. `modulesCover` says that a module's sheet is open, `child` is the
     *  subagent that stands over it, and `closeSheets` closes the sheets of the page. */
    place: (modulesCover: Accessor<boolean>, child: { readonly covers: Accessor<boolean>; readonly takesFocus: () => boolean }, closeSheets: () => void): WorkspacePlace => ({
      get docked() { return docked() },
      get covered() { return child.covers() || (!docked() && (modulesCover() || (path().length > 0 && !nestedWorkspace()))) },
      takesFocus: child.takesFocus,
      onClose: () => { if (docked()) closePanel(); else closeSheets() },
      get onBack() { return nestedWorkspace() ? back : undefined },
    }),
    /** The place of the subagent that stands over the workspace destination. Its Close closes the whole panel. */
    childPlace: (modulesCover: Accessor<boolean>, child: { readonly takesFocus: () => boolean; readonly close: () => void }): WorkspacePlace => ({
      get docked() { return canDock() },
      get covered() { return !canDock() && (modulesCover() || path().some(({ id }) => id !== "background" && id !== "status")) },
      takesFocus: child.takesFocus,
      onClose: () => batch(() => { closePanel(); child.close() }),
      onBack: undefined,
    }),
    open: (id: ClientSheetId | ModuleWorkspace, focus?: WebSheetFocus) => batch(() => {
      const origin = path().at(-1)?.id
      if (typeof id !== "string" || id === "background" || id === "status") {
        setWorkspace(id)
        if (typeof id === "string" && origin === "settings") setPath(current => [...current, { id, focus }])
        else clearModal()
      } else {
        // Without room to dock, the workspace destination is a sheet like any
        // other, so another sheet replaces it rather than stacking over it.
        if (!canDock()) setWorkspace(undefined)
        setPath(current => {
          const index = current.findIndex(destination => destination.id === id)
          const parents = index >= 0 ? current.slice(0, index) : keepsOrigin(origin, id) ? current : []
          return [...parents, { id, focus }]
        })
      }
    }),
    // A docked panel is no sheet: closing sheets, as selecting a session does,
    // leaves it open (PI-INTERACTION-056). Only its own control closes it.
    closeSheet: () => batch(() => {
      if (!canDock()) setWorkspace(undefined)
      clearModal()
    }),
    clearModal,
    closePanel,
  }
}
