/** One reading of a directory, and one pack of what the image lacks, for all agents that start there together
 *  (ARCH-RUNTIME-105).
 *
 *  One step of a workflow and one answer of a model launch their agents within some milliseconds. So the launches for one
 *  work tree gather for a moment, and also while an earlier reading of it runs. A reading that began takes nobody, because
 *  it can miss a change from before that agent's launch: the agent gets the next reading. */

import type { ShareOptions, SharedFile } from "../../aws/shared-file.js"
import type { ImageInputs } from "../../image/refresh-rule.js"
import type { Capture, WorkLandings } from "../../landing/work-landings.js"
import type { StartCapture } from "../../landing/start-files.js"
import { prepareMachineStart, type MachineStart } from "../files/machine-start.js"

const GATHER_MS = 25
/** The address of a pack works for 15 minutes. A machine that waited for AWS longer than this gets a new one. */
const PACK_MS = 10 * 60_000

/** The image that a machine starts from, as the project's store names it. */
export interface ServingImage {
  readonly arn: string
  readonly version: string
  readonly inputs: ImageInputs
}

/** What brings machines to one state of a directory. */
export interface StartSource {
  /** What a machine of `image` needs to hold the files. A later machine asks again, because the address of a pack ends.
   *  `onAwsWait` hears whether the upload of a pack waits for AWS. */
  start(image: ServingImage, onAwsWait?: (waits: boolean) => void): Promise<MachineStart>
  /** No machine needs the files any more, so the shared packs are deleted. A pack that is still on its way is deleted
   *  once it arrived, and nobody waits for that. */
  release(): Promise<void>
}

interface StartSourceInput {
  readonly landings: Pick<WorkLandings, "startOf">
  readonly capture: StartCapture
  /** Another state for the same checkout, which `WorkLandings.restore` made. */
  readonly commit?: string
  /** Puts a file into the private store of the image's account and region. */
  readonly share: (image: ServingImage, file: Blob, waiting?: Omit<ShareOptions, "sleep">) => Promise<SharedFile>
  readonly now?: (() => number) | undefined
}

/** Prepares one pack for each image and gives it to every machine that asks while its address works. */
export function createStartSource({ landings, capture, commit, share, now = Date.now }: StartSourceInput): StartSource {
  const newest = new Map<string, { readonly start: Promise<MachineStart>; readonly atMs: number; readonly hears: Set<(waits: boolean) => void>; waits: boolean }>()
  const made: MachineStart[] = []
  const released = new AbortController()
  return {
    start(image, onAwsWait) {
      const key = `${image.arn} ${image.version}`
      const known = newest.get(key)
      if (known && now() - known.atMs < PACK_MS) {
        if (onAwsWait) known.hears.add(onAwsWait)
        if (known.waits) onAwsWait?.(true)
        return known.start
      }
      const hears = new Set(onAwsWait ? [onAwsWait] : [])
      const waiting = { signal: released.signal, onAwsWait(waits: boolean) {
        entry.waits = waits
        for (const hear of hears) hear(waits)
      } }
      const start = prepareMachineStart({ landings, capture, ...(commit === undefined ? {} : { commit }), image: image.inputs, share: (file) => share(image, file, waiting) })
      const entry = { start, atMs: now(), hears, waits: false }
      newest.set(key, entry)
      start.then(async (prepared) => {
        if (released.signal.aborted) await prepared[Symbol.asyncDispose]()
        else made.push(prepared)
      }, () => { if (newest.get(key) === entry) newest.delete(key) })
      return start
    },
    async release() {
      released.abort()
      await Promise.all(made.splice(0).map((prepared) => prepared[Symbol.asyncDispose]()))
    },
  }
}

/** One agent's share of a reading. The last agent that releases its share deletes the shared packs. */
export interface GroupedStart extends StartSource {
  readonly capture: Capture
}

interface Group {
  readonly agents: string[]
  readonly reading: Promise<{ readonly capture: Capture; readonly source: StartSource }>
  holders: number
}

export function createStartGroups({ landings, share, gatherMs = GATHER_MS, now }: Omit<StartSourceInput, "landings" | "capture" | "commit"> & {
  readonly landings: Pick<WorkLandings, "capture"> & StartSourceInput["landings"]
  readonly gatherMs?: number
}) {
  /** The group of each work tree that still takes agents. */
  const open = new Map<string, Group>()
  /** The last reading of each work tree, until it ended. */
  const running = new Map<string, Promise<unknown>>()

  const gather = (workTree: string): Group => {
    const begun = Promise.withResolvers<void>()
    const earlier = running.get(workTree)
    const agents: string[] = []
    const reading = begun.promise.then(async () => {
      await earlier
      open.delete(workTree)
      const capture = await landings.capture(workTree, agents)
      return { capture, source: createStartSource({ landings, capture, share, now }) }
    })
    const group: Group = { agents, reading, holders: 0 }
    const ended = reading.then(() => {}, () => {}).then(() => { if (running.get(workTree) === ended) running.delete(workTree) })
    open.set(workTree, group)
    running.set(workTree, ended)
    setTimeout(begun.resolve, gatherMs)
    return group
  }

  return {
    /** Rejects when the directory cannot be read as an agent's files. */
    async join(workTree: string, sessionId: string): Promise<GroupedStart> {
      const group = open.get(workTree) ?? gather(workTree)
      group.agents.push(sessionId)
      group.holders += 1
      const { capture, source } = await group.reading
      let holds = true
      return {
        capture, start: source.start,
        async release() {
          if (!holds) return
          holds = false
          group.holders -= 1
          if (group.holders === 0) await source.release()
        },
      }
    },
  }
}
export type StartGroups = ReturnType<typeof createStartGroups>
