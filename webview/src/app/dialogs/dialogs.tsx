import { createSignal, For, onCleanup, Show } from "solid-js"

import { trapFocus } from "./focus-trap.js"
import { describeFailure } from "../../client/format/failure-message.js"
import type { ConfirmRequest, PromptRequest } from "../client-context.js"
import "../../styles/dialogs.css"

/** The client's own dialogs and transient messages.
 *
 *  These exist in the client rather than as host capabilities because a phone
 *  has no host dialog to lend, and a confirmation that appears in one host and
 *  not another is a different product in each. One implementation, themed by
 *  the host's tokens, reads as native in both. */

export interface Toast {
  readonly id: number
  readonly replaceKey?: string
  readonly severity: "info" | "warning"
  readonly message: string
}

export function Toasts(props: { readonly toasts: readonly Toast[]; readonly onDismiss: (id: number) => void }) {
  return (
    <Show when={props.toasts.length > 0}>
      <div class="toasts" role="status" aria-live="polite">
        <For each={props.toasts}>
          {(toast) => (
            <div class="toast" classList={{ [`toast-${toast.severity}`]: true }}>
              <span class="toast-mark" aria-hidden="true">{toast.severity === "warning" ? "!" : "i"}</span>
              <span class="toast-text">{toast.message}</span>
              <button class="toast-dismiss" aria-label="Dismiss" onClick={() => props.onDismiss(toast.id)}>
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M5 5l6 6M11 5l-6 6" /></svg>
              </button>
            </div>
          )}
        </For>
      </div>
    </Show>
  )
}

export function ConfirmDialog(props: { readonly request: ConfirmRequest; readonly onSettle: (confirmed: boolean) => void }) {
  let root: HTMLDivElement | undefined
  // One Enter on the dialog as it opens must never cause a loss.
  const startsOnCancel = () => props.request.destructive === true || props.request.cancelByDefault === true
  trapFocus(() => root)
  return (
    <div class="scrim" onClick={(event) => { if (event.target === event.currentTarget) props.onSettle(false) }}>
      <div
        class="dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="dialog-title"
        ref={(el) => (root = el)}
        onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); props.onSettle(false) } }}
      >
        <h2 class="dialog-title" id="dialog-title">{props.request.title}</h2>
        <Show when={props.request.detail}><p class="dialog-detail">{props.request.detail}</p></Show>
        <div class="dialog-actions">
          <button class="ghost-text" data-autofocus={startsOnCancel() ? "" : undefined} onClick={() => props.onSettle(false)}>{props.request.cancelLabel ?? "Cancel"}</button>
          <button class={props.request.destructive === true ? "danger" : "primary"} data-autofocus={startsOnCancel() ? undefined : ""}
            onClick={() => props.onSettle(true)}>{props.request.confirmLabel}</button>
        </div>
      </div>
    </div>
  )
}

export function PromptDialog(props: { readonly request: PromptRequest; readonly onSettle: (value: string | undefined) => void }) {
  let root: HTMLDivElement | undefined
  const [value, setValue] = createSignal(props.request.initialValue ?? "")
  const [edited, setEdited] = createSignal(props.request.initialValue !== undefined)
  const problem = () => props.request.validate?.(value())
  const shownProblem = () => edited() ? problem() : undefined
  const secondaryProblem = () => props.request.secondaryField?.validate?.()
  const invalid = () => problem() !== undefined || secondaryProblem() !== undefined
  const [working, setWorking] = createSignal(false)
  const [failure, setFailure] = createSignal<string>()
  let closed = false
  onCleanup(() => { closed = true })
  const submit = async () => {
    if (invalid() || working()) return
    const text = value()
    const save = props.request.submit
    if (!save) return props.onSettle(text)
    setWorking(true)
    try {
      await save(text)
      if (!closed) props.onSettle(text)
    } catch (cause) {
      setFailure(describeFailure(cause))
    } finally {
      setWorking(false)
    }
  }
  trapFocus(() => root)
  return (
    <div class="scrim" onClick={(event) => { if (event.target === event.currentTarget) props.onSettle(undefined) }}>
      <div
        class="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dialog-title"
        ref={(el) => (root = el)}
        onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); props.onSettle(undefined) } }}
      >
        <h2 class="dialog-title" id="dialog-title">{props.request.title}</h2>
        <Show when={props.request.detail}><p class="dialog-detail">{props.request.detail}</p></Show>
        <div class="dialog-field">
          <Show when={props.request.label}><label for="dialog-input">{props.request.label}</label></Show>
          <input
            id="dialog-input"
            class="dialog-input"
            type="text"
            data-autofocus
            value={value()}
            placeholder={props.request.placeholder}
            aria-label={props.request.label === undefined ? props.request.title : undefined}
            aria-invalid={shownProblem() !== undefined}
            aria-describedby={shownProblem() !== undefined ? "dialog-problem" : undefined}
            readOnly={working()}
            onInput={(event) => { setValue(event.currentTarget.value); setEdited(true) }}
            onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); submit() } }}
          />
          <Show when={shownProblem()}><p id="dialog-problem" class="dialog-problem" role="alert">{problem()}</p></Show>
        </div>
        <Show when={props.request.secondaryField}>{(field) => (
          <div class="dialog-field">
            <label for="dialog-secondary-input">{field().label}</label>
            <input
              id="dialog-secondary-input"
              class="dialog-input"
              type="text"
              value={field().initialValue}
              maxLength={field().maxLength}
              aria-invalid={secondaryProblem() !== undefined}
              aria-describedby={secondaryProblem() !== undefined ? "dialog-secondary-problem" : undefined}
              readOnly={working()}
              onInput={(event) => {
                const input = event.currentTarget
                const accepted = field().onChange(input.value)
                if (accepted !== undefined && accepted !== input.value) input.value = accepted
              }}
              onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); submit() } }}
            />
            <Show when={secondaryProblem()}><p id="dialog-secondary-problem" class="dialog-problem" role="alert">{secondaryProblem()}</p></Show>
          </div>
        )}</Show>
        <Show when={failure()}>{(reason) => <p class="dialog-problem dialog-failure" role="alert">{reason()}</p>}</Show>
        <div class="dialog-actions">
          <button class="ghost-text" onClick={() => props.onSettle(undefined)}>Cancel</button>
          <button class="primary" disabled={invalid()} aria-busy={working() || undefined} onClick={submit}>{props.request.confirmLabel}</button>
        </div>
      </div>
    </div>
  )
}
