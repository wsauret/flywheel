import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { access, lstat, readdir, realpath } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path"

import { Log } from "../../../../infra/diagnostics/log.js"
import type { ServeLane } from "../../../../infra/platform/cli-subprocess.js"
import { errnoCode } from "../../../../infra/platform/files/system-error.js"
import { entryName, ProjectFolderGoneError, projectOfFolder, type ProjectId } from "../../../../infra/projects/project-records.js"
import { startRefusalText } from "../../../../protocol/client/copy/start-failure-copy.js"
import { ADD_PROJECT_COPY, type ProjectOffer, type ProjectOffers, type TypedFolders } from "../../../../protocol/client/projects/add-project.js"
import { projectRefusalText } from "../../../../protocol/client/projects/project-data-copy.js"
import { holderOnAnotherSystem } from "../../../../protocol/runtime/project-holder.js"
import { startRefusalOf } from "../../../../protocol/runtime/serve-handshake.js"
import type { DiscoveredProject } from "../../../../protocol/rpc/runtime-protocol-schemas.js"
import type { WorkerBackgroundProcessClient } from "../../background/worker-background-client.js"
import { ProjectHeldError } from "../../runtime/project-serving-lane.js"
import type { AccountProjectRegistry } from "../account-project-registry.js"
import { type AccountService, ProjectAdmissionRefusal } from "../account-service.js"

const log = Log.create({ service: "project-picker" })
const GONE = "The project folder is gone."
const OFFER_LIFETIME_MS = 15 * 60_000

interface Grant {
  readonly caller: string
  readonly local: boolean
  readonly expires: number
  readonly choice: DiscoveredProject
}

interface PickerOptions {
  readonly lane: ServeLane
  readonly userDataRoot: string
  readonly backgroundClient: Pick<WorkerBackgroundProcessClient, "discover">
  readonly now?: () => number
}

/** Creates the account's Add project operations. The transport supplies its
 * admitted caller id on each request. Only a local terminal can name paths.
 * Discovery never registers a project. Only a successful open consumes an offer. */
export function createProjectPicker<Runtime extends { dispose(): Promise<void> }>(
  home: string, registry: AccountProjectRegistry, projects: AccountService<Runtime>,
  { lane, userDataRoot, backgroundClient, now = Date.now }: PickerOptions,
): (caller: string, local?: boolean) => ProjectOffers {
  const grants = new Map<string, Grant>()

  return (caller, local = false) => {
    const time = now()
    for (const [id, grant] of grants) {
      if (grant.expires > time) break
      grants.delete(id)
    }

    function offer(choice: DiscoveredProject, means?: string): ProjectOffer {
      const id = randomUUID()
      grants.set(id, { caller, local, expires: now() + OFFER_LIFETIME_MS, choice })
      const { root, project, name, lastActiveAt, heldBy } = choice
      const known = project === undefined ? undefined : entryName(project)
      const state = known && projects.project(known)?.state
      return {
        id, name, kind: known === undefined ? "new" : registry.listedIn(known, lane) ? "listed" : "used",
        ...(lastActiveAt === undefined ? {} : { lastActiveAt }),
        ...(heldBy !== undefined && (state === undefined || state === "failed") ? { heldBy } : {}),
        ...(local ? { folder: shortPath(home, root) } : {}),
        ...(means === undefined ? {} : { means }),
      }
    }

    return {
      async read() {
        try {
          const choices = await backgroundClient.discover({ home, userDataRoot })
          const counts = new Map<string, number>()
          for (const { name } of choices) counts.set(name, (counts.get(name) ?? 0) + 1)
          return choices.map(choice => {
            const row = offer(choice)
            if (counts.get(choice.name) === 1) return row
            if (row.folder) return { ...row, name: row.folder }
            const tag = choice.project ?? createHash("sha256").update(choice.root).digest("hex")
            return { ...row, name: `${tag.slice(-6)} · ${choice.name}` }
          })
        } catch (error) {
          log.info("project list read failed", { cause: failureKind(error), local })
          throw error
        }
      },
      ...(local ? { folders: (path: string) => typedFolders(home, userDataRoot, backgroundClient, path, offer) } : {}),
      async add({ id }) {
        const grant = grants.get(id)
        const refused = (reason: string, cause?: string) => {
          // The service records its own refusals once an open reaches it.
          if (cause) log.info("project choice refused", { cause, local })
          return { kind: "refused", reason } as const
        }
        if (!grant || grant.caller !== caller || grant.local !== local || grant.expires <= now()) {
          return refused("This choice expired. Open Add project again.", "expired-or-unknown")
        }
        const { root, identity, project, name } = grant.choice
        const problem = excluded(home, userDataRoot, root)
        if (problem) return refused(problem, "excluded")
        let projectId: ProjectId
        try {
          const current = await folderIdentity(root)
          if (!identity || current !== identity || await realpath(root) !== root) {
            return refused("The folder changed or disappeared. Open Add project again.", "changed-folder")
          }
          await access(root, constants.R_OK | constants.X_OK)
          // A deleted entry can be recreated with exactly the same id by open.
          if (project !== undefined && projectOfFolder(userDataRoot, root)?.id !== project) {
            return refused("The project changed. Open Add project again.", "changed-project")
          }
          projectId = registry.open(root).id
        } catch (error) {
          const cause = failureKind(error)
          if (!identity && (cause === "ENOENT" || cause === "ENOTDIR")) return refused(GONE, "missing-folder")
          return refused(folderError(error), cause)
        }
        try {
          await projects.open(projectId, "explicit open")
          grants.delete(id)
          return { kind: "added", project: projectId }
        } catch (error) {
          if (error instanceof ProjectAdmissionRefusal) return refused(error.message)
          const refusal = startRefusalOf(error)
          if (refusal?.kind === "open-on-another-system") return refused(projectRefusalText({ kind: "held", by: holderOnAnotherSystem(refusal) }, name))
          if (error instanceof ProjectHeldError) {
            const by = grant.choice.heldBy
            return refused(by ? projectRefusalText({ kind: "held", by }, name) : "Another Flywheel has this project open. Close it there first.")
          }
          // Only the terminal may see paths in a service message.
          if (refusal && (local || refusal.kind === "state-from-newer-release" || refusal.kind === "state-from-older-release")) {
            return refused(startRefusalText(refusal))
          }
          return refused(folderError(error, local))
        }
      },
    }
  }
}

function failureKind(error: unknown): string {
  return errnoCode(error) ?? (error instanceof Error ? error.name : "unknown")
}

function folderError(error: unknown, showServiceMessage = false): string {
  if (error instanceof ProjectFolderGoneError) return GONE
  switch (errnoCode(error)) {
    case "ENOENT":
    case "ENOTDIR": return projectRefusalText({ kind: "no-directory" }, "")
    case "EPERM":
    case "EACCES": return "Flywheel cannot read that folder. Check its permissions."
    default: return showServiceMessage && error instanceof Error && error.message ? error.message : "Flywheel could not open this project. Try again."
  }
}

function excluded(home: string, userDataRoot: string, root: string): string | undefined {
  if (root === home) return projectRefusalText({ kind: "folder-is-home" }, "")
  const path = relative(userDataRoot, root)
  if (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path)) return projectRefusalText({ kind: "folder-is-flywheel" }, "")
  return undefined
}

function shortPath(home: string, root: string): string {
  return root.startsWith(home + sep) ? `~${root.slice(home.length)}` : root
}

/** The same identity as fileIdentity, without synchronous IO on the account loop. */
async function folderIdentity(root: string): Promise<string | undefined> {
  const info = await lstat(root, { bigint: true })
  return info.isDirectory() ? `${info.ino} ${info.birthtimeNs}` : undefined
}

async function typedFolders(
  home: string, userDataRoot: string, backgroundClient: PickerOptions["backgroundClient"], path: string,
  offer: (choice: DiscoveredProject, means?: string) => ProjectOffer,
): Promise<TypedFolders> {
  const fail = (problem: string): TypedFolders => ({ heading: ADD_PROJECT_COPY.create, problem, folders: [] })
  const expanded = /^~(?=$|[/\\])/.test(path) ? join(home, path.slice(1)) : path
  if (!isAbsolute(expanded)) return fail("Enter an absolute path or start with ~/.")
  const into = path.endsWith("/") || path.endsWith(sep)
  try {
    const root = await realpath(expanded).catch((error: unknown) => {
      if (errnoCode(error) === "ENOENT" && !into) return undefined
      throw error
    })
    const folders: ProjectOffer[] = []
    if (root !== undefined && !(root === home && into)) {
      const problem = excluded(home, userDataRoot, root)
      if (problem) return fail(problem)
      const identity = await folderIdentity(root)
      if (!identity) return fail(projectRefusalText({ kind: "no-directory" }, ""))
      const selected = await backgroundClient.discover({ home, userDataRoot, folder: root })
      for (const choice of selected) {
        folders.push(offer(choice, selected.length === 1 ? undefined : choice.root === root ? "Only this folder" : "Whole repository"))
      }
    }
    const heading = folders.length === 2 ? "Which folder?" : folders[0]?.kind === "listed" || folders[0]?.kind === "used" ? ADD_PROJECT_COPY.projects : ADD_PROJECT_COPY.create
    if (!root || into) {
      const parent = root ?? await realpath(dirname(expanded))
      const prefix = root ? "" : basename(expanded)
      const entries = await readdir(parent, { withFileTypes: true })
      for (const item of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!item.name.startsWith(prefix) || (!prefix && item.name.startsWith("."))) continue
        const child = join(parent, item.name)
        if (excluded(home, userDataRoot, child)) continue
        if (!item.isDirectory()) {
          if (!item.isSymbolicLink()) continue
          try {
            const target = await realpath(child)
            if (excluded(home, userDataRoot, target) || !(await lstat(target)).isDirectory()) continue
          } catch {
            // A broken or unreadable link must not hide the other completions.
            continue
          }
        }
        folders.push({ id: randomUUID(), name: item.name, kind: "new", completion: true, folder: shortPath(home, child) })
      }
    }
    return folders.length ? { heading, folders } : fail(projectRefusalText({ kind: "no-directory" }, ""))
  } catch (error) {
    return fail(folderError(error))
  }
}
