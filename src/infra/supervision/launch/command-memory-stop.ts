import { lstatSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { isRecord } from "../../guards/record.js"
import { Log } from "../../diagnostics/log.js"
import { writeFileAtomic } from "../../platform/files/atomic-write.js"
import { privateTemporaryRoot } from "../../platform/files/private-temporary-root.js"
import { CONTAINER_MARK_VARIABLE, markedOutsideGroup } from "../../process/container/container-mark.js"
import { bunContainerProbe, type ContainerRef, GroupKill } from "../../process/container/process-container.js"
import { ownedProcessBackend } from "./owned-subprocess-backend.js"
import type { MemoryStop } from "./owned-subprocess.js"

const log = Log.create({ service: "command-memory" })

// A hard kill includes the supervisor, which cannot write its own outcome.
// The launch token follows the command across executors and build handovers.
// Between owners no executor can ask the account for a decision. Publish
// under the second name only if the first name is blocked.
function stopPaths(token: string): readonly [string, string] {
  const path = join(privateTemporaryRoot(tmpdir(), "flywheel-leases"), `${encodeURIComponent(token)}.memory`)
  return [path, `${path}.recovery`]
}

function publishedPath(token: string): string | undefined {
  return stopPaths(token).find((path) => lstatSync(path, { throwIfNoEntry: false })?.isFile())
}

function saveMemoryStop(token: string, figures: MemoryStop): void {
  const [path, recovery] = stopPaths(token)
  const data = JSON.stringify(figures)
  try {
    writeFileAtomic(path, data, { mode: 0o600 })
  } catch {
    writeFileAtomic(recovery, data, { mode: 0o600 })
  }
}

function isByteCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

/** Reads the account's decision at settlement, including a command that
 *  ended while its next owner was adopting it. */
export function readMemoryStop(token: string): MemoryStop | undefined {
  try {
    const path = publishedPath(token)
    if (!path) return undefined
    const value: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (!isRecord(value)) throw new Error("invalid memory stop")
    const { bytes, limitBytes, combinedBytes } = value
    if (!isByteCount(bytes) || !isByteCount(limitBytes) || (combinedBytes !== undefined && !isByteCount(combinedBytes))) {
      throw new Error("invalid memory stop")
    }
    return { bytes, limitBytes, ...(combinedBytes === undefined ? {} : { combinedBytes }) }
  } catch {
    log.warn("could not read a command memory stop", { token })
    return undefined
  }
}

/** Retire the evidence only when the command no longer needs recovery. */
export function forgetMemoryStop(token: string): void {
  try {
    const path = publishedPath(token)
    if (path) rmSync(path, { force: true })
  } catch {
    log.warn("could not remove a command memory stop", { token })
  }
}

/** Windows opens the job by its unique token. On POSIX prove that the
 *  group leader itself started with this launch's mark, not just that
 *  something now leads a group at the reported pid. */
function marked({ pid, token }: ContainerRef): boolean {
  if (process.platform === "win32") return true
  const read = bunContainerProbe.procfs?.readEnviron(pid)
  const environment = read?.kind === "content" ? read.text.split("\0") : bunContainerProbe.libproc?.environment(pid)
  return environment?.includes(`${CONTAINER_MARK_VARIABLE}=${token}`) === true
}

/** Ends one verified group or job without waiting for a stalled executor.
 *  A missed proof leaves it for a fresh sample. */
export function stopForMemory(ref: ContainerRef, figures: MemoryStop): boolean {
  try {
    const first = ownedProcessBackend.inspect(ref)
    if (first.kind !== "container" || !marked(ref)) return false
    try {
      saveMemoryStop(ref.token, figures)
    } catch {
      log.warn("could not save a memory stop before ending a command", { token: ref.token })
    }
    const current = ownedProcessBackend.inspect(ref)
    if (current.kind !== "container" || current.identity !== first.identity) {
      forgetMemoryStop(ref.token)
      return false
    }
    const cause = { reason: "memory limit", evidence: { token: ref.token, ...figures } }
    if (process.platform === "win32") {
      ownedProcessBackend.ending(ref).signal("SIGKILL", cause)
      return true
    }
    using kill = new GroupKill(cause)
    ownedProcessBackend.ending(ref).signal("SIGKILL", kill)
    // A worker can fork after the listing but before its signal. The group
    // number is no longer ours to signal once its leader has died.
    for (let pass = 1; pass < 4; pass++) {
      const outside = markedOutsideGroup(ref.pid, ref.token)
      if (!outside.populated()) break
      outside.signal("SIGKILL", kill)
    }
    return true
  } finally {
    ownedProcessBackend.forget(ref)
  }
}
