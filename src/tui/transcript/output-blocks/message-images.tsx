/** @jsxImportSource @opentui/solid */

import type { QuestionImage, UserMessageImage } from "@infra/substrate/events/output-blocks"
import { useTheme } from "@tui/context/theme"
import { useBodyToggle } from "@tui/transcript/output-blocks/use-body-toggle.js"
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show, untrack } from "solid-js"
import type { QuestionImageAddress } from "../../../protocol/client/chat/questions/question-images.js"
import type { QuestionImageResult } from "../../../protocol/session/question-protocol-types.js"
import { useRowWidth } from "@tui/context/transcript/row-width.js"
import { useTranscriptViewportHeight } from "@tui/context/transcript/transcript-viewport.js"
import { createMeasuredWidth } from "@tui/components/layout/create-measured-width.js"
import { AttachmentImage } from "@tui/components/image/attachment-image.js"
import { ImageClip } from "@tui/components/image/image-clip.js"
import { useAttachmentImages, useQuestionImages } from "@tui/context/attachment-images.js"

/** A clickable preview of retained image bytes. `rows` caps its height below
 *  the default, a third of the viewport up to ten rows. With the image's
 *  pixel size in `pixels`, the preview takes its final size before `image`
 *  arrives and opens only once it has. An image that the terminal cannot
 *  decode says so in place of the View line, also without a viewer action, and
 *  does not open, because the viewer uses the same decoder. `note` replaces
 *  either line. */
function ImagePreview(props: { image: UserMessageImage | undefined; pixels?: QuestionImage; width: number; label: string; rows?: number; note?: string }) {
  const viewportHeight = useTranscriptViewportHeight()
  const presentation = useAttachmentImages()
  const { theme } = useTheme()
  const [undrawable, setUndrawable] = createSignal<string>()
  const failed = () => props.image !== undefined && undrawable() === props.image.data
  const line = () => props.note ?? (failed() ? `${props.label}: the terminal cannot show this image` : presentation.open ? `View ${props.label}` : undefined)
  const click = useBodyToggle(() => presentation.open !== undefined && props.image !== undefined && !failed(), () => { if (props.image) presentation.open?.(props.image, props.label) })
  return <ImageClip selectable={false} border={false} flexDirection="column"
    {...click.handlers}>
    <AttachmentImage image={props.image} pixels={props.pixels} width={Math.min(60, props.width)}
      height={Math.min(props.rows ?? 10, Math.floor(viewportHeight() / 3))} onError={() => setUndrawable(props.image?.data)} />
    <Show when={line()}>
      {(text) => <text selectable={false} fg={click.hovered() ? theme.primary : theme.textMuted}>{text()}</text>}
    </Show>
  </ImageClip>
}

/** The preview of one image that an agent showed with a question or a
 *  choice. Its box takes its final size from the image's pixel size in the
 *  question row before the bytes arrive (PI-INTERACTION-195), and an image
 *  whose stored content is gone keeps that box and says so. Outside a shell
 *  no reads exist, and the question shows its text alone. */
export function QuestionImagePreview(props: { address: QuestionImageAddress; size: QuestionImage; label: string; width: number; rows?: number }) {
  const reads = useQuestionImages()
  const [result, setResult] = createSignal<QuestionImageResult>()
  const key = createMemo(() => JSON.stringify([props.address.sessionId, props.address.toolUseId, props.address.question, props.address.choiceId ?? null]))
  createEffect(on(key, () => {
    if (!reads) return
    let current = true
    onCleanup(() => { current = false })
    const address = untrack(() => props.address)
    const held = reads.held(address)
    setResult(held)
    if (!held) void reads.read(address).then((loaded) => { if (current) setResult(loaded) })
  }))
  const image = () => { const value = result(); return value?.kind === "image" ? { mediaType: value.mediaType, data: value.data } : undefined }
  return <Show when={reads}>
    <ImagePreview image={image()} pixels={props.size} width={props.width} label={props.label} rows={props.rows}
      note={result()?.kind === "missing" ? `${props.label}: image unavailable` : undefined} />
  </Show>
}

/** The previews of the images of a message, in attachment order. */
export function MessageImages(props: { images: readonly UserMessageImage[] | undefined }) {
  const row = useRowWidth()
  const measured = createMeasuredWidth(() => row.width() - 2)
  return <Show when={props.images?.length}>
    <box ref={measured.ref} width="100%" flexDirection="column">
      <For each={props.images}>{(image, index) => <ImagePreview image={image} width={measured.width()} label={`Image #${index() + 1}`} />}</For>
    </box>
  </Show>
}
