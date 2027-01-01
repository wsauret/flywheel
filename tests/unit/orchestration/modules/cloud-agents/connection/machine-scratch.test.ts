import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, realpathSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { projectEntryDir, projectStateDir, stateInEntry } from "../../../../../../src/infra/platform/files/project-state-directory.js"
import { createMachineCalls } from "../../../../../../src/orchestration/modules/cloud-agents/connection/machine-calls.js"
import { createMachinePaths } from "../../../../../../src/orchestration/modules/cloud-agents/connection/machine-paths.js"
import { createMachineScratch } from "../../../../../../src/orchestration/modules/cloud-agents/connection/machine-scratch.js"
import type { Json } from "../../../../../../src/orchestration/modules/cloud-agents/messages/envelope.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"
import { homeRuntime, hostileToolHost } from "../_in-memory-machine.js"

const directory = temporaryDirectories()
const closing: (() => void)[] = []
afterEach(() => { for (const close of closing.splice(0)) close() })

/** A machine that names these files as what the agent wrote into scratch folders. */
const machineThatNames = (root: string, ...paths: readonly string[]) => machineOf({ root, machine: {} }, ...paths)
function machineOf(at: Pick<Parameters<typeof homeRuntime>[0], "root" | "machine">, ...paths: readonly string[]) {
  const value: Json = { atMs: 1, left: [], files: paths.map((path) => ({ path, size: 0, executable: false })) }
  const { openSocket } = hostileToolHost((message) => message.kind === "request" && message.request.kind === "scratch" ? { kind: "answer", id: message.id, value } : undefined)
  const { machine } = homeRuntime({ ...at, openSocket })
  closing.push(() => { machine.close() })
  return machine
}

describe.skipIf(process.platform === "win32")("the scratch files that a machine names", () => {
  test("arrive at the same path in the scratch folder of any session", async () => {
    const root = realpathSync(directory("cloud-scratch-"))
    const path = join(root, ".flywheel/sessions/other/scratch/notes/bin/a.md")
    expect(await machineThatNames(root, path).scratch.take()).toEqual([])
    expect(existsSync(path)).toBe(true)
  })

  test("arrive in the session folders of a project whose data is in its entry, and not in those of another project", async () => {
    const root = realpathSync(directory("cloud-scratch-"))
    const userDataRoot = realpathSync(directory("cloud-scratch-account-"))
    const entry = projectEntryDir(userDataRoot, "app")
    mkdirSync(entry, { recursive: true })
    const taken = (folder: string) => machineOf({ root, machine: { stateDir: stateInEntry(entry) } }, join(folder, "sessions/agent-1/scratch/a.md")).scratch.take()
    expect(await taken(entry)).toEqual([])
    expect(existsSync(join(entry, "sessions/agent-1/scratch/a.md"))).toBe(true)
    for (const foreign of [projectEntryDir(userDataRoot, "other"), join(root, ".flywheel")]) expect(await taken(foreign).catch(String)).toContain("in no scratch folder")
  })

  test.each([
    ["in the work tree", "src/a.ts"],
    ["in Flywheel's state", ".flywheel/config.toml"],
    ["beside the scratch folder", ".flywheel/sessions/agent-1/owner.pid"],
    ["above it by its spelling", ".flywheel/sessions/agent-1/scratch/../../../../../outside"],
    ["behind a link", ".flywheel/sessions/agent-1/scratch/link/a"],
    ["behind a link into the work tree", ".flywheel/sessions/agent-1/scratch/source/a.ts"],
    ["behind a link into the shell path", ".flywheel/sessions/agent-1/scratch/shims/bun"],
    ["in the shell path", ".flywheel/sessions/other/scratch/bin/bun"],
    ["in the private Review cache", ".flywheel/sessions/agent-1/scratch/flywheel-modules/review/repo/config"],
    ["in the search shims", ".flywheel/sessions/agent-1/scratch/search-shims/hash/grep"],
    ["in a runtime folder in another case", ".flywheel/sessions/agent-1/scratch/BiN/git"],
    ["in a managed command log", ".flywheel/sessions/agent-1/scratch/FLYWHEEL-agent-bg-id.log"],
    ["in a Git repository", ".flywheel/sessions/agent-1/scratch/clone/.git/hooks/post-checkout"],
  ])("are all refused for one %s, and nothing is written", async (_where, foreign) => {
    const root = realpathSync(directory("cloud-scratch-"))
    const scratch = join(root, ".flywheel/sessions/agent-1/scratch")
    mkdirSync(join(scratch, "bin"), { recursive: true })
    mkdirSync(join(root, "src"))
    symlinkSync(directory("cloud-scratch-elsewhere-"), join(scratch, "link"))
    symlinkSync(join(root, "src"), join(scratch, "source"))
    symlinkSync(join(scratch, "bin"), join(scratch, "shims"))
    const good = join(scratch, "good.md")
    // Joined by hand, so that the path keeps its spelling.
    const error = await machineThatNames(root, good, `${root}/${foreign}`).scratch.take().catch((thrown: unknown) => thrown)
    expect(error).toHaveProperty("message", expect.stringContaining("in no scratch folder"))
    expect([good, `${root}/${foreign}`].map((path) => existsSync(path))).toEqual([false, false])
  })
})

test("scratch files over the limit together are refused before the first write", async () => {
  const projectRoot = realpathSync(directory("cloud-scratch-"))
  const paths = createMachinePaths([projectRoot])
  const files = ["a", "b"].map((name) => join(projectRoot, ".flywheel/sessions/agent-1/scratch", name))
  // Give the receiver one complete answer without copying a large payload through socket frames.
  const calls = createMachineCalls({ connected: () => true, send(message) {
    if (message.kind !== "request" || message.request.kind !== "scratch") throw new Error("expected a scratch request")
    const bytes = new Uint8Array(message.request.maxBytes + 1)
    const value = { atMs: 1, left: [], files: files.map((path, i) => ({ path: paths.toMachine(path), size: i === 0 ? 1 : bytes.length - 1, executable: false })) }
    calls.receive({ kind: "answer", id: message.id, value }, bytes)
  } })
  const scratch = createMachineScratch({ stateDir: projectStateDir(projectRoot), paths, ask: calls.ask, files: { send: async () => [] } })
  await expect(scratch.take()).rejects.toThrow("50 MB")
  expect(files.map((file) => existsSync(file))).toEqual([false, false])
})