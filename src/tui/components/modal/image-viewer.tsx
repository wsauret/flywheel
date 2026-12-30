/** @jsxImportSource @opentui/solid */

import type { UserMessageImage } from "@infra/substrate/events/output-blocks"
import type { ScrollBoxRenderable } from "@opentui/core"
import { useTerminalSize } from "@tui/context/terminal-size.js"
import { createSignal } from "solid-js"
import { useTheme } from "@tui/context/theme.js"
import { AttachmentImage } from "../image/attachment-image.js"
import { Button } from "../controls/button.js"
import { ModalFrame, MODAL_FRAME_HORIZONTAL_INSET } from "./modal-frame.js"
import type { ModalContext } from "../modal-stack.js"

function createImageZoom() {
  const [zoom, setZoom] = createSignal(1)
  const smaller = () => Math.max(0.25, zoom() / 2)
  const larger = () => Math.min(16, zoom() * 2)
  return {
    zoom,
    reset: () => setZoom(1),
    increase: () => setZoom(larger()),
    decrease: () => setZoom(smaller()),
    atMinimum: () => zoom() === smaller(),
    atMaximum: () => zoom() === larger(),
  }
}

/** Opens retained image bytes above their owner; closing never changes the message. */
export function openImageViewer(viewer: Pick<ModalContext, "push">, image: UserMessageImage, label: string): void {
  const { zoom, reset, increase, decrease, atMinimum, atMaximum } = createImageZoom()
  let scroll: ScrollBoxRenderable | undefined
  const fit = () => { reset(); scroll?.scrollTo({ x: 0, y: 0 }) }
  const handle = viewer.push(() => {
    const dimensions = useTerminalSize()
    const { theme } = useTheme()
    const width = () => Math.max(MODAL_FRAME_HORIZONTAL_INSET + 1, dimensions().width - 4)
    const height = () => Math.max(1, dimensions().height - 10)
    const imageWidth = () => Math.max(1, width() - MODAL_FRAME_HORIZONTAL_INSET - 1)
    return <ModalFrame title={label} width={width()} onClose={() => handle.close()}>
      <scrollbox ref={(node: ScrollBoxRenderable) => { scroll = node }}
        width={imageWidth()} height={height()} scrollX scrollY>
        <AttachmentImage image={image} width={imageWidth()} height={height()} zoom={zoom()} />
      </scrollbox>
      <box flexDirection="row" gap={1}>
        <Button label="-" onPress={decrease} disabled={atMinimum()} />
        <Button label="Fit" onPress={fit} />
        <Button label="+" onPress={increase} disabled={atMaximum()} />
        <Button label="Close" onPress={() => handle.close()} />
      </box>
      <text fg={theme.textMuted}>arrows scroll · +/- zoom · 0 fit · esc close</text>
    </ModalFrame>
  }, {
    onKey: (event) => {
      switch (event.name) {
        case "escape": handle.close(); break
        case "+": case "=": increase(); break
        case "-": decrease(); break
        case "0": fit(); break
        case "up": scroll?.scrollBy({ x: 0, y: -3 }); break
        case "down": scroll?.scrollBy({ x: 0, y: 3 }); break
        case "left": scroll?.scrollBy({ x: -5, y: 0 }); break
        case "right": scroll?.scrollBy({ x: 5, y: 0 }); break
        default: return
      }
      event.preventDefault?.()
    },
  })
}
