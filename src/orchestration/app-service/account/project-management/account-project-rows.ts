import { statSync } from "node:fs"

import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { durationMs } from "../../../../infra/diagnostics/operation-log.js"
import { resolveEventStoreDbFile } from "../../../../infra/platform/files/paths.js"
import { projectStateDir } from "../../../../infra/platform/files/project-state-directory.js"
import type { DeviceOf } from "../../../../infra/projects/project-place.js"
import type { ProjectId } from "../../../../infra/projects/project-records.js"
import { type AccountProjectRow, encodeAccountProjectLine } from "../../../../protocol/rpc/account-projects.js"
import type { ListedChats, ListedChatsOptions } from "../../projections/catalog/listed-chats.js"
import type { AccountProjectRegistry, FoundProject } from "../account-project-registry.js"
import type { AccountService } from "../account-service.js"
import { dataOfProject, isOpeningOrClosing, type ProjectNumbers } from "./project-numbers.js"
import type { ProjectStates } from "../known/project-states.js"

const log = Log.create({ service: "account-project-rows" })

/** The rows of the Projects view: every project that has an entry. */
export interface AccountProjectRows {
  /** Serves the rows on one connection until `closed` aborts. The records show
   *  at once, and their numbers follow. Nothing is read while no connection asks. */
  serve(write: (lines: Uint8Array) => Promise<void>, closed: AbortSignal): Promise<void>
}

/** A number that was read. It has no value when it cannot be read. */
interface ReadNumber {
  readonly value?: number | undefined
}

interface Row<Runtime> {
  facts: Omit<AccountProjectRow, "measured">
  /** Absent while they are still to be read. */
  chats?: ReadNumber
  bytes?: ReadNumber
  /** The chats of a project that this service has open, as its own state lists them. */
  open?: { readonly runtime: Runtime; readonly listed: ListedChats }
}

export interface AccountProjectRowsOptions<Runtime extends { dispose(): Promise<void> }> {
  readonly userDataRoot: string
  readonly registry: Pick<AccountProjectRegistry, "ids" | "find">
  readonly states: Pick<ProjectStates, "stateOf" | "watch">
  readonly service: Pick<AccountService<Runtime>, "project">
  readonly follow: (runtime: Runtime, options: ListedChatsOptions) => ListedChats
  readonly numbers: Pick<ProjectNumbers, "measure">
  readonly deviceOf?: DeviceOf
}

export function createAccountProjectRows<Runtime extends { dispose(): Promise<void> }>(options: AccountProjectRowsOptions<Runtime>): AccountProjectRows {
  return {
    async serve(write, closed) {
      const started = performance.now()
      const encoder = new TextEncoder()
      const ending = new AbortController()
      const ended = AbortSignal.any([closed, ending.signal])
      let woken = Promise.withResolvers<void>()
      const wake = (): void => { woken.resolve() }
      const rows = createRows(options, wake)
      const stopWatching = options.states.watch(rows.read)
      ended.addEventListener("abort", wake)
      const measuring = rows.measure(ended).catch((error: unknown) => {
        if (!ended.aborted) log.warn("the numbers of the projects could not be read", { error: errorMessage(error) })
      })
      try {
        for (const id of options.registry.ids()) rows.read(id)
        await write(encoder.encode(rows.takeLines() + encodeAccountProjectLine({ kind: "ready" })))
        while (!ended.aborted) {
          woken = Promise.withResolvers<void>()
          const lines = rows.takeLines()
          if (lines.length > 0) await write(encoder.encode(lines))
          else await woken.promise
        }
      } finally {
        ending.abort()
        stopWatching()
        await measuring
        log.info("the Projects view was closed", { ...rows.release(), durationMs: durationMs(started) })
      }
    },
  }
}

/** The rows of one connection, and which of them it has to send or to measure. `changed` is called when a row has a new line. */
function createRows<Runtime extends { dispose(): Promise<void> }>({ userDataRoot, registry, states, service, follow, numbers, deviceOf }: AccountProjectRowsOptions<Runtime>, changed: () => void) {
  const rows = new Map<ProjectId, Row<Runtime>>()
  const sent = new Map<ProjectId, string>()
  const unsent = new Set<ProjectId>()
  /** The projects whose data is new to this connection. */
  const unmeasured = new Set<ProjectId>()
  /** The projects without a count, because this service opens or closes them. */
  const uncounted = new Set<ProjectId>()
  let measurable = Promise.withResolvers<void>()

  const touch = (id: ProjectId): void => {
    unsent.add(id)
    changed()
  }
  /** Whether this service opens or closes the project. It has the store open then, so a count can fail that works afterwards. */
  const isBusy = (id: ProjectId): boolean => isOpeningOrClosing(service.project(id))
  const countable = (id: ProjectId): boolean => uncounted.has(id) && !isBusy(id)

  /** Counts the chats of an open project from the state that it holds, one lookup for each change. */
  function followOpen(id: ProjectId, row: Row<Runtime>): void {
    const slot = service.project(id)
    const runtime = slot?.state === "open" ? slot.runtime : undefined
    if (row.open?.runtime === runtime) return
    row.open?.listed.release()
    row.open = undefined
    if (runtime === undefined) return
    uncounted.delete(id)
    let chats: Set<string> | undefined
    const listed = follow(runtime, {
      announceAfter: undefined,
      changed(ids) {
        if (chats === undefined || row.open?.listed !== listed) return
        for (const chat of ids) {
          if (listed.row(chat) === undefined) chats.delete(chat)
          else chats.add(chat)
        }
        count(chats.size)
      },
    })
    const count = (value: number): void => {
      row.chats = { value }
      touch(id)
    }
    row.open = { runtime, listed }
    listed.load().then(() => {
      if (row.open?.listed !== listed) return
      chats = new Set(listed.rows().map((chat) => chat.id))
      count(chats.size)
    }, (error: unknown) => {
      log.debug("the chats of an open project could not be counted", { projectId: id, error: errorMessage(error) })
      if (row.open?.listed !== listed) return
      row.chats ??= {}
      touch(id)
    })
  }

  return {
    /** Brings the row of `id` to what the project's record and its state say now. */
    read(id: ProjectId): void {
      const found = registry.find(id)
      const row = rows.get(id)
      if (found === undefined) {
        if (row === undefined) return
        row.open?.listed.release()
        rows.delete(id)
        touch(id)
        return
      }
      const facts = factsOf(userDataRoot, found, states, deviceOf)
      const next: Row<Runtime> = row ?? { facts }
      if (row === undefined || dataChanged(row.facts, facts)) unmeasured.add(id)
      next.facts = facts
      rows.set(id, next)
      followOpen(id, next)
      // What an open project did not count from its own state is no number that cannot be read.
      if (service.project(id)?.state === "closing" && next.chats?.value === undefined) delete next.chats
      if (isBusy(id) && next.chats === undefined) uncounted.add(id)
      if (unmeasured.has(id) || countable(id)) measurable.resolve()
      touch(id)
    },
    /** The lines of the rows that changed since the last call. */
    takeLines(): string {
      let lines = ""
      for (const id of unsent) {
        const row = rows.get(id)
        const line = row === undefined
          ? sent.has(id) ? encodeAccountProjectLine({ kind: "project.removed", project: id }) : ""
          : encodeAccountProjectLine({ kind: "project", project: { ...row.facts, ...measuredOf(row) } })
        if (sent.get(id) === line) continue
        if (row === undefined) sent.delete(id)
        else sent.set(id, line)
        lines += line
      }
      unsent.clear()
      return lines
    },
    /** Reads the numbers of each project whose data is new to this connection, the one used last first, until `ended`.
     *  Those of a project whose chats could not be counted while it opened or closed are read again after that. */
    async measure(ended: AbortSignal): Promise<void> {
      ended.addEventListener("abort", () => { measurable.resolve() })
      while (!ended.aborted) {
        await measurable.promise
        if (ended.aborted) return
        measurable = Promise.withResolvers<void>()
        const ids = [...unmeasured.union(new Set([...uncounted].filter(countable)))].toSorted((left, right) => (rows.get(right)?.facts.lastUsedAt ?? 0) - (rows.get(left)?.facts.lastUsedAt ?? 0))
        for (const id of ids) {
          if (countable(id)) uncounted.delete(id)
          unmeasured.delete(id)
        }
        await numbers.measure(ids, ({ id, chats, bytes }) => {
          const named = ids.find((candidate) => candidate === id)
          const row = named && rows.get(named)
          // The numbers of a row that is to be read again are old already.
          if (named === undefined || row === undefined || unmeasured.has(named)) return
          row.bytes = { value: bytes }
          if (chats !== undefined) uncounted.delete(named)
          // A project that was open when it was looked at has a count of its own state, which stays.
          if (row.open === undefined && !uncounted.has(named) && (chats !== undefined || row.chats === undefined)) row.chats = { value: chats }
          touch(named)
        }, ended)
      }
    },
    /** Ends every read, and answers what this connection had. */
    release() {
      for (const row of rows.values()) row.open?.listed.release()
      return { projects: rows.size, measured: [...rows.values()].filter(({ bytes }) => bytes?.value !== undefined).length }
    },
  }
}

/** The numbers of a row once both were read, so that one which is still to come never looks like one that cannot be read. */
function measuredOf({ chats, bytes }: Row<unknown>): Pick<AccountProjectRow, "measured"> {
  if (chats === undefined || bytes === undefined) return {}
  return { measured: { ...(chats.value === undefined ? {} : { chats: chats.value }), ...(bytes.value === undefined ? {} : { bytes: bytes.value }) } }
}

/** Whether the numbers of the row are those of other data. */
function dataChanged(before: Row<unknown>["facts"], now: Row<unknown>["facts"]): boolean {
  return before.root !== now.root || before.folderGone !== now.folderGone || before.data?.directory !== now.data?.directory || JSON.stringify(before.waiting) !== JSON.stringify(now.waiting)
}

function factsOf(userDataRoot: string, found: FoundProject, states: Pick<ProjectStates, "stateOf">, deviceOf?: DeviceOf): Row<unknown>["facts"] {
  const { project: { id, label, root, lastAttachedAt, stay }, folderGone } = found
  const read = readData(userDataRoot, found, deviceOf)
  const lastUsedAt = lastAttachedAt ?? read?.storeChangedAt
  return {
    id, label, root, folderGone, unlisted: lastAttachedAt === undefined,
    ...(lastUsedAt === undefined ? {} : { lastUsedAt }),
    state: states.stateOf({ id, projectRoot: root }),
    ...(projectStateDir(root) === userDataRoot ? { accountHome: true } : {}),
    ...(read === undefined ? {} : { data: read.data }),
    ...(stay?.waiting === undefined ? {} : { waiting: stay.waiting }),
  }
}

/** What the disk says of the project's data, or undefined when its folder
 *  cannot be read. Such a folder affects only its own row. */
function readData(userDataRoot: string, found: FoundProject, deviceOf?: DeviceOf): { readonly data: NonNullable<AccountProjectRow["data"]>; readonly storeChangedAt: number | undefined } | undefined {
  const { project: { id, root, stay, checkedStore }, folderGone } = found
  const inProject = projectStateDir(root)
  const accountHome = inProject === userDataRoot
  try {
    const { look, stateDir } = dataOfProject(userDataRoot, found, deviceOf)
    const moved = !accountHome && stateDir !== inProject
    const staysBecause = (): NonNullable<AccountProjectRow["data"]>["stays"] => {
      if (folderGone) return undefined
      if (!accountHome && checkedStore?.tracked === true) return { reason: "tracked-store" }
      // A recorded reason beside data that moved is of a second store, whose chats `waiting` names.
      if (moved || !look.startsInEntry) return undefined
      if (accountHome) return { reason: "account-home" }
      if (look.chosen && stay !== undefined) return { reason: stay.reason, ...(stay.file === undefined ? {} : { file: stay.file }) }
      if (!look.oneDisk) return { reason: "another-disk", ...(look.settingsInEntry ? { settingsMoved: true } : {}) }
      return look.chosen ? { reason: "next-open" } : undefined
    }
    const stays = staysBecause()
    return {
      data: { directory: stateDir, moved, ...(!moved && !accountHome && look.projectHasStore ? { keepsFolder: true } : {}), ...(stays === undefined ? {} : { stays }) },
      storeChangedAt: statSync(resolveEventStoreDbFile(stateDir), { throwIfNoEntry: false })?.mtimeMs,
    }
  } catch (error) {
    log.debug("the folder of a project cannot be read", { projectId: id, error: errorMessage(error) })
    return undefined
  }
}
