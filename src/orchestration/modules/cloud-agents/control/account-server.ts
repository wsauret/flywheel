import type { Schema } from "effect"
import { decodeCloudAgentsRequest, type CloudAgentsAccountAnswer } from "../../../../protocol/modules/cloud-agents/account-requests.js"
import type { CloudAgentsDone, CloudAgentsView } from "../../../../protocol/modules/cloud-agents.js"
import type { AccountModuleRequestServer, AccountModuleService } from "../../../app-service/account/projects/account-module-services.js"
import type { CloudMachinesAccountService } from "./account-service.js"
import type { CloudAgentsControl } from "./cloud-agents-control.js"

/** The account-lifetime service of the module: the AWS account and its images, and the control that every client and
 *  the command line share. */
export interface CloudAgentsAccount extends AccountModuleService {
  readonly account: CloudMachinesAccountService
  readonly control: CloudAgentsControl
}

/** `nameOf`: the `address.name` of the project in a folder. */
export function createCloudAgentsAccount(account: CloudMachinesAccountService, control: CloudAgentsControl, nameOf: (projectRoot: string) => string): CloudAgentsAccount {
  return {
    account, control,
    serveRequest: serveCloudAgentsRequests(account, control, nameOf),
    async dispose() {
      await Promise.all([control.dispose(), account.dispose()])
    },
  }
}

/** Serves `flywheel cloud-agents`. */
function serveCloudAgentsRequests(account: CloudMachinesAccountService, control: CloudAgentsControl, nameOf: (projectRoot: string) => string): AccountModuleRequestServer {
  return async (raw, send, withdrawn) => {
    const request = decodeCloudAgentsRequest(raw)
    // Each part of an answer is JSON by its schema.
    const answer = (value: CloudAgentsAccountAnswer): Promise<void> => send(value satisfies Schema.Json)
    if (request.type === "idle") return await answer({ type: "idle", idle: control.idle() })
    if (request.type === "machine-certificate") return await answer({ type: "machine-certificate", certificate: await account.machineCertificate() })

    const addressName = nameOf(request.projectRoot)
    const view = (): CloudAgentsView => ({ ...control.view(addressName), machines: control.machines(addressName) })

    /** Tells each change of the view until the started work ended or the request left. */
    async function follow(started: CloudAgentsDone, runs: () => boolean): Promise<void> {
      if (!started.ok) {
        await answer({ type: "refused", error: started.error })
        return
      }
      for (;;) {
        const next = Promise.withResolvers<void>()
        const stop = control.subscribe((change) => { if (change === "state") next.resolve() })
        const leave = (): void => next.resolve()
        withdrawn.addEventListener("abort", leave, { once: true })
        try {
          const ran = runs()
          await answer({ type: "view", view: view() })
          if (!ran || withdrawn.aborted) return
          await next.promise
        } finally {
          stop()
          withdrawn.removeEventListener("abort", leave)
        }
      }
    }
    const works = (): boolean => control.view(addressName).work !== null

    switch (request.type) {
      case "register-machine": {
        const { account: confirmedAccount, region } = request.registration
        await account.registerMachine(addressName, request.registration)
        const environmentFiles = account.project(addressName)?.environment_files ?? []
        return await follow(control.startSetup(addressName, { confirmedAccount, region, environmentFiles, ensureImage: true }), () => control.builds(addressName))
      }
      case "status":
        // Nothing tells a command about a price that arrives after its answer.
        await control.readPrice(addressName)
        return await answer({ type: "view", view: view() })
      case "log": return await answer({ type: "log", log: control.buildLog(addressName) })
      case "files": return await answer({ type: "files", files: await control.projectFiles(addressName) })
      case "account-plan": {
        const profiles = request.profile === undefined ? await control.profiles(addressName) : undefined
        if (profiles?.kind === "problem") return await answer({ type: "account-plan", profile: "", plan: profiles })
        const profile = request.profile ?? profiles?.chosen ?? ""
        return await answer({ type: "account-plan", profile, plan: await control.accountPlan({ profile, region: request.region }) })
      }
      case "removal-plan": return await answer({ type: "removal-plan", plan: await control.removalPlan(addressName, request) })
      case "set-up": {
        if (!request.ensureImage) return await follow(control.setUp(addressName, request), works)
        const { confirmedAccount, region, profile } = request
        const { project } = control.view(addressName)
        const environmentFiles = project?.account === confirmedAccount && project.region === region ? project.environmentFiles : []
        return await follow(control.startSetup(addressName, { confirmedAccount, region, profile, environmentFiles }), () => control.builds(addressName))
      }
      case "build": return await follow(control.build(addressName, request.confirmedAccount), () => control.builds(addressName))
      case "remove": return await follow(control.remove(addressName, request, request), works)
    }
  }
}
