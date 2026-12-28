/** What a start and a reader do with a store that a Flywheel on another
 *  system, such as a container, may have open (ARCH-RUNTIME-094). */

import { describe, expect, it, spyOn } from "bun:test"
import * as fs from "node:fs"
import * as path from "node:path"
import type { ProjectDirectories } from "../../../../src/infra/platform/files/directory-authorities.js"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"
import * as locks from "../../../../src/infra/process/locks/lock-steps.js"
import { endOwnersOnOtherSystems, readStoreUnowned, withStoreHeld } from "../../../../src/orchestration/workspace-state/project-state-lease.js"
import { prepareWorkspaceState } from "../../../../src/orchestration/workspace-state/workspace-state.js"
import { startRefusalOf, type ServeStartRefusal } from "../../../../src/protocol/runtime/serve-handshake.js"
import { startupPhase, type StartupReached } from "../../../../src/protocol/runtime/startup-steps.js"
import { onAnotherSystem, recordOwnerElsewhere as recordHolder } from "../../../helpers/another-system.js"
import { temporaryDirectories, testDirectories } from "../../../helpers/directories.js"
import { POSIX_FILE_MODES } from "../../../helpers/posix-modes.js"
import { expectMemoryWriteUpgradedOnce, flywheelDir, refusalOf, seededWorkspace, seedEarlierMemoryWrite, stateEntries } from "./_workspace-state-fixtures.js"

const temporary = temporaryDirectories()
const makeWorkspace = (): ProjectDirectories => testDirectories(temporary("fw-other-systems-"))

describe("a project beside a Flywheel on another system", () => {
  const GATE = "project-generation.lock"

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

    await endOwnersOnOtherSystems(directories, elsewhereRefusal(directories).since)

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

    await endOwnersOnOtherSystems(directories, since)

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
    expect(() => withStoreHeld(directories.stateDir, () => expect.unreachable("the store was read"))).toThrow(new Error(words))
  })

  describe("a reader that opens the store without the workspace start", () => {
    it("keeps another system out for as long as it reads, also when the read fails", async () => {
      const directories = makeWorkspace()
      prepareWorkspaceState(directories).generation.release()
      const { stateDir } = directories
      expect(onAnotherSystem(() => refusalOf(directories))).toBeUndefined()

      expect(withStoreHeld(stateDir, () => onAnotherSystem(() => elsewhereRefusal(directories).kind))).toBe("open-on-another-system")
      const reading = Promise.withResolvers<string>()
      const read = withStoreHeld(stateDir, () => reading.promise)
      expect(onAnotherSystem(() => elsewhereRefusal(directories).kind)).toBe("open-on-another-system")
      reading.reject(new Error("the read failed"))
      await expect(read).rejects.toThrow("the read failed")
      expect(() => withStoreHeld(stateDir, () => { throw new Error("the read failed") })).toThrow("the read failed")
      expect(onAnotherSystem(() => refusalOf(directories))).toBeUndefined()
    })

    it("reads nothing while another system may have the store open", () => {
      const directories = makeWorkspace()
      prepareWorkspaceState(directories).generation.release()
      recordHolder(directories.projectRoot)
      expect(() => withStoreHeld(directories.stateDir, () => expect.unreachable("the store was read"))).toThrow("Flywheel on another system")
    })

    it("creates nothing in a project without state", () => {
      const { projectRoot, stateDir } = makeWorkspace()
      const before = fs.readdirSync(projectRoot)
      expect(withStoreHeld(stateDir, () => "read")).toBe("read")
      expect(fs.readdirSync(projectRoot)).toEqual(before)
    })

    it.skipIf(!POSIX_FILE_MODES || process.getuid?.() === 0)("reads a state folder that it cannot write, unless another system may have it open", () => {
      const directories = makeWorkspace()
      prepareWorkspaceState(directories).generation.release()
      const state = flywheelDir(directories.projectRoot)
      const read = () => withStoreHeld(directories.stateDir, () => "read")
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

  describe("a reader that owns nothing", () => {
    const read = (projectRoot: string, during: () => void) => readStoreUnowned(projectStateDir(projectRoot), async () => { during() })

    it("keeps another system out for as long as it reads, also when the read fails, and leaves no record", async () => {
      const directories = makeWorkspace()
      prepareWorkspaceState(directories).generation.release()
      const { projectRoot } = directories
      const before = stateEntries(projectRoot)

      await read(projectRoot, () => { expect(onAnotherSystem(() => elsewhereRefusal(directories).kind)).toBe("open-on-another-system") })
      expect(onAnotherSystem(() => refusalOf(directories))).toBeUndefined()
      await expect(read(projectRoot, () => { throw new Error("the read failed") })).rejects.toThrow("the read failed")
      expect(stateEntries(projectRoot)).toEqual(before)
    })

    it("holds up nothing here: an open beside it runs every upgrade, and an owner is still the only one", async () => {
      const directories = makeWorkspace()
      const dbFile = seededWorkspace(directories, seedEarlierMemoryWrite)
      await read(directories.projectRoot, () => {
        const upgrades: StartupReached[] = []
        const { generation } = prepareWorkspaceState(directories, (reached) => { upgrades.push(reached) })
        try {
          // Only an owner without a peer runs this pass.
          expect(upgrades.map(startupPhase)[0]?.label).toContain("sessions in a retired format")
          expect(generation.ifSoleOwner(() => "ran")).toBe("ran")
        } finally {
          generation.release()
        }
      })
      expectMemoryWriteUpgradedOnce(dbFile)
    })

    it.each([
      { holds: "shares the store", name: undefined },
      { holds: "is opening it", name: GATE },
      { holds: "reads it for a list", name: "project-reading.lock.shared.other" },
    ])("reads nothing while another system $holds", async ({ name }) => {
      const directories = makeWorkspace()
      prepareWorkspaceState(directories).generation.release()
      const { projectRoot } = directories
      const holder = recordHolder(projectRoot, name)
      const before = fs.readdirSync(flywheelDir(projectRoot)).sort()

      await expect(read(projectRoot, () => expect.unreachable("the store was read"))).rejects.toThrow("Flywheel on another system")

      expect(fs.readdirSync(flywheelDir(projectRoot)).sort()).toEqual(before)
      await endOwnersOnOtherSystems(directories, fs.statSync(holder).mtimeMs)
      await read(projectRoot, () => {})
    })

    it("removes the record of an earlier reader of this system that was killed", async () => {
      const directories = makeWorkspace()
      prepareWorkspaceState(directories).generation.release()
      const killed = path.join(flywheelDir(directories.projectRoot), "project-reading.lock.shared.killed")
      fs.writeFileSync(killed, JSON.stringify({ pid: 2_147_483_000, owner: "killed" }))
      await read(directories.projectRoot, () => {})
      expect(fs.existsSync(killed)).toBe(false)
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

/** The records at the generation gate, sorted. */
function gateEntries(baseDir: string): string[] {
  return fs.readdirSync(flywheelDir(baseDir)).filter((name) => name.startsWith("project-generation.lock")).sort()
}

/** The refusal of a start that names a holder on another system. */
function elsewhereRefusal(directories: ProjectDirectories): Extract<ServeStartRefusal, { kind: "open-on-another-system" }> {
  const refusal = startRefusalOf(refusalOf(directories))
  return refusal?.kind === "open-on-another-system" ? refusal : expect.unreachable("the project was not refused for another system")
}
