/** The client builds a phone keeps in Cache Storage. The hosted page, its
 *  service worker, and the phone shell share them, and the shell ships with the
 *  runtime, so the entry shape here holds between builds of any two ages. A
 *  reader that finds another shape downloads. `relay/app/client/client-store.ts` owns
 *  when a build is read and deleted.
 *
 *  The browser's HTTP cache cannot do this: WebKit does not reuse it for the
 *  relay's files on a page whose service worker answers fetches. */

export interface ClientFiles {
  readonly script: string
  readonly style: string
}

/** One build of one machine's client. */
export interface ClientBuild {
  readonly runtimeId: string
  readonly identity: string
}

/** `opened`: the build the page opened last. `ahead`: a newer one, fetched
 *  before the next opening. */
export type KeptPlace = "opened" | "ahead"

export const KEPT_CLIENTS = "flywheel-clients"
const IDENTITY_HEADER = "x-client-identity"

export const keptEntry = (runtimeId: string, place: KeptPlace) => `/stored-client/${runtimeId}/${place}`
export const keptIdentity = (kept: Response) => kept.headers.get(IDENTITY_HEADER)

export async function findKeptClient(build: ClientBuild): Promise<Response | undefined> {
  const cache = await caches.open(KEPT_CLIENTS)
  const kept = await Promise.all((["opened", "ahead"] as const).map((place) => cache.match(keptEntry(build.runtimeId, place))))
  return kept.find((response) => response !== undefined && keptIdentity(response) === build.identity)
}

/** Keeps both files of a build as one entry, so a build is there whole or not
 *  at all, over the build that had the place. */
export async function keepClient(build: ClientBuild, place: KeptPlace, files: ClientFiles): Promise<void> {
  const cache = await caches.open(KEPT_CLIENTS)
  await cache.put(keptEntry(build.runtimeId, place), Response.json(files, { headers: { [IDENTITY_HEADER]: build.identity } }))
}
