import { accessDestination, type AccessProposal } from "./access.js"
import type { ProtocolMutationOf, ProtocolMutationRequest } from "../../protocol-module.js"
import { formatStorageBytes } from "../../store-reclaim.js"
import { CLOUD_AGENTS_SETUP_BUILDS, memoryGB, type cloudAgentsProtocol, type CloudAgentsAccountPlan, type CloudAgentsMachine, type CloudAgentsProblem, type CloudAgentsProfiles, type CloudAgentsProjectFiles, type CloudAgentsRemovalPlan, type CloudAgentsView } from "../cloud-agents.js"

/** What the Cloud agents surface shows and does, for every client (PI-INTERACTION-081). Pure: a client holds the state,
 *  draws the items of `cloudAgentsScreen` in its own look, runs `cloudAgentsRead`, and carries out each `act`. */

type CloudAgentsMutation = ProtocolMutationRequest<ProtocolMutationOf<readonly [typeof cloudAgentsProtocol]>>
type Plan = Extract<CloudAgentsAccountPlan, { readonly kind: "plan" }>
type Page = "access" | "overview" | "account" | "files" | "removal" | "automatic"
export type CloudAgentsChoice = "profile" | "region" | "scope"

/** What one opening of the surface holds. An absent answer is one that is not read yet. */
export interface CloudAgentsSurfaceState {
  readonly page: Page
  readonly scope?: "Global" | "Project"
  readonly profiles?: CloudAgentsProfiles
  readonly profile?: string
  /** The person's choice. Without one the plan takes the region of the profile. */
  readonly region?: string
  readonly plan?: CloudAgentsAccountPlan
  readonly files?: CloudAgentsProjectFiles
  /** The untracked environment files that the person chose for the account on the page of its confirmation. Absent until
   *  the first choice. Nothing knows them before the confirmation. */
  readonly allowed?: readonly string[]
  readonly removal?: CloudAgentsRemovalPlan
  /** The removal also takes what other installations made. */
  readonly everyone?: boolean
  readonly showsLog?: boolean
  readonly log?: string
  /** The person asked for the shown reading again. It stays in view until the new one arrives. */
  readonly again?: boolean
  /** The id of the item whose act waits for the runtime. No other act goes to the runtime meanwhile. */
  readonly pending?: string
  /** Why the runtime refused the last act. */
  readonly refusal?: string
}

/** The first state of an opening. The argument `setup` of the command goes past the introduction to the confirmation. A
 *  project that is set up shows its confirmation, its running setup, or why that failed on the overview. */
export const cloudAgentsStart = (argument: string | undefined, view: CloudAgentsView | undefined): CloudAgentsSurfaceState =>
  ({ page: argument?.trim() === "setup" && view?.project === null && !view.setup ? "account" : "overview" })

/** What choosing an item does. `send` goes to the runtime, `copy` is the client's own, and every other act only changes the state, through `actOnCloudAgents`. */
export type CloudAgentsAct =
  | { readonly type: "page"; readonly page: Page }
  /** Reads what the page shows again. */
  | { readonly type: "again" }
  | { readonly type: "log" }
  | { readonly type: "everyone" }
  | { readonly type: "send"; readonly mutation: CloudAgentsMutation }
  /** `subject` names the text in the notice that says it was copied. */
  | { readonly type: "copy"; readonly text: string; readonly subject: "command" | "policy" }
  /** Chooses the environment files that go to the account once the person confirms it. */
  | { readonly type: "allow"; readonly files: readonly string[] }

type Tone = "muted" | "success" | "warning" | "error"

/** One part of the surface. Its id is stable while the thing that it shows exists, so a client patches it in place. */
export type CloudAgentsItem =
  | { readonly kind: "heading"; readonly id: string; readonly text: string }
  /** `ofAction` marks what an action beside it does, which a surface without actions leaves out. */
  | { readonly kind: "text"; readonly id: string; readonly text: string; readonly tone?: Tone; readonly ofAction?: true }
  | { readonly kind: "fact"; readonly id: string; readonly label: string; readonly value: string; readonly detail?: string; readonly tone?: Tone }
  /** Exact text that a person reads or copies, such as a policy or a log. */
  | { readonly kind: "block"; readonly id: string; readonly text: string }
  | { readonly kind: "choice"; readonly id: CloudAgentsChoice; readonly label: string; readonly value: string | undefined; readonly options: readonly string[]; readonly placeholder: string }
  | { readonly kind: "switch"; readonly id: string; readonly label: string; readonly detail: string; readonly on: boolean; readonly working: boolean; readonly act: CloudAgentsAct }
  | { readonly kind: "action"; readonly id: string; readonly label: string; readonly look: "primary" | "plain" | "danger"; readonly working: boolean; readonly act: CloudAgentsAct }

/** What the shown page still has to read, or undefined. `cloud_agents.build_log` is a query and the others are
 *  mutations. The answer goes to `foldCloudAgentsRead` with the same read. */
export type CloudAgentsRead =
  | Extract<CloudAgentsMutation, { readonly type: "cloud_agents.profiles" | "cloud_agents.account_plan" | "cloud_agents.project_files" | "cloud_agents.removal_plan" }>
  | { readonly type: "cloud_agents.build_log" }

export function cloudAgentsRead(view: CloudAgentsView, state: CloudAgentsSurfaceState): CloudAgentsRead | undefined {
  // The work changes what a read would answer.
  if (view.work !== null) return undefined
  const page = shownPage(view, state)
  const due = (reading: { readonly kind: string } | undefined): boolean => reading === undefined || state.again === true
  if (page === "account") {
    if (state.profiles === undefined || (state.profiles.kind === "problem" && state.again === true)) return { type: "cloud_agents.profiles" }
    if (state.profile === undefined) return undefined
    if (due(state.plan)) return { type: "cloud_agents.account_plan", profile: state.profile, ...(state.region === undefined ? {} : { region: state.region }) }
    return state.plan?.kind === "plan" && lacksImage(view, state.plan) && state.files === undefined ? { type: "cloud_agents.project_files" } : undefined
  }
  if (page === "removal") return due(state.removal) ? { type: "cloud_agents.removal_plan" } : undefined
  if (page === "intro") return undefined
  if (due(state.files) && showsFiles(view, page)) return { type: "cloud_agents.project_files" }
  return state.showsLog === true && state.log === undefined ? { type: "cloud_agents.build_log" } : undefined
}

/** The answer of one read, or why it did not come. */
export type CloudAgentsReading = CloudAgentsProfiles | CloudAgentsAccountPlan | CloudAgentsProjectFiles | CloudAgentsRemovalPlan | { readonly kind: "log"; readonly log: string | null }

export function foldCloudAgentsReading(view: CloudAgentsView, before: CloudAgentsSurfaceState, read: CloudAgentsRead, answer: CloudAgentsReading): CloudAgentsSurfaceState {
  const state = without(before, "again")
  if (read.type === "cloud_agents.build_log") return { ...state, log: answer.kind === "log" ? answer.log ?? "AWS kept no log of this build." : answer.kind === "problem" ? answer.problem.message : "" }
  switch (answer.kind) {
    case "profiles": return { ...state, profiles: answer, profile: state.profile ?? view.project?.profile ?? answer.chosen, ...(view.project === null || state.profile !== undefined ? {} : { region: view.project.region }) }
    case "plan": return { ...state, plan: answer }
    case "files": return { ...state, files: answer }
    case "removal": return { ...state, removal: answer }
    case "log": return state
    case "problem":
      switch (read.type) {
        case "cloud_agents.profiles": return { ...state, profiles: answer }
        case "cloud_agents.account_plan": return { ...state, plan: answer }
        case "cloud_agents.project_files": return { ...state, files: answer }
        case "cloud_agents.removal_plan": return { ...state, removal: answer }
      }
  }
}

/** The state after an act that is the surface's own. The other acts leave it as it is. */
export function actOnCloudAgents(state: CloudAgentsSurfaceState, act: CloudAgentsAct): CloudAgentsSurfaceState {
  switch (act.type) {
    case "page": return { ...without(withoutReadings(state), "allowed"), page: act.page }
    // A page can hold two readings, and the one that failed is read again.
    case "again": return state.page === "account" && state.plan?.kind === "plan" ? without(state, "files") : { ...state, again: true }
    case "allow": return { ...state, allowed: act.files }
    case "log": return { ...without(state, "log"), showsLog: state.showsLog !== true }
    case "everyone": return { ...state, everyone: state.everyone !== true }
    default: return state
  }
}

export function chooseInCloudAgents(state: CloudAgentsSurfaceState, choice: CloudAgentsChoice, value: string): CloudAgentsSurfaceState {
  if (choice === "scope") return { ...state, scope: value === "Global" ? "Global" : "Project" }
  return choice === "profile" ? { ...without(state, "plan", "region", "refusal", "allowed"), profile: value } : { ...without(state, "plan", "refusal", "allowed"), region: value }
}

/** The state after the runtime answered the act of an item: `refusal` when it did not do it. */
export function cloudAgentsAnswered(state: CloudAgentsSurfaceState, refusal: string | undefined): CloudAgentsSurfaceState {
  if (state.page === "automatic" && state.pending === "enable-global" && refusal === undefined) return { page: "overview" }
  return { ...without(state, "pending", "refusal"), ...(refusal === undefined ? {} : { refusal }) }
}

/** The state after work, a build, or a setup changed what the page read. A setup of the account or a removal that succeeded
 *  shows the overview. So does the start of an unattended setup on a page that asks for it, whoever started it, and the
 *  reader then sees there how it ends. */
export function cloudAgentsWorkChanged({ ended }: CloudAgentsView, state: CloudAgentsSurfaceState, change: { readonly workEnded: boolean; readonly setupStarted: boolean }): CloudAgentsSurfaceState {
  const done = change.workEnded && ended !== null && ended.kind !== "sign-in" && ended.problem === undefined
  const asked = change.setupStarted && (state.page === "account" || state.page === "files")
  return { ...withoutReadings(state), page: done || asked ? "overview" : state.page }
}

type Reading = Exclude<keyof CloudAgentsSurfaceState, "page">
function without(state: CloudAgentsSurfaceState, ...keys: readonly Reading[]): CloudAgentsSurfaceState {
  const dropped = new Set<string>(keys)
  return { ...Object.fromEntries(Object.entries(state).filter(([key]) => !dropped.has(key))), page: state.page }
}

/** Keeps the choices of the person, and the list of profiles unless it could not be read. */
const withoutReadings = (state: CloudAgentsSurfaceState): CloudAgentsSurfaceState => {
  const kept = without(state, "plan", "files", "removal", "log", "refusal", "again")
  return kept.profiles?.kind === "problem" ? without(kept, "profiles") : kept
}

function shownPage(view: CloudAgentsView, state: CloudAgentsSurfaceState): Page | "intro" {
  if (state.page === "automatic" && view.automatic !== undefined) return view.project === null ? "intro" : "overview"
  // Until the client follows a setup that another one started, it asks for no second confirmation.
  if (view.project !== null) return state.page === "account" && setupRuns(view) ? "overview" : state.page
  return state.page === "account" || view.work?.kind === "setup" || view.work?.kind === "sign-in" ? "account" : "intro"
}

/** Whether the page shows what goes to AWS: on its own page, and on the overview while no image serves and none is made. */
const showsFiles = (view: CloudAgentsView, page: Page): boolean =>
  page === "files" || (page === "overview" && view.image?.builtAt === undefined && (view.image?.state === "none" || view.image?.state === "failed") && !setupRuns(view))

export const setupRuns = ({ setup }: CloudAgentsView): boolean => setup !== undefined && setup.state !== "failed"

/** Whether the setup of an account also has to make the project's image, which then belongs to the same confirmation. */
const lacksImage = ({ project, image }: CloudAgentsView, { account, region }: Plan): boolean =>
  project?.account !== account || project.region !== region || image?.builtAt === undefined || image.state === "failed"

export interface CloudAgentsScreen {
  readonly page: Page | "intro"
  readonly items: readonly CloudAgentsItem[]
  /** The page that Back goes to. Absent on the first one, and while a page shows only work that runs, which a person
   *  leaves by closing the surface. */
  readonly back?: CloudAgentsAct
}

export interface CloudAgentsReader {
  readonly now: number
  /** The client's running clock and local date, shared with its other surfaces. */
  formatClock(ms: number): string
  formatDateTime(ms: number, now: number): string
  /** Whether the runtime can open the browser of the person at this client. */
  readonly opensBrowser: boolean
}

/** Whether something on the surface counts time now, for which a client passes a new `now` each second. */
export const cloudAgentsCountsTime = (view: CloudAgentsView): boolean =>
  view.work !== null || setupRuns(view) || isBuilding(view) || view.machines?.rows.some(({ runsSince }) => runsSince !== undefined) === true

/** Everything that the surface shows now. */
export function cloudAgentsScreen(view: CloudAgentsView, state: CloudAgentsSurfaceState, reader: CloudAgentsReader): CloudAgentsScreen {
  const page = shownPage(view, state)
  const items = [
    ...PAGES[page](view, state, reader),
    ...(state.refusal === undefined ? [] : [text("refusal", state.refusal, "error")]),
  ].map((item) => (item.kind === "switch" || item.kind === "action") && (item.id === state.pending || (state.again === true && item.kind === "action" && item.act.type === "again")) ? { ...item, working: true } : item)
  const first = page === "intro" || page === "overview"
  const onlyWork = view.work !== null && page !== "files" && page !== "access"
  return { page, items, ...(first || onlyWork ? {} : { back: { type: "page", page: "overview" } }) }
}

export type CloudAgentsAction = Extract<CloudAgentsItem, { readonly kind: "action" }>
/** One line group of the surface. Actions that follow each other share a row. The key is one of the item, not of its
 *  content, so a client updates a row in place. Actions come and go, so the key of their row names the row before it. */
export type CloudAgentsRow = { readonly key: string } & (
  | { readonly item: Exclude<CloudAgentsItem, CloudAgentsAction>; readonly actions?: never }
  | { readonly actions: readonly CloudAgentsAction[]; readonly item?: never }
)
export function cloudAgentsRows(items: readonly CloudAgentsItem[]): readonly CloudAgentsRow[] {
  const rows: CloudAgentsRow[] = []
  for (const item of items) {
    const last = rows.at(-1)
    if (item.kind !== "action") rows.push({ key: `${item.kind}-${item.id}`, item })
    else if (last?.actions === undefined) rows.push({ key: `actions-after-${last?.key ?? "nothing"}`, actions: [item] })
    else rows[rows.length - 1] = { key: last.key, actions: [...last.actions, item] }
  }
  return rows
}

const text = (id: string, content: string, tone?: Tone): CloudAgentsItem => ({ kind: "text", id, text: content, ...(tone === undefined ? {} : { tone }) })
const heading = (id: string, content: string): CloudAgentsItem => ({ kind: "heading", id, text: content })
const action = (id: string, label: string, act: CloudAgentsAct, look: "primary" | "plain" | "danger" = "plain"): CloudAgentsItem => ({ kind: "action", id, label, look, working: false, act })
const plural = (count: number, one: string, many = `${one}s`): string => `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`

/** An estimate, marked as one. */
function estimatedCost(usd: number): string {
  return usd > 0 && usd < 0.01 ? "under $0.01" : `~$${usd.toFixed(2)}`
}

const cloudMachineRanMs = ({ ranMs, runsSince }: Pick<CloudAgentsMachine, "ranMs" | "runsSince">, now: number): number =>
  ranMs + (runsSince === undefined ? 0 : Math.max(0, now - runsSince))

/** What a machine cost until now, at the baseline price. */
const cloudMachineCost = (machine: Pick<CloudAgentsMachine, "ranMs" | "runsSince">, usdPerMachineHour: number, now: number): number =>
  cloudMachineRanMs(machine, now) / 3_600_000 * usdPerMachineHour

/** What a problem says, and each way on that the person has. */
export function cloudAgentsProblemItems(id: string, problem: CloudAgentsProblem, { opensBrowser }: Pick<CloudAgentsReader, "opensBrowser">, retry?: string): readonly CloudAgentsItem[] {
  const { message, advice, command, signIn, policy } = problem
  const signsIn = signIn !== undefined && opensBrowser
  return [
    text(id, message, "error"),
    ...(advice === undefined ? [] : [text(`${id}-advice`, advice)]),
    ...(command === undefined ? [] : [{ kind: "block" as const, id: `${id}-command`, text: command }]),
    ...(policy === undefined ? [] : [{ kind: "block" as const, id: `${id}-policy`, text: policy }]),
    ...(signsIn ? [action(`${id}-sign-in`, "Sign in", { type: "send", mutation: { type: "cloud_agents.sign_in", profile: signIn } }, "primary")] : []),
    ...(command === undefined ? [] : [action(`${id}-copy-command`, "Copy the command", { type: "copy", text: command, subject: "command" }, signsIn ? "plain" : "primary")]),
    ...(policy === undefined ? [] : [action(`${id}-copy-policy`, "Copy the policy", { type: "copy", text: policy, subject: "policy" }, "primary")]),
    ...(retry === undefined ? [] : [action(`${id}-again`, retry, { type: "again" })]),
  ]
}

const WORK_TEXT = {
  "sign-in": "Waiting for the AWS sign-in in your browser",
  setup: "Setting up the AWS account",
  removal: "Removing Flywheel's machines, images, and AWS objects",
} as const

/** The work that runs, which goes on without the surface. */
const workItems = (view: CloudAgentsView, { now, formatClock }: CloudAgentsReader): readonly CloudAgentsItem[] => view.work === null ? [] : [
  { kind: "fact", id: "work", label: WORK_TEXT[view.work.kind], value: formatClock(now - view.work.startedAt), detail: "You can close this. The work goes on." },
  ...globalItems(view),
]

/** Why the last work failed, or what the last removal did. A person who closed the surface meanwhile reads it here. */
function endedItems({ ended }: CloudAgentsView, reader: CloudAgentsReader): readonly CloudAgentsItem[] {
  if (ended?.problem !== undefined) return cloudAgentsProblemItems("ended", ended.problem, reader)
  if (ended?.kind !== "removal") return []
  const remaining = ended.remaining ?? []
  return remaining.length === 0 ? [text("removed", "Flywheel removed the selected Cloud agents resources. Remote machines and their disks stay.", "success")] : [
    text("removed", "Flywheel removed what it could. This is still in your AWS account:", "warning"),
    ...remaining.map(({ object, reason }): CloudAgentsItem => ({ kind: "fact", id: `remaining-${object}`, label: object, value: "", detail: reason })),
  ]
}

const machinePrice = ({ usdPerMachineHour }: CloudAgentsView): string =>
  `Each machine costs ${usdPerMachineHour === null ? "a few cents" : `about $${usdPerMachineHour.toFixed(2)}`} an hour at AWS list prices, only while it runs.`

function introItems(view: CloudAgentsView, _state: CloudAgentsSurfaceState, reader: CloudAgentsReader): readonly CloudAgentsItem[] {
  if (setupRuns(view)) return [text("checking", "Checking this project for automatic setup. Agents run on this computer until the image is ready."), ...globalItems(view)]
  if (view.setup?.problem) return [
    ...cloudAgentsProblemItems("failure", view.setup.problem, reader),
    action("retry", "Try again", { type: "page", page: "account" }, "primary"),
    ...globalItems(view),
  ]
  return [
    ...endedItems(view, reader),
    text("what", "Agents work on small machines in your own AWS account, so many can run at once without slowing this computer."),
    text("price", machinePrice(view), "muted"),
    action("start", "Set up", { type: "page", page: "account" }, "primary"),
    ...globalItems(view),
  ]
}

const OBJECT_STATE = { new: "new", repaired: "will be repaired", kept: "already there" } as const

function accountItems(view: CloudAgentsView, state: CloudAgentsSurfaceState, reader: CloudAgentsReader): readonly CloudAgentsItem[] {
  if (view.work !== null) return workItems(view, reader)
  const { profiles, plan, profile } = state
  if (profiles === undefined) return [text("reading", "Reading the profiles of the AWS CLI...", "muted")]
  if (profiles.kind === "problem") return cloudAgentsProblemItems("problem", profiles.problem, reader, "Check again")
  const region = state.region ?? plan?.region
  const ended = view.ended?.kind !== "removal" ? view.ended?.problem : undefined
  return [
    { kind: "choice", id: "profile", label: "AWS profile", value: profile, options: profiles.profiles, placeholder: "Choose a profile" },
    { kind: "choice", id: "region", label: "Region", value: region, options: profiles.regions, placeholder: plan === undefined ? "Reading..." : "Choose a region" },
    ...(ended === undefined ? [] : cloudAgentsProblemItems("ended", ended, reader)),
    ...(plan === undefined ? [text("reading", "Reading the AWS account...", "muted")]
      : plan.kind === "problem" ? cloudAgentsProblemItems("problem", plan.problem, reader, "Check again")
        : [...cloudAgentsPlanItems(view, plan), ...confirmationItems(view, state, plan, profile ?? "", reader)]),
  ]
}

/** What a setup makes in the AWS account, and its price. */
export function cloudAgentsPlanItems(view: CloudAgentsView, plan: Plan): readonly CloudAgentsItem[] {
  const { account, region, objects, usdPerMachineHour } = plan
  const before = view.project !== null && (view.project.account !== account || view.project.region !== region) ? view.project : undefined
  return [
    { kind: "fact", id: "account", label: "AWS account", value: account },
    { kind: "fact", id: "price", label: "Price", value: `$${usdPerMachineHour.toFixed(2)} for one machine hour`, detail: "AWS list price of 2 GB and 1 vCPU. A machine that needs more for a time costs more." },
    heading("objects", "What Flywheel makes in the account"),
    ...objects.map(({ purpose, name, state }): CloudAgentsItem => ({ kind: "fact", id: `object-${name}`, label: purpose, value: OBJECT_STATE[state], detail: name })),
    text("stay-on", "This computer must stay on and connected while agents work. Without it their machines pause after 5 minutes and end an hour later."),
    ...(before === undefined ? [] : [text("before", `What Flywheel made in account ${before.account}, ${before.region}, stays there. To delete it, go back and remove it first.`, "warning")]),
  ]
}

export const cloudAgentsAccessDisclosure = text("account-access", "After setup, each new machine automatically receives the credentials that setup identifies for project tools, including new needs found later. All processes on the machine can use them. Delivery is separate from the image.")

/** The same permission applies whether the person chooses Global at setup or later. */
function globalConsent({ account, region }: { readonly account: string; readonly region: string }): readonly CloudAgentsItem[] {
  return [
    text("global-upload", `Flywheel automatically sets up new and existing projects you open on this computer. It uploads their files and Git history to AWS account ${account} in ${region}. Project choices take priority.`),
    text("global-script", "A model reads project files and can write or repair .agents/setup. Changes stay uncommitted. Each project keeps its own permissions for untracked .env files. None go by default."),
    text("global-access", "Automatic credential delivery applies to each of these projects."),
    text("global-cost", "AWS charges for builds and machines. The model uses your plan or API key. Agents start locally until the image is ready."),
  ]
}

function automaticItems(view: CloudAgentsView, _state: CloudAgentsSurfaceState, reader: CloudAgentsReader): readonly CloudAgentsItem[] {
  const { project } = view
  if (project === null) return []
  if (view.work !== null) return workItems(view, reader)
  return [
    heading("global", "Global setup"),
    ...globalConsent(project),
    cloudAgentsAccessDisclosure,
    action("cancel-global", "Cancel", { type: "page", page: "overview" }),
    action("enable-global", "Enable global setup", { type: "send", mutation: { type: "cloud_agents.automatic", enabled: true, confirmedAccount: project.account, region: project.region } }, "primary"),
  ]
}

function globalItems({ automatic, project, work }: CloudAgentsView): readonly CloudAgentsItem[] {
  if (automatic === undefined) return project === null || work !== null ? [] : [
    action("offer-global", "Set up projects automatically", { type: "page", page: "automatic" }),
  ]
  const { account, region } = automatic
  return [
    { kind: "fact", id: "global", label: "Global setup", value: `${account}, ${region}`, detail: "Flywheel sets up projects as you open them. Project choices take priority." },
    action("disable-global", "Disable global setup", { type: "send", mutation: { type: "cloud_agents.automatic", enabled: false, confirmedAccount: account, region } }),
  ]
}

/** The one confirmation of a setup, below what it makes in the account: what goes there, what a model can do, and what
 *  that costs (PI-CLOUD-024). For a project whose image serves it covers the account alone, so it starts no build. */
function confirmationItems(view: CloudAgentsView, state: CloudAgentsSurfaceState, plan: Plan, profile: string, reader: CloudAgentsReader): readonly CloudAgentsItem[] {
  const { account, region } = plan
  const first = view.project === null && view.automatic === undefined
  const scope = state.scope ?? "Global"
  const global = first && scope === "Global"
  const confirm = (mutation: CloudAgentsMutation): CloudAgentsItem =>
    action("set-up", `Set up account ${account}${global ? " globally" : ""}`, { type: "send", mutation }, "primary")
  if (!lacksImage(view, plan)) return [confirm({ type: "cloud_agents.set_up", profile, region, confirmedAccount: account })]
  const { files } = state
  if (files === undefined) return [text("reading-files", "Reading the project's files...", "muted")]
  if (files.kind === "problem") return cloudAgentsProblemItems("files-problem", files.problem, reader, "Check again")
  const before = view.project?.account === account ? view.project.environmentFiles : []
  const allowed = (state.allowed ?? before).filter((path) => files.environmentFiles.includes(path))
  return [
    ...projectFilesItems(files, new Set(allowed), (path, on) => ({ type: "allow", files: on ? [...allowed, path] : allowed.filter((file) => file !== path) })),
    ...setupTextItems(files.setupScript, files.model),
    ...(first ? [
      { kind: "choice" as const, id: "scope" as const, label: "Scope", options: ["Global", "Project"], value: scope, placeholder: "" },
      ...(global ? globalConsent(plan) : [text("project-only", "Only this project uses this setup. Agents start locally until the image is ready.")]),
    ] : []),
    confirm({ type: "cloud_agents.start_setup", profile, region, confirmedAccount: account, environmentFiles: allowed, ...(global ? { automatic: true as const } : {}) }),
  ]
}

function buildDisclosure(mode: "create" | "update" | "rebuild", model = "your default model"): CloudAgentsItem {
  const check = `${mode === "rebuild" ? "When you rebuild" : "Before the first build"}, ${model} checks the project's tools and access.`
  const script = mode === "create" ? "It writes .agents/setup, the script that installs what the project needs." : "It can edit .agents/setup before that build."
  return { kind: "text", id: "setup-does", ofAction: true, text: `${check} ${script} It uses your plan or API key. AWS charges for each build, and at most ${CLOUD_AGENTS_SETUP_BUILDS} run. Changes stay uncommitted.` }
}

/** What the person allows a setup to do, in the words of every page that starts one. */
function setupTextItems(hasScript: boolean, model = "your default model"): readonly CloudAgentsItem[] {
  return [
    buildDisclosure(hasScript ? "update" : "create", model),
    cloudAgentsAccessDisclosure,
    { kind: "text", id: "setup-limits", ofAction: true, tone: "muted", text: `The model identifies credentials by name. It reads no environment file or common login file. Flywheel builds the image in a few minutes. If a build fails, ${model} gets the log and corrects the script. Flywheel masks private file values in that log.` },
  ]
}

function filesItems(view: CloudAgentsView, state: CloudAgentsSurfaceState, reader: CloudAgentsReader): readonly CloudAgentsItem[] {
  const { files } = state
  if (files === undefined) return [text("reading", "Reading the project's files...", "muted")]
  if (files.kind === "problem") return cloudAgentsProblemItems("files-problem", files.problem, reader, "Check again")
  return [
    ...projectFilesItems(files, new Set(view.project?.environmentFiles), (path, on) => ({ type: "send", mutation: { type: "cloud_agents.allow_file", path, allowed: on } })),
    // On the overview, the retry of a setup that failed stands beside its reason.
    ...(isBuilding(view) || setupRuns(view) || (hasFailed(view) && state.page === "overview") ? [] : buildItems(view, files)),
  ]
}

/** What goes to AWS. `allow` is the act that lets one environment file go there or keeps it here. */
function projectFilesItems(files: Extract<CloudAgentsProjectFiles, { readonly kind: "files" }>, allowed: ReadonlySet<string>, allow: (path: string, on: boolean) => CloudAgentsAct): readonly CloudAgentsItem[] {
  return [
    heading("files-heading", "What goes to your AWS account"),
    { kind: "fact", id: "files", label: "Project files", value: `${plural(files.files, "file")}, ${formatStorageBytes(files.bytes)}`, detail: "Tracked and new files with the Git history. Ignored files stay on this computer." },
    ...files.environmentFiles.map((path): CloudAgentsItem => {
      const on = allowed.has(path)
      return {
        kind: "switch", id: `file-${path}`, label: path, on, working: false,
        detail: on ? "Goes to your AWS account with the image" : "Stays on this computer",
        act: allow(path, !on),
      }
    }),
    { kind: "fact", id: "script", label: "Setup script", value: files.setupScript ? ".agents/setup" : "missing", detail: "Installs what the project needs on each machine." },
  ]
}

const hasFailed = ({ image, setup }: CloudAgentsView): boolean => setup?.state === "failed" || image?.state === "failed"
const isBuilding = ({ image }: CloudAgentsView): boolean => image?.state === "packing" || image?.state === "uploading" || image?.state === "building"

const rebuild = (confirmedAccount: string, look: "primary" | "plain") =>
  action("build", "Rebuild the image", { type: "send", mutation: { type: "cloud_agents.build", confirmedAccount } }, look)

/** A setup is offered only with everything that its confirmation covers, and it carries what the page shows. */
function buildItems(view: CloudAgentsView, files: CloudAgentsProjectFiles | undefined): readonly CloudAgentsItem[] {
  const { project, image } = view
  if (project === null) return []
  const { account: confirmedAccount, region } = project
  if (files?.kind !== "files") return []
  if (image?.builtAt !== undefined && !hasFailed(view)) return [buildDisclosure("rebuild", files.model), rebuild(confirmedAccount, "primary")]
  const environmentFiles = project.environmentFiles.filter((path) => files.environmentFiles.includes(path))
  return [
    { kind: "text", id: "setup-place", ofAction: true, text: `The image goes to AWS account ${confirmedAccount} in ${region}. ${machinePrice(view)}` },
    ...setupTextItems(files.setupScript, files.model),
    action("start-setup", hasFailed(view) ? "Try again" : "Build the image", { type: "send", mutation: { type: "cloud_agents.start_setup", confirmedAccount, region, environmentFiles } }, "primary"),
  ]
}

/** What the image or its setup does now, or undefined when it is at rest. */
function progress(view: CloudAgentsView): { readonly doing: string; readonly since: number | undefined } | undefined {
  const { image, setup } = view
  const phase = image?.state === "packing" ? "packing the files" : image?.state === "uploading" ? "uploading" : image?.state === "building" ? "building" : undefined
  if (setup === undefined || setup.state === "failed") return phase === undefined ? undefined : { doing: phase, since: image?.startedAt }
  const doing = { preparing: "checking the project's tools and access", repairing: "correcting the setup script", building: phase ?? "starting a build" }[setup.state]
  return { doing, since: setup.startedAt }
}

function imageItems(view: CloudAgentsView, state: CloudAgentsSurfaceState, reader: CloudAgentsReader): readonly CloudAgentsItem[] {
  const { image, setup } = view
  if (image === null) return []
  const { now, formatClock, formatDateTime } = reader
  const { builtAt } = image
  const running = progress(view)
  const failed = running === undefined && hasFailed(view)
  const serves = builtAt === undefined ? undefined : `built ${formatDateTime(builtAt, now)}`
  // The failure of a build that a setup corrects now is no news. One that Flywheel does not follow any more is.
  const failure = setupRuns(view) ? undefined : setup?.problem === undefined ? image.failure : { ...setup.problem, hasLog: setup.hasLog === true }
  const count = setup !== undefined && setupRuns(view) && setup.builds > 0 ? `Build ${setup.builds} of at most ${CLOUD_AGENTS_SETUP_BUILDS}. ` : ""
  return [
    {
      kind: "fact", id: "image", label: "Machine image",
      value: running !== undefined ? `${running.doing}, ${formatClock(now - (running.since ?? now))}` : failed ? setup === undefined ? "build failed" : "setup failed" : serves ?? "not built yet",
      ...(failed ? { tone: "error" as const } : {}),
      detail: running === undefined && !failed && serves !== undefined ? "Flywheel rebuilds it by itself when the project changed enough."
        : serves !== undefined ? `${count}Agents start on the image ${serves}.`
          : running === undefined ? "Until there is one, agents run on this computer."
            : `${count}This takes some minutes. You can close this. Until it is ready, agents run on this computer.`,
    },
    ...(failure === undefined ? [] : [
      ...cloudAgentsProblemItems("failure", failure, reader),
      ...(failure.hasLog ? [action("log", state.showsLog === true ? "Hide the log" : "Show the log", { type: "log" })] : []),
      ...(failure.hasLog && state.showsLog === true ? [{ kind: "block" as const, id: "log-text", text: state.log ?? "Reading the log..." }] : []),
    ]),
  ]
}

const MACHINE_STATE = { starting: "starting", running: "running", suspended: "paused", ending: "ending" } as const

function machineDetail({ state, detail, memory }: CloudAgentsMachine): string {
  const activity = detail === undefined ? MACHINE_STATE[state] : `${MACHINE_STATE[state]}: ${detail}`
  if (!memory) return activity
  return `${activity} · up to ${memoryGB(memory.peakBytes)} of ${memoryGB(memory.totalBytes)} GB memory${memory.kills ? ", ran out of memory" : ""}`
}

function machineItems({ machines, usdPerMachineHour }: CloudAgentsView, { now, formatClock }: CloudAgentsReader): readonly CloudAgentsItem[] {
  if (machines === null) return [heading("machines", "Machines"), text("no-machines", "Reading the machines...", "muted")]
  const { rows, today } = machines
  return [
    heading("machines", rows.length === 0 ? "Machines" : plural(rows.length, "machine")),
    {
      kind: "fact", id: "today", label: "Today",
      ...(today === null ? { value: "not known yet", detail: "AWS has not given its price." }
        : { value: estimatedCost(today.usd + today.usdPerHour * Math.max(0, now - today.at) / 3_600_000), detail: "Estimate for all projects on this computer, at the baseline price" }),
    },
    ...(rows.length === 0 ? [text("no-machines", "No machine runs now.", "muted")] : rows.map((machine): CloudAgentsItem => ({
      kind: "fact", id: `machine-${machine.id}`, label: machine.agent,
      value: [formatClock(cloudMachineRanMs(machine, now)), ...(usdPerMachineHour === null ? [] : [estimatedCost(cloudMachineCost(machine, usdPerMachineHour, now))])].join(" · "),
      detail: machineDetail(machine),
    }))),
  ]
}

function overviewItems(view: CloudAgentsView, state: CloudAgentsSurfaceState, reader: CloudAgentsReader): readonly CloudAgentsItem[] {
  const { project, image, identityProblem, setup } = view
  if (project === null) return []
  if (view.work !== null) return workItems(view, reader)
  const on = project.agents === "cloud-machines"
  const follows = project.inherited === true
  const same = view.automatic?.account === project.account && view.automatic.region === project.region
  const source = follows ? "Follows the global default. " : view.automatic === undefined ? "" : "Project override. "
  const hasMachines = !showsFiles(view, "overview")
  const canRebuild = image?.state === "ready" && setup === undefined
  return [
    ...(identityProblem === null ? [] : [text("identity", identityProblem.message, "error"), ...(setupRuns(view) ? [] : [action("repair", "Repair the setup", { type: "page", page: "account" }, "primary")])]),
    // Only the setup and the removal need a sign-in, and their own pages say how it ended.
    ...(view.ended?.kind === "sign-in" ? [] : endedItems(view, reader)),
    {
      kind: "switch", id: "placement", label: "Run this project's agents on machines", on, working: false,
      detail: source + (on ? `Subagents and workflow agents that start ${image?.builtAt === undefined ? "after the machine image is ready" : "from now on"} run in your AWS account. Your session stays here.`
        : "Subagents and workflow agents that start from now on run on this computer."),
      act: { type: "send", mutation: { type: "cloud_agents.place", agents: on ? "this-computer" : "cloud-machines" } },
    },
    ...(same && !follows ? [action("follow", "Follow global default", { type: "send", mutation: { type: "cloud_agents.place", agents: "default" } })] : []),
    ...imageItems(view, state, reader),
    // Beside an image that serves, the machines have the place of the files, so the retry has a page of its own.
    ...(!hasFailed(view) || setupRuns(view) || isBuilding(view) ? [] : hasMachines ? [action("retry", "Try again", { type: "page", page: "files" }, "primary")] : buildItems(view, state.files)),
    ...(hasMachines ? [] : filesItems(view, state, reader)),
    heading("aws", "AWS"),
    ...(canRebuild ? [buildDisclosure("rebuild")] : []),
    { kind: "fact", id: "account", label: "Account", value: `${project.account}, ${project.region}`, detail: `Set up with the profile ${project.profile}` },
    ...(canRebuild ? [rebuild(project.account, "plain")] : []),
    ...(!hasMachines ? [] : [action("show-files", "What goes to AWS", { type: "page", page: "files" })]),
    ...(setupRuns(view) ? [] : [action("change", "Change the account", { type: "page", page: "account" })]),
    action("remove", "Remove from AWS", { type: "page", page: "removal" }),
    ...globalItems(view),
    // The assessment and machines arrive with the first watch. Keep them below the account controls.
    ...(view.access?.proposals.length || view.access?.gaps.length ? [action("details", "Setup details", { type: "page", page: "access" })] : []),
    ...(hasMachines ? machineItems(view, reader) : []),
  ]
}

function removalItems(view: CloudAgentsView, state: CloudAgentsSurfaceState, reader: CloudAgentsReader): readonly CloudAgentsItem[] {
  if (view.work !== null) return workItems(view, reader)
  const { removal } = state
  if (removal === undefined) return [text("reading", "Reading what Flywheel made in the AWS account...", "muted")]
  if (removal.kind === "problem") return cloudAgentsProblemItems("problem", removal.problem, reader, "Check again")
  const { account, projects, others } = removal
  const everyone = others > 0 && state.everyone === true
  const { images, machines } = everyone ? removal.everyone : removal.own
  return [
    heading("goes", `What goes from account ${account}`),
    { kind: "fact", id: "images", label: "Machine images", value: String(images) },
    { kind: "fact", id: "running", label: "Running machines", value: String(machines), ...(machines === 0 ? {} : { detail: "They end, also while their agents work." }) },
    { kind: "fact", id: "identity", label: "AWS identity", value: everyone ? "of every installation" : "of this computer" },
    ...(others === 0 || everyone ? [{ kind: "fact" as const, id: "shared", label: "Bucket and build role", value: "both" }] : []),
    ...(projects.length === 0 ? [] : [{ kind: "fact" as const, id: "projects", label: "Projects", value: String(projects.length), detail: `Agents run on this computer again in ${projects.join(", ")}` }]),
    ...(others === 0 ? [] : [
      text("others", `${plural(others, "other Flywheel installation uses", "other Flywheel installations use")} this account${everyone ? "" : ", so the bucket and the build role stay"}.`, "warning"),
      { kind: "switch" as const, id: "everyone", label: "Also remove what they made", on: everyone, working: false, detail: "Their cloud agents then stop working.", act: { type: "everyone" as const } },
    ]),
    text("kept", "Remote machines and their disks stay. The role AWSServiceRoleForRolesAnywhere stays. AWS made it, and other tools can use it.", "muted"),
    ...(view.ended?.kind === "removal" && view.ended.problem !== undefined ? cloudAgentsProblemItems("ended", view.ended.problem, reader) : []),
    action("cancel-removal", "Keep it", { type: "page", page: "overview" }),
    action("confirm-removal", `Remove from account ${account}`, { type: "send", mutation: { type: "cloud_agents.remove", confirmedAccount: account, ...(everyone ? { everyone: true as const } : {}) } }, "danger"),
  ]
}

function credentialItem({ source, purpose }: AccessProposal): CloudAgentsItem {
  const fact = { kind: "fact", id: accessDestination(source), detail: purpose } as const
  switch (source.kind) {
    case "env": return { ...fact, label: source.name, value: source.file ?? "This computer's environment" }
    case "file": return { ...fact, label: `~/${source.path}`, value: "Same path on the machine" }
    case "aws": return { ...fact, label: `AWS profile ${source.profile}`, value: "Temporary credentials" }
  }
}

function accessItems({ access, project }: CloudAgentsView): readonly CloudAgentsItem[] {
  const items: CloudAgentsItem[] = []
  if (project && access?.proposals.length) {
    items.push(
      heading("sources", `Credential sources for AWS account ${project.account}, ${project.region}`),
      text("delivery", "Each new machine receives current values after setup. Existing machines keep what they received until they stop."),
      ...access.proposals.map(credentialItem),
    )
  }
  if (access?.gaps.length) {
    items.push(heading("notes", "Notes for agents"), ...access.gaps.map((note, index) => text(`note-${index}`, note)))
  }
  return items.length ? items : [text("empty", "No setup details for this project.")]
}

const PAGES = { access: accessItems, intro: introItems, overview: overviewItems, automatic: automaticItems, account: accountItems, files: filesItems, removal: removalItems } satisfies {
  readonly [Shown in Page | "intro"]: (view: CloudAgentsView, state: CloudAgentsSurfaceState, reader: CloudAgentsReader) => readonly CloudAgentsItem[]
}
