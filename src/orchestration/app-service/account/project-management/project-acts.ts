import { isAbsolute, join, relative } from "node:path"

import { createOrderedLane } from "../../../../infra/async/ordered-lane.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { durationMs } from "../../../../infra/diagnostics/operation-log.js"
import { canonicalPathWithMissingTail } from "../../../../infra/platform/files/canonical-path.js"
import { type AccountDirectories, directoryExists } from "../../../../infra/platform/files/directory-authorities.js"
import { projectStateDir } from "../../../../infra/platform/files/project-state-directory.js"
import { foldersAt, holdsStore } from "../../../../infra/projects/project-place.js"
import { earlierProject, entryName, projectLookup, type ProjectId, type RecordedProject } from "../../../../infra/projects/project-records.js"
import { projectRefusalText, projectStaysText } from "../../../../protocol/client/projects/project-data-copy.js"
import type { AccountProjectAnswer, AccountProjectRequest, ProjectDataFolder, ProjectRefusal } from "../../../../protocol/runtime/project-acts.js"
import { earlierChatsIn } from "../../../workspace-state/moved-store.js"
import type { MaintenanceQueue } from "../../background/runtime-maintenance-owner.js"
import type { ReplacementBlocker, ReplacementBlockerReason } from "../../executor/replacement-blockers.js"
import type { AccountProjectRegistry, FoundProject } from "../account-project-registry.js"
import type { AccountService } from "../account-service.js"
import type { ProjectNumbers } from "./project-numbers.js"
import type { ProjectStates } from "../known/project-states.js"

const log = Log.create({ service: "project-acts" })

/** How often a project whose waiting chats may join is looked at while an agent works in it. */
const WORK_POLL_MS = 1_000

/** What is in progress of the project itself, which its close ends in order: no agent and no command works for it. */
const OF_THE_PROJECT: ReadonlySet<ReplacementBlockerReason> = new Set(["call", "opening", "recovery"])

/** Why nobody may close a project now. */
type InUse = Exclude<ProjectRefusal, { readonly kind: "failed" }>

export interface ActRuntime {
  attended(): boolean
  dispose(): Promise<void>
}

export interface ProjectActsOptions<Runtime extends ActRuntime> extends AccountDirectories {
  readonly registry: Pick<AccountProjectRegistry, "ids" | "find" | "open" | "folders" | "decline" | "joinsLater" | "place" | "reload">
  readonly projects: Pick<AccountService<Runtime>, "project" | "open" | "close" | "closeFor">
  readonly states: Pick<ProjectStates, "stateOf" | "setProjectColor">
  readonly numbers: Pick<ProjectNumbers, "chats">
  readonly maintenance: Pick<MaintenanceQueue, "leave">
  /** What an agent or a command does in the project now. */
  readonly blockers: (runtime: Runtime) => Promise<readonly ReplacementBlocker[]>
  /** Takes the person's word that the Flywheels on other systems that opened the project until `since` ended. */
  readonly confirmEnded: (projectRoot: string, since: number) => Promise<void>
  /** Told once a project ended, so that what this service keeps for it goes too. */
  readonly ended: (id: ProjectId) => void
  readonly pollMs?: number
}

/** Does what a person asks of a project as a whole (`AccountProjectRequest`):
 *  the Projects view and the questions of a terminal send it. One act runs at a
 *  time, and one that is refused changed nothing. Only a `join-waiting` keeps
 *  the person's word also then, so the next open tries the join again. `gone`
 *  aborts when the client that asked is gone, which ends only what is read for it. */
export type ProjectActs = (request: AccountProjectRequest, gone: AbortSignal) => Promise<AccountProjectAnswer>

export function createProjectActs<Runtime extends ActRuntime>(options: ProjectActsOptions<Runtime>, stopping: AbortSignal): ProjectActs {
  const { userDataRoot, accountHome, registry, projects, states, numbers, maintenance } = options
  const lane = createOrderedLane()
  /** The projects whose waiting chats join when no agent works there. */
  const joining = new Set<ProjectId>()
  const isAccountHome = ({ root }: RecordedProject): boolean => projectStateDir(root) === userDataRoot

  /** What works in the project, or which other Flywheel has it open. */
  async function atWork(project: RecordedProject): Promise<InUse | undefined> {
    const { id, root } = project
    const slot = projects.project(id)
    if (slot?.state === "opening") {
      await slot.opening.catch(() => {})
      return atWork(project)
    }
    if (slot?.state === "open") {
      const works = (await options.blockers(slot.runtime)).some(({ reason }) => !OF_THE_PROJECT.has(reason))
      return works ? { kind: "working" } : undefined
    }
    const state = states.stateOf({ id, projectRoot: root })
    return state.kind === "held" ? { kind: "held", by: state.by } : undefined
  }

  /** Whether a window has the project open. One can attach during every wait,
   *  so this is asked last, right before the close. */
  function inWindow({ id }: RecordedProject): InUse | undefined {
    const slot = projects.project(id)
    return slot?.state === "open" && slot.runtime.attended() ? { kind: "open-here" } : undefined
  }

  const inUse = async (project: RecordedProject): Promise<InUse | undefined> => await atWork(project) ?? inWindow(project)

  /** Why `from` cannot join `into` now. A window that has `from` open counts
   *  unless the act tells that window where the chats went. */
  async function joinRefusal(from: RecordedProject, into: RecordedProject, windows: "refuse" | "tell"): Promise<ProjectRefusal | undefined> {
    if (isAccountHome(from)) return { kind: "account-home", label: from.label }
    return labelled(await atWork(from), from) ?? labelled(await atWork(into), into)
      ?? (windows === "refuse" ? labelled(inWindow(from), from) : undefined) ?? labelled(inWindow(into), into)
  }

  /** Ends the project, and gives its chats and its folder to `into` when that is named. */
  async function leave({ id }: RecordedProject, into?: RecordedProject): Promise<ProjectRefusal | undefined> {
    const step = { step: "project-act" } as const
    const end = async (): Promise<ProjectRefusal | undefined> => maintenance.leave({ userDataRoot, project: id, ...(into === undefined ? {} : { into: into.id }) })
    try {
      return await projects.closeFor(id, into === undefined ? "project ends" : "project joins another one", step, async (releaseClaim) => {
        // The claim is a hold on the folder that leaves, and Windows renames no folder that holds an open file.
        releaseClaim()
        if (into === undefined) return end()
        // A window can have opened it during the close of the first.
        return labelled(inWindow(into), into) ?? projects.closeFor(into.id, "project joins another one", step, async (releaseTarget) => {
          releaseTarget()
          return end()
        })
      })
    } finally {
      registry.reload([id, ...(into === undefined ? [] : [into.id])])
      const still = registry.find(id)
      if (still === undefined) options.ended(id)
    }
  }

  async function joinProjects(from: RecordedProject, into: RecordedProject, windows: "refuse" | "tell"): Promise<AccountProjectAnswer> {
    const refusal = await joinRefusal(from, into, windows) ?? await leave(from, into)
    if (refusal !== undefined) return refused(refusal)
    // A store that is still in the folder joins at the next open. The two are one project also when that open fails, and the
    // account service records why it did.
    await projects.open(into.id, "waiting chats join").catch(() => {})
    return { kind: "done", project: into.id, joined: from.id }
  }

  async function about(found: FoundProject, empty: boolean, gone: AbortSignal): Promise<AccountProjectAnswer> {
    const { project } = found
    const others = registry.ids().flatMap((id) => registry.find(id)?.project ?? [])
    const earlier = empty && !isAccountHome(project) ? earlierProject(project, others) : undefined
    const chats = earlier && await numbers.chats(earlier.id, gone)
    const earlierChats = earlierChatsIn(registry.folders(project.id).stateDir)
    return {
      kind: "about",
      // Without chats there is nothing to connect.
      ...(earlier === undefined || chats === undefined || chats === 0 ? {} : { looksLike: { project: earlier.id, label: earlier.label, root: earlier.root, chats } }),
      ...(earlierChats === undefined ? {} : { earlierChats }),
    }
  }

  async function place(found: FoundProject, named: string, joins: boolean, gone: AbortSignal): Promise<AccountProjectAnswer> {
    const { project } = found
    const folder = canonicalPathWithMissingTail(/^~(?=$|[/\\])/.test(named) ? join(accountHome, named.slice(1)) : named)
    if (!isAbsolute(named) && !named.startsWith("~")) return refused({ kind: "no-directory" })
    if (!directoryExists(folder)) return refused({ kind: "no-directory" })
    if (folder === accountHome) return refused({ kind: "folder-is-home" })
    if (isInside(folder, userDataRoot)) return refused({ kind: "folder-is-flywheel" })
    if (!found.folderGone && folder === project.root) return { kind: "done", project: project.id }
    if (isAccountHome(project)) return refused({ kind: "account-home" })
    if (!found.folderGone && registry.folders(project.id).stateDir === projectStateDir(project.root) && holdsStore(projectStateDir(project.root))) return refused({ kind: "data-in-folder" })
    const other = projectIn(folder)
    if (other !== undefined && other.project.id !== project.id) {
      // The chats of a project in use may be unreadable for that reason alone, and nobody is asked about a join that is refused.
      const use = await joinRefusal(other.project, project, "refuse")
      if (use !== undefined) return refused(use)
      const chats = await numbers.chats(other.project.id, gone)
      const { label } = other.project
      if (chats === undefined) return refused({ kind: "failed", message: `The sessions of ${label} cannot be read, so they cannot join. Open ${label} to repair it.` })
      if (chats > 0 && !joins) return { kind: "holds-chats", chats, label }
      return joinProjects(other.project, project, "refuse")
    }
    const refusal = await inUse(project)
    if (refusal !== undefined) return refused(refusal)
    await projects.closeFor(project.id, "project gets another folder", { step: "project-act" }, async () => { registry.place(project.id, folder) })
    return { kind: "done", project: project.id }
  }

  /** The project of an existing folder. One that holds chats of a Flywheel and
   *  has no entry yet gets it here, as its first open would give it. */
  function projectIn(folder: string): FoundProject | undefined {
    const known = registry.ids().map((id) => registry.find(id)).find((other) => other !== undefined && !other.folderGone && other.project.root === folder)
    return known ?? (holdsStore(projectStateDir(folder)) ? registry.find(registry.open(folder).id) : undefined)
  }

  /** Answers once the chats joined or why they did not, and while an agent
   *  works in the project at once: they join after it. */
  async function joinWaiting({ project }: FoundProject, since: number): Promise<AccountProjectAnswer> {
    const { id } = project
    await options.confirmEnded(project.root, since)
    const refusal = await joinNow(project)
    if (refusal !== undefined && refusal.kind !== "working") return refused(refusal)
    if (refusal !== undefined) {
      registry.joinsLater(id)
      if (!joining.has(id)) {
        joining.add(id)
        void joinOnceIdle(id).catch(errorMessage).then((problem) => {
          if (problem !== undefined) log.warn("the waiting chats of a project did not join; its next open tries again", { projectId: id, reason: problem })
        }).finally(() => { joining.delete(id) })
      }
    }
    return { kind: "done", project: id }
  }

  /** Closes the project and opens it again, which joins the chats that wait. Answers why they did not join. */
  async function joinNow(project: RecordedProject): Promise<ProjectRefusal | undefined> {
    const { id, root } = project
    const use = await atWork(project)
    if (use !== undefined) return use
    await projects.close(id, "waiting chats join")
    // The state of the project says why an open failed.
    await projects.open(id, "waiting chats join").catch(() => {})
    const state = states.stateOf({ id, projectRoot: root })
    if (state.kind === "held") return { kind: "held", by: state.by }
    if (state.kind === "failed") return { kind: "failed", message: state.error }
    // Another thread wrote the record of that open.
    registry.reload([id])
    const stay = registry.find(id)?.project.stay
    if (stay?.waiting !== undefined) return { kind: "held", by: stay.waiting.running ? "running-on-another-system" : "another-system" }
    return stay && { kind: "failed", message: projectStaysText(stay) }
  }

  /** Joins the waiting chats once no agent works in the project. Answers why they did not join. */
  async function joinOnceIdle(id: ProjectId): Promise<string | undefined> {
    for (;;) {
      await Bun.sleep(options.pollMs ?? WORK_POLL_MS)
      const project = registry.find(id)?.project
      // Another open can have joined them meanwhile.
      if (stopping.aborted || project?.stay?.waiting === undefined) return undefined
      const refusal = await lane.run(() => joinNow(project))
      if (refusal?.kind !== "working") return refusal && projectRefusalText(refusal, project.label)
    }
  }

  async function act(request: Exclude<AccountProjectRequest, { readonly kind: "about" | "data-folder" }>, gone: AbortSignal): Promise<AccountProjectAnswer> {
    const found = registry.find(entryName(request.project))
    if (found === undefined) return refused({ kind: "unknown" })
    const { id } = found.project
    switch (request.kind) {
      case "color":
        states.setProjectColor(id, request.slot)
        return { kind: "done", project: id }
      case "connect": {
        const into = registry.find(entryName(request.into))
        if (into === undefined) return refused({ kind: "unknown", label: "The earlier project" })
        // It came back since the question was asked.
        if (!into.folderGone) return refused({ kind: "failed", message: `${into.project.label} has its folder again: ${into.project.root}.` })
        return joinProjects(found.project, into.project, "tell")
      }
      case "decline":
        registry.decline(id, entryName(request.other))
        return { kind: "done", project: id }
      case "place": return place(found, request.folder, request.joins === true, gone)
      case "join-waiting": return joinWaiting(found, request.since)
      case "delete": {
        const refusal = isAccountHome(found.project) ? { kind: "account-home" } as const : await inUse(found.project) ?? await leave(found.project)
        return refusal === undefined ? { kind: "done" } : refused(refusal)
      }
    }
  }

  return async (request, gone) => {
    if (request.kind === "data-folder") return dataFolderAt(userDataRoot, canonicalPathWithMissingTail(request.root))
    if (request.kind === "about") {
      const found = registry.find(entryName(request.project))
      return found === undefined ? refused({ kind: "unknown" }) : about(found, request.empty, gone)
    }
    return lane.run(async () => {
      const started = performance.now()
      const id = entryName(request.project)
      const chats = request.kind === "delete" || request.kind === "connect" ? await numbers.chats(id, gone).catch(() => undefined) : undefined
      const answer = await act(request, gone)
      log.info("a person's act on a project", {
        act: request.kind, projectId: id, ...("into" in request ? { into: request.into } : "other" in request ? { other: request.other } : {}),
        ...(chats === undefined ? {} : { chats }), answer: answer.kind, ...(answer.kind === "refused" ? { refusal: answer.refusal.kind } : {}), durationMs: durationMs(started),
      })
      return answer
    })
  }
}

/** Where the data of the project at the canonical `projectRoot` is now. The
 *  record keeps the project's first path as the name of its address. Looks at
 *  this one project and measures nothing. */
function dataFolderAt(userDataRoot: string, projectRoot: string): ProjectDataFolder {
  const projects = projectLookup(userDataRoot)
  const { stateDir } = foldersAt(userDataRoot, projectRoot, projects)
  const firstRoot = projects.projectAt(projectRoot)?.address.name
  const roots = new Set([projectRoot, ...(firstRoot !== undefined && isAbsolute(firstRoot) ? [firstRoot] : [])])
  return { kind: "data-folder", directory: stateDir, former: [...roots].map((root) => projectStateDir(root)).filter((folder) => folder !== stateDir) }
}

/** Names the project that a refusal is about, for an act on two. */
const labelled = (use: InUse | undefined, { label }: RecordedProject): ProjectRefusal | undefined => use && { ...use, label }

const refused = (refusal: ProjectRefusal): AccountProjectAnswer => ({ kind: "refused", refusal })

function isInside(path: string, directory: string): boolean {
  const from = relative(directory, path)
  return from === "" || (!from.startsWith("..") && !isAbsolute(from))
}
