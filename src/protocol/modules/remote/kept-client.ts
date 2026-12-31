/** The client builds a phone keeps in Cache Storage. The hosted page, its
 *  service worker, and the phone shell share them, and the shell ships with the
 *  runtime, so the entry shape here holds between builds of any two ages. A
 *  reader that finds another shape downloads. `relay/app/client/client-store.ts` owns
 *  when a build is read and deleted.
 *
 *  An entry may record the relay it came from (`x-client-relay`) beside its
 *  identity. A reader opens a recorded entry only when that relay is the paired
 *  machine's relay; an entry with no record came from the page, the shell, or an
 *  older worker that read the relay from the pairing, and stays valid. Older
 *  readers ignore the relay header, so new entries stay readable to them.
 *
 *  The browser's HTTP cache cannot do this: WebKit does not reuse it for the
 *  relay's files on a page whose service worker answers fetches. */

export interface ClientFiles {
  readonly script: string
  readonly style: string
}

/** One build of one machine's client, and the relay it was fetched from when
 *  the writer records it. */
export interface ClientBuild {
  readonly runtimeId: string
  readonly identity: string
  readonly relay?: string
}

/** `opened`: the build the page opened last. `ahead`: a newer one, fetched
 *  before the next opening. */
export type KeptPlace = "opened" | "ahead"

export const KEPT_CLIENTS = "flywheel-clients"
const IDENTITY_HEADER = "x-client-identity"
const RELAY_HEADER = "x-client-relay"

export const keptEntry = (runtimeId: string, place: KeptPlace) => `/stored-client/${runtimeId}/${place}`
export const keptIdentity = (kept: Response) => kept.headers.get(IDENTITY_HEADER)

export async function findKeptClient(build: ClientBuild): Promise<Response | undefined> {
  const cache = await caches.open(KEPT_CLIENTS)
  const kept = await Promise.all((["opened", "ahead"] as const).map((place) => cache.match(keptEntry(build.runtimeId, place))))
  return kept.find((response) => {
    if (response === undefined || keptIdentity(response) !== build.identity) return false
    const relay = response.headers.get(RELAY_HEADER)
    return relay === null || relay === build.relay
  })
}

/** Keeps both files of a build as one entry, so a build is there whole or not
 *  at all, over the build that had the place. Records `build.relay` when given. */
export async function keepClient(build: ClientBuild, place: KeptPlace, files: ClientFiles): Promise<void> {
  const cache = await caches.open(KEPT_CLIENTS)
  const headers = { [IDENTITY_HEADER]: build.identity, ...(build.relay === undefined ? {} : { [RELAY_HEADER]: build.relay }) }
  await cache.put(keptEntry(build.runtimeId, place), Response.json(files, { headers }))
}
