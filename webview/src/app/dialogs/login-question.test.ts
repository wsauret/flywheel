import { expect, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import type { RuntimeAuthLoginQuestion, RuntimeAuthView } from "../../../../src/protocol/auth/auth-status-protocol-types.js"
import { observeLoginQuestions } from "./login-question.js"
import { SUBSCRIPTION_SPEND_DETECTION_FAILURE_MESSAGE } from "../../../../src/protocol/auth/subscription-spend-consent-protocol-types.js"

const question: RuntimeAuthLoginQuestion = { questionId: "episode-b", providerId: "claude_agent_sdk", instanceId: "account-b", profileId: "b", profileDisplayName: "Background", providerDisplayName: "Anthropic Subscription", accountDisplayName: "long-personal-account@example.invalid" }
function view(questions: readonly RuntimeAuthLoginQuestion[]): RuntimeAuthView {
  return { loginQuestions: questions, providers: [], warnings: [], profile: { id: "foreground", displayName: "Foreground", source: "default", availableProfiles: [] }, subscriptionSpendConsent: { kind: "unavailable", profileId: "foreground", message: SUBSCRIPTION_SPEND_DETECTION_FAILURE_MESSAGE } }
}
test("project questions target their captured account once and owner removal sends no decline", async () => {
  await createRoot(async (dispose) => {
    const [auth, setAuth] = createSignal<RuntimeAuthView | undefined>(view([question]))
    const answers: ((yes: boolean) => void)[] = []
    const opened: unknown[] = []
    const declined: unknown[] = []
    observeLoginQuestions({
      auth,
      confirm: (_request, signal) => new Promise((resolve) => { answers.push(resolve); signal?.addEventListener("abort", () => resolve(false), { once: true }) }),
      open: (target) => { opened.push(target) },
      decline: async (target) => { declined.push(target) },
      failed: () => {},
    })
    try {
      await Promise.resolve()
      setAuth(view([{ ...question }]))
      await Promise.resolve()
      expect(answers).toHaveLength(1)
      answers[0]!(true)
      await Promise.resolve()
      expect(opened).toEqual([question])
      setAuth(view([{ ...question, questionId: "next" }]))
      await Promise.resolve()
      expect(answers).toHaveLength(2)
      setAuth(view([]))
      await Promise.resolve()
      expect(declined).toEqual([])
    } finally { dispose() }
  })
})

test("a failed decline asks again, but a delivered No settles the exact episode", async () => {
  await createRoot(async (dispose) => {
    const [auth, publish] = createSignal(view([question]))
    const answers: ((yes: boolean) => void)[] = []
    const declined: string[] = []
    const failure = new Error("transport disconnected")
    const failures: unknown[] = []
    observeLoginQuestions({
      auth,
      confirm: () => new Promise((resolve) => { answers.push(resolve) }),
      open: () => { throw new Error("No must not open a login") },
      decline: async (target) => {
        declined.push(target.questionId)
        if (declined.length === 1) throw failure
      },
      failed: (cause) => { failures.push(cause) },
    })
    try {
      await Promise.resolve()
      answers[0]!(false)
      await Bun.sleep(0)
      publish(view([question]))
      expect(answers).toHaveLength(2)
      answers[1]!(false)
      await Bun.sleep(0)
      publish(view([question]))
      expect(answers).toHaveLength(2)
      expect(declined).toEqual(["episode-b", "episode-b"])
      expect(failures).toEqual([failure])
    } finally { dispose() }
  })
})
