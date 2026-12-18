import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { OwnedCommandRunner } from "../../../infra/owned-command.js"
import { ensurePrivateRootDirectoryAsync } from "../../../infra/platform/files/private-path.js"
import { readFileUnder, writeFileUnder } from "../../../infra/platform/files/write-file-under.js"
import { agentDesktopPath } from "../../../infra/platform/native-assets.js"
import { mergeAbortSignals } from "../../../infra/timing/abort.js"
import type { ToolContext, ToolResult } from "../../agent-runtime/tools/types.js"
import { desktopOutput, unknownOutcome } from "./output.js"

function environment(home: string, capture: boolean) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(AGENT_DESKTOP_|RUST_LOG$)/i.test(key)))
  env.AGENT_DESKTOP_HOME = home
  // macOS screencapture writes a temporary PNG. Keep it under the same cleanup on interrupt.
  if (capture && process.platform === "darwin") env.TMPDIR = home
  return env
}

/** Run one validated action per owned process. Each agent keeps only the latest opaque ref map.
 *  A run can end without an abort, so no on-disk state waits for a disposal signal. */
export function createDesktop(runOwnedCommand: OwnedCommandRunner) {
  let refs: { path: string; json: string } | undefined
  return {
    async execute(action: { argv: string[]; stdin?: string; window?: string }, context: ToolContext): Promise<ToolResult> {
      const signal = mergeAbortSignals(context.signal, context.disposalSignal)
      const interrupted: ToolResult = { outcome: "interrupted", content: "Computer use was interrupted. Delivery is unknown. Inspect the app before repeating the action." }
      if (signal?.aborted) return interrupted
      const executable = agentDesktopPath()
      // SAFETY: computerAction puts the CLI command first in every validated action.
      const command = action.argv[0]!
      const capture = command === "screenshot"
      const home = await mkdtemp(join(tmpdir(), "fw-desktop-"))
      try {
        await ensurePrivateRootDirectoryAsync(home)
        if (refs && action.argv.some(arg => arg.startsWith("@"))) writeFileUnder(home, refs.path, refs.json)
        const result = await runOwnedCommand([executable, ...action.argv], {
          cwd: home,
          env: environment(home, capture),
          stdin: action.stdin,
          signal,
          onPayloadExit: "end-descendants",
          // Physical typing gets a per-character budget upstream. Settle before the dispatcher's 120 s watchdog.
          timeoutMs: command === "type" ? 110_000 : 20_000,
          maxOutputBytes: 4_000_000,
        })
        if (signal?.aborted) return interrupted
        const output = await desktopOutput(command, result, home, action.window, id => {
          // The pinned CLI stores a maximum of 1 MiB per snapshot. It resolves qualified refs by this path alone.
          const path = `snapshots/${id}/refmap.json`
          const map = readFileUnder(home, path, { maxBytes: 1_048_576 })
          if (!map) throw new Error("Missing snapshot refs")
          refs = { path, json: map.toString("utf8") }
        })
        return signal?.aborted ? interrupted : output
      } catch {
        return signal?.aborted ? interrupted : unknownOutcome("Could not complete the desktop command or read its private state. Check the Flywheel installation and temporary directory access.")
      } finally {
        await rm(home, { recursive: true, force: true })
      }
    },
  }
}
