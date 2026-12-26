/** The module's execution environments, as the kernel opens them (ARCH-STRUCTURE-048). What a project without cloud agents
 *  needs is here, and everything else loads at the first agent on a machine. */

import { realpath } from "node:fs/promises"
import { resolve } from "node:path"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { ownedCommandRunner } from "../../../../infra/owned-command.js"
import type { ServeLane } from "../../../../infra/platform/cli-subprocess.js"
import type { ModuleExecutionEnvironments, ServedProject } from "../../../module-contract/module-execution-environments.js"
import { cloudAgentsProjects } from "../config.js"
import { createImageStore } from "../image/image-store.js"
import { AGENT_IN_FLIGHT_KIND } from "./life/agent-state.js"
import { HOLD_IN_FLIGHT_KIND } from "./life/machine-holds.js"
import { placeAgent, servingImage, type PlacementInput } from "./placement.js"
import type { ProjectAgents, ProjectAgentsPorts } from "./project-agents.js"

const log = Log.create({ service: "cloud-agents" })

interface Project {
  readonly served: ServedProject
  readonly workTreeOf: PlacementInput["workTreeOf"]
  readonly hasImage: PlacementInput["hasImage"]
  /** The owner of the project's machines, once something needs it. */
  agents?: Promise<ProjectAgents>
}

export function createCloudEnvironments(lane: ServeLane, ports: ProjectAgentsPorts = {}): ModuleExecutionEnvironments {
  const projects = new Map<string, Project>()

  const agentsOf = (project: Project): Promise<ProjectAgents> => {
    project.agents ??= import("./project-agents.js").then(({ createProjectAgents }) => createProjectAgents(project.served, lane, ports))
    return project.agents
  }

  return {
    async open(launch) {
      const project = projects.get(launch.projectRoot)
      if (!project) return undefined
      const { config, projectionReader: reader, eventWriter: writer } = project.served
      const place = await placeAgent({ launch, project: cloudAgentsProjects(config).get(launch.projectRoot), hasImage: project.hasImage, workTreeOf: project.workTreeOf, reader, writer })
      return place && await (await agentsOf(project)).open(launch, place)
    },
    serve(served) {
      const { directories: { projectRoot, userDataRoot }, config, projectionReader } = served
      const images = createImageStore(userDataRoot, lane)
      const run = ownedCommandRunner(served.launcher)
      const project: Project = {
        served,
        hasImage: (place) => servingImage(images.images(), projectRoot, place) !== undefined,
        async workTreeOf(directory) {
          const { exitCode, stdout } = await run(["git", "-C", directory, "rev-parse", "--show-toplevel", "--git-common-dir"], {})
          const [top, common] = stdout.trimEnd().split("\n")
          return exitCode === 0 && top && common ? { top: await realpath(top), repository: await realpath(resolve(directory, common)) } : undefined
        },
      }
      projects.set(projectRoot, project)
      const isUsed = async (): Promise<boolean> => cloudAgentsProjects(config).has(projectRoot)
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
