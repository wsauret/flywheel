/** @jsxImportSource @opentui/solid */
import { afterEach, expect } from "bun:test"
import { TextareaRenderable, type Renderable } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { KeymapProvider, useKeymap } from "../../../../../src/tui/context/keymap.js"
import { ThemeProvider } from "../../../../../src/tui/context/theme.js"
import { TickPoolProvider } from "../../../../../src/tui/context/tick-pool-context.js"
import { ToastProvider, useToast, type ToastState } from "../../../../../src/tui/context/toast.js"
import { ModalProvider } from "../../../../../src/tui/components/modal/modal.js"
import { QuestionInputProvider } from "../../../../../src/tui/shell/question/question-input.js"
import type { LaunchState } from "../../../../../src/infra/update/distribution/launch-state.js"
import { SUBSCRIPTION_SPEND_DETECTION_FAILURE_MESSAGE } from "../../../../../src/protocol/auth/subscription-spend-consent-protocol-types.js"
import type { RuntimeAuthView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import type { FrontendEvent, FrontendMutation, RuntimeQuery } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeModulesView } from "../../../../../src/protocol/runtime/module-protocol-types.js"
import type { StatusView } from "../../../../../src/protocol/session/status-protocol-types.js"
import { encodeAccountFeedLine, type AccountFeedChat, type AccountFeedLine, type AccountFeedProject } from "../../../../../src/protocol/rpc/account-feed.js"
import { moduleProtocolRows } from "../../../../../src/orchestration/module-contract/module-catalog.js"
import { createRuntimeUiPatchSequencer } from "../../../../../src/orchestration/app-service/projections/runtime-ui-patch-sequencer.js"
import type { TerminalFeed } from "../../../../../src/tui/shell/terminal/terminal-chats.js"
import { TerminalShell } from "../../../../../src/tui/shell/terminal/terminal-shell.js"
import { createTerminalProjects, type ProjectConnection, type TerminalProjects } from "../../../../../src/tui/shell/terminal/terminal-projects.js"
import { connectionAt } from "../../../../helpers/directories.js"
import { feedChat } from "../../../../helpers/feed-projects.js"
import { fakeLanes } from "../../../../helpers/fake-lanes.js"
import type { AccountProjects } from "../../../../../src/protocol/client/projects/account-projects-reader.js"
import { refusingLauncher } from "../../../../helpers/launcher-fake.js"
import { recordedDispatch, recordedQuery, runtimeDispatch, runtimeQuery, type DispatchAnswers, type QueryAnswers } from "../../../../helpers/runtime-dispatch.js"
import { catalogRow, fakeAppService } from "../../../../helpers/session-catalog.js"
import { testRender } from "../../../../helpers/tui-render.js"

/** The ids of three projects, whose folders are `rootOf` them. */
export const ALPHA = "alpha-1a2b3c4d"
export const BETA = "beta-1a2b3c4d"
export const GAMMA = "gamma-1a2b3c4d"
export const nameOf = (id: string): string => id.slice(0, id.lastIndexOf("-"))
export const rootOf = (id: string): string => `/scratch/${nameOf(id)}`

type Script<Answers> = { -readonly [Kind in keyof Answers]: Answers[Kind] }

/** A project whose runtime answers its catalog and leaves every other call
 *  open that a test does not script. */
function openedProject(id: string, title: string, root = rootOf(id)) {
  const commands: FrontendMutation[] = []
  const asked: RuntimeQuery["type"][] = []
  /** The times that the person's word about a holder on another system named. */
  const ended: number[] = []
  let released = false
  let auth: RuntimeAuthView | undefined
  let broken = false
  const lanes = fakeLanes()
  const catalog = fakeAppService([catalogRow("same", title)])
  const listeners = new Set<(event: FrontendEvent) => void>()
  const emit = (event: FrontendEvent): void => { for (const listener of listeners) listener(event) }
  catalog.service.subscribe(emit)
  const sequencer = createRuntimeUiPatchSequencer()
  const queries: Script<QueryAnswers> = {
    snapshot: () => catalog.service.query({ type: "snapshot" }),
    sessionDetail: async () => ({ view: null }),
    authStatusSnapshot: () => auth === undefined ? new Promise<never>(() => {}) : { auth, snapshotPosition: 0 },
  }
  const mutations: Script<DispatchAnswers> = { "chat.presence": async () => ({ ok: true }) }
  const connection: ProjectConnection = {
    ...connectionAt(root), id, attachedIdentity: Promise.resolve(undefined),
    attach: { kind: "local", get lane(): "installed" { if (broken) throw new Error(`${title} broke`); return "installed" }, restart: async () => { throw new Error("no restart in this test") }, confirmEnded: async (since) => { ended.push(since) } },
    appService: {
      ...lanes.client,
      subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      query: recordedQuery((request) => asked.push(request.type), runtimeQuery(queries, () => new Promise<never>(() => {}))),
      dispatch: recordedDispatch((command) => commands.push(command), runtimeDispatch(mutations, () => new Promise<never>(() => {}))),
      close: async () => {},
    },
    release: async () => { released = true },
  }
  return { connection, commands, asked, ended, queries, mutations, openLane: () => { lanes.open() }, released: () => released, setSessions: catalog.setSessions, addSession: catalog.add,
    fault: () => { emit({ type: "runtime.health", health: { kind: "faulted", since: 0, cause: "the disk sleeps" } }) },
    /** Refuses the project for a holder on another system that opened it at `since`. */
    heldElsewhere: (since: number) => { emit({ type: "runtime.health", health: { kind: "faulted", since: 0, cause: "open elsewhere", refusal: { kind: "open-on-another-system", since, running: false } } }) },
    publish: (patch: Parameters<typeof sequencer.publish>[0]) => { emit({ type: "patch", patch: sequencer.publish(patch) }) },
    /** Makes the view fail while it draws a fault notice of its runtime. */
    breakView: () => { broken = true; catalog.changeExecutor({ kind: "recovery_failed" }) },
    mend: () => { broken = false; catalog.changeExecutor({ kind: "serving" }) },
    setAuth: (next: RuntimeAuthView) => { auth = next } }
}

export const handed: LaunchState = {
  version: 4,
  front: ALPHA,
  tabs: [{ project: ALPHA, sessionId: "same", title: "Alpha chat" }, { project: BETA, sessionId: "same", title: "Beta chat" }],
  places: [ALPHA, BETA].map((project) => ({
    project, foreground: project === ALPHA ? "same" : null, scroll: {}, disclosure: {}, questionDrafts: {},
    drafts: { same: { text: `${nameOf(project)} draft`, pastes: [], attachments: [], caret: 5 } },
  })),
  modal: { kind: "none" },
}

type OpenedProject = ReturnType<typeof openedProject>

/** Mounts terminals with two open projects, and ends each after its test. */
export function terminals() {
  const rendered: Awaited<ReturnType<typeof testRender>>[] = []
  afterEach(() => { for (const view of rendered.splice(0)) view.renderer.destroy() })
  return async (...options: Parameters<typeof mountTerminal>) => {
    const terminal = await mountTerminal(...options)
    rendered.push(terminal)
    return terminal
  }
}
export type TestTerminal = Awaited<ReturnType<typeof mountTerminal>>

async function mountTerminal(prepare: (projects: { readonly alpha: OpenedProject; readonly beta: OpenedProject }) => void = () => {}, launch: LaunchState = handed, feed?: TerminalFeed, accountProjects?: AccountProjects, dataRoot?: string) {
  const alpha = openedProject(ALPHA, "Alpha chat", dataRoot)
  const beta = openedProject(BETA, "Beta chat")
  /** A project with no tab here, which only the Sessions list connects. */
  const gamma = openedProject(GAMMA, "Gamma chat")
  prepare({ alpha, beta })
  let projects: TerminalProjects | undefined
  const titles: string[] = []
  const written: string[] = []
  let toast: ToastState | undefined
  let connects = 0
  let chordReads = 0
  /** Keeps the terminal's toast, and counts the chords that the shell reads, which every prompt border reads again
   *  when it computes. */
  function Observe(): null {
    toast = useToast()
    const { keymap } = useKeymap()
    const { chordFor } = keymap
    keymap.chordFor = (command) => { chordReads += 1; return chordFor(command) }
    return null
  }
  // Only gamma has no connection of the terminal, which a look would use.
  const lookingFeed: TerminalFeed | undefined = feed && { ...feed, look: () => ({ query: gamma.connection.appService.query, release: async () => {} }) }
  const view = await testRender(() => {
    // The test renderer has no terminal whose title and colors it can write.
    const renderer = useRenderer()
    renderer.setTerminalTitle = (title) => { titles.push(title) }
    renderer.resetTerminalBgColor = () => {}
    projects = createTerminalProjects({ first: alpha.connection, connect: (id) => { connects += 1; return (id === GAMMA ? gamma : beta).connection }, handed: launch })
    return <ToastProvider><TickPoolProvider><ThemeProvider mode="dark" config={projects.config}><KeymapProvider config={projects.config}><QuestionInputProvider><ModalProvider>
      <Observe />
      <TerminalShell projects={projects} feed={lookingFeed} accountProjects={accountProjects} terminalWriter={{ write: (bytes) => { written.push(new TextDecoder().decode(bytes)); return true }, idle: async () => {} }} directories={{ userDataRoot: dataRoot ?? "/scratch/account/.flywheel", accountHome: "/scratch/account" }} appVersion="0.0.0"
        launcher={refusingLauncher} clipboard={{ copy: async () => "clipboard", readImage: async () => null }}
        settingsOperations={{ getFontStatus: () => ({ installed: true, installedFiles: [], missingFiles: [], sourceDir: "/scratch/fonts-source", targetDir: "/scratch/fonts", installable: false }), installBundledFont: async () => { throw new Error("no font install in this test") }, fontInstallSummary: () => "" }} />
    </ModalProvider></QuestionInputProvider></KeymapProvider></ThemeProvider></TickPoolProvider></ToastProvider>
  }, { width: 120, height: 30, kittyKeyboard: true })
  const settle = async (): Promise<void> => {
    for (let round = 0; round < 6; round++) { await Bun.sleep(1); await view.flush() }
  }
  await settle()
  if (projects === undefined || toast === undefined) throw new Error("the terminal did not mount")
  return { ...view, projects, toast, alpha, beta, gamma, titles, settle, connects: () => connects, chordReads: () => chordReads, screen: () => view.captureCharFrame(),
    pages: () => written.filter((sequence) => sequence.includes("]777;")),
    /** The program status as last written. */
    status: () => written.findLast((sequence) => sequence.includes("]7501;")) }
}

/** Clicks the first cell of `label` on the screen. */
export async function click(t: TestTerminal, label: string): Promise<void> {
  const lines = t.screen().split("\n")
  const row = lines.findIndex((line) => line.includes(label))
  await t.mockMouse.click((lines[row] ?? "").indexOf(label), row)
}

/** Waits for a surface whose module loads on first use. */
export async function waitUntil(t: TestTerminal, text: string): Promise<void> {
  // A click leaves its frame in flight, and no capture can read during a frame.
  await t.settle()
  for (let round = 0; round < 200 && !t.screen().includes(text); round++) await t.settle()
  expect(t.screen()).toContain(text)
}

/** How many chats the terminal asked a project to open. */
export const opens = (commands: readonly FrontendMutation[]) => commands.filter((command) => command.type === "chat.open").length

export const NO_PROVIDER: RuntimeAuthView = {
  providers: [{ providerId: "anthropic_api", displayName: "Anthropic API Key", kind: "singleton", source: "unconfigured", expired: false, modelCapable: true, loginMethod: "api-key", statusRank: 0, group: "model", accounts: [] }],
  warnings: [],
  profile: { id: "default", displayName: "Default", source: "default", availableProfiles: [] },
  subscriptionSpendConsent: { kind: "unavailable", profileId: "default", message: SUBSCRIPTION_SPEND_DETECTION_FAILURE_MESSAGE },
}

export const NOTIFICATIONS: RuntimeModulesView = {
  capabilities: ["project-notifications"], moduleIds: ["project-notifications"], descriptorIdentity: "test", modules: moduleProtocolRows(["project-notifications"]),
  warnings: [], requireWorkflowConfirmation: true, workflowsMode: "off", persistentProcesses: { persisted: false, effective: false, forcedByCli: false },
}

export const IDLE: StatusView = {
  activity: "idle", activityStartedAt: null, settledOutputPosition: null, connectionState: "connected", activeSubagentCount: 0, activeBackgroundCommands: [],
  activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [], waitingOnBackgroundWork: false, startedAt: 0, streamingStartedAt: null,
  accumulatedActiveMs: 0, compactionStartedAt: null, replyWaits: [],
}

/** The texts of the prompts that hold the focus, of the mounted ones. */
export function focusedPrompts(root: Renderable): string[] {
  const own = root instanceof TextareaRenderable && root.focused ? [root.plainText] : []
  return [...own, ...root.getChildren().flatMap(focusedPrompts)]
}

export const presence = (commands: readonly FrontendMutation[]) => commands.flatMap((command) => command.type === "chat.presence" ? [command.sessionId ?? "none"] : [])
export const discards = (commands: readonly FrontendMutation[]) => commands.flatMap((command) => command.type === "session.discard_transient" ? [command.sessionId] : [])
export const betaDraft = (t: TestTerminal) => t.projects.capture().find((place) => place.project === BETA)?.drafts.same?.text

/** The account feed of a test, which sends what the service would. */
export function accountFeed() {
  const connections: { readonly send: (...lines: readonly AccountFeedLine[]) => void; readonly end: () => void; readonly signal: AbortSignal }[] = []
  const feed: TerminalFeed = {
    forget: async () => "unknown",
    setProjectColor: async () => {},
    look: () => { throw new Error("the terminal of the test looks at its own projects") },
    connect: (onData, signal) => new Promise((resolve) => {
      signal.addEventListener("abort", () => { resolve() }, { once: true })
      connections.push({ signal, end: resolve, send: (...lines) => { onData(new TextEncoder().encode(lines.map(encodeAccountFeedLine).join(""))) } })
    }),
  }
  return { feed, connections, send: (...lines: readonly AccountFeedLine[]) => { connections.at(-1)?.send(...lines) } }
}
export const feedLine = (id: string, fields: Partial<AccountFeedProject> = {}): AccountFeedLine =>
  ({ kind: "project", project: { id, root: rootOf(id), label: nameOf(id), lastUsedAt: 1, state: { kind: "asleep" }, attended: false, chats: { kind: "listed" }, ...fields } })
export const chatLine = (project: string, id: string, fields: Partial<AccountFeedChat> = {}): AccountFeedLine => ({ kind: "chat", project, chat: feedChat(id, fields) })
/** The whole of a project as a new connection sends it: its chats, then that they are all listed. */
export const whole = (id: string, fields: Partial<AccountFeedProject>, ...chats: readonly AccountFeedLine[]) => [feedLine(id, { ...fields, chats: { kind: "reading" } }), ...chats, feedLine(id, fields)]
