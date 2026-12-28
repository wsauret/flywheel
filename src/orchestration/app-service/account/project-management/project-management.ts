import type { OwnedCommandRunner } from "../../../../infra/owned-command.js"
import type { AccountDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import { projectOfFolder } from "../../../../infra/projects/project-records.js"
import type { MaintenanceQueue } from "../../background/runtime-maintenance-owner.js"
import { endOwnersOfProject } from "../../place/settle-project-place.js"
import type { ListedChats, ListedChatsOptions } from "../../projections/catalog/listed-chats.js"
import type { AccountProjectRegistry } from "../account-project-registry.js"
import type { AccountService } from "../account-service.js"
import type { ProjectStates } from "../known/project-states.js"
import { type AccountProjectRows, createAccountProjectRows } from "./account-project-rows.js"
import { type ActRuntime, createProjectActs, type ProjectActs, type ProjectActsOptions } from "./project-acts.js"
import { createProjectNumbers } from "./project-numbers.js"

/** What a person sees of the projects of this machine as a whole, and what
 *  they ask of one: the Projects view and the questions of a terminal. */
export interface ProjectManagement {
  readonly rows: AccountProjectRows
  readonly act: ProjectActs
  /** Takes the person's word that the Flywheels on other systems that opened the project until `since` ended. */
  readonly confirmEnded: (projectRoot: string, since: number) => Promise<void>
}

export function createProjectManagement<Runtime extends ActRuntime>({ userDataRoot, accountHome, registry, projects, states, follow, maintenance, run, blockers, ended, stopping }: AccountDirectories & Pick<ProjectActsOptions<Runtime>, "blockers" | "ended"> & {
  readonly registry: AccountProjectRegistry
  readonly projects: AccountService<Runtime>
  readonly states: ProjectStates
  readonly follow: (runtime: Runtime, options: ListedChatsOptions) => ListedChats
  readonly maintenance: Pick<MaintenanceQueue, "leave" | "measure">
  readonly run: OwnedCommandRunner
  /** Aborts when the service withdraws, which ends the acts that wait for an agent. */
  readonly stopping: AbortSignal
}): ProjectManagement {
  const numbers = createProjectNumbers({ userDataRoot, registry, service: projects, follow, maintenance, run })
  const confirmEnded = async (projectRoot: string, since: number): Promise<void> => {
    // An open in progress is refused on the records that go now. The client
    // that attaches after the answer must not join it.
    const project = projectOfFolder(userDataRoot, projectRoot)
    const slot = project && projects.project(project.id)
    if (slot?.state === "opening") await slot.opening.catch(() => {})
    await endOwnersOfProject(userDataRoot, projectRoot, since)
  }
  return {
    rows: createAccountProjectRows({ userDataRoot, registry, states, service: projects, follow, numbers }),
    act: createProjectActs({ userDataRoot, accountHome, registry, projects, states, numbers, maintenance, confirmEnded, blockers, ended }, stopping),
    confirmEnded,
  }
}
