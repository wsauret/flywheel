import type { ProjectDirectories } from "../../src/infra/platform/files/directory-authorities.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter } from "../../src/infra/substrate/store/event-store-types.js"
import { projectStateComposition } from "../../src/orchestration/app-service/project-state/worker/project-state-recovery.js"

type ProjectState = ReturnType<typeof openProjectState>

export interface ProjectStateInput {
  readonly directories: ProjectDirectories
  /** The store's raw async reader, below the Worker's one projection reader. */
  readonly reader: AsyncEventStateReadSurface
  readonly writer: AsyncEventWriter
  readonly dbFile?: string
}

/** The state Worker's session composition over `reader`, in the Worker's two
 *  steps: the one projection reader, then the owners and gate over it. */
export function openProjectState(input: ProjectStateInput) {
  const composition = projectStateComposition({
    directories: input.directories,
    executionCwd: input.directories.projectRoot,
    dbFile: input.dbFile,
  })
  const projectionReader = composition.readSurface(input.reader, input.writer)
  return { ...composition.compose(projectionReader, input.writer), projectionReader }
}

/** The sessions whose recovery the claim of a later process, over a new Worker composition, still finds owed. */
export async function owedAtRestart(input: ProjectStateInput): Promise<string[]> {
  return (await openProjectState(input).open(true)).owed.map(({ sessionId }) => sessionId)
}

/** Opens a new state Worker composition and settles the repairs it claims. */
export async function recoverProject(input: ProjectStateInput, continues = false) {
  return recoverOpenedProject(openProjectState(input), continues)
}

/** Runs the Worker's open, including the conversion of released rows, before repair. */
export async function recoverOpenedProject(state: Pick<ProjectState, "open" | "recover">, continues = false) {
  return finishRepairs(state, await state.open(continues))
}

/** Repairs sessions after the Worker's claim, without opening the store again. */
export async function recoverOwedSessions(state: Pick<ProjectState, "claim" | "recover">, continues = false) {
  return finishRepairs(state, await state.claim(continues))
}

async function finishRepairs(state: Pick<ProjectState, "recover">, { owed, degraded }: Awaited<ReturnType<ProjectState["claim"]>>) {
  const failed = [...degraded]
  for (const entry of owed) {
    const error = await state.recover(entry)
    if (error !== null) failed.push({ sessionId: entry.sessionId, error })
  }
  return { sessionIds: owed.map(({ sessionId }) => sessionId), degraded: failed }
}
