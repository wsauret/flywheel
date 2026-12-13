import { batch, createSignal, type Accessor } from "solid-js"
import type { ClientSheetId } from "../../../../src/protocol/client/host/host-contract.js"
import type { WebSheetFocus } from "../client-context.js"

interface Destination {
  readonly id: ClientSheetId
  readonly focus: WebSheetFocus | undefined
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
  const [workspace, setWorkspace] = createSignal<"background" | "status">()
  const undocked = () => canDock() ? undefined : workspace()
  const nestedWorkspace = () => workspace() !== undefined && path().at(-1)?.id === workspace()
  const dockedFromSettings = () => canDock() && nestedWorkspace()
  const clearModal = () => setPath([])
  return {
    dockedFromSettings,
    sheet: () => dockedFromSettings() ? undefined : path().at(-1)?.id ?? undocked(),
    sheets: (): readonly ClientSheetId[] => {
      if (dockedFromSettings()) return ["settings"]
      const panel = undocked()
      return path().length === 0 && panel ? [panel] : path().map(destination => destination.id)
    },
    focus: (id: ClientSheetId) => path().find(destination => destination.id === id)?.focus,
    back: () => batch(() => {
      if (nestedWorkspace()) setWorkspace(undefined)
      setPath(current => current.slice(0, -1))
    }),
    panel: () => canDock() ? workspace() : undefined,
    open: (id: ClientSheetId, focus?: WebSheetFocus) => batch(() => {
      const origin = path().at(-1)?.id
      if (id === "background" || id === "status") {
        setWorkspace(id)
        if (origin === "settings") setPath(current => [...current, { id, focus }])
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
    closePanel: () => batch(() => {
      if (nestedWorkspace()) clearModal()
      setWorkspace(undefined)
    }),
  }
}
