import { accessDestination, type AccessProposal } from "./access.js"
import type { ProtocolMutationOf, ProtocolMutationRequest } from "../../protocol-module.js"
import { formatStorageBytes } from "../../store-reclaim.js"
import { arriving, currentOf, DELAYED, type Held, hold, IDLE, keepEqual, newerOf, newestAttempt, READING, shownOf, type Unanswered } from "../../runtime/reading.js"
import { CLOUD_AGENTS_SETUP_BUILDS, memoryGB, type cloudAgentsProtocol, type CloudAgentsAccountPlan, type CloudAgentsMachine, type CloudAgentsProblem, type CloudAgentsProfiles, type CloudAgentsProjectFiles, type CloudAgentsRemovalPlan, type CloudAgentsView } from "../cloud-agents.js"

/** What the Cloud agents surface shows and does, for every client (PI-INTERACTION-081). Pure: a client holds the state,
 *  draws the items of `cloudAgentsScreen` in its own look, runs `cloudAgentsRead`, and carries out each `act`. */

type CloudAgentsMutation = ProtocolMutationRequest<ProtocolMutationOf<readonly [typeof cloudAgentsProtocol]>>
type Plan = Extract<CloudAgentsAccountPlan, { readonly kind: "plan" }>
type Page = "access" | "overview" | "account" | "image" | "removal" | "automatic"
export type CloudAgentsChoice = "profile" | "region" | "scope"

/** The plan of one profile. A write takes the profile from here, never from the choice, which can be ahead of the plan. */
type ProfilePlan = CloudAgentsAccountPlan & { readonly profile: string }
type Log = { readonly kind: "log"; readonly log: string | null } | { readonly kind: "problem"; readonly problem: CloudAgentsProblem }

/** What the pages read. A value whose newest attempt is `reading` is due, and `cloudAgentsRead` names it once the shown
 *  page needs it. A problem is a value too, until its scope gives a good answer. */
interface Readings {
  readonly profiles: Held<CloudAgentsProfiles>
  /** Its scope is the chosen profile and region, and it is idle before there is a profile. */
  readonly plan: Held<ProfilePlan>
  readonly files: Held<CloudAgentsProjectFiles>
  readonly removal: Held<CloudAgentsRemovalPlan>
  /** Its scope is the build that failed. Idle while the log is closed. */
  readonly log: Held<Log>
}

/** What one opening of the surface holds. */
export interface CloudAgentsSurfaceState extends Readings {
  readonly page: Page
  readonly scope?: "Global" | "Project"
  readonly profile?: string
  /** The person's choice. Without one the plan takes the region of the profile. */
  readonly region?: string
  /** The untracked environment files that the person chose for the account on the page of its confirmation. Absent until
   *  the first choice. Nothing knows them before the confirmation. */
  readonly allowed?: readonly string[]
  /** The removal also takes what other installations made. */
  readonly everyone?: boolean
  /** The setup names each AWS resource that it makes. */
  readonly showsResources?: boolean
  /** Why the last reread of each reading failed behind its good answer. It stays until that reading gets another answer. */
  readonly failures?: { readonly [Key in keyof Readings]?: CloudAgentsProblem | undefined }
  /** The id of the item whose act waits for the runtime. No other act goes to the runtime meanwhile. */
  readonly pending?: string
  /** Why the runtime refused the last act. */
  readonly refusal?: string
}

/** The scope of what belongs to the project that the surface is open for. */
const PROJECT = "project"
const DUE = hold<never>(IDLE, PROJECT, READING)
const UNREAD: Readings = { profiles: DUE, plan: IDLE, files: DUE, removal: DUE, log: IDLE }

const planScope = ({ profile, region }: Pick<CloudAgentsSurfaceState, "profile" | "region">): string | undefined =>
  profile === undefined ? undefined : JSON.stringify([profile, region ?? null])
const logScope = ({ image }: CloudAgentsView): string => String(image?.failure?.at)

/** `page` with answers that the caller read itself, such as for a command that prints it. */
export function cloudAgentsPage(page: Page, { files, removal, everyone }: { readonly files?: CloudAgentsProjectFiles; readonly removal?: CloudAgentsRemovalPlan; readonly everyone?: boolean } = {}): CloudAgentsSurfaceState {
  return {
    ...UNREAD, page,
    ...(files === undefined ? {} : { files: answered(UNREAD.files, PROJECT, files) }),
    ...(removal === undefined ? {} : { removal: answered(UNREAD.removal, PROJECT, removal) }),
    ...(everyone === undefined ? {} : { everyone }),
  }
}

/** The first state of an opening. The argument `setup` of the command goes past the introduction to the confirmation. A
 *  project that is set up shows its confirmation, its running setup, or why that failed on the overview. */
export const cloudAgentsStart = (argument: string | undefined, view: CloudAgentsView | undefined): CloudAgentsSurfaceState =>
  cloudAgentsPage(argument?.trim() === "setup" && view?.project === null && !view.setup ? "account" : "overview")

/** The view to draw, from the one that was drawn and the one that the runtime published last. A new connection gets no
 *  machines before the runtime hears that it watches them, and a new runtime knows no price before AWS answered. So the
 *  last ones stay while the project has the same account. */
export function keepCloudAgentsView(last: CloudAgentsView | undefined, published: CloudAgentsView | undefined): CloudAgentsView | undefined {
  if (!last?.project || !published?.project || !sameDestination(last.project, published.project)) return published
  const machines = published.machines ?? last.machines
  const usdPerMachineHour = published.usdPerMachineHour ?? last.usdPerMachineHour
  return machines === published.machines && usdPerMachineHour === published.usdPerMachineHour ? published : { ...published, machines, usdPerMachineHour }
}

/** What choosing an item does. `send` goes to the runtime, `copy` is the client's own, and every other act only changes the state, through `actOnCloudAgents`. */
export type CloudAgentsAct =
  | { readonly type: "page"; readonly page: Page }
  /** Reads again what could not be read. */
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

/** One part of the surface. Its id is stable while the thing that it shows exists, so a client patches it in place. A
 *  control without an `act` waits: what the act rests on is being read, or belongs to another account. It keeps its place
 *  and does nothing (PI-INTERACTION-298). */
export type CloudAgentsItem =
  | { readonly kind: "heading"; readonly id: string; readonly text: string }
  | { readonly kind: "text"; readonly id: string; readonly text: string; readonly tone?: Tone }
  /** The place of something that is read for the first time, which the client's one reading view draws. */
  | { readonly kind: "reading"; readonly id: string; readonly what: string }
  | { readonly kind: "fact"; readonly id: string; readonly label: string; readonly value: string; readonly detail?: string; readonly tone?: Tone }
  | { readonly kind: "list"; readonly id: string; readonly entries: readonly string[] }
  /** A fact whose parts open below it. */
  | { readonly kind: "disclosure"; readonly id: string; readonly label: string; readonly value: string; readonly open: boolean; readonly act: CloudAgentsAct }
  /** Exact text that a person reads or copies, such as a policy or a log. */
  | { readonly kind: "block"; readonly id: string; readonly text: string }
  | { readonly kind: "choice"; readonly id: CloudAgentsChoice; readonly label: string; readonly value: string | undefined; readonly options: readonly string[]; readonly placeholder: string }
  | { readonly kind: "switch"; readonly id: string; readonly label: string; readonly detail?: string; readonly on: boolean; readonly working: boolean; readonly act: CloudAgentsAct | undefined }
  | { readonly kind: "action"; readonly id: string; readonly label: string; readonly look: "primary" | "plain" | "danger"; readonly working: boolean; readonly act: CloudAgentsAct | undefined }

/** The attempt that runs, waits or failed. Undefined when the value is the newest, or when nothing is wanted. */
const attemptOf = (held: Held<unknown>): Unanswered["kind"] | undefined => newestAttempt(held)?.kind

/** The answer that an act may rest on: the wanted scope's own, with no newer attempt that runs, waits or failed. */
function settledOf<Value>(held: Held<Value>): Value | undefined {
  const current = currentOf(held)
  return current?.newer === undefined ? current?.value : undefined
}

/** `held` with a newer attempt. What shows stays. */
const attempted = <Value>(held: Held<Value>, newest: Unanswered): Held<Value> =>
  held.kind === "idle" ? held : held.kind === "ready" ? { ...held, newer: newest } : { ...newest, scope: held.scope }
const reread = <Value>(held: Held<Value>): Held<Value> => attempted(held, READING)

/** Whether nothing is on its way that would replace a problem or a failed reread. */
const hasFailed = (held: Held<{ readonly kind: string }>): boolean => {
  const attempt = attemptOf(held)
  return attempt === "failed" || (attempt === undefined && shownOf(held)?.kind === "problem")
}

function mapReadings(state: CloudAgentsSurfaceState, map: <Value extends { readonly kind: string }>(held: Held<Value>) => Held<Value>): CloudAgentsSurfaceState {
  return { ...state, profiles: map(state.profiles), plan: map(state.plan), files: map(state.files), removal: map(state.removal), log: map(state.log) }
}

/** What the shown page still has to read, or undefined. `cloud_agents.build_log` is a query and the others are
 *  mutations. The answer goes to `foldCloudAgentsReading` with the same read. */
export type CloudAgentsRead =
  | Extract<CloudAgentsMutation, { readonly type: "cloud_agents.profiles" | "cloud_agents.account_plan" | "cloud_agents.project_files" | "cloud_agents.removal_plan" }>
  | { readonly type: "cloud_agents.build_log" }

const HOLDS = {
  "cloud_agents.profiles": "profiles", "cloud_agents.account_plan": "plan", "cloud_agents.project_files": "files",
  "cloud_agents.removal_plan": "removal", "cloud_agents.build_log": "log",
} as const satisfies { readonly [Type in CloudAgentsRead["type"]]: keyof Readings }

export function cloudAgentsRead(view: CloudAgentsView, state: CloudAgentsSurfaceState): CloudAgentsRead | undefined {
  // The work changes what a read would answer.
  if (view.work !== null) return undefined
  const { profile, region } = state
  const isDue = (reading: Held<unknown>): boolean => attemptOf(reading) === "reading"
  switch (shownPage(view, state)) {
    case "account": {
      if (isDue(state.profiles)) return { type: "cloud_agents.profiles" }
      if (profile !== undefined && isDue(state.plan)) return { type: "cloud_agents.account_plan", profile, ...(region === undefined ? {} : { region }) }
      const plan = currentOf(state.plan)?.value
      return plan?.kind === "plan" && lacksImage(view, plan) && isDue(state.files) ? { type: "cloud_agents.project_files" } : undefined
    }
    case "image": return isDue(state.files) ? { type: "cloud_agents.project_files" } : undefined
    case "removal": return isDue(state.removal) ? { type: "cloud_agents.removal_plan" } : undefined
    case "overview": return drawsLog(view) && isDue(state.log) ? { type: "cloud_agents.build_log" } : undefined
    default: return undefined
  }
}

/** The answer of one read, or why it did not come. */
export type CloudAgentsReading = CloudAgentsProfiles | CloudAgentsAccountPlan | CloudAgentsProjectFiles | CloudAgentsRemovalPlan | Log

/** `held` with the answer of `scope`. A problem behind the scope's own good answer is a failed reread, so that answer stays. */
function answered<Value extends { readonly kind: string; readonly problem?: CloudAgentsProblem }>(held: Held<Value>, scope: string | undefined, answer: Value): Held<Value> {
  const { problem } = answer
  return problem !== undefined && held.kind === "ready" && held.scope === scope && held.value.problem === undefined
    ? hold(held, scope, { kind: "failed", cause: new Error(problem.message) })
    : hold(held, scope, { kind: "ready", value: keepEqual(shownOf(held), answer) })
}

/** The state after `answer` came to `read`. The caller drops the answer to a read that the state left. */
export function foldCloudAgentsReading(view: CloudAgentsView, before: CloudAgentsSurfaceState, read: CloudAgentsRead, answer: CloudAgentsReading): CloudAgentsSurfaceState {
  const state = withAnswer(view, before, read, answer)
  const key = HOLDS[read.type]
  return { ...state, failures: { ...state.failures, [key]: answer.kind === "problem" && attemptOf(state[key]) === "failed" ? answer.problem : undefined } }
}

function withAnswer(view: CloudAgentsView, state: CloudAgentsSurfaceState, read: CloudAgentsRead, answer: CloudAgentsReading): CloudAgentsSurfaceState {
  switch (read.type) {
    case "cloud_agents.profiles": {
      if (answer.kind !== "profiles" && answer.kind !== "problem") return state
      const next = { ...state, profiles: answered(state.profiles, PROJECT, answer) }
      if (answer.kind === "problem" || state.profile !== undefined) return next
      return withPlanDue({ ...next, profile: view.project?.profile ?? answer.chosen, ...(view.project === null ? {} : { region: view.project.region }) })
    }
    case "cloud_agents.account_plan": {
      if (answer.kind !== "plan" && answer.kind !== "problem") return state
      const next = { ...state, plan: answered(state.plan, planScope(state), { ...answer, profile: read.profile }) }
      // The person allowed the files for the account that they saw.
      return sameTarget(shownOf(state.plan), shownOf(next.plan)) ? next : without(next, "allowed")
    }
    case "cloud_agents.project_files": return answer.kind === "files" || answer.kind === "problem" ? { ...state, files: answered(state.files, PROJECT, answer) } : state
    case "cloud_agents.removal_plan": return answer.kind === "removal" || answer.kind === "problem" ? { ...state, removal: answered(state.removal, PROJECT, answer) } : state
    case "cloud_agents.build_log": return answer.kind === "log" || answer.kind === "problem" ? { ...state, log: answered(state.log, logScope(view), answer) } : state
  }
}

const sameTarget = (left: ProfilePlan | undefined, right: ProfilePlan | undefined): boolean =>
  left?.kind === "plan" && right?.kind === "plan" && left.profile === right.profile && sameDestination(left, right)

/** The plan of the profile and region that are chosen now is due. The last plan stays until it comes. */
const withPlanDue = (state: CloudAgentsSurfaceState): CloudAgentsSurfaceState => ({ ...state, plan: hold(state.plan, planScope(state), READING) })

/** The state after the connection took `read` down, until `cloudAgentsConnected`. */
export function cloudAgentsReadDelayed(state: CloudAgentsSurfaceState, read: CloudAgentsRead): CloudAgentsSurfaceState {
  const key = HOLDS[read.type]
  return { ...state, [key]: attempted<unknown>(state[key], DELAYED) }
}

/** Reads again what the last connection took down. */
export const cloudAgentsConnected = (state: CloudAgentsSurfaceState): CloudAgentsSurfaceState =>
  mapReadings(state, (held) => attemptOf(held) === "delayed" ? reread(held) : held)

/** The state after an act that is the surface's own. The other acts leave it as it is. */
export function actOnCloudAgents(state: CloudAgentsSurfaceState, act: CloudAgentsAct): CloudAgentsSurfaceState {
  switch (act.type) {
    case "page": return openPage(state, act.page)
    case "again": return mapReadings(state, (held) => hasFailed(held) ? reread(held) : held)
    case "allow": return { ...state, allowed: act.files }
    case "log": return { ...state, log: state.log.kind === "idle" ? DUE : IDLE }
    case "resources": return { ...state, showsResources: state.showsResources !== true }
    case "everyone": return { ...state, everyone: state.everyone !== true }
    default: return state
  }
}

/** A page that opens reads for itself. The choices of the person stay, and so does the list of profiles unless it could
 *  not be read. */
const openPage = (state: CloudAgentsSurfaceState, page: Page): CloudAgentsSurfaceState => withPlanDue({
  ...without(state, "allowed", "refusal", "failures"), ...UNREAD, page,
  profiles: hasFailed(state.profiles) ? DUE : state.profiles, log: state.log.kind === "idle" ? IDLE : DUE,
})

export function chooseInCloudAgents(state: CloudAgentsSurfaceState, choice: CloudAgentsChoice, value: string): CloudAgentsSurfaceState {
  if (choice === "scope") return { ...state, scope: value === SCOPES.Global ? "Global" : "Project" }
  const next = { ...without(state, "refusal"), failures: { ...state.failures, plan: undefined } }
  return withPlanDue(choice === "profile" ? { ...without(next, "region"), profile: value } : { ...next, region: value })
}

/** The state after the runtime answered the act of an item: `refusal` when it did not do it. */
export function cloudAgentsAnswered(state: CloudAgentsSurfaceState, refusal: string | undefined): CloudAgentsSurfaceState {
  if (state.page === "automatic" && state.pending === "enable-automatic" && refusal === undefined) return cloudAgentsPage("overview")
  return { ...without(state, "pending", "refusal"), ...(refusal === undefined ? {} : { refusal }) }
}

/** The state after work, a build, or a setup changed what the page read. The page reads it again, and what shows stays. A
 *  setup of the account or a removal that succeeded shows the overview. So does the start of an unattended setup on a page
 *  that asks for it, whoever started it, and the reader then sees there how it ends. */
export function cloudAgentsWorkChanged(view: CloudAgentsView, state: CloudAgentsSurfaceState, change: { readonly workEnded: boolean; readonly setupStarted: boolean }): CloudAgentsSurfaceState {
  const { ended } = view
  const done = change.workEnded && ended !== null && ended.kind !== "sign-in" && ended.problem === undefined
  const asked = change.setupStarted && (state.page === "account" || state.page === "image")
  if (done || asked) return openPage(state, "overview")
  return {
    ...mapReadings(change.workEnded ? without(state, "refusal") : state, reread),
    profiles: hasFailed(state.profiles) ? reread(state.profiles) : state.profiles,
    log: hold(state.log, state.log.kind === "idle" ? undefined : logScope(view), READING),
  }
}

type Choices = Exclude<keyof CloudAgentsSurfaceState, "page" | keyof Readings>
function without(state: CloudAgentsSurfaceState, ...keys: readonly Choices[]): CloudAgentsSurfaceState {
  const { page, profiles, plan, files, removal, log } = state
  const dropped = new Set<string>(keys)
  return { ...Object.fromEntries(Object.entries(state).filter(([key]) => !dropped.has(key))), page, profiles, plan, files, removal, log }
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
  /** Why the newest read behind the items failed, and the ways on that the person has. It stays while that is read again.
   *  A client draws it apart from the items, where nothing scrolls, because a repair such as Sign in must be in sight.
   *  Its frame also says the reason, so a client whose frame can cut it shows `reason` too. */
  readonly notUpdated?: { readonly reason: CloudAgentsItem; readonly ways: readonly CloudAgentsItem[] }
  /** Why the runtime refused the last act. A client draws it below the scrolling page, in a place that it also keeps while
   *  there is no refusal. So the reason is in sight wherever the control of the act stands, and it moves no row. */
  readonly refusal?: CloudAgentsItem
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

/** What a page draws beside the view. */
function readingsOf(page: Page | "intro", view: CloudAgentsView, state: CloudAgentsSurfaceState): readonly (keyof Readings)[] {
  if (view.work !== null) return []
  switch (page) {
    case "account": {
      const plan = shownOf(state.plan)
      return ["profiles", "plan", ...(plan?.kind === "plan" && lacksImage(view, plan) ? ["files" as const] : [])]
    }
    case "image": return ["files"]
    case "removal": return ["removal"]
    case "overview": return drawsLog(view) ? ["log"] : []
    default: return []
  }
}

/** Everything that the surface shows now, as one reading. It states whether something newer than what the page draws is on
 *  its way, and it is being read itself before the first view. */
export function cloudAgentsScreen(view: CloudAgentsView | undefined, state: CloudAgentsSurfaceState, reader: CloudAgentsReader): Held<CloudAgentsScreen> {
  if (view === undefined) return arriving<CloudAgentsScreen>(undefined)
  const page = shownPage(view, state)
  const withPending = (items: readonly CloudAgentsItem[]): readonly CloudAgentsItem[] =>
    items.map((item) => (item.kind === "switch" || item.kind === "action") && item.id === state.pending ? { ...item, working: true } : item)
  const items = withPending(PAGES[page](view, state, reader))
  const attempts = readingsOf(page, view, state).flatMap((key) => {
    const newer = newerOf(state[key])
    return newer === undefined ? [] : [{ key, newer, problem: state.failures?.[key] }]
  })
  const failed = attempts.find(({ newer }) => newer.kind === "failed")
  // The frame states the reason of `failed`, so its ways on show. While every failure is read again, the first one stays.
  const stated = failed ?? attempts.find(({ problem }) => problem !== undefined)
  const notUpdated = stated?.problem === undefined ? undefined : {
    reason: text(`failure-of-${stated.key}`, stated.problem.message, "error"),
    ways: withPending(waysOn(`failure-of-${stated.key}`, stated.problem, reader, stated !== failed)),
  }
  const first = page === "intro" || page === "overview"
  const onlyWork = view.work !== null && page !== "image" && page !== "access"
  return {
    kind: "ready", scope: PROJECT, current: true,
    value: { page, ...(first ? {} : { title: TITLES[page](view) }), items, ...(notUpdated === undefined ? {} : { notUpdated }), ...(state.refusal === undefined ? {} : { refusal: text("refusal", state.refusal, "error") }), ...(first || onlyWork ? {} : { back: { type: "page", page: "overview" } }) },
    newer: (failed ?? attempts.find(({ newer }) => newer.kind === "reading") ?? attempts[0])?.newer,
  }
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
const reading = (id: string, what: string): CloudAgentsItem => ({ kind: "reading", id, what })
const send = (mutation: CloudAgentsMutation): CloudAgentsAct => ({ type: "send", mutation })
const action = (id: string, label: string, act: CloudAgentsAct | undefined, look: "primary" | "plain" | "danger" = "plain"): CloudAgentsItem => ({ kind: "action", id, label, look, working: false, act })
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

/** What a problem says, and each way on that the person has. With the reading that `problem` answered it also offers to
 *  read that again, and the ways on wait while that runs or while the problem is that of another profile. */
export function cloudAgentsProblemItems(id: string, problem: CloudAgentsProblem, reader: Pick<CloudAgentsReader, "opensBrowser">, of?: Held<unknown>): readonly CloudAgentsItem[] {
  return [
    text(id, problem.message, "error"),
    ...waysOn(id, problem, reader, of !== undefined && settledOf(of) === undefined),
    ...(of === undefined ? [] : [{ kind: "action" as const, id: `${id}-again`, label: "Check again", look: "plain" as const, working: attemptOf(of) === "reading", act: { type: "again" as const } }]),
  ]
}

function waysOn(id: string, { advice, command, signIn, policy }: CloudAgentsProblem, { opensBrowser }: Pick<CloudAgentsReader, "opensBrowser">, waits: boolean): readonly CloudAgentsItem[] {
  const signsIn = signIn !== undefined && opensBrowser
  const way = (act: CloudAgentsAct): CloudAgentsAct | undefined => waits ? undefined : act
  return [
    ...(advice === undefined ? [] : [text(`${id}-advice`, advice)]),
    ...(command === undefined ? [] : [{ kind: "block" as const, id: `${id}-command`, text: command }]),
    ...(policy === undefined ? [] : [{ kind: "block" as const, id: `${id}-policy`, text: policy }]),
    ...(signsIn ? [action(`${id}-sign-in`, "Sign in", way(send({ type: "cloud_agents.sign_in", profile: signIn })), "primary")] : []),
    ...(command === undefined ? [] : [action(`${id}-copy-command`, "Copy the command", way({ type: "copy", text: command, subject: "command" }), signsIn ? "plain" : "primary")]),
    ...(policy === undefined ? [] : [action(`${id}-copy-policy`, "Copy the policy", way({ type: "copy", text: policy, subject: "policy" }), "primary")]),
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
  const profiles = shownOf(state.profiles)
  if (profiles === undefined) return [reading("reading", "the profiles of the AWS CLI")]
  if (profiles.kind === "problem") return cloudAgentsProblemItems("problem", profiles.problem, reader, state.profiles)
  const plan = shownOf(state.plan)
  const ended = view.ended?.kind !== "removal" ? view.ended?.problem : undefined
  return [
    { kind: "choice", id: "profile", label: "AWS profile", value: state.profile, options: profiles.profiles, placeholder: "Choose a profile" },
    { kind: "choice", id: "region", label: "Region", value: state.region ?? plan?.region, options: profiles.regions, placeholder: plan === undefined ? "From the profile" : "Choose a region" },
    ...(ended === undefined ? [] : cloudAgentsProblemItems("ended", ended, reader)),
    ...(plan === undefined ? [reading("reading", "the AWS account")]
      : plan.kind === "problem" ? cloudAgentsProblemItems("problem", plan.problem, reader, state.plan)
        : [...cloudAgentsPlanItems(view, plan, state.showsResources === true), ...confirmationItems(view, state, plan, reader)]),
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
function confirmationItems(view: CloudAgentsView, state: CloudAgentsSurfaceState, plan: Plan, reader: CloudAgentsReader): readonly CloudAgentsItem[] {
  const first = view.project === null && view.automatic === undefined
  const scope = state.scope ?? "Global"
  const global = first && scope === "Global"
  const confirm = (mutation: CloudAgentsMutation | undefined): CloudAgentsItem => action("set-up", "Set up cloud agents", mutation && send(mutation), "primary")
  // `plan` can stand in for the plan of the profile that is chosen now. A write names only what this one holds.
  const answer = settledOf(state.plan)
  const target = answer?.kind === "plan" ? { profile: answer.profile, region: answer.region, confirmedAccount: answer.account } : undefined
  if (!lacksImage(view, plan)) return [confirm(target && { type: "cloud_agents.set_up", ...target })]
  const files = shownOf(state.files)
  if (files === undefined) return [reading("reading-files", "the project's files")]
  if (files.kind === "problem") return cloudAgentsProblemItems("files-problem", files.problem, reader, state.files)
  const ready = settledOf(state.files) === undefined ? undefined : target
  const before = view.project?.account === plan.account ? view.project.environmentFiles : []
  const allowed = (state.allowed ?? before).filter((path) => files.environmentFiles.includes(path))
  return [
    ...projectFilesItems(files, new Set(allowed), (path, on) => ready && { type: "allow", files: on ? [...allowed, path] : allowed.filter((file) => file !== path) }),
    ...(first ? [{ kind: "choice" as const, id: "scope" as const, label: "Projects", options: Object.values(SCOPES), value: SCOPES[scope], placeholder: "" }] : []),
    ...cloudAgentsConsentItems({ model: files.model, projects: global ? "opened" : "one" }),
    confirm(ready && { type: "cloud_agents.start_setup", ...ready, environmentFiles: allowed, ...(global ? { automatic: true as const } : {}) }),
  ]
}

/** What goes to AWS, and the script that the build runs. `allow` is the act that lets one environment file go there or keeps it here, or undefined while it waits. */
function projectFilesItems(files: Extract<CloudAgentsProjectFiles, { readonly kind: "files" }>, allowed: ReadonlySet<string>, allow: (path: string, on: boolean) => CloudAgentsAct | undefined): readonly CloudAgentsItem[] {
  return [
    { kind: "fact", id: "files", label: "Project files to upload", value: `${plural(files.files, "file")}, ${formatStorageBytes(files.bytes)}` },
    ...files.environmentFiles.map((path): CloudAgentsItem => ({ kind: "switch", id: `file-${path}`, label: `Upload ${path}`, on: allowed.has(path), working: false, act: allow(path, !allowed.has(path)) })),
    { kind: "fact", id: "script", label: "Setup script", value: files.setupScript ? ".agents/setup" : ".agents/setup, not written yet" },
  ]
}

/** The question before a build, which also starts a setup again after it failed. It carries what the page shows. */
function imagePageItems(view: CloudAgentsView, state: CloudAgentsSurfaceState, reader: CloudAgentsReader): readonly CloudAgentsItem[] {
  const { project, image } = view
  if (project === null) return []
  const files = shownOf(state.files)
  if (files === undefined) return [reading("reading", "the project's files")]
  if (files.kind === "problem") return cloudAgentsProblemItems("files-problem", files.problem, reader, state.files)
  const ready = settledOf(state.files) !== undefined
  const { account: confirmedAccount, region } = project
  const environmentFiles = project.environmentFiles.filter((path) => files.environmentFiles.includes(path))
  const again = image?.builtAt !== undefined
  return [
    { kind: "fact", id: "account", label: "AWS account", value: `${confirmedAccount}, ${region}` },
    ...projectFilesItems(files, new Set(project.environmentFiles), (path, on) => ready ? send({ type: "cloud_agents.allow_file", path, allowed: on }) : undefined),
    ...cloudAgentsConsentItems({ model: files.model, rebuilds: again }),
    ...(isBuilding(view) || setupRuns(view) ? [] : [action("build", again ? "Rebuild image" : "Build image", !ready ? undefined
      : send(again && !buildFailed(view) ? { type: "cloud_agents.build", confirmedAccount } : { type: "cloud_agents.start_setup", confirmedAccount, region, environmentFiles }), "primary")]),
  ]
}

const buildFailed = ({ image, setup }: CloudAgentsView): boolean => setup?.state === "failed" || image?.state === "failed"
const isBuilding = ({ image }: CloudAgentsView): boolean => image?.state === "packing" || image?.state === "uploading" || image?.state === "building"

/** What the image or its setup does now, or undefined when it is at rest. */
function progress(view: CloudAgentsView): { readonly doing: string; readonly since: number | undefined } | undefined {
  const { image, setup } = view
  const phase = image?.state === "packing" ? "packing files" : image?.state === "uploading" ? "uploading" : image?.state === "building" ? "building" : undefined
  if (setup === undefined || setup.state === "failed") return phase === undefined ? undefined : { doing: phase, since: image?.startedAt }
  const doing = { preparing: "checking tools", repairing: "correcting the setup script", building: phase ?? "starting" }[setup.state]
  return { doing, since: setup.startedAt }
}

/** Why the last build or its setup failed. The failure of a build that a setup corrects now is no news. One that Flywheel
 *  does not follow any more is. */
function shownFailure(view: CloudAgentsView): (CloudAgentsProblem & { readonly hasLog: boolean }) | undefined {
  const { image, setup } = view
  return image === null || setupRuns(view) ? undefined
    : setup?.problem === undefined ? image.failure : { ...setup.problem, hasLog: setup.hasLog === true }
}

/** Whether the overview has a place for the log. An open log without one is neither read nor marked as updating. */
const drawsLog = (view: CloudAgentsView): boolean => shownFailure(view)?.hasLog === true

const LOCAL_UNTIL_READY = "Agents run on this computer until it is ready."
const UNTIL_READY = `${LOCAL_UNTIL_READY} ${CAN_CLOSE}`

function imageItems(view: CloudAgentsView, state: CloudAgentsSurfaceState, reader: CloudAgentsReader): readonly CloudAgentsItem[] {
  const { image, setup } = view
  if (image === null) return []
  const { now, formatClock, formatDateTime } = reader
  const { builtAt } = image
  const running = progress(view)
  const failed = running === undefined && buildFailed(view)
  const built = builtAt === undefined ? undefined : formatDateTime(builtAt, now)
  const failure = shownFailure(view)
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
      ...(failure.hasLog ? [action("log", state.log.kind === "idle" ? "Show log" : "Hide log", { type: "log" }), ...logItems(state.log, reader)] : []),
    ]),
    ...(running === undefined && !failed && built === undefined ? [action("build-first", "Build image", { type: "page", page: "image" }, "primary")] : []),
  ]
}

function logItems(held: Held<Log>, reader: CloudAgentsReader): readonly CloudAgentsItem[] {
  if (held.kind === "idle") return []
  const answer = shownOf(held)
  if (answer === undefined) return [reading("log-text", "the log")]
  return answer.kind === "problem" ? cloudAgentsProblemItems("log-problem", answer.problem, reader, held) : [{ kind: "block", id: "log-text", text: answer.log ?? "AWS kept no log of this build." }]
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
  if (machines === null) return [heading("machines", "Machines"), reading("no-machines", "the machines")]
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
  const removal = shownOf(state.removal)
  if (removal === undefined) return [reading("reading", "what Flywheel made in the AWS account")]
  if (removal.kind === "problem") return cloudAgentsProblemItems("problem", removal.problem, reader, state.removal)
  const ready = settledOf(state.removal) !== undefined
  const { account, projects, others } = removal
  const everyone = others > 0 && state.everyone === true
  const { images, machines } = everyone ? removal.everyone : removal.own
  return [
    { kind: "fact", id: "account", label: "AWS account", value: account },
    { kind: "fact", id: "images", label: "Machine images", value: String(images) },
    { kind: "fact", id: "running", label: "Running machines", value: String(machines), ...(machines === 0 ? {} : { detail: "They end, also while their agents work." }) },
    ...(projects.length === 0 ? [] : [text("projects", `Agents of ${projects.join(", ")} run on this computer again.`)]),
    ...(others === 0 ? [] : [{ kind: "switch" as const, id: "everyone", label: `Also remove ${plural(others, "other installation")} of Flywheel`, on: everyone, working: false, detail: everyone ? "Cloud agents stop working there." : "The shared bucket and build role stay.", act: ready ? { type: "everyone" as const } : undefined }]),
    text("kept", "Remote machines and their disks stay.", "muted"),
    ...(view.ended?.kind === "removal" && view.ended.problem !== undefined ? cloudAgentsProblemItems("ended", view.ended.problem, reader) : []),
    action("cancel-removal", "Cancel", { type: "page", page: "overview" }),
    action("confirm-removal", "Remove from AWS", ready ? send({ type: "cloud_agents.remove", confirmedAccount: account, ...(everyone ? { everyone: true as const } : {}) }) : undefined, "danger"),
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
