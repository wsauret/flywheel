import type { ServeLane } from "../../../../infra/platform/cli-subprocess.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { yieldToNextTask } from "../../../../infra/process/task-scheduling.js"
import type { AccountProjectRegistry, ReleasedHandoff, ReleasedHandoffStore } from "../account-project-registry.js"
import { leftOpen, projectServingPids, restoreReleasedProjectMarker } from "../../runtime/project-serving-lane.js"

const log = Log.create({ service: "left-projects" })
const PREDECESSOR_POLL_MS = 250

/** Tells `found` each project that an earlier service of this lane left with
 *  work to continue or a surface to serve again (ARCH-RUNTIME-032), as soon
 *  as that service has let go of it. A project that a service closed with
 *  nothing left to do is never opened. Runs off the attach path, reads one
 *  small file for each registered project, and never rejects. */
export async function findLeftProjects(input: {
  readonly lane: ServeLane
  readonly registry: Pick<AccountProjectRegistry, "list"> & ReleasedHandoffStore
  readonly signal: AbortSignal
  readonly found: (projectRoot: string, left: { readonly awakeForPhone?: true }) => void
}): Promise<void> {
  const { lane, registry, signal, found } = input
  const contained = (projectRoot: string | undefined, search: Promise<void>): Promise<void> => search.catch((error: unknown) => {
    log.warn("what an earlier service left could not be read; the next open of the project continues it", { projectRoot, error: errorMessage(error) })
  })
  const reported = new Set<string>()
  const scan = (projectRoot: string): Promise<void> => contained(projectRoot, leftOpen(projectRoot, lane, signal).then((left) => {
    if (left === undefined || reported.has(projectRoot)) return
    reported.add(projectRoot)
    log.info("an earlier service left a project open; it opens again", { projectRoot })
    found(projectRoot, left)
  }))
  await Promise.all([
    contained(undefined, registry.list().then(async (projects) => {
      const scans: Promise<void>[] = []
      for (const { projectRoot } of projects) {
        // One marker for each task, so a client that attaches during the scan is served between two.
        await yieldToNextTask()
        scans.push(scan(projectRoot))
      }
      await Promise.all(scans)
    })),
    contained(undefined, convertReleasedHandoffs(input, scan)),
  ])
}

/** Once the old service lets go, records its projects as left open before
 *  dropping its row. A second exit before the wake still leaves their
 *  markers. Compatibility: last written by v0.1.7. */
async function convertReleasedHandoffs({ lane, registry, signal }: Parameters<typeof findLeftProjects>[0], scan: (projectRoot: string) => Promise<void>): Promise<void> {
  const serves = ({ predecessorPid, projectRoots }: ReleasedHandoff): boolean => projectRoots.some((root) => projectServingPids(root, lane).includes(predecessorPid))
  await Promise.all(registry.releasedHandoffs(lane).map(async (row) => {
    while (row.predecessorPid !== process.pid && serves(row)) {
      await new Promise<void>((resolve) => { setTimeout(resolve, PREDECESSOR_POLL_MS) })
      if (signal.aborted) return
    }
    const last = registry.releasedHandoffs(lane).find(({ handoffId }) => handoffId === row.handoffId)
    if (signal.aborted || !last) return
    await Promise.all(last.projectRoots.map((root) => restoreReleasedProjectMarker(root, lane, last.phoneAwakeRoots.includes(root) ? { awakeForPhone: true } : {})))
    await registry.retireReleasedHandoff(lane, row.handoffId)
    await Promise.all(last.projectRoots.map(scan))
  }))
}
