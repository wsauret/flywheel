import { createComputed, createSignal, on, onCleanup, type Accessor } from "solid-js"
import type { AttachedRuntimeClient } from "../../../protocol/runtime/app-service-types.js"
import type { ProjectFileEntry } from "../../../protocol/transcript/transcript-protocol-types.js"
import { createReading, type HeldReading } from "../state/domains/create-reading.js"

const DEBOUNCE_MS = 100
const ROW_LIMIT = 10

/** The project's files and folders that the runtime ranks for an `@` query. A query is read once no key has changed it
 *  for `debounceMs`. Its scope is wanted from the first key, so the entries of the earlier query count as held from
 *  then on. An undefined query clears them. */
export function createProjectFiles(client: Pick<AttachedRuntimeClient, "query" | "onLane">, query: Accessor<string | undefined>, debounceMs = DEBOUNCE_MS): HeldReading<readonly ProjectFileEntry[]> {
  const [rested, setRested] = createSignal<string>()
  createComputed(on(query, (typed) => {
    setRested(undefined)
    if (typed === undefined) return
    const timer = setTimeout(() => { setRested(typed) }, debounceMs)
    onCleanup(() => { clearTimeout(timer) })
  }))
  return createReading(client, () => {
    const key = query()
    if (key === undefined) return undefined
    return { key, read: rested() === key ? async () => (await client.query({ type: "projectFiles", request: { query: key, limit: ROW_LIMIT } })).entries : undefined }
  })
}
