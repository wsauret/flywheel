import { existsSync } from "node:fs"

import { directoryExists, type AccountDirectories } from "../../../infra/platform/files/directory-authorities.js"
import { accountEventStoreDbFile } from "../../../infra/platform/files/paths.js"
import { readEventStoreFile } from "../../../infra/substrate/store/event-store-snapshot.js"
import { parseAccountProjectFact } from "./account-project-facts.js"

export interface KnownProject {
  readonly root: string
  readonly label: string
}

/** The projects of the account's registry whose folder still exists, the last
 *  used one first. The account home is never one of them, also when an exact
 *  selection opened it as a project once (PI-INTERACTION-069).
 *
 *  A process that serves nothing reads them here. It never creates, writes,
 *  migrates, or locks the account store, which a service of this or another
 *  release can use at the same moment. Throws when the store cannot be read. */
export function knownProjects({ userDataRoot, accountHome }: AccountDirectories): readonly KnownProject[] {
  const store = accountEventStoreDbFile(userDataRoot)
  if (!existsSync(store)) return []
  const known = readEventStoreFile(store, (reader) => {
    const projects = new Map<string, KnownProject & { readonly usedAt: number }>()
    for (const fact of reader.read({ aggregateId: "account-project-registry", types: ["account.project.registration.updated"] })) {
      const { payload } = parseAccountProjectFact({ type: fact.type, version: fact.version, actor: fact.actor, payload: fact.payload })
      if (payload.status === "known") projects.set(payload.projectRoot, { root: payload.projectRoot, label: payload.label, usedAt: payload.lastAttachedAt })
      else projects.delete(payload.projectRoot)
    }
    return [...projects.values()]
  })
  return known
    .filter(({ root }) => root !== accountHome && directoryExists(root))
    .sort((left, right) => right.usedAt - left.usedAt)
    .map(({ root, label }) => ({ root, label }))
}
