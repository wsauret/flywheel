/** Reads the files that a reply links, for a client that is on another device
 *  (ARCH-PROTOCOL-087). The link is model text, so the real location of the
 *  file alone decides: the folder in effect for the reply, or the scratch
 *  folder of a session of this project. */

import { realpath } from "node:fs/promises"
import { join, parse, relative, resolve, sep } from "node:path"

import { Log } from "../../../../infra/diagnostics/log.js"
import { openExistingContainedDirectory } from "../../../../infra/platform/files/descriptor-directory.js"
import { ContainedFileChangedError, ContainedFileTooLargeError, ContainedPathError, type ContainedFileRange } from "../../../../infra/platform/files/descriptor-directory/descriptor-directory-contract.js"
import type { ProjectDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import { resolveCanonicalPathWithMissingTail } from "../../../../infra/platform/files/canonical-path.js"
import { sessionScratchRelativeDir } from "../../../../infra/platform/files/paths.js"
import { errnoCode } from "../../../../infra/platform/files/system-error.js"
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
  /** The real path of the file that `path` names from `directory`, with the real folder that its walk starts at, or
   *  the refusal. */
  async function locate(directory: string, path: string): Promise<{ readonly base: string; readonly real: string } | LinkedFileRefusal> {
    // The file system refuses a NUL byte as an argument error.
    if (path.includes("\0")) return "missing"
    const named = resolve(directory, path)
    // Windows signs in to the server of a network path when it resolves one, so model text must not choose that server.
    if (named.startsWith("\\\\") && ![directory, directories.stateDir].some((folder) => parse(folder).root === parse(named).root)) return "outside"
    let real: string
    try {
      real = await realpath(await movedPathOf(directories, named) ?? named)
    } catch (cause) {
      const code = errnoCode(cause)
      if (code === "ENOENT" || code === "ENOTDIR") return "missing"
      throw cause
    }
    const folder = await resolveCanonicalPathWithMissingTail(directory)
    if (within(real, folder)) return { base: folder, real }
    const state = await resolveCanonicalPathWithMissingTail(directories.stateDir)
    const sessionId = relative(state, real).split(sep)[1]
    return sessionId !== undefined && isSessionId(sessionId) && within(real, join(state, sessionScratchRelativeDir(sessionId))) ? { base: state, real } : "outside"
  }

  async function piece({ sessionId, blockId, path, offset, version }: LinkedFileQuery): Promise<LinkedFileResult | LinkedFileRefusal> {
    // A file whose transfer began was there and within the limit, so its absence or its new size is a change.
    const unlessBegun = (reason: LinkedFileRefusal): LinkedFileRefusal => version === undefined ? reason : "changed"
    const located = await locate(await directoryOf(sessionId, blockId), path)
    if (typeof located === "string") return located === "missing" ? unlessBegun(located) : located
    const { base, real } = located
    const folders = relative(base, real).split(sep)
    const name = folders.pop()
    // The link names the admitted folder itself.
    if (!name) return "not-a-file"
    try {
      const range = readRange(base, folders, name, offset)
      if (range === undefined) return unlessBegun("missing")
      if (version !== undefined && version !== range.version) return "changed"
      return { kind: "piece", name, path: real, size: range.size, version: range.version, data: range.content.toString("base64") }
    } catch (cause) {
      if (cause instanceof ContainedFileTooLargeError) return unlessBegun("too-large")
      if (cause instanceof ContainedFileChangedError) return "changed"
      if (!(cause instanceof ContainedPathError)) throw cause
      // The real path held no link and only folders above the file, so either one came after it was resolved.
      const code = errnoCode(cause)
      return code === "ELOOP" || code === "ENOTDIR" ? "changed" : "not-a-file"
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

/** One piece of the file `name` in the folder at `folders` below `base`, or undefined when it is gone. */
function readRange(base: string, folders: readonly string[], name: string, offset: number): ContainedFileRange | undefined {
  const folder = openExistingContainedDirectory(base, folders, { noFollowBase: true, readOnly: true })
  try {
    return folder?.readFileRange(name, { offset, length: LINKED_FILE_PIECE_BYTES, maxBytes: LINKED_FILE_LIMIT_BYTES })
  } finally {
    folder?.close()
  }
}
