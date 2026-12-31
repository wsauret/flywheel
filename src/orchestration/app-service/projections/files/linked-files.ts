/** Reads the files that a reply links, for a client that is on another device
 *  (ARCH-PROTOCOL-087). The link is model text, so the real location of the
 *  file alone decides: the folder in effect for the reply, or the scratch
 *  folder of a session of this project. */

import { constants } from "node:fs"
import { open, realpath, stat, type FileHandle } from "node:fs/promises"
import { basename, join, parse, relative, resolve, sep } from "node:path"

import { Log } from "../../../../infra/diagnostics/log.js"
import type { ProjectDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import { resolveCanonicalPathWithMissingTail } from "../../../../infra/platform/files/canonical-path.js"
import { sessionScratchRelativeDir } from "../../../../infra/platform/files/paths.js"
import { isSessionId } from "../../../../infra/substrate/session-id.js"
import { LINKED_FILE_LIMIT_BYTES, LINKED_FILE_PIECE_BYTES, type LinkedFileQuery, type LinkedFileRefusal, type LinkedFileResult } from "../../../../protocol/transcript/linked-file-protocol-types.js"
import { movedPathOf, within } from "../../../agent-runtime/tools/files/tool-paths.js"

const log = Log.create({ service: "linked-files" })

export interface LinkedFilesService {
  read(request: LinkedFileQuery): Promise<LinkedFileResult>
}

interface LinkedFilesDeps {
  readonly directories: Pick<ProjectDirectories, "projectRoot" | "stateDir" | "userDataRoot">
  /** The directory in effect for a row of a session. */
  readonly directoryOf: (sessionId: string, blockId: string) => Promise<string>
}

export function createLinkedFiles({ directories, directoryOf }: LinkedFilesDeps): LinkedFilesService {
  /** The real path of the file that `path` names from `directory`, or the refusal. */
  async function locate(directory: string, path: string): Promise<{ readonly real: string } | LinkedFileRefusal> {
    // The file system refuses a NUL byte as an argument error.
    if (path.includes("\0")) return "missing"
    const named = resolve(directory, path)
    // Windows signs in to the server of a network path when it resolves one, so model text must not choose that server.
    if (named.startsWith("\\\\") && ![directory, directories.stateDir].some((folder) => parse(folder).root === parse(named).root)) return "outside"
    let real: string
    try {
      real = await realpath(await movedPathOf(directories, named) ?? named)
    } catch (cause) {
      if (isMissing(cause)) return "missing"
      throw cause
    }
    if (within(real, await resolveCanonicalPathWithMissingTail(directory))) return { real }
    const state = await resolveCanonicalPathWithMissingTail(directories.stateDir)
    const sessionId = relative(state, real).split(sep)[1]
    return sessionId !== undefined && isSessionId(sessionId) && within(real, join(state, sessionScratchRelativeDir(sessionId))) ? { real } : "outside"
  }

  /** Nothing at the path of a file whose transfer began is a change of that file. */
  const absent = (version: string | undefined): LinkedFileRefusal => version === undefined ? "missing" : "changed"

  async function piece({ sessionId, blockId, path, offset, version }: LinkedFileQuery): Promise<LinkedFileResult | LinkedFileRefusal> {
    const located = await locate(await directoryOf(sessionId, blockId), path)
    if (typeof located === "string") return located === "missing" ? absent(version) : located
    const { real } = located
    try {
      // Opening a pipe or a device can wait or act, so only a regular file is opened.
      if (!(await stat(real)).isFile()) return "not-a-file"
      // A link that takes the file's place after the check is refused, where the system has the flag.
      await using file = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      const before = await versionOf(file)
      if (version !== undefined && version !== before.version) return "changed"
      if (before.size > LINKED_FILE_LIMIT_BYTES) return "too-large"
      const bytes = await readRange(file, offset, Math.max(0, Math.min(LINKED_FILE_PIECE_BYTES, before.size - offset)))
      if (bytes === undefined || (await versionOf(file)).version !== before.version) return "changed"
      return { kind: "piece", name: basename(real), path: real, size: before.size, version: before.version, data: bytes.toString("base64") }
    } catch (cause) {
      if (isMissing(cause)) return absent(version)
      throw cause
    }
  }

  return {
    async read(request) {
      const result = await piece(request)
      if (typeof result !== "string") return result
      log.info("linked file refused", { sessionId: request.sessionId, reason: result, offset: request.offset })
      return { kind: "refused", reason: result }
    },
  }
}

async function versionOf(file: FileHandle): Promise<{ readonly size: number; readonly version: string }> {
  const { size, mtimeNs } = await file.stat({ bigint: true })
  return { size: Number(size), version: `${size}-${mtimeNs}` }
}

/** Exactly `length` bytes from `offset`, or undefined when the file ends before them. */
async function readRange(file: FileHandle, offset: number, length: number): Promise<Buffer | undefined> {
  const bytes = Buffer.alloc(length)
  for (let filled = 0; filled < length;) {
    const { bytesRead } = await file.read(bytes, filled, length - filled, offset + filled)
    if (bytesRead === 0) return undefined
    filled += bytesRead
  }
  return bytes
}

function isMissing(cause: unknown): boolean {
  return cause instanceof Error && "code" in cause && (cause.code === "ENOENT" || cause.code === "ENOTDIR")
}
