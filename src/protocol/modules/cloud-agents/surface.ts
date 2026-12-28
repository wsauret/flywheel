import { accessDestination, type AccessProposal } from "./access.js"
import type { ProtocolMutationOf, ProtocolMutationRequest } from "../../protocol-module.js"
import { formatStorageBytes } from "../../store-reclaim.js"
import { CLOUD_AGENTS_SETUP_BUILDS, memoryGB, type cloudAgentsProtocol, type CloudAgentsAccountPlan, type CloudAgentsMachine, type CloudAgentsProblem, type CloudAgentsProfiles, type CloudAgentsProjectFiles, type CloudAgentsRemovalPlan, type CloudAgentsView } from "../cloud-agents.js"

/** What the Cloud agents surface shows and does, for every client (PI-INTERACTION-081). Pure: a client holds the state,
 *  draws the items of `cloudAgentsScreen` in its own look, runs `cloudAgentsRead`, and carries out each `act`. */

type CloudAgentsMutation = ProtocolMutationRequest<ProtocolMutationOf<readonly [typeof cloudAgentsProtocol]>>
type Plan = Extract<CloudAgentsAccountPlan, { readonly kind: "plan" }>
type Page = "access" | "overview" | "account" | "image" | "removal" | "automatic"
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
  /** The setup names each AWS resource that it makes. */
  readonly showsResources?: boolean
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
  | { readonly type: "resources" }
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
  | { readonly kind: "text"; readonly id: string; readonly text: string; readonly tone?: Tone }
  | { readonly kind: "fact"; readonly id: string; readonly label: string; readonly value: string; readonly detail?: string; readonly tone?: Tone }
  | { readonly kind: "list"; readonly id: string; readonly entries: readonly string[] }
  /** A fact whose parts open below it. */
  | { readonly kind: "disclosure"; readonly id: string; readonly label: string; readonly value: string; readonly open: boolean; readonly act: CloudAgentsAct }
  /** Exact text that a person reads or copies, such as a policy or a log. */
  | { readonly kind: "block"; readonly id: string; readonly text: string }
  | { readonly kind: "choice"; readonly id: CloudAgentsChoice; readonly label: string; readonly value: string | undefined; readonly options: readonly string[]; readonly placeholder: string }
  | { readonly kind: "switch"; readonly id: string; readonly label: string; readonly detail?: string; readonly on: boolean; readonly working: boolean; readonly act: CloudAgentsAct }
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
  if (page === "image" && due(state.files)) return { type: "cloud_agents.project_files" }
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
    case "resources": return { ...state, showsResources: state.showsResources !== true }
    case "everyone": return { ...state, everyone: state.everyone !== true }
    default: return state
  }
}

export function chooseInCloudAgents(state: CloudAgentsSurfaceState, choice: CloudAgentsChoice, value: string): CloudAgentsSurfaceState {
  if (choice === "scope") return { ...state, scope: value === SCOPES.Global ? "Global" : "Project" }
  return choice === "profile" ? { ...without(state, "plan", "region", "refusal", "allowed"), profile: value } : { ...without(state, "plan", "refusal", "allowed"), region: value }
}

/** The state after the runtime answered the act of an item: `refusal` when it did not do it. */
export function cloudAgentsAnswered(state: CloudAgentsSurfaceState, refusal: string | undefined): CloudAgentsSurfaceState {
  if (state.page === "automatic" && state.pending === "enable-automatic" && refusal === undefined) return { page: "overview" }
  return { ...without(state, "pending", "refusal"), ...(refusal === undefined ? {} : { refusal }) }
}

/** The state after work, a build, or a setup changed what the page read. A setup of the account or a removal that succeeded
 *  shows the overview. So does the start of an unattended setup on a page that asks for it, whoever started it, and the
 *  reader then sees there how it ends. */
export function cloudAgentsWorkChanged({ ended }: CloudAgentsView, state: CloudAgentsSurfaceState, change: { readonly workEnded: boolean; readonly setupStarted: boolean }): CloudAgentsSurfaceState {
  const done = change.workEnded && ended !== null && ended.kind !== "sign-in" && ended.problem === undefined
  const asked = change.setupStarted && (state.page === "account" || state.page === "image")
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

export const setupRuns = ({ setup }: CloudAgentsView): boolean => setup !== undefined && setup.state !== "failed"

/** Whether the setup of an account also has to make the project's image, which then belongs to the same confirmation. */
const lacksImage = ({ project, image }: CloudAgentsView, { account, region }: Plan): boolean =>
  project?.account !== account || project.region !== region || image?.builtAt === undefined || image.state === "failed"

export interface CloudAgentsScreen {
  readonly page: Page | "intro"
  /** What a page behind the first one is for. */
  readonly title?: string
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
  const onlyWork = view.work !== null && page !== "image" && page !== "access"
  return { page, ...(first ? {} : { title: TITLES[page](view) }), items, ...(first || onlyWork ? {} : { back: { type: "page", page: "overview" } }) }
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
  removal: "Removing from AWS",
} as const
const CAN_CLOSE = "You can close this window."

/** The work that runs, which goes on without the surface. */
const workItems = (view: CloudAgentsView, { now, formatClock }: CloudAgentsReader): readonly CloudAgentsItem[] => view.work === null ? [] : [
  { kind: "fact", id: "work", label: WORK_TEXT[view.work.kind], value: formatClock(now - view.work.startedAt), detail: CAN_CLOSE },
]

/** Why the last work failed, or what the last removal did. A person who closed the surface meanwhile reads it here. */
function endedItems({ ended }: CloudAgentsView, reader: CloudAgentsReader): readonly CloudAgentsItem[] {
  if (ended?.problem !== undefined) return cloudAgentsProblemItems("ended", ended.problem, reader)
  if (ended?.kind !== "removal") return []
  const remaining = ended.remaining ?? []
  return remaining.length === 0 ? [text("removed", "Removed from AWS.", "success")] : [
    text("removed", "This is still in your AWS account:", "warning"),
    ...remaining.map(({ object, reason }): CloudAgentsItem => ({ kind: "fact", id: `remaining-${object}`, label: object, value: "", detail: reason })),
  ]
}

function introItems(view: CloudAgentsView, _state: CloudAgentsSurfaceState, reader: CloudAgentsReader): readonly CloudAgentsItem[] {
  const running = progress(view)
  if (setupRuns(view) && running !== undefined) return [
    { kind: "fact", id: "checking", label: "Setting up this project", value: running.doing, detail: UNTIL_READY },
    ...automaticItems(view),
  ]
  if (view.setup?.problem) return [
    ...cloudAgentsProblemItems("failure", view.setup.problem, reader),
    action("retry", "Try again", { type: "page", page: "account" }, "primary"),
    ...automaticItems(view),
  ]
  const { usdPerMachineHour: price } = view
  return [
    ...endedItems(view, reader),
    text("what", `Run agents on machines in your own AWS account, so many can work at once without slowing this computer. A machine costs ${price === null ? "a few cents" : `from $${price.toFixed(2)}`} an hour while it runs.`),
    action("start", "Set up", { type: "page", page: "account" }, "primary"),
    ...automaticItems(view),
  ]
}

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
        : [...cloudAgentsPlanItems(view, plan, state.showsResources === true), ...confirmationItems(view, state, plan, profile ?? "", reader)]),
  ]
}

/** What a setup makes in the AWS account, and its price. `named` lists each resource. */
export function cloudAgentsPlanItems(view: CloudAgentsView, plan: Plan, named = true): readonly CloudAgentsItem[] {
  const { account, region, objects, usdPerMachineHour } = plan
  const before = view.project !== null && (view.project.account !== account || view.project.region !== region) ? view.project : undefined
  const changed = objects.filter(({ state }) => state !== "kept")
  return [
    { kind: "fact", id: "account", label: "AWS account", value: account },
    { kind: "fact", id: "price", label: "Machine price", value: `from $${usdPerMachineHour.toFixed(2)} an hour while it runs` },
    changed.length === 0 ? { kind: "fact", id: "resources", label: "New AWS resources", value: "none" }
      : { kind: "disclosure", id: "resources", label: "New AWS resources", value: String(changed.length), open: named, act: { type: "resources" } },
    ...(named ? changed.map(({ purpose, name, state }): CloudAgentsItem => ({ kind: "fact", id: `object-${name}`, label: name, value: state === "repaired" ? "repair" : "", detail: purpose })) : []),
    ...(before === undefined ? [] : [text("before", `The resources in account ${before.account}, ${before.region} stay there. To delete them, go back and remove them first.`, "warning")]),
  ]
}

/** What the person agrees to when they set up an account, build an image, or turn on automatic setup (PI-CLOUD-024). */
export function cloudAgentsConsentItems({ model = "Your default model", projects = "one", rebuilds = false }: { readonly model?: string | undefined; readonly projects?: "one" | "opened"; readonly rebuilds?: boolean }): readonly CloudAgentsItem[] {
  return [
    heading("consent", projects === "one" ? "What happens" : "What happens for each project you open"),
    { kind: "list", id: "consent-list", entries: [
      "The project files and Git history go to this AWS account. A .env file goes only if you turn it on.",
      `${model} reads the project, except .env files, and writes or corrects the setup script, which installs the project's tools. It uses your plan or API key.`,
      // The person agreed to these at the setup, and a rebuild does not change them.
      ...(rebuilds ? [] : [
        "Each machine gets the credentials that the project's tools need, now and later. Every process on it can read them.",
        "Machines need this computer. When it is off or offline, they pause after 5 minutes and end an hour later.",
      ]),
      `AWS charges for ${rebuilds ? "" : "the machines and for "}up to ${CLOUD_AGENTS_SETUP_BUILDS} image builds.`,
    ] },
  ]
}

function automaticConsentItems(view: CloudAgentsView, _state: CloudAgentsSurfaceState, reader: CloudAgentsReader): readonly CloudAgentsItem[] {
  const { project } = view
  if (project === null) return []
  if (view.work !== null) return workItems(view, reader)
  return [
    { kind: "fact", id: "account", label: "AWS account", value: `${project.account}, ${project.region}` },
    ...cloudAgentsConsentItems({ projects: "opened" }),
    action("cancel-automatic", "Cancel", { type: "page", page: "overview" }),
    action("enable-automatic", "Turn on", { type: "send", mutation: { type: "cloud_agents.automatic", enabled: true, confirmedAccount: project.account, region: project.region } }, "primary"),
  ]
}

/** Whether Flywheel also sets up the other projects. Turning it on asks first. */
function automaticItems({ automatic, project }: CloudAgentsView): readonly CloudAgentsItem[] {
  if (automatic === undefined && project === null) return []
  const elsewhere = automatic !== undefined && project !== null && !sameDestination(automatic, project)
  return [{
    kind: "switch", id: "automatic", label: "Set up each project you open", on: automatic !== undefined, working: false,
    ...(elsewhere ? { detail: `In AWS account ${automatic.account}, ${automatic.region}` } : {}),
    act: automatic === undefined ? { type: "page", page: "automatic" }
      : { type: "send", mutation: { type: "cloud_agents.automatic", enabled: false, confirmedAccount: automatic.account, region: automatic.region } },
  }]
}

interface Destination { readonly account: string; readonly region: string }
const sameDestination = (left: Destination, right: Destination): boolean => left.account === right.account && left.region === right.region

const SCOPES = { Global: "Each project you open", Project: "This project" } as const

/** The one confirmation of a setup, below what it makes in the account: what goes there, what a model can do, and what
 *  that costs (PI-CLOUD-024). For a project whose image serves it covers the account alone, so it starts no build. */
function confirmationItems(view: CloudAgentsView, state: CloudAgentsSurfaceState, plan: Plan, profile: string, reader: CloudAgentsReader): readonly CloudAgentsItem[] {
  const { account, region } = plan
  const first = view.project === null && view.automatic === undefined
  const scope = state.scope ?? "Global"
  const global = first && scope === "Global"
  const confirm = (mutation: CloudAgentsMutation): CloudAgentsItem => action("set-up", "Set up cloud agents", { type: "send", mutation }, "primary")
  if (!lacksImage(view, plan)) return [confirm({ type: "cloud_agents.set_up", profile, region, confirmedAccount: account })]
  const { files } = state
  if (files === undefined) return [text("reading-files", "Reading the project's files...", "muted")]
  if (files.kind === "problem") return cloudAgentsProblemItems("files-problem", files.problem, reader, "Check again")
  const before = view.project?.account === account ? view.project.environmentFiles : []
  const allowed = (state.allowed ?? before).filter((path) => files.environmentFiles.includes(path))
  return [
    ...projectFilesItems(files, new Set(allowed), (path, on) => ({ type: "allow", files: on ? [...allowed, path] : allowed.filter((file) => file !== path) })),
    ...(first ? [{ kind: "choice" as const, id: "scope" as const, label: "Projects", options: Object.values(SCOPES), value: SCOPES[scope], placeholder: "" }] : []),
    ...cloudAgentsConsentItems({ model: files.model, projects: global ? "opened" : "one" }),
    confirm({ type: "cloud_agents.start_setup", profile, region, confirmedAccount: account, environmentFiles: allowed, ...(global ? { automatic: true as const } : {}) }),
  ]
}

/** What goes to AWS, and the script that the build runs. `allow` is the act that lets one environment file go there or keeps it here. */
function projectFilesItems(files: Extract<CloudAgentsProjectFiles, { readonly kind: "files" }>, allowed: ReadonlySet<string>, allow: (path: string, on: boolean) => CloudAgentsAct): readonly CloudAgentsItem[] {
  return [
    { kind: "fact", id: "files", label: "Project files to upload", value: `${plural(files.files, "file")}, ${formatStorageBytes(files.bytes)}` },
    ...files.environmentFiles.map((path): CloudAgentsItem => ({ kind: "switch", id: `file-${path}`, label: `Upload ${path}`, on: allowed.has(path), working: false, act: allow(path, !allowed.has(path)) })),
    { kind: "fact", id: "script", label: "Setup script", value: files.setupScript ? ".agents/setup" : ".agents/setup, not written yet" },
  ]
}

/** The question before a build, which also starts a setup again after it failed. It carries what the page shows. */
function imagePageItems(view: CloudAgentsView, state: CloudAgentsSurfaceState, reader: CloudAgentsReader): readonly CloudAgentsItem[] {
  const { files } = state
  const { project, image } = view
  if (project === null) return []
  if (files === undefined) return [text("reading", "Reading the project's files...", "muted")]
  if (files.kind === "problem") return cloudAgentsProblemItems("files-problem", files.problem, reader, "Check again")
  const { account: confirmedAccount, region } = project
  const environmentFiles = project.environmentFiles.filter((path) => files.environmentFiles.includes(path))
  const again = image?.builtAt !== undefined
  return [
    { kind: "fact", id: "account", label: "AWS account", value: `${confirmedAccount}, ${region}` },
    ...projectFilesItems(files, new Set(project.environmentFiles), (path, on) => ({ type: "send", mutation: { type: "cloud_agents.allow_file", path, allowed: on } })),
    ...cloudAgentsConsentItems({ model: files.model, rebuilds: again }),
    ...(isBuilding(view) || setupRuns(view) ? [] : [action("build", again ? "Rebuild image" : "Build image", {
      type: "send",
      mutation: again && !hasFailed(view) ? { type: "cloud_agents.build", confirmedAccount } : { type: "cloud_agents.start_setup", confirmedAccount, region, environmentFiles },
    }, "primary")]),
  ]
}

const hasFailed = ({ image, setup }: CloudAgentsView): boolean => setup?.state === "failed" || image?.state === "failed"
const isBuilding = ({ image }: CloudAgentsView): boolean => image?.state === "packing" || image?.state === "uploading" || image?.state === "building"

/** What the image or its setup does now, or undefined when it is at rest. */
function progress(view: CloudAgentsView): { readonly doing: string; readonly since: number | undefined } | undefined {
  const { image, setup } = view
  const phase = image?.state === "packing" ? "packing files" : image?.state === "uploading" ? "uploading" : image?.state === "building" ? "building" : undefined
  if (setup === undefined || setup.state === "failed") return phase === undefined ? undefined : { doing: phase, since: image?.startedAt }
  const doing = { preparing: "checking tools", repairing: "correcting the setup script", building: phase ?? "starting" }[setup.state]
  return { doing, since: setup.startedAt }
}

const LOCAL_UNTIL_READY = "Agents run on this computer until it is ready."
const UNTIL_READY = `${LOCAL_UNTIL_READY} ${CAN_CLOSE}`

function imageItems(view: CloudAgentsView, state: CloudAgentsSurfaceState, reader: CloudAgentsReader): readonly CloudAgentsItem[] {
  const { image, setup } = view
  if (image === null) return []
  const { now, formatClock, formatDateTime } = reader
  const { builtAt } = image
  const running = progress(view)
  const failed = running === undefined && hasFailed(view)
  const built = builtAt === undefined ? undefined : formatDateTime(builtAt, now)
  // The failure of a build that a setup corrects now is no news. One that Flywheel does not follow any more is.
  const failure = setupRuns(view) ? undefined : setup?.problem === undefined ? image.failure : { ...setup.problem, hasLog: setup.hasLog === true }
  // The first build is what the person expects. Each later one costs again.
  const count = setup !== undefined && setupRuns(view) && setup.builds > 1 ? `Build ${setup.builds} of at most ${CLOUD_AGENTS_SETUP_BUILDS}. ` : ""
  const detail = running === undefined ? built === undefined ? LOCAL_UNTIL_READY : failed ? `Agents use the image from ${built}.` : undefined
    : `${count}${built === undefined ? UNTIL_READY : `Agents use the image from ${built} until then.`}`
  return [
    {
      kind: "fact", id: "image", label: "Machine image",
      value: running !== undefined ? `${running.doing}, ${formatClock(now - (running.since ?? now))}` : failed ? "failed" : built === undefined ? "not built" : `built ${built}`,
      ...(failed ? { tone: "error" as const } : {}), ...(detail === undefined ? {} : { detail }),
    },
    ...(failure === undefined ? [] : [
      ...cloudAgentsProblemItems("failure", failure, reader),
      ...(failed ? [action("retry", "Try again", { type: "page", page: "image" }, "primary")] : []),
      ...(failure.hasLog ? [action("log", state.showsLog === true ? "Hide log" : "Show log", { type: "log" })] : []),
      ...(failure.hasLog && state.showsLog === true ? [{ kind: "block" as const, id: "log-text", text: state.log ?? "Reading the log..." }] : []),
    ]),
    ...(running === undefined && !failed && built === undefined ? [action("build-first", "Build image", { type: "page", page: "image" }, "primary")] : []),
  ]
}

/** What the person must know about one machine beside its time and cost: that it does not run, what its agent does, or
 *  that its memory is or was short (PI-CLOUD-026). */
function machineDetail({ state, detail, memory }: CloudAgentsMachine): string | undefined {
  const at = memory && `${memoryGB(memory.peakBytes)} of ${memoryGB(memory.totalBytes)} GB`
  const parts = [
    ...(state === "running" ? [] : [{ starting: "Starting", suspended: "Paused", ending: "Ending" }[state]]),
    ...(detail === undefined ? [] : [detail]),
    ...(memory === undefined ? [] : memory.kills > 0 ? [`Ran out of memory (${at})`] : memory.peakBytes / memory.totalBytes >= 0.9 ? [`Used ${at} memory`] : []),
  ]
  return parts.length === 0 ? undefined : parts.join(". ")
}

function machineItems({ machines, usdPerMachineHour }: CloudAgentsView, { now, formatClock }: CloudAgentsReader): readonly CloudAgentsItem[] {
  if (machines === null) return [heading("machines", "Machines"), text("no-machines", "Reading the machines...", "muted")]
  const { rows, today } = machines
  return [
    heading("machines", rows.length === 0 ? "No machine runs now" : plural(rows.length, "machine")),
    { kind: "fact", id: "today", label: "Cost today, all projects", value: today === null ? "not known yet" : estimatedCost(today.usd + today.usdPerHour * Math.max(0, now - today.at) / 3_600_000) },
    ...rows.map((machine): CloudAgentsItem => {
      const detail = machineDetail(machine)
      return {
        kind: "fact", id: `machine-${machine.id}`, label: machine.agent,
        value: [formatClock(cloudMachineRanMs(machine, now)), ...(usdPerMachineHour === null ? [] : [estimatedCost(cloudMachineCost(machine, usdPerMachineHour, now))])].join(" · "),
        ...(detail === undefined ? {} : { detail }),
      }
    }),
  ]
}

function overviewItems(view: CloudAgentsView, state: CloudAgentsSurfaceState, reader: CloudAgentsReader): readonly CloudAgentsItem[] {
  const { project, image, identityProblem, setup, automatic, access } = view
  if (project === null) return []
  if (view.work !== null) return workItems(view, reader)
  const on = project.agents === "cloud-machines"
  const onAgain = automatic !== undefined && sameDestination(automatic, project) ? "default" : "cloud-machines"
  const canRebuild = image?.state === "ready" && setup === undefined
  return [
    ...(identityProblem === null ? [] : [text("identity", identityProblem.message, "error"), ...(setupRuns(view) ? [] : [action("repair", "Repair setup", { type: "page", page: "account" }, "primary")])]),
    // Only the setup and the removal need a sign-in, and their own pages say how it ended.
    ...(view.ended?.kind === "sign-in" ? [] : endedItems(view, reader)),
    {
      kind: "switch", id: "placement", label: "Run this project's new agents on AWS", on, working: false,
      act: { type: "send", mutation: { type: "cloud_agents.place", agents: on ? "this-computer" : onAgain } },
    },
    ...automaticItems(view),
    { kind: "fact", id: "account", label: "AWS account", value: `${project.account}, ${project.region}` },
    ...imageItems(view, state, reader),
    ...(canRebuild ? [action("rebuild", "Rebuild image", { type: "page", page: "image" })] : []),
    ...(setupRuns(view) ? [] : [action("change", "Change account", { type: "page", page: "account" })]),
    action("remove", "Remove from AWS", { type: "page", page: "removal" }),
    // The assessment and the machines arrive with the first watch, so they move no control before them.
    ...(access?.proposals.length || access?.gaps.length ? [action("access", "Machine access", { type: "page", page: "access" })] : []),
    ...(image?.builtAt === undefined && !view.machines?.rows.length ? [] : machineItems(view, reader)),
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
    { kind: "fact", id: "account", label: "AWS account", value: account },
    { kind: "fact", id: "images", label: "Machine images", value: String(images) },
    { kind: "fact", id: "running", label: "Running machines", value: String(machines), ...(machines === 0 ? {} : { detail: "They end, also while their agents work." }) },
    ...(projects.length === 0 ? [] : [text("projects", `Agents of ${projects.join(", ")} run on this computer again.`)]),
    ...(others === 0 ? [] : [{ kind: "switch" as const, id: "everyone", label: `Also remove ${plural(others, "other installation")} of Flywheel`, on: everyone, working: false, detail: everyone ? "Cloud agents stop working there." : "The shared bucket and build role stay.", act: { type: "everyone" as const } }]),
    text("kept", "Remote machines and their disks stay.", "muted"),
    ...(view.ended?.kind === "removal" && view.ended.problem !== undefined ? cloudAgentsProblemItems("ended", view.ended.problem, reader) : []),
    action("cancel-removal", "Cancel", { type: "page", page: "overview" }),
    action("confirm-removal", "Remove from AWS", { type: "send", mutation: { type: "cloud_agents.remove", confirmedAccount: account, ...(everyone ? { everyone: true as const } : {}) } }, "danger"),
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

function accessItems({ access }: CloudAgentsView): readonly CloudAgentsItem[] {
  const { proposals = [], gaps = [] } = access ?? {}
  return [
    heading("sources", proposals.length === 0 ? "New machines get no credentials" : "Credentials that new machines get"),
    ...proposals.map(credentialItem),
    ...(gaps.length === 0 ? [] : [heading("gaps", "Not available on machines"), ...gaps.map((note, index) => text(`note-${index}`, note))]),
  ]
}

const TITLES = {
  account: ({ project }) => project === null ? "Set up" : "Change account",
  image: ({ image }) => image?.builtAt === undefined ? "Build image" : "Rebuild image",
  automatic: () => "Set up each project",
  access: () => "Machine access",
  removal: () => "Remove from AWS",
} as const satisfies { readonly [Shown in Exclude<Page, "overview">]: (view: CloudAgentsView) => string }

const PAGES = { access: accessItems, intro: introItems, overview: overviewItems, automatic: automaticConsentItems, account: accountItems, image: imagePageItems, removal: removalItems } satisfies {
  readonly [Shown in Page | "intro"]: (view: CloudAgentsView, state: CloudAgentsSurfaceState, reader: CloudAgentsReader) => readonly CloudAgentsItem[]
}
