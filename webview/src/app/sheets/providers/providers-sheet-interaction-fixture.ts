import { currentHeld } from "../../../../../tests/helpers/current-held.js"
import { createComponent, createRoot, createSignal } from "solid-js"
import { Redacted } from "effect"

import type { FrontendMutation, MutationResult } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { AuthProviderStatus, RuntimeAuthLoginQuestion, RuntimeAuthProfileView, RuntimeAuthView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import type { RuntimeAuthLoginPrompt, RuntimeAuthLoginResult } from "../../../../../src/protocol/auth/auth-login-protocol-types.js"
import type { SheetFocus } from "../../../../../src/protocol/client/host/host-contract.js"
import { PromptDialog } from "../../dialogs/dialogs.js"
import type { ConfirmRequest, PromptRequest, WebSheetFocus } from "../../client-context.js"
import type { InlineSettingAction } from "../../../client/settings-actions.js"
import { fakeClient, fakeClientActions, fakeViewState } from "../../client-context-fixture.js"
import { fakeRuntimeConnection } from "../../../test-support/runtime-connection-fixture.js"
import { ProvidersSheet } from "./providers-sheet.js"
import { ProfilesSheet } from "./profiles-sheet.js"
import type { RuntimeAuthProfileDeletionPreview, RuntimeAuthProfileMutationResult } from "../../../../../src/protocol/auth/auth-profile-selection-protocol-types.js"
import type { SubscriptionSpendConsentMutationResult, SubscriptionSpendConsentView } from "../../../../../src/protocol/auth/subscription-spend-consent-protocol-types.js"
import { createElement, insert, nodes, textContent, type FixtureEvent } from "../../../test-support/render-ownership-host-fixture.js"
import { actionOwner } from "../../tests/action-owner-fixture.js"
import { BROWSER_LOGIN_COPY } from "../../../../../src/protocol/client/auth/provider-account-copy.js"

const provider: AuthProviderStatus = {
  providerId: "chatgpt",
  kind: "subscription",
  source: "unconfigured",
  expired: false,
  modelCapable: true,
  loginMethod: "browser-auth",
  statusRank: 0,
  group: "model",
  accounts: [],
  displayName: "ChatGPT",
}

const initialAuth: RuntimeAuthView = {
  providers: [provider],
  warnings: [],
  profile: { id: "personal", displayName: "Personal", source: "default", availableProfiles: [] },
  subscriptionSpendConsent: { kind: "unavailable", profileId: "personal", message: "Flywheel could not read this profile's paid-use settings. Paid use is off until it can." },
}

const tick = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
}

const DEVICE_CODE_URL = "https://accounts.x.ai/oauth2/device?user_code=ABCD-1234"

export function mountProfileDeletion(preview: RuntimeAuthProfileDeletionPreview, options: {
  readonly profile?: RuntimeAuthProfileView
  readonly defaults?: RuntimeAuthProfileView
  readonly sessionId?: string
  readonly focus?: WebSheetFocus
  readonly dispatch?: (mutation: FrontendMutation) => Promise<RuntimeAuthProfileMutationResult>
} = {}) {
  return createRoot((dispose) => {
    const root = createElement("root")
    const mutations: FrontendMutation[] = []
    const reports: { severity: "info" | "warning"; message: string }[] = []
    const reported = Promise.withResolvers<void>()
    let fail = false
    let previewFailure = false
    const [profile, setProfile] = createSignal<RuntimeAuthProfileView>(options.profile ?? { ...initialAuth.profile, ...preview.source, availableProfiles: [preview.source] })
    const settings: InlineSettingAction[] = []
    const [prompt, setPrompt] = createSignal<{ request: PromptRequest; resolve: (value: string | undefined) => void }>()
    Reflect.set(globalThis, "__flywheelProvidersSheetTestClient", {
      state: () => ({
        sessionId: options.sessionId,
        sessions: [], children: [],
        authStatus: currentHeld({ snapshotPosition: 1, auth: { ...initialAuth, profile: profile() } }),
        defaultAuthStatus: { kind: "ready", value: { snapshotPosition: 1, auth: { ...initialAuth, profile: options.defaults ?? profile() } } },
      }),
      connection: {
        onLane: () => () => {},
        query: async () => {
          if (previewFailure) throw new Error("preview unavailable")
          return preview
        },
        dispatch: async (mutation: FrontendMutation): Promise<RuntimeAuthProfileMutationResult> => {
          mutations.push(mutation)
          await Promise.resolve()
          if (options.dispatch) return options.dispatch(mutation)
          if (fail) return { ok: false, error: "cleanup failed" }
          return { id: preview.source.id }
        },
      },
      prompt: (request: PromptRequest) => new Promise<string | undefined>(resolve => { setPrompt({ request, resolve }) }),
      report: (severity: "info" | "warning", message: string) => { reports.push({ severity, message }); reported.resolve() },
      closeSheet() {},
      sheetFocus: () => options.focus,
      actions: { ...actionOwner(), applySetting: async (action: InlineSettingAction) => { settings.push(action); return { kind: "applied" } } },
    })
    insert(root, createComponent(ProfilesSheet, {}))
    const dialogs = createElement("div")
    insert(root, dialogs)
    insert(dialogs, () => {
      const pending = prompt()
      return pending && createComponent(PromptDialog, { request: pending.request, onSettle: value => { pending.resolve(value); setPrompt(undefined) } })
    })
    const button = (label: string) => {
      const found = nodes(root).find((node) => node.tag === "button" && textContent(node).startsWith(label))
      if (!found) throw new Error(`Missing ${label}`)
      return found
    }
    return {
      dispose: () => { dispose(); Reflect.deleteProperty(globalThis, "__flywheelProvidersSheetTestClient") },
      ready: tick,
      settings: () => settings,
      text: () => textContent(root),
      buttonLabels: () => nodes(root).filter(node => node.tag === "button").map(textContent),
      mutations: () => mutations,
      reports: () => reports,
      elements: () => nodes(root),
      reported: reported.promise,
      fail: (value: boolean) => { fail = value },
      failPreview: (value: boolean) => { previewFailure = value },
      retireSource: () => setProfile({ ...profile(), id: "survivor", displayName: "Survivor", availableProfiles: [] }),
      disabled: (label: string) => button(label).properties.disabled === true || button(label).properties["aria-disabled"] === true,
      focused: (label: string) => button(label).properties.focused === true,
      /** Focus leaves the button, as when the person moves to another control. */
      blur: (label: string) => { button(label).properties.focused = false },
      click: (label: string) => {
        const handler = button(label).properties.onClick
        if (typeof handler === "function") handler({})
      },
      choose: (value: string) => {
        const handler = nodes(root).find((node) => node.tag === "select")?.properties.onChange
        if (typeof handler !== "function") throw new TypeError("Missing choice")
        handler({ currentTarget: { value } })
      },
    }
  })
}

/** Mounts the real shared Authentication sheet against an in-memory Solid host.
 *  Pass `deviceCode` to answer the login with a device-code step; its `userCode` is optional as on the wire.
 *  Its `held` keeps the answer to a pre-flight question waiting until it resolves.
 *  Pass `prompt` to answer the login first with that pre-flight question. */
export function mountProviderBrowserLogin(deviceCode?: { readonly userCode?: string; readonly held?: Promise<void> }, providers?: readonly AuthProviderStatus[], recovery?: {
  readonly question: RuntimeAuthLoginQuestion
  readonly response?: Promise<RuntimeAuthLoginResult>
  readonly manualResponse?: Promise<RuntimeAuthLoginResult>
}, prompt?: RuntimeAuthLoginPrompt, paidUse?: {
  readonly consent: SubscriptionSpendConsentView
  readonly response: () => Promise<SubscriptionSpendConsentMutationResult>
}, renameResponse?: () => Promise<MutationResult<Extract<FrontendMutation, { readonly type: "auth.account.rename" }>>>, server?: {
  readonly suggestion: string | null
  /** Gets the key unwrapped, because only the module that wrapped it can read it. */
  readonly add: (address: string, key: string | undefined) => MutationResult<Extract<FrontendMutation, { readonly type: "auth.server.add" }>> | Promise<MutationResult<Extract<FrontendMutation, { readonly type: "auth.server.add" }>>>
}) {
  return createRoot((disposeRoot) => {
    const root = createElement("root")
    const [auth, setAuth] = createSignal<RuntimeAuthView>({ ...initialAuth, ...(providers === undefined ? {} : { providers }), ...(paidUse === undefined ? {} : { subscriptionSpendConsent: paidUse.consent }) })
    const [defaults, setDefaults] = createSignal<RuntimeAuthView>()
    const [focus, setFocus] = createSignal<SheetFocus | undefined>(recovery && !recovery.manualResponse ? { kind: "reconnect-account", question: recovery.question } : providers === undefined ? { kind: "connect-provider", providerId: "chatgpt" } : undefined)
    const mutations: FrontendMutation[] = []
    const opened: string[] = []
    const reports: { readonly severity: "info" | "warning"; readonly message: string }[] = []
    const completionInputs: string[] = []
    const confirmations: ConfirmRequest[] = []
    const retried: string[] = []
    const sheets: unknown[] = []
    const actions = fakeClientActions()
    let consentAction: Promise<boolean> | undefined
    const run: typeof actions.run = (key, work, onFailure) => {
      const pending = actions.run(key, work, onFailure)
      if (key.startsWith("provider-consent")) consentAction = pending
      return pending
    }
    const deviceCodeStep = (code: { readonly userCode?: string }): RuntimeAuthLoginResult => ({
      kind: "device_code", operationId: "device-operation", providerId: "chatgpt", verificationUri: DEVICE_CODE_URL, ...(code.userCode === undefined ? {} : { userCode: code.userCode }),
    })
    const idle = fakeViewState()
    const client = fakeClient({
      state: () => {
        const current = defaults()
        return { ...idle, sessionId: "chat", authStatus: currentHeld({ snapshotPosition: 1, auth: auth() }),
          ...(current === undefined ? {} : { defaultAuthStatus: { kind: "ready", value: { snapshotPosition: 2, auth: current } } }) }
      },
      openSheet: (...args) => { sheets.push(args) },
      sheetFocus: focus,
      confirm: async (request) => { confirmations.push(request); return true },
      connection: fakeRuntimeConnection({
        queries: { serverSuggestion: async () => ({ address: server?.suggestion ?? null }) },
        onDispatch: (mutation) => { mutations.push(mutation) },
        mutations: {
          "subscription_spend_consent.save": () => {
            if (!paidUse) throw new Error("Unexpected mutation: subscription_spend_consent.save")
            return paidUse.response()
          },
          "auth.login.cancel": () => ({ ok: true }),
          "auth.login": (mutation) => {
            if (mutation.providerId === "openai_api") return mutation.apiKey
              ? { kind: "completed", providerId: mutation.providerId }
              : { kind: "needs_key", providerId: mutation.providerId, displayName: "OpenAI" }
            if (!mutation.loginQuestionId && recovery?.manualResponse) return recovery.manualResponse
            if (recovery?.response) return recovery.response
            if (prompt !== undefined) return { kind: "prompt", operationId: "device-operation", providerId: "chatgpt", prompt }
            if (deviceCode !== undefined) return deviceCodeStep(deviceCode)
            return { kind: "browser", operationId: "browser-operation", providerId: "chatgpt", authorizeUri: "https://provider.example/authorize" }
          },
          "auth.account.disconnect": () => ({ ok: true }),
          "auth.refresh": () => ({ ok: true }),
          "auth.server.add": (mutation) => server?.add(mutation.address, mutation.apiKey === undefined ? undefined : Redacted.value(mutation.apiKey)) ?? { ok: false, error: "Unexpected mutation: auth.server.add" },
          "auth.server.remove": () => ({ ok: true }),
          "auth.account.rename": () => renameResponse ? renameResponse() : { ok: true },
          "auth.login.answer": async (mutation) => {
            if (mutation.answer === "confirm") return { kind: "completed", providerId: "chatgpt" }
            await deviceCode?.held
            if (deviceCode !== undefined) return deviceCodeStep(deviceCode)
            throw new Error("Unexpected mutation: auth.login.answer")
          },
          "auth.login.complete": (mutation) => {
            completionInputs.push(Redacted.value(mutation.input))
            return { ok: true }
          },
        },
      }),
      actions: { ...actions, run, canOpenExternal: true, openExternal: (url) => { opened.push(url) } },
      report: (severity, message) => { reports.push({ severity, message }) },
      retryLoginQuestion: (id) => { retried.push(id) },
    })
    Reflect.set(globalThis, "__flywheelProvidersSheetTestClient", client)
    insert(root, createComponent(ProvidersSheet, {}))

    const find = (tag: string, label?: string) => {
      const found = nodes(root).find((node) => node.tag === tag && (label === undefined || node.properties["aria-label"] === label))
      if (found === undefined) throw new Error(`Missing ${tag}${label === undefined ? "" : ` ${label}`}`)
      return found
    }
    const finishButton = () => {
      const found = nodes(root).find((node) => node.tag === "button" && textContent(node) === "Finish login")
      if (found === undefined) throw new Error("Missing Finish login button")
      return found
    }
    const invoke = (node: ReturnType<typeof find>, property: string, event: FixtureEvent): void => {
      const handler = node.properties[property]
      if (typeof handler !== "function") throw new TypeError(`Missing ${property} handler`)
      handler(event)
    }

    return {
      dispose(): void {
        disposeRoot()
        Reflect.deleteProperty(globalThis, "__flywheelProvidersSheetTestClient")
      },
      ready: tick,
      publishDefaults: (rows: readonly AuthProviderStatus[], subscriptionSpendConsent: SubscriptionSpendConsentView) =>
        setDefaults({ ...initialAuth, profile: { ...initialAuth.profile, id: "work", displayName: "Work" }, providers: rows, subscriptionSpendConsent }),
      publishProviders: (rows: readonly AuthProviderStatus[]) => setAuth(current => ({ ...current, providers: rows })),
      switchToEmptyProfile: (rows?: readonly AuthProviderStatus[]) => setAuth((current) => ({
        ...current,
        profile: { ...current.profile, id: "work", displayName: "Work" },
        providers: rows ?? current.providers.map((entry) => ({ ...entry, accounts: [] })),
      })),
      consentSettled: async () => { await consentAction },
      publishFileAttention: (fileAttention: NonNullable<RuntimeAuthView["fileAttention"]>) => setAuth((current) => ({ ...current, fileAttention })),
      publishConsent: (consent: SubscriptionSpendConsentView) => setAuth((current) => ({ ...current, subscriptionSpendConsent: consent })),
      checkboxes: () => nodes(root).filter((node) => node.tag === "input" && node.properties.type === "checkbox"),
      tickMode(index: number, checked: boolean): boolean {
        const input = nodes(root).filter((node) => node.tag === "input" && node.properties.type === "checkbox")[index]
        if (!input) throw new Error(`Missing checkbox ${index}`)
        const currentTarget = { checked }
        invoke(input, "onChange", { currentTarget })
        return currentTarget.checked
      },
      focus: setFocus,
      async settleSuccess(): Promise<void> {
        setAuth((current) => ({ ...current, settlement: { kind: "completed", operationId: "browser-operation", providerId: "chatgpt" } }))
        await tick()
      },
      text: () => textContent(root),
      buttonLabels: () => nodes(root).filter((node) => node.tag === "button").map(textContent),
      /** The class of the button labelled `label`, which states whether it is the step's primary action. */
      buttonClass: (label: string) => nodes(root).find((node) => node.tag === "button" && textContent(node) === label)?.properties.class,
      cards: () => nodes(root).filter((node) => node.tag === "section" && node.properties.class === "provider-card").map((node) => ({
        text: textContent(node),
        buttons: nodes(node).filter((child) => child.tag === "button").map(textContent),
      })),
      sheets: () => sheets,
      clickButton(label: string, index = 0): void {
        const found = nodes(root).filter((node) => node.tag === "button" && textContent(node) === label)[index]
        if (found === undefined) throw new Error(`Missing ${label} button`)
        invoke(found, "onClick", {})
      },
      opened: () => opened,
      reports: () => reports,
      elements: () => nodes(root),
      mutations: () => mutations,
      confirmations: () => confirmations,
      retried: () => retried,
      completionInputs: () => completionInputs,
      inputLabel: () => find("input", BROWSER_LOGIN_COPY.placeholder).properties["aria-label"],
      finishDisabled: () => finishButton().properties["aria-disabled"] === true,
      /** Types into the field of the login's pre-flight question, which is labelled by the question. */
      typePromptAnswer(value: string): void {
        invoke(find("input", prompt?.message), "onInput", { currentTarget: { value } })
      },
      /** Types into the address field of Add server. */
      typeServerAddress(value: string): void {
        invoke(find("input", "Server address"), "onInput", { currentTarget: { value } })
      },
      serverAddress: () => find("input", "Server address").properties.value,
      field: (label: string) => find("input", label),
      buttonDisabled: (label: string) => nodes(root).find((node) => node.tag === "button" && textContent(node) === label)?.properties.disabled === true,
      typeCompletion(value: string): void {
        invoke(find("input", BROWSER_LOGIN_COPY.placeholder), "onInput", { currentTarget: { value } })
      },
      typeKey(value: string): void {
        invoke(find("input", "API key"), "onInput", { currentTarget: { value } })
      },
      submit(): void {
        invoke(find("form"), "onSubmit", { preventDefault() {} })
      },
      /** The name rows of the connected providers and their accounts, in the order shown. */
      rows: () => nodes(root).filter((node) => String(node.properties.class).split(" ").includes("provider-row")),
      /** The button that opens the details of the provider or account whose text starts with `name`. */
      row: (name: string) => nodes(root).find((node) => node.tag === "button" && node.properties["aria-expanded"] !== undefined && textContent(node).startsWith(name)),
      /** The rendered card for one provider, by its display name. */
      card: (name: string) => nodes(root).find((node) => node.tag === "section" && node.properties.class === "provider-card" && textContent(node).startsWith(name)),
      /** Publishes an equal auth view built from new objects, as each runtime snapshot is. */
      async republishAuth(): Promise<void> {
        setAuth((current) => structuredClone(current))
        await tick()
      },
      /** Publishes the question that the runtime asks after sign-in, before it stores the account. */
      async ask(message: string): Promise<void> {
        setAuth((current) => ({ ...current, confirmation: { kind: "confirmation", operationId: "browser-operation", providerId: "chatgpt", message } }))
        await tick()
      },
      /** Publishes why the runtime refused what the person entered, while the login still waits. */
      async refuse(message: string, attempt: number): Promise<void> {
        setAuth((current) => ({ ...current, inputRefusal: { kind: "input-refused", operationId: "browser-operation", providerId: "chatgpt", message, attempt } }))
        await tick()
      },
      /** Publishes the view without the notice of a login, as every publication after that notice is. */
      async publishNoNotice(): Promise<void> {
        setAuth(({ inputRefusal: _said, ...current }) => ({ ...current }))
        await tick()
      },
      /** Ends the login with a failure; `refused` marks a rule that refused the account, whose message is complete. */
      async settleFailure(message: string, refused?: true): Promise<void> {
        setAuth((current) => ({ ...current, settlement: { kind: "failed", operationId: "browser-operation", providerId: "chatgpt", message, ...(refused === undefined ? {} : { refused }) } }))
        await tick()
      },
    }
  })
}
