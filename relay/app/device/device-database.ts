import type { PairedRuntime, RemoteSelection } from "../../../src/protocol/modules/remote/relay-device.js"

/** The IndexedDB database behind `device-store.ts`. It is its own module
 *  because the service worker reads the paired machines too, starts for every
 *  opening of the app, and must not carry the store's other dependencies. */

const DB_NAME = "flywheel-remote"
const DB_VERSION = 1
export const STORE = "state"

/** The value that the store keeps under each key. */
export interface StoredValues {
  readonly "device-key": CryptoKeyPair
  readonly "device-label": string
  readonly runtimes: readonly PairedRuntime[]
  readonly selection: RemoteSelection | undefined
}

function request<T>(target: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    target.addEventListener("success", () => resolve(target.result), { once: true })
    target.addEventListener("error", () => reject(target.error ?? new Error("IndexedDB request failed")), { once: true })
  })
}

export async function readValue<Key extends keyof StoredValues>(db: IDBDatabase, key: Key): Promise<StoredValues[Key] | undefined> {
  return request<StoredValues[Key] | undefined>(db.transaction(STORE, "readonly").objectStore(STORE).get(key))
}

export function openDatabase(): Promise<IDBDatabase> {
  const opening = indexedDB.open(DB_NAME, DB_VERSION)
  opening.addEventListener("upgradeneeded", () => {
    if (!opening.result.objectStoreNames.contains(STORE)) opening.result.createObjectStore(STORE)
  })
  return request(opening)
}

/** The machines this phone pairs with, for a reader that is not the page. It
 *  opens whatever version of the database exists, never creates or upgrades
 *  one, and closes it at once, so it never stands in the way of the page's own
 *  opening. Rejects when there is no database. */
export async function readPairedRuntimes(): Promise<readonly PairedRuntime[]> {
  const opening = indexedDB.open(DB_NAME)
  // Without a version, only a database that does not exist asks for an upgrade.
  opening.addEventListener("upgradeneeded", () => opening.transaction?.abort())
  const db = await request(opening)
  try {
    return (await readValue(db, "runtimes")) ?? []
  } finally {
    db.close()
  }
}
