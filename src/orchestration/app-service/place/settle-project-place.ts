import { isAbsolute } from "node:path"

import type { OwnedCommandRunner } from "../../../infra/owned-command.js"
import type { ServeLane } from "../../../infra/platform/cli-subprocess.js"
import type { AccountDirectories, StartupDirectories } from "../../../infra/platform/files/directory-authorities.js"
import { projectEntryDir, projectStateDir, type ProjectStateDir, stateInEntry } from "../../../infra/platform/files/project-state-directory.js"
import { type ProjectId, recordedProjects, type RecordedProject } from "../../../infra/projects/project-records.js"
import { type DeviceOf, foldersAt, PlaceLook } from "../../../infra/projects/project-place.js"
import { stubIn } from "../../workspace-state/moved-store.js"
import { endOwnersOnOtherSystems } from "../../workspace-state/project-state-lease.js"
import { claimProjectServing, projectServingPids, type ProjectServingClaim } from "../runtime/project-serving-lane.js"
import { ACCOUNT_DRAIN_HARD_EXIT_MS } from "../runtime/runtime-shutdown.js"
import { finishLeftProjects, unfinishedEnds } from "./leave-project.js"
import { pendingWork, type PlaceFacts, recordStay, settleProjectData, takeSettings } from "./project-data-work.js"
import { checkedFolder, checkedStore } from "./tracked-store.js"

export interface PlacePorts {
  /** Whether the running build opened a project on this machine before. */
  readonly buildProven: () => Promise<boolean>
  readonly run: OwnedCommandRunner
  /** Runs `settleProjectData`. The account service does it in a Worker, because
   *  the work is synchronous and a join takes as long as its chats are many. */
  readonly settle?: (facts: PlaceFacts) => Promise<void>
  /** Runs `finishLeftProjects` for the project that opens, in a Worker for the
   *  same reason: it deletes the files of a project or joins its chats. */
  readonly finishLeft?: (userDataRoot: string, project: { readonly id: ProjectId; readonly root: string }) => Promise<void>
  /** Told before work begins that others wait for. */
  readonly working?: () => Promise<void>
  readonly deviceOf?: DeviceOf
}

/** Brings the data of the project to where it belongs, and answers the
 *  directories to open the project with. The project has its entry already.
 *  Call it before anything reads the store (ARCH-DIRECTORIES-040). An open with
 *  nothing to do looks at the disk once, starts no process, and takes no lock.
 *  What a project that ended still has in this folder goes first. */
export async function settleProjectPlace({ userDataRoot, accountHome }: AccountDirectories, opened: RecordedProject, ports: PlacePorts): Promise<StartupDirectories> {
  const projectRoot = opened.root
  if (unfinishedEnds(userDataRoot, opened).length > 0) {
    const finishLeft: NonNullable<PlacePorts["finishLeft"]> = ports.finishLeft ?? ((root, project) => finishLeftProjects(root, ports.run, project))
    await finishLeft(userDataRoot, { id: opened.id, root: projectRoot })
  }
  const place = { userDataRoot, projectRoot, entryDir: projectEntryDir(userDataRoot, opened.id) }
  let look = new PlaceLook(place, ports.deviceOf)
  let project = await checkedStore(userDataRoot, opened, ports.run, look.projectHasStore)
  const { chosen, oneDisk } = look
  const facts = { ...place, addressName: opened.address.name, chosen, oneDisk, proven: chosen && await ports.buildProven(), storeTracked: isStoreTracked(project) }
  const work = pendingWork(facts, look)
  if (work !== undefined) {
    await ports.working?.()
    const { project: judged, ...answer } = await checkedFolder(userDataRoot, project, ports.run)
    project = judged
    const now: PlaceFacts = { ...facts, ...answer, storeTracked: isStoreTracked(project), formerRoots: formerRoots(userDataRoot, project) }
    if (pendingWork(now, look) !== undefined) await (ports.settle ?? settleProjectData)(now)
    look = new PlaceLook(place, ports.deviceOf)
  } else if (chosen && !facts.proven) {
    const later = pendingWork({ ...facts, proven: true }, look)
    if (later !== undefined) recordStay(facts, later, { reason: "unproven-build", detail: "this build did not open a project on this machine before" })
    else forgetStay(facts, project)
  } else forgetStay(facts, project)
  // A project that starts in its entry can have settings already, such as those of an import. Without a choice, an account
  // of an earlier release keeps them where that release reads them, also for a project that starts in its entry.
  if (look.startsInEntry && !look.settingsInEntry && look.folders(isStoreTracked(project)).stateDir === stateInEntry(place.entryDir)) {
    takeSettings({ ...place, formerRoots: formerRoots(userDataRoot, project) })
    look = new PlaceLook(place, ports.deviceOf)
  }
  return { userDataRoot, accountHome, ...look.folders(isStoreTracked(project)), executionCwd: projectRoot }
}

/** Data that is where it belongs has no reason to stay. */
function forgetStay(facts: Parameters<typeof recordStay>[0], { stay }: RecordedProject): void {
  if (stay !== undefined) recordStay(facts, undefined)
}

const isStoreTracked = (project: RecordedProject): boolean => project.checkedStore?.tracked === true

/** The project's first path, whose settings a rename left behind. Another
 *  project that has this path now has the settings there too. It reads every
 *  record of the account, so only work on the settings asks. */
function formerRoots(userDataRoot: string, { id, root, address: { name } }: RecordedProject): readonly string[] {
  if (!isAbsolute(name) || name === root) return []
  return recordedProjects(userDataRoot).some((other) => other.id !== id && other.root === name) ? [] : [name]
}

const EARLIER_SERVICE_POLL_MS = 50

/** Settles when no earlier service of `lane` still closes the project, and at
 *  the latest when such a service has to have ended. */
async function earlierServiceLeft(stateDir: ProjectStateDir, lane: ServeLane): Promise<void> {
  const deadline = Date.now() + ACCOUNT_DRAIN_HARD_EXIT_MS
  while (projectServingPids(stateDir, lane).some((pid) => pid !== process.pid) && Date.now() < deadline) {
    await new Promise<void>((resolve) => { setTimeout(resolve, EARLIER_SERVICE_POLL_MS) })
  }
}

/** Settles the place of a project's data and claims the project there for the
 *  account service of `lane`. Another process can move the data after this one
 *  looked and before it claimed, and none can afterwards, so a claim that finds
 *  a stub looks again. */
export async function claimSettledProject(account: AccountDirectories, present: () => RecordedProject, lane: ServeLane, ports: Omit<PlacePorts, "working">): Promise<{ readonly claim: ProjectServingClaim; readonly directories: StartupDirectories }> {
  for (let before: string | undefined; ;) {
    const project = present()
    // A service that still closes the project would keep its data where it is.
    const working = (): Promise<void> => earlierServiceLeft(projectStateDir(project.root), lane)
    const directories = await settleProjectPlace(account, project, { ...ports, working })
    const claim = await claimProjectServing(directories, lane)
    // A stub that stays has a reason in the log, and the open then says where the chats are.
    if (stubIn(directories.stateDir) === undefined || directories.stateDir === before) return { claim, directories }
    before = directories.stateDir
    claim.release()
  }
}

/** Takes a person's word that the owners of the project on other systems ended,
 *  as `endOwnersOnOtherSystems` does. A second store that waits to join is in
 *  the project's folder while the entry has the data, so both places count. */
export async function endOwnersOfProject(userDataRoot: string, projectRoot: string, since: number): Promise<void> {
  const places = new Set([projectStateDir(projectRoot), foldersAt(userDataRoot, projectRoot).stateDir])
  for (const stateDir of places) await endOwnersOnOtherSystems({ projectRoot, stateDir }, since)
}
