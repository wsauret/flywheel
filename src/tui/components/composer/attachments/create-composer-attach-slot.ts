import type { AttachmentAppender } from "./composer-attachments.js"

type AttachCapture = () => AttachmentAppender | undefined

/** The one way something outside the prompt puts attachments into it. Each
 *  composer registers a capture function when its textarea mounts; `/attach`
 *  captures one destination before it starts asynchronous work. The newest
 *  registration that answers a sink wins, so a viewer's composer in front of
 *  the chat composer takes the files, and the chat composer takes them again
 *  once the viewer's registration ends. */
export interface ComposerAttachSlot {
  /** Answers the function that ends this registration. Registering a capture
   *  that is already registered keeps its place. */
  register(capture: AttachCapture): () => void
  capture(): AttachmentAppender | undefined
}

export function createComposerAttachSlot(): ComposerAttachSlot {
  const captures: AttachCapture[] = []
  return {
    register(capture) {
      if (!captures.includes(capture)) captures.push(capture)
      return () => {
        const at = captures.indexOf(capture)
        if (at >= 0) captures.splice(at, 1)
      }
    },
    capture() {
      for (const capture of captures.toReversed()) {
        const append = capture()
        if (append) return append
      }
      return undefined
    },
  }
}
