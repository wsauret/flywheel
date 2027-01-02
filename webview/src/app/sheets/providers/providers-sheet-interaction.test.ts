import assert from "node:assert/strict"
import { test } from "node:test"
import type { SubscriptionSpendConsentMutationResult, SubscriptionSpendConsentView } from "../../../../../src/protocol/auth/subscription-spend-consent-protocol-types.js"
import { nodes } from "../../../test-support/render-ownership-host-fixture.js"
import { mountProviderBrowserLogin } from "./providers-sheet-loader-fixture.js"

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
    mounted.clickButton("Anthropic Subscriptionperson@example.comConnected")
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
    assert.match(mounted.text(), /API keys and servers.*Exa API Key · SearchConnected/s)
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
      mounted.clickButton("ChatGPTPersonalConnected")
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
        assert.equal(input.properties["aria-busy"], true)
        assert.doesNotMatch(mounted.text(), /Saving/)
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

test("subscriptions and keys stand in their own sections, one row for each provider", () => {
  const key = { ...firstParty, displayName: "OpenAI API Key", keyHint: "••••GLUA" }
  const server = { ...firstParty, providerId: "corp", displayName: "corp", keyHint: "$CORP_KEY", server: { id: "corp", section: "custom_providers", api: "responses", removable: false } } as const
  const needsKey = { ...key, providerId: "google_api", displayName: "Google API Key", source: "invalid" } as const
  const plan = { ...provider, accounts: [{ ...provider.accounts[0], plan: "Plus" }] }
  const mounted = mountProviderBrowserLogin(undefined, [key, server, plan, needsKey])
  try {
    assert.match(mounted.text(), /SubscriptionsPaid use off: settings unreadableChatGPTPersonal · PlusConnected.*API keys and serversGoogle API Key••••GLUANeeds attention.*corpResponses API · \$CORP_KEYConnected.*OpenAI API Key••••GLUAConnected.*Add a provider/s)
    mounted.publishProviders([key])
    assert.doesNotMatch(mounted.text(), /Subscriptions/)
    mounted.publishProviders([plan])
    assert.doesNotMatch(mounted.text(), /API keys and servers/)
  } finally { mounted.dispose() }
})

test("a second account arrives and leaves without a change of the first account's row, details, or focus", () => {
  const second = { ...provider.accounts[0], instanceId: "second", accountCorrelationId: "second", displayLabel: "Work" }
  const mounted = mountProviderBrowserLogin(undefined, [provider], undefined, undefined, { consent, response: async () => ({ kind: "committed", consent }) })
  try {
    const row = mounted.row("ChatGPT")
    assert.ok(row)
    assert.equal(row.textContent, "ChatGPTPersonalConnected")
    mounted.clickButton(row.textContent)
    const checkbox = mounted.checkboxes()[0]
    row.focus()
    for (const { accounts, names } of [
      { accounts: [second, provider.accounts[0]], names: ["ChatGPT", "PersonalConnected", "WorkConnected"] },
      { accounts: [provider.accounts[0]], names: ["ChatGPTPersonalConnected"] },
    ]) {
      mounted.publishProviders([{ ...provider, accounts }])
      assert.deepEqual(mounted.rows().map(node => node.textContent), names)
      assert.ok(mounted.rows().includes(row))
      assert.equal(row.properties["aria-expanded"], true)
      assert.equal(row.ownerDocument.activeElement, row)
      assert.equal(mounted.checkboxes()[0], checkbox)
    }
  } finally { mounted.dispose() }
})

test("a provider's problem stands under the row that it is about", () => {
  const problem = "Stored authentication data is malformed."
  const broken = { ...provider, attention: { kind: "malformed", message: problem } } as const
  const mounted = mountProviderBrowserLogin(undefined, [broken])
  try {
    assert.match(mounted.text(), /ChatGPTPersonalNeeds attentionStored authentication data is malformed\./)
    mounted.publishProviders([{ ...broken, accounts: [...broken.accounts, { ...broken.accounts[0], instanceId: "second", accountCorrelationId: "second", displayLabel: "Work" }] }])
    assert.match(mounted.text(), /ChatGPTStored authentication data is malformed\.PersonalNeeds attention/)
    assert.equal(mounted.text().split(problem).length, 2)
  } finally { mounted.dispose() }
})

test("Add a provider starts a new login even with an expired account", async () => {
  const mounted = mountProviderBrowserLogin(undefined, [{ ...provider, accounts: [{ ...provider.accounts[0], expired: true }] }, firstParty])
  try {
    assert.match(mounted.text(), /Subscriptions.*ChatGPT.*PersonalExpired.*API keys and servers.*OpenAI.*Add a provider.*ChatGPT.*Add server.*Manage profiles/s)
    assert.doesNotMatch(mounted.text(), /Active profile|ProfileThis session|Which account|Add or reconnect/)
    assert.equal(mounted.buttonLabels().includes("OpenAI"), false)
    mounted.clickButton("ChatGPTPersonalExpired")
    const header = mounted.row("ChatGPT")
    assert.equal(header?.properties["aria-expanded"], true)
    mounted.clickButton("ChatGPT")
    await mounted.ready()
    assert.deepEqual(mounted.mutations(), [{ type: "auth.login", providerId: "chatgpt", profileId: "personal" }])
    mounted.clickButton("Cancel")
    assert.equal(mounted.row("ChatGPT") === header, true)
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
    mounted.clickButton("ChatGPTAliceExpired")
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
    mounted.clickButton("ChatGPTPersonalExpired")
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
    assert.ok(mounted.checkboxes().every((box) => box.properties["aria-disabled"] === true), "the chat's modes stand in until the defaults arrive")
    mounted.tickMode(0, true)
    assert.deepEqual([mounted.reports(), mounted.mutations()], [[], []])
    mounted.publishDefaults([work], defaults)
    assert.equal(mounted.row("ChatGPT")?.properties["aria-expanded"], true)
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
    const header = mounted.row("ChatGPT")
    assert.equal(header?.properties["aria-expanded"], false)
    mounted.clickButton("ChatGPTPersonalConnected")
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
    const row = checkbox.closest(".mode-row")
    assert.equal(row?.properties["aria-busy"], true, "the row shows the work, and no word moves the rows below")
    assert.doesNotMatch(mounted.text(), /Saving/)
    assert.ok(!mounted.buttonLabels().includes("Save"))
    mounted.publishConsent(accepted)
    pending.resolve({ kind: "committed", consent: accepted })
    await mounted.consentSettled()
    assert.equal(mounted.checkboxes()[0], checkbox)
    assert.equal(checkbox.properties.checked, true)
    assert.equal(header?.properties["aria-expanded"], true)
    assert.deepEqual([checkbox.properties["aria-busy"], row?.properties["aria-busy"]], [undefined, undefined])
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
    mounted.clickButton("ChatGPTPersonalConnected")
    const pendingConsent = { ...consent, accounts: consent.accounts.map(account => ({ ...account, providerStatus: "warning" as const, modes: [
      { mode: "prepaid" as const, envelopeId: "prepaid", decision: "unreviewed" as const, evidence: { kind: "prepaid" as const, availability: "available" as const } },
    ] })) }
    mounted.publishConsent(pendingConsent)
    assert.equal(header?.properties["aria-expanded"], true)
    assert.equal(mounted.checkboxes()[0], checkbox)
    assert.match(mounted.text(), /PersonalUsage low/)
    mounted.clickButton("ChatGPTPersonalUsage low")
    await mounted.republishAuth()
    assert.equal(header?.properties["aria-expanded"], false)
  } finally { mounted.dispose() }
})

test("the heading states what to review and why paid use cannot be read, so neither moves a row", async () => {
  const review = { ...consent, accounts: consent.accounts.map(account => ({ ...account, modes: [{ mode: "prepaid" as const, envelopeId: "prepaid", decision: "unreviewed" as const, evidence: { kind: "prepaid" as const, availability: "available" as const } }] })) }
  const answered = { ...review, accounts: review.accounts.map(account => ({ ...account, modes: account.modes.map(mode => ({ ...mode, decision: "accepted" as const })) })) }
  const mounted = mountProviderBrowserLogin(undefined, [provider], undefined, undefined, { consent: review, response: () => Promise.resolve({ kind: "storage-failure" }) })
  try {
    await mounted.ready()
    const card = mounted.elements().find(node => node.properties.class === "provider-card")
    const list = card?.parent
    assert.ok(card && list)
    const listed = () => list.children.filter(node => node.tag !== undefined)
    const rows = listed()
    const status = nodes(list).find(node => node.properties.class === "provider-review")
    assert.ok(status)
    const row = mounted.checkboxes()[0]?.parent
    assert.ok(row)
    const lines = () => nodes(row).filter(node => String(node.properties.class).startsWith("mode-details")).length
    const before = lines()
    assert.match(mounted.text(), /Subscriptions1 paid mode needs review/)
    mounted.publishConsent(answered)
    assert.doesNotMatch(mounted.text(), /needs review/)
    assert.deepEqual(listed(), rows)
    assert.equal(lines(), before, "the row that was answered keeps the line of its note")
    const unavailable = { kind: "unavailable", profileId: "personal", message: "Flywheel could not read this profile's paid-use settings. Paid use is off until it can." } as const
    mounted.publishConsent(unavailable)
    assert.equal(status.textContent, "Paid use off: settings unreadable")
    assert.equal(status.properties.title, unavailable.message)
    assert.deepEqual(listed(), rows)
    mounted.publishConsent(review)
    assert.equal(status.textContent, "1 paid mode needs review")
    assert.equal(status.properties.title, undefined)
    assert.deepEqual(listed(), rows)
    assert.equal(mounted.elements().find(node => node.properties.class === "provider-card"), card)
    mounted.publishConsent(unavailable)
    mounted.publishProviders([firstParty])
    assert.match(mounted.text(), /API keys and serversPaid use off: settings unreadable/, "the reason stays when no subscription is listed")
    mounted.publishProviders([firstParty, provider])
    assert.match(mounted.text(), /SubscriptionsPaid use off: settings unreadable/)
    assert.equal(mounted.text().split("Paid use off").length, 2, "one heading states it")
  } finally { mounted.dispose() }
})

test("Authentication names an authentication file that it cannot read, and Refresh says when it has ended", async () => {
  const mounted = mountProviderBrowserLogin(undefined, [provider])
  try {
    await mounted.ready()
    const card = mounted.elements().find(node => node.properties.class === "provider-card")
    assert.ok(card)
    mounted.publishFileAttention({ kind: "unsafe_path", path: "/profiles/default/auth.json", message: "The authentication file path is unsafe." })
    assert.match(mounted.text(), /The authentication file path is unsafe\. Repair \/profiles\/default\/auth\.json\./)
    assert.equal(mounted.elements().find(node => node.properties.class === "provider-card"), card)
    mounted.clickButton("Refresh")
    await mounted.ready()
    await mounted.ready()
    assert.deepEqual(mounted.reports(), [{ severity: "info", message: "Refreshed provider status for the Personal profile." }])
  } finally { mounted.dispose() }
})

test("an equal auth view keeps the Available models buttons and their focus", async () => {
  const listed = { ...provider, source: "oauth" as const }
  const mounted = mountProviderBrowserLogin(undefined, [listed], undefined, undefined, { consent, response: () => Promise.resolve({ kind: "storage-failure" }) })
  try {
    await mounted.ready()
    const buttons = () => mounted.elements().filter(node => node.tag === "button" && node.textContent === "Available models")
    const before = buttons()
    assert.ok(before[0])
    before[0].focus()
    await mounted.republishAuth()
    assert.deepEqual(buttons(), before)
    assert.equal(before[0].ownerDocument.activeElement, before[0])
  } finally { mounted.dispose() }
})
