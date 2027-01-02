import assert from "node:assert/strict"
import { test } from "node:test"
import type { RuntimeAuthLoginResult } from "../../../../../src/protocol/auth/auth-login-protocol-types.js"
import { mountProviderBrowserLogin } from "./providers-sheet-loader-fixture.js"

const OLLAMA_ROW = { providerId: "ollama", kind: "singleton", source: "keyless", expired: false, modelCapable: true, loginMethod: "none", statusRank: 50, group: "model", displayName: "ollama", accounts: [], server: { id: "ollama", section: "local_providers", api: "chat-completions", removable: true } } as const
const REJECTED_BOX_ROW = { providerId: "rejected-local:box", kind: "singleton", source: "misconfigured", expired: false, modelCapable: false, loginMethod: "none", statusRank: 50, group: "model", displayName: "[local_providers.box] (rejected)", accounts: [], detail: "base_url must be an http(s) URL.", server: { id: "box", section: "local_providers", removable: true } } as const

const ADD_SERVER = "Add server"
const CORP_ROW = { providerId: "corp", kind: "singleton", source: "stored_key", expired: false, modelCapable: true, loginMethod: "api-key", statusRank: 50, group: "model", displayName: "corp", accounts: [], server: { id: "corp", section: "custom_providers", api: "responses", removable: false } } as const

test("Add server prefills the suggested address, adds it, and shows its models until Done", async () => {
  const mounted = mountProviderBrowserLogin(undefined, [], undefined, undefined, undefined, undefined, { suggestion: "http://localhost:11434", add: () => ({ ok: true, id: "ollama", baseUrl: "http://localhost:11434/v1", models: ["inkling-2-mini:latest", "granite-5"] }) })
  try {
    await mounted.ready()
    mounted.clickButton(ADD_SERVER)
    await mounted.ready()
    assert.equal(mounted.serverAddress(), "http://localhost:11434")
    assert.equal(mounted.field("Server address").properties.textSelected, true, "another address replaces the suggestion")
    assert.match(mounted.text(), /Found a server on a usual port/)
    mounted.submit()
    await mounted.ready()
    assert.deepEqual(mounted.mutations().at(-1), { type: "auth.server.add", address: "http://localhost:11434" })
    assert.match(mounted.text(), /Added ollama: 2 models at http:\/\/localhost:11434\/v1\./)
    assert.deepEqual(mounted.elements().filter((node) => node.tag === "li").map((node) => node.textContent), ["inkling-2-mini:latest", "granite-5"])
    assert.ok(!mounted.buttonLabels().includes("Cancel"), "an added server has nothing to cancel")
    mounted.publishProviders([OLLAMA_ROW])
    mounted.clickButton("Done")
    assert.equal(mounted.card("ollama")?.properties.focused, true, "the person lands on the new card")
    assert.deepEqual(mounted.reports(), [])
  } finally { mounted.dispose() }
})

test("Add server holds the form and Cancel while the runtime checks, and an edit clears the found line and the refusal", async () => {
  let finish: () => void = () => {}
  const mounted = mountProviderBrowserLogin(undefined, [], undefined, undefined, undefined, undefined, { suggestion: "http://localhost:11434", add: () => new Promise((resolve) => { finish = () => resolve({ ok: false, error: "Could not connect to http://localhost:11434/v1/models." }) }) })
  try {
    await mounted.ready()
    mounted.clickButton(ADD_SERVER)
    await mounted.ready()
    mounted.submit()
    await mounted.ready()
    assert.equal(mounted.buttonDisabled("Cancel"), true)
    assert.equal(mounted.field("Server address").properties.readOnly, true, "the answer is about the address that was sent")
    finish()
    await mounted.ready()
    assert.equal(mounted.buttonDisabled("Cancel"), false)
    assert.equal(mounted.field("Server address").properties.readOnly, false)
    assert.match(mounted.text(), /Could not connect to http:\/\/localhost:11434\/v1\/models\./)
    assert.equal(mounted.serverAddress(), "http://localhost:11434")
    mounted.typeServerAddress("http://localhost:1234")
    assert.doesNotMatch(mounted.text(), /Found a server|Could not connect/)
    assert.deepEqual(mounted.reports(), [])
  } finally { mounted.dispose() }
})

test("Add server asks for the key that the server wants, refuses a wrong one in place, and keeps the address (PI-MODEL-098)", async () => {
  const keys: (string | undefined)[] = []
  const mounted = mountProviderBrowserLogin(undefined, [], undefined, undefined, undefined, undefined, { suggestion: null, add: (_address, key) => {
    keys.push(key)
    if (key === "right-key") return { ok: true, id: "corp", baseUrl: "https://llm.corp.example/v1", models: ["corp-alias"] }
    return { ok: false, needsKey: true, error: key === undefined ? "The server needs an API key (HTTP 401)." : "The server refused this API key (HTTP 401)." }
  } })
  try {
    await mounted.ready()
    mounted.clickButton(ADD_SERVER)
    await mounted.ready()
    const address = mounted.field("Server address")
    assert.equal(address.properties.focused, true, "the row that opened the step is gone, so its field takes the focus")
    mounted.typeServerAddress("https://llm.corp.example")
    assert.ok(!mounted.elements().some((node) => node.properties.type === "password"), "no key is asked for before the server wants one")
    mounted.submit()
    await mounted.ready()
    const key = mounted.field("API key")
    assert.equal(key.properties.type, "password")
    assert.equal(key.properties.focused, true)
    assert.match(mounted.text(), /Paste the API key for https:\/\/llm\.corp\.example\. Flywheel keeps it in the Personal profile/)
    assert.match(mounted.text(), /needs an API key/)
    assert.equal(mounted.buttonDisabled("Add server"), true)

    mounted.typeKey("wrong-key")
    mounted.submit()
    await mounted.ready()
    assert.match(mounted.text(), /refused this API key/)
    assert.equal(mounted.field("API key"), key, "the refusal keeps the field")
    assert.equal(key.properties.value, "")
    assert.equal(mounted.field("Server address"), address)
    assert.equal(mounted.serverAddress(), "https://llm.corp.example")

    mounted.typeKey(" right-key ")
    mounted.submit()
    await mounted.ready()
    assert.deepEqual(keys, [undefined, "wrong-key", "right-key"])
    const sent = mounted.mutations().at(-1)
    assert.ok(sent?.type === "auth.server.add")
    assert.equal(sent.address, "https://llm.corp.example")
    assert.equal(sent.profileId, "personal", "the profile that the sheet shows gets the key")
    assert.doesNotMatch(JSON.stringify(mounted.mutations()), /wrong-key|right-key/)
    assert.match(mounted.text(), /Added corp: 1 model at https:\/\/llm\.corp\.example\/v1\./)
    assert.doesNotMatch(mounted.text(), /wrong-key|right-key/)
  } finally { mounted.dispose() }
})

test("Add server never sends a key to another address than the one that asked for it", async () => {
  const sent: { readonly address: string; readonly keyed: boolean }[] = []
  const mounted = mountProviderBrowserLogin(undefined, [], undefined, undefined, undefined, undefined, { suggestion: null, add: (address, key) => {
    sent.push({ address, keyed: key !== undefined })
    return { ok: false, needsKey: true, error: "The server needs an API key (HTTP 401)." }
  } })
  try {
    await mounted.ready()
    mounted.clickButton(ADD_SERVER)
    await mounted.ready()
    mounted.typeServerAddress("https://one.example")
    mounted.submit()
    await mounted.ready()
    mounted.typeKey("key-of-one")
    mounted.typeServerAddress("https://two.example")
    mounted.submit()
    await mounted.ready()
    assert.deepEqual(sent, [{ address: "https://one.example", keyed: false }, { address: "https://two.example", keyed: false }])
    assert.equal(mounted.field("API key").properties.value, "")
  } finally { mounted.dispose() }
})

test("Add server keeps the profile that its key step names when the active profile changes", async () => {
  const mounted = mountProviderBrowserLogin(undefined, [], undefined, undefined, undefined, undefined, { suggestion: null, add: () => ({ ok: false, needsKey: true, error: "The server needs an API key." }) })
  try {
    await mounted.ready()
    mounted.clickButton(ADD_SERVER)
    await mounted.ready()
    mounted.typeServerAddress("https://llm.corp.example")
    mounted.submit()
    await mounted.ready()
    mounted.typeKey("wrong-key")
    mounted.switchToEmptyProfile()
    for (const key of ["wrong-key", "next-key"]) {
      mounted.typeKey(key)
      assert.match(mounted.text(), /Flywheel keeps it in the Personal profile/)
      mounted.submit()
      await mounted.ready()
      const sent = mounted.mutations().at(-1)
      assert.ok(sent?.type === "auth.server.add")
      assert.equal(sent.profileId, "personal")
    }
    mounted.typeServerAddress("https://other.example")
    mounted.submit()
    await mounted.ready()
    assert.match(mounted.text(), /Flywheel keeps it in the Work profile/, "another address starts another key step")
  } finally { mounted.dispose() }
})

test("Add server shows no model list for a server that lists none", async () => {
  const mounted = mountProviderBrowserLogin(undefined, [], undefined, undefined, undefined, undefined, { suggestion: "http://localhost:11434", add: () => ({ ok: true, id: "ollama", baseUrl: "http://localhost:11434/v1", models: [] }) })
  try {
    await mounted.ready()
    mounted.clickButton(ADD_SERVER)
    await mounted.ready()
    mounted.submit()
    await mounted.ready()
    assert.match(mounted.text(), /Added ollama: 0 models at/)
    assert.ok(!mounted.elements().some((node) => node.tag === "ul"))
    assert.ok(mounted.buttonLabels().includes("Done"))
  } finally { mounted.dispose() }
})

test("a server's card offers Disconnect while the profile holds its key, then Remove on the same button (PI-MODEL-098)", async () => {
  const mounted = mountProviderBrowserLogin(undefined, [CORP_ROW])
  try {
    await mounted.ready()
    assert.match(mounted.text(), /corpResponses APIConnected/)
    const header = mounted.elements().find(node => node.tag === "button" && node.textContent.startsWith("corp"))
    assert.ok(header)
    assert.equal(header.properties["aria-expanded"], false)
    mounted.clickButton(header.textContent)
    assert.equal(header.properties["aria-expanded"], true)
    assert.deepEqual(mounted.cards().find((card) => card.text.startsWith("corp"))?.buttons, [header.textContent, "Available models", "Replace key", "Disconnect"])
    const button = mounted.elements().find((node) => node.tag === "button" && node.textContent === "Disconnect")
    mounted.clickButton("Disconnect")
    await mounted.ready()
    assert.match(mounted.confirmations()[0]?.detail ?? "", /\[custom_providers\.corp\] stays in flywheel\.toml/)
    assert.deepEqual(mounted.mutations().at(-1), { type: "auth.account.disconnect", providerId: "corp", profileId: "personal" })

    mounted.publishProviders([{ ...CORP_ROW, source: "unconfigured", server: { ...CORP_ROW.server, removable: true } }])
    assert.deepEqual(mounted.cards().find((card) => card.text.startsWith("corp"))?.buttons, [header.textContent, "Connect", "Remove"])
    assert.equal(mounted.elements().find((node) => node.tag === "button" && node.textContent === "Remove"), button)
    mounted.clickButton("Remove")
    await mounted.ready()
    assert.equal(mounted.confirmations()[1]?.title, "Remove corp?")
    assert.match(mounted.confirmations()[1]?.detail ?? "", /removes \[custom_providers\.corp\]/)
    assert.deepEqual(mounted.mutations().at(-1), { type: "auth.server.remove", id: "corp", section: "custom_providers" })
    assert.deepEqual(mounted.reports(), [{ severity: "info", message: "corp disconnected." }, { severity: "info", message: "Removed corp." }])
  } finally { mounted.dispose() }
})

test("a server without a key offers Remove alone, also when its entry is misconfigured", async () => {
  const mounted = mountProviderBrowserLogin(undefined, [OLLAMA_ROW, REJECTED_BOX_ROW])
  try {
    await mounted.ready()
    const buttons = (name: string) => mounted.cards().find((card) => card.text.startsWith(name))?.buttons
    assert.deepEqual(buttons("ollama"), ["Remove", "Available models"])
    assert.doesNotMatch(mounted.text(), /Chat Completions|Responses/)
    assert.deepEqual(buttons("[local_providers.box]"), ["Remove"])
    mounted.publishProviders([REJECTED_BOX_ROW])
    mounted.clickButton("Remove")
    await mounted.ready()
    assert.deepEqual(mounted.mutations().at(-1), { type: "auth.server.remove", id: "box", section: "local_providers" })
    mounted.publishProviders([{ ...REJECTED_BOX_ROW, server: { id: "box", section: "custom_providers", removable: false } }])
    assert.deepEqual(buttons("[local_providers.box]"), [], "an entry whose key the profile holds is fixed first")
  } finally { mounted.dispose() }
})

test("the status of Add server has a permanent place under the button, so no answer moves the button", async () => {
  const mounted = mountProviderBrowserLogin(undefined, [], undefined, undefined, undefined, undefined, { suggestion: null, add: () => ({ ok: false, error: "Could not connect." }) })
  try {
    mounted.clickButton(ADD_SERVER)
    const status = () => mounted.elements().find((node) => node.tag === "p" && node.properties.role === "status")
    const line = status()
    assert.ok(line)
    assert.match(line.textContent, /Looking for a server/)
    const all = mounted.elements()
    assert.ok(all.indexOf(line) > all.findIndex((node) => node.tag === "button" && node.properties.type === "submit"))
    await mounted.ready()
    assert.equal(line.textContent, "")
    assert.equal(status(), line)
    mounted.typeServerAddress("http://localhost:1234")
    mounted.submit()
    await mounted.ready()
    assert.equal(line.textContent, "Could not connect.")
    assert.equal(status(), line)
  } finally { mounted.dispose() }
})

test("Add server keeps its address and half-typed key while a login that the runtime asked for runs, fails, or is cancelled", async () => {
  const question = { questionId: "login-1", providerId: "chatgpt", instanceId: "one", profileId: "personal", profileDisplayName: "Personal", providerDisplayName: "ChatGPT", accountDisplayName: "Account one" }
  for (const end of ["fail", "cancel"] as const) {
    const answer = Promise.withResolvers<RuntimeAuthLoginResult>()
    const mounted = mountProviderBrowserLogin(undefined, [], { question, response: answer.promise, manualResponse: answer.promise }, undefined, undefined, undefined, { suggestion: null, add: () => ({ ok: false, needsKey: true, error: "The server needs an API key." }) })
    try {
      await mounted.ready()
      mounted.clickButton(ADD_SERVER)
      await mounted.ready()
      mounted.typeServerAddress("https://llm.corp.example")
      mounted.submit()
      await mounted.ready()
      mounted.typeKey("half-ty")
      const fields = [mounted.field("Server address"), mounted.field("API key")]
      mounted.focus({ kind: "reconnect-account", question })
      assert.match(mounted.text(), /Connect ChatGPT/)
      if (end === "cancel") mounted.clickButton("Cancel")
      else answer.reject(new Error("offline"))
      await mounted.ready()
      assert.doesNotMatch(mounted.text(), /Connect ChatGPT/)
      assert.ok(mounted.field("Server address") === fields[0] && mounted.field("API key") === fields[1], end)
      assert.deepEqual(fields.map((field) => field?.properties.value), ["https://llm.corp.example", "half-ty"])
      assert.ok(fields.every((field) => !field?.closest("[hidden]")))
    } finally { mounted.dispose() }
  }
})
