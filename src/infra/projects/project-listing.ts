import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"

import { Log } from "../diagnostics/log.js"
import type { ServeLane } from "../platform/cli-subprocess.js"
import { projectEntryDir } from "../platform/files/project-state-directory.js"
import { errnoCode } from "../platform/files/system-error.js"
import { removeThroughSharing, renameThroughSharing } from "../platform/files/windows/windows-file-replacement.js"
import { projectColorAllocator } from "./project-color.js"
import { editRecords, locateProject, nameChange, projectRecordStamp, projectsDir, recordedProjects, type RecordedProject } from "./project-records.js"

/** Entry metadata, never project data to move or clone. */
export const PROJECT_LISTS = "project-lists"
export interface ProjectListings {
  readonly installed: number | undefined
  readonly dev: number | undefined
}

// An older join merges project-lists as ordinary data. Read only this entry's markers.
const directory = (root: string, project: RecordedProject): string => join(projectEntryDir(root, project.id), PROJECT_LISTS, project.id)
const marker = (lane: ServeLane, at: number | undefined): string => `${lane}.${at ?? "hidden"}`

const log = Log.create({ service: "project-listing" })
const unreadable = new Set<string>()

function read(path: string): ProjectListings | undefined {
  let names: string[]
  try {
    names = readdirSync(path)
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return undefined
    throw error
  }
  function time(lane: ServeLane): number | undefined {
    const matches = names.filter((name) => name.startsWith(`${lane}.`))
    const name = matches[0]
    if (matches.length === 1 && name !== undefined) {
      if (name === marker(lane, undefined)) return undefined
      const at = Number(name.slice(lane.length + 1))
      if (Number.isFinite(at) && name === marker(lane, at)) return at
    }
    const key = join(path, lane)
    if (!unreadable.has(key)) log.warn("a project listing is unreadable; it stays as it is", { lane, projectId: basename(path) })
    unreadable.add(key)
    return undefined
  }
  return { dev: time("dev"), installed: time("installed") }
}

const sharedListTaken = (root: string): string => join(projectsDir(root), ".shared-list-taken")

/** Publish a complete, nonempty set of markers. Another start can win the rename. */
function publish(root: string, path: string, markers: readonly string[]): void {
  const pending = join(projectsDir(root), `.lists~${randomUUID()}`)
  try {
    mkdirSync(pending, { mode: 0o700 })
    for (const name of markers) writeFileSync(join(pending, name), "", { mode: 0o600 })
    renameThroughSharing(pending, path)
  } finally {
    removeThroughSharing(pending)
  }
}

/** Freeze the cutoff and its exceptions together. A later scan must not add
 *  unreadable entries that an older service registered after this conversion. */
export function finishSharedListConversion(root: string, skipped: readonly string[] = []): void {
  const path = sharedListTaken(root)
  if (existsSync(path)) return
  try {
    publish(root, path, [".taken", ...skipped])
  } catch (error) {
    if (!existsSync(path)) throw error
  }
}

/** Shared entries had no lane. Convert both lanes together, including an
 *  explicit absence, so a later rewrite of project.json cannot list either.
 *  Compatibility: last written by v0.1.7. */
function shared(root: string, project: RecordedProject, cutoff: string | undefined): number | undefined {
  if (project.forgottenAt !== undefined || project.lastAttachedAt === undefined) return undefined
  if (!cutoff) return project.lastAttachedAt
  const retry = (stamp: string | undefined) => stamp !== undefined && existsSync(join(cutoff, stamp))
  if (retry(projectRecordStamp(root, project.id)) || retry(projectRecordStamp(root, project.id, true))) return project.lastAttachedAt
  return undefined
}

/** Fresh read for a command or an admission check. Never creates a listing. */
export function projectLastAttachedAt(userDataRoot: string, project: RecordedProject, lane: ServeLane): number | undefined {
  return projectListings(userDataRoot, project, false)[lane]
}

/** Take the shared list once, after the former account facts have been converted.
 *  Publishing a nonempty directory cannot replace a concurrent conversion. */
export function projectListings(userDataRoot: string, project: RecordedProject, convert = true): ProjectListings {
  const path = directory(userDataRoot, project)
  // Check the cutoff first: a concurrent start that published it has already seeded this entry.
  const cutoff = sharedListTaken(userDataRoot)
  const taken = project.lastAttachedAt !== undefined && existsSync(cutoff)
  const existing = read(path)
  if (existing) return existing
  const at = shared(userDataRoot, project, taken ? cutoff : undefined)
  // A failed former-record conversion must still be able to supply the last use on restart.
  if (!convert) return { dev: at, installed: at }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  try {
    publish(userDataRoot, path, [marker("dev", at), marker("installed", at)])
    return { dev: at, installed: at }
  } catch (error) {
    const other = read(path)
    if (other) return other
    throw error
  }
}

/** The machine shares one preset. Each lane keeps its own visibility and time. */
export function latestProjectUse({ dev, installed }: ProjectListings): number | undefined {
  if (dev === undefined) return installed
  return installed === undefined ? dev : Math.max(dev, installed)
}

/** Assign missing presets newest first. Read only published listings: a
 *  record rewrite before conversion can invalidate a skipped entry's stamp.
 *  For a single listing change, the caller sends one notice for both writes.
 *  Compatibility: last written by v0.1.7. */
export function backfillProjectColors(root: string, only?: RecordedProject): readonly RecordedProject[] {
  return editRecords(root, (replace) => {
    const records = recordedProjects(root)
    const visible = records.flatMap((project) => {
      const listings = read(directory(root, project))
      const at = listings && latestProjectUse(listings)
      if (at === undefined || !locateProject(project, records)) return []
      return [{ project, lastAttachedAt: at, colorSlot: project.colorSlot }]
    })
    const assign = projectColorAllocator(visible)
    const targets = only ? visible.filter(({ project }) => project.id === only.id) : visible.sort((a, b) => b.lastAttachedAt - a.lastAttachedAt)
    return targets.map(({ project, lastAttachedAt }) => {
      if (project.colorSlot !== undefined) return project
      const next = { ...project, colorSlot: assign(lastAttachedAt) }
      replace(next)
      if (!only) nameChange(root, project.id)
      return next
    })
  })
}

/** Change only the named lane. The previous value is the source name of
 *  the rename, so an attach cannot overwrite a concurrent forget. */
export function changeListing(userDataRoot: string, project: RecordedProject, lane: ServeLane, change: (last: number | undefined) => number | undefined): ProjectListings {
  const path = directory(userDataRoot, project)
  let listings = projectListings(userDataRoot, project)
  let changed = false
  for (;;) {
    const last = listings[lane]
    const next = change(last)
    if (next === last) break
    try {
      renameThroughSharing(join(path, marker(lane, last)), join(path, marker(lane, next)))
    } catch (error) {
      if (errnoCode(error) !== "ENOENT") throw error
      const current = read(path)
      if (!current || current[lane] === last) throw error
      listings = current
      continue
    }
    listings = { ...listings, [lane]: next }
    changed = true
    break
  }
  // A committed listing survives both a read-only record and a failed notice.
  let assigned = false
  if (listings[lane] !== undefined && project.colorSlot === undefined) {
    try {
      assigned = backfillProjectColors(userDataRoot, project).length !== 0
    } catch (error) {
      log.warn("the project color could not be saved; the next start tries again", { projectId: project.id, code: errnoCode(error) })
    }
  }
  if (changed || assigned) {
    try {
      nameChange(userDataRoot, project.id)
    } catch (error) {
      log.warn("the project listing changed but the notice failed", { lane, projectId: project.id, code: errnoCode(error) })
    }
  }
  return listings
}

/** List an imported project in the receiving lane and notify registry readers. */
export function listProject(userDataRoot: string, project: RecordedProject, lane: ServeLane, at: number): void {
  changeListing(userDataRoot, project, lane, (last) => Math.max(last ?? 0, at))
}
