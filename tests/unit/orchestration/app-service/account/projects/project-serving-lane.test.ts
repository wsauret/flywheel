import { describe, expect, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { processHolders } from "../../../../../../src/infra/process/process-holder.js"
import { openContainedDirectory } from "../../../../../../src/infra/platform/files/descriptor-directory.js"
import { releaseLockSyncIn } from "../../../../../../src/infra/process/locks/lock-steps.js"
import * as locks from "../../../../../../src/infra/process/locks/lock-steps.js"
import { acquireLockSyncIn } from "../../../../../../src/infra/process/locks/ownership-file-lock.js"
import { createPersistentProcessManager } from "../../../../../../src/infra/supervision/persistent/persistent-process-manager.js"
import { createAccountService } from "../../../../../../src/orchestration/app-service/account/account-service.js"
import { claimHeadlessProjectExecution, claimProjectServing, leftOpen, ProjectHeldError, projectHolder, registerProjectExecutor } from "../../../../../../src/orchestration/app-service/runtime/project-serving-lane.js"
import { recordOwnerElsewhere } from "../../../../../helpers/another-system.js"
import { claimedAt, projectAt, temporaryDirectories, projectFolders, testDirectories } from "../../../../../helpers/directories.js"
import { projectStateDir } from "../../../../../../src/infra/platform/files/project-state-directory.js"

const temporaryRoot = temporaryDirectories()

function project(): string {
  const projectRoot = join(temporaryRoot("fw-lane-claim-"), "project")
  mkdirSync(projectRoot)
  return projectRoot
}

/** A live process of `lane` that is not this one, holding the project the
 *  way a predecessor that has not finished closing it does. */
function holdAsAnotherProcess(projectRoot: string, lane: "dev" | "installed" | "headless") {
  const flywheel = join(projectRoot, ".flywheel")
  mkdirSync(flywheel, { recursive: true, mode: 0o700 })
  const pid = process.ppid
  const gate = lane === "headless" ? "project-execution.headless.lock" : `project-serving.${lane}.lock`
  const file = join(flywheel, `${gate}.shared.${randomUUID()}`)
  writeFileSync(file, JSON.stringify({ pid, owner: "predecessor" }))
  return { pid, file, release: () => { rmSync(file, { force: true }) } }
}

describe("one lane per open project", () => {
  test.each([false, true])("marks a project before opening it and keeps the marker on stop only if work is left (%s)", async (owed) => {
    const projectRoot = project()
    const marker = join(projectRoot, ".flywheel", "project-serving.open")
    const service = createAccountService({
      selectDirectories: testDirectories,
      isAt: () => true,
      claimProject: async (id) => claimedAt(id, await claimProjectServing(testDirectories(id), "installed")),
      async openProject(_id, _directories, _step, claim) {
        expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual({ lane: "installed" })
        expect(claim.continues).toBe(false)
        return { async dispose() { claim.leave(owed ? {} : undefined) } }
      },
      recordTrustedAttach: () => {},
    })
    expect(existsSync(marker)).toBe(false)
    service.openAdmission()
    try {
      await service.open(projectAt(projectRoot))
    } finally {
      await service.dispose()
    }
    expect(existsSync(marker)).toBe(owed)
  })

  test.each([false, true])("a failed open restores the previous marker bytes, if any (%s)", async (previous) => {
    const projectRoot = project()
    const marker = join(projectRoot, ".flywheel", "project-serving.open")
    const before = '{ "lane": "installed", "awakeForPhone": true }\n'
    if (previous) {
      mkdirSync(join(projectRoot, ".flywheel"), { mode: 0o700 })
      writeFileSync(marker, before)
    }
    const service = createAccountService({
      selectDirectories: testDirectories,
      isAt: () => true,
      claimProject: async (id) => claimedAt(id, await claimProjectServing(testDirectories(id), "dev")),
      async openProject(_id, _directories, _step, claim, own) {
        own({ async dispose() { claim.leave({}) } })
        expect(claim.continues).toBe(previous)
        expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual({ lane: "dev" })
        throw new Error("failed to open project state")
      },
      recordTrustedAttach: () => {},
    })
    service.openAdmission()
    try {
      await expect(service.open(projectAt(projectRoot))).rejects.toThrow("failed to open project state")
      expect(existsSync(marker)).toBe(previous)
      if (previous) expect(readFileSync(marker, "utf8")).toBe(before)
    } finally {
      await service.dispose()
    }
  })

  for (const lane of ["dev", "installed"] as const) {
    test(`the ${lane} lane refuses a headless execution holder`, async () => {
      const projectRoot = project()
      const flywheel = join(projectRoot, ".flywheel")
      mkdirSync(flywheel, { mode: 0o700 })
      const holder = join(flywheel, `project-execution.headless.lock.shared.${randomUUID()}`)
      writeFileSync(holder, JSON.stringify({ pid: process.pid, owner: "headless" }))
      await expect(claimProjectServing(projectFolders(projectRoot), lane)).rejects.toThrow(`is open in headless execution (pid ${process.pid})`)
      rmSync(holder)
      ;(await claimProjectServing(projectFolders(projectRoot), lane)).release()
    })
  }

  test("the other lane is refused while a live holder serves the project, and admitted once it releases", async () => {
    const projectRoot = project()
    const releaseDev = await claimProjectServing(projectFolders(projectRoot), "dev")
    await expect(claimProjectServing(projectFolders(projectRoot), "installed")).rejects.toThrow(`is open in the dev lane (pid ${process.pid})`)
    releaseDev.release()
    const releaseInstalled = await claimProjectServing(projectFolders(projectRoot), "installed")
    await expect(claimProjectServing(projectFolders(projectRoot), "dev")).rejects.toThrow(`is open in the installed lane (pid ${process.pid})`)
    releaseInstalled.release()
    expect(readdirSync(join(projectRoot, ".flywheel")).filter((name) => name.startsWith("project-serving"))).toEqual([])
  })

  test.each(["installed", "dev", "headless"] as const)("names a live %s holder of another process, whose refusal of an open is typed, and no one once it is gone", async (holder) => {
    const projectRoot = project()
    expect(projectHolder(projectStateDir(projectRoot))).toBeUndefined()
    // The question creates nothing in a project that was never opened.
    expect(readdirSync(projectRoot)).toEqual([])
    const held = holdAsAnotherProcess(projectRoot, holder)
    expect(projectHolder(projectStateDir(projectRoot))).toBe(holder)
    await expect(claimProjectServing(projectFolders(projectRoot), holder === "installed" ? "dev" : "installed")).rejects.toBeInstanceOf(ProjectHeldError)
    held.release()
    expect(projectHolder(projectStateDir(projectRoot))).toBeUndefined()
    // This process never names itself as another holder.
    const own = await claimProjectServing(projectFolders(projectRoot), "installed")
    try { expect(projectHolder(projectStateDir(projectRoot))).toBeUndefined() } finally { own.release() }
  })

  test("names a holder on another system, whether it owns the store or reads it, and no one once its record is gone", () => {
    const projectRoot = project()
    mkdirSync(join(projectRoot, ".flywheel"), { mode: 0o700 })
    for (const name of [undefined, "project-generation.lock", "project-reading.lock.shared.other"]) {
      const file = recordOwnerElsewhere(projectRoot, name)
      expect(projectHolder(projectStateDir(projectRoot))).toBe("another-system")
      {
        using _proven = spyOn(locks, "holdersOnOtherSystemsIn").mockReturnValue({ count: 1, running: true, since: 1 })
        expect(projectHolder(projectStateDir(projectRoot))).toBe("running-on-another-system")
      }
      rmSync(file)
      expect(projectHolder(projectStateDir(projectRoot))).toBeUndefined()
    }
  })

  test("a crash leaves the project open even though its dead holders block neither lane", async () => {
    const projectRoot = project()
    const flywheel = join(projectRoot, ".flywheel")
    mkdirSync(flywheel, { mode: 0o700 })
    writeFileSync(join(flywheel, `project-serving.dev.lock.shared.${randomUUID()}`), JSON.stringify({ pid: 2_147_483_000, owner: "stale" }))
    writeFileSync(join(flywheel, `project-serving.installed.lock.shared.${randomUUID()}`), JSON.stringify({ pid: 2_147_483_001, owner: "stale" }))
    writeFileSync(join(flywheel, "project-serving.open"), JSON.stringify({ lane: "installed", awakeForPhone: true }))
    writeFileSync(join(flywheel, `project-serving.dev.lock.shared.${randomUUID()}`), "invalid")
    const before = readdirSync(flywheel).sort()
    expect(projectHolder(projectStateDir(projectRoot))).toBeUndefined()
    expect(readdirSync(flywheel).sort()).toEqual(before)
    expect(await leftOpen(projectStateDir(projectRoot), "installed", new AbortController().signal)).toMatchObject({ awakeForPhone: true })
    expect(readdirSync(flywheel).sort()).toEqual(before)
    const claim = await claimProjectServing(projectFolders(projectRoot), "installed")
    try {
      expect(claim.continues).toBe(true)
      expect(readdirSync(flywheel).filter((name) => name.includes(".shared."))).toHaveLength(1)
    } finally {
      claim.leave(undefined)
      claim.release()
    }
  })

  // The kernel gives a freed pid to the next process: a holder whose pid now
  // runs a process with another start stamp is gone, even when that process is
  // this one.
  test("a holder whose pid now runs another process never blocks the other lane", async () => {
    const projectRoot = project()
    const flywheel = join(projectRoot, ".flywheel")
    mkdirSync(flywheel, { mode: 0o700 })
    const { boot } = processHolders.own() ?? expect.unreachable("the kernel did not give this test process its identity")
    const recycled = { pid: process.pid, owner: "recycled", v: 1, start: "1", ...(boot === undefined ? {} : { boot }) }
    writeFileSync(join(flywheel, `project-serving.dev.lock.shared.${randomUUID()}`), JSON.stringify(recycled))
    ;(await claimProjectServing(projectFolders(projectRoot), "installed")).release()
    expect(readdirSync(flywheel).filter((name) => name.startsWith("project-serving"))).toEqual([])
  })

  // A holder whose record cannot be read may still serve the project, so
  // it keeps the other lane out the way a live holder does.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a holder whose record cannot be read keeps the other lane out", async () => {
    const projectRoot = project()
    const flywheel = join(projectRoot, ".flywheel")
    mkdirSync(flywheel, { mode: 0o700 })
    const holder = join(flywheel, `project-serving.dev.lock.shared.${randomUUID()}`)
    writeFileSync(holder, JSON.stringify({ pid: process.ppid, owner: "hidden" }))
    chmodSync(holder, 0)
    await expect(claimProjectServing(projectFolders(projectRoot), "installed")).rejects.toThrow("is open in the dev lane (1 holder whose record cannot be read)")
    expect(existsSync(holder)).toBe(true)
  })

  test("another live process of the same lane is waited out, so a project never has two owners", async () => {
    const projectRoot = project()
    const predecessor = holdAsAnotherProcess(projectRoot, "installed")
    let claimed = false
    const claim = claimProjectServing(projectFolders(projectRoot), "installed").then((release) => { claimed = true; return release })
    await Bun.sleep(20)
    expect(claimed).toBe(false)
    predecessor.release()
    const opened = await claim
    expect(claimed).toBe(true)
    opened.release()
  })

  test("a same-lane holder still alive at the wait bound refuses the open", async () => {
    const projectRoot = project()
    const predecessor = holdAsAnotherProcess(projectRoot, "installed")
    try {
      await expect(claimProjectServing(projectFolders(projectRoot), "installed", 0)).rejects.toThrow(`has not released ${projectRoot} (pid ${predecessor.pid})`)
      expect(existsSync(join(projectRoot, ".flywheel", "project-serving.open"))).toBe(false)
    } finally {
      predecessor.release()
    }
  })

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an unreadable same-lane holder refuses the open until it releases", async () => {
    const projectRoot = project()
    const predecessor = holdAsAnotherProcess(projectRoot, "dev")
    chmodSync(predecessor.file, 0)
    try {
      await expect(claimProjectServing(projectFolders(projectRoot), "dev", 0)).rejects.toThrow("its record cannot be read")
    } finally {
      chmodSync(predecessor.file, 0o600)
      predecessor.release()
    }
    ;(await claimProjectServing(projectFolders(projectRoot), "dev")).release()
  })
})

// The claim is the first step of an open, and a refused open leaves the project as it was.
test.each([
  { claimant: "a service", claim: (root: string) => claimProjectServing(projectFolders(root), "installed") },
  { claimant: "a headless run", claim: (root: string) => claimHeadlessProjectExecution(projectFolders(root)) },
])("$claimant claims nothing of a project that another system may have open", async ({ claim }) => {
  const projectRoot = project()
  const flywheel = join(projectRoot, ".flywheel")
  mkdirSync(flywheel, { mode: 0o700 })
  writeFileSync(join(flywheel, "project-serving.open"), '{ "lane": "dev", "awakeForPhone": true }\n')
  writeFileSync(join(flywheel, `project-generation.lock.shared.${randomUUID()}`), JSON.stringify({ pid: 1, owner: "other", system: "another-system" }))
  const state = () => ({ writtenAt: statSync(flywheel).mtimeMs, files: readdirSync(flywheel).sort().map((name) => [name, readFileSync(join(flywheel, name), "utf8")]) })
  const before = state()
  await expect(claim(projectRoot)).rejects.toThrow("Flywheel on another system, such as a container, may have it open")
  expect(state()).toEqual(before)
})

describe("exclusive headless project execution", () => {
  // Two containers number their processes apart, so the service of the other one can have this process's own pid.
  test("a service in another pid namespace refuses this one, also when its pid there is this process's pid", async () => {
    const projectRoot = project()
    using _holders = spyOn(locks, "sharedHoldersIn").mockImplementation((_directory, gate) => gate === "project-serving.dev.lock"
      ? { pids: [], unreadable: 0, otherNamespacePids: [process.pid] } : { pids: [], unreadable: 0 })
    await expect(claimProjectServing(projectFolders(projectRoot), "dev", 0)).rejects.toThrow(`has not released ${projectRoot} (pid ${process.pid})`)
    await expect(claimProjectServing(projectFolders(projectRoot), "installed", 0)).rejects.toThrow(`is open in the dev lane (pid ${process.pid})`)
    await expect(claimHeadlessProjectExecution(projectFolders(projectRoot))).rejects.toThrow(`is open in the dev lane (pid ${process.pid})`)
    await expect(registerProjectExecutor(projectFolders(projectRoot), "dev", process.pid)).rejects.toThrow("another Flywheel service holds the project")
    expect(projectHolder(projectStateDir(projectRoot))).toBe("dev")
  })

  test("a second host in this process is refused until the first releases", async () => {
    const projectRoot = project()
    const first = await claimHeadlessProjectExecution(projectFolders(projectRoot))
    await expect(claimHeadlessProjectExecution(projectFolders(projectRoot))).rejects.toThrow(`is open in headless execution (pid ${process.pid})`)
    first()
    first()
    ;(await claimHeadlessProjectExecution(projectFolders(projectRoot)))()
    expect(readdirSync(join(projectRoot, ".flywheel"))).toEqual([])
  })

  for (const lane of ["dev", "installed"] as const) {
    test(`headless execution refuses a live ${lane} holder until release`, async () => {
      const projectRoot = project()
      const serving = await claimProjectServing(projectFolders(projectRoot), lane)
      await expect(claimHeadlessProjectExecution(projectFolders(projectRoot))).rejects.toThrow(`is open in the ${lane} lane (pid ${process.pid})`)
      serving.release()
      ;(await claimHeadlessProjectExecution(projectFolders(projectRoot)))()
    })
  }

  for (const owner of ["dev", "installed", "headless"] as const) {
    test(`headless execution sweeps a dead ${owner} owner`, async () => {
      const projectRoot = project()
      const holder = holdAsAnotherProcess(projectRoot, owner)
      writeFileSync(holder.file, JSON.stringify({ pid: 2_147_483_000, owner: "dead" }))
      ;(await claimHeadlessProjectExecution(projectFolders(projectRoot)))()
      expect(existsSync(holder.file)).toBe(false)
    })

    test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(`an unreadable ${owner} holder blocks headless execution`, async () => {
      const projectRoot = project()
      const holder = holdAsAnotherProcess(projectRoot, owner)
      chmodSync(holder.file, 0)
      await expect(claimHeadlessProjectExecution(projectFolders(projectRoot))).rejects.toThrow("1 holder whose record cannot be read")
      if (owner === "headless") {
        for (const lane of ["dev", "installed"] as const) {
          await expect(claimProjectServing(projectFolders(projectRoot), lane)).rejects.toThrow("1 holder whose record cannot be read")
        }
      }
      expect(existsSync(holder.file)).toBe(true)
      chmodSync(holder.file, 0o600)
      holder.release()
      ;(await claimHeadlessProjectExecution(projectFolders(projectRoot)))()
    })
  }

  test("a recycled headless pid does not block either execution kind", async () => {
    const projectRoot = project()
    const holder = holdAsAnotherProcess(projectRoot, "headless")
    const { boot } = processHolders.own() ?? expect.unreachable("the kernel did not give this test process its identity")
    const recycled = { pid: process.pid, owner: "recycled", v: 1, start: "1", ...(boot === undefined ? {} : { boot }) }
    writeFileSync(holder.file, JSON.stringify(recycled))
    ;(await claimProjectServing(projectFolders(projectRoot), "dev")).release()
    expect(existsSync(holder.file)).toBe(false)
    writeFileSync(holder.file, JSON.stringify(recycled))
    ;(await claimHeadlessProjectExecution(projectFolders(projectRoot)))()
    expect(existsSync(holder.file)).toBe(false)
  })

  for (const pair of [["headless", "headless"], ["headless", "dev"], ["installed", "headless"], ["dev", "installed"]] as const) {
    test(`simultaneous ${pair.join("/")} checks admit exactly one owner`, async () => {
      const projectRoot = project()
      const directory = openContainedDirectory(projectRoot, [".flywheel"], { privateDirectories: true })
      const mutex = acquireLockSyncIn(directory, "project-execution.lock")
      const claims = pair.map((owner) => owner === "headless" ? claimHeadlessProjectExecution(projectFolders(projectRoot)) : claimProjectServing(projectFolders(projectRoot), owner))
      releaseLockSyncIn(directory, mutex)
      directory.close()
      const results = await Promise.allSettled(claims)
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
      expect(results.filter((result) => result.status === "rejected")).toHaveLength(1)
      for (const result of results) {
        if (result.status === "fulfilled") {
          if (typeof result.value === "function") result.value()
          else result.value.release()
        }
      }
      expect(readdirSync(join(projectRoot, ".flywheel"))).toEqual([])
    })
  }

  test("an unattended headless run retains ownership on failed assembly without leaving a serving marker", async () => {
    const projectRoot = project()
    const runtimeModule = await import("../../../../../../src/orchestration/app-service/executor/execution/project-execution-runtime.js")
    using assembly = spyOn(runtimeModule, "assembleProjectRuntime").mockImplementation(async () => {
      await expect(claimHeadlessProjectExecution(projectFolders(projectRoot))).rejects.toThrow("is open in headless execution")
      expect(existsSync(join(projectRoot, ".flywheel", "project-serving.open"))).toBe(false)
      throw new Error("assembly failed")
    })
    const { runHeadlessChat } = await import("../../../../../../src/orchestration/app-service/headless/run-headless-chat.js")
    const records: string[] = []
    const manager = createPersistentProcessManager()
    try {
      const code = await runHeadlessChat({
        ...projectFolders(projectRoot), executionCwd: projectRoot, accountHome: projectRoot, userDataRoot: join(projectRoot, "account"),
        workerUrl: "unused",
        launcher: {
          spawnOwned: async () => { throw new Error("unused") },
          adoptOwned: async () => { throw new Error("unused") },
          open() { return this },
          close: async () => ({ settled: true as const }),
        },
        persistentProcesses: manager.client(),
        allowPersistentProcesses: false,
        unattended: true,
        input: [],
        write: async (line) => { records.push(line) },
      })
      expect(code).toBe(1)
      expect(assembly).toHaveBeenCalledTimes(1)
      expect(records).toEqual([])
      await expect(claimHeadlessProjectExecution(projectFolders(projectRoot))).rejects.toThrow("is open in headless execution")
      await expect(claimProjectServing(projectFolders(projectRoot), "dev")).rejects.toThrow("is open in headless execution")
      expect(existsSync(join(projectRoot, ".flywheel", "project-serving.open"))).toBe(false)
    } finally {
      manager.releaseAll()
    }
  })
})
