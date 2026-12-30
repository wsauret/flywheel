import { createSignal, For, Show } from "solid-js"

import type { AuthProviderAccountStatus } from "../../../../../../src/protocol/auth/auth-status-protocol-types.js"
import type { LoginStep } from "../../../../../../src/protocol/client/auth-login.js"
import { authStatusReading } from "../../../../../../src/protocol/client/auth/auth-status-state.js"
import { API_KEY_VARIABLE_NOTE } from "../../../../../../src/protocol/client/auth/provider-account-copy.js"
import { SheetRow } from "../../sheet.js"
import { BrowserLoginStep } from "./browser-login-step.js"

/** The step of a login in progress, as one panel the sheet body shows instead
 *  of the provider list, so the person is never asked to find the code or the
 *  key field among other rows. */
export function LoginPanel(props: {
  readonly step: LoginStep
  readonly busy: boolean
  readonly canOpen: boolean
  readonly onAccount: (account: AuthProviderAccountStatus | undefined) => void
  readonly onKey: (key: string) => void
  readonly onBrowserComplete: (operationId: string, input: string) => Promise<void>
  readonly onPromptAnswer: (answer: string) => void
  readonly onConfirm: () => void
  readonly onDecline: () => void
  readonly onOpen: (url: string) => void
  readonly onCopy: (text: string) => void
}) {
  const [key, setKey] = createSignal("")
  const [promptAnswer, setPromptAnswer] = createSignal("")
  const submitKey = () => {
    const trimmed = key().trim()
    if (props.busy || trimmed.length === 0) return
    props.onKey(trimmed)
    setKey("")
  }
  const submitPromptAnswer = (allowEmpty: boolean) => {
    const trimmed = promptAnswer().trim()
    if (props.busy || (trimmed.length === 0 && !allowEmpty)) return
    props.onPromptAnswer(trimmed)
    setPromptAnswer("")
  }
  const step = () => props.step
  // Solid's Show narrows on what `when` returns, so each step kind gets an
  // accessor that returns it or nothing.
  const keyStep = () => { const current = step(); return current.kind === "needs-key" ? current : undefined }
  const promptStep = () => { const current = step(); return current.kind === "prompt" ? current : undefined }
  const codeStep = () => { const current = step(); return current.kind === "device-code" ? current : undefined }
  const browserStep = () => { const current = step(); return current.kind === "browser" ? current : undefined }
  const accountStep = () => { const current = step(); return current.kind === "choose-account" ? current : undefined }
  const confirmStep = () => { const current = step(); return current.kind === "confirm" ? current : undefined }
  const workingStep = () => { const current = step(); return current.kind === "working" ? current : undefined }
  return (
    <div class="login-panel">
      <Show when={accountStep()}>{(current) => <>
        <div class="sheet-section">Which account?</div>
        <p class="login-lead">Signing in again as an account you already hold is different from adding another one.</p>
        <For each={current().provider.accounts}>
          {(account) => <SheetRow label={account.displayLabel} value={authStatusReading(account).text} onClick={() => props.onAccount(account)} />}
        </For>
        <SheetRow label="Add another account" onClick={() => props.onAccount(undefined)} />
      </>}</Show>
      <Show when={confirmStep()}>{(current) => <>
        <p class="login-lead">{current().message}</p>
        <div class="login-actions">
          <button class="ghost-text" type="button" disabled={props.busy} onClick={() => props.onDecline()}>Keep free account</button>
          <button class="primary" type="button" disabled={props.busy} onClick={() => props.onConfirm()}>Replace</button>
        </div>
      </>}</Show>
      <Show when={workingStep()}>
        {(current) => <p class="login-lead" aria-busy="true">{current().message ?? `Asking ${current().provider.displayName} how to log in…`}</p>}
      </Show>
      <Show when={keyStep()}>
        {(current) => (
          <form class="login-form" onSubmit={(event) => { event.preventDefault(); submitKey() }}>
            <p class="login-lead">{current().hint ?? `Paste the key for ${current().provider.displayName}.`} {API_KEY_VARIABLE_NOTE}</p>
            {/* The field is the only place the key is ever shown, and it is a credential. */}
            <input class="sheet-input" type="password" aria-label="API key" autocomplete="off" spellcheck={false} placeholder="API key" value={key()} onInput={(event) => setKey(event.currentTarget.value)} />
            <div class="login-actions">
              <button class="primary" type="submit" disabled={props.busy || key().trim().length === 0}>Save key</button>
            </div>
          </form>
        )}
      </Show>
      <Show when={promptStep()}>
        {(current) => (
          <form class="login-form" onSubmit={(event) => { event.preventDefault(); submitPromptAnswer(current().prompt.allowEmpty === true) }}>
            <p class="login-lead">{current().prompt.message}</p>
            <input class="sheet-input" type="text" aria-label={current().prompt.message} autocomplete="off" spellcheck={false} placeholder={current().prompt.placeholder ?? ""} value={promptAnswer()} onInput={(event) => setPromptAnswer(event.currentTarget.value)} />
            <div class="login-actions">
              {/* The step stays while the runtime reads the answer, so the button keeps its focus and refuses a second press. */}
              <button class="primary" type="submit" aria-disabled={props.busy || (current().prompt.allowEmpty !== true && promptAnswer().trim().length === 0) || undefined} aria-busy={props.busy || undefined}>Continue</button>
            </div>
          </form>
        )}
      </Show>
      <Show when={codeStep()}>
        {(current) => {
          const code = () => current().userCode
          const uri = () => current().verificationUri
          return (
            <>
              <p class="login-lead">{code() === undefined ? `Open the ${current().provider.displayName} page to log in.` : `Enter this code on the ${current().provider.displayName} page.`} Flywheel finishes on its own once {code() === undefined ? "you approve" : "the code is accepted"}.</p>
              <Show when={code()}>{(text) => <code class="login-code">{text()}</code>}</Show>
              <Show when={!props.canOpen}><p class="login-lead">{uri()}</p></Show>
              <div class="login-actions">
                <Show when={code()}>{(text) => <button class="ghost-text" onClick={() => props.onCopy(text())}>Copy code</button>}</Show>
                <Show when={props.canOpen}><button class="primary" onClick={() => props.onOpen(uri())}>Open the page</button></Show>
              </div>
              <p class="login-wait" aria-busy="true">Waiting for {current().provider.displayName}…</p>
            </>
          )
        }}
      </Show>
      <Show when={browserStep()}>
        {(current) => <BrowserLoginStep step={current()} busy={props.busy} canOpen={props.canOpen} onOpen={props.onOpen} onComplete={props.onBrowserComplete} />}
      </Show>
    </div>
  )
}
