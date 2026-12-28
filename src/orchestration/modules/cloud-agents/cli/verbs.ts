import { parseArgs } from "node:util"
import { Option, Schema } from "effect"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { formatClock, formatDateTime } from "../../../../protocol/client/format.js"
import type { CloudAgentsProblem, CloudAgentsView } from "../../../../protocol/modules/cloud-agents.js"
import { decodeCloudAgentsAnswer, MachineRegistrationSchema, type CloudAgentsAccountAnswer, type CloudAgentsAccountRequest } from "../../../../protocol/modules/cloud-agents/account-requests.js"
import { cloudAgentsAccessDisclosure, cloudAgentsPlanItems, cloudAgentsProblemItems, cloudAgentsRead, cloudAgentsScreen, type CloudAgentsItem, type CloudAgentsSurfaceState } from "../../../../protocol/modules/cloud-agents/surface.js"
import type { CliCommandContext } from "../../../module-contract/cli-contribution.js"
import { CLOUD_AGENTS_USAGE } from "./usage.js"

type Verb = "status" | "setup" | "build" | "log" | "remove"
const OPTIONS = { "check-idle": { type: "boolean" }, "ensure-image": { type: "boolean" }, "machine-certificate": { type: "boolean" }, "machine-registration": { type: "string" }, account: { type: "string" }, profile: { type: "string" }, region: { type: "string" }, everyone: { type: "boolean" } } as const
const TAKES = {
  status: ["check-idle"], log: [], build: ["account"], setup: ["account", "profile", "region", "ensure-image", "machine-certificate", "machine-registration"], remove: ["account", "profile", "region", "everyone"],
} satisfies { [V in Verb]: readonly string[] }

function readOptions(verb: Verb, args: readonly string[]) {
  const { values } = parseArgs({ args: [...args], options: OPTIONS, strict: true, allowPositionals: false })
  const foreign = Object.keys(values).find((option) => !new Set<string>(TAKES[verb]).has(option))
  if (foreign !== undefined) throw new Error(`The verb ${verb} takes no option --${foreign}.`)
  return values
}

/** Runs one verb through the lane's account service, which goes on with the work when this process ends. The words are
 *  those of the surface that every client shows. */
export async function runCloudAgentsVerb(verb: Verb, args: readonly string[], context: Pick<CliCommandContext, "accountRequest" | "directories">, print: (line: string) => void = console.log): Promise<void> {
  let options: ReturnType<typeof readOptions>
  try {
    options = readOptions(verb, args)
    if ((options["machine-certificate"] || options["machine-registration"] !== undefined) && Object.keys(options).length !== 1) throw new Error("Machine setup takes one request at a time.")
  } catch (error) {
    console.error(`${errorMessage(error)}\n\n${CLOUD_AGENTS_USAGE}`)
    process.exitCode = 2
    return
  }
  const { projectRoot } = context.directories
  const { account, profile, region, everyone } = options
  const place = { ...(profile === undefined ? {} : { profile }), ...(region === undefined ? {} : { region }) }
  const fail = (): void => { process.exitCode = 1 }
  const problem = (stated: CloudAgentsProblem): void => {
    printItems(print, cloudAgentsProblemItems("problem", stated, { opensBrowser: false }))
    fail()
  }

  /** The one answer of a request that changes nothing. */
  async function ask<T extends CloudAgentsAccountAnswer["type"]>(request: CloudAgentsAccountRequest, type: T): Promise<Extract<CloudAgentsAccountAnswer, { readonly type: T }>> {
    let answer: CloudAgentsAccountAnswer | undefined
    await context.accountRequest(request, (payload) => { answer = decodeCloudAgentsAnswer(payload) })
    if (answer?.type !== type) throw new Error("The Flywheel service gave no answer to this command.")
    // SAFETY: the comparison above proved the discriminant, which the generic parameter hides from the narrowing.
    // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: a discriminant checked against a type parameter
    return answer as Extract<CloudAgentsAccountAnswer, { readonly type: T }>
  }

  /** Prints each step of started work, and answers the last view, or nothing when the service refused it. */
  async function follow(request: CloudAgentsAccountRequest): Promise<CloudAgentsView | undefined> {
    let last: CloudAgentsView | undefined
    let step: string | undefined
    let refusal: string | undefined
    await context.accountRequest(request, (payload) => {
      const answer = decodeCloudAgentsAnswer(payload)
      if (answer.type === "refused") refusal = answer.error
      if (answer.type !== "view") return
      last = answer.view
      const now = stepOf(last)
      if (now !== undefined && now !== step) print(now)
      step = now
    })
    if (refusal === undefined) return last
    problem({ message: refusal })
    return undefined
  }

  const screen = (view: CloudAgentsView, state: CloudAgentsSurfaceState): void => printItems(print, cloudAgentsScreen(view, state, { now: Date.now(), formatClock, formatDateTime, opensBrowser: false }).items, state.page === "files")
  const status = async (): Promise<CloudAgentsView> => (await ask({ type: "status", projectRoot }, "view")).view

  function imageResult(view: CloudAgentsView | undefined, expected: string, expectedRegion: string): void {
    if (!view) return
    const issue = view.ended?.problem ?? view.identityProblem ?? view.setup?.problem ?? view.image?.failure
    if (issue) return problem(issue)
    if (view.project?.account !== expected || view.project.region !== expectedRegion || view.image?.state !== "ready") {
      return problem({ message: "The selected account and region have no ready image for this project. Check /cloud-agents and repeat setup." })
    }
    print("The machine image is ready.")
    if (view.project.agents !== "cloud-machines") print("This project still uses this computer. Choose cloud machines in /cloud-agents to change it.")
  }

  async function setupAccount(): Promise<void> {
    if (options["machine-certificate"]) {
      const answer = await ask({ type: "machine-certificate", projectRoot }, "machine-certificate")
      return print(JSON.stringify(answer.certificate))
    }
    if (options["machine-registration"] !== undefined) {
      const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(MachineRegistrationSchema), { onExcessProperty: "error" })(options["machine-registration"])
      if (Option.isNone(decoded)) return problem({ message: "Invalid machine registration." })
      const registration = decoded.value
      return imageResult(await follow({ type: "register-machine", projectRoot, registration }), registration.account, registration.region)
    }
    const { plan, profile: chosen } = await ask({ type: "account-plan", projectRoot, ...place }, "account-plan")
    if (plan.kind === "problem") return problem(plan.problem)
    if (account === undefined) {
      printItems(print, [
        { kind: "fact", id: "profile", label: "AWS profile", value: chosen }, { kind: "fact", id: "region", label: "Region", value: plan.region },
        ...cloudAgentsPlanItems(await status(), plan), cloudAgentsAccessDisclosure,
      ])
      print(`\nNothing was changed. To set up this account, run the command again with --account ${plan.account}.`)
      return
    }
    if (options["ensure-image"]) {
      const view = await follow({ type: "set-up", projectRoot, profile: chosen, region: plan.region, confirmedAccount: account, ensureImage: true })
      return imageResult(view, account, plan.region)
    }
    const view = await follow({ type: "set-up", projectRoot, profile: chosen, region: plan.region, confirmedAccount: account })
    if (view?.ended?.problem !== undefined) return problem(view.ended.problem)
    if (view !== undefined) print(`AWS account ${account} is set up. The next step is the machine image: run the build verb.`)
  }

  switch (verb) {
    case "status": {
      if (options["check-idle"]) {
        const { idle } = await ask({ type: "idle", projectRoot }, "idle")
        print(idle ? "idle" : "busy")
        if (!idle) fail()
        return
      }
      const view = await status()
      const reads = cloudAgentsRead(view, { page: "overview" })?.type === "cloud_agents.project_files"
      screen(view, { page: "overview", ...(reads ? { files: (await ask({ type: "files", projectRoot }, "files")).files } : {}) })
      return
    }
    case "log": {
      const { log } = await ask({ type: "log", projectRoot }, "log")
      print(log ?? "No build of this project's machine image failed, or AWS kept no log.")
      return
    }
    case "setup": return await setupAccount()
    case "build": {
      const before = await status()
      if (before.project === null) return problem({ message: "Cloud agents are not set up for this project.", advice: "Run the setup verb first." })
      if (account === undefined) {
        const { files } = await ask({ type: "files", projectRoot }, "files")
        if (files.kind === "problem") return problem(files.problem)
        screen(before, { page: "files", files })
        print(`\nNothing was changed. To build the image in AWS account ${before.project.account}, run the command again with --account ${before.project.account}.`)
        return
      }
      const view = await follow({ type: "build", projectRoot, confirmedAccount: account })
      if (view === undefined) return
      const { image, identityProblem, setup } = view
      if (setup?.problem !== undefined) problem(identityProblem ?? setup.problem)
      else if (image?.state === "ready") {
        return print("The machine image is ready. Agents that start from now on use it.")
      } else problem(image?.failure ?? identityProblem ?? { message: "Flywheel does not follow this build any more.", advice: "The status verb shows the machine image." })
      if ((setup?.hasLog ?? image?.failure?.hasLog) !== true) return
      const { log } = await ask({ type: "log", projectRoot }, "log")
      if (log !== null) print(`\nThe end of the build log:\n${log}`)
      return
    }
    case "remove": {
      const { plan } = await ask({ type: "removal-plan", projectRoot, ...place }, "removal-plan")
      if (plan.kind === "problem") return problem(plan.problem)
      if (account === undefined) {
        screen(await removalView(status), { page: "removal", removal: plan, ...(everyone === true ? { everyone } : {}) })
        print(`\nNothing was changed. To remove it, run the command again with --account ${plan.account}.`)
        return
      }
      const view = await follow({ type: "remove", projectRoot, ...place, confirmedAccount: account, ...(everyone === true ? { everyone } : {}) })
      if (view?.ended?.problem !== undefined) return problem(view.ended.problem)
      if (view === undefined) return
      const remaining = view.ended?.remaining ?? []
      print(remaining.length === 0 ? `Flywheel removed the selected Cloud agents resources from AWS account ${account}.` : `Flywheel removed what it could. This is still in AWS account ${account}:`)
      for (const { object, reason } of remaining) print(`  ${object}: ${reason}`)
      if (remaining.length > 0) fail()
    }
  }
}

/** The view under which the removal page shows, also for a project that is not set up any more. */
async function removalView(status: () => Promise<CloudAgentsView>): Promise<CloudAgentsView> {
  const view = await status()
  return { ...view, project: view.project ?? { profile: "", region: "", account: "", agents: "this-computer", environmentFiles: [] } }
}

/** The step of the work that runs, in a few words, or nothing when none runs. */
function stepOf({ work, image, setup }: CloudAgentsView): string | undefined {
  if (setup?.state === "preparing") return "Checking the project's tools and access..."
  if (setup?.state === "repairing") return "Correcting the setup script..."
  if (work !== null) return { "sign-in": "Waiting for the sign-in...", setup: "Setting up the AWS account...", removal: "Removing... This takes a few minutes." }[work.kind]
  switch (image?.state) {
    case "packing": return "Packing the project's files..."
    case "uploading": return "Uploading..."
    case "building": return "Building at AWS... This takes some minutes."
    default: return undefined
  }
}

/** The build preview asks for confirmation, so it includes the same cost and edit notices as the panel. */
function printItems(print: (line: string) => void, items: readonly CloudAgentsItem[], previewBuild = false): void {
  for (const item of items) {
    switch (item.kind) {
      case "heading": print(`\n${item.text}`); break
      case "text": if (previewBuild || item.ofAction !== true) print(item.text); break
      case "block": print(item.text); break
      case "choice": print(`${item.label}: ${item.value ?? ""}`); break
      case "fact": print([item.label, item.value].filter((part) => part !== "").join(": ")); if (item.detail !== undefined) print(`  ${item.detail}`); break
      case "switch": print(`${item.label}: ${item.on ? "yes" : "no"}\n  ${item.detail}`); break
      case "action": break
    }
  }
}
