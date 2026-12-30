import { createEffect, createMemo, createSignal, on, onCleanup, Show } from "solid-js"

import type { FrontendQuestionEntry } from "../../../../client/questions/question-answer.js"
import { questionImageReads, type QuestionImageAddress, type QuestionImageReads } from "../../../../../../src/protocol/client/chat/questions/question-images.js"
import type { QuestionImageResult } from "../../../../../../src/protocol/session/question-protocol-types.js"
import { useClient } from "../../../client-context.js"
import { ImageViewer } from "./image-viewer.js"
import "../../../../styles/question-image.css"

type QuestionImageSize = NonNullable<FrontendQuestionEntry["image"]>

const sameAddress = (a: QuestionImageAddress, b: QuestionImageAddress) =>
  a.sessionId === b.sessionId && a.toolUseId === b.toolUseId && a.question === b.question && a.choiceId === b.choiceId

/** The preview of one image that an agent showed with a question or with one
 *  of its choices (PI-INTERACTION-195). The question row states only the
 *  image's size, so the box takes its final shape from that size before the
 *  bytes arrive, and nothing moves when they do (PI-INTERACTION-062). The
 *  connection's question image reads retry a failed read on their own and
 *  keep the few latest images, so a pending question that becomes a history
 *  row draws its image at once (PI-INTERACTION-063).
 *
 *  The box is its own button. Activating it opens the image viewer; a choice
 *  is still picked only by its own row. A `missing` read stays an empty box
 *  that says so. */
export function QuestionImage(props: {
  readonly reads?: QuestionImageReads | undefined
  readonly sessionId: string
  readonly toolUseId: string
  /** The question's index in its block. */
  readonly question: number
  /** The option the image belongs to; absent for the question's own image. */
  readonly choiceId?: string | undefined
  readonly image: QuestionImageSize
  /** What the image shows, such as the choice's label. */
  readonly label: string
}) {
  const reads = props.reads ?? questionImageReads(useClient().connection)
  const address = createMemo((): QuestionImageAddress => ({
    sessionId: props.sessionId,
    toolUseId: props.toolUseId,
    question: props.question,
    ...(props.choiceId === undefined ? {} : { choiceId: props.choiceId }),
  }), undefined, { equals: sameAddress })
  const [reading, setReading] = createSignal<QuestionImageResult | undefined>(reads.held(address()))
  const [viewing, setViewing] = createSignal(false)
  createEffect(on(address, (current) => {
    const held = reads.held(current)
    setReading(held)
    if (held) return
    let live = true
    onCleanup(() => { live = false })
    void reads.read(current).then((result) => { if (live) setReading(result) })
  }))

  const shown = createMemo(() => {
    const value = reading()
    return value?.kind === "image" ? { mediaType: value.mediaType, data: value.data } : undefined
  })
  const missing = () => reading()?.kind === "missing"

  return (
    <div class="question-image-frame">
      <button
        type="button"
        class="question-image"
        data-state={reading()?.kind ?? "loading"}
        aria-label={shown() !== undefined ? `View image: ${props.label}` : `${missing() ? "Image unavailable" : "Loading image"}: ${props.label}`}
        aria-disabled={shown() === undefined ? "true" : undefined}
        style={{
          "aspect-ratio": `${props.image.width} / ${props.image.height}`,
          "--question-image-width": `${props.image.width}px`,
          "--question-image-ratio": `${props.image.width / props.image.height}`,
        }}
        onClick={() => { if (shown() !== undefined) setViewing(true) }}
      >
        <Show when={shown()}>{(image) => <img src={`data:${image().mediaType};base64,${image().data}`} alt="" decoding="async" />}</Show>
        <Show when={missing()}><span class="question-image-note">Image unavailable</span></Show>
      </button>
      <Show when={viewing() ? shown() : undefined}>{(image) => <ImageViewer image={image()} label={props.label} onClose={() => setViewing(false)} />}</Show>
    </div>
  )
}
