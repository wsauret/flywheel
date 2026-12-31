import { createMemo, createSignal, Index, Show } from "solid-js"

import type { ResidentBody } from "../../../../../../src/protocol/client/chat/transcript/transcript-view.js"
import { ImageViewer } from "../../../files/image-viewer.js"
import "../../../../styles/question-image.css"

/** The previews of the images of a message or of an opened tool row, in order.
 *  The row states only their count, so each box has one fixed size, and nothing moves
 *  when the bytes arrive (PI-INTERACTION-062). Activating a box opens its
 *  saved image in the viewer. An image that the fetched body does not hold
 *  keeps its box, which says so. `names` holds one line for each image, which
 *  stands for the picture where it cannot show. */
export function ImageBoxes(props: { readonly count: number; readonly names: string | undefined; readonly body: ResidentBody | undefined }) {
  const [viewing, setViewing] = createSignal<number>()
  const boxes = createMemo(() => Array.from({ length: props.count }, (_, index) => props.body?.images?.[index]))
  const viewed = () => { const index = viewing(); return index === undefined ? undefined : boxes()[index] }
  const names = createMemo(() => props.names?.split("\n") ?? [])
  const missing = () => props.body !== undefined && props.body.newer === undefined
  return <>
    <Show when={props.count > 0}>
      <div class="image-boxes">
        <Index each={boxes()}>{(image, index) => {
          const label = `Image #${index + 1}`
          return <button type="button" class="image-box" aria-disabled={image() === undefined ? "true" : undefined}
            aria-label={image() !== undefined ? `View ${label}` : `${missing() ? "Image unavailable" : "Loading image"}: ${label}`}
            onClick={() => { if (image() !== undefined) setViewing(index) }}>
            <Show when={image()} fallback={<Show when={missing()}><span class="question-image-note">Image unavailable</span></Show>}>
              {(shown) => <img src={`data:${shown().mediaType};base64,${shown().data}`} alt={names()[index] ?? ""} decoding="async" />}
            </Show>
          </button>
        }}</Index>
      </div>
    </Show>
    <Show when={viewed()}>{(image) => <ImageViewer image={image()} label={`Image #${(viewing() ?? 0) + 1}`} onClose={() => setViewing(undefined)} />}</Show>
  </>
}
