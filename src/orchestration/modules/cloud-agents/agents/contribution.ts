/** The module's execution environments, as the kernel opens them (ARCH-STRUCTURE-048). What a project without cloud agents
 *  needs is here, and everything else loads at the first agent on a machine. */

import { realpath } from "node:fs/promises"
import { resolve } from "node:path"
import { managedHost } from "../control/managed-installation.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { ownedCommandRunner } from "../../../../infra/owned-command.js"
import type { ServeLane } from "../../../../infra/platform/cli-subprocess.js"
import type { ModuleExecutionEnvironments, ServedProject } from "../../../module-contract/module-execution-environments.js"
import { cloudAgentsProject, sameDestination, type CloudAgentsProject } from "../config.js"
import { createSetupStore } from "../control/setup-store.js"
import { createImageStore } from "../image/image-store.js"
import { servedFolderIdentity } from "./directory-names.js"
import { AGENT_IN_FLIGHT_KIND } from "./life/agent-state.js"
import { HOLD_IN_FLIGHT_KIND } from "./life/machine-holds.js"
import { placeAgent, type PlacementInput } from "./placement.js"
import type { ProjectAgents, ProjectAgentsPorts } from "./project-agents.js"

const log = Log.create({ service: "cloud-agents" })

interface Project {
  readonly served: ServedProject
  readonly installation: () => string | undefined
  readonly rootIdentity: string | null
  readonly workTreeOf: PlacementInput["workTreeOf"]
  /** A managed host keeps the cloud route after setup fails. A workspace claim then reports the missing image. */
  routesToMachine(choice: CloudAgentsProject, managed: boolean): boolean
  /** The owner of the project's machines, once something needs it. */
  agents?: Promise<ProjectAgents>
}

interface CloudEnvironments extends ModuleExecutionEnvironments {
  /** Whether a new agent of the project starts on a cloud machine unless its own launch keeps it on the project's
   *  computer: this runtime serves the project, its setting says cloud machines, and an image serves it. */
  placesOnMachines(projectRoot: string): boolean
}

export function createCloudEnvironments(lane: ServeLane, ports: ProjectAgentsPorts & { managedHost?: () => Promise<boolean> } = {}): CloudEnvironments {
  const projects = new Map<string, Project>()

  const agentsOf = (project: Project): Promise<ProjectAgents> => {
    project.agents ??= import("./project-agents.js").then(({ createProjectAgents }) => createProjectAgents(project.served, lane, ports, project.rootIdentity))
    return project.agents
  }

  return {
    placesOnMachines(projectRoot) {
      const project = projects.get(projectRoot)
      if (!project) return false
      const choice = cloudAgentsProject(project.served.config, project.served.addressName)
      try {
        return choice?.agents === "cloud-machines" && project.routesToMachine(choice, false)
      } catch (error) {
        // An image file that a newer release wrote fails each launch with its reason. It must not fail a request of the chat.
        log.debug("the machine image of the project could not be read", { kind: error instanceof Error ? error.name : typeof error })
        return false
      }
    },
    async open(launch) {
      const project = projects.get(launch.projectRoot)
      if (!project) return undefined
      const { addressName, config, projectionReader: reader, eventWriter: writer } = project.served
      const choiceOf = () => cloudAgentsProject(config, addressName)
      const managed = !launch.headless && (launch.chat !== undefined || choiceOf()?.agents === "cloud-machines")
        && await (ports.managedHost ?? managedHost)()
      const open = async (continued: boolean) => {
        const request = { ...launch, continued }
        const choice = choiceOf()
        const place = await placeAgent({
          launch: request, project: choice, workTreeOf: project.workTreeOf, reader, writer,
          origin: () => {
            const installation = project.installation()
            return installation === undefined ? undefined : { installation, lane, projectRoot: addressName }
          },
          hasImage: () => choice !== undefined && project.routesToMachine(choice, managed),
        })
        return place && await (await agentsOf(project)).open(request, place)
      }
      if (!launch.chat) return open(launch.continued)
      if (!managed) return undefined
      const { managedChat } = await import("./chat-machine.js")
      return managedChat({
        destination: () => {
          const choice = choiceOf()
          return choice?.agents === "cloud-machines" && project.routesToMachine(choice, managed) ? `${choice.account}/${choice.region}` : undefined
        },
        continued: await (await agentsOf(project)).hasWorkspace(launch.sessionId),
        open,
      })
    },
    serve(served) {
      const { addressName, directories: { projectRoot, userDataRoot }, config, projectionReader } = served
      const images = createImageStore(userDataRoot, lane)
      const setups = createSetupStore(userDataRoot, lane)
      const run = ownedCommandRunner(served.launcher)
      const project: Project = {
        served,
        // The folder may already have changed by the first lazy import of the machine owner.
        rootIdentity: servedFolderIdentity(projectRoot),
        installation: images.installation,
        routesToMachine(choice, managed) {
          const image = images.imageOf(addressName, choice)?.image
          if (image?.active) return true
          if (!managed || choice.agents !== "cloud-machines") return false
          // Setup may fail before the first upload, or still be repairing an unsuccessful build.
          const setup = setups.read().get(addressName)
          const failure = setup && sameDestination(choice, setup) ? setup.failure : image?.failure
          return failure !== undefined
        },
        async workTreeOf(directory) {
          const { exitCode, stdout } = await run(["git", "-C", directory, "rev-parse", "--show-toplevel", "--git-common-dir"], {})
          const [top, common] = stdout.trimEnd().split("\n")
          return exitCode === 0 && top && common ? { top: await realpath(top), repository: await realpath(resolve(directory, common)) } : undefined
        },
      }
      projects.set(projectRoot, project)
      const isUsed = async (): Promise<boolean> => cloudAgentsProject(config, addressName) !== undefined
        || (await Promise.all([HOLD_IN_FLIGHT_KIND, AGENT_IN_FLIGHT_KIND].map((kind) => projectionReader.sessionsWithInFlight(kind)))).some((sessions) => sessions.length > 0)
      void isUsed().then(async (used) => { if (used) await agentsOf(project) }).catch((error: unknown) => { log.warn("the cloud machines of the project could not be looked up", { error: errorMessage(error) }) })
      return {
        async dispose() {
          projects.delete(projectRoot)
          await (await project.agents)?.dispose()
        },
      }
    },
  }
}
