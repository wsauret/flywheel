import { moduleRuntimeHandle } from "../../../infra/definitions/modules/module-runtime.js"
import { ownedCommandRunner } from "../../../infra/owned-command.js"
import { serveLaneFor } from "../../../infra/platform/cli-subprocess.js"
import { CLOUD_AGENTS_COMMAND, CLOUD_AGENTS_COMMAND_NAME, CLOUD_AGENTS_SURFACE, cloudAgentsProtocol } from "../../../protocol/modules/cloud-agents.js"
import { moduleProtocol } from "../../app-service/module-protocol-host.js"
import type { FirstPartyModule } from "../../module-contract/module-catalog.js"
import { createCloudMachinesAccountService } from "./control/account-service.js"
import { BUILD_ROLE } from "./account/account-objects.js"
import { createCloudEnvironments } from "./agents/contribution.js"
import { joinedAgents } from "./agents/joined-agents.js"
import { createLiveAccount } from "./agents/live/live-account.js"
import { createLiveView } from "./agents/live/live-view.js"
import { PlacementFactSchemas } from "./agents/placement.js"
import { placementGuidance } from "./agents/placement-guidance.js"
import { cloudAgentsNoun } from "./cli/noun.js"
import { cloudAgentsConfigSection } from "./config.js"
import { createCloudAgentsAccount } from "./control/account-server.js"
import { createCloudAgentsControl } from "./control/cloud-agents-control.js"
import { createPrepareImage } from "./image/prepare-image.js"
import { decodeScriptAnswer, WRITE_SCRIPT_TASK } from "./setup/script-request.js"
import { createAccessStore } from "./control/access-store.js"
import { createProjectNames } from "./control/project-names.js"
import { createSetupStore } from "./control/setup-store.js"
import { toolHostBundle } from "./connection/tool-host-bundle.js"
import { createCloudAgentsProtocol } from "./protocol.js"
import { cloudAgentsService, createCloudAgentsService } from "./service.js"

const environments = createCloudEnvironments(serveLaneFor(process.execPath))

const cloudAgentsRuntime = moduleRuntimeHandle<{
  /** Whether the agents that this runner starts now go to cloud machines by default. */
  placesOnMachines(): boolean
}>("cloud-agents")

/** Cloud machines for a project's agents in the person's own AWS account. On by default, and inactive until a person
 *  sets up a project (PI-CLOUD-001, PI-CLOUD-002). */
export const cloudAgentsModule = {
  id: "cloud-agents", dependencies: [],
  host: "account",
  facts: { prefixes: ["cloud_machine."], sessionSchemas: () => PlacementFactSchemas, folders: [{ type: "cloud_machine.placed", path: ["workTree"] }] },
  storeJoin: joinedAgents,
  service: { handle: cloudAgentsService, create: createCloudAgentsService },
  runtime: {
    handle: cloudAgentsRuntime,
    // An agent of a chat tree renders its prompt from the modules that the tree captured, and its launches read the
    // live selection, so the guidance reads the live one too.
    create: ({ projectRoot, moduleSelection }) => ({
      placesOnMachines: () => moduleSelection().enabledModuleIds.includes("cloud-agents") && environments.placesOnMachines(projectRoot),
    }),
  },
  protocol: moduleProtocol({ contract: cloudAgentsProtocol, create: createCloudAgentsProtocol }),
  contributions: [
    {
      domain: "accountServices", id: "cloud-agents", value: {
        // The service reads the choices at each use, so a changed choice never cuts an upload.
        configuration: () => null,
        create: (options) => {
          const place = { userDataRoot: options.userDataRoot, lane: serveLaneFor(process.execPath) }
          const run = ownedCommandRunner(options.launcher.scope)
          const machines = createLiveView({ ...place, onAccountFile: options.onAccountFile })
          const { account, followOutdated } = createLiveAccount(createCloudMachinesAccountService({ ...place, config: options.configOwner, launcher: options.launcher.scope }), machines)
          const { nameOf, rootOf } = createProjectNames(options.registry)
          const control = createCloudAgentsControl({
            account, rootOf, prepareImage: createPrepareImage({ run, bundle: () => toolHostBundle(run), userDataRoot: options.userDataRoot }), machines, buildRole: BUILD_ROLE,
            setups: createSetupStore(place.userDataRoot, place.lane),
            access: createAccessStore(place.userDataRoot, place.lane),
            writeScript: async (projectRoot, request, signal) => decodeScriptAnswer(await options.runProjectTask(projectRoot, { module: "cloud-agents", task: WRITE_SCRIPT_TASK, input: request }, signal)),
          })
          followOutdated(control.refresh)
          return createCloudAgentsAccount(account, control, nameOf)
        },
      },
    },
    { domain: "projectTasks", id: WRITE_SCRIPT_TASK, value: { run: async (...task) => await (await import("./setup/script-author.js")).writeScriptTask.run(...task) } },
    { domain: "executionEnvironments", id: "cloud-agents", value: environments },
    { domain: "promptSections", id: "cloud-agents", value: { name: "Cloud agents", description: "Which agents run on cloud machines, and when one must run on this computer.", because: "It is sent only while the project's agents run on cloud machines." } },
    { domain: "promptFragments", id: "cloud-agents", value: {
      order: 3,
      render: ({ modules, capabilities }) => modules.get(cloudAgentsRuntime)?.placesOnMachines() ? placementGuidance(capabilities) : undefined,
    } },
    { domain: "config", id: cloudAgentsConfigSection.key, value: cloudAgentsConfigSection },
    { domain: "settings", id: "cloud-agents", value: { control: "binary", topic: "Agents & workflows", heading: "Delegation", headingRank: 1, shortcutRank: 195, label: CLOUD_AGENTS_COMMAND_NAME, description: "Run agents on machines in your AWS account. Off runs new ones here." } },
    { domain: "commands", id: CLOUD_AGENTS_COMMAND, value: {
      id: CLOUD_AGENTS_COMMAND,
      title: CLOUD_AGENTS_COMMAND_NAME,
      description: "Run agents on machines in your AWS account",
      aliases: [],
      opens: CLOUD_AGENTS_SURFACE,
    } },
    { domain: "cli", id: CLOUD_AGENTS_COMMAND, value: cloudAgentsNoun },
  ],
} as const satisfies FirstPartyModule
