import assert from "node:assert/strict"
import { test } from "node:test"
import { BROWSER_LOGIN_COPY } from "../../../../../src/protocol/client/auth/provider-account-copy.js"
import type { SubscriptionSpendConsentMutationResult, SubscriptionSpendConsentView } from "../../../../../src/protocol/auth/subscription-spend-consent-protocol-types.js"
import { mountProviderBrowserLogin } from "./providers-sheet-loader-fixture.js"

const recoveryQuestion = { questionId: "episode-background", providerId: "claude_agent_sdk", instanceId: "account-background", profileId: "background", profileDisplayName: "Background", providerDisplayName: "Anthropic Subscription", accountDisplayName: "person@example.invalid" }

test("Authentication offers Capabilities when no model provider is listed", () => {
  const mounted = mountProviderBrowserLogin(undefined, [])
  try {
    const row = mounted.elements().find(node => node.tag === "button" && node.textContent.includes("Capabilities"))
    const click = row?.properties.onClick
    assert.ok(typeof click === "function")
    click()
    assert.deepEqual(mounted.sheets(), [["capabilities"]])
  } finally { mounted.dispose() }
})

test("closing automatic browser login cancels only its captured question and operation", async () => {
  const mounted = mountProviderBrowserLogin(undefined, [], { question: recoveryQuestion })
  await mounted.ready()
  assert.deepEqual(mounted.mutations()[0], { type: "auth.login", providerId: "claude_agent_sdk", instanceId: "account-background", loginQuestionId: "episode-background" })
  mounted.dispose()
  assert.deepEqual(mounted.mutations().at(-1), { type: "auth.login.cancel", loginQuestionId: "episode-background", operationId: "browser-operation" })
})

test("closing before the URL cancels by question and ignores the late answer", async () => {
  const response = Promise.withResolvers<import("../../../../../src/protocol/auth/auth-login-protocol-types.js").RuntimeAuthLoginResult>()
  const mounted = mountProviderBrowserLogin(undefined, [], { question: recoveryQuestion, response: response.promise })
  await mounted.ready()
  mounted.dispose()
  response.resolve({ kind: "browser", providerId: "claude_agent_sdk", operationId: "late", authorizeUri: "https://example.invalid/login" })
  await mounted.ready()
  assert.deepEqual(mounted.mutations().at(-1), { type: "auth.login.cancel", loginQuestionId: "episode-background" })
  assert.deepEqual(mounted.opened(), [])
  assert.deepEqual(mounted.reports(), [])
})

test("ignored automatic answers are silent and do not cancel on later cleanup", async () => {
  const mounted = mountProviderBrowserLogin(undefined, [], { question: recoveryQuestion, response: Promise.resolve({ kind: "ignored", providerId: "claude_agent_sdk" }) })
  await mounted.ready()
  mounted.dispose()
  assert.equal(mounted.mutations().length, 1)
  assert.deepEqual(mounted.reports(), [])
})

test("recovery sends its answer while a manual login is still starting and retains its account lead", async () => {
  const manual = Promise.withResolvers<import("../../../../../src/protocol/auth/auth-login-protocol-types.js").RuntimeAuthLoginResult>()
  const mounted = mountProviderBrowserLogin(undefined, undefined, { question: recoveryQuestion, manualResponse: manual.promise })
  try {
    await mounted.ready()
    mounted.focus({ kind: "reconnect-account", question: recoveryQuestion })
    await mounted.ready()
    assert.equal(mounted.mutations().filter((request) => request.type === "auth.login").length, 2)
    assert.match(mounted.text(), /person@example.invalid in profile Background/)
    mounted.switchToEmptyProfile()
    manual.resolve({ kind: "failed", providerId: "chatgpt", message: "replaced" })
    await mounted.ready()
    assert.match(mounted.text(), /person@example.invalid in profile Background/)
    assert.deepEqual(mounted.reports(), [])
  } finally { mounted.dispose() }
})

test("a recovery transport failure releases question presentation for a later publication", async () => {
  const response = Promise.withResolvers<import("../../../../../src/protocol/auth/auth-login-protocol-types.js").RuntimeAuthLoginResult>()
  const mounted = mountProviderBrowserLogin(undefined, [], { question: recoveryQuestion, response: response.promise })
  try {
    response.reject(new Error("transport disconnected"))
    await mounted.ready()
    assert.deepEqual(mounted.retried(), [recoveryQuestion.questionId])
  } finally { mounted.dispose() }
})

test("a recovery answer that arrives after Cancel leaves the Authentication list", async () => {
  const response = Promise.withResolvers<import("../../../../../src/protocol/auth/auth-login-protocol-types.js").RuntimeAuthLoginResult>()
  const mounted = mountProviderBrowserLogin(undefined, [], { question: recoveryQuestion, response: response.promise })
  try {
    await mounted.ready()
    mounted.clickButton("Cancel")
    await mounted.ready()
    response.resolve({ kind: "browser", operationId: "late-operation", providerId: "claude_agent_sdk", authorizeUri: "https://provider.example/authorize" })
    await mounted.ready()
    assert.doesNotMatch(mounted.text(), /Connect Anthropic Subscription/)
  } finally { mounted.dispose() }
})

const firstParty = {
  providerId: "openai_api", displayName: "OpenAI", kind: "singleton", source: "stored_key",
  expired: false, modelCapable: true, loginMethod: "api-key", statusRank: 0, group: "model", accounts: [],
} as const

test("a chat profile change discards the API key draft and requires a new login", async () => {
  const mounted = mountProviderBrowserLogin(undefined, [firstParty])
  try {
    mounted.clickButton("Replace key")
    await mounted.ready()
    mounted.typeKey("old draft")
    const input = mounted.elements().find(node => node.properties["aria-label"] === "API key")
    assert.ok(input)
    const lead = mounted.text()
    await mounted.republishAuth()
    assert.ok(mounted.elements().includes(input))
    mounted.switchToEmptyProfile()
    if (mounted.buttonLabels().includes("Save key")) mounted.submit()
    assert.deepEqual(mounted.mutations(), [{ type: "auth.login", providerId: "openai_api", profileId: "personal" }])
    assert.match(lead, /Personal/)
    assert.ok(!mounted.elements().includes(input))
    assert.match(mounted.reports().at(-1)!.message, /Reopen/)
    mounted.clickButton("Replace key")
    await mounted.ready()
    assert.match(mounted.text(), /Work/)
    assert.equal(mounted.buttonDisabled("Save key"), true)
    mounted.typeKey("new draft")
    mounted.submit()
    const saved = mounted.mutations().at(-1)
    assert.ok(saved?.type === "auth.login" && saved.profileId === "work" && saved.apiKey)
  } finally { mounted.dispose() }
})

test("rejected custom rows explain configuration errors without credential actions", async () => {
  const mounted = mountProviderBrowserLogin(undefined, [
    firstParty,
    { ...firstParty, providerId: "rejected-custom:openai_api", displayName: "[custom_providers.openai_api] (rejected)", source: "misconfigured", detail: "id is reserved by a first-party provider" },
  ])
  try {
    await mounted.ready()
    const rejected = mounted.cards().find((card) => card.text.includes("[custom_providers.openai_api]"))
    assert.ok(rejected)
    assert.match(rejected.text, /id is reserved by a first-party provider/)
    assert.deepEqual(rejected.buttons, [])
    assert.deepEqual(mounted.buttonLabels().filter((label) => label === "Disconnect"), ["Disconnect"])
    mounted.clickButton("Disconnect")
    await mounted.ready()
    assert.deepEqual(mounted.mutations(), [{ type: "auth.account.disconnect", providerId: "openai_api", profileId: "personal" }])
  } finally {
    mounted.dispose()
  }
})

test("Disconnect of a Claude login asks before it logs the account out of the Flywheel profile", async () => {
  const mounted = mountProviderBrowserLogin(undefined, [{
    providerId: "claude_agent_sdk", displayName: "Anthropic Subscription", kind: "subscription", source: "oauth",
    expired: false, modelCapable: true, loginMethod: "browser-auth", loginProgram: "Claude", statusRank: 0, group: "model",
    accounts: [{ instanceId: "uuid-person", accountCorrelationId: "person", identity: "person@example.com", displayLabel: "person@example.com", expired: false, source: "oauth" }],
  }])
  try {
    await mounted.ready()
    mounted.clickButton("person@example.comConnected")
    mounted.clickButton("Disconnect")
    await mounted.ready()
    assert.deepEqual(mounted.confirmations().map(({ title, detail }) => ({ title, detail })), [{
      title: "Disconnect person@example.com?",
      detail: "This logs person@example.com out of this Flywheel profile. Claude and other apps keep their own logins. Log in again to reconnect.",
    }])
    assert.deepEqual(mounted.mutations(), [{ type: "auth.account.disconnect", providerId: "claude_agent_sdk", instanceId: "uuid-person", profileId: "personal" }])
  } finally {
    mounted.dispose()
  }
})

test("a new auth snapshot keeps the provider cards the sheet already shows", async () => {
  const google = {
    providerId: "google_api", displayName: "Google API Key", kind: "singleton", source: "invalid",
    expired: false, modelCapable: true, loginMethod: "api-key", statusRank: 0, group: "model", accounts: [],
  } as const
  const mounted = mountProviderBrowserLogin(undefined, [google, { ...google, providerId: "openai_api", displayName: "OpenAI API Key", source: "stored_key" }])
  try {
    await mounted.ready()
    const card = mounted.card("Google API Key")
    assert.ok(card)
    await mounted.republishAuth()
    mounted.publishProviders([{ ...google, source: "stored_key" }, { ...google, providerId: "openai_api", displayName: "OpenAI API Key" }])
    assert.equal(mounted.card("Google API Key"), card)
    assert.match(mounted.text(), /Google API KeyConnected.*OpenAI API KeyNeeds attention/s)
    mounted.switchToEmptyProfile([{ ...google, source: "stored_key" }, { ...firstParty, providerId: "anthropic_api", displayName: "Anthropic API Key", source: "invalid" }])
    assert.match(mounted.text(), /Anthropic API KeyNeeds attention.*Google API KeyConnected.*Add a provider/s)
    assert.equal(mounted.card("Google API Key"), card)
  } finally {
    mounted.dispose()
  }
})

test("a search key states its purpose before and after connection", () => {
  const search = { ...firstParty, providerId: "exa", displayName: "Exa API Key", kind: "connect", group: "web", modelCapable: false } as const
  const mounted = mountProviderBrowserLogin(undefined, [{ ...search, source: "unconfigured" }])
  try {
    assert.match(mounted.text(), /Add a provider.*Exa API Key · Search/s)
    mounted.publishProviders([search])
    assert.match(mounted.text(), /Your providers.*Exa API Key · SearchConnected/s)
  } finally { mounted.dispose() }
})

test("Authentication opens the exact account's available models in the chat profile", () => {
  const mounted = mountProviderBrowserLogin(undefined, [{
    providerId: "chatgpt", displayName: "ChatGPT", kind: "subscription", source: "oauth",
    expired: false, modelCapable: true, loginMethod: "browser-auth", statusRank: 0, group: "model",
    accounts: ["first", "second"].map(id => ({ instanceId: id, accountCorrelationId: `opaque:${id}`, identity: id, displayLabel: id, expired: false, source: "oauth" })),
  }])
  try {
    mounted.clickButton("secondConnected")
    mounted.clickButton("Available models", 1)
    assert.deepEqual(mounted.sheets(), [["provider-models", {
      kind: "provider-models", profileId: "personal", scope: { kind: "session", sessionId: "chat" },
      target: { kind: "subscription", providerId: "chatgpt", accountCorrelationId: "opaque:second" },
    }]])
  } finally { mounted.dispose() }
})

test("account names save inline on blur, Enter, close, and a profile switch, and an empty name clears the label", async () => {
  const provider = {
    providerId: "chatgpt", displayName: "ChatGPT", kind: "subscription", source: "oauth",
    expired: false, modelCapable: true, loginMethod: "browser-auth", statusRank: 0, group: "model",
    accounts: [{ instanceId: "account", accountCorrelationId: "account", identity: "person@example.com", displayLabel: "Personal", label: "Personal", expired: false, source: "oauth" }],
  } as const
  for (const finish of ["blur", "Enter", "close", "profile switch"] as const) {
    const pending = Promise.withResolvers<{ readonly ok: false; readonly error: string }>()
    const mounted = mountProviderBrowserLogin(undefined, [provider], undefined, undefined, undefined, () => pending.promise)
    let disposed = false
    try {
      mounted.clickButton("PersonalConnected")
      const edit = mounted.elements().find(node => String(node.properties["aria-label"]).startsWith("Name:"))
      assert.ok(edit)
      const open = edit.properties.onClick
      if (typeof open === "function") open()
      await mounted.ready()
      const input = mounted.elements().find(node => node.properties["aria-label"] === "Name")
      assert.ok(input)
      const change = input.properties.onInput
      if (typeof change === "function") change({ currentTarget: { value: finish === "Enter" ? "" : "Work" } })
      assert.deepEqual(mounted.mutations(), [], "typing alone writes nothing")
      if (finish === "close") { mounted.dispose(); disposed = true }
      else if (finish === "profile switch") assert.doesNotThrow(() => mounted.switchToEmptyProfile())
      else {
        const handler = input.properties[finish === "blur" ? "onBlur" : "onKeyDown"]
        if (typeof handler === "function") handler({ key: "Enter", preventDefault() {}, stopPropagation() {} })
        assert.ok(mounted.elements().includes(input))
        assert.equal(input.ownerDocument.activeElement, input)
        assert.equal(input.properties["aria-disabled"], true)
        assert.match(mounted.text(), /Saving…/)
      }
      assert.deepEqual(mounted.mutations(), [{ type: "auth.account.rename", providerId: "chatgpt", instanceId: "account", profileId: "personal", ...(finish === "Enter" ? {} : { label: "Work" }) }])
      assert.ok(!mounted.buttonLabels().includes("Save"))
      pending.resolve({ ok: false, error: "Account rename refused" })
      for (let turn = 0; turn < 12; turn++) await Promise.resolve()
      assert.match(mounted.reports().at(-1)!.message, /Account rename refused/)
      if (!disposed && finish !== "profile switch") assert.match(String(edit.properties["aria-label"]), /Personal/)
    } finally { if (!disposed) mounted.dispose() }
  }
})

const provider = {
  providerId: "chatgpt", displayName: "ChatGPT", kind: "subscription", source: "oauth",
  expired: false, modelCapable: true, loginMethod: "browser-auth", statusRank: 0, group: "model",
  accounts: [{ instanceId: "account", accountCorrelationId: "account", identity: "person@example.com", displayLabel: "Personal", expired: false, source: "oauth" }],
} as const

const consent: Extract<SubscriptionSpendConsentView, { kind: "available" }> = {
  kind: "available", profileId: "personal", usageGeneration: 1, authorityIncarnation: "authority", authorityRevision: 1,
  accounts: [{ accountCorrelationId: "account", providerId: "chatgpt", providerDisplayName: "ChatGPT", providerStatus: "ok", modes: [
    { mode: "prepaid", envelopeId: "prepaid", decision: "unreviewed", evidence: { kind: "prepaid", availability: "unknown" } },
    { mode: "automatic", envelopeId: "automatic", decision: "accepted", evidence: { kind: "automatic-billing", enablement: "unknown" } },
  ] }],
}

test("Add a provider starts a new login even with an expired account", async () => {
  const mounted = mountProviderBrowserLogin(undefined, [{ ...provider, accounts: [{ ...provider.accounts[0], expired: true }] }, firstParty])
  try {
    assert.match(mounted.text(), /Your providers.*ChatGPT.*PersonalExpired.*OpenAI.*Add a provider.*ChatGPT.*Add server.*Manage profiles/s)
    assert.doesNotMatch(mounted.text(), /Active profile|ProfileThis session|Which account|Add or reconnect/)
    assert.equal(mounted.buttonLabels().includes("OpenAI"), false)
    mounted.clickButton("PersonalExpired")
    const header = mounted.elements().find(node => node.properties.class === "account-card-head")
    assert.equal(header?.properties["aria-expanded"], true)
    mounted.clickButton("ChatGPT")
    await mounted.ready()
    assert.deepEqual(mounted.mutations(), [{ type: "auth.login", providerId: "chatgpt", profileId: "personal" }])
    mounted.clickButton("Cancel")
    assert.equal(mounted.elements().find(node => node.properties.class === "account-card-head") === header, true)
    assert.equal(header?.properties["aria-expanded"], true)
  } finally { mounted.dispose() }
})

test("a removed account cannot be chosen from an open manual login", () => {
  const mounted = mountProviderBrowserLogin(undefined, [provider])
  try {
    mounted.focus({ kind: "connect-provider", providerId: "chatgpt" })
    assert.match(mounted.text(), /Which account/)
    mounted.publishProviders([{ ...provider, accounts: [] }])
    assert.doesNotMatch(mounted.text(), /Which account/)
    assert.deepEqual(mounted.mutations(), [])
  } finally { mounted.dispose() }
})

test("a resumed manual login names the selected account and closes if that account disappears", async () => {
  const prompt = { message: "Domain" }
  const account = { ...provider.accounts[0], displayLabel: "Alice", expired: true }
  const mounted = mountProviderBrowserLogin({}, [{ ...provider, accounts: [account] }], undefined, prompt)
  try {
    mounted.clickButton("AliceExpired")
    mounted.clickButton("Sign in again")
    await mounted.ready()
    assert.deepEqual(mounted.mutations()[0], { type: "auth.login", providerId: "chatgpt", profileId: "personal", instanceId: "account" })
    mounted.typePromptAnswer("example.com")
    mounted.submit()
    await mounted.ready()
    assert.match(mounted.text(), /Waiting for ChatGPT/)
    assert.match(mounted.text(), /Alice/)
    assert.match(mounted.text(), /Personal/)
    mounted.publishProviders([{ ...provider, accounts: [] }])
    assert.doesNotMatch(mounted.text(), /Waiting for ChatGPT/)
    assert.deepEqual(mounted.mutations().at(-1), { type: "auth.login.cancel", operationId: "device-operation" })
  } finally { mounted.dispose() }
})

test("a login that puts another account in the place of the one that logs in again finishes", async () => {
  const mounted = mountProviderBrowserLogin(undefined, [{ ...provider, accounts: [{ ...provider.accounts[0], expired: true }] }])
  try {
    mounted.clickButton("PersonalExpired")
    mounted.clickButton("Sign in again")
    await mounted.ready()
    mounted.typeCompletion("page-code")
    mounted.submit()
    await mounted.ready()
    // The runtime publishes the stored account before the login's end.
    mounted.publishProviders([{ ...provider, accounts: [{ ...provider.accounts[0], instanceId: "new", accountCorrelationId: "new" }] }])
    await mounted.settleSuccess()
    assert.deepEqual(mounted.mutations().map(({ type }) => type), ["auth.login", "auth.login.complete"])
    assert.deepEqual(mounted.reports(), [{ severity: "info", message: "Connected to ChatGPT." }])
  } finally { mounted.dispose() }
})

test("paid-use review waits for defaults and focuses only the named account and mode", async () => {
  const mounted = mountProviderBrowserLogin(undefined, [provider], undefined, undefined, { consent, response: async () => ({ kind: "committed", consent }) })
  const intent = { kind: "review-paid-use", providerId: "chatgpt", accountCorrelationId: "opaque:work", envelopeId: "work-automatic" } as const
  const work = { ...provider, accounts: [{ ...provider.accounts[0], accountCorrelationId: intent.accountCorrelationId, displayLabel: "Office" }] }
  const defaults = { ...consent, profileId: "work", accounts: consent.accounts.map(account => ({ ...account, accountCorrelationId: intent.accountCorrelationId,
    modes: account.modes.map(mode => ({ ...mode, envelopeId: `work-${mode.envelopeId}` })) })) }
  try {
    const chat = mounted.card("ChatGPT")!
    mounted.focus(intent)
    assert.notEqual(chat.ownerDocument.activeElement, chat)
    assert.equal(mounted.checkboxes().length, 0)
    assert.deepEqual(mounted.reports(), [])
    mounted.publishDefaults([work], defaults)
    assert.equal(mounted.elements().find(node => node.properties.class === "account-card-head")?.properties["aria-expanded"], true)
    const [first, second] = mounted.checkboxes()
    assert.ok(first && second)
    assert.equal(second.ownerDocument.activeElement, second)
    assert.match(mounted.text(), /Office/)
    first.focus()
    mounted.publishDefaults([work], structuredClone(defaults))
    assert.equal(first.ownerDocument.activeElement, first)
    for (const mismatch of [{ providerId: "other" }, { accountCorrelationId: "account" }, { envelopeId: "automatic" }]) {
      mounted.focus({ ...intent, ...mismatch })
      assert.equal(first.ownerDocument.activeElement, first)
      assert.match(mounted.reports().at(-1)!.message, /no longer available/)
    }
    assert.equal(mounted.reports().length, 3)
    assert.deepEqual(mounted.mutations(), [])
  } finally { mounted.dispose() }
})

test("paid-use ticks write one saved decision, keep their checkbox through publication, and restore it on failure", async () => {
  const accepted = { ...consent, authorityRevision: 2, accounts: consent.accounts.map((account) => ({ ...account, modes: account.modes.map((mode) => ({ ...mode, decision: "accepted" as const })) })) }
  const pending = Promise.withResolvers<SubscriptionSpendConsentMutationResult>()
  let response = pending.promise
  const mounted = mountProviderBrowserLogin(undefined, [provider], undefined, undefined, { consent, response: () => response })
  try {
    await mounted.ready()
    assert.doesNotMatch(mounted.text(), /No reading yet/)
    assert.match(mounted.text(), /Name.*When included usage runs out.*Use prepaid credits.*Allow automatic billing.*Available models.*Sign in again.*Disconnect/s)
    const header = mounted.elements().find(node => node.properties.class === "account-card-head")
    assert.equal(header?.properties["aria-expanded"], false)
    mounted.clickButton("PersonalConnected")
    assert.equal(header?.properties["aria-expanded"], true)
    const checkbox = mounted.checkboxes()[0]!
    assert.equal(checkbox.properties.checked, false)
    assert.notEqual(checkbox.properties.disabled, true, "unknown evidence must not prevent consent")
    checkbox.focus()
    assert.equal(checkbox.ownerDocument.activeElement, checkbox)
    assert.equal(mounted.tickMode(0, true), false, "the native checkbox must keep the saved value while writing")
    assert.deepEqual(mounted.mutations(), [{
      type: "subscription_spend_consent.save", profileId: "personal", usageGeneration: 1, authorityIncarnation: "authority", authorityRevision: 1,
      clientSnapshotPosition: 1, envelopeIds: ["prepaid", "automatic"], reviewedEnvelopeIds: ["prepaid"], acceptedEnvelopeIds: ["prepaid"],
    }])
    assert.equal(checkbox.properties["aria-busy"], true)
    assert.notEqual(checkbox.properties.disabled, true, "a saving checkbox must remain natively enabled to retain keyboard focus")
    assert.equal(checkbox.properties["aria-disabled"], true)
    assert.equal(checkbox.ownerDocument.activeElement, checkbox)
    mounted.tickMode(1, false)
    assert.equal(mounted.mutations().length, 1, "saving holds the other modes without disabling their native inputs")
    assert.match(mounted.text(), /Saving…/)
    assert.ok(!mounted.buttonLabels().includes("Save"))
    mounted.publishConsent(accepted)
    pending.resolve({ kind: "committed", consent: accepted })
    await mounted.consentSettled()
    assert.equal(mounted.checkboxes()[0], checkbox)
    assert.equal(checkbox.properties.checked, true)
    assert.equal(header?.properties["aria-expanded"], true)
    assert.equal(checkbox.properties["aria-busy"], undefined)
    assert.equal(checkbox.ownerDocument.activeElement, checkbox)

    response = Promise.resolve({ kind: "storage-failure" })
    assert.equal(mounted.tickMode(0, false), true)
    await mounted.consentSettled()
    assert.equal(mounted.checkboxes()[0], checkbox)
    assert.equal(checkbox.properties.checked, true)
    assert.deepEqual(mounted.mutations().at(-1), {
      type: "subscription_spend_consent.save", profileId: "personal", usageGeneration: 1, authorityIncarnation: "authority", authorityRevision: 2,
      clientSnapshotPosition: 1, envelopeIds: ["prepaid", "automatic"], reviewedEnvelopeIds: ["prepaid"], acceptedEnvelopeIds: [],
    })
    assert.equal(mounted.reports().at(-1)?.severity, "warning")
    assert.match(mounted.reports().at(-1)!.message, /could not save paid-use settings/)
    mounted.clickButton("PersonalConnected")
    const pendingConsent = { ...consent, accounts: consent.accounts.map(account => ({ ...account, providerStatus: "warning" as const, modes: [
      { mode: "prepaid" as const, envelopeId: "prepaid", decision: "unreviewed" as const, evidence: { kind: "prepaid" as const, availability: "available" as const } },
    ] })) }
    mounted.publishConsent(pendingConsent)
    assert.equal(header?.properties["aria-expanded"], true)
    assert.equal(mounted.checkboxes()[0], checkbox)
    assert.match(mounted.text(), /PersonalUsage low/)
    mounted.clickButton("PersonalUsage low")
    await mounted.republishAuth()
    assert.equal(header?.properties["aria-expanded"], false)
  } finally { mounted.dispose() }
})

test("the shared Authentication sheet submits and settles browser completion", async () => {
  const mounted = mountProviderBrowserLogin()
  try {
    await mounted.ready()
    // A browser opens a page only inside a tap, and the login answer arrives after the tap ended, so nothing opens
    // until the person taps the step's primary action, which opens the page inside that tap.
    assert.deepEqual(mounted.opened(), [])
    assert.equal(mounted.buttonClass(BROWSER_LOGIN_COPY.open), "primary")
    mounted.clickButton(BROWSER_LOGIN_COPY.open)
    assert.deepEqual(mounted.opened(), ["https://provider.example/authorize"])
    // One field takes either the code that the provider's page shows or the local address that it opened.
    assert.equal(mounted.inputLabel(), "Code or address")
    assert.match(mounted.text(), /copy the whole address from the address bar and paste it here/)
    assert.equal(mounted.finishDisabled(), true)

    mounted.typeCompletion("http://localhost/auth/callback?code=secret-code&state=expected")
    assert.equal(mounted.finishDisabled(), false)
    mounted.submit()
    await mounted.ready()

    const mutation = mounted.mutations().find((candidate) => candidate.type === "auth.login.complete")
    assert.ok(mutation)
    assert.equal(mutation.operationId, "browser-operation")
    assert.notEqual(typeof mutation.input, "string")
    assert.deepEqual(mounted.completionInputs(), ["http://localhost/auth/callback?code=secret-code&state=expected"])
    assert.equal(mounted.finishDisabled(), true)
    assert.match(mounted.text(), /Finishing login/)

    await mounted.settleFailure("OAuth state mismatch")
    assert.doesNotMatch(mounted.text(), /Finishing login/)
    assert.deepEqual(mounted.reports(), [{
      severity: "warning",
      message: "Flywheel could not connect ChatGPT: OAuth state mismatch. Log in again.",
    }])
  } finally {
    mounted.dispose()
  }
})

test("a refused login token shows its reason in place, and the same field takes the next one (PI-MODEL-112)", async () => {
  const hint = "No browser here? Paste a token from claude setup-token instead."
  const mounted = mountProviderBrowserLogin(undefined, undefined, { question: recoveryQuestion, manualResponse: Promise.resolve({
    kind: "browser", operationId: "browser-operation", providerId: "chatgpt", authorizeUri: "https://provider.example/authorize", token: { prefix: "made-up-", hint },
  }) })
  try {
    await mounted.ready()
    assert.ok(mounted.text().includes(hint))
    const field = mounted.field(BROWSER_LOGIN_COPY.placeholder)
    const submit = async (token: string) => { mounted.typeCompletion(token); mounted.submit(); await mounted.ready() }

    await submit("made-up-first")
    assert.equal(field.properties.type, "password")
    assert.equal(field.properties.readOnly, true)
    assert.match(mounted.text(), /Finishing login/)
    await mounted.refuse("Claude refused this token.", 1)
    assert.match(mounted.text(), /Claude refused this token\./)
    assert.doesNotMatch(mounted.text(), /Finishing login/)
    assert.equal(field.properties.readOnly, false)
    assert.equal(field.properties.value, "")

    // The next publication carries no notice, and the reason stays until the person tries again.
    await mounted.publishNoNotice()
    assert.match(mounted.text(), /Claude refused this token\./)

    await submit("made-up-second")
    assert.doesNotMatch(mounted.text(), /Claude refused this token\./)
    assert.match(mounted.text(), /Finishing login/)
    // An equal reason is a new refusal.
    await mounted.refuse("Claude refused this token.", 2)
    assert.match(mounted.text(), /Claude refused this token\./)
    assert.equal(field.properties.readOnly, false)

    assert.equal(mounted.field(BROWSER_LOGIN_COPY.placeholder), field, "a refusal must not replace the field")
    assert.deepEqual(mounted.completionInputs(), ["made-up-first", "made-up-second"])
    assert.ok(!mounted.mutations().some(({ type }) => type === "auth.login.cancel"))
    assert.deepEqual(mounted.reports(), [])
    await mounted.settleSuccess()
    assert.deepEqual(mounted.reports(), [{ severity: "info", message: "Connected to ChatGPT." }])
  } finally {
    mounted.dispose()
  }
})

test("a login that takes no token offers none", async () => {
  const mounted = mountProviderBrowserLogin()
  try {
    await mounted.ready()
    assert.equal(mounted.inputLabel(), "Code or address")
    assert.doesNotMatch(mounted.text(), /token/)
  } finally {
    mounted.dispose()
  }
})

test("the shared Authentication sheet offers the complete provider link and waits without a code", async () => {
  const mounted = mountProviderBrowserLogin({})
  try {
    await mounted.ready()
    assert.match(mounted.text(), /Waiting for ChatGPT/)
    assert.doesNotMatch(mounted.text(), /Enter this code/)
    assert.deepEqual(mounted.buttonLabels().filter((label) => label === "Open the page" || label === "Copy code"), ["Open the page"])
    mounted.clickButton("Open the page")
    assert.deepEqual(mounted.opened(), ["https://accounts.x.ai/oauth2/device?user_code=ABCD-1234"])
  } finally {
    mounted.dispose()
  }
})

test("the shared Authentication sheet continues from the pre-flight question to the device code and provider link", async () => {
  const prompt = { message: "GitHub Enterprise URL/domain (blank for github.com)", placeholder: "company.ghe.com", allowEmpty: true }
  const mounted = mountProviderBrowserLogin({ userCode: "ABCD-1234" }, undefined, undefined, prompt)
  try {
    await mounted.ready()
    assert.deepEqual(mounted.mutations(), [{ type: "auth.login", providerId: "chatgpt", profileId: "personal" }])
    assert.match(mounted.text(), /GitHub Enterprise URL\/domain/)
    mounted.typePromptAnswer("  company.ghe.com  ")
    mounted.submit()
    await mounted.ready()
    assert.deepEqual(mounted.mutations().at(-1), { type: "auth.login.answer", providerId: "chatgpt", operationId: "device-operation", answer: "company.ghe.com" })
    assert.match(mounted.text(), /Enter this code on the ChatGPT page/)
    assert.match(mounted.text(), /ABCD-1234/)
    assert.match(mounted.text(), /Waiting for ChatGPT/)
    assert.deepEqual(mounted.buttonLabels().filter((label) => label === "Open the page" || label === "Copy code"), ["Copy code", "Open the page"])
    mounted.clickButton("Open the page")
    assert.deepEqual(mounted.opened(), ["https://accounts.x.ai/oauth2/device?user_code=ABCD-1234"])
    mounted.clickButton("Cancel")
    assert.deepEqual(mounted.mutations().at(-1), { type: "auth.login.cancel", operationId: "device-operation" })
  } finally {
    mounted.dispose()
  }
})

test("the shared Authentication sheet asks before a paid account replaces the free-plan account: Replace confirms, Keep free account stores nothing (PI-MODEL-069)", async () => {
  const question = "This will replace your attached free subscription because we only allow multiple copies of paid subscriptions."
  const replacing = mountProviderBrowserLogin()
  try {
    await replacing.ready()
    await replacing.ask(question)
    assert.match(replacing.text(), /This will replace your attached free subscription/)
    replacing.clickButton("Replace")
    assert.match(replacing.text(), /Replacing the free-plan account/)
    await replacing.ready()
    assert.deepEqual(replacing.mutations().at(-1), { type: "auth.login.answer", providerId: "chatgpt", operationId: "browser-operation", answer: "confirm" })
    assert.deepEqual(replacing.reports(), [{ severity: "info", message: "Connected to ChatGPT." }])
  } finally {
    replacing.dispose()
  }
  const keeping = mountProviderBrowserLogin()
  try {
    await keeping.ready()
    await keeping.ask(question)
    keeping.clickButton("Keep free account")
    await keeping.ready()
    assert.deepEqual(keeping.mutations().at(-1), { type: "auth.login.cancel", operationId: "browser-operation" })
    assert.deepEqual(keeping.reports(), [{ severity: "info", message: "ChatGPT was not connected, and the free-plan account stays. Nothing was stored." }])
    assert.doesNotMatch(keeping.text(), /This will replace/)
  } finally {
    keeping.dispose()
  }
})

test("the shared Authentication sheet shows a free-plan refusal as the runtime states it, with no Log in again (PI-MODEL-069)", async () => {
  const mounted = mountProviderBrowserLogin()
  try {
    await mounted.ready()
    const refusal = "This ChatGPT account is on a free plan, and this profile already holds a ChatGPT account. Only paid accounts rotate, so a free-plan account can be the only ChatGPT account of a profile. Nothing was stored."
    await mounted.settleFailure(refusal, true)
    assert.deepEqual(mounted.reports(), [{ severity: "warning", message: `Flywheel could not connect ChatGPT: ${refusal}` }])
  } finally {
    mounted.dispose()
  }
})
