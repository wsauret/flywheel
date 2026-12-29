import assert from "node:assert/strict"
import { test } from "node:test"
import { BROWSER_LOGIN_COPY } from "../../../../../src/protocol/client/auth/provider-account-copy.js"
import { mountProviderBrowserLogin } from "./providers-sheet-loader-fixture.js"

const recoveryQuestion = { questionId: "episode-background", providerId: "claude_agent_sdk", instanceId: "account-background", profileId: "background", profileDisplayName: "Background", providerDisplayName: "Anthropic Subscription", accountDisplayName: "person@example.invalid" }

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

test("Continue keeps its focus while the runtime reads the answer, and sends one answer", async () => {
  const held = Promise.withResolvers<void>()
  const mounted = mountProviderBrowserLogin({ userCode: "ABCD-1234", held: held.promise }, undefined, undefined, { message: "Company domain" })
  try {
    await mounted.ready()
    const answers = () => mounted.mutations().flatMap(mutation => mutation.type === "auth.login.answer" ? [mutation.answer] : [])
    const button = mounted.elements().find(node => node.tag === "button" && node.textContent === "Continue")
    assert.ok(button)
    button.focus()
    const holds = () => {
      assert.notEqual(button.properties.disabled, true, "a native disabled button loses the keyboard focus")
      assert.equal(button.properties["aria-disabled"], true)
    }
    holds()
    mounted.submit()
    assert.deepEqual(answers(), [], "an empty answer is not sent")
    mounted.typePromptAnswer("first.example")
    assert.equal(button.properties["aria-disabled"], undefined)
    mounted.submit()
    await mounted.ready()
    holds()
    assert.equal(button.properties["aria-busy"], true)
    mounted.typePromptAnswer("second.example")
    holds()
    mounted.submit()
    await mounted.ready()
    assert.deepEqual(answers(), ["first.example"])
    assert.equal(mounted.field("Company domain").properties.value, "second.example", "a refused submit keeps the text")
    assert.ok(mounted.elements().includes(button))
    assert.equal(button.ownerDocument.activeElement, button)
    held.resolve()
    await mounted.ready()
    await mounted.ready()
    assert.match(mounted.text(), /ABCD-1234/)
  } finally { mounted.dispose() }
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
