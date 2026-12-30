import { Redacted } from "effect"
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show } from "solid-js"

import type { ServerAddResult } from "../../../../../src/protocol/auth/auth-login-protocol-types.js"
import { SERVER_COPY } from "../../../../../src/protocol/client/auth/server-copy.js"
import { shownOf } from "../../../../../src/protocol/runtime/reading.js"
import { createReading } from "../../../client/reading/create-reading.js"
import { describeFailure } from "../../../client/format/failure-message.js"
import { useClient } from "../../client-context.js"

/** What the panel shows: its form, the form while the runtime checks a server, or the server that it added. */
export type ServerPanelPhase = "form" | "checking" | "added"

/** The Add server step of the Authentication sheet, shown in place of the provider list.
 *
 *  Opening it asks the runtime for a server on a usual engine port and fills the field while the person has typed
 *  nothing. Submitting sends the address to the runtime, which probes the server and writes its entry; the provider
 *  list changes when the runtime republishes the auth view. When the server asks for a key, the same form takes it and
 *  submits the address again with it. A refusal stays in the form, so the person can correct the address or the key.
 *  The runtime cannot stop an add that it started, so `onPhase` tells the sheet to hold its Cancel, and the outcome is
 *  reported also when the sheet closed meanwhile. `onDone` gets the id of the entry when the person leaves the result. */
export function ServerPanel(props: {
  /** The profile of the sheet's scope, or undefined while it is read. A key goes into the first one known after the
   *  server asked for it, which the key step names. */
  readonly profile: { readonly id: string; readonly displayName: string } | undefined
  readonly onPhase: (phase: ServerPanelPhase) => void
  readonly onDone: (id: string) => void
}) {
  const client = useClient()
  const [address, setAddress] = createSignal("")
  const [key, setKey] = createSignal("")
  const [needsKey, setNeedsKey] = createSignal(false)
  /** The profile that the key step names and that receives the key, also when the sheet's profile changes meanwhile.
   *  Undefined until the server asks for a key. */
  const keyProfile = createMemo<{ readonly id: string; readonly displayName: string } | undefined>((named) => needsKey() ? named ?? props.profile : undefined)
  const [checking, setChecking] = createSignal(false)
  const [found, setFound] = createSignal(false)
  /** Why the runtime saved nothing. The first request for a key is an answer to act on, not a problem. */
  const [answer, setAnswer] = createSignal<{ readonly text: string; readonly problem: boolean }>()
  const [added, setAdded] = createSignal<Extract<ServerAddResult, { readonly ok: true }>>()
  let addressField: HTMLInputElement | undefined
  let keyField: HTMLInputElement | undefined
  let doneButton: HTMLButtonElement | undefined
  let edited = false
  let disposed = false
  onCleanup(() => { disposed = true; props.onPhase("form") })

  onMount(() => addressField?.focus())
  const suggestion = createReading(client.connection, () => ({ key: "server", read: () => client.connection.query({ type: "serverSuggestion" }) }))
  const searching = () => suggestion.held().kind === "reading"
  createEffect(on(() => shownOf(suggestion.held())?.address, (suggested) => {
    if (suggested === undefined || suggested === null || edited) return
    setAddress(suggested)
    setFound(true)
    // Selected, so that another address replaces the suggestion as the person types it.
    addressField?.select()
  }))

  /** A key belongs to the server that asked for it, so another address never gets it. */
  const editAddress = (value: string) => {
    edited = true
    setAnswer(undefined)
    setFound(false)
    setNeedsKey(false)
    setKey("")
    setAddress(value)
  }

  const refused = (text: string, problem: boolean) => {
    if (disposed) { client.report("warning", text); return }
    setAnswer({ text, problem })
    setChecking(false)
    props.onPhase("form")
  }

  const incomplete = () => address().trim().length === 0 || (needsKey() && (keyProfile() === undefined || key().trim().length === 0))
  const submit = async () => {
    if (checking() || incomplete()) return
    const profile = keyProfile()
    const credential = profile === undefined ? undefined : { apiKey: Redacted.make(key().trim()), profileId: profile.id }
    setChecking(true)
    setAnswer(undefined)
    props.onPhase("checking")
    try {
      const result = await client.connection.dispatch({ type: "auth.server.add", address: address(), ...credential })
      if (!result.ok) {
        refused(result.error, credential !== undefined || result.needsKey !== true)
        if (result.needsKey !== true || disposed) return
        setKey("")
        setNeedsKey(true)
        keyField?.focus()
        return
      }
      if (disposed) { client.report("info", `${SERVER_COPY.added(result.id, result.models.length)} at ${result.baseUrl}.`); return }
      setKey("")
      setAdded(result)
      props.onPhase("added")
      doneButton?.focus()
    } catch (cause) {
      refused(describeFailure(cause), true)
    }
  }

  const status = () => answer()?.text ?? (checking() ? SERVER_COPY.checking : searching() ? SERVER_COPY.searching : found() ? SERVER_COPY.found : "")
  return (
    <div class="login-panel">
      <Show when={added()} fallback={
        <form class="login-form" onSubmit={(event) => { event.preventDefault(); void submit() }}>
          <p class="login-lead">{SERVER_COPY.lead}</p>
          <input class="sheet-input" type="text" inputMode="url" aria-label="Server address" autocomplete="off" autocapitalize="off" spellcheck={false} placeholder={SERVER_COPY.placeholder} readOnly={checking()} value={address()} ref={(element) => { addressField = element }} onInput={(event) => editAddress(event.currentTarget.value)} />
          <Show when={keyProfile()}>{(profile) => <>
            <p class="login-lead">{SERVER_COPY.keyLead(address().trim(), profile().displayName)}</p>
            {/* The field is the only place the key is ever held, and it is a credential. */}
            <input class="sheet-input" type="password" aria-label={SERVER_COPY.keyPlaceholder} autocomplete="off" spellcheck={false} placeholder={SERVER_COPY.keyPlaceholder} readOnly={checking()} value={key()} ref={(element) => { keyField = element }} onInput={(event) => { setAnswer(undefined); setKey(event.currentTarget.value) }} />
          </>}</Show>
          <div class="login-actions">
            <button class="primary" type="submit" disabled={incomplete()} aria-busy={checking() || undefined}>{SERVER_COPY.action}</button>
          </div>
          {/* Under the button, so a line that comes, goes or wraps never moves it. */}
          <p classList={{ "card-problem": answer()?.problem === true, "login-wait": answer()?.problem !== true }} role="status" aria-busy={checking() || searching() || undefined}>{status()}</p>
        </form>
      }>
        {(server) => <>
          <p class="login-lead" role="status">{`${SERVER_COPY.added(server().id, server().models.length)} at ${server().baseUrl}.`}</p>
          <Show when={server().models.length > 0}>
            <ul class="server-models" aria-label="Models" tabIndex={0}>
              <For each={server().models}>{(model) => <li>{model}</li>}</For>
            </ul>
          </Show>
          <div class="login-actions">
            <button class="primary" type="button" ref={(element) => { doneButton = element }} onClick={() => props.onDone(server().id)}>Done</button>
          </div>
        </>}
      </Show>
    </div>
  )
}
