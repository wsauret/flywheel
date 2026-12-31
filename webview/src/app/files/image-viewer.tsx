import { createMemo, createSignal, onCleanup, onMount, type JSX } from "solid-js"
import type { HydratedOutputBlockBody } from "../../../../src/protocol/transcript/transcript-protocol-types.js"
import { ViewerDialog } from "./viewer-dialog.js"
import { bindImagePinch, clampZoom, IMAGE_ZOOM } from "./image-zoom.js"

type AttachmentImage = NonNullable<HydratedOutputBlockBody["images"]>[number]

/** A native modal keeps focus and the retained image independent of transcript layout. */
export function ImageViewer(props: { image: AttachmentImage; label: string; onClose: () => void }) {
  const zoom = createImageZoom()
  return <ViewerDialog label={props.label} closeLabel="Close image" onClose={props.onClose} onKeyDown={zoom.onKeyDown} dialogRef={zoom.dialogRef}>
    {zoom.view(() => `data:${props.image.mediaType};base64,${props.image.data}`, () => props.label)}
  </ViewerDialog>
}

/** The zoomed image of one viewer dialog: a pinch and the zoom keys act on the
 *  whole dialog, and `view` draws the scrolled image with its controls. */
export function createImageZoom() {
  let dialog!: HTMLDialogElement
  let viewport!: HTMLDivElement
  let image!: HTMLImageElement
  const [zoom, setZoom] = createSignal(1)
  const [natural, setNatural] = createSignal({ width: 0, height: 0 })
  const [bounds, setBounds] = createSignal({ width: 0, height: 0 })
  const width = createMemo(() => {
    const size = natural()
    const area = bounds()
    if (!size.width || !size.height) return undefined
    const fitted = Math.min(size.width, area.width, area.height * size.width / size.height)
    return `${fitted * zoom()}px`
  })
  const zoomBy = (factor: number) => setZoom((value) => clampZoom(value * factor))
  const reset = () => { setZoom(1); viewport.scrollTo({ left: 0, top: 0, behavior: "instant" }) }
  const View = (view: { readonly src: string; readonly label: string; readonly onError?: (() => void) | undefined }): JSX.Element => {
    onMount(() => {
      const observer = new ResizeObserver(() => setBounds({ width: viewport.clientWidth, height: viewport.clientHeight }))
      observer.observe(viewport)
      bindImagePinch(dialog, { viewport, image, zoom, setZoom })
      onCleanup(() => { observer.disconnect() })
    })
    return <>
      <div ref={(element) => { viewport = element }} class="viewer-viewport" tabIndex={0} autofocus aria-label="Image, scroll to inspect">
        <img ref={(element) => { image = element }} src={view.src} alt={view.label}
          style={{ width: width() }}
          onError={() => view.onError?.()}
          onLoad={(event) => {
            setNatural({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })
            // `autofocus` acts only as the dialog opens. An image that joins an open one takes the focus once it
            // loads: a viewport that left with the focus would leave Save unconfirmed (`focusUnconfirmed`).
            viewport.focus()
          }} />
      </div>
      <footer class="viewer-controls">
        <button class="ghost-text" aria-label="Zoom out" disabled={zoom() <= IMAGE_ZOOM.min} onClick={() => zoomBy(0.5)}>-</button>
        <button class="ghost-text" onClick={reset}>Fit</button>
        <button class="ghost-text" aria-label="Zoom in" disabled={zoom() >= IMAGE_ZOOM.max} onClick={() => zoomBy(2)}>+</button>
      </footer>
    </>
  }
  return {
    dialogRef(element: HTMLDialogElement) { dialog = element },
    onKeyDown(event: KeyboardEvent) {
      if (event.key === "+" || event.key === "=") { event.preventDefault(); zoomBy(2) }
      else if (event.key === "-") { event.preventDefault(); zoomBy(0.5) }
      else if (event.key === "0") { event.preventDefault(); reset() }
    },
    view: (src: () => string, label: () => string, onError?: () => void) => <View src={src()} label={label()} onError={onError} />,
  }
}
