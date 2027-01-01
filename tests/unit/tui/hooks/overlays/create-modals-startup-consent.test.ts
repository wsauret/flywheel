import { currentHeld } from "../../../../helpers/current-held.js"
import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { createRoot, createSignal, type Accessor } from "solid-js"
import type { LauncherScope } from "../../../../../src/infra/process-supervisor.js"
import type { RuntimeClient, RuntimeQuery } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeAuthLoginQuestion, RuntimeAuthView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import { createOverlayLayers, createProjectLayers } from "../../../../../src/tui/components/modal-stack.js"
import { createModalModals, inspectActiveProfileConsent } from "../../../../../src/tui/hooks/overlays/create-modals.js"
import { createLazyController } from "../../../../../src/tui/hooks/overlays/lazy-controller.js"
import { createTerminalChats } from "../../../../../src/tui/shell/terminal/terminal-chats.js"
import { createShellState } from "../../../../../src/tui/hooks/state/shell-state.js"
import { useAutomaticAuth } from "../../../../../src/tui/hooks/overlays/questions/automatic-dialogs.js"
import { useLoginQuestion } from "../../../../../src/tui/hooks/overlays/questions/use-login-question.js"
import { kernelModalControllers } from "../../../../../src/tui/modals/lazy-modal-registry.js"
import { signInPage } from "../../../../../src/tui/terminal-attach.js"
import { testDirectories } from "../../../../helpers/directories.js"
import { fakeLanes } from "../../../../helpers/fake-lanes.js"
import { NO_MODULE_STATUS } from "../../../../helpers/module-status.js"
import { runtimeDispatch, runtimeQuery } from "../../../../helpers/runtime-dispatch.js"
import { onePlace } from "../../../../helpers/terminal-places.js"
import { headerDisplay } from "../../header-fixtures.js"

const accountCorrelationId = "account-correlation"
const originalDialogPolicy = process.env.FLYWHEEL_TEST_SUPPRESS_AUTO_DIALOGS
afterEach(() => {
  mock.restore()
  if (originalDialogPolicy === undefined) delete process.env.FLYWHEEL_TEST_SUPPRESS_AUTO_DIALOGS
  else process.env.FLYWHEEL_TEST_SUPPRESS_AUTO_DIALOGS = originalDialogPolicy
})
const auth: RuntimeAuthView = {
  profile: { id: "default", displayName: "Default", source: "default", availableProfiles: [{ id: "default", displayName: "Default" }] },
  providers: [],
  warnings: [],
  subscriptionSpendConsent: {
    kind: "available",
    profileId: "default",
    usageGeneration: 1,
    authorityIncarnation: "authority",
    authorityRevision: 1,
    accounts: [{
      providerId: "chatgpt",
      providerDisplayName: "ChatGPT",
      accountCorrelationId,
      providerStatus: "ok",
      modes: [{ mode: "prepaid", envelopeId: "subscription", evidence: { kind: "prepaid", availability: "available" }, decision: "unreviewed" }],
    }],
  },
}

/** A runtime query that records each request and answers it with the auth snapshot at position 17, the only query this hook makes. */
function snapshotQuery(record: (request: RuntimeQuery) => void): RuntimeClient["query"] {
  return runtimeQuery({ authStatusSnapshot: async (request) => {
    record(request)
    return { auth, snapshotPosition: 17 }
  } })
}

test("startup asks the paid-use question from the cached consent snapshot without joining auth refresh", async () => {
  const requests: Array<{ kind: "query" | "dispatch"; type: string }> = []
  const opened: unknown[][] = []
  const appService = {
    query: snapshotQuery((request) => { requests.push({ kind: "query", type: request.type }) }),
    dispatch: (request) => {
      requests.push({ kind: "dispatch", type: request.type })
      return new Promise<never>(() => {})
    },
  } satisfies Pick<RuntimeClient, "query" | "dispatch">

  await inspectActiveProfileConsent({
    appService,
    auth: () => auth,
    authScope: () => ({ kind: "session", sessionId: "session-1" }),
    agentState: () => "idle",
    showRefreshFailure: () => {},
    openPaidUseQuestion: async (...args) => { opened.push(args); return true },
  }, false)

  expect(requests).toEqual([{ kind: "query", type: "authStatusSnapshot" }])
  expect(opened).toEqual([[auth, 17, expect.objectContaining({ providerId: "chatgpt", accountCorrelationId })]])
})

test.each(["1", "0"])("automatic profile review preserves refresh with suppression %s", async (flag) => {
  process.env.FLYWHEEL_TEST_SUPPRESS_AUTO_DIALOGS = flag
  const requests: string[] = []
  const opened: unknown[][] = []
  const appService = {
    dispatch: runtimeDispatch({ "auth.refresh": async (request) => { requests.push(request.type); return { ok: true } } }),
    query: snapshotQuery((request) => { requests.push(request.type) }),
  } satisfies Pick<RuntimeClient, "query" | "dispatch">

  await inspectActiveProfileConsent({
    appService, auth: () => auth, authScope: () => ({ kind: "session", sessionId: "session-1" }),
    agentState: () => "idle", showRefreshFailure: () => {},
    openPaidUseQuestion: async (...args) => { opened.push(args); return true },
  }, true, true)

  expect(requests).toEqual(["auth.refresh", "authStatusSnapshot"])
  expect(opened).toEqual(flag === "1" ? [] : [[auth, 17, expect.objectContaining({ providerId: "chatgpt", accountCorrelationId })]])
})

const refuse = async (): Promise<never> => { throw new Error("not reached in this test") }
const launcher: LauncherScope = {
  spawnOwned: () => { throw new Error("no process launch in this test") },
  adoptOwned: () => { throw new Error("no command adoption in this test") },
  open: () => launcher,
  close: async () => ({ settled: true, terminated: 0, remaining: 0 }),
}
const fontStatus = { installed: true, installedFiles: [], missingFiles: [], sourceDir: "/scratch/fonts-source", targetDir: "/scratch/fonts", installable: false }

/** Spies on every kernel controller module load; each spy still loads the real module. */
function spyOnControllerLoads() {
  const isController = (key: string): key is keyof typeof kernelModalControllers => Object.hasOwn(kernelModalControllers, key)
  return Object.fromEntries(Object.keys(kernelModalControllers).filter(isController).map((key) => [key, spyOn(kernelModalControllers, key)]))
}

/** The kernel modals of one project over a shell state whose runtime answers nothing, as at startup. */
function startModals(published: Accessor<RuntimeAuthView | undefined>, inFront: Accessor<boolean> = () => true) {
  const dispatched: string[] = []
  const toasts: string[] = []
  const appService = {
    query: async () => { throw new Error("no runtime query in this test") },
    dispatch: async (request: { readonly type: string }) => { dispatched.push(request.type); throw new Error("no runtime mutation in this test") },
    subscribe: () => () => {},
    ...fakeLanes().client,
  }
  const runtimeConfig = { view: () => undefined, settlePublication: async () => false }
  const { signals, services } = createShellState({ appService, runtimeConfig, now: () => 0, projectRoot: "/scratch/flywheel-test", place: onePlace().place, showToast: ({ message }) => { toasts.push(message) } })
  const modal = createProjectLayers(createOverlayLayers(), inFront).dialog
  // The terminal owns the one Sessions list, and each project opens it.
  const sessionList = createLazyController(kernelModalControllers.sessions, ({ useSessionModal }) => useSessionModal({
    userDataRoot: "/scratch/account",
    modal, keys: { resolve: () => null, closingArrow: () => "left", lastChat: () => {}, nextNeedsYou: () => {} }, now: () => 0, connected: () => new Map(), front: () => ({ project: "/scratch/flywheel-test", sessionId: undefined }), tabs: () => [],
    chats: createTerminalChats({ feed: undefined, connected: () => [], ready: () => false }),
    connections: { client: () => { throw new Error("no connection in this test") }, look: () => undefined, keep: () => {}, release: () => {} },
    openChat: refuse, newChat: refuse, joinWaiting: refuse, openById: refuse, closeChat: refuse, removeTab: () => {}, toastAbout: () => () => {}, showToast: () => {},
    clipboard: { copy: async () => "clipboard", readImage: async () => null },
  }))
  const modals = createModalModals({
    directories: testDirectories(process.cwd()), launcher, clipboard: { copy: async () => "clipboard", readImage: async () => null }, modal, inFront,
    signals: { ...signals, auth: () => currentHeld(published()) }, services, appService,
    activeSessionCount: () => 0, appVersion: "test", currentThemeName: () => "flywheel",
    sessionList, projectsView: undefined,
    settings: services.settings, header: headerDisplay(), runtimeConfig, settingsOperations: { getFontStatus: () => fontStatus, installBundledFont: refuse, fontInstallSummary: () => "" },
    signInPage: signInPage({ kind: "local" }), onPaletteActivate: () => {}, commands: () => [],
    followModuleStatus: () => NO_MODULE_STATUS, moduleSettingsRows: () => [], moduleAgentRows: () => [], activateModuleRow: () => {},
    navigateToProcess: () => {}, openTarget: refuse, openLink: refuse, revealQuestion: refuse,
  })
  return { modal, modals, dispatched, toasts }
}

test("startup loads no kernel modal controller, and the first sessions open loads and creates its controller once", async () => {
  const loadSessions = kernelModalControllers.sessions
  const loads = spyOnControllerLoads()
  let created = 0
  loads.sessions?.mockImplementation(async () => {
    const loaded = await loadSessions()
    return { ...loaded, useSessionModal: (...args: Parameters<typeof loaded.useSessionModal>) => { created += 1; return loaded.useSessionModal(...args) } }
  })
  await createRoot(async (dispose) => {
    const { modal, modals } = startModals(() => undefined)
    expect(Object.values(loads).map((load) => load.mock.calls.length)).toEqual(Object.keys(loads).map(() => 0))

    await modals.openSessionsModal()
    await modals.openSessionsModal()

    expect(created).toBe(1)
    expect(Object.entries(loads).filter(([, load]) => load.mock.calls.length > 0).map(([key, load]) => [key, load.mock.calls.length])).toEqual([["sessions", 1]])
    expect(modal.stack).toHaveLength(1)
    expect(modals.opening()).toBe(false)
    dispose()
  })
})

test("a first open whose controller still loads does not present after a later open or a withdrawn command", async () => {
  const loadSessions = kernelModalControllers.sessions
  const loads = spyOnControllerLoads()
  await createRoot(async (dispose) => {
    const { modal, modals } = startModals(() => undefined)
    const sessionsGate = Promise.withResolvers<void>()
    loads.sessions?.mockImplementation(async () => { await sessionsGate.promise; return loadSessions() })

    // The person asks for Sessions, then for the shortcuts while Sessions still loads.
    const overtaken = modals.surfaces.sessions({})
    await modals.surfaces["keyboard-shortcuts"]({})
    sessionsGate.resolve()
    await overtaken
    // Of the two, only the sessions modal records a route.
    expect(modal.stack.map((entry) => entry.route === undefined ? "shortcuts" : "sessions")).toEqual(["shortcuts"])

    // A command whose presentation is withdrawn while its controller loads opens nothing.
    modal.clear()
    let current = true
    const withdrawn = modals.surfaces.status({ isCurrent: () => current })
    current = false
    await withdrawn
    expect(modal.stack).toHaveLength(0)
    expect(modals.opening()).toBe(false)
    dispose()
  })
})

test("a terminal on another machine says where its projects are, and opens no Projects view", async () => {
  await createRoot(async (dispose) => {
    const { modal, modals, toasts } = startModals(() => undefined)
    await modals.surfaces.projects({})
    expect(toasts).toEqual(["This project is on another machine. Open Projects in a terminal there."])
    expect(modal.stack).toHaveLength(0)
    dispose()
  })
})

test("Available models opens provider setup without asking the outstanding paid-use question", async () => {
  const loadAuth = kernelModalControllers.auth
  const loads = spyOnControllerLoads()
  const views: Array<() => { readonly kind: string }> = []
  loads.auth?.mockImplementation(async () => {
    const loaded = await loadAuth()
    return { ...loaded, useAuthModal: (...args: Parameters<typeof loaded.useAuthModal>) => {
      const controller = loaded.useAuthModal(...args)
      views.push(controller.authView)
      return controller
    } }
  })
  await createRoot(async (dispose) => {
    const { modal, modals } = startModals(() => auth)
    await modals.surfaces["provider-models"]({})
    expect(views.map((view) => view().kind)).toEqual(["model-accounts"])
    modal.input({ name: "return" })
    expect(views.map((view) => view().kind)).toEqual(["list"])
    expect(modal.stack).toHaveLength(2)
    modal.input({ name: "left" })
    expect(modal.stack).toHaveLength(1)
    dispose()
  })
})

const question: RuntimeAuthLoginQuestion = { questionId: "episode", providerId: "claude_agent_sdk", instanceId: "account", profileId: "default", profileDisplayName: "Default", providerDisplayName: "Anthropic Subscription", accountDisplayName: "personal@example.com" }

test("an automatic login question still opens at startup through the lazily loaded auth controller", async () => {
  process.env.FLYWHEEL_TEST_SUPPRESS_AUTO_DIALOGS = "0"
  const loadAuth = kernelModalControllers.auth
  const loads = spyOnControllerLoads()
  const authViews: Array<() => { readonly kind: string }> = []
  const authCreated = Promise.withResolvers<void>()
  loads.auth?.mockImplementation(async () => {
    const loaded = await loadAuth()
    return { ...loaded, useAuthModal: (...args: Parameters<typeof loaded.useAuthModal>) => {
      const controller = loaded.useAuthModal(...args)
      authViews.push(controller.authView)
      authCreated.resolve()
      return controller
    } }
  })
  await createRoot(async (dispose) => {
    const [published] = createSignal<RuntimeAuthView | undefined>({ ...auth, loginQuestions: [question] })
    const { modal, modals } = startModals(published)
    const undelivered: string[] = []
    useLoginQuestion({ auth: published, overlayOpen: () => modal.stack.length > 0 || modals.opening(), open: (questionId, onUndelivered) => modals.openLoginQuestion(questionId, () => { undelivered.push(questionId); onUndelivered() }) })

    await Promise.resolve()
    // While the controller loads, the screen counts as occupied for the other automatic questions.
    expect(modals.opening()).toBe(true)
    await authCreated.promise
    await Bun.sleep(0)

    expect(undelivered).toEqual([])
    expect(loads.auth?.mock.calls).toHaveLength(1)
    expect(authViews.map((view) => view().kind)).toEqual(["login-question"])
    // The settings root sits under the question, so the left arrow returns there.
    expect(modal.stack).toHaveLength(2)
    dispose()
  })
})

type Modals = ReturnType<typeof startModals>["modals"]

test.each([
  { name: "sign-in", published: auth, shown: "list", ask: (modals: Modals, overlayOpen: () => boolean) => { useAutomaticAuth({ auth: () => auth, overlayOpen, open: modals.openAuthModal }) } },
  { name: "refused-login", published: { ...auth, loginQuestions: [question] }, shown: "login-question", ask: (modals: Modals, overlayOpen: () => boolean) => { useLoginQuestion({ auth: () => ({ ...auth, loginQuestions: [question] }), overlayOpen, open: modals.openLoginQuestion }) } },
])("the $name question of a project that left the front while its controller loaded opens once on the return", async ({ published, shown, ask }) => {
  process.env.FLYWHEEL_TEST_SUPPRESS_AUTO_DIALOGS = "0"
  const loadAuth = kernelModalControllers.auth
  const loads = spyOnControllerLoads()
  const gate = Promise.withResolvers<void>()
  const views: Array<() => { readonly kind: string }> = []
  loads.auth?.mockImplementation(async () => {
    const loaded = await loadAuth()
    await gate.promise
    return { ...loaded, useAuthModal: (...args: Parameters<typeof loaded.useAuthModal>) => {
      const controller = loaded.useAuthModal(...args)
      views.push(controller.authView)
      return controller
    } }
  })
  await createRoot(async (dispose) => {
    const [inFront, setInFront] = createSignal(true)
    const { modal, modals, dispatched } = startModals(() => published, inFront)
    ask(modals, () => !inFront() || modal.stack.length > 0 || modals.opening())
    await Promise.resolve()
    expect(modals.opening()).toBe(true)

    setInFront(false)
    gate.resolve()
    while (modals.opening()) await Bun.sleep(0)
    await Bun.sleep(0)
    expect(views).toHaveLength(1)

    setInFront(true)
    expect(modal.stack).toHaveLength(2)
    expect(views.map((view) => view().kind)).toEqual([shown])
    // Nothing declined the question before the person saw it.
    expect(dispatched).toEqual([])

    // The person has seen the question now, so another visit does not repeat it.
    modal.clear()
    setInFront(false)
    setInFront(true)
    expect(modal.stack).toHaveLength(0)
    dispose()
  })
})
