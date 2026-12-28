import { existsSync } from "node:fs"
import { join } from "node:path"

import type { ServeLane } from "../../../../infra/platform/cli-subprocess.js"
import { directoryExists } from "../../../../infra/platform/files/directory-authorities.js"
import { MOVE_NOTE } from "../../../../infra/projects/project-place.js"
import type { ProjectId } from "../../../../infra/projects/project-records.js"
import { projectStateDir } from "../../../../infra/platform/files/project-state-directory.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { yieldToNextTask } from "../../../../infra/process/task-scheduling.js"
import type { AccountProject, AccountProjectRegistry, ReleasedHandoff, ReleasedHandoffStore } from "../account-project-registry.js"
import { leftOpen, projectServingPids, restoreReleasedProjectMarker } from "../../runtime/project-serving-lane.js"

const log = Log.create({ service: "left-projects" })
const PREDECESSOR_POLL_MS = 250

type LeftProject = Pick<AccountProject, "id" | "projectRoot">

/** Tells `found` each project that an earlier service of this lane left with
 *  work to continue or a surface to serve again (ARCH-RUNTIME-032), as soon
 *  as that service has let go of it. A project that a service closed with
 *  nothing left to do is never opened. A project whose move was cut counts too,
 *  and its open finishes the move. Runs off the attach path, reads one small
 *  file for each registered project, and never rejects. */
export async function findLeftProjects(input: {
  readonly lane: ServeLane
  readonly registry: Pick<AccountProjectRegistry, "list" | "open" | "folders"> & ReleasedHandoffStore
  readonly signal: AbortSignal
  readonly found: (id: ProjectId, left: { readonly awakeForPhone?: true }) => void
}): Promise<void> {
  const { lane, registry, signal, found } = input
  const contained = (projectRoot: string | undefined, search: Promise<void>): Promise<void> => search.catch((error: unknown) => {
    log.warn("what an earlier service left could not be read; the next open of the project continues it", { projectRoot, error: errorMessage(error) })
  })
  const reported = new Set<ProjectId>()
  const scan = ({ id, projectRoot }: LeftProject): Promise<void> => contained(projectRoot, (async () => {
    const folders = registry.folders(id)
    // A move brings the marker from the project's folder into the entry, so a search in that order cannot miss it.
    const places = existsSync(join(folders.stateDir, MOVE_NOTE)) ? [projectStateDir(folders.projectRoot), folders.stateDir] : [folders.stateDir]
    let left: Awaited<ReturnType<typeof leftOpen>>
    for (const stateDir of places) left ??= await leftOpen(stateDir, lane, signal)
    if (left === undefined || reported.has(id)) return
    reported.add(id)
    log.info("an earlier service left a project open; it opens again", { projectId: id, projectRoot })
    found(id, left)
  })())
  const scanAll = async (): Promise<void> => {
    const scans: Promise<void>[] = []
    for (const project of registry.list()) {
      // One marker for each task, so a client that attaches during the scan is served between two.
      await yieldToNextTask()
      scans.push(scan(project))
    }
    await Promise.all(scans)
  }
  await Promise.all([
    contained(undefined, scanAll()),
    contained(undefined, convertReleasedHandoffs(input, scan)),
  ])
}

/** Once the old service lets go, records its projects as left open before
 *  dropping its row. A second exit before the wake still leaves their
 *  markers. Compatibility: last written by v0.1.7. */
async function convertReleasedHandoffs({ lane, registry, signal }: Parameters<typeof findLeftProjects>[0], scan: (project: LeftProject) => Promise<void>): Promise<void> {
  const serves = ({ predecessorPid, projectRoots }: ReleasedHandoff): boolean => projectRoots.some((root) => projectServingPids(projectStateDir(root), lane).includes(predecessorPid))
  await Promise.all(registry.releasedHandoffs(lane).map(async (row) => {
    while (row.predecessorPid !== process.pid && serves(row)) {
      await new Promise<void>((resolve) => { setTimeout(resolve, PREDECESSOR_POLL_MS) })
      if (signal.aborted) return
    }
    const last = registry.releasedHandoffs(lane).find(({ handoffId }) => handoffId === row.handoffId)
    if (signal.aborted || !last) return
    await Promise.all(last.projectRoots.map((root) => restoreReleasedProjectMarker(projectStateDir(root), lane, last.phoneAwakeRoots.includes(root) ? { awakeForPhone: true } : {})))
    await registry.retireReleasedHandoff(lane, row.handoffId)
    // That service can have opened a project after this one read its list.
    await Promise.all(last.projectRoots.filter(directoryExists).map((projectRoot) => scan({ id: registry.open(projectRoot).id, projectRoot })))
  }))
}
