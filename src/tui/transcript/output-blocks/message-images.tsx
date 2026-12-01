/** @jsxImportSource @opentui/solid */

import type { UserMessageImage } from "@infra/substrate/events/output-blocks"
import { useTheme } from "@tui/context/theme"
import { useBodyToggle } from "@tui/transcript/output-blocks/use-body-toggle.js"
import { For, Show } from "solid-js"
import { useRowWidth } from "@tui/context/transcript/row-width.js"
import { useTranscriptViewportHeight } from "@tui/context/transcript/transcript-viewport.js"
import { createMeasuredWidth } from "@tui/components/layout/create-measured-width.js"
import { AttachmentImage } from "@tui/components/image/attachment-image.js"
import { ImageClip } from "@tui/components/image/image-clip.js"
import { useAttachmentImages } from "@tui/context/attachment-images.js"

function ImagePreview(props: { image: UserMessageImage; width: number; label: string }) {
  const viewportHeight = useTranscriptViewportHeight()
  const presentation = useAttachmentImages()
  const { theme } = useTheme()
  const click = useBodyToggle(() => presentation.open !== undefined, () => presentation.open?.(props.image, props.label))
  return <ImageClip selectable={false} border={false} flexDirection="column"
    {...click.handlers}>
    <AttachmentImage image={props.image} width={Math.min(60, props.width)}
      height={Math.min(10, Math.floor(viewportHeight() / 3))} />
    <Show when={presentation.open}><text selectable={false} fg={click.hovered() ? theme.primary : theme.textMuted}>View {props.label}</text></Show>
  </ImageClip>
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
