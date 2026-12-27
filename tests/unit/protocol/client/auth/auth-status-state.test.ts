import { expect, test } from "bun:test"
import { loginQuestions } from "../../../../../src/protocol/client/auth-login.js"
import { authStatusReading } from "../../../../../src/protocol/client/auth/auth-status-state.js"
import { accountReading, LOGIN_QUESTION_COPY } from "../../../../../src/protocol/client/auth/provider-account-copy.js"
import type { RuntimeAuthLoginQuestion } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"

test("a renewable login needs no repair unless the provider refused it", () => {
  const account = { instanceId: "one", accountCorrelationId: "id", identity: "me", displayLabel: "me", source: "oauth", expired: true } as const
  const renewable = { ...account, renewable: true } as const
  const reading = accountReading({}, renewable)
  expect(authStatusReading(reading.status).text).toBe("Connected")
  expect(reading.repair).toBeUndefined()
  expect(accountReading({}, account).repair).toBe("Reconnect")
  expect(authStatusReading({ ...renewable, attention: { kind: "login-rejected", message: "Denied" } }).text).toBe("Needs attention")
})

test("login questions preserve owner order across foreground scopes and accept older views", () => {
  const first: RuntimeAuthLoginQuestion = { questionId: "one", providerId: "provider", instanceId: "account", profileId: "b", profileDisplayName: "Profile B", providerDisplayName: "Provider", accountDisplayName: "person@example.com" }
  const second = { ...first, questionId: "two" }
  expect(loginQuestions(undefined)).toEqual([])
  expect(loginQuestions({})).toEqual([])
  const questions = [first, second]
  expect(loginQuestions({ loginQuestions: questions })).toBe(questions)
  expect(LOGIN_QUESTION_COPY.detail(first)).toContain("person@example.com")
  expect(LOGIN_QUESTION_COPY.detail(first)).toContain("Profile B")
  expect(LOGIN_QUESTION_COPY.detail(first)).toContain("this project")
  expect(LOGIN_QUESTION_COPY.detail(first)).toContain("login error")
})
