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

export function createCloudAgentsAccount(account: CloudMachinesAccountService, control: CloudAgentsControl): CloudAgentsAccount {
  return {
    account, control,
    serveRequest: serveCloudAgentsRequests(account, control),
    async dispose() {
      await Promise.all([control.dispose(), account.dispose()])
    },
  }
}

/** Serves `flywheel cloud-agents`. */
function serveCloudAgentsRequests(account: CloudMachinesAccountService, control: CloudAgentsControl): AccountModuleRequestServer {
  return async (raw, send, withdrawn) => {
    const request = decodeCloudAgentsRequest(raw)
    const { projectRoot } = request
    // Each part of an answer is JSON by its schema.
    const answer = (value: CloudAgentsAccountAnswer): Promise<void> => send(value satisfies Schema.Json)
    const view = (): CloudAgentsView => ({ ...control.view(projectRoot), machines: control.machines(projectRoot) })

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
    const works = (): boolean => control.view(projectRoot).work !== null

    switch (request.type) {
      case "machine-certificate": return await answer({ type: "machine-certificate", certificate: await account.machineCertificate() })
      case "register-machine": {
        const { account: confirmedAccount, region } = request.registration
        await account.registerMachine(projectRoot, request.registration)
        const environmentFiles = account.project(projectRoot)?.environment_files ?? []
        return await follow(control.startSetup(projectRoot, { confirmedAccount, region, environmentFiles, ensureImage: true }), () => control.builds(projectRoot))
      }
      case "idle": return await answer({ type: "idle", idle: control.idle() })
      case "status":
        // Nothing tells a command about a price that arrives after its answer.
        await control.readPrice(projectRoot)
        return await answer({ type: "view", view: view() })
      case "log": return await answer({ type: "log", log: control.buildLog(projectRoot) })
      case "files": return await answer({ type: "files", files: await control.projectFiles(projectRoot) })
      case "account-plan": {
        const profiles = request.profile === undefined ? await control.profiles(projectRoot) : undefined
        if (profiles?.kind === "problem") return await answer({ type: "account-plan", profile: "", plan: profiles })
        const profile = request.profile ?? profiles?.chosen ?? ""
        return await answer({ type: "account-plan", profile, plan: await control.accountPlan({ profile, region: request.region }) })
      }
      case "removal-plan": return await answer({ type: "removal-plan", plan: await control.removalPlan(projectRoot, request) })
      case "set-up": {
        if (!request.ensureImage) return await follow(control.setUp(projectRoot, request), works)
        const { confirmedAccount, region, profile } = request
        const { project } = control.view(projectRoot)
        const environmentFiles = project?.account === confirmedAccount && project.region === region ? project.environmentFiles : []
        return await follow(control.startSetup(projectRoot, { confirmedAccount, region, profile, environmentFiles }), () => control.builds(projectRoot))
      }
      case "build": return await follow(control.build(projectRoot, request.confirmedAccount), () => control.builds(projectRoot))
      case "remove": return await follow(control.remove(projectRoot, request, request), works)
    }
  }
}
