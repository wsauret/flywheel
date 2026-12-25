import type { ImagePart } from "../../../infra/providers/llm/tool-output-part-schema.js"
import { firstOpaquePixel, resizeImageWithin } from "../../agent-runtime/tools/read/image-resize.js"
import { MAX_FINALIZED_IMAGE_BYTES } from "../../agent-runtime/tools/results/truncation.js"

/** What the program says about the picture that it captured. */
export interface Capture {
  readonly width: number
  readonly height: number
  readonly scale_factor: number
}

/** Where a picture that the agent received lies in its window. */
export interface PicturePosition {
  /** Capture pixels for each pixel of the received picture. */
  readonly across: number
  readonly down: number
  /** The capture pixel at which the window starts. */
  readonly left: number
  readonly top: number
  readonly scale: number
}

interface WindowPicture {
  readonly image: ImagePart
  readonly text: string
  readonly position: PicturePosition
}

/** Fits one captured picture of `window` for the model, which names the window as its source (PI-AGENT-169). Undefined
 *  when the bytes are not the picture that the program described. */
export async function windowPicture(window: string, bytes: Buffer, capture: Capture): Promise<WindowPicture | undefined> {
  if (bytes.toString("latin1", 0, 8) !== "\x89PNG\r\n\x1a\n") return undefined
  const [image, start] = await Promise.all([resizeImageWithin(bytes, MAX_FINALIZED_IMAGE_BYTES), firstOpaquePixel(bytes)])
  if (image.kind !== "decoded" || !start || image.originalWidth !== capture.width || image.originalHeight !== capture.height) return undefined
  return {
    image: { type: "image", mediaType: image.mimeType, data: image.data, source: `window ${window}` },
    text: `Picture of window ${window}, ${image.width}x${image.height} pixels. For clickPoint, give x and y in pixels of this picture.`,
    position: { across: capture.width / image.width, down: capture.height / image.height, ...start, scale: capture.scale_factor },
  }
}

/** The point of the window that a pixel of its picture shows, in the units of the program's window coordinates.
 *  A macOS capture holds the shadow around the window and has `scale` pixels for each point, and the program takes
 *  points there. On Windows and Linux the capture is exactly the window, and the program takes its pixels. */
export function windowPoint({ across, down, left, top, scale }: PicturePosition, x: number, y: number, platform: NodeJS.Platform): string {
  const unit = platform === "darwin" ? scale : 1
  return `${(x * across - left) / unit},${(y * down - top) / unit}`
}
