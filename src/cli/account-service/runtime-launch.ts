import { resolveComposerHistoryPath } from "../../infra/platform/files/paths.js"
import { projectFolders, type PlacedProject } from "../../infra/projects/project-place.js"
import { embeddedEntrySpecifier, runsThroughBun } from "../../infra/platform/cli-subprocess.js"
import type { StartupDirectories } from "../../infra/platform/files/directory-authorities.js"
import { entryName, recordedProject, type ProjectId } from "../../infra/projects/project-records.js"
import { Log } from "../../infra/diagnostics/log.js"
import { lockCommandSupervisorEntry } from "../../infra/supervision/launch/command-supervisor-entry.js"
import { createLauncherScope, createProcessSupervisor, guardianCommand, type LauncherContext, type ProcessSupervisor } from "../../infra/process-supervisor.js"
import { startupTrace } from "../../infra/diagnostics/startup-trace.js"
import { projectOpenIntent } from "../../protocol/runtime/account-attach.js"
import type { AttachedRuntimeClient } from "../../protocol/runtime/app-service-types.js"
import type { SocketRuntimeClient } from "../../orchestration/app-service/account/connections/socket-runtime-client.js"
import type { RemoteAttach } from "../../orchestration/module-contract/terminal-remote.js"
import type { AccountProjects } from "../../protocol/client/projects/account-projects-reader.js"
import type { ProjectLook, TerminalFeed } from "../../tui/shell/terminal/terminal-chats.js"
import type { ProjectConnection } from "../../tui/shell/terminal/terminal-projects.js"
import type { AccountRuntimeAttach } from "./runtime-attach.js"
import { displayedRuntimeIdentity, type RuntimeIdentity } from "./runtime-identity-record.js"

const log = Log.create({ service: "runtime-launch" })

export interface CliLauncher extends LauncherContext {
  dispose(): Promise<void>
}

export async function createCliLauncher(supervisor?: ProcessSupervisor): Promise<CliLauncher> {
  const owned = supervisor ?? createProcessSupervisor({ guardianCommand: guardianCommand() })
  const lock = supervisor === undefined ? await lockCommandSupervisorEntry() : undefined
  if (lock?.kind === "failed") log.warn("command supervisor entry was not locked; launches read the live module", { reason: lock.reason })
  const scope = createLauncherScope(owned)
  const launcher: CliLauncher = {
    scope,
    guardian: owned.guardian,
    startGuardian: () => owned.start(),
    async dispose() {
      const outcome = await scope.close()
      await owned.dispose()
      if (!outcome.settled) throw new Error(`process launcher did not settle: ${outcome.reason}`)
    },
  }
  return launcher
}

export interface RuntimeLaunchOptions extends StartupDirectories {
  readonly attach: AccountRuntimeAttach
}

export interface LaunchedRuntimeClient {
  readonly client: AttachedRuntimeClient
  /** Ends this process's use of the runtime: the attach starts no service
   *  from now on, and the client closes after its calls in flight finish. */
  readonly dispose: () => Promise<void>
}

export function runtimeWorkerUrl(): string {
  return runsThroughBun(process.execPath)
    ? new URL("../composition/worker-entry.ts", import.meta.url).href
    : embeddedEntrySpecifier(import.meta.dir, "worker-entry.js")
}

/** The connections of one attach, which finds, starts, restarts, and follows
 *  the service for all of them. Only the first bytes of a connection name its
 *  project, by its canonical root, and by its id where the caller keeps one.
 *  A connection that only looks at a project starts no service either. */
async function projectConnector(attach: AccountRuntimeAttach): Promise<(projectRoot: string, project?: ProjectId, intent?: "runtime" | "look", takeOpen?: () => boolean) => SocketRuntimeClient> {
  startupTrace("socket runtime client start")
  const { createSocketRuntimeClient } = await import("../../orchestration/app-service/account/connections/socket-runtime-client.js")
  return (projectRoot, project, requestedIntent, takeOpen) => {
    const intent = requestedIntent ?? "runtime"
    log.info("socket runtime client start", { projectRoot, ...(project === undefined ? {} : { projectId: project }), intent })
    const client = createSocketRuntimeClient({
      socketPath: attach.socketPath,
      // The terminal learns the identity from its startup attach and then
      // from each snapshot, so a reconnect's attach needs only to settle.
      ensureRuntime: intent === "look" ? async () => {} : (report) => attach.ensure(report).then(() => {}),
      connectionPreface: () => attach.connectionPreface(projectRoot, project, intent, takeOpen?.()),
    })
    startupTrace("socket runtime client created")
    return client
  }
}

/** Connects a client to its one selected project through the account service. */
export async function launchRuntimeClient({ attach, projectRoot }: RuntimeLaunchOptions): Promise<LaunchedRuntimeClient> {
  const client = (await projectConnector(attach))(projectRoot)
  return {
    client,
    dispose: () => {
      attach.close()
      return client.close()
    },
  }
}

/** How the terminal reaches the projects that it shows. */
export interface TerminalRuntime {
  /** The project that the terminal opens first. */
  readonly project: ProjectConnection
  /** Connects another project of this machine by its id. Absent for a
   *  terminal on another machine, which shows one project. */
  readonly connect?: (id: string, restore?: boolean) => ProjectConnection
  /** The feed of every known project of this machine and its chats, absent
   *  for a terminal on another machine. */
  readonly feed?: TerminalFeed
  /** Every project of this machine and the acts on them, absent for a
   *  terminal on another machine. */
  readonly accountProjects?: AccountProjects
  /** Ends this process's use of the runtime: the attach starts no service
   *  from now on, and each connection closes after its calls in flight finish. */
  readonly dispose: () => Promise<void>
}

/** Connects the terminal to its projects through the account service. */
export async function launchLocalRuntime(userDataRoot: string, { attach, attached, project: first, restore }: Extract<TerminalLaunch, { readonly kind: "local" }>): Promise<TerminalRuntime> {
  const connectClient = await projectConnector(attach)
  // An attach that fails shows its failure on the load screen; the card
  // then waits for the first snapshot of the attach that succeeds.
  const attachedIdentity = attached.then((identity) => identity && displayedRuntimeIdentity(identity), () => undefined)
  const open = new Set<{ readonly release: () => Promise<void> }>()
  function connect(project: PlacedProject, restoring = false): ProjectConnection {
    const { id, root: projectRoot } = project
    const intent = projectOpenIntent(!restoring)
    const appService = connectClient(projectRoot, id, "runtime", intent.take)
    const connection: ProjectConnection = {
      id, projectRoot, appService, attachedIdentity,
      // An open can move the prompts while the terminal shows the project. The disk alone says where they are now, so no record is read again before the first frame.
      promptHistoryPath: () => resolveComposerHistoryPath(projectFolders(userDataRoot, project)),
      attach: {
        kind: "local", lane: attach.lane, restart: attach.restart,
        reopen: () => {
          intent.request()
          appService.reconnect()
        },
        confirmEnded: async (since) => {
          await attach.confirmEnded(projectRoot, since)
          appService.reconnect()
        },
      },
      release: async () => {
        await appService.close()
        open.delete(connection)
      },
    }
    open.add(connection)
    return connection
  }
  function look({ id, root }: Parameters<TerminalFeed["look"]>[0]): ProjectLook {
    const client = connectClient(root, entryName(id), "look")
    const looking: ProjectLook = {
      query: client.query,
      release: async () => {
        await client.close()
        open.delete(looking)
      },
    }
    open.add(looking)
    return looking
  }
  return {
    project: connect(first, restore),
    connect(id, restoring) {
      const project = recordedProject(userDataRoot, entryName(id))
      if (project === undefined) throw new Error(`The project ${id} has no readable record on this machine.`)
      return connect(project, restoring)
    },
    feed: {
      connect: attach.connectFeed, forget: attach.forgetProject, look,
      async setProjectColor(project, slot) {
        const answer = await attach.projects.request({ kind: "color", project, slot })
        if (answer.kind !== "done") throw new Error("Could not change the project color.")
      },
    },
    accountProjects: attach.projects,
    dispose: async () => {
      attach.close()
      await Promise.all([...open].map((connection) => connection.release()))
    },
  }
}

/** How the terminal reaches its project's runtime: the account service on
 *  this machine, or a remote machine through the relay (PI-REMOTE-016). */
export type TerminalLaunch =
  | { readonly kind: "local"; readonly restore?: boolean; readonly attach: AccountRuntimeAttach; readonly attached: Promise<RuntimeIdentity | undefined>; readonly project: PlacedProject }
  | { readonly kind: "relay"; readonly remote: RemoteAttach }
