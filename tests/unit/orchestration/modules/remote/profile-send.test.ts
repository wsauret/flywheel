import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Redacted } from "effect"
import { join } from "node:path"

import { AuthProfileManager } from "../../../../../src/orchestration/auth/auth-profile-manager.js"
import { readProfile, runProfileSend, sendNamedProfile } from "../../../../../src/orchestration/modules/remote/cli/profile-send.js"
import { sendProfile, type ProfileProvider, type SendTerminal } from "../../../../../src/orchestration/modules/remote/terminal/profile-send.js"
import * as terminalRemote from "../../../../../src/orchestration/modules/remote/terminal/terminal-remote.js"
import { openTerminalDeviceStore, openTerminalRelayClient } from "../../../../../src/orchestration/modules/remote/terminal/terminal-device-store.js"
import type { AuthProviderStatus, RuntimeAuthView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import { SUBSCRIPTION_SPEND_DETECTION_FAILURE_MESSAGE } from "../../../../../src/protocol/auth/subscription-spend-consent-protocol-types.js"
import * as channel from "../../../../../src/protocol/modules/remote/relay-channel.js"
import { machinePlacementId } from "../../../../../src/protocol/modules/remote/project-creation.js"
import type { FrontendEvent, FrontendMutation } from "../../../../../src/protocol/runtime/app-service-types.js"
import { RUNTIME_PROTOCOL_VERSION } from "../../../../../src/protocol/runtime-liveness.js"
import { browserLoginPage } from "../../../../helpers/browser-login-return.js"
import { temporaryDirectories, projectFolders } from "../../../../helpers/directories.js"
import { recordedDispatch, runtimeDispatch, runtimeQuery } from "../../../../helpers/runtime-dispatch.js"

/** A terminal sends one of its auth profiles to a paired machine through a
 *  project runtime there (PI-REMOTE-036, PI-REMOTE-038). The runtime is a fake that answers
 *  the auth reads and mutations as a project runtime does. */

const temporary = temporaryDirectories()
const AUTHORIZE = "https://auth.example.test/authorize"

function provider(providerId: string, displayName: string, accounts: number): AuthProviderStatus {
  return {
    providerId, displayName, kind: "subscription", source: accounts === 0 ? "unconfigured" : "oauth", expired: false, modelCapable: true,
    loginMethod: "browser-auth", statusRank: 0, group: "model",
    accounts: Array.from({ length: accounts }, (_, index) => ({ instanceId: `${providerId}-${index}`, accountCorrelationId: `c-${index}`, identity: "me", displayLabel: "me", expired: false, source: "oauth" as const })),
  }
}

/** A project runtime of the paired machine, with the profiles `profiles` and
 *  the providers of the profile it shows. `bound` names a profile that the
 *  project is bound to, which its defaults view then shows. */
function fakeRuntime(options: { readonly profiles: readonly { readonly id: string; readonly displayName: string }[]; readonly providers: readonly AuthProviderStatus[]; readonly bound?: string; readonly models?: readonly { readonly modelId: string; readonly checked: boolean }[]; readonly manualProviders?: readonly string[]; readonly authorizeUri?: string; readonly refusedToken?: string; readonly deviceCodeConfirmation?: string; readonly rejectDefault?: (revision: number) => string | undefined }) {
  const profiles = [...options.profiles]
  let providers = options.providers
  let selected = "default"
  let eligibilityRevision = 1
  const sent: FrontendMutation[] = []
  const listeners = new Set<(event: FrontendEvent) => void>()
  const view = (): RuntimeAuthView => {
    const shown = profiles.find(({ id }) => id === (options.bound ?? selected)) ?? { id: selected, displayName: selected }
    return {
      providers, warnings: [],
      profile: { ...shown, source: options.bound === undefined ? "sticky" : "project", availableProfiles: profiles },
      subscriptionSpendConsent: { kind: "unavailable", profileId: shown.id, message: SUBSCRIPTION_SPEND_DETECTION_FAILURE_MESSAGE },
    }
  }
  const publish = (auth: RuntimeAuthView): void => {
    for (const listener of listeners) listener({ type: "patch", patch: { cursor: { scope: "workspace", domain: "auth" }, position: 1, prevPosition: 0, payload: { kind: "auth.changed", auth } } })
  }
  const runtime: Parameters<typeof sendProfile>[0] = {
    query: runtimeQuery({
      authStatusSnapshot: () => ({ snapshotPosition: 0, auth: view() }),
      "provider_models.query": ({ profileId, target }) => ({
        profileId, target, eligibilityRevision, providerDisplayName: target.providerId,
        autoEnableNewModels: !options.manualProviders?.includes(target.providerId),
        catalog: { kind: "available", provenance: "static", liveOutcome: "valid" },
        rows: (options.models ?? []).map((row) => ({ ...row, optInAvailable: true, configured: true })),
      }),
    }),
    dispatch: recordedDispatch((mutation) => { sent.push(mutation) }, runtimeDispatch({
      "auth.profile.create": ({ displayName }) => {
        profiles.push({ id: "work", displayName })
        selected = "work"
        return { id: "work" }
      },
      "auth.profile.select": ({ id }) => {
        selected = id
        return { id }
      },
      "auth.login": ({ providerId, apiKey }) => {
        if (apiKey !== undefined) return { kind: "completed", providerId }
        const operationId = `op-${providerId}`
        const message = options.deviceCodeConfirmation
        if (message === undefined) return { kind: "browser", operationId, providerId, authorizeUri: options.authorizeUri ?? AUTHORIZE, ...(options.refusedToken === undefined ? {} : { token: { prefix: "made-up-", hint: "Paste a made-up token instead." } }) }
        // The account the person signed in with replaces another one, which the flow asks about first.
        queueMicrotask(() => publish({ ...view(), confirmation: { kind: "confirmation", operationId, providerId, message } }))
        return { kind: "device_code", operationId, providerId, userCode: "ABCD-1234", verificationUri: AUTHORIZE }
      },
      "auth.login.complete": ({ operationId, input }) => {
        if (Redacted.value(input) === options.refusedToken) {
          queueMicrotask(() => publish({ ...view(), inputRefusal: { kind: "input-refused", operationId, providerId: "chatgpt", message: "The token was refused.", attempt: 1 } }))
          return { ok: true }
        }
        providers = providers.map((status) => status.providerId === "chatgpt" ? provider("chatgpt", "ChatGPT", status.accounts.length + 1) : status)
        queueMicrotask(() => publish({ ...view(), settlement: { kind: "completed", operationId, providerId: "chatgpt" } }))
        return { ok: true }
      },
      "auth.login.answer": ({ providerId }) => ({ kind: "completed", providerId }),
      "auth.login.cancel": () => ({ ok: true }),
      "provider_models.set_auto_enable": ({ queriedProfileId, queriedEligibilityRevision, target, enabled }) => {
        const refusal = options.rejectDefault?.(queriedEligibilityRevision)
        if (refusal !== undefined) {
          eligibilityRevision += 1
          throw new Error(refusal)
        }
        return { profileId: queriedProfileId, eligibilityRevision: 7, target, autoEnableNewModels: enabled }
      },
      "provider_model.set": ({ queriedProfileId, queriedEligibilityRevision, target, modelId, checked }) => ({
        profileId: queriedProfileId, eligibilityRevision: queriedEligibilityRevision + 1, target,
        row: { modelId, checked, optInAvailable: true, configured: true },
      }),
    })),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return { runtime, sent }
}

function terminal(answers: readonly string[] = [], interactive = true) {
  const printed: string[] = []
  const opened: string[] = []
  const pending = [...answers]
  const io: SendTerminal = {
    interactive,
    print: (line) => { printed.push(line) },
    prompt: async (question) => {
      printed.push(question)
      return pending.shift() ?? ""
    },
    openUrl: async (url) => {
      opened.push(url)
      return true
    },
  }
  return { io, printed, opened }
}

const keys = (...values: string[]): ProfileProvider["credential"] => ({ kind: "keys", keys: values.map((value) => Redacted.make(value)) })
const noModels = { kind: "read", manualProviders: new Set<string>(), providers: new Map() } as const

describe("sending a profile to a paired machine", () => {
  test("creates the same-named profile as the machine's default and copies each API key into it, printing no key", async () => {
    const remote = fakeRuntime({ profiles: [{ id: "default", displayName: "Default" }], providers: [] })
    const { io, printed } = terminal()
    const providers: ProfileProvider[] = [
      { providerId: "openai", displayName: "OpenAI", credential: keys("sk-secret-one") },
      { providerId: "exa", displayName: "Exa", credential: keys("exa-secret-two") },
      { providerId: "fireworks", displayName: "Fireworks", credential: { kind: "command" } },
      { providerId: "groq", displayName: "Groq", credential: { kind: "variable", name: "CORP_KEY" } },
    ]
    const ok = await sendProfile(remote.runtime, { displayName: "Work", providers, models: noModels }, { machine: "box", project: "tool" }, io)
    expect(printed).toEqual([
      "Work is now the default profile on box.",
      "OpenAI: copied",
      "Exa: copied",
      "Fireworks: skipped: its key is a command that runs on this machine",
      "Groq: skipped: its key is the variable $CORP_KEY of this machine; to use a variable there, log in on box and enter its name",
    ])
    expect(ok).toBe(false)
    expect(remote.sent[0]).toEqual({ type: "auth.profile.create", scope: { kind: "defaults" }, displayName: "Work" })
    const logins = remote.sent.flatMap((mutation) => mutation.type === "auth.login" ? [mutation] : [])
    expect(logins.map(({ providerId, profileId, apiKey }) => ({ providerId, profileId, key: apiKey === undefined ? undefined : Redacted.value(apiKey) }))).toEqual([
      { providerId: "openai", profileId: "work", key: "sk-secret-one" },
      { providerId: "exa", profileId: "work", key: "exa-secret-two" },
    ])
    expect(printed.join("\n")).not.toMatch(/secret/)
  })

  test.each([
    { pasted: "the-code", outcome: "ChatGPT: signed in", ok: true, ended: "auth.login.complete" },
    { pasted: "", outcome: "ChatGPT: skipped: skipped at the prompt", ok: false, ended: "auth.login.cancel" },
  ])("makes a sign-in again on the machine and leaves a provider it already has untouched (paste $pasted)", async ({ pasted, outcome, ok, ended }) => {
    // A stored API key is a provider with no account rows.
    const storedKey: AuthProviderStatus = { ...provider("exa", "Exa", 0), kind: "singleton", source: "stored_key", loginMethod: "api-key" }
    const remote = fakeRuntime({ profiles: [{ id: "default", displayName: "Default" }, { id: "work", displayName: "work" }], providers: [provider("chatgpt", "ChatGPT", 0), provider("copilot", "GitHub Copilot", 1), storedKey] })
    const { io, printed, opened } = terminal([pasted])
    const providers: ProfileProvider[] = [
      { providerId: "chatgpt", displayName: "ChatGPT", credential: { kind: "sign-in" } },
      { providerId: "copilot", displayName: "GitHub Copilot", credential: { kind: "sign-in" } },
      { providerId: "exa", displayName: "Exa", credential: keys("exa-secret") },
    ]
    expect(await sendProfile(remote.runtime, { displayName: "Work", providers, models: noModels }, { machine: "box", project: "tool" }, io)).toBe(ok)
    expect(printed).toEqual([
      "Work is now the default profile on box.",
      `ChatGPT: sign in at ${AUTHORIZE}`,
      expect.stringContaining("copy the whole address from the address bar and paste it here"),
      outcome,
      "GitHub Copilot: already there",
      "Exa: already there",
    ])
    expect(opened).toEqual([AUTHORIZE])
    expect(remote.sent.map((mutation) => mutation.type)).toEqual(["auth.profile.select", "auth.login", ended])
    expect(remote.sent[1]).toEqual({ type: "auth.login", providerId: "chatgpt", profileId: "work" })
    const completion = remote.sent[2]
    if (completion?.type === "auth.login.complete") expect(Redacted.value(completion.input)).toBe("the-code")
  })

  test("offers a login token where the sign-in takes one, never shows it, and asks again with the reason after a refusal (PI-REMOTE-036)", async () => {
    const remote = fakeRuntime({ profiles: [], providers: [provider("chatgpt", "ChatGPT", 0)], refusedToken: "made-up-one" })
    const { io, printed, opened } = terminal()
    const pending = ["made-up-one", "made-up-two"]
    const prompts: unknown[] = []
    const providers: ProfileProvider[] = [{ providerId: "chatgpt", displayName: "ChatGPT", credential: { kind: "sign-in" } }]
    expect(await sendProfile(remote.runtime, { displayName: "Work", providers, models: noModels }, { machine: "box", project: "tool" }, {
      ...io, prompt: async (_question, options) => { prompts.push({ secret: options?.secret, keyHint: options?.keyHint, tokenPrefix: options?.tokenPrefix }); return pending.shift() ?? "" },
    })).toBe(true)
    expect(printed).toEqual([
      "Work is now the default profile on box.",
      `ChatGPT: sign in at ${AUTHORIZE}`,
      "Paste a made-up token instead.",
      "ChatGPT: The token was refused.",
      "ChatGPT: signed in",
    ])
    expect(opened).toEqual([AUTHORIZE])
    const hidden = { secret: true, keyHint: false, tokenPrefix: "made-up-" }
    expect(prompts).toEqual([hidden, hidden])
    expect(remote.sent.map((mutation) => mutation.type)).toEqual(["auth.profile.create", "auth.login", "auth.login.complete", "auth.login.complete"])
  })

  test.each([true, false])("the browser return alone signs in on the machine (interactive: %s)", async (interactive) => {
    const { authorizeUri, address } = await browserLoginPage()
    const remote = fakeRuntime({ profiles: [], providers: [provider("chatgpt", "ChatGPT", 0)], authorizeUri })
    const { io, printed } = terminal([], interactive)
    const providers: ProfileProvider[] = [{ providerId: "chatgpt", displayName: "ChatGPT", credential: { kind: "sign-in" } }]
    const prompts: string[] = []
    const answer = Promise.withResolvers<string>()
    const result = await sendProfile(remote.runtime, { displayName: "Work", providers, models: noModels }, { machine: "box", project: "tool" }, {
      ...io,
      openUrl: async () => fetch(address).then((page) => page.ok, () => { answer.resolve(""); return false }),
      prompt: (question, options) => {
        prompts.push(question)
        options?.signal?.addEventListener("abort", () => answer.reject(new Error("Closed")))
        return answer.promise
      },
    })
    expect(result).toBe(true)
    expect(prompts).toEqual(interactive ? [expect.stringMatching(/ \(Enter: skip\) $/)] : [])
    expect(remote.sent.flatMap((request) => request.type === "auth.login.complete" ? [Redacted.value(request.input)] : [])).toEqual([address])
    expect(printed).toContain("ChatGPT: signed in")
    expect(printed.join(" ")).not.toContain(address)
  })

  test("with no person at the terminal, copies the keys and skips a sign-in that needs a pasted answer, naming the command that makes it later", async () => {
    const remote = fakeRuntime({ profiles: [{ id: "default", displayName: "Default" }, { id: "work", displayName: "Work" }], providers: [provider("chatgpt", "ChatGPT", 0)] })
    const { io, printed, opened } = terminal([], false)
    const providers: ProfileProvider[] = [
      { providerId: "openai", displayName: "OpenAI", credential: keys("sk-secret-one") },
      { providerId: "chatgpt", displayName: "ChatGPT", credential: { kind: "sign-in" } },
    ]
    expect(await sendProfile(remote.runtime, { displayName: "Work", providers, models: noModels }, { machine: "box", project: "tool" }, io)).toBe(true)
    expect(printed).toEqual([
      "Work is now the default profile on box.",
      "OpenAI: copied",
      "ChatGPT: skipped: it needs a person at a terminal; to sign it in later, run `flywheel remote profile send Work` in a terminal",
    ])
    expect(opened).toEqual([])
    expect(remote.sent.map((mutation) => mutation.type)).toEqual(["auth.profile.select", "auth.login", "auth.login", "auth.login.cancel"])
  })

  test.each([
    { answers: [""], keepsFreePlan: false, ended: "auth.login.answer", outcome: "signed in" },
    { answers: ["maybe", "Y"], keepsFreePlan: false, ended: "auth.login.answer", outcome: "signed in" },
    { answers: ["n"], keepsFreePlan: false, ended: "auth.login.cancel", outcome: "skipped: the free-plan account stays" },
    { answers: [], keepsFreePlan: true, ended: "auth.login.cancel", outcome: "skipped: the free-plan account stays; to replace it, run `flywheel remote profile send Work` in a terminal" },
  ])("asks before a paid account replaces the free-plan account, and Enter confirms, but for setup keeps the account and asks nothing ($answers)", async ({ answers, keepsFreePlan, ended, outcome }) => {
    const remote = fakeRuntime({ profiles: [], providers: [provider("copilot", "GitHub Copilot", 0)], deviceCodeConfirmation: "This replaces the free-plan account." })
    const { io, printed } = terminal()
    const providers: ProfileProvider[] = [{ providerId: "copilot", displayName: "GitHub Copilot", credential: { kind: "sign-in" } }]
    const pending = [...answers]
    const questions: string[] = []
    await sendProfile(remote.runtime, { displayName: "Work", providers, models: noModels }, { machine: "box", project: "tool" }, {
      ...io,
      keepsFreePlan,
      prompt: (question, options) => {
        questions.push(question)
        const signal = options?.signal
        if (signal === undefined) return Promise.resolve(pending.shift() ?? "n")
        // The wait for the browser stays open until the machine's question ends it.
        return new Promise((_resolve, reject) => { signal.addEventListener("abort", () => reject(new Error("Closed")), { once: true }) })
      },
    })
    expect(remote.sent.map((mutation) => mutation.type)).toEqual(["auth.profile.create", "auth.login", ended])
    expect(printed).toContain(`GitHub Copilot: ${outcome}`)
    expect(questions).toEqual(["Approve the sign-in in the browser (Enter: skip) ", ...answers.map(() => "This replaces the free-plan account. Replace it? (Enter: yes, n: no) ")])
  })

  test("without a terminal, cancels account replacement and reports failure when no sign-in can finish", async () => {
    const remote = fakeRuntime({ profiles: [{ id: "default", displayName: "Default" }, { id: "work", displayName: "Work" }], providers: [provider("copilot", "GitHub Copilot", 0)], deviceCodeConfirmation: "Replace the free-plan account?" })
    const { io, printed } = terminal(["yes"], false)
    const providers: ProfileProvider[] = [{ providerId: "copilot", displayName: "GitHub Copilot", credential: { kind: "sign-in" } }]
    expect(await sendProfile(remote.runtime, { displayName: "Work", providers, models: noModels }, { machine: "box", project: "tool" }, io)).toBe(false)
    expect(printed).toEqual([
      "Work is now the default profile on box.",
      `GitHub Copilot: open ${AUTHORIZE} and enter the code ABCD-1234.`,
      "GitHub Copilot: skipped: it needs a person at a terminal; to sign it in later, run `flywheel remote profile send Work` in a terminal",
    ])
    expect(remote.sent.map((mutation) => mutation.type)).toEqual(["auth.profile.select", "auth.login", "auth.login.cancel"])
  })

  test("sends the model choices of a provider it connected, for the models that the machine lists", async () => {
    const openai: AuthProviderStatus = { ...provider("openai", "OpenAI", 0), kind: "singleton", loginMethod: "api-key" }
    const remote = fakeRuntime({ profiles: [{ id: "default", displayName: "Default" }, { id: "work", displayName: "Work" }], providers: [openai], models: [{ modelId: "on-there", checked: true }, { modelId: "off-there", checked: false }] })
    const { io, printed } = terminal()
    const models = { kind: "read", manualProviders: new Set(["openai"]), providers: new Map([["openai", { enabled: ["off-there", "not-listed"], disabled: ["on-there"], preferFreeRoutes: false }]]) } as const
    const providers: ProfileProvider[] = [{ providerId: "openai", displayName: "OpenAI", credential: keys("sk-secret-one") }]
    expect(await sendProfile(remote.runtime, { displayName: "Work", providers, models }, { machine: "box", project: "tool" }, io)).toBe(true)
    expect(printed).toEqual(["Work is now the default profile on box.", "OpenAI: copied", "Model settings: copied"])
    const scope = { queriedProfileId: "work", target: { kind: "singleton", providerId: "openai" } } as const
    expect(remote.sent.slice(2)).toEqual([
      { ...scope, type: "provider_models.set_auto_enable", enabled: false, queriedEligibilityRevision: 1 },
      { ...scope, type: "provider_model.set", modelId: "off-there", checked: true, queriedEligibilityRevision: 7 },
      { ...scope, type: "provider_model.set", modelId: "on-there", checked: false, queriedEligibilityRevision: 8 },
    ])
  })

  test.each([
    { reason: "stale provider-model preference mutation", persistent: false, attempts: 2, copied: true },
    { reason: "auth profile inputs changed during provider-model preference mutation", persistent: false, attempts: 2, copied: true },
    { reason: "stale provider-model preference mutation", persistent: true, attempts: 16, copied: false },
    { reason: "provider-model target is unavailable", persistent: false, attempts: 1, copied: false },
  ])("retries only stale model settings on a fresh revision: $reason (persistent: $persistent)", async ({ reason, persistent, attempts, copied }) => {
    const remote = fakeRuntime({
      profiles: [], providers: [{ ...provider("openai", "OpenAI", 0), kind: "singleton", loginMethod: "api-key" }],
      manualProviders: ["openai"],
      rejectDefault: (revision) => persistent || revision === 1 ? reason : undefined,
    })
    const providers: ProfileProvider[] = [{ providerId: "openai", displayName: "OpenAI", credential: keys("sk-secret-one") }]
    const { io, printed } = terminal()
    expect(await sendProfile(remote.runtime, { displayName: "Work", providers, models: noModels }, { machine: "box", project: "tool" }, io)).toBe(copied)
    expect(printed).toEqual(["Work is now the default profile on box.", "OpenAI: copied", copied ? "Model settings: copied" : `Model settings: skipped: ${reason}`])
    const revisions = remote.sent.flatMap((mutation) => mutation.type === "provider_models.set_auto_enable" ? [mutation.queriedEligibilityRevision] : [])
    expect(revisions).toHaveLength(attempts)
    expect(revisions.at(-1)).toBe(attempts)
  })

  test("copies the default without account choices only for a provider it signed in", async () => {
    const remote = fakeRuntime({ profiles: [], providers: [provider("chatgpt", "ChatGPT", 0), provider("copilot", "Copilot", 1)], manualProviders: ["chatgpt", "copilot"] })
    const providers: ProfileProvider[] = [
      { providerId: "chatgpt", displayName: "ChatGPT", credential: { kind: "sign-in" } },
      { providerId: "copilot", displayName: "Copilot", credential: { kind: "sign-in" } },
    ]
    const { io } = terminal(["the-code"])
    expect(await sendProfile(remote.runtime, { displayName: "Work", providers, models: noModels }, { machine: "box", project: "tool" }, io)).toBe(true)
    expect(remote.sent.slice(3)).toEqual([{
      type: "provider_models.set_auto_enable", queriedProfileId: "work", queriedEligibilityRevision: 1, enabled: true,
      target: { kind: "subscription", providerId: "chatgpt", accountCorrelationId: "c-0" },
    }])
  })

  test("refuses to guess a target when the new sign-in leaves multiple accounts", async () => {
    const existing = provider("chatgpt", "ChatGPT", 1)
    const remote = fakeRuntime({ profiles: [], providers: [{ ...existing, expired: true, accounts: existing.accounts.map((account) => ({ ...account, expired: true, renewable: true })) }], manualProviders: ["chatgpt"] })
    const providers: ProfileProvider[] = [{ providerId: "chatgpt", displayName: "ChatGPT", credential: { kind: "sign-in" } }]
    const { io, printed } = terminal(["the-code"])
    expect(await sendProfile(remote.runtime, { displayName: "Work", providers, models: noModels }, { machine: "box", project: "tool" }, io)).toBe(false)
    expect(remote.sent.map(({ type }) => type)).toEqual(["auth.profile.create", "auth.login", "auth.login.complete"])
    expect(printed.at(-1)).toBe("Model settings: skipped: the machine did not take them for ChatGPT")
  })

  test("on a project bound to another profile, names the binding and sends nothing through it", async () => {
    const remote = fakeRuntime({ profiles: [{ id: "default", displayName: "Default" }, { id: "work", displayName: "Work" }, { id: "pinned", displayName: "Pinned" }], providers: [], bound: "pinned" })
    const { io, printed } = terminal()
    const providers: ProfileProvider[] = [{ providerId: "openai", displayName: "OpenAI", credential: keys("sk-secret-one") }]
    expect(await sendProfile(remote.runtime, { displayName: "Work", providers, models: noModels }, { machine: "box", project: "tool" }, io)).toBe(false)
    expect(printed).toEqual([
      "Work is now the default profile on box.",
      "tool on box still uses the Pinned profile, which the project is bound to.",
      "OpenAI: skipped: tool uses another profile; send again with --project naming a project that uses the default profile",
    ])
    expect(remote.sent.map((mutation) => mutation.type)).toEqual(["auth.profile.select"])
  })
})

describe("flywheel remote profile send", () => {
  const restores: (() => void)[] = []
  afterEach(() => {
    for (const restore of restores.splice(0)) restore()
  })

  test("reads the shared v4 default without guessing between account choices or changing the source", async () => {
    const userDataRoot = join(temporary("fw-source-"), ".flywheel")
    const projectRoot = temporary("fw-project-")
    const manager = new AuthProfileManager({ userDataRoot, projectRoot, env: {} })
    await manager.create("Work")
    await manager.select("work")
    const access = await manager.acquireAccess()
    const release = { version: "test", protocolVersion: RUNTIME_PROTOCOL_VERSION }
    const selection = { runtimeId: "machine", placementId: "project" }
    const directories = { userDataRoot, accountHome: join(userDataRoot, ".."), ...projectFolders(projectRoot), executionCwd: projectRoot }
    const ids = ["first", "second"]
    const accounts = ids.map((instanceId) => ({ account: { kind: "subscription", providerId: "chatgpt", instanceId }, disabled: [instanceId] }))
    const legacy = JSON.stringify({ version: 4, autoEnableNewModels: false, accounts })
    const remote = fakeRuntime({ profiles: [], providers: [provider("chatgpt", "ChatGPT", 0)], models: ids.map((modelId) => ({ modelId, checked: true })) })
    const open = spyOn(terminalRemote, "openChosen").mockImplementation(async (client) => ({
      kind: "attach", attach: {
        ...selection, machine: "box", project: "tool", handoff: "machine.project", release,
        close: () => client.close(),
        connect: () => ({ ...remote.runtime, onLane: () => () => {}, watchOutput: () => () => {}, close: async () => client.close() }),
      },
    }))
    restores.push(() => open.mockRestore())
    const { io, printed } = terminal(["the-code"])
    const send = async () => sendNamedProfile(await openTerminalRelayClient(userDataRoot), selection, "Work", directories, { ...io, release, error: io.print })
    try {
      access.writeFile("auth.json", JSON.stringify({ chatgpt: ids.map((id) => ({
        id, identity: id, lineageId: crypto.randomUUID(), credential: { type: "oauth", access: "synthetic", expires: 4_000_000_000_000 },
      })) }))
      access.writeFile("model-preferences.json", legacy)
      expect(await send()).toBe(0)
      expect(remote.sent.slice(3)).toEqual([{
        type: "provider_models.set_auto_enable", queriedProfileId: "work", queriedEligibilityRevision: 1, enabled: false,
        target: { kind: "subscription", providerId: "chatgpt", accountCorrelationId: "c-0" },
      }])
      expect(access.readFile("model-preferences.json", 4096)?.toString()).toBe(legacy)
      expect(access.readFile("model-preferences-v5.json", 4096)).toBeUndefined()
      access.writeFile("model-preferences.json", "{")
      expect(await send()).toBe(1)
      expect(printed.at(-1)).toContain("model-preferences.json is malformed")
    } finally {
      access.close()
    }
  })

  test("reads a key that names a variable or a command as that reference, never as a key to copy", async () => {
    const userDataRoot = join(temporary("fw-source-"), ".flywheel")
    const projectRoot = temporary("fw-project-")
    const manager = new AuthProfileManager({ userDataRoot, projectRoot, env: {} })
    await manager.create("Work")
    await manager.select("work")
    const access = await manager.acquireAccess()
    const stored = (key: string) => ({ type: "api_key", key, lineageId: crypto.randomUUID() })
    access.writeFile("auth.json", JSON.stringify({ anthropic_api: stored("$CORP_KEY"), openai_api: stored("sk-$abc"), openrouter: stored("!print-key") }))
    access.close()
    const profile = readProfile({ userDataRoot, accountHome: join(userDataRoot, ".."), ...projectFolders(projectRoot), executionCwd: projectRoot }, "Work")
    const providers = typeof profile === "string" ? [] : profile.providers
    expect(Object.fromEntries(providers.map(({ providerId, credential }) => [providerId, credential]))).toEqual({
      anthropic_api: { kind: "variable", name: "CORP_KEY" },
      openai_api: keys("sk-$abc"),
      openrouter: { kind: "command" },
    })
  })

  test("on a paired machine with no project says to open one there first, and exits 1", async () => {
    const laptop = join(temporary("fw-laptop-"), ".flywheel")
    const projectRoot = temporary("fw-project-")
    await new AuthProfileManager({ userDataRoot: laptop, projectRoot, env: {} }).create("Work")
    const store = await openTerminalDeviceStore(laptop, "laptop")
    await store.putRuntime({ runtimeId: "machine", publicKey: "AA", relay: "wss://relay.example.test", label: "box", pairedAt: 0 })
    const machinePlacement = { id: machinePlacementId("machine"), projectLabel: "box", version: "test", protocolVersion: RUNTIME_PROTOCOL_VERSION, state: "live" as const }
    const watch = spyOn(channel, "watchPresence").mockImplementation((_relay, _runtime, _device, onPlacements) => {
      queueMicrotask(() => onPlacements([machinePlacement]))
      return { close() {} }
    })
    restores.push(() => watch.mockRestore())
    const errors: string[] = []
    const { io } = terminal()
    const directories = { userDataRoot: laptop, accountHome: join(laptop, ".."), ...projectFolders(projectRoot), executionCwd: projectRoot }
    const status = await runProfileSend(["send", "Work"], directories, { ...io, error: (line) => { errors.push(line) }, release: { version: "test", protocolVersion: RUNTIME_PROTOCOL_VERSION } })
    expect(status).toBe(1)
    expect(errors).toEqual(["box has no project. Open or create a project on it first with `flywheel --remote`, then send the profile again."])
  })
})
