import type { PairedRuntime, RemoteSelection } from "../../../src/protocol/modules/remote/relay-device.js"

/** The IndexedDB database behind `device-store.ts`: its name, version,
 *  object store, and request helpers. Only the page opens it. */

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
