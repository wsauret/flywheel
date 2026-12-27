import { cloudAgentsCursor, type cloudAgentsProtocol, EMPTY_CLOUD_AGENTS_VIEW, type CloudAgentsAccountPlan, type CloudAgentsDone, type CloudAgentsProfiles, type CloudAgentsProjectFiles, type CloudAgentsRemovalPlan } from "../../../protocol/modules/cloud-agents.js"
import type { AccountModuleProtocolServices, ModuleProtocolRuntime } from "../../app-service/module-protocol-host.js"
import type { CloudAgentsControl } from "./control/cloud-agents-control.js"
import { cloudAgentsService } from "./service.js"

/** The clients' way to the control, for the project of the module's service. */
export function createCloudAgentsProtocol(services: AccountModuleProtocolServices): ModuleProtocolRuntime<typeof cloudAgentsProtocol> {
  const service = () => services.modules.get(cloudAgentsService)
  const unavailable = (): string => service()?.unavailable() ?? "Cloud agents are off. Turn them on in Settings."
  /** What the control answers for this project, or `otherwise` with the reason that there is none. */
  async function ask<T>(call: (control: CloudAgentsControl, projectRoot: string) => T | Promise<T>, otherwise: (reason: string) => T): Promise<T> {
    const current = service()
    const control = current?.control()
    return current && control ? await call(control, current.projectRoot) : otherwise(unavailable())
  }
  const problem = (message: string) => ({ kind: "problem", problem: { message } } as const)
  const refused = (error: string) => ({ ok: false, error } as const)
  return {
    serve: {
      cloudAgentsSnapshot: async () => ({
        cloudAgents: service()?.view() ?? EMPTY_CLOUD_AGENTS_VIEW,
        snapshotPosition: services.snapshotPosition({ kind: "cursor", cursor: cloudAgentsCursor() }),
      }),
      "cloud_agents.build_log": () => ask<{ readonly log: string | null }>((control, projectRoot) => ({ log: control.buildLog(projectRoot) }), () => ({ log: null })),
    },
    mutate: {
      "cloud_agents.watch": async ({ open }, connection) => {
        if (connection !== undefined) service()?.watch(open, connection)
        return { ok: true }
      },
      "cloud_agents.open_project": (_, connection) => ask<CloudAgentsDone>((control, projectRoot) => {
        control.openProject(projectRoot)
        if (connection !== undefined) service()?.followGuidance(connection)
        return { ok: true }
      }, refused),
      "cloud_agents.automatic": (choice) => ask<CloudAgentsDone>((control, projectRoot) => control.setAutomatic(projectRoot, choice), refused),
      "cloud_agents.profiles": () => ask<CloudAgentsProfiles>((control, projectRoot) => control.profiles(projectRoot), problem),
      "cloud_agents.account_plan": (choice) => ask<CloudAgentsAccountPlan>((control) => control.accountPlan(choice), problem),
      "cloud_agents.project_files": () => ask<CloudAgentsProjectFiles>(async (control, projectRoot) => {
        const files = await control.projectFiles(projectRoot)
        const model = service()?.scriptModel()
        return files.kind === "files" && model !== undefined ? { ...files, model } : files
      }, problem),
      "cloud_agents.removal_plan": () => ask<CloudAgentsRemovalPlan>((control, projectRoot) => control.removalPlan(projectRoot), problem),
      "cloud_agents.sign_in": ({ profile }) => ask<CloudAgentsDone>((control, projectRoot) => control.signIn(projectRoot, profile), refused),
      "cloud_agents.set_up": (choice) => ask<CloudAgentsDone>((control, projectRoot) => control.setUp(projectRoot, choice), refused),
      "cloud_agents.start_setup": (confirmed) => ask<CloudAgentsDone>((control, projectRoot) => control.startSetup(projectRoot, confirmed), refused),
      "cloud_agents.place": ({ agents }) => ask<CloudAgentsDone>((control, projectRoot) => control.place(projectRoot, agents), refused),
      "cloud_agents.allow_file": ({ path, allowed }) => ask<CloudAgentsDone>((control, projectRoot) => control.allowFile(projectRoot, path, allowed), refused),
      "cloud_agents.build": ({ confirmedAccount }) => ask<CloudAgentsDone>((control, projectRoot) => control.build(projectRoot, confirmedAccount), refused),
      "cloud_agents.remove": (confirmed) => ask<CloudAgentsDone>((control, projectRoot) => control.remove(projectRoot, confirmed), refused),
    },
    dispose() {},
  }
}
