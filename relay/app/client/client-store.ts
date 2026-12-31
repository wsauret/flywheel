import { findKeptClient, KEPT_CLIENTS, keepClient, keptEntry, keptIdentity, type ClientFiles } from "../../../src/protocol/modules/remote/kept-client.js"
import type { PairedRuntime } from "../../../src/protocol/modules/remote/relay-device.js"
import { clientAddress, type ClientSource, type KnownRuntime } from "./client-choice.js"
import { downloadClient, type ClientDownloadEffects } from "./client-files.js"

/** The client builds this phone keeps, in Cache Storage, which the page, its
 *  service worker, and the phone shell share (`kept-client.ts`). Each paired machine has two places:
 *
 *  - `opened`: the build the page opened last, which it falls back on while
 *    the machine names none or its newer build does not arrive. Only the page
 *    writes it.
 *  - `ahead`: a newer build, which the worker fetched when a notification
 *    arrived or the open client fetched to replace itself. Each write goes over
 *    the one before, so that builds nobody opens never pile up.
 *
 *  The page deletes what is no longer current after it has opened
 *  (`settleClients`). One entry holds both files of a build, so a build is
 *  there whole or not at all. An entry that records the relay it was fetched
 *  from opens only for that relay (`kept-client.ts`). Everything here is a
 *  copy of what the machine serves: storage that refuses, is evicted, or
 *  never answers costs a download. */

/** How long an opening waits for the kept files before it downloads them. A
 *  read takes about 0.1 s at most on a phone that is well, and the start
 *  watch's own limits, which would load the page again, are all longer. */
const READ_MS = 2_000

async function readClient(source: ClientSource): Promise<ClientFiles | undefined> {
  const kept: unknown = await (await findKeptClient(source))?.json()
  if (typeof kept !== "object" || kept === null || !("script" in kept) || typeof kept.script !== "string" || !("style" in kept) || typeof kept.style !== "string") return undefined
  return { script: kept.script, style: kept.style }
}

/** The files of a build: the kept ones, or else the machine's through its
 *  relay, as `downloadClient` answers them. */
export async function openClient(source: ClientSource, effects: ClientDownloadEffects): Promise<ClientFiles | undefined> {
  effects.progress()
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), READ_MS) })
  const kept = await Promise.race([readClient(source).catch(() => undefined), late])
  clearTimeout(timer)
  return kept ?? downloadClient(clientAddress(source), effects)
}

/** Keeps a build for the machine's next opening unless the phone has it. The
 *  worker calls it. */
export async function fetchAhead(source: ClientSource, effects: ClientDownloadEffects): Promise<void> {
  if (await findKeptClient(source) !== undefined) return
  const files = await downloadClient(clientAddress(source), effects)
  if (files !== undefined) await keepClient(source, "ahead", files)
}

/** Brings the kept builds up to date once the page has opened: keeps the build
 *  it opened, and deletes every build of a machine that is not paired any more
 *  and every other build that is not the one its machine named at this opening.
 *  That can take a newer build that a notification fetched in the seconds
 *  since, which costs a download at most. */
export async function settleClients(state: {
  readonly opened: { readonly source: ClientSource; readonly files: ClientFiles } | undefined
  /** What the relays answered at this opening. */
  readonly known: readonly KnownRuntime[]
  readonly paired: readonly PairedRuntime[]
}): Promise<void> {
  const { opened, known, paired } = state
  if (paired.length === 0) {
    await caches.delete(KEPT_CLIENTS)
    return
  }
  const cache = await caches.open(KEPT_CLIENTS)
  if (opened !== undefined) {
    const last = await cache.match(keptEntry(opened.source.runtimeId, "opened"))
    if (last === undefined || keptIdentity(last) !== opened.source.identity) await keepClient(opened.source, "opened", opened.files)
  }
  for (const request of await cache.keys()) {
    const [runtimeId, place] = new URL(request.url).pathname.split("/").slice(2)
    const kept = await cache.match(request)
    if (kept === undefined) continue
    const identity = keptIdentity(kept)
    const isOpened = runtimeId === opened?.source.runtimeId && identity === opened?.source.identity
    // A machine whose relay named no build now keeps what it has.
    const current = known.find((runtime) => runtime.runtimeId === runtimeId)?.current ?? identity
    const wanted = isOpened ? place === "opened" : identity === current
    if (!wanted || !paired.some((runtime) => runtime.runtimeId === runtimeId)) await cache.delete(request)
  }
}
