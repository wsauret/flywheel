/** @jsxImportSource @opentui/solid */

import type { UserMessageImage } from "@infra/substrate/events/output-blocks"
import type { ImageRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, on, onCleanup } from "solid-js"
import { useAttachmentImages } from "@tui/context/attachment-images.js"

/** Renders retained attachment bytes within cell bounds, scaled only for presentation.
 *  Without `pixels` the image takes no rows until its bytes decode. With the
 *  image's pixel size in `pixels`, it takes its fitted cells at once, also
 *  while `image` is not there yet, so nothing below it moves when it loads.
 *  `onError` reports bytes that the terminal cannot decode. */
export function AttachmentImage(props: {
  image: UserMessageImage | undefined
  pixels?: { readonly width: number; readonly height: number }
  width: number
  height: number
  zoom?: number
  onError?: () => void
}) {
  const presentation = useAttachmentImages()
  const [source, setSource] = createSignal<Uint8Array>()
  const [loaded, setLoaded] = createSignal(false)
  const [renderable, setRenderable] = createSignal<ImageRenderable>()
  createEffect(on(() => props.image?.data, (data) => {
    setLoaded(false)
    if (data === undefined) return
    const timer = setTimeout(() => setSource(Buffer.from(data, "base64")), 0)
    onCleanup(() => clearTimeout(timer))
  }))
  const size = createMemo(() => {
    const node = renderable()
    const pixels = props.pixels
    if ((!loaded() && !pixels) || !node || props.width < 1 || props.height < 1) return { width: Math.max(1, props.width), height: 0 }
    const fitted = node.getFittedSize(Math.max(1, props.width), Math.max(1, props.height), undefined, pixels?.width, pixels?.height)
    const zoom = props.zoom ?? 1
    return { width: fitted.width * zoom, height: fitted.height * zoom }
  })
  return <image
    ref={setRenderable}
    source={source()}
    width={size().width}
    height={size().height}
    flexShrink={0}
    visible={presentation.visible()}
    fit="fit"
    protocol="auto"
    onLoad={() => setLoaded(true)}
    onError={() => props.onError?.()}
  />
}
