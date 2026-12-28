import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { projectStateDir } from "../../../../infra/platform/files/project-state-directory.js"
import type { ToolContext } from "../../../agent-runtime/tools/types.js"
import type { WireCall } from "../messages/values.js"
import { createHostCalls } from "./host-calls.js"
import { createHostSession } from "./host-session.js"
import { createSuspendedTime } from "./suspended-time.js"

const SESSION = "warm-up"

/** Runs each tool once, before the provider takes the memory and disk from which every machine of the image starts. The
 *  first call of an agent then finds the programs, the parsers, and Git's index loaded. The session of these calls ends
 *  here, so no machine starts with an identity that they made (ARCH-BOUNDARIES-021).
 *  @throws {Error} When a tool does not work, because an agent could not work on such a machine either. */
export async function warmUp({ workTree, spawnOwned, shellReady }: { readonly workTree: string; readonly spawnOwned: NonNullable<ToolContext["spawnOwned"]>; readonly shellReady: () => Promise<void> }): Promise<void> {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "flywheel-warm-up-")))
  const suspended = createSuspendedTime()
  const session = createHostSession({ sessionId: SESSION, spawnOwned, suspended, post: () => {}, tail: () => {}, rankLines: async () => undefined })
  const calls = createHostCalls({ session: () => session, send: () => {}, shellReady })
  const file = join(folder, "file.txt")
  const steps: readonly (readonly [tool: string, input: WireCall["input"]])[] = [
    ["bash", { command: "git status --short --branch && git log -1 --oneline", summary: "Read the repository" }],
    ["list", { path: "." }],
    ["write", { path: file, content: "one\n" }],
    ["read", { path: file }],
    ["edit", { path: file, edits: [{ old_string: "one", new_string: "two" }] }],
    ["apply_patch", { input: `*** Begin Patch\n*** Update File: ${file}\n@@\n-two\n+three\n*** End Patch` }],
    ["search", { pattern: "three", path: folder }],
  ]
  try {
    for (const [index, [tool, input]] of steps.entries()) {
      const { result } = await calls.execute(`${index}`, {
        call: `${index}`, tool, input,
        context: {
          sessionId: SESSION, loopId: SESSION, executionCwd: workTree, projectRoot: workTree, stateDir: projectStateDir(workTree), userDataRoot: folder, scratchDir: join(folder, "scratch"), toolUseId: `${index}`,
          capabilities: [], presentedNames: { edit: "edit", read: "read" }, unattended: true, citesCommands: false,
        },
        options: { readOnly: false, writeGuard: true, wholeFileReads: false, holdMs: 60_000, ranksLines: false },
      }, new Uint8Array(0))
      if (result.outcome !== "ok") throw new Error(`The tool ${tool} does not work on this machine: ${typeof result.content === "string" ? result.content : result.outcome}`)
    }
  } finally {
    await session.end()
    suspended.stop()
    await rm(folder, { recursive: true, force: true })
  }
}