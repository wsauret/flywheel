import { createSignal, onCleanup, onMount, Show } from "solid-js"

import { LOCAL_SERVER_COPY } from "../../../../../src/protocol/client/auth/local-server-copy.js"
import { describeFailure } from "../../../client/format/failure-message.js"
import { useClient } from "../../client-context.js"

/** The Add local server step of the Authentication sheet, shown in place of the provider list.
 *
 *  Opening it asks the runtime for a server on a usual engine port and fills the field while the person has typed
 *  nothing. Submitting sends the address to the runtime, which probes the server and writes the
 *  [local_providers] entry; the provider list changes when the runtime republishes the auth view. A refusal stays
 *  in the panel, beside the field, so the person can correct the address. The runtime cannot stop an add that it
 *  started, so `onChecking` tells the sheet to hold its Cancel, and the outcome is reported also when the sheet
 *  closed meanwhile. */
export function LocalServerPanel(props: { readonly onChecking: (checking: boolean) => void; readonly onDone: () => void }) {
  const client = useClient()
  const [address, setAddress] = createSignal("")
  const [phase, setPhase] = createSignal<"searching" | "ready" | "checking">("searching")
  const [found, setFound] = createSignal(false)
  const [error, setError] = createSignal<string | undefined>(undefined)
  let edited = false
  let disposed = false
  onCleanup(() => { disposed = true; props.onChecking(false) })

  onMount(() => {
    void client.connection.query({ type: "localProviderSuggestion" }).then((suggestion) => {
      if (disposed) return
      if (suggestion.address !== null && !edited) { setAddress(suggestion.address); setFound(true) }
    }).catch(() => undefined).finally(() => { if (!disposed && phase() === "searching") setPhase("ready") })
  })

  const refused = (reason: string) => {
    if (disposed) { client.report("warning", reason); return }
    setError(reason)
    setPhase("ready")
  }

  const submit = async () => {
    if (phase() === "checking" || address().trim().length === 0) return
    setPhase("checking")
    setError(undefined)
    props.onChecking(true)
    try {
      const result = await client.connection.dispatch({ type: "auth.local.add", address: address() })
      if (!result.ok) { refused(result.error); return }
      client.report("info", `${LOCAL_SERVER_COPY.added(result.id, result.models.length)} at ${result.baseUrl}.`)
      if (!disposed) props.onDone()
    } catch (cause) {
      refused(describeFailure(cause))
    } finally {
      if (!disposed) props.onChecking(false)
    }
  }

  const status = () => error() ?? (phase() === "checking" ? LOCAL_SERVER_COPY.checking : phase() === "searching" ? LOCAL_SERVER_COPY.searching : found() ? LOCAL_SERVER_COPY.found : undefined)
  return (
    <div class="login-panel">
      <form class="login-form" onSubmit={(event) => { event.preventDefault(); void submit() }}>
        <p class="login-lead">{LOCAL_SERVER_COPY.lead}</p>
        <input class="sheet-input" type="text" inputMode="url" aria-label="Server address" autocomplete="off" spellcheck={false} placeholder={LOCAL_SERVER_COPY.placeholder} value={address()} onInput={(event) => { edited = true; setError(undefined); setFound(false); setAddress(event.currentTarget.value) }} />
        <Show when={status()}>{(text) => <p classList={{ "card-problem": error() !== undefined, "login-wait": error() === undefined }} role="status" aria-busy={phase() !== "ready" || undefined}>{text()}</p>}</Show>
        <div class="login-actions">
          <button class="primary" type="submit" disabled={phase() === "checking" || address().trim().length === 0}>Add server</button>
        </div>
      </form>
    </div>
  )
}
