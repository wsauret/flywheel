import { createSignal, Show } from "solid-js"

import type { LoginStep } from "../../../../../../src/protocol/client/auth-login.js"
import { BROWSER_LOGIN_COPY } from "../../../../../../src/protocol/client/auth/provider-account-copy.js"

/** The browser step of a login: the provider's page, and one field for what the person brings back from it. When the
 *  runtime refuses a login token, the step says why and the same field takes the next one. It lives as long as its
 *  login, because every login starts with the working step. */
export function BrowserLoginStep(props: {
  readonly step: Extract<LoginStep, { kind: "browser" }>
  readonly busy: boolean
  readonly canOpen: boolean
  readonly onOpen: (url: string) => void
  readonly onComplete: (operationId: string, input: string) => void
}) {
  const [input, setInput] = createSignal("")
  /** How many refusals the login had when the person last submitted. The next refusal opens the field again. */
  const [submittedAfter, setSubmittedAfter] = createSignal<number>()
  const submitted = () => submittedAfter() === (props.step.refusal?.attempt ?? 0)
  const locked = () => props.busy || submitted()
  const refusal = () => (submitted() ? undefined : props.step.refusal?.message)
  const submit = () => {
    const trimmed = input().trim()
    if (trimmed.length === 0 || locked()) return
    setSubmittedAfter(props.step.refusal?.attempt ?? 0)
    props.onComplete(props.step.operationId, trimmed)
    setInput("")
  }
  return (
    <>
      <p class="login-lead">{props.step.provider.lead ?? BROWSER_LOGIN_COPY.lead(props.step.provider.displayName)} {BROWSER_LOGIN_COPY.paste}</p>
      <Show when={props.canOpen} fallback={<p class="login-lead">{props.step.authorizeUri}</p>}>
        <div class="login-actions">
          <button class="primary" type="button" onClick={() => props.onOpen(props.step.authorizeUri)}>{BROWSER_LOGIN_COPY.open}</button>
        </div>
      </Show>
      <form class="login-form" onSubmit={(event) => { event.preventDefault(); submit() }}>
        <Show when={props.step.token}>{(token) => <p class="login-lead">{token().hint}</p>}</Show>
        {/* A code and a login token are both secrets, so the field never shows its text. A locked field is read-only and
            not disabled, so it keeps the focus for another try. */}
        <input class="sheet-input" type="password" aria-label={BROWSER_LOGIN_COPY.placeholder} autocomplete="off" spellcheck={false} placeholder={BROWSER_LOGIN_COPY.placeholder} value={input()} readOnly={locked()} onInput={(event) => setInput(event.currentTarget.value)} />
        <div class="login-actions">
          <button class="primary" type="submit" aria-disabled={locked() || input().trim().length === 0 || undefined}>Finish login</button>
        </div>
      </form>
      <p classList={{ "card-problem": refusal() !== undefined, "login-wait": refusal() === undefined }} role="status" aria-busy={refusal() === undefined || undefined}>
        {refusal() ?? (submitted() ? BROWSER_LOGIN_COPY.submitted : `Waiting for ${props.step.provider.displayName}…`)}
      </p>
    </>
  )
}
