import { findKeptClient, keepClient, type ClientBuild } from "../../src/protocol/modules/remote/kept-client.js"
import { decodeCurrentClient } from "../../src/protocol/modules/remote/relay-protocol.js"
import { fetchSuccessor } from "../src/client/input/fetch-successor.js"
import type { HostCapabilities } from "../src/host.js"

/** How long the replacement waits for Cache Storage. Writing a build of a few
 *  megabytes takes well under a second on a phone that is well. */
const STORAGE_MS = 2_000

/** Replaces the phone's page with the client that the selected machine serves
 *  now. The preparation runs at once, also while the page is hidden, so the
 *  person who returns waits for none of it. iOS suspends a hidden installed app
 *  within seconds, which can cut a reload halfway. With `waitsForVisible`, the
 *  reload therefore waits for the person to return.
 *
 *  Cache Storage carries the prepared build to the hosted page
 *  (`kept-client.ts`). A page from before it kept builds finds the files in
 *  the browser's HTTP cache. */
export function phoneClientReplacement(options: {
  readonly waitsForVisible: boolean
  readonly runtime: () => { readonly runtimeId: string; readonly relay: string } | undefined
  readonly reload: () => void
}): NonNullable<HostCapabilities["replacement"]> {
  return {
    async prepare(signal, progress) {
      const runtime = options.runtime()
      if (!runtime) throw new Error("The selected machine is unavailable")
      const origin = new URL(runtime.relay)
      origin.protocol = origin.protocol === "ws:" ? "http:" : "https:"
      const client = `${origin.origin}/client/${runtime.runtimeId}`
      const current = await fetchSuccessor(`${client}/current`, { cache: "no-store" }, signal, progress)
      const successor = decodeCurrentClient(JSON.parse(await current.body.text()))
      const build: ClientBuild = { runtimeId: runtime.runtimeId, identity: successor.identity, relay: runtime.relay }
      // A notification can have fetched it already.
      if (await inTime(findKeptClient(build)) !== undefined) return
      const [script, style] = await Promise.all(["webview.js", "webview.css"].map(async (file) => (await fetchSuccessor(`${client}/${successor.identity}/phone/${file}`, {}, signal, progress)).body.text()))
      if (script !== undefined && style !== undefined) await inTime(keepClient(build, "ahead", { script, style }))
    },
    async commit(signal) {
      if (options.waitsForVisible) await documentVisible(signal)
      signal.throwIfAborted()
      options.reload()
    },
  }
}

/** What storage answers, or nothing when it refuses or stays silent: the page
 *  then downloads the build, and the replacement never waits on storage. */
function inTime<Value>(answer: Promise<Value>): Promise<Value | undefined> {
  return new Promise((resolve) => {
    const late = setTimeout(() => resolve(undefined), STORAGE_MS)
    void answer.catch(() => undefined).then((value) => {
      clearTimeout(late)
      resolve(value)
    })
  })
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
