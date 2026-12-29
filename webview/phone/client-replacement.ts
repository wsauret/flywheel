import { decodeCurrentClient } from "../../src/protocol/modules/remote/relay-protocol.js"
import { fetchSuccessor } from "../src/client/input/fetch-successor.js"
import type { HostCapabilities } from "../src/host.js"

/** Replaces the phone's page with the client that the selected machine serves
 *  now. iOS wakes a hidden installed app for a push and suspends it again
 *  about 3 seconds later, which can cut a replacement halfway. With
 *  `waitsForVisible`, each step of a replacement therefore waits for the
 *  person to return. */
export function phoneClientReplacement(options: {
  readonly waitsForVisible: boolean
  readonly runtime: () => { readonly runtimeId: string; readonly relay: string } | undefined
  readonly reload: () => void
}): NonNullable<HostCapabilities["replacement"]> {
  const ready = async (signal: AbortSignal) => {
    if (options.waitsForVisible) await documentVisible(signal)
    signal.throwIfAborted()
  }
  return {
    async prepare(signal) {
      await ready(signal)
      const runtime = options.runtime()
      if (!runtime) throw new Error("The selected machine is unavailable")
      const origin = new URL(runtime.relay)
      origin.protocol = origin.protocol === "ws:" ? "http:" : "https:"
      const client = `${origin.origin}/client/${runtime.runtimeId}`
      const current = await fetchSuccessor(`${client}/current`, { cache: "no-store" }, signal)
      const successor = decodeCurrentClient(JSON.parse(await current.body.text()))
      await Promise.all(["webview.js", "webview.css"].map((file) => fetchSuccessor(`${client}/${successor.identity}/phone/${file}`, {}, signal)))
    },
    async commit(signal) {
      await ready(signal)
      options.reload()
    },
  }
}

/** Settles once the page shows, or when `signal` aborts. */
function documentVisible(signal: AbortSignal): Promise<void> {
  if (document.visibilityState === "visible" || signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const settle = () => {
      if (document.visibilityState !== "visible" && !signal.aborted) return
      document.removeEventListener("visibilitychange", settle)
      signal.removeEventListener("abort", settle)
      resolve()
    }
    document.addEventListener("visibilitychange", settle)
    signal.addEventListener("abort", settle)
  })
}
