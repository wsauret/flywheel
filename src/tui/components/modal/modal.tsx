/** @jsxImportSource @opentui/solid */

import { useRenderer } from "@opentui/solid"
import { useTerminalSize } from "@tui/context/terminal-size.js"
import type { BoxRenderable, Renderable } from "@opentui/core"
import { createContext, createEffect, createMemo, For, on, onCleanup, type Accessor, type JSX, type ParentProps, untrack, useContext } from "solid-js"
import { createOverlayLayers, type ModalContext, type OverlayLayers } from "../modal-stack.js"
import { useCopySelection } from "../use-copy-selection.js"
import type { Clipboard } from "../../terminal/clipboard.js"
import { AttachmentImagesProvider } from "../../context/attachment-images.js"
import { openImageViewer } from "./image-viewer.js"
import type { UserMessageImage } from "@infra/substrate/events/output-blocks"

const ModalCtx = createContext<ModalContext>()
const OverlayCtx = createContext<OverlayLayers>()

export function useModal(): ModalContext {
  const ctx = useContext(ModalCtx)
  if (!ctx) throw new Error("useModal must be used within ModalProvider")
  return ctx
}

export function useOverlay(): OverlayLayers {
  const ctx = useContext(OverlayCtx)
  if (!ctx) throw new Error("useOverlay must be used within ModalProvider")
  return ctx
}

/** Takes the native focus from what is inside `box` while it is covered, and gives it back after. A focused element
 *  hears every key that the top dialog leaves alone. The renderer focuses what a press hit only after the press ran, so
 *  a press that opens a dialog focuses the list that this dialog has just covered. */
function useCoveredFocus(box: Accessor<BoxRenderable | undefined>, covered: Accessor<boolean>): void {
  const renderer = useRenderer()
  let held: Renderable | undefined
  const release = (): void => {
    const focused = renderer.currentFocusedRenderable
    if (focused === null || !untrack(covered) || !box()?.hasFocusedDescendant) return
    held = focused
    focused.blur()
  }
  createEffect(on(covered, (isCovered) => {
    if (isCovered) { release(); return }
    held?.focus()
    held = undefined
  }))
  renderer.on("focused_renderable", release)
  onCleanup(() => { renderer.off("focused_renderable", release) })
}

/** The transparent backdrop owns hit testing without repainting the transcript.
 *  Centered dialogs require explicit dismissal; anchored popovers also close
 *  on a click on the backdrop, which starts under the uncovered rows. A covered
 *  layer stays mounted and hidden, so it keeps its scroll places and folds. */
function Backdrop(props: ParentProps<{ clipboard: Clipboard; anchor: (() => { left: number; top: number }) | undefined; uncoveredRows: number | undefined; covered: boolean; onDismiss: () => void }>) {
  let layer: BoxRenderable | undefined
  useCoveredFocus(() => layer, () => props.covered)
  const dimensions = useTerminalSize()
  const copySelection = useCopySelection(untrack(() => props.clipboard))
  const top = () => props.uncoveredRows ?? 0

  return (
    <box
      ref={(box: BoxRenderable) => { layer = box }}
      visible={!props.covered}
      onMouseDown={() => { if (props.anchor) props.onDismiss() }}
      onMouseUp={() => {
        copySelection()
      }}
      width={dimensions().width}
      height={Math.max(0, dimensions().height - top())}
      alignItems="center"
      justifyContent="center"
      position="absolute"
      zIndex={3000}
      left={0}
      top={top()}
    >
      <box
        position={props.anchor ? "absolute" : "relative"}
        left={props.anchor?.().left}
        top={props.anchor && props.anchor().top - top()}
        onMouseDown={(event) => event.stopPropagation()}
        onMouseUp={(event) => {
          copySelection()
          event.stopPropagation()
        }}
      >
        {props.children}
      </box>
    </box>
  )
}

/** Builds an entry's element outside the backdrop's tracked insert. A
 *  builder that reads a signal while it builds must not subscribe its own
 *  mount: the entry would remount on each change and lose its local state.
 *  Values that change while the entry is open reach it as accessors. */
function renderEntry(element: JSX.Element | (() => JSX.Element)): JSX.Element {
  return typeof element === "function" ? untrack(element) : element
}

/** Holds the terminal's one overlay state and the contexts that reach it. The
 *  layers render in `OverlayHost`, which the shell mounts inside its own
 *  providers, so a viewer or a dialog inherits every context the shell provides. */
export function ModalProvider(props: ParentProps) {
  const overlay = createOverlayLayers()
  const renderer = useRenderer()

  // Everything under an open modal is background: a highlight made before the
  // modal opened must not stay lit behind the scrim, so opening any modal
  // entry drops the renderer's selection. New highlights cannot start outside
  // the modal because the scrim wins the hit test, and the rows that an entry
  // leaves uncovered hold no selectable text.
  createEffect(() => {
    if (overlay.isOpen()) renderer.clearSelection()
  })

  // Pure overlay provider. The prompt owns its own cursor (createComposerFocus),
  // reacting to whether both layers are empty, so opening or closing an overlay needs
  // no focus bookkeeping here. The shell routes keys and pastes to the layers.
  return <OverlayScope layers={overlay}>{props.children}</OverlayScope>
}

/** Gives everything under it `layers` as its dialogs and viewers. A terminal
 *  can draw an image over the text of a dialog, so images hide under one, and
 *  while `covered` says that something else hides this part of the screen. */
export function OverlayScope(props: ParentProps<{ readonly layers: OverlayLayers; readonly covered?: () => boolean }>) {
  const overlay = untrack(() => props.layers)
  const uncovered = () => {
    const dialog = overlay.dialog.stack.at(-1)
    return overlay.viewer.stack.length === 0 && (dialog === undefined || dialog.drawnByOpener === true) && !props.covered?.()
  }
  return (
    <OverlayCtx.Provider value={overlay}>
      <ModalCtx.Provider value={overlay.dialog}>
        <AttachmentImagesProvider value={{ visible: uncovered, open: (image, label) => openImageViewer(overlay.viewer, image, label) }}>
          {props.children}
        </AttachmentImagesProvider>
      </ModalCtx.Provider>
    </OverlayCtx.Provider>
  )
}

/** Renders the viewer layer and the dialogs of the enclosing `ModalProvider`
 *  above everything else on the screen. Only the top dialog shows, and the
 *  ones under it stay mounted. */
export function OverlayHost(props: { clipboard: Clipboard }) {
  const overlay = useOverlay()
  const openImage = (image: UserMessageImage, label: string) => openImageViewer(overlay.viewer, image, label)
  const drawnDialogs = createMemo(() => overlay.dialog.stack.filter((entry) => !entry.drawnByOpener))
  return (
    <box position="absolute" zIndex={3000}>
      <For each={overlay.viewer.stack}>{(entry) =>
        <AttachmentImagesProvider value={{ visible: () => overlay.viewer.stack.at(-1) === entry && overlay.dialog.stack.length === 0, open: openImage }}>
        <Backdrop clipboard={props.clipboard} anchor={entry.anchor} uncoveredRows={entry.uncoveredRows} covered={false} onDismiss={() => { if (overlay.viewer.stack.at(-1) === entry) overlay.viewer.pop() }}>
          {renderEntry(entry.element)}
        </Backdrop>
        </AttachmentImagesProvider>
      }</For>
      <For each={drawnDialogs()}>{(entry) => {
        const isTop = () => overlay.dialog.stack.at(-1) === entry
        return <AttachmentImagesProvider value={{ visible: isTop, open: openImage }}>
        <Backdrop clipboard={props.clipboard} anchor={entry.anchor} uncoveredRows={entry.uncoveredRows} covered={!isTop()} onDismiss={() => { if (isTop()) overlay.dialog.pop() }}>
          {renderEntry(entry.element)}
        </Backdrop>
        </AttachmentImagesProvider>
      }}</For>
    </box>
  )
}
