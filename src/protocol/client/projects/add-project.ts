import type { AddProjectResultSchema, ProjectOfferRequest, ProjectOfferSchema, TypedFoldersSchema } from "../../runtime/project-offers.js"
import { sessionTitleMatcher } from "../session/session-search.js"
import { holderName } from "./project-data-copy.js"

/** `listed` and `used` are registered projects. Only `listed` is in this copy's list. */
export type ProjectOffer = typeof ProjectOfferSchema.Type
export type TypedFolders = typeof TypedFoldersSchema.Type
type AddProjectChoice = Extract<ProjectOfferRequest, { kind: "offer" }>

/** Offers are private to a caller and expire. A failed read rejects rather than returning an empty list. */
export interface ProjectOffers {
  readonly read: () => Promise<readonly ProjectOffer[]>
  /** Resolve or complete a path. Only a terminal on the machine has this operation. */
  readonly folders?: (path: string) => Promise<TypedFolders>
  /** Open and list the offered project, or return the reason for refusal. */
  readonly add: (choice: AddProjectChoice) => Promise<typeof AddProjectResultSchema.Type>
}

export const ADD_PROJECT_COPY = {
  action: "Add project",
  firstAction: "Add your first project",
  meaning: "A project is a folder. You can have several.",
  notListed: "Not in your list",
  projects: "Projects",
  create: "Create new project",
  noMatch: (text: string) => `No folder matches "${text.trim()}".`,
  reading: "Looking for folders…",
  opening: "Opening…",
  unreadable: "Could not read the project list.",
  retry: "Try again",
  removed: "Add project brings it back.",
  placeholder: (paths: boolean) => paths ? "Search, or type a path" : "Search projects and folders",
  elsewhere: (paths: boolean) => paths ? "Not here? Type its path, such as ~/code/app." : "Not here? Open Flywheel in that folder on your computer once.",
} as const

export interface AddProjectRow {
  readonly key: string
  readonly name: string
  readonly choice: AddProjectChoice
  readonly offer: ProjectOffer
  readonly end?: string
  readonly detail?: string
}

interface AddProjectSection {
  readonly key: string
  readonly heading: string
  readonly rows: readonly AddProjectRow[]
}

function offerRow(offer: ProjectOffer): AddProjectRow {
  const end = offer.means ?? (offer.kind === "listed" ? "in your list" : undefined)
  const by = offer.heldBy
  return {
    key: `offer:${offer.id}`, name: offer.name, offer, choice: { kind: "offer", id: offer.id },
    ...(end === undefined ? {} : { end }),
    ...(by === undefined ? {} : { detail: by === "another-system" ? "May be open on another system" : `Open in ${by === "dev" ? "the development Flywheel" : holderName(by)}` }),
  }
}

/** Recognize a path before interpreting the text as project names. */
export const startsPath = (text: string): boolean => /^(?:~|\/|\.{1,2}[\\/]|[A-Za-z]:[\\/]|\\\\)/.test(text.trim())

/** Both clients keep project and folder matches in separate groups, most recent first. */
export function addProjectSections(offers: readonly ProjectOffer[], text: string, typed?: TypedFolders): readonly AddProjectSection[] {
  if (typed) return typed.folders.length === 0 ? [] : [{ key: "typed", heading: typed.heading, rows: typed.folders.map(offerRow) }]
  const matches = sessionTitleMatcher(text)
  const found = offers.filter(({ name }) => matches([name])).sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0))
  return ([["used", ADD_PROJECT_COPY.projects], ["new", ADD_PROJECT_COPY.create]] as const).flatMap(([key, heading]) => {
    const rows = found.filter(({ kind }) => key === "new" ? kind === "new" : kind !== "new").map(offerRow)
    return rows.length === 0 ? [] : [{ key, heading, rows }]
  })
}

/** A session search offers up to three matches outside the list, projects first. */
export function offersInSearch(offers: readonly ProjectOffer[], text: string): readonly AddProjectRow[] {
  if (text.trim() === "") return []
  return addProjectSections(offers.filter(({ kind }) => kind !== "listed"), text).flatMap(({ rows }) => rows).slice(0, 3)
}
