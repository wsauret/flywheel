import type { RuntimeConnection } from "../../../../src/protocol/client/runtime/connection.js"
import { explainedByConnection } from "../../../../src/protocol/client/runtime/connection-failures.js"
import { LINKED_FILE_LIMIT_BYTES, type LinkedFileQuery, type LinkedFileRefusal } from "../../../../src/protocol/transcript/linked-file-protocol-types.js"
import { describeFailure } from "../../client/format/failure-message.js"

/** One file link, as the text that holds it names it. `line` is where the viewer opens a text file. */
export type FileLink = Pick<LinkedFileQuery, "sessionId" | "blockId" | "path"> & { readonly line?: number }

/** A file that arrived whole. `path` is its real location on its machine. */
export interface LinkedFile {
  readonly name: string
  readonly path: string
  readonly bytes: Uint8Array<ArrayBuffer>
}

export interface LinkedFileProgress {
  readonly path: string
  readonly received: number
  readonly size: number
}

export type LinkedFileOutcome =
  | { readonly kind: "ready"; readonly file: LinkedFile }
  /** `again` means that another read can succeed with nothing else changed. */
  | { readonly kind: "failed"; readonly message: string; readonly again: boolean }

const REFUSALS = {
  missing: "There is no file at this path.",
  "not-a-file": "This path is a folder or a special file. Only regular files open here.",
  outside: "This file is outside this session's folder. Ask the agent to copy it into this session, then open the new link.",
  "too-large": `This file is over ${LINKED_FILE_LIMIT_BYTES / 1024 / 1024} MB, the limit for opening a file here.`,
  changed: "This file changed while it transferred.",
} satisfies { readonly [Reason in LinkedFileRefusal]: string }

/** Reads one linked file in pieces, one query at a time, so that other
 *  messages pass between two of them. `read` resolves to undefined after
 *  `signal` aborts, and asks for nothing more. A read after a lost connection
 *  continues from the pieces that arrived. */
export function linkedFileTransfer(connection: Pick<RuntimeConnection, "query">, { sessionId, blockId, path }: FileLink) {
  let held: (LinkedFile & { readonly version: string }) | undefined
  let received = 0
  return {
    async read(signal: AbortSignal, onProgress: (progress: LinkedFileProgress) => void): Promise<LinkedFileOutcome | undefined> {
      try {
        while (!signal.aborted) {
          const answer = await connection.query({
            type: "linkedFile", sessionId, blockId, path, offset: received, ...(held === undefined ? {} : { version: held.version }),
          }, { signal })
          if (signal.aborted) return undefined
          if (answer.kind === "refused") {
            held = undefined
            received = 0
            return { kind: "failed", message: REFUSALS[answer.reason], again: answer.reason === "changed" }
          }
          held ??= { name: answer.name, path: answer.path, version: answer.version, bytes: new Uint8Array(answer.size) }
          const piece = Uint8Array.from(atob(answer.data), (character) => character.charCodeAt(0))
          held.bytes.set(piece, received)
          received += piece.byteLength
          onProgress({ path: held.path, received, size: answer.size })
          if (received >= answer.size) return { kind: "ready", file: held }
        }
        return undefined
      } catch (cause) {
        if (signal.aborted) return undefined
        return { kind: "failed", again: true, message: explainedByConnection(cause) ? "The connection to Flywheel was lost." : `This file did not open: ${describeFailure(cause)}` }
      }
    },
  }
}

/** Saves bytes that are already here, inside the person's tap: a browser opens
 *  the share sheet only for a fresh one. The type names no format, so nothing
 *  that receives the file runs or shows it. A touch device gets the share
 *  sheet, where Save to Files is, and any other device a download. */
export async function saveLinkedFile({ name, bytes }: LinkedFile, page: Window = window): Promise<void> {
  const file = new File([bytes], name, { type: "application/octet-stream" })
  const { navigator, document } = page
  if (page.matchMedia("(pointer: coarse)").matches && "canShare" in navigator && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file] })
    } catch (cause) {
      // The person closed the share sheet.
      if (!(cause instanceof DOMException && cause.name === "AbortError")) throw cause
    }
    return
  }
  const url = URL.createObjectURL(file)
  const anchor = document.createElement("a")
  anchor.href = url
  anchor.download = name
  anchor.click()
  // The browser reads the address after the click returns.
  setTimeout(() => { URL.revokeObjectURL(url) }, 60_000)
}
