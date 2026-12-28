import { lstatSync, readdirSync } from "node:fs"
import { join } from "node:path"

import { yieldToNextTask } from "../../../infra/process/task-scheduling.js"
import type { ProjectStateDir } from "../../../infra/platform/files/project-state-directory.js"
import { isAbortError } from "../../../infra/timing/abort.js"
import { isFolder } from "../place/data-files.js"
import { createClosedProjectChats } from "./closed-project-chats.js"

/** What to read of one project. It crosses to a Worker, so it holds plain values only. */
export interface MeasureRequest {
  readonly id: string
  readonly projectRoot: string
  readonly stateDir: ProjectStateDir
  /** Count the chats that a list shows. Only for a project that this process does not have open. */
  readonly chats: boolean
  /** The folders that a deletion of the project takes files from, whose size is the project's. Empty where no size is asked. */
  readonly sized: readonly SizedFolder[]
}

interface SizedFolder {
  readonly folder: string
  /** Of a data folder in the project's folder, the files that Git tracks, as POSIX paths below it. A deletion leaves
   *  them. Absent for an entry, which goes whole. */
  readonly tracked?: readonly string[]
}

/** A number that cannot be read is absent. */
export interface ProjectMeasure {
  readonly id: string
  readonly chats?: number
  readonly bytes?: number
}

/** How many files are looked at before other work of the thread runs, such as the end of this job. */
const FILES_PER_TASK = 500

/** Reads one project after the other, and tells each result as it comes. It
 *  stops at the next step once `signal` aborts. */
export async function measureProjects(requests: readonly MeasureRequest[], signal: AbortSignal, measured: (measure: ProjectMeasure) => void): Promise<void> {
  for (const { id, projectRoot, stateDir, chats, sized } of requests) {
    signal.throwIfAborted()
    const counted = chats ? await chatsIn(id, projectRoot, stateDir, signal) : undefined
    const size = sized.length > 0 ? await bytesIn(sized, signal) : undefined
    signal.throwIfAborted()
    measured({ id, ...(counted === undefined ? {} : { chats: counted }), ...(size === undefined ? {} : { bytes: size }) })
  }
}

async function chatsIn(id: string, projectRoot: string, stateDir: ProjectStateDir, signal: AbortSignal): Promise<number | undefined> {
  const read = createClosedProjectChats({ projectRoot, place: () => stateDir }, signal)
  const answer = await read({ id, projectRoot })
  if (answer?.chats.kind === "whole") return answer.chats.rows.length
  return answer?.chats.kind === "project-gone" ? 0 : undefined
}

/** Adds up the files of the folders that a deletion of the project takes. */
async function bytesIn(sized: readonly SizedFolder[], signal: AbortSignal): Promise<number | undefined> {
  let bytes = 0
  let files = 0
  try {
    for (const { folder, tracked } of sized) {
      if (!isFolder(folder)) continue
      const staying = new Set(tracked)
      const folders = [""]
      for (let at = folders.pop(); at !== undefined; at = folders.pop()) {
        for (const entry of readdirSync(join(folder, at), { withFileTypes: true })) {
          const path = at === "" ? entry.name : `${at}/${entry.name}`
          if (entry.isDirectory()) folders.push(path)
          else if (!staying.has(path)) bytes += lstatSync(join(folder, path), { throwIfNoEntry: false })?.size ?? 0
          files += 1
          if (files % FILES_PER_TASK !== 0) continue
          await yieldToNextTask()
          signal.throwIfAborted()
        }
      }
    }
    return bytes
  } catch (error) {    if (isAbortError(error)) throw error
    // The folder changed under the walk, or this user cannot read a part of it.
    return undefined
  }
}
