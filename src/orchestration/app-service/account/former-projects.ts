import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { Schema } from "effect"

import { accountEventStoreDbFile, claimProjectWebPort } from "../../../infra/platform/files/paths.js"
import { projectsDir, type RecordedProject } from "../../../infra/projects/project-records.js"
import { defineFact } from "../../../infra/substrate/facts/event-registry.js"
import { readEventStoreFile } from "../../../infra/substrate/store/event-store-snapshot.js"
import type { StoredFact } from "../../../infra/substrate/store/event-store-types.js"

/** A project in the list that releases up to v0.1.7 keep as facts of the
 *  account store. This release converts the list to records once, and never
 *  changes or removes a fact of it: such a release can start again later and
 *  finds its own list, links, and phone entries.
 *  Compatibility: last written by v0.1.7. */
export interface FormerProject {
  readonly formerId: string
  readonly root: string
  readonly label: string
  readonly lastAttachedAt: number
  /** The port of the project's page in that release, which follows from the
   *  path and from the order of the list. */
  readonly port: number
}

const FormerListFactSchema = defineFact({
  type: "account.project.registration.updated",
  version: 1,
  actor: Schema.Literal("system"),
  payload: Schema.Union([
    Schema.Struct({
      status: Schema.Literal("known"),
      projectRoot: Schema.NonEmptyString,
      id: Schema.NonEmptyString,
      label: Schema.NonEmptyString,
      lastAttachedAt: Schema.Number,
    }),
    Schema.Struct({
      status: Schema.Literal("forgotten"),
      projectRoot: Schema.NonEmptyString,
      id: Schema.NonEmptyString,
    }),
  ]),
})

const parseFormerListFact = Schema.decodeUnknownSync(FormerListFactSchema, { onExcessProperty: "error" })

export interface FormerList {
  readonly known: readonly FormerProject[]
  readonly forgotten: readonly ForgottenProject[]
}

interface FormerListReader {
  read(query: { readonly aggregateId: string; readonly types: readonly string[] }): readonly StoredFact[]
}

/** A project that a person removed from the former list. */
interface ForgottenProject {
  readonly root: string
  readonly formerId: string
  readonly forgottenAt: number
}

/** What the former list says: the projects that it shows whose folder exists,
 *  in the order that decided their ports, and those that a person removed
 *  from it, which had no port. */
export function formerProjects(reader: FormerListReader): FormerList {
  const listed = new Map<string, Omit<FormerProject, "port"> | ForgottenProject>()
  for (const { type, version, actor, timestamp, payload: stored } of reader.read({ aggregateId: "account-project-registry", types: ["account.project.registration.updated"] })) {
    const { payload } = parseFormerListFact({ type, version, actor, payload: stored })
    const identity = { formerId: payload.id, root: payload.projectRoot }
    listed.set(payload.projectRoot, payload.status === "known" ? { ...identity, label: payload.label, lastAttachedAt: payload.lastAttachedAt } : { ...identity, forgottenAt: timestamp })
  }
  const claimed = new Set<number>()
  const known: FormerProject[] = []
  const forgotten: ForgottenProject[] = []
  for (const project of listed.values()) {
    if ("forgottenAt" in project) forgotten.push(project)
    else if (existsSync(project.root)) {
      const port = claimProjectWebPort(project.root, claimed)
      claimed.add(port)
      known.push({ ...project, port })
    }
  }
  return { known, forgotten }
}

/** The projects of the former list, for a process that serves nothing. This read never creates, writes, migrates,
 *  or locks the account store, which a service of this or another release can
 *  use at the same moment. Throws when the store cannot be read. */
export function readFormerProjects(userDataRoot: string): readonly FormerProject[] {
  const store = accountEventStoreDbFile(userDataRoot)
  return existsSync(store) ? readEventStoreFile(store, formerProjects).known : []
}

/** Says beside the entries that every project of the former list has its record. */
const takenFile = (userDataRoot: string): string => join(projectsDir(userDataRoot), ".former-list-taken")

/** Whether the records hold what the former list said. From then on the records
 *  alone are the list of projects, whatever an earlier release adds to its own. */
export const formerListTaken = (userDataRoot: string): boolean => existsSync(takenFile(userDataRoot))

export function recordFormerListTaken(userDataRoot: string): void {
  writeFileSync(takenFile(userDataRoot), "", { mode: 0o600 })
}

/** What a project of the former list adds to the records. */
export interface FormerNews {
  readonly former: FormerProject
  /** The project's record, absent when the project has no entry yet. */
  readonly recorded: RecordedProject | undefined
  /** What the list says that the record does not. */
  readonly change: Pick<RecordedProject, "formerId" | "label" | "address"> & { readonly lastAttachedAt: number }
}

/** The projects of the former list that `recorded` lacks. A terminal or a
 *  command can have made an entry before the list was taken over, and such an
 *  entry takes what the list says. */
export function newsOfFormerProjects(former: readonly FormerProject[], recorded: readonly RecordedProject[]): readonly FormerNews[] {
  return former.flatMap((project): readonly FormerNews[] => {
    const { root, formerId, label, lastAttachedAt, port } = project
    const known = recorded.find(({ address }) => address.name === root) ?? recorded.find((candidate) => candidate.root === root && candidate.displaced === undefined)
    // The project has another folder now, or an earlier start took it over.
    if (known !== undefined && (known.root !== root || known.displaced || known.forgottenAt !== undefined || known.formerId !== undefined || known.address.name !== root)) return []
    return [{ former: project, recorded: known, change: { formerId, label, lastAttachedAt: Math.max(lastAttachedAt, known?.lastAttachedAt ?? 0), address: { name: root, port } } }]
  })
}

/** The projects that got their entry before the former list was taken over and
 *  with it the port of a former one, each with another port. The former project
 *  keeps the port, because a person can have saved its page, and no page was
 *  served yet for the other. */
export function newcomersAtFormerPorts(news: readonly FormerNews[], recorded: readonly RecordedProject[]): readonly Pick<RecordedProject, "id" | "address">[] {
  const formerPorts = new Set(news.map(({ change }) => change.address.port))
  const converted = new Set(news.map(({ recorded: known }) => known?.id))
  const claimed = new Set([...formerPorts, ...recorded.map(({ address }) => address.port)])
  return recorded.flatMap(({ id, address }) => {
    if (converted.has(id) || !formerPorts.has(address.port)) return []
    const port = claimProjectWebPort(address.name, claimed)
    claimed.add(port)
    return [{ id, address: { ...address, port } }]
  })
}
