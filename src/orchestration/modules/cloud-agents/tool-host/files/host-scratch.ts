import type { Stats } from "node:fs"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { sessionScratchDir } from "../../../../../infra/platform/files/paths.js"
import { scratchEntries } from "../../connection/scratch-entries.js"
import type { Answer, Request } from "../../messages/messages.js"

/** The clock that dates a file can be a little behind the one that this program reads. A file in that gap crosses twice. */
const CLOCK_GAP_MS = 1_000

/** The files below the scratch folders of the sessions that changed on this machine since a time, without the ones that the
 *  project's computer sent (PI-CLOUD-019). */
export async function changedScratch({ sessions, sinceMs, pending, maxBytes }: Omit<Extract<Request, { kind: "scratch" }>, "kind">, isAsSent: (path: string, info: Stats) => boolean): Promise<{ readonly answer: Answer<"scratch">; readonly bytes: Uint8Array }> {
  const atMs = Date.now() - CLOCK_GAP_MS
  const waits = (path: string): boolean => pending.some((entry) => path === entry || path.startsWith(`${entry}/`))
  const folders = (await readdir(sessions).catch(() => [])).map((session) => sessionScratchDir(join(sessions, session)))
  const entries = (await Promise.all(folders.map((folder) => scratchEntries(folder, ({ path, info }) => (info.ctimeMs > sinceMs || waits(path)) && !isAsSent(path, info))))).flat()
  const taken: { readonly path: string; readonly executable: boolean; readonly content: Uint8Array }[] = []
  const left: Answer<"scratch">["left"][number][] = []
  let size = 0
  for (const { path, files, bytes, isRepository } of entries.toSorted((a, b) => a.bytes - b.bytes)) {
    const contents = isRepository || size + bytes > maxBytes ? undefined : await Promise.all(files.map(async (file) => ({ path: file.path, executable: (file.info.mode & 0o111) !== 0, content: await readFile(file.path) })))
    // A file can grow until it is read, so what was read counts.
    const read = contents?.reduce((sum, { content }) => sum + content.byteLength, 0) ?? 0
    if (!contents || size + read > maxBytes) left.push({ path, bytes, reason: isRepository ? "repository" : "size" })
    else {
      taken.push(...contents)
      size += read
    }
  }
  return {
    answer: { atMs, left, files: taken.map(({ path, executable, content }) => ({ path, executable, size: content.byteLength })) },
    bytes: Buffer.concat(taken.map(({ content }) => content)),
  }
}