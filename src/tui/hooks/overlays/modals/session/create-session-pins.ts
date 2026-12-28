import { readdirSync, readFileSync } from "node:fs"
import { isAbsolute, join, sep } from "node:path"
import { createSignal } from "solid-js"
import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import { writeFileAtomic } from "../../../../../infra/platform/files/atomic-write.js"
import { remoteProjectStateRoot } from "../../../../../infra/platform/files/paths.js"
import { errnoCode } from "../../../../../infra/platform/files/system-error.js"
import { acquireLock, releaseLock, releaseLockSync, tryAcquireLockSync } from "../../../../../infra/process/locks/ownership-file-lock.js"
import { entryName, isEntryName, projectsDir, recordedProject } from "../../../../../infra/projects/project-records.js"
import { chatRowId } from "../../../../modals/session-picker/picker-rows.js"
import type { SessionModalDeps } from "./use-session-modal-types.js"

/** Terminal preferences, not project state. Read on drawer open and reread
 *  under the write lock so another window's pins survive our edit. A failed
 *  read or write leaves the last visible set in place and says why. */
export function createSessionPins({ userDataRoot, showToast }: Pick<SessionModalDeps, "userDataRoot" | "showToast">) {
  const path = join(userDataRoot, "terminal-pins.json")
  const [pins, setPins] = createSignal<ReadonlySet<string>>(new Set())

  function read(): Set<string> {
    let data: string
    try {
      data = readFileSync(path, "utf8")
    } catch (error) {
      if (errnoCode(error) === "ENOENT") return new Set()
      throw error
    }
    const ids: unknown = JSON.parse(data)
    if (!Array.isArray(ids) || !ids.every((id: unknown) => typeof id === "string")) throw new Error("Unknown pin format")
    return new Set<string>(ids)
  }

  const remote = remoteProjectStateRoot(userDataRoot, "", "") + sep
  function localPin(id: string) {
    if (!id.startsWith("chat:")) return undefined
    const [project, session, extra] = id.slice("chat:".length).split("\0")
    return project && !project.startsWith(remote) && session && extra === undefined ? { project, session } : undefined
  }

  // The address stays with the entry even when another project takes its path.
  // Read only new entries. Directory timestamps can miss two additions in one tick.
  let addresses = new Map<string, string>()

  // Compatibility: last written by v0.1.7.
  function legacyProjects(ids: Set<string>): ReadonlyMap<string, string> | undefined {
    for (const id of ids) {
      const pin = localPin(id)
      if (!pin || !isAbsolute(pin.project)) continue
      const current = new Map<string, string>()
      const projects = new Map<string, string>()
      try {
        for (const name of readdirSync(projectsDir(userDataRoot))) {
          if (!isEntryName(name)) continue
          const address = addresses.get(name) ?? recordedProject(userDataRoot, entryName(name))?.address.name
          if (address === undefined) continue
          current.set(name, address)
          if (isAbsolute(address)) projects.set(address, name)
        }
      } catch (error) {
        if (errnoCode(error) !== "ENOENT") throw error
      }
      addresses = current
      return projects
    }
    return undefined
  }

  function move(ids: Set<string>, projects: ReadonlyMap<string, string>): boolean {
    let changed = false
    for (const id of ids) {
      const pin = localPin(id)
      if (!pin) continue
      const project = projects.get(pin.project)
      if (project === undefined || project === pin.project) continue
      ids.delete(id)
      ids.add(chatRowId(project, pin.session))
      changed = true
    }
    return changed
  }

  function write(ids: Set<string>): void {
    writeFileAtomic(path, JSON.stringify([...ids]), { mode: 0o600 })
  }

  function update(toggleId?: string): Set<string> {
    const lock = tryAcquireLockSync(`${path}.lock`)
    if (lock.kind === "blocked") throw new Error("Another window is changing pins. Try again.")
    try {
      const next = read()
      const projects = legacyProjects(next)
      const changed = projects && move(next, projects)
      if (toggleId !== undefined && !next.delete(toggleId)) next.add(toggleId)
      if (changed || toggleId !== undefined) write(next)
      return next
    } finally {
      releaseLockSync(lock)
    }
  }

  /** Capture path identities before the service removes the joining entry.
   *  The returned action rereads pins after the join, even for a closed project. */
  function prepareJoin() {
    let before: ReadonlyMap<string, string> | undefined
    try {
      before = legacyProjects(read())
    } catch (error) {
      showToast({ message: `Could not read session pins: ${errorMessage(error)}`, variant: "warning" })
    }
    return async (from: string, into: string): Promise<void> => {
      const projects = new Map([[from, into]])
      if (before) for (const [root, project] of before) if (project === from) projects.set(root, into)
      try {
        if (!move(read(), projects)) return
        const lock = await acquireLock(`${path}.lock`)
        try {
          const next = read()
          if (move(next, projects)) write(next)
        } finally {
          await releaseLock(lock)
        }
      } catch (error) {
        showToast({ message: `Could not move session pins: ${errorMessage(error)}`, variant: "warning" })
      }
    }
  }

  function refresh(): void {
    try {
      const current = read()
      const projects = legacyProjects(current)
      setPins(projects && move(current, projects) ? update() : current)
    } catch (error) {
      showToast({ message: `Could not read session pins: ${errorMessage(error)}`, variant: "warning" })
    }
  }

  function toggle(project: string, sessionId: string): void {
    const id = chatRowId(project, sessionId)
    try {
      const next = update(id)
      setPins(next)
      showToast({ message: next.has(id) ? "Session pinned" : "Session unpinned", variant: "info", duration: 1500 })
    } catch (error) {
      showToast({ message: `Could not change session pins: ${errorMessage(error)}`, variant: "error" })
    }
  }

  return { prepareJoin, refresh, toggle, pinned: (project: string, id: string) => pins().has(chatRowId(project, id)) }
}
