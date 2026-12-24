import { createMemo, createSignal, onCleanup, onMount } from "solid-js"
import type { HydratedOutputBlockBody } from "../../../../../../src/protocol/transcript/transcript-protocol-types.js"
import { bindImagePinch, clampZoom, IMAGE_ZOOM } from "./image-zoom.js"
import "../../../../styles/image-viewer.css"

type AttachmentImage = NonNullable<HydratedOutputBlockBody["images"]>[number]

/** A native modal keeps focus and the retained image independent of transcript layout. */
export function ImageViewer(props: { image: AttachmentImage; label: string; onClose: () => void }) {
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
  onMount(() => {
    const observer = new ResizeObserver(() => setBounds({ width: viewport.clientWidth, height: viewport.clientHeight }))
    observer.observe(viewport)
    bindImagePinch(dialog, { viewport, image, zoom, setZoom })
    dialog.showModal()
    viewport.focus()
    onCleanup(() => { observer.disconnect(); dialog.close() })
  })
  return <dialog ref={(element) => { dialog = element }} class="image-viewer" aria-label={props.label}
    onCancel={(event) => { event.preventDefault(); props.onClose() }}
    onKeyDown={(event) => {
      // The dialog owns its keys: Escape closes it through the cancel event,
      // and an owner around it, such as a question panel that Escape skips,
      // must not also take the key.
      if (event.key === "Escape") event.stopPropagation()
      else if (event.key === "+" || event.key === "=") { event.preventDefault(); zoomBy(2) }
      else if (event.key === "-") { event.preventDefault(); zoomBy(0.5) }
      else if (event.key === "0") { event.preventDefault(); reset() }
    }}>
    <header class="image-viewer-header">
      <strong>{props.label}</strong>
      <button class="ghost-text" aria-label="Close image" onClick={props.onClose}>Close</button>
    </header>
    <div ref={(element) => { viewport = element }} class="image-viewer-viewport" tabIndex={0} aria-label="Image, scroll to inspect">
      <img ref={(element) => { image = element }} src={`data:${props.image.mediaType};base64,${props.image.data}`} alt={props.label}
        style={{ width: width() }}
        onLoad={(event) => setNatural({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })} />
    </div>
    <footer class="image-viewer-controls">
      <button class="ghost-text" aria-label="Zoom out" disabled={zoom() <= IMAGE_ZOOM.min} onClick={() => zoomBy(0.5)}>-</button>
      <button class="ghost-text" onClick={reset}>Fit</button>
      <button class="ghost-text" aria-label="Zoom in" disabled={zoom() >= IMAGE_ZOOM.max} onClick={() => zoomBy(2)}>+</button>
    </footer>
  </dialog>
}
