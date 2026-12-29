import { expect, test } from "bun:test"
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs"
import { join, posix } from "node:path"

import { projectEntryDir } from "../../../../../src/infra/platform/files/project-state-directory.js"
import { recordedProjects } from "../../../../../src/infra/projects/project-records.js"
import { createAccountProjectRegistry } from "../../../../../src/orchestration/app-service/account/account-project-registry.js"
import { readExport, sealExport, stagedUnit, startExport } from "../../../../../src/orchestration/modules/remote/cli/clone/machine-export.js"
import { sendExport, takesDataApart } from "../../../../../src/orchestration/modules/remote/cli/clone/machine-transfer.js"
import { transferProgress } from "../../../../../src/orchestration/modules/remote/cli/clone/transfer-progress.js"
import { accountAt, temporaryDirectories } from "../../../../helpers/directories.js"
import { POSIX_FILE_MODES } from "../../../../helpers/posix-modes.js"
import { loopbackHost, machineHome } from "./_machine-loopback.js"
import type { MachineSetupHost } from "../../../../../src/orchestration/module-contract/cli-contribution.js"

/** The upload of a clone (PI-REMOTE-050), from a real export on this
 *  computer into a real account folder of the machine. */

const temporary = temporaryDirectories()
const LARGE = Buffer.from(Array.from({ length: 5_000 }, (_, index) => index % 251))

function project() {
  const directory = join(realpathSync(temporary("fw-export-")), "export")
  const home = machineHome(temporary("fw-machine-"))
  startExport(directory)
  const tree = stagedUnit(directory, 0)
  mkdirSync(join(tree, "src"), { recursive: true })
  writeFileSync(join(tree, "src", "large.bin"), LARGE)
  chmodSync(join(tree, "src", "large.bin"), 0o444)
  writeFileSync(join(tree, "run.sh"), "#!/bin/sh\n", { mode: 0o755 })
  writeFileSync(join(tree, "empty"), "")
  symlinkSync("../outside", join(tree, "link"))
  writeFileSync(stagedUnit(directory, 1), "KEY=1\n", { mode: 0o600 })
  const target = posix.join(home, "code", "app")
  const sealed = sealExport(directory, [
    { to: target, section: "Project files", project: { root: target, label: "app" } },
    { to: posix.join(home, ".config", "app.env"), section: "Private files" },
  ], { partBytes: 1_000 })
  return { directory, home, target, sealed }
}

test("files arrive with their content, modes and links, the project is listed, and no copy stays", async () => {
  const { directory, home, target, sealed } = project()
  // Windows keeps no modes, so from there each entry goes private to its owner, and a script can still run.
  const staged = (path: string): number => statSync(join(directory, "tree", path)).mode & 0o777
  const modes = POSIX_FILE_MODES
    ? { "0": staged("0"), "0/empty": staged("0/empty"), "0/run.sh": 0o755, "0/src": staged("0/src"), "0/src/large.bin": 0o444, "1": 0o600 }
    : { "0": 0o700, "0/empty": 0o600, "0/run.sh": 0o700, "0/src": 0o700, "0/src/large.bin": 0o600, "1": 0o600 }
  const entries = new Map(sealed.parts.flatMap(({ pieces }) => pieces.map((piece) => [piece.path, "link" in piece ? piece.link : piece.mode])))
  expect(Object.fromEntries(entries)).toEqual({ ...modes, "0/link": "../outside" })
  const machine = loopbackHost(home)
  const result = await sendExport(machine.host, sealed, { print: () => {} })
  expect(result).toEqual({ placement: expect.any(String), kept: [], failed: [] })
  expect(readFileSync(join(target, "src", "large.bin")).equals(LARGE)).toBe(true)
  expect(readFileSync(join(target, "empty"), "utf8")).toBe("")
  expect(readlinkSync(join(target, "link"))).toBe(join("..", "outside"))
  if (POSIX_FILE_MODES) {
    expect(statSync(join(target, "src", "large.bin")).mode & 0o777).toBe(0o444)
    expect(statSync(join(target, "run.sh")).mode & 0o777).toBe(0o755)
    expect(statSync(join(home, ".config", "app.env")).mode & 0o777).toBe(0o600)
  }
  const account = accountAt(join(home, ".flywheel"))
  const installed = createAccountProjectRegistry(account)
  try { expect(installed.list()).toEqual([]) } finally { await installed.dispose() }
  const registry = createAccountProjectRegistry({ ...account, lane: "dev" })
  try { expect(registry.list()).toMatchObject([{ projectRoot: realpathSync(target), label: "app" }]) } finally { await registry.dispose() }
  expect(existsSync(directory)).toBe(false)
  // Only what answers a run that lost this one's answers stays for a while.
  expect(existsSync(join(home, ".flywheel", "uploads", sealed.id, "tree"))).toBe(false)
})

test("a stopped upload shows nothing at the project's place, and the next run sends only what is missing", async () => {
  const { directory, home, target, sealed } = project()
  const cut = loopbackHost(home, { cutAfterParts: 3 })
  await expect(sendExport(cut.host, sealed, { print: () => {} })).rejects.toThrow("Run setup again to continue")
  expect(existsSync(target)).toBe(false)
  const held = Math.max(...cut.confirmed)
  expect(held).toBeGreaterThanOrEqual(3)
  const again = readExport(directory)
  if (!again) throw new Error("the export is gone")
  expect(again.id).toBe(sealed.id)
  const next = loopbackHost(home)
  await sendExport(next.host, again, { print: () => {} })
  expect(next.confirmed).toEqual(Array.from({ length: sealed.parts.length - held + 1 }, (_, index) => held + index))
  expect(readFileSync(join(target, "src", "large.bin")).equals(LARGE)).toBe(true)
})

test("a folder that is at the project's place already stays, and is not listed as the clone", async () => {
  const { home, target, sealed } = project()
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, "mine"), "mine")
  const result = await sendExport(loopbackHost(home).host, sealed, { print: () => {} })
  expect(result).toEqual({ kept: [target], failed: [] })
  expect(readdirSync(target)).toEqual(["mine"])
  expect(lstatSync(join(home, ".config", "app.env")).isFile()).toBe(true)
  const registry = createAccountProjectRegistry({ ...accountAt(join(home, ".flywheel")), lane: "dev" })
  try { expect(await registry.list()).toEqual([]) } finally { await registry.dispose() }
})

test.each([
  ["goes into the entry of the project that arrived with it", false],
  ["stays out when another folder was at the project's place", true],
])("project data in a unit of its own %s", async (_name, occupied) => {
  const { directory, home, target } = project()
  const data = stagedUnit(directory, 2)
  mkdirSync(join(data, ".flywheel", "memory"), { recursive: true })
  writeFileSync(join(data, ".flywheel", "memory", "MEMORY.json"), "project memory")
  mkdirSync(join(data, ".flywheel", "project-lists"))
  writeFileSync(join(data, ".flywheel", "project-lists", "installed.1"), "")
  const sealed = sealExport(directory, [
    { to: target, section: "Project files", project: { root: target, label: "app" } },
    { to: posix.join(home, ".config", "app.env"), section: "Private files" },
    { to: posix.join(target, ".flywheel"), section: "Session files", data: { project: target, path: ".flywheel" } },
  ])
  if (occupied) mkdirSync(target, { recursive: true })
  const result = await sendExport(loopbackHost(home).host, sealed, { print: () => {} })
  const userDataRoot = join(home, ".flywheel")
  for (const { id } of recordedProjects(userDataRoot)) expect(existsSync(join(projectEntryDir(userDataRoot, id), "project-lists", "installed.1"))).toBe(false)
  const found = recordedProjects(userDataRoot).map(({ id }) => readFileSync(join(projectEntryDir(userDataRoot, id), "memory", "MEMORY.json"), "utf8"))
  expect({ found, kept: result.kept, failed: result.failed, listed: result.placement !== undefined })
    .toEqual(occupied ? { found: [], kept: [target, posix.join(target, ".flywheel")], failed: [], listed: false } : { found: ["project memory"], kept: [], failed: [], listed: true })
  expect(existsSync(join(target, ".flywheel"))).toBe(false)
})

/** The machine with a release from before the units of data, whose answer names no such unit. */
const earlierRelease = (host: MachineSetupHost): MachineSetupHost => ({
  ...host,
  start: (command, terminal, stdin) => host.start(command, { ...terminal, output: (line) => { terminal.output(line.replace(',"takesDataApart":true', "")) } }, stdin),
})

test("a machine whose release places no data apart from the checkout is asked first, and gets no part of such a clone", async () => {
  const { directory, home, target, sealed: whole } = project()
  const later = loopbackHost(home)
  expect([await takesDataApart(later.host), await takesDataApart(earlierRelease(later.host))]).toEqual([true, false])
  mkdirSync(join(stagedUnit(directory, 2), ".flywheel"), { recursive: true })
  const sealed = sealExport(directory, [...whole.units, { to: posix.join(target, ".flywheel"), section: "Session files", data: { project: target, path: ".flywheel" } }])
  const machine = loopbackHost(home)
  await expect(sendExport(earlierRelease(machine.host), sealed, { print: () => {} })).rejects.toThrow("Update Flywheel on the machine")
  expect(machine.confirmed).toEqual([0])
  expect([existsSync(target), existsSync(join(home, ".config"))]).toEqual([false, false])
  // After the update of the machine, the same copy goes.
  expect(await sendExport(loopbackHost(home).host, sealed, { print: () => {} })).toMatchObject({ placement: expect.any(String), kept: [], failed: [] })
})

test("a file that could not be put in its place waits for the next run, which sends no part again", async () => {
  const { directory, home, target, sealed } = project()
  // A file where the folder must go blocks it, also for an administrator.
  writeFileSync(join(home, ".config"), "in the way")
  const blocked = await sendExport(loopbackHost(home).host, sealed, { print: () => {} })
  expect(blocked).toEqual({ placement: expect.any(String), kept: [], failed: [posix.join(home, ".config", "app.env")] })
  unlinkSync(join(home, ".config"))
  const again = readExport(directory)
  if (!again) throw new Error("the export is gone")
  const next = loopbackHost(home)
  expect(await sendExport(next.host, again, { print: () => {} })).toEqual({ placement: blocked.placement ?? "", kept: [], failed: [] })
  expect(next.confirmed).toEqual([sealed.parts.length])
  expect(readFileSync(join(home, ".config", "app.env"), "utf8")).toBe("KEY=1\n")
  expect(existsSync(join(target, "run.sh"))).toBe(true)
  expect(existsSync(directory)).toBe(false)
})

test.each([
  ["the clone that it placed", false],
  ["a folder that it found there", true],
])("after a connection lost at the end, the next run answers for %s and sends no part again", async (_name, foreign) => {
  const { directory, home, target, sealed } = project()
  if (foreign) mkdirSync(target, { recursive: true })
  await expect(sendExport(loopbackHost(home, { loseAnswersAfterParts: sealed.parts.length }).host, sealed, { print: () => {} })).rejects.toThrow("Run setup again to continue")
  const again = readExport(directory)
  if (!again) throw new Error("the export is gone")
  const next = loopbackHost(home)
  expect(await sendExport(next.host, again, { print: () => {} })).toEqual(foreign ? { kept: [target], failed: [] } : { placement: expect.any(String), kept: [], failed: [] })
  expect(next.confirmed).toEqual([sealed.parts.length])
})

test.each([
  ["is gone", (file: string) => { unlinkSync(file) }],
  ["has another size", (file: string) => { chmodSync(file, 0o600); truncateSync(file, 4_500) }],
])("a copy whose staged file %s is not continued, and a new one takes its place", (_name, damage) => {
  const { directory } = project()
  const folder = join(stagedUnit(directory, 0), "src")
  damage(join(folder, "large.bin"))
  // The staged tree keeps the modes of its source, also of a read-only folder.
  chmodSync(folder, 0o555)
  expect(readExport(directory)).toBeUndefined()
  startExport(directory)
  expect(readdirSync(join(directory, "tree"))).toEqual([])
})

test("progress shows part, percent, sizes, speed and time left, redrawn in a terminal and seldom without one", () => {
  const MiB = 1024 * 1024
  let now = 0
  const drawn: string[] = []
  const live = transferProgress({ print: () => {}, status: (text) => { drawn.push(text) }, now: () => now }, 100 * MiB, 20 * MiB)
  now = 10_000
  live.received("Chats", 60 * MiB)
  expect(drawn).toEqual(["Chats  [############--------]  60%  60.0 MiB of 100.0 MiB  4.0 MiB/s  under 1 min left"])
  now = 0
  const lines: string[] = []
  const plain = transferProgress({ print: (line) => { lines.push(line) }, now: () => now }, 100 * MiB, 0)
  for (let second = 1; second <= 50; second += 1) {
    now = second * 1000
    plain.received("Chats", second * MiB)
  }
  expect(lines).toEqual(["Chats: 1%, 1.0 MiB of 100.0 MiB, 1.0 MiB/s, 2 min left", "Chats: 31%, 31.0 MiB of 100.0 MiB, 1.0 MiB/s, 2 min left"])
})
