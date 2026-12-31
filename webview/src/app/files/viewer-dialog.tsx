import { onCleanup, onMount, Show, type JSX } from "solid-js"
import "../../styles/viewer.css"

/** A native modal over the client. It keeps the focus and the page behind it:
 *  the transcript stays mounted where the reader left it, and the control that
 *  opened the dialog gets the focus back. */
export function ViewerDialog(props: {
  readonly label: string
  /** A second line under the label, such as a file's path. */
  readonly detail?: string | undefined
  readonly closeLabel: string
  readonly onClose: () => void
  readonly onKeyDown?: (event: KeyboardEvent) => void
  readonly dialogRef?: (element: HTMLDialogElement) => void
  readonly closeRef?: (element: HTMLButtonElement) => void
  readonly actions?: JSX.Element
  readonly children: JSX.Element
}) {
  let dialog!: HTMLDialogElement
  onMount(() => {
    dialog.showModal()
    onCleanup(() => { dialog.close() })
  })
  return <dialog ref={(element) => { dialog = element; props.dialogRef?.(element) }} class="viewer" aria-label={props.label}
    onCancel={(event) => { event.preventDefault(); props.onClose() }}
    onKeyDown={(event) => {
      // The dialog owns its keys: Escape closes it through the cancel event,
      // and an owner around it, such as a question panel that Escape skips,
      // must not also take the key.
      if (event.key === "Escape") event.stopPropagation()
      else props.onKeyDown?.(event)
    }}
    // The client around the dialog reads a touch as a swipe out of the chat.
    // It listens on its own element, so a handler that Solid delegates to the
    // document would run too late to stop it.
    on:touchstart={(event: TouchEvent) => { event.stopPropagation() }}>
    <header class="viewer-header">
      <div class="viewer-title">
        <strong>{props.label}</strong>
        <Show when={props.detail}><span class="viewer-detail">{props.detail}</span></Show>
      </div>
      {props.actions}
      <button ref={(element) => { props.closeRef?.(element) }} class="ghost-text" aria-label={props.closeLabel} onClick={props.onClose}>Close</button>
    </header>
    {props.children}
  </dialog>
}
