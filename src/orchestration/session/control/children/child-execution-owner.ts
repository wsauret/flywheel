import { ensureSessionDir, sessionRelativeDir } from "../../../../infra/platform/files/paths.js"
import { openExistingStateDirectory, stateDirLocation, type ProjectStateDir } from "../../../../infra/platform/files/project-state-directory.js"
import { removeTreeUnder } from "../../../../infra/platform/files/write-file-under.js"
import { writeOwnerPid } from "../../pid-lock.js"

/** Prepares the filesystem owner before guarded publication. Rollback removes
 * only a directory this call created. */
export function prepareChildExecutionOwner(sessionId: string, stateDir: ProjectStateDir) {
  const relativeDir = sessionRelativeDir(sessionId)
  const existing = openExistingStateDirectory(stateDir, relativeDir)
  const created = existing === undefined
  existing?.close()
  const rollback = () => {
    if (!created) return
    const { baseDir, relativePath } = stateDirLocation(stateDir, relativeDir)
    removeTreeUnder(baseDir, relativePath)
  }
  try {
    ensureSessionDir(sessionId, stateDir)
    writeOwnerPid(sessionId, stateDir)
  } catch (error) {
    rollback()
    throw error
  }
  return { rollback }
}
