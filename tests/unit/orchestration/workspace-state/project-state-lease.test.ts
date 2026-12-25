/** Who may open a project's store while a Flywheel on another system, such as
 *  a container, may have it open, and how a person's word ends that. */

import { describe, expect, it, spyOn } from "bun:test"
import * as fs from "node:fs"
import * as path from "node:path"
import type { ProjectDirectories } from "../../../../src/infra/platform/files/directory-authorities.js"
import * as systemIdentity from "../../../../src/infra/process/kernel/system-identity.js"
import * as locks from "../../../../src/infra/process/locks/ownership-file-lock.js"
import { processHolders } from "../../../../src/infra/process/process-holder.js"
import { endOwnersOnOtherSystems, withStoreHeld } from "../../../../src/orchestration/workspace-state/project-state-lease.js"
import { prepareWorkspaceState } from "../../../../src/orchestration/workspace-state/workspace-state.js"
import { ServeStartupFailure, startRefusalOf, type ServeStartRefusal } from "../../../../src/protocol/runtime/serve-handshake.js"
import { temporaryDirectories, testDirectories } from "../../../helpers/directories.js"
import { POSIX_FILE_MODES } from "../../../helpers/posix-modes.js"

const temporaryDirectory = temporaryDirectories()
const makeWorkspace = (): ProjectDirectories => testDirectories(temporaryDirectory("project-state-lease-"))
const flywheelDir = (baseDir: string): string => path.join(baseDir, ".flywheel")

/** The records at the generation gate, sorted. */
const gateEntries = (baseDir: string): string[] => fs.readdirSync(flywheelDir(baseDir)).filter((name) => name.startsWith("project-generation.lock")).sort()

/** The refusal of one start, or undefined when it opened the project. */
function refusalOf(directories: ProjectDirectories): ServeStartupFailure | undefined {
  try {
    prepareWorkspaceState(directories).generation.release()
    return undefined
  } catch (error) {
    if (error instanceof ServeStartupFailure) return error
    throw error
  }
}

/** The refusal of a start that names a holder on another system. */
function elsewhereRefusal(directories: ProjectDirectories): Extract<ServeStartRefusal, { kind: "open-on-another-system" }> {
  const refusal = startRefusalOf(refusalOf(directories))
  return refusal?.kind === "open-on-another-system" ? refusal : expect.unreachable("the project was not refused for another system")
}

describe("beside a Flywheel on another system", () => {
  const GATE = "project-generation.lock"
  const recordHolder = (baseDir: string, name = `${GATE}.shared.${crypto.randomUUID()}`): string => {
    const file = path.join(flywheelDir(baseDir), name)
    fs.writeFileSync(file, JSON.stringify({ pid: 1, owner: "other", system: "another-system", v: 1, start: "5" }))
    return file
  }

  it.each([
    { holds: "shares the store", name: undefined },
    { holds: "is opening it", name: GATE },
  ])("refuses the project while the other one $holds, says why, and changes nothing", ({ name }) => {
    const directories = makeWorkspace()
    const { dbFile, generation } = prepareWorkspaceState(directories)
    generation.release()
    const holder = recordHolder(directories.projectRoot, name)
    const before = fs.readFileSync(dbFile)

    const refused = refusalOf(directories)

    expect(startRefusalOf(refused)).toEqual({ kind: "open-on-another-system", since: fs.statSync(holder).mtimeMs, running: false })
    expect(refused?.message).toBe("Flywheel cannot open this project: Flywheel on another system, such as a container, may have it open. It opened the project less than a minute ago. Close it there, then open the project again. If it was killed, open the project in a terminal, which can confirm that it ended.")
    expect(fs.readFileSync(dbFile).equals(before)).toBe(true)
    expect(gateEntries(directories.projectRoot)).toEqual([path.basename(holder)])
  })

  it.each([
    { held: "a holder record", name: undefined },
    { held: "the gate itself", name: GATE },
  ])("opens the project after a person said that the holder ended, and asks no second time ($held)", async ({ name }) => {
    const directories = makeWorkspace()
    prepareWorkspaceState(directories).generation.release()
    const serving = recordHolder(directories.projectRoot, `project-serving.installed.lock.shared.${crypto.randomUUID()}`)
    recordHolder(directories.projectRoot, name)

    await endOwnersOnOtherSystems(directories.projectRoot, elsewhereRefusal(directories).since)

    expect(fs.existsSync(serving)).toBe(false)
    expect(gateEntries(directories.projectRoot)).toEqual([])
    for (const _open of [1, 2]) expect(refusalOf(directories)).toBeUndefined()
  })

  it("a word about one holder does not end one that came after it, and the next refusal names that one", async () => {
    const directories = makeWorkspace()
    prepareWorkspaceState(directories).generation.release()
    const asked = recordHolder(directories.projectRoot)
    const { since } = elsewhereRefusal(directories)
    const later = recordHolder(directories.projectRoot)
    fs.utimesSync(later, since / 1000 + 60, since / 1000 + 60)

    await endOwnersOnOtherSystems(directories.projectRoot, since)

    expect([fs.existsSync(asked), fs.existsSync(later)]).toEqual([false, true])
    expect(elsewhereRefusal(directories).since).toBe(fs.statSync(later).mtimeMs)
  })

  // The kernel answers for a holder in another container on it, so no person can be asked to end it.
  it("refuses an open and a reader beside a holder that is known to run, and offers no word about it", () => {
    const directories = makeWorkspace()
    prepareWorkspaceState(directories).generation.release()
    const since = Date.now()
    using _holders = spyOn(locks, "holdersOnOtherSystemsIn").mockReturnValue({ count: 1, running: true, since })
    const words = "Flywheel cannot open this project: Flywheel on another system, such as a container, may have it open. It opened the project less than a minute ago. Close it there, then open the project again."

    const refused = refusalOf(directories)
    expect(startRefusalOf(refused)).toEqual({ kind: "open-on-another-system", since, running: true })
    expect(refused?.message).toBe(words)
    expect(() => withStoreHeld(directories.projectRoot, () => expect.unreachable("the store was read"))).toThrow(new Error(words))
  })

  describe("a reader that opens the store without the workspace start", () => {
    /** Runs `open` as a Flywheel on another system, whose kernel answers for its own records alone. */
    const onAnotherSystem = <T>(open: () => T): T => {
      const identity = { v: 1 as const, start: "5", boot: "0".repeat(32) }
      using _system = spyOn(systemIdentity, "systemIdentity").mockReturnValue("another-system")
      using _own = spyOn(processHolders, "own").mockReturnValue(identity)
      using _boot = spyOn(processHolders, "recordedBoot").mockImplementation((holder) => holder.kind === "identified" && holder.identity.boot === identity.boot ? "this" : "another")
      return open()
    }

    it("keeps another system out for as long as it reads, also when the read fails", async () => {
      const directories = makeWorkspace()
      prepareWorkspaceState(directories).generation.release()
      const { projectRoot } = directories
      expect(onAnotherSystem(() => refusalOf(directories))).toBeUndefined()

      expect(withStoreHeld(projectRoot, () => onAnotherSystem(() => elsewhereRefusal(directories).kind))).toBe("open-on-another-system")
      const reading = Promise.withResolvers<string>()
      const read = withStoreHeld(projectRoot, () => reading.promise)
      expect(onAnotherSystem(() => elsewhereRefusal(directories).kind)).toBe("open-on-another-system")
      reading.reject(new Error("the read failed"))
      await expect(read).rejects.toThrow("the read failed")
      expect(() => withStoreHeld(projectRoot, () => { throw new Error("the read failed") })).toThrow("the read failed")
      expect(onAnotherSystem(() => refusalOf(directories))).toBeUndefined()
    })

    it("reads nothing while another system may have the store open", () => {
      const directories = makeWorkspace()
      prepareWorkspaceState(directories).generation.release()
      recordHolder(directories.projectRoot)
      expect(() => withStoreHeld(directories.projectRoot, () => expect.unreachable("the store was read"))).toThrow("Flywheel on another system")
    })

    it("creates nothing in a project without state", () => {
      const { projectRoot } = makeWorkspace()
      const before = fs.readdirSync(projectRoot)
      expect(withStoreHeld(projectRoot, () => "read")).toBe("read")
      expect(fs.readdirSync(projectRoot)).toEqual(before)
    })

    it.skipIf(!POSIX_FILE_MODES || process.getuid?.() === 0)("reads a state folder that it cannot write, unless another system may have it open", () => {
      const directories = makeWorkspace()
      prepareWorkspaceState(directories).generation.release()
      const state = flywheelDir(directories.projectRoot)
      const read = () => withStoreHeld(directories.projectRoot, () => "read")
      try {
        fs.chmodSync(state, 0o500)
        expect(read()).toBe("read")
        fs.chmodSync(state, 0o700)
        recordHolder(directories.projectRoot)
        fs.chmodSync(state, 0o500)
        expect(read).toThrow("Flywheel on another system")
      } finally {
        fs.chmodSync(state, 0o700)
      }
    })
  })

  it("a project that is open here stays open, and its store is no longer owned alone", () => {
    const directories = makeWorkspace()
    const { generation } = prepareWorkspaceState(directories)
    try {
      recordHolder(directories.projectRoot)
      expect(generation.ifSoleOwner(() => "ran")).toBeNull()
    } finally {
      generation.release()
    }
  })
})
