import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import type { OwnedCommandRunner } from "../../../../infra/owned-command.js"
import { projectEntryDir, projectStateDir, stateInEntry, type ProjectStateDir } from "../../../../infra/platform/files/project-state-directory.js"
import { yieldToNextTask } from "../../../../infra/process/task-scheduling.js"
import type { ProjectId } from "../../../../infra/projects/project-records.js"
import { type DeviceOf, PlaceLook } from "../../../../infra/projects/project-place.js"
import type { MaintenanceQueue } from "../../background/runtime-maintenance-owner.js"
import type { MeasureRequest, ProjectMeasure } from "../../background/project-measure.js"
import { checkedFolder, checkedStore } from "../../place/tracked-store.js"
import type { ListedChats, ListedChatsOptions } from "../../projections/catalog/listed-chats.js"
import type { AccountProjectRegistry, FoundProject } from "../account-project-registry.js"
import type { AccountService, ProjectSlot } from "../account-service.js"

const log = Log.create({ service: "account-project-rows" })

/** Reads how many chats a project has and how much its data takes. */
export interface ProjectNumbers {
  /** Tells the numbers of each project once, until all are told or `signal`
   *  aborts. A number that cannot be read is absent, and so are the chats of a
   *  project that this service has open, because its own state has them. While
   *  this service opens or closes a project, its chats can be absent too. */
  measure(ids: readonly ProjectId[], measured: (measure: ProjectMeasure) => void, signal: AbortSignal): Promise<void>
  /** The number of listed chats, or undefined when it cannot be read. Waits for the end of an open or a close. */
  chats(id: ProjectId, signal: AbortSignal): Promise<number | undefined>
}

/** Whether this service has the project's store open, or can have it, and no state that names its chats. */
export const isOpeningOrClosing = (slot: ProjectSlot<unknown> | undefined): slot is Extract<ProjectSlot<unknown>, { readonly state: "opening" | "closing" }> => slot?.state === "opening" || slot?.state === "closing"

interface ProjectData {
  readonly look: PlaceLook
  readonly stateDir: ProjectStateDir
}

/** Where the data of a project is now, with the look at the disk that said so.
 *  Of a project whose folder is gone only the entry counts, because its old
 *  path can be another project's now. Throws when the folder cannot be read. */
export function dataOfProject(userDataRoot: string, { project, folderGone }: FoundProject, deviceOf?: DeviceOf): ProjectData {
  const entryDir = projectEntryDir(userDataRoot, project.id)
  const look = new PlaceLook({ userDataRoot, projectRoot: project.root, entryDir }, deviceOf)
  return { look, stateDir: folderGone ? stateInEntry(entryDir) : look.folders(project.checkedStore?.tracked === true).stateDir }
}

export function createProjectNumbers<Runtime extends { dispose(): Promise<void> }>({ userDataRoot, registry, service, follow, maintenance, run }: {
  readonly userDataRoot: string
  readonly registry: Pick<AccountProjectRegistry, "find">
  readonly service: Pick<AccountService<Runtime>, "project">
  readonly follow: (runtime: Runtime, options: ListedChatsOptions) => ListedChats
  readonly maintenance: Pick<MaintenanceQueue, "measure">
  readonly run: OwnedCommandRunner
}): ProjectNumbers {
  /** What to read of the project, or undefined when nothing of it can be read.
   *  A store that a repository brought is not read. */
  async function requestOf(id: ProjectId, bytes: boolean, signal: AbortSignal): Promise<MeasureRequest | undefined> {
    const found = registry.find(id)
    if (found === undefined) return undefined
    const { project, folderGone } = found
    const git: OwnedCommandRunner = (command, options) => run(command, { ...options, signal })
    // A deletion leaves what Git tracks now, so the size needs a new answer. The last one can still say whether the store is the person's.
    const answer = bytes && !folderGone ? await checkedFolder(userDataRoot, project, git).catch(() => undefined) : undefined
    if (signal.aborted) return undefined
    const checked = folderGone ? project : answer?.project ?? await checkedStore(userDataRoot, project, git).catch(() => undefined)
    try {
      const { stateDir } = dataOfProject(userDataRoot, { project: checked ?? project, folderGone })
      const inFolder = projectStateDir(project.root)
      return {
        id, projectRoot: project.root, stateDir, chats: checked !== undefined && service.project(id)?.state !== "open",
        // The data of the account home as a project is among the account's own, which is no size of a project.
        sized: !bytes || stateDir === userDataRoot ? [] : [
          { folder: projectEntryDir(userDataRoot, id) },
          ...(folderGone ? [] : [{ folder: inFolder, tracked: answer?.tracked ?? [] }]),
        ],
      }
    } catch (error) {
      log.debug("the data of a project cannot be looked at", { projectId: id, error: errorMessage(error) })
      return undefined
    }
  }
  return {
    async measure(ids, measured, signal) {
      let prepared: MeasureRequest[] = []
      const measurePrepared = async (): Promise<void> => {
        // The projects that Git is not asked about are all prepared in this turn.
        await yieldToNextTask()
        const requests = prepared
        prepared = []
        const untold = new Set(requests.map(({ id }) => id))
        await maintenance.measure(requests, (measure) => {
          untold.delete(measure.id)
          measured(measure)
        }, signal)
        // A Worker that failed told nothing about the rest, and nobody reads them again.
        if (!signal.aborted) for (const id of untold) measured({ id })
      }
      // Git runs for one project at a time. What is prepared meanwhile is measured together, because each job starts a Worker.
      let measuring = Promise.resolve()
      for (const id of ids) {
        const request = await requestOf(id, true, signal)
        if (signal.aborted) break
        if (request === undefined) {
          measured({ id })
          continue
        }
        prepared.push(request)
        measuring = measuring.then(measurePrepared)
      }
      await measuring
    },
    async chats(id, signal) {
      let slot = service.project(id)
      while (isOpeningOrClosing(slot)) {
        // The next slot says how it ended.
        await (slot.state === "opening" ? slot.opening : slot.closing).catch(() => {})
        slot = service.project(id)
      }
      if (slot?.state === "open") {
        const listed = follow(slot.runtime, { announceAfter: undefined, changed() {} })
        try {
          await listed.load()
          return listed.rows().length
        } finally {
          listed.release()
        }
      }
      const request = await requestOf(id, false, signal)
      let chats: number | undefined
      if (request !== undefined) await maintenance.measure([request], (measure) => { chats = measure.chats }, signal)
      return chats
    },
  }
}
