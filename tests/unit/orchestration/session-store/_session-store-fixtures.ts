import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ManagedRuntime } from "effect"
import { EventStoreLive } from "../../../../src/infra/substrate/store/event-store-effect.js"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

export const createSessionStoreTestContext = () => {
  const baseDir = mkdtempSync(join(tmpdir(), "flywheel-session-store-"))
  const runtime = ManagedRuntime.make(EventStoreLive(resolveEventStoreDbFile(projectStateDir(baseDir))))
  return {
    runtime,
    cleanup: async () => {
      await runtime.dispose()
      rmSync(baseDir, { recursive: true, force: true })
    },
  }
}
